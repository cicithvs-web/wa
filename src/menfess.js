import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadMediaMessage, jidNormalizedUser } from '@whiskeysockets/baileys';
import { log, logger } from './config.js';
import { safeSend, rememberSentMessage } from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MENFESS_FILE = path.join(__dirname, '..', 'menfess_state.json');

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 jam
const COOLDOWN_MS = 45_000; // 45 detik antar menfess baru per pengirim
const MAX_LINKED_MSGS = 600;

let state = {
  enabled: true,
  sessions: {}, // sessionId -> { id, senderJid, targetJid, alias, status: 'pending'|'active', createdAt, lastActivity }
  blocked: {},  // targetJid -> [senderJid, ...]
};

// Cooldown in-memory: senderJid -> timestamp
const cooldownMap = new Map();

// Peta sinkronisasi reply 2 arah (in-memory):
// msgId -> { peerJid, peerMsg }  (peerMsg = { key, message } minimal untuk parameter `quoted`)
const replyLinkMap = new Map();

function loadState() {
  try {
    if (!fs.existsSync(MENFESS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(MENFESS_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      state.enabled = typeof raw.enabled === 'boolean' ? raw.enabled : true;
      state.sessions = raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
      state.blocked = raw.blocked && typeof raw.blocked === 'object' ? raw.blocked : {};
      pruneExpiredSessions(false);
      log.dim(`💌 Loaded menfess state (${Object.keys(state.sessions).length} sessions)`);
    }
  } catch (_) {}
}

function saveState() {
  try {
    fs.writeFileSync(MENFESS_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) {
    log.warn(`Gagal simpan menfess_state.json: ${e.message}`);
  }
}

function pruneExpiredSessions(persist = true) {
  const now = Date.now();
  let changed = false;
  for (const [id, s] of Object.entries(state.sessions)) {
    if (!s || (now - (s.lastActivity || s.createdAt || 0)) > SESSION_TTL_MS) {
      delete state.sessions[id];
      changed = true;
    }
  }
  if (changed && persist) saveState();
}

loadState();

// ============================================================
// NORMALISASI NOMOR INTERNASIONAL
// ============================================================
export function normalizeIntlPhone(raw) {
  const trimmed = String(raw || '').trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits || digits.length < 7 || digits.length > 15) return null;

  // Format lokal Indonesia 08xxxx -> 628xxxx (jika tidak diawali +)
  if (!hasPlus && digits.startsWith('08')) {
    return '62' + digits.slice(1);
  }
  // Format lokal lain 0xxxx tanpa + (mis. 00... internasional)
  if (digits.startsWith('00') && digits.length > 9) {
    return digits.slice(2);
  }
  return digits;
}

// ============================================================
// LINK MESSAGE IDS FOR 2-WAY QUOTED REPLY MIRRORING
// ============================================================
function makeMinimalQuote(msg) {
  if (!msg?.key || !msg?.message) return null;
  return {
    key: {
      remoteJid: msg.key.remoteJid,
      fromMe: !!msg.key.fromMe,
      id: msg.key.id,
      ...(msg.key.participant ? { participant: msg.key.participant } : {}),
    },
    message: msg.message,
  };
}

export function linkMenfessMessages(msgA, msgB) {
  const idA = msgA?.key?.id;
  const idB = msgB?.key?.id;
  const qA = makeMinimalQuote(msgA);
  const qB = makeMinimalQuote(msgB);
  if (!idA || !idB || !qA || !qB) return;

  replyLinkMap.set(idA, { peerJid: qB.key.remoteJid, peerMsg: qB });
  replyLinkMap.set(idB, { peerJid: qA.key.remoteJid, peerMsg: qA });

  // Jaga ukuran map agar tidak bengkak
  if (replyLinkMap.size > MAX_LINKED_MSGS) {
    const excess = replyLinkMap.size - MAX_LINKED_MSGS;
    let i = 0;
    for (const k of replyLinkMap.keys()) {
      replyLinkMap.delete(k);
      if (++i >= excess) break;
    }
  }
}

export function resolveMirroredQuote(msg, expectedPeerJid) {
  const ctx =
    msg.message?.extendedTextMessage?.contextInfo ||
    msg.message?.imageMessage?.contextInfo ||
    msg.message?.audioMessage?.contextInfo ||
    msg.message?.videoMessage?.contextInfo ||
    null;
  const stanzaId = ctx?.stanzaId;
  if (!stanzaId) return null;

  const linked = replyLinkMap.get(stanzaId);
  if (!linked) return null;
  if (expectedPeerJid && jidNormalizedUser(linked.peerJid) !== jidNormalizedUser(expectedPeerJid)) {
    return null;
  }
  return linked.peerMsg;
}

// ============================================================
// STATUS, COOLDOWN, BLOCK & SESSION HELPERS
// ============================================================
export function isMenfessEnabled() {
  return !!state.enabled;
}

export function setMenfessEnabled(val) {
  state.enabled = !!val;
  saveState();
  return state.enabled;
}

export function getMenfessStats() {
  pruneExpiredSessions(false);
  const all = Object.values(state.sessions);
  return {
    enabled: state.enabled,
    totalSessions: all.length,
    activeSessions: all.filter((s) => s.status === 'active').length,
    pendingSessions: all.filter((s) => s.status === 'pending').length,
  };
}

export function checkCooldown(senderJid) {
  const key = jidNormalizedUser(senderJid);
  const last = cooldownMap.get(key) || 0;
  const remainMs = COOLDOWN_MS - (Date.now() - last);
  if (remainMs > 0) return Math.ceil(remainMs / 1000);
  return 0;
}

export function markCooldown(senderJid) {
  cooldownMap.set(jidNormalizedUser(senderJid), Date.now());
}

export function isBlockedByTarget(targetJid, senderJid) {
  const tKey = jidNormalizedUser(targetJid);
  const sKey = jidNormalizedUser(senderJid);
  const list = state.blocked[tKey];
  return Array.isArray(list) && list.includes(sKey);
}

export function blockSenderForTarget(targetJid, senderJid) {
  const tKey = jidNormalizedUser(targetJid);
  const sKey = jidNormalizedUser(senderJid);
  if (!Array.isArray(state.blocked[tKey])) state.blocked[tKey] = [];
  if (!state.blocked[tKey].includes(sKey)) {
    state.blocked[tKey].push(sKey);
    saveState();
  }
}

export function findSessionByJid(jid) {
  pruneExpiredSessions(false);
  const norm = jidNormalizedUser(jid);
  let latest = null;
  for (const s of Object.values(state.sessions)) {
    if (s.senderJid === norm || s.targetJid === norm) {
      if (!latest || (s.lastActivity || 0) > (latest.lastActivity || 0)) {
        latest = s;
      }
    }
  }
  return latest;
}

export function createMenfessSession({ senderJid, targetJid, alias = 'Anonim' }) {
  pruneExpiredSessions(false);
  const sNorm = jidNormalizedUser(senderJid);
  const tNorm = jidNormalizedUser(targetJid);

  // Hapus sesi lama yang melibatkan pasangan sama
  for (const [id, s] of Object.entries(state.sessions)) {
    if (
      (s.senderJid === sNorm && s.targetJid === tNorm) ||
      (s.senderJid === tNorm && s.targetJid === sNorm)
    ) {
      delete state.sessions[id];
    }
  }

  const id = `mf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const now = Date.now();
  const session = {
    id,
    senderJid: sNorm,
    targetJid: tNorm,
    alias: String(alias || 'Anonim').trim().slice(0, 32) || 'Anonim',
    status: 'pending',
    createdAt: now,
    lastActivity: now,
  };
  state.sessions[id] = session;
  saveState();
  return session;
}

export function acceptMenfessSession(targetJid) {
  const norm = jidNormalizedUser(targetJid);
  const session = findSessionByJid(norm);
  if (!session) return null;
  session.status = 'active';
  session.lastActivity = Date.now();
  saveState();
  return session;
}

export function endMenfessSession(jid) {
  const session = findSessionByJid(jid);
  if (!session) return null;
  delete state.sessions[session.id];
  saveState();
  return session;
}

// ============================================================
// RELAY PESAN LIVE CHAT ANONIM (Teks, Foto, VN + Forwarded + Reply Mirror)
// ============================================================
export async function relayMenfessMessage(sock, msg, session) {
  const fromJid = jidNormalizedUser(msg.key?.remoteJid || '');
  const isSender = fromJid === session.senderJid;
  const peerJid = isSender ? session.targetJid : session.senderJid;

  session.lastActivity = Date.now();
  saveState();

  const forwardedCtx = {
    isForwarded: true,
    forwardingScore: 1,
  };

  const mirroredQuote = resolveMirroredQuote(msg, peerJid);
  const sendOpts = mirroredQuote ? { quoted: mirroredQuote } : {};

  const imageMsg = msg.message?.imageMessage || null;
  const audioMsg = msg.message?.audioMessage || null;
  const textMsg = (
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text || ''
  ).trim();

  let sent = null;

  if (imageMsg) {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
    const caption = (imageMsg.caption || '').trim();
    sent = await sock.sendMessage(
      peerJid,
      {
        image: buffer,
        mimetype: imageMsg.mimetype || 'image/jpeg',
        ...(caption ? { caption } : {}),
        contextInfo: forwardedCtx,
      },
      sendOpts
    );
  } else if (audioMsg) {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );
    sent = await sock.sendMessage(
      peerJid,
      {
        audio: buffer,
        mimetype: audioMsg.mimetype || 'audio/ogg; codecs=opus',
        ptt: Boolean(audioMsg.ptt),
        contextInfo: forwardedCtx,
      },
      sendOpts
    );
  } else if (textMsg) {
    sent = await sock.sendMessage(
      peerJid,
      {
        text: textMsg,
        contextInfo: forwardedCtx,
      },
      sendOpts
    );
  } else {
    await safeSend(sock, fromJid, {
      text: 'Menfess live chat saat ini mendukung *teks*, *foto*, dan *VN/audio*.',
      quoted: msg,
    });
    return false;
  }

  if (sent) {
    rememberSentMessage(sent);
    linkMenfessMessages(msg, sent);
    await safeSend(sock, fromJid, { react: { text: '📨', key: msg.key } });
    return true;
  }
  return false;
}

// ============================================================
// KIRIM PAYLOAD AWAL MENFESS (Forwarded: Teks / Foto / VN)
// ============================================================
export async function sendForwardedMenfessPayload(sock, targetJid, {
  text = '',
  mediaType = null,
  mediaBuffer = null,
  mimetype = '',
  isPtt = false,
  sourceMsg = null,
}) {
  const forwardedCtx = {
    isForwarded: true,
    forwardingScore: 1,
  };

  let sent = null;
  if (mediaType === 'image' && mediaBuffer) {
    sent = await sock.sendMessage(targetJid, {
      image: mediaBuffer,
      mimetype: mimetype || 'image/jpeg',
      ...(text ? { caption: text } : {}),
      contextInfo: forwardedCtx,
    });
  } else if (mediaType === 'audio' && mediaBuffer) {
    sent = await sock.sendMessage(targetJid, {
      audio: mediaBuffer,
      mimetype: mimetype || 'audio/ogg; codecs=opus',
      ptt: Boolean(isPtt),
      contextInfo: forwardedCtx,
    });
    if (text) {
      const sentTxt = await sock.sendMessage(targetJid, {
        text,
        contextInfo: forwardedCtx,
      });
      if (sentTxt) {
        rememberSentMessage(sentTxt);
        if (sourceMsg) linkMenfessMessages(sourceMsg, sentTxt);
      }
    }
  } else if (text) {
    sent = await sock.sendMessage(targetJid, {
      text,
      contextInfo: forwardedCtx,
    });
  }

  if (sent) {
    rememberSentMessage(sent);
    if (sourceMsg) linkMenfessMessages(sourceMsg, sent);
  }
  return sent;
}
