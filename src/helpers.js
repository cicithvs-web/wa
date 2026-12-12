import { downloadMediaMessage, extractMessageContent, getContentType } from '@whiskeysockets/baileys';
import { log } from './config.js';

// Backport PR #2900 WhiskeySockets/Baileys (fix host placeholder a.whatsapp.net di 7.0.0-rc14)
export async function safeDownloadMedia(sock, msg, logger) {
  const opts = {};
  try {
    const inner = extractMessageContent(msg?.message);
    const cType = getContentType(inner);
    const media = cType ? inner?.[cType] : null;
    if (media?.url && String(media.url).includes('://a.whatsapp.net')) {
      opts.host = 'mmg.whatsapp.net';
    }
  } catch (_) {}

  return await downloadMediaMessage(
    msg,
    'buffer',
    opts,
    sock ? { logger, reuploadRequest: sock.updateMediaMessage } : undefined
  );
}

// ============================================================
// CACHE PESAN TERKIRIM BOT (untuk getMessage retry + anti-echo)
// ============================================================
// - Dipakai Baileys getMessage(key) saat peer minta retry dekripsi
//   (lebih sehat daripada mengembalikan { conversation: '' } yang bikin desync).
// - Dipakai handler.js untuk memastikan bot TIDAK PERNAH memproses
//   pesan yang dikirim oleh bot sendiri.
const SENT_CACHE_MAX = 1000;
const SENT_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2 jam
const sentMessages = new Map(); // msgId -> { message, ts }

export function rememberSentMessage(waMsg) {
  const id = waMsg?.key?.id;
  if (!id) return;
  const now = Date.now();
  sentMessages.set(id, { message: waMsg.message || null, ts: now });

  if (sentMessages.size > SENT_CACHE_MAX) {
    for (const [k, v] of sentMessages) {
      if (now - v.ts > SENT_CACHE_TTL_MS || sentMessages.size > SENT_CACHE_MAX) {
        sentMessages.delete(k);
      } else {
        break;
      }
    }
  }
}

export function wasSentByBot(msgId) {
  if (!msgId) return false;
  return sentMessages.has(msgId);
}

export function getCachedMessage(key) {
  const id = key?.id;
  if (!id) return undefined;
  const entry = sentMessages.get(id);
  return entry?.message || undefined;
}

export async function safeSend(sock, jid, content, options = {}) {
  try {
    const opts = { ...options };
    const payload = { ...content };
    if (payload.quoted) {
      if (!opts.quoted) opts.quoted = payload.quoted;
      delete payload.quoted;
    }
    const res = await sock.sendMessage(jid, payload, opts);
    if (res) rememberSentMessage(res);
    return res;
  } catch (e) {
    log.warn(`safeSend failed to ${jid}: ${e.message}`);
    return null;
  }
}

export async function reactToMessage(sock, msg, emoji = '👁️') {
  try {
    const res = await sock.sendMessage(msg.key.remoteJid, {
      react: { text: emoji, key: msg.key },
    });
    if (res) rememberSentMessage(res);
  } catch (_) {}
}
