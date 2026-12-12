import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  downloadMediaMessage,
  isJidBroadcast,
  jidNormalizedUser,
  proto,
} from '@whiskeysockets/baileys';
import { CONFIG, URL_REGEX, log, logger, isGroupJid, isPrivateJid } from './config.js';
import { safeSend, reactToMessage, wasSentByBot } from './helpers.js';
import { cacheForAntiDelete } from './antidelete.js';
import { extractViewOnce, saveViewOnce, getViewOnceById, cacheIncomingMedia, rememberViewOncePlaceholder } from './viewonce.js';
import { isAutoDownloadEnabled } from './dl-toggle.js';
import { autoReplies, photoHash, sendAutoReply } from './autoreply.js';
import { detectPlatform, runDownloader, isRecentlyProcessed } from './downloader.js';
import { tagStates } from './tag.js';
import { handleCommand } from './commands.js';
import { getPrefix } from './prefix.js';
import { handleAiMessage } from './ai.js';
import { extractInteractiveId, sendToggleCard } from './ui.js';
import {
  getAfkState,
  clearAfk,
  formatAfkDuration,
  shouldNotifyAfk,
  isOwnerMentionedOrReplied,
} from './afk.js';
import {
  isMenfessEnabled,
  findSessionByJid,
  relayMenfessMessage,
} from './menfess.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================
// ANTI-DUPLIKAT & ANTI-REPLAY PERSISTEN (anti bales berulang)
// ============================================================
// Mengatasi 5 penyebab klasik balasan muncul lagi berjam-jam kemudian:
// 1. Hanya memproses type === 'notify' (blokir total 'append' / offline replay).
// 2. Dedup berdasarkan msg.key.id SAJA (tanpa JID -> kebal LID vs @s.whatsapp.net).
// 3. Disimpan ke disk (processed_msgs.json, TTL 7 hari, maks 5000 ID) -> aman walau restart.
// 4. Abaikan pesan buatan bot sendiri (wasSentByBot).
// 5. Timestamp parser ketat: tolak jika timestamp kosong/0, >60 detik, atau sebelum bot nyala.
const PROCESSED_FILE = path.join(__dirname, '..', 'processed_msgs.json');
const PROCESSED_MSG_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 hari
const PROCESSED_MAX_ITEMS = 5000;
const MAX_MESSAGE_AGE_MS = 60_000; // tolak pesan lebih tua dari 60 detik
const BOT_BOOT_TIME_MS = Date.now();

const processedMsgs = new Map(); // msgId -> firstSeenAtMs
let persistTimer = null;

function loadProcessedMsgs() {
  try {
    if (!fs.existsSync(PROCESSED_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(PROCESSED_FILE, 'utf8'));
    const now = Date.now();
    if (raw && typeof raw === 'object') {
      for (const [id, ts] of Object.entries(raw)) {
        if (typeof ts === 'number' && (now - ts) < PROCESSED_MSG_TTL_MS) {
          processedMsgs.set(id, ts);
        }
      }
    }
    log.dim(`🛡️ Loaded ${processedMsgs.size} processed message IDs (anti-replay)`);
  } catch (_) {}
}

export function flushProcessedMsgs() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    const obj = Object.fromEntries(processedMsgs);
    fs.writeFileSync(PROCESSED_FILE, JSON.stringify(obj), 'utf8');
  } catch (_) {}
}

function schedulePersistProcessed() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushProcessedMsgs();
  }, 2000);
  if (typeof persistTimer.unref === 'function') persistTimer.unref();
}

function isDuplicateMessage(msg) {
  const id = msg.key?.id || '';
  if (!id) return false;

  const now = Date.now();
  const seenAt = processedMsgs.get(id);
  if (seenAt && (now - seenAt) < PROCESSED_MSG_TTL_MS) {
    return true;
  }

  processedMsgs.set(id, now);

  if (processedMsgs.size > PROCESSED_MAX_ITEMS) {
    for (const [k, ts] of processedMsgs) {
      if ((now - ts) >= PROCESSED_MSG_TTL_MS || processedMsgs.size > PROCESSED_MAX_ITEMS) {
        processedMsgs.delete(k);
      } else {
        break;
      }
    }
  }

  schedulePersistProcessed();
  return false;
}

