import { CONFIG, log, stats, logger } from './config.js';
import { safeSend, reactToMessage, safeDownloadMedia } from './helpers.js';

//----------MEDIA HELPERS----------
export function hasValidMediaSource(media) {
  return Boolean(media && (media.directPath || media.url));
}

// Buka wrapper ephemeral / viewOnce pada sebuah proto.Message
export function unwrapMessageContainer(rawMessage) {
  let cur = rawMessage || null;
  for (let i = 0; i < 4 && cur; i++) {
    if (cur.ephemeralMessage?.message) {
      cur = cur.ephemeralMessage.message;
    } else if (cur.viewOnceMessageV2?.message) {
      cur = cur.viewOnceMessageV2.message;
    } else if (cur.viewOnceMessage?.message) {
      cur = cur.viewOnceMessage.message;
    } else if (cur.viewOnceMessageV2Extension?.message) {
      cur = cur.viewOnceMessageV2Extension.message;
    } else {
      break;
    }
  }
  return cur;
}

// Entry cache View Once dianggap "usable" kalau punya buffer ATAU sumber media (directPath/url + mediaKey)
export function isUsableVoEntry(entry) {
  if (!entry) return false;
  if (entry.buffer && entry.buffer.length > 0) return true;
  const m = entry.vo?.media;
  return Boolean(m && hasValidMediaSource(m) && m.mediaKey && m.mediaKey.length);
}

// Ambil media image/video/audio apa pun (walau flag viewOnce sudah di-strip oleh WA di quotedMessage)
export function extractAnyMedia(msg) {
  const inner = unwrapMessageContainer(msg?.message);
  if (!inner) return null;
  let media = null, type = null;
  if (inner.imageMessage)      { media = inner.imageMessage; type = 'image'; }
  else if (inner.videoMessage) { media = inner.videoMessage; type = 'video'; }
  else if (inner.audioMessage) { media = inner.audioMessage; type = 'audio'; }
  if (!media) return null;
  return {
    type,
    media,
    msg,
    sender : msg.key?.participant || msg.key?.remoteJid || null,
    chatJid: msg.key?.remoteJid,
    msgId: msg.key?.id,
  };
}

//----------VIEW ONCE PLACEHOLDER (unavailable view_once dari server WA)----------
// Baileys v7: kalau server WA menolak mengirim isi View Once ke perangkat tertaut,
// pesan datang TANPA msg.message tapi key.isViewOnce = true.
const voPlaceholders = new Map(); // jid -> { key, ts }

export function rememberViewOncePlaceholder(msg) {
  const jid = msg?.key?.remoteJid;
  if (!jid || !msg.key?.id) return;
  voPlaceholders.set(jid, { key: { ...msg.key }, ts: Date.now() });
  if (voPlaceholders.size > 200) voPlaceholders.delete(voPlaceholders.keys().next().value);
}

export function getViewOncePlaceholder(jid) {
  return jid ? voPlaceholders.get(jid) || null : null;
}

//----------EXTRACT VIEW ONCE-----------
export function extractViewOnce(msg) {
  if (!msg?.message) return null;

  const m = msg.message;
  let media = null;
  let type  = null;

  const wrapper =
    m.viewOnceMessageV2          ||
    m.viewOnceMessage            ||
    m.viewOnceMessageV2Extension ||
    null;

  if (wrapper?.message) {
    const inner = wrapper.message;
    if (inner.imageMessage)      { media = inner.imageMessage; type = 'image'; }
    else if (inner.videoMessage) { media = inner.videoMessage; type = 'video'; }
    else if (inner.audioMessage) { media = inner.audioMessage; type = 'audio'; }
  }

  if (!media) {
    if (m.imageMessage?.viewOnce)      { media = m.imageMessage; type = 'image'; }
    else if (m.videoMessage?.viewOnce) { media = m.videoMessage; type = 'video'; }
    else if (m.audioMessage?.viewOnce) { media = m.audioMessage; type = 'audio'; }
  }

  if (!media && m.ephemeralMessage?.message) {
    const ep = m.ephemeralMessage.message;
    const epWrapper =
      ep.viewOnceMessageV2          ||
      ep.viewOnceMessage            ||
      ep.viewOnceMessageV2Extension ||
      null;
    if (epWrapper?.message) {
      const inner = epWrapper.message;
      if (inner.imageMessage)      { media = inner.imageMessage; type = 'image'; }
      else if (inner.videoMessage) { media = inner.videoMessage; type = 'video'; }
      else if (inner.audioMessage) { media = inner.audioMessage; type = 'audio'; }
    }
    if (!media) {
      if (ep.imageMessage?.viewOnce)      { media = ep.imageMessage; type = 'image'; }
      else if (ep.videoMessage?.viewOnce) { media = ep.videoMessage; type = 'video'; }
      else if (ep.audioMessage?.viewOnce) { media = ep.audioMessage; type = 'audio'; }
    }
  }

  if (!media || !type) return null;

  return {
    type,
    media,
    msg,
    sender : msg.key?.participant || msg.key?.remoteJid || null,
    chatJid: msg.key?.remoteJid,
    msgId: msg.key?.id,
  };
}

