import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { proto } from '@whiskeysockets/baileys';
import { CONFIG, log, logger } from './config.js';
import { safeSend, safeDownloadMedia } from './helpers.js';
import { unwrapMessageContainer } from './viewonce.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = path.join(__dirname, '..', 'antidelete_state.json');

// ---------- STATE (per chat, persisten) ----------
export const antiDeleteStates = new Map(); // jid -> true
try {
  if (fs.existsSync(STATE_FILE)) {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')))) antiDeleteStates.set(k, v);
  }
} catch (_) {}

export function saveAntiDeleteStates() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(Object.fromEntries(antiDeleteStates), null, 2)); } catch (_) {}
}
export const isAntiDeleteOn = (jid) => antiDeleteStates.get(jid) === true;

// ---------- CACHE PESAN ----------
const MAX_ENTRIES = 500;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;     // media > 8 MB tidak disimpan
const MAX_TOTAL_BYTES = 120 * 1024 * 1024;   // total buffer di RAM
const TTL_MS = 6 * 60 * 60 * 1000;           // 6 jam
const store = new Map();                      // msgId -> entry
let totalBytes = 0;

function evict() {
  const now = Date.now();
  for (const [id, e] of store) {
    if (store.size <= MAX_ENTRIES && totalBytes <= MAX_TOTAL_BYTES && now - e.ts < TTL_MS) break;
    totalBytes -= e.buffer?.length || 0;
    store.delete(id);
  }
}

function describe(msg) {
  const inner = unwrapMessageContainer(msg.message);
  if (!inner) return null;
  const text =
    inner.conversation ||
    inner.extendedTextMessage?.text ||
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    inner.documentMessage?.caption || '';
  let type = null, media = null;
  for (const [k, t] of [['imageMessage', 'image'], ['videoMessage', 'video'], ['audioMessage', 'audio'],
                        ['stickerMessage', 'sticker'], ['documentMessage', 'document']]) {
    if (inner[k]) { type = t; media = inner[k]; break; }
  }
  if (!type && !text) return null;
  return { text, type, media, inner };
}

export function cacheForAntiDelete(sock, msg) {
  try {
    const jid = msg.key?.remoteJid;
    const id = msg.key?.id;
    if (!id || !msg.message || msg.key.fromMe || !isAntiDeleteOn(jid)) return;
    if (msg.message.protocolMessage) return;
    const d = describe(msg);
    if (!d) return;
    // View Once sengaja tidak disimpan (privasi)
    if (d.media?.viewOnce || msg.message.viewOnceMessage || msg.message.viewOnceMessageV2 || msg.message.viewOnceMessageV2Extension) return;

    const entry = { key: msg.key, msg, text: d.text, type: d.type, media: d.media, name: msg.pushName || '', ts: Date.now(), buffer: null };
    store.set(id, entry);

    const size = Number(d.media?.fileLength?.toString?.() ?? d.media?.fileLength ?? 0);
    if (d.type && size <= MAX_MEDIA_BYTES && d.media?.mediaKey) {
      safeDownloadMedia(sock, msg, logger).then((buf) => {
        if (buf?.length && store.get(id) === entry) { entry.buffer = buf; totalBytes += buf.length; evict(); }
      }).catch((e) => log.dim(`antidelete: pre-download gagal ${id}: ${e.message}`));
    }
    evict();
  } catch (e) {
    log.dim(`antidelete cache error: ${e.message}`);
  }
}

// ---------- DETEKSI HAPUS (dipanggil dari messages.update) ----------
const handled = new Set();
export async function handleAntiDeleteUpdates(sock, updates) {
  for (const u of updates) {
    try {
      const stub = u.update?.messageStubType;
      if (stub !== proto.WebMessageInfo.StubType.REVOKE) continue;
      const jid = u.key?.remoteJid;
      const id = u.key?.id;
      if (!id || !isAntiDeleteOn(jid) || handled.has(id)) continue;
      handled.add(id);
      if (handled.size > 1000) handled.delete(handled.values().next().value);

      const entry = store.get(id);
      if (!entry) { log.dim(`antidelete: pesan ${id} tidak ada di cache`); continue; }
      // hapus oleh akun bot sendiri -> abaikan
      if (u.update?.key?.fromMe) continue;
      await reportDeleted(sock, jid, entry, u.update?.key?.participant);
      totalBytes -= entry.buffer?.length || 0;
      store.delete(id);
    } catch (e) {
      log.err(`antidelete error: ${e.message}`);
    }
  }
}

async function reportDeleted(sock, jid, entry, deleter) {
  const sender = entry.key.participant || entry.key.remoteJid;
  const senderNum = String(sender).split('@')[0].split(':')[0];
  const mentions = [sender];
  const tail = deleter && deleter !== sender ? `\n(dihapus oleh @${String(deleter).split('@')[0].split(':')[0]})` : '';
  if (tail) mentions.push(deleter);
  const head = `*Pesan dihapus* dari @${senderNum}${entry.name ? ` (${entry.name})` : ''}${tail}`;
  const body = entry.text ? `\n\n${entry.text}` : '';

  if (entry.type && entry.buffer) {
    const cap = `${head}${body}`;
    const t = entry.type;
    if (t === 'image') await sock.sendMessage(jid, { image: entry.buffer, caption: cap, mentions });
    else if (t === 'video') await sock.sendMessage(jid, { video: entry.buffer, caption: cap, mentions });
    else if (t === 'document') await sock.sendMessage(jid, { document: entry.buffer, mimetype: entry.media?.mimetype || 'application/octet-stream', fileName: entry.media?.fileName || 'file', caption: cap, mentions });
    else {
      await sock.sendMessage(jid, { text: cap, mentions });
      if (t === 'audio') await sock.sendMessage(jid, { audio: entry.buffer, mimetype: entry.media?.mimetype || 'audio/ogg; codecs=opus', ptt: !!entry.media?.ptt });
      else if (t === 'sticker') await sock.sendMessage(jid, { sticker: entry.buffer });
    }
  } else if (entry.type) {
    await sock.sendMessage(jid, { text: `${head}\nTipe: ${entry.type}${body}\n_(media tidak tersimpan: terlalu besar / gagal diunduh)_`, mentions });
  } else {
    await sock.sendMessage(jid, { text: `${head}${body}`, mentions });
  }
  log.ok(`antidelete: pesan ${entry.key.id} di ${jid} dipulihkan`);
}