// Parse messageTimestamp secara aman (mendukung number, Long, BigInt, string)
function parseMessageTimestampMs(rawTs) {
  if (rawTs == null) return 0;
  let sec = 0;
  if (typeof rawTs === 'number') {
    sec = rawTs;
  } else if (typeof rawTs === 'bigint') {
    sec = Number(rawTs);
  } else if (typeof rawTs === 'string') {
    sec = Number(rawTs);
  } else if (typeof rawTs === 'object') {
    if (typeof rawTs.toNumber === 'function') sec = rawTs.toNumber();
    else if (typeof rawTs.low === 'number') sec = rawTs.low >>> 0;
  }
  if (!Number.isFinite(sec) || sec <= 0) return 0;
  // Jika sudah dalam milidetik (> 1e12), pakai langsung; jika detik, kali 1000
  return sec > 1e12 ? sec : sec * 1000;
}

loadProcessedMsgs();

// ============================================================
// MESSAGES.UPSERT
// ============================================================
export async function handleUpsert(sock, { messages, type, requestId }) {
  // PENTING: Hanya proses pesan real-time ('notify').
  if (type !== 'notify') return;

  const isPdoResend = Boolean(requestId);

  for (const msg of messages) {
    try {
      const jid = msg.key?.remoteJid || '';
      const msgId = msg.key?.id || '';
      const fromMe = !!msg.key?.fromMe;
      const msgKeys = Object.keys(msg.message || {}).join(',');

      // View Once yang TIDAK dikirim server WA ke perangkat tertaut (Baileys v7: key.isViewOnce, tanpa isi)
      if (!msg.message && msg.key?.isViewOnce) {
        rememberViewOncePlaceholder(msg);
        log.warn(
          `View Once dari ${msg.key.participant || jid} (${msgId}) TIDAK dikirim WA ke perangkat tertaut ` +
          `(unavailable view_once). Reply pesan itu dengan .open dari HP.`
        );
        continue;
      }
      if (!msg.message) continue;
      if (isJidBroadcast(jid)) continue;
      if (jid === 'status@broadcast') continue;

      // Abaikan pesan yang dikirim oleh bot sendiri (anti self-loop)
      if (wasSentByBot(msgId)) {
        log.dim(`⏭️ Skip pesan buatan bot sendiri (${msgId})`);
        continue;
      }

      // Simpan media & View Once yang baru tiba via PDO resend SEBELUM filter umur 60 detik,
      // agar request on-demand dari .open / .sticker terhadap View Once yang agak lama tetap masuk cache!
      cacheIncomingMedia(msg);
      cacheForAntiDelete(sock, msg);
      const voEarly = extractViewOnce(msg);
      if (voEarly && isPdoResend) {
        saveViewOnce(sock, msg);
        log.info(`View Once ${msgId} diterima via PDO resend (requestId=${requestId}) -> disimpan ke cache`);
        continue; // jangan diproses sebagai pesan baru (hindari kartu "View Once Terdeteksi" dobel)
      }

      // Cek timestamp secara ketat (dengan toleransi khusus jika berasal dari PDO resend View Once)
      let msgTimeMs = parseMessageTimestampMs(msg.messageTimestamp);
      if (!msgTimeMs && isPdoResend && voEarly) {
        msgTimeMs = Date.now();
      }
      if (!msgTimeMs) {
        log.dim(`⏭️ Pesan tanpa timestamp valid dari ${jid} (${msgId}), skip`);
        continue;
      }
      const msgAgeMs = Date.now() - msgTimeMs;
      if (msgAgeMs > MAX_MESSAGE_AGE_MS) {
        log.dim(`⏭️ Pesan basi (${Math.round(msgAgeMs / 1000)}d) dari ${jid}, skip`);
        continue;
      }
      if (!isPdoResend && msgTimeMs < BOT_BOOT_TIME_MS - 10_000) {
        log.dim(`⏭️ Pesan sebelum bot boot dari ${jid}, skip`);
        continue;
      }

      // Dedup persisten berdasarkan msg.key.id saja (kebal LID vs PN & aman saat restart)
      if (isDuplicateMessage(msg)) {
        log.dim(`⏭️ Duplikat pesan (${msgId}) dari ${jid}, skip`);
        continue;
      }

      const prefix = getPrefix();
      log.dim(`MSG jid=${jid} fromMe=${fromMe} keys=${msgKeys}`);

      // ──────────────────────────────────────────────────────
      // 🔘 INTERACTIVE BUTTON / DROPDOWN CLICK ROUTER
      // ──────────────────────────────────────────────────────
      const clickedId = extractInteractiveId(msg);
      if (clickedId && clickedId.startsWith(prefix)) {
        log.dim(`BTN CMD from ${jid}: ${clickedId}`);
        await handleCommand(sock, msg, clickedId);
        continue;
      }

      // ──────────────────────────────────────────────────────
      // 💤 MODE AFK (Auto-Off saat owner chat / Auto-Notify saat ditag atau PC)
      // ──────────────────────────────────────────────────────
      const afkNow = getAfkState();
      if (afkNow.active) {
        const plainMsgText = (
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text ||
          msg.message?.imageMessage?.caption ||
          msg.message?.videoMessage?.caption || ''
        ).trim();

        if (fromMe) {
          const isAfkCmd = plainMsgText.toLowerCase().startsWith(`${prefix}afk`);
          if (!isAfkCmd) {
            const ended = clearAfk();
            if (ended) {
              await safeSend(sock, jid, {
                text: `Mode AFK dinonaktifkan (durasi: *${ended.durationText}*).`,
                quoted: msg,
              });
            }
          }
        } else if (isPrivateJid(jid) || (isGroupJid(jid) && isOwnerMentionedOrReplied(sock, msg))) {
          if (shouldNotifyAfk(jid)) {
            const dur = formatAfkDuration(Date.now() - afkNow.since);
            await safeSend(sock, jid, {
              text: `*Sedang AFK*\nAlasan: ${afkNow.reason}\nDurasi: ${dur}`,
              quoted: msg,
            });
          }
        }
      }

      // ──────────────────────────────────────────────────────
      // 🔔 BOT AUTO TAG ALL MEMBERS (INVISIBLE)
      // ──────────────────────────────────────────────────────
      if (isGroupJid(jid) && fromMe && tagStates.get(jid) === true) {
        try {
          const isPlainText = !!(msg.message?.conversation || msg.message?.extendedTextMessage?.text);
          const isImage = !!msg.message?.imageMessage;
          const isVideo = !!msg.message?.videoMessage;
          const msgText =
            msg.message?.conversation ||
            msg.message?.extendedTextMessage?.text ||
            msg.message?.imageMessage?.caption ||
            msg.message?.videoMessage?.caption ||
            null;

          if (msgText && !msgText.startsWith(prefix)) {
            const groupMeta = await sock.groupMetadata(jid);
            const participants = groupMeta.participants.map((pt) => pt.id);

            if (participants.length > 0) {
              if (isPlainText) {
                await sock.sendMessage(jid, {
                  text: msgText,
                  mentions: participants,
                  edit: msg.key,
                });
                log.dim(`🔔 Bot auto-tag all (edit teks, invisible) in ${jid} (${participants.length} members)`);
              } else if (isImage || isVideo) {
                try {
                  const mediaKey    = isImage ? 'imageMessage' : 'videoMessage';
                  const origContent = msg.message[mediaKey];

                  const editedMessage = {
                    [mediaKey]: {
                      ...origContent,
                      caption: msgText,
                      contextInfo: {
                        ...(origContent.contextInfo || {}),
                        mentionedJid: participants,
                      },
                    },
                  };

                  await sock.relayMessage(jid, {
                    protocolMessage: {
                      key: msg.key,
                      type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
                      editedMessage,
                    },
                  }, {});

                  log.dim(`🔔 Bot auto-tag all (edit caption, invisible) in ${jid} (${participants.length} members)`);
                } catch (editErr) {
                  log.warn(`Edit caption gagal, fallback delete+resend: ${editErr.message}`);
                  await sock.sendMessage(jid, { delete: msg.key });
                  await sock.sendMessage(jid, {
                    text: msgText,
                    mentions: participants,
                  });
                }
              }
              continue;
            }
          }
        } catch (e) {
          log.err(`Bot auto-tag error: ${e.message}`);
        }
      }

      // ── Cek view once (simpan semua VO termasuk fromMe agar .open / .sticker selalu bisa) ──
      const vo = voEarly || extractViewOnce(msg);

      if (vo) {
        log.info(`View once detected in ${jid}${fromMe ? ' (self)' : ''}`);
        if (!getViewOnceById(msgId)) {
          saveViewOnce(sock, msg);
        }
        if (!fromMe) {
          if (CONFIG.AUTO_REACT) await reactToMessage(sock, msg, '👁️');
          await sendToggleCard(sock, jid, {
            title: 'View Once Terdeteksi',
            body: `Tipe media: *${vo.type}*\nKetuk tombol di bawah atau ketik *${prefix}open* untuk membuka.`,
            footer: `Bot v${CONFIG.VERSION}`,
            buttons: [{ id: `${prefix}open`, text: 'Buka View Once' }],
            fallbackText: `*View Once terdeteksi* (${vo.type})\nKetik *${prefix}open* untuk membuka.`,
            quoted: msg,
          });
          continue;
        }
      }

      // ──────────────────────────────────────────────────────
      // AUTO DOWNLOAD LINK (TikTok, Instagram, X, Facebook, YouTube)
      // ──────────────────────────────────────────────────────
      if (CONFIG.AUTO_DOWNLOAD_LINKS && isAutoDownloadEnabled(jid)) {
        const bodyText = (
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text || ''
        ).trim();

        if (bodyText && !bodyText.startsWith(prefix)) {
          const urlMatch = bodyText.match(URL_REGEX);
          if (urlMatch) {
            const url = urlMatch[0];
            const platform = detectPlatform(url);

            if (platform && !isRecentlyProcessed(url)) {
              log.info(`Auto-download: ${platform} from ${jid}${fromMe ? ' (self)' : ''}`);
              const statusMsg = await safeSend(sock, jid, {
                text: 'Memproses download...',
                quoted: msg,
              });

              try {
                await runDownloader(sock, jid, url, platform, msg);
                if (statusMsg) { try { await sock.sendMessage(jid, { delete: statusMsg.key }); } catch (_) {} }
                log.ok(`Auto-download berhasil untuk ${platform}`);
              } catch (err) {
                log.err(`Auto-download error: ${err.message}`);
                const errorText = `Download gagal:\n${(err.message || 'unknown error').slice(0, 400)}`;
                if (statusMsg) {
                  try { await sock.sendMessage(jid, { text: errorText, edit: statusMsg.key }); }
                  catch (_) { await safeSend(sock, jid, { text: errorText, quoted: msg }); }
                } else {
                  await safeSend(sock, jid, { text: errorText, quoted: msg });
                }
              }
              continue;
            }
          }
        }
      }

      // ── Menfess Live Chat Relay (Private Chat, sebelum Auto-Reply & AI) ──
      if (isPrivateJid(jid) && isMenfessEnabled()) {
        const mfTextCheck = (
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text ||
          msg.message?.imageMessage?.caption ||
          msg.message?.videoMessage?.caption || ''
        ).trim();

        if (!mfTextCheck.startsWith(prefix)) {
          const myNorm = sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
          const allowRelay = !fromMe || (myNorm && jidNormalizedUser(jid) === myNorm);
          if (allowRelay) {
            const mfSession = findSessionByJid(jid);
            if (mfSession && mfSession.status === 'active') {
              try {
                await relayMenfessMessage(sock, msg, mfSession);
              } catch (e) {
                log.err(`Menfess relay error: ${e.message}`);
                await safeSend(sock, jid, { text: `Gagal meneruskan pesan menfess: ${e.message}`, quoted: msg });
              }
              continue;
            }
          }
        }
      }

      // ── Auto-reply (hanya private, bukan fromMe) ─────────
      if (!fromMe && isPrivateJid(jid)) {
        const incomingText = (
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text || ''
        ).trim().toLowerCase();

        const incomingPhoto = msg.message?.imageMessage || null;
        let arEntry = null;

        if (incomingPhoto) {
          try {
            const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
            const key = photoHash(buf);
            if (autoReplies[key]) arEntry = { key, entry: autoReplies[key] };
          } catch (_) {}
        }

        if (!arEntry && incomingText && autoReplies[incomingText]) {
          arEntry = { key: incomingText, entry: autoReplies[incomingText] };
        }

        if (arEntry) {
          log.dim(`Auto-reply hit: "${arEntry.key}"`);
          await sendAutoReply(sock, jid, arEntry.entry, msg);
          continue;
        }
      }

      // ── AI Auto-Reply (private, bukan fromMe, bukan command) ──
      if (!fromMe && isPrivateJid(jid)) {
        const aiText =
          msg.message?.conversation ||
          msg.message?.extendedTextMessage?.text || '';

        if (!aiText.trim().startsWith(prefix)) {
          const handled = await handleAiMessage(sock, msg);
          if (handled) continue;
        }
      }

      // ── Command ──────────────────────────────────────────
      const cmdText =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        msg.message?.imageMessage?.caption ||
        msg.message?.videoMessage?.caption ||
        null;
      if (fromMe && (!cmdText || !cmdText.trim().startsWith(prefix))) continue;

      if (cmdText && cmdText.trim().startsWith(prefix)) {
        log.dim(`CMD from ${jid}: ${cmdText.trim()}`);
        await handleCommand(sock, msg, cmdText.trim());
      }
    } catch (err) {
      log.err(`handleUpsert error: ${err.message}`);
    }
  }
}