//----------MEDIA CACHE (semua media terbaru by msgId)----------
const recentMediaStore = new Map(); // msgId -> msg

export function cacheIncomingMedia(msg) {
  const id = msg?.key?.id;
  if (!id || !msg?.message) return;
  const inner = unwrapMessageContainer(msg.message);
  if (!inner) return;
  if (inner.imageMessage || inner.videoMessage || inner.audioMessage || inner.stickerMessage) {
    recentMediaStore.set(id, msg);
    if (recentMediaStore.size > 200) {
      const oldest = recentMediaStore.keys().next().value;
      recentMediaStore.delete(oldest);
    }
  }
}

export function getCachedMediaById(id) {
  return id ? recentMediaStore.get(id) || null : null;
}

//----------VIEW ONCE CACHE STORE + PDO RESEND WAITER----------
const viewOnceStore = new Map();       // msgId -> { vo, msg, buffer, downloadPromise, timestamp }
const lastViewOncePerChat = new Map(); // jid   -> { vo, msg, buffer, downloadPromise, timestamp }
const pendingVoWaiters = new Map();    // msgId -> Set<resolveFn>

function notifyVoWaiters(id, entry) {
  const waiters = pendingVoWaiters.get(id);
  if (!waiters) return;
  pendingVoWaiters.delete(id);
  for (const resolve of waiters) {
    try { resolve(entry); } catch (_) {}
  }
}

export function waitForViewOnce(id, timeoutMs = 10_000) {
  if (!id) return Promise.resolve(null);
  const existing = viewOnceStore.get(id);
  if (isUsableVoEntry(existing)) return Promise.resolve(existing);

  return new Promise((resolve) => {
    let set = pendingVoWaiters.get(id);
    if (!set) {
      set = new Set();
      pendingVoWaiters.set(id, set);
    }
    const timer = setTimeout(() => {
      set.delete(onDone);
      if (set.size === 0) pendingVoWaiters.delete(id);
      resolve(viewOnceStore.get(id) || null);
    }, timeoutMs);

    function onDone(entry) {
      clearTimeout(timer);
      resolve(entry);
    }
    set.add(onDone);
  });
}

// Minta HP utama mengirim ulang pesan View Once via PDO jika belum ada di cache
export async function requestAndWaitViewOnce(sock, key, timeoutMs = 10_000) {
  if (!key?.id) return null;
  // FIX: dulu entry lama yang TIDAK punya media langsung dikembalikan -> PDO tidak pernah dikirim.
  const existing = viewOnceStore.get(key.id);
  if (isUsableVoEntry(existing)) return existing;

  if (typeof sock?.requestPlaceholderResend === 'function') {
    const cleanKey = {
      remoteJid: key.remoteJid,
      fromMe: !!key.fromMe,
      id: key.id,
      ...(key.participant ? { participant: key.participant } : {}),
    };
    log.info(`Meminta ulang data View Once (${key.id}) dari HP utama (PDO)...`);
    // msgData ikut menyertakan messageTimestamp agar hasil PDO tidak bertimestamp 0
    sock.requestPlaceholderResend(cleanKey, {
      key: cleanKey,
      messageTimestamp: Math.floor(Date.now() / 1000),
    })
      .then((reqId) => log.dim(`PDO request id: ${reqId ?? '(sudah diminta / tidak dikirim)'}`))
      .catch((err) => log.dim(`requestPlaceholderResend error: ${err.message}`));
  } else {
    log.warn('sock.requestPlaceholderResend tidak tersedia di versi Baileys ini.');
  }

  return await waitForViewOnce(key.id, timeoutMs);
}

