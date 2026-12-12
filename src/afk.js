import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AFK_FILE = path.join(__dirname, '..', 'afk_state.json');

const AFK_COOLDOWN_MS = 60_000; // maks 1 balasan AFK per menit per chat
const lastNotifiedMap = new Map(); // jid -> timestamp ms

let afkState = {
  active: false,
  reason: '',
  since: 0,
};

function loadAfk() {
  try {
    if (!fs.existsSync(AFK_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(AFK_FILE, 'utf8'));
    if (raw && typeof raw.active === 'boolean') {
      afkState = {
        active: raw.active,
        reason: String(raw.reason || ''),
        since: Number(raw.since || 0),
      };
    }
  } catch (_) {}
}

function saveAfk() {
  try {
    fs.writeFileSync(AFK_FILE, JSON.stringify(afkState, null, 2), 'utf8');
  } catch (e) {
    log.warn(`Gagal simpan afk_state.json: ${e.message}`);
  }
}

loadAfk();

export function formatAfkDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const parts = [];
  if (d) parts.push(`${d}h`);
  if (h) parts.push(`${h}j`);
  if (m) parts.push(`${m}m`);
  if (!d && !h && (s || !parts.length)) parts.push(`${s}d`);
  return parts.join(' ');
}

export function getAfkState() {
  return { ...afkState };
}

export function setAfk(reason = '') {
  afkState = {
    active: true,
    reason: String(reason || '').trim() || 'Sedang tidak di tempat',
    since: Date.now(),
  };
  lastNotifiedMap.clear();
  saveAfk();
  return getAfkState();
}

export function clearAfk() {
  if (!afkState.active) return null;
  const durationMs = Date.now() - (afkState.since || Date.now());
  const prev = {
    reason: afkState.reason,
    durationMs,
    durationText: formatAfkDuration(durationMs),
  };
  afkState = { active: false, reason: '', since: 0 };
  lastNotifiedMap.clear();
  saveAfk();
  return prev;
}

export function shouldNotifyAfk(jid) {
  if (!afkState.active) return false;
  const now = Date.now();
  const prev = lastNotifiedMap.get(jid) || 0;
  if (now - prev < AFK_COOLDOWN_MS) return false;
  lastNotifiedMap.set(jid, now);
  return true;
}

function extractUserPart(jid) {
  if (!jid || typeof jid !== 'string') return '';
  return jid.split('@')[0].split(':')[0];
}

export function isOwnerMentionedOrReplied(sock, msg) {
  const myIds = new Set(
    [sock?.user?.id, sock?.user?.lid, sock?.authState?.creds?.me?.id, sock?.authState?.creds?.me?.lid]
      .map(extractUserPart)
      .filter(Boolean)
  );
  if (!myIds.size) return false;

  const ctx =
    msg.message?.extendedTextMessage?.contextInfo ||
    msg.message?.imageMessage?.contextInfo ||
    msg.message?.videoMessage?.contextInfo ||
    msg.message?.audioMessage?.contextInfo ||
    msg.message?.stickerMessage?.contextInfo ||
    null;

  if (!ctx) return false;

  // Cek apakah reply ke pesan owner
  if (ctx.participant && myIds.has(extractUserPart(ctx.participant))) {
    return true;
  }

  // Cek apakah owner disebut di mentionedJid
  if (Array.isArray(ctx.mentionedJid)) {
    for (const mJid of ctx.mentionedJid) {
      if (myIds.has(extractUserPart(mJid))) return true;
    }
  }

  return false;
}
