// ============================================================
// IMAGE FILTERS (sharp)
// ============================================================
// Reply foto + command (.blur, .grayscale, dst) -> bot olah fotonya.
// Support kombinasi: ".blur grayscale" -> dua filter sekaligus.
// ============================================================

import sharp from 'sharp';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { log, stats, logger } from './config.js';
import { safeSend } from './helpers.js';
import {
  getViewOnceById,
  resolveViewOnceBuffer,
  unwrapMessageContainer,
  hasValidMediaSource,
} from './viewonce.js';

export const FILTERS = {
  blur: {
    desc: 'Blur foto',
    apply: (img, arg) => {
      const sigma = Math.min(50, Math.max(0.3, parseFloat(arg) || 8));
      return img.blur(sigma);
    },
  },
  grayscale: {
    desc: 'Hitam-putih',
    apply: (img) => img.grayscale(),
  },
  flip: {
    desc: 'Mirror horizontal',
    apply: (img) => img.flop(),
  },
  flipv: {
    desc: 'Balik vertikal',
    apply: (img) => img.flip(),
  },
  rotate: {
    desc: 'Putar foto (derajat)',
    apply: (img, arg) => {
      const deg = parseFloat(arg);
      return img.rotate(Number.isFinite(deg) ? deg : 90);
    },
  },
  crop: {
    desc: 'Crop square tengah',
    apply: (img) => img,
  },
  dark: {
    desc: 'Gelapkan',
    apply: (img, arg) => {
      const mul = Math.min(1, Math.max(0.1, parseFloat(arg) || 0.6));
      return img.linear(mul, 0);
    },
  },
  bright: {
    desc: 'Cerahkan',
    apply: (img, arg) => {
      const mul = Math.min(3, Math.max(1, parseFloat(arg) || 1.4));
      return img.linear(mul, 0);
    },
  },
};

async function applyCrop(img, buffer) {
  const meta = await sharp(buffer).metadata();
  const size = Math.min(meta.width || 512, meta.height || 512);
  return img.resize(size, size, { fit: 'cover', position: 'centre' });
}

async function applyFilters(buffer, filterNames, argsMap) {
  let img = sharp(buffer);

  for (const name of filterNames) {
    const f = FILTERS[name];
    if (!f) continue;

    if (name === 'crop') {
      img = await applyCrop(img, buffer);
    } else {
      img = f.apply(img, argsMap[name]);
    }
  }

  return img.png().toBuffer();
}

export async function handleImageFilter(sock, msg, filterNames, argsMap = {}) {
  const jid = msg.key?.remoteJid;
  if (!jid) return false;

  try {
    const ctxInfo     = msg.message?.extendedTextMessage?.contextInfo;
    const quotedId    = ctxInfo?.stanzaId || null;
    const quotedMsg   = ctxInfo?.quotedMessage || null;
    const unwrappedQ  = unwrapMessageContainer(quotedMsg);
    const ownImage    = msg.message?.imageMessage || null;
    const cachedVo    = quotedId ? getViewOnceById(quotedId) : null;
    const quotedImage = unwrappedQ?.imageMessage || (cachedVo?.vo?.type === 'image' ? cachedVo.vo.media : null);

    if (!ownImage && !quotedImage) {
      await safeSend(sock, jid, {
        text:
          `Reply ke *foto* dengan command filter.\n\n` +
          `Contoh: *.blur* atau *.blur 15*\n` +
          `Kombinasi: *.blur grayscale*\n\n` +
          `Daftar filter: ${Object.keys(FILTERS).join(', ')}`,
        quoted: msg,
      });
      return false;
    }

    await safeSend(sock, jid, { react: { text: '⏳', key: msg.key } });

    let buffer = null;
    if (ownImage) {
      buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
    } else if (cachedVo?.vo?.type === 'image') {
      buffer = await resolveViewOnceBuffer(sock, cachedVo);
    }

    if (!buffer && unwrappedQ?.imageMessage) {
      if (!hasValidMediaSource(unwrappedQ.imageMessage)) {
        throw new Error('Foto tidak memiliki URL unduh (pesan dikirim sebelum bot aktif atau merupakan View Once yang dibatasi WhatsApp).');
      }
      const targetMsg = {
        key: { remoteJid: jid, id: quotedId, fromMe: false, participant: ctxInfo.participant },
        message: unwrappedQ,
      };
      buffer = await downloadMediaMessage(targetMsg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
    }

    if (!buffer || buffer.length === 0) {
      throw new Error('Buffer foto kosong.');
    }

    log.info(`Filter ${filterNames.join('+')} pada foto ${(buffer.length / 1024).toFixed(1)} KB`);

    const result = await applyFilters(buffer, filterNames, argsMap);

    const caption = `Filter: ${filterNames.join(' + ')}`;
    await sock.sendMessage(jid, { image: result, caption, mimetype: 'image/png' }, { quoted: msg });
    stats.inc('image');

    await safeSend(sock, jid, { react: { text: '✅', key: msg.key } });
    log.ok(`Filter ${filterNames.join('+')} berhasil`);
    return true;
  } catch (e) {
    log.err(`Filter error: ${e.message}`);
    await safeSend(sock, jid, {
      text: `Gagal memproses filter: ${e.message}`,
      quoted: msg,
    }).catch(() => {});
    return false;
  }
}

const FILTER_ALIASES = {
  gray: 'grayscale',
  bw: 'grayscale',
  rot: 'rotate',
};

export function parseFilterCommand(argsStr, primaryCmd = null) {
  const tokens = String(argsStr || '').trim().split(/\s+/).filter(Boolean);
  const resolvedPrimary = primaryCmd ? (FILTER_ALIASES[primaryCmd] || primaryCmd) : null;
  const names = resolvedPrimary ? [resolvedPrimary] : [];
  const args = {};
  let lastFilter = resolvedPrimary;

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    const resolved = FILTER_ALIASES[lower] || lower;
    if (FILTERS[resolved]) {
      if (!names.includes(resolved)) names.push(resolved);
      lastFilter = resolved;
    } else if (/^-?\d+(\.\d+)?$/.test(tok) && lastFilter) {
      args[lastFilter] = tok;
    }
  }

  return { names, args };
}