export function saveViewOnce(sock, msg) {
  const vo = extractViewOnce(msg);
  if (!vo) return null;

  const id = msg.key?.id;
  const jid = msg.key?.remoteJid;
  const entry = {
    vo,
    msg,
    buffer: null,
    downloadPromise: null,
    timestamp: Date.now(),
  };

  if (id) viewOnceStore.set(id, entry);
  if (jid) lastViewOncePerChat.set(jid, entry);

  log.dim(`VO cached id=${id} type=${vo.type} hasUrl=${!!vo.media.url} hasDirectPath=${!!vo.media.directPath}`);

  if (sock && hasValidMediaSource(vo.media)) {
    entry.downloadPromise = safeDownloadMedia(sock, msg, logger)
      .then((buf) => {
        if (buf && buf.length > 0) {
          entry.buffer = buf;
          log.dim(`Pre-downloaded VO ${id} (${(buf.length / 1024).toFixed(1)} KB)`);
        }
        return entry.buffer;
      })
      .catch((err) => {
        log.dim(`Pre-download VO failed: ${err.message}`);
        return null;
      });
  }

  if (id) notifyVoWaiters(id, entry);

  if (viewOnceStore.size > 150) {
    const oldestKey = viewOnceStore.keys().next().value;
    viewOnceStore.delete(oldestKey);
  }

  return vo;
}

export function getLastViewOnce(jid) {
  return lastViewOncePerChat.get(jid) || null;
}

export function getViewOnceById(id) {
  return viewOnceStore.get(id) || null;
}

export async function resolveViewOnceBuffer(sock, entry) {
  if (!entry) return null;
  if (entry.buffer && entry.buffer.length > 0) return entry.buffer;
  if (entry.downloadPromise) {
    const awaited = await entry.downloadPromise;
    if (awaited && awaited.length > 0) return awaited;
  }
  if (entry.vo && hasValidMediaSource(entry.vo.media)) {
    const buf = await safeDownloadMedia(sock, entry.msg, logger);
    if (buf && buf.length > 0) {
      entry.buffer = buf;
      return buf;
    }
  }
  return null;
}

//----------PROCESS VIEW ONCE----------
export async function processViewOnce(sock, data, triggerMsg = null, targetMsg = null) {
  const { type, media, msg, chatJid } = data;
  const mimetype = media.mimetype || (type === 'audio' ? 'audio/ogg; codecs=opus' : `${type}/unknown`);

  log.info(`View Once -> type: ${type} | chat: ${chatJid}`);

  const quoted = triggerMsg || targetMsg || msg;

  try {
    let buffer = data.buffer || null;

    if (!buffer && data.cacheEntry) {
      buffer = await resolveViewOnceBuffer(sock, data.cacheEntry);
    }

    if (!buffer) {
      if (!hasValidMediaSource(media)) {
        throw new Error(
          'Media View Once belum tersedia dari HP utama. Pastikan HP utama sedang online dan View Once belum habis dibuka sebelum bot menerimanya.'
        );
      }
      buffer = await safeDownloadMedia(sock, targetMsg || msg, logger);
    }

    if (!buffer || buffer.length === 0) throw new Error('Buffer media kosong.');

    stats.inc(type);
    log.ok(`Downloaded ${type} (${(buffer.length / 1024).toFixed(1)} KB)`);

    const origCaption = media.caption ? `\n${media.caption}` : '';
    const caption = `*View Once (${type})* · ${(buffer.length / 1024).toFixed(1)} KB${origCaption}`;
    const opts = { quoted };

    if (type === 'image') {
      await sock.sendMessage(chatJid, { image: buffer, caption, mimetype }, opts);
    } else if (type === 'video') {
      await sock.sendMessage(chatJid, { video: buffer, caption, mimetype }, opts);
    } else if (type === 'audio') {
      await sock.sendMessage(chatJid, {
        audio: buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
      }, opts);
    }

    if (CONFIG.AUTO_REACT && triggerMsg) {
      await reactToMessage(sock, triggerMsg, '✅');
    }

    log.ok(`Sent back ${type} to ${chatJid}`);
  } catch (err) {
    stats.failed++;
    log.err(`processViewOnce error: ${err.message}`);
    await safeSend(sock, chatJid, {
      text: `Gagal membuka View Once.\n${err.message}`,
      quoted,
    });
  }
}
