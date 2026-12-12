import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { log } from './config.js';
import { safeSend } from './helpers.js';

const AUTO_REPLY_FILE = './auto_reply.json';
export const PHOTO_STORE_DIR = './ar_photos';

if (!fs.existsSync(PHOTO_STORE_DIR)) fs.mkdirSync(PHOTO_STORE_DIR, { recursive: true });

function loadAutoReplies() {
  try {
    if (fs.existsSync(AUTO_REPLY_FILE)) return JSON.parse(fs.readFileSync(AUTO_REPLY_FILE, 'utf8'));
  } catch (_) { /* ignore */ }
  return {};
}

export function saveAutoReplies(data) {
  try { fs.writeFileSync(AUTO_REPLY_FILE, JSON.stringify(data, null, 2)); } catch (_) {}
}

export const autoReplies = loadAutoReplies();
log.info(`Auto-reply loaded: ${Object.keys(autoReplies).length} entri`);

// Hash foto untuk dijadikan trigger key
export function photoHash(buffer) {
  return '__photo__' + crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 16);
}

// Kirim balasan auto-reply (teks atau foto)
export async function sendAutoReply(sock, jid, entry, quotedMsg) {
  try {
    const quoted = quotedMsg || undefined;

    if (entry.type === 'text') {
      await safeSend(sock, jid, { text: entry.value, quoted });

    } else if (entry.type === 'photo') {
      const filePath = path.join(PHOTO_STORE_DIR, entry.value);
      if (!fs.existsSync(filePath)) {
        await safeSend(sock, jid, { text: 'File foto balasan tidak ditemukan.', quoted: quotedMsg });
        return;
      }
      const buf = fs.readFileSync(filePath);
      await sock.sendMessage(jid, {
        image  : buf,
        caption: entry.caption || '',
      }, { quoted: quotedMsg });
    }
  } catch (e) {
    log.warn('sendAutoReply error: ' + e.message);
  }
}
