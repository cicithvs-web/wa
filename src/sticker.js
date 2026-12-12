import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import sharp from 'sharp';
import webpmux from 'node-webpmux';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { log, stats, logger } from './config.js';
import { safeSend } from './helpers.js';

//----------TMP DIR----------
const TMP_DIR = path.join(process.cwd(), 'tmp');
if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });

// CONVERT BUFFER TO WEBP (untuk sticker)
export async function toWebpBuffer(buffer, isVideo = false) {
  if (isVideo) {
    return new Promise((resolve, reject) => {
      const tmpIn  = path.join(os.tmpdir(), `stk_in_${Date.now()}.mp4`);
      const tmpOut = path.join(os.tmpdir(), `stk_out_${Date.now()}.webp`);
      fs.writeFileSync(tmpIn, buffer);
      execFile('ffmpeg', [
        '-i', tmpIn,
        '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2',
        '-vcodec', 'libwebp',
        '-lossless', '0',
        '-qscale', '50',
        '-preset', 'default',
        '-loop', '0',
        '-an',
        '-vsync', '0',
        '-t', '5',
        tmpOut,
      ], (err) => {
        try { fs.unlinkSync(tmpIn); } catch (_) {}
        if (err) {
          try { fs.unlinkSync(tmpOut); } catch (_) {}
          return reject(new Error('ffmpeg error: ' + err.message));
        }
        const out = fs.readFileSync(tmpOut);
        try { fs.unlinkSync(tmpOut); } catch (_) {}
        resolve(out);
      });
    });
  } else {
    return await sharp(buffer)
      .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .webp()
      .toBuffer();
  }
}

export async function webpToMp4Buffer(buffer) {
  const ts       = Date.now();
  const frameDir = path.join(TMP_DIR, `frames_${ts}`);
  const tmpOut   = path.join(TMP_DIR, `stk_out_${ts}.mp4`);

  const cleanup = () => {
    try { fs.rmSync(frameDir, { recursive: true, force: true }); } catch (_) {}
    try { fs.unlinkSync(tmpOut); } catch (_) {}
  };

  try {
    fs.mkdirSync(frameDir, { recursive: true });

    const meta  = await sharp(buffer, { animated: true }).metadata();
    const pages = meta.pages || 1;
    const delay = meta.delay || [];
    log.dim(`WebP: ${pages} frame(s)`);

    for (let i = 0; i < pages; i++) {
      const frameBuf = await sharp(buffer, { animated: false, page: i })
        .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .png()
        .toBuffer();
      const framePath = path.join(frameDir, `frame_${String(i).padStart(4, '0')}.png`);
      fs.writeFileSync(framePath, frameBuf);
    }

    const avgDelay = delay.length > 0
      ? delay.reduce((a, b) => a + b, 0) / delay.length
      : 100;
    const fps = Math.max(1, Math.min(30, Math.round(1000 / avgDelay)));
    log.dim(`FPS: ${fps}`);

    const ffmpegArgs = pages <= 1
      ? ['-y', '-loop', '1', '-i', path.join(frameDir, 'frame_0000.png'),
         '-vf', 'format=yuv420p', '-c:v', 'libx264', '-preset', 'fast',
         '-crf', '28', '-t', '2', '-movflags', '+faststart', '-an', tmpOut]
      : ['-y', '-framerate', String(fps),
         '-i', path.join(frameDir, 'frame_%04d.png'),
         '-vf', 'format=yuv420p', '-c:v', 'libx264', '-preset', 'fast',
         '-crf', '28', '-movflags', '+faststart', '-an', tmpOut];

    await new Promise((resolve, reject) => {
      execFile('ffmpeg', ffmpegArgs, { maxBuffer: 100 * 1024 * 1024 }, (err, _o, stderr) => {
        if (err) {
          const hint = (stderr || '').split('\n')
            .filter(l => /error|invalid/i.test(l)).slice(0, 2).join(' | ');
          return reject(new Error('ffmpeg error: ' + (hint || err.message)));
        }
        resolve();
      });
    });

    const out = fs.readFileSync(tmpOut);
    cleanup();
    return out;
  } catch (e) {
    cleanup();
    throw e;
  }
}

//----------CONVERT VIDEO TO SQUARE PTV (VIDEO NOTE BULAT)----------
export async function convertVideoToPtv(buffer) {
  return new Promise((resolve, reject) => {
    const ts = Date.now();
    const tmpIn  = path.join(TMP_DIR, `ptv_in_${ts}.mp4`);
    const tmpOut = path.join(TMP_DIR, `ptv_out_${ts}.mp4`);
    fs.writeFileSync(tmpIn, buffer);

    const args = [
      '-y', '-i', tmpIn,
      '-t', '60',
      '-vf', 'crop=min(iw\\,ih):min(iw\\,ih),scale=384:384,format=yuv420p',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '1',
      '-movflags', '+faststart',
      tmpOut,
    ];

    execFile('ffmpeg', args, { maxBuffer: 100 * 1024 * 1024 }, (err, _stdout, stderr) => {
      try { fs.unlinkSync(tmpIn); } catch (_) {}
      if (err) {
        try { fs.unlinkSync(tmpOut); } catch (_) {}
        const hint = (stderr || '').split('\n').filter(l => /error|invalid/i.test(l)).slice(0, 2).join(' | ');
        return reject(new Error('ffmpeg error: ' + (hint || err.message)));
      }
      try {
        const out = fs.readFileSync(tmpOut);
        fs.unlinkSync(tmpOut);
        resolve(out);
      } catch (readErr) {
        reject(readErr);
      }
    });
  });
}

//----------SEND STICKER----------
export async function sendSticker(sock, jid, buffer, quoted = null, isVideo = false, wm = null) {
  try {
    log.info(`Converting to WebP sticker (isVideo=${isVideo})...`);
    let stickerBuf = await toWebpBuffer(buffer, isVideo);
    if (wm) {
      try {
        stickerBuf = await addWatermark(stickerBuf, wm);
      } catch (err) {
        log.warn(`Failed to add watermark to sticker: ${err.message}`);
      }
    }
    await sock.sendMessage(
      jid,
      { sticker: stickerBuf, mimetype: 'image/webp' },
      quoted ? { quoted } : {}
    );
    stats.inc('sticker');
    log.ok(`✅ Sticker sent (${(stickerBuf.length / 1024).toFixed(1)} KB)`);
    return true;
  } catch (e) {
    log.warn(`Sticker failed: ${e.message}`);
    throw e;
  }
}

//------CONVERT STICKER TO MEDIA------
export async function convertStickerToMedia(sock, jid, msg, type = 'image') {
  try {
    log.info(`🔄 Converting sticker to ${type}...`);

    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    );

    if (!buffer || buffer.length === 0) {
      throw new Error('Buffer kosong');
    }

    log.ok(`Sticker downloaded (${(buffer.length / 1024).toFixed(1)} KB)`);

    const caption = `Sticker -> ${type}`;

    if (type === 'image') {
      const png = await sharp(buffer).png().toBuffer();
      await sock.sendMessage(jid, { image: png, caption, mimetype: 'image/png' });
    } else if (type === 'video') {
      await safeSend(sock, jid, { text: 'Mengonversi stiker ke video...' });
      const mp4 = await webpToMp4Buffer(buffer);
      await sock.sendMessage(jid, { video: mp4, caption, mimetype: 'video/mp4' });
    }

    log.ok(`Converted sticker to ${type}`);
    return true;
  } catch (e) {
    log.err(`Convert failed: ${e.message}`);
    await safeSend(sock, jid, { text: `Gagal konversi: ${e.message}` });
    return false;
  }
}

//------CONVERT MEDIA TO AUDIO / VN------
export async function convertMediaToAudio(buffer, isVn = false) {
  return new Promise((resolve, reject) => {
    const ts = Date.now();
    const tmpIn = path.join(TMP_DIR, `aud_in_${ts}`);
    const ext = isVn ? 'ogg' : 'mp3';
    const tmpOut = path.join(TMP_DIR, `aud_out_${ts}.${ext}`);

    fs.writeFileSync(tmpIn, buffer);

    const args = isVn
      ? ['-y', '-i', tmpIn, '-vn', '-map_metadata', '-1',
         '-c:a', 'libopus', '-b:a', '64k', '-ac', '1', '-ar', '48000',
         '-application', 'voip', '-f', 'ogg', tmpOut]
      : ['-y', '-i', tmpIn, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', tmpOut];

    execFile('ffmpeg', args, (err, _stdout, stderr) => {
      try { fs.unlinkSync(tmpIn); } catch (_) {}
      if (err) {
        try { fs.unlinkSync(tmpOut); } catch (_) {}
        const hint = (stderr || '').split('\n').filter(l => /error|invalid/i.test(l)).slice(0, 2).join(' | ');
        return reject(new Error('ffmpeg error: ' + (hint || err.message)));
      }
      try {
        const out = fs.readFileSync(tmpOut);
        fs.unlinkSync(tmpOut);
        resolve(out);
      } catch (readErr) {
        reject(readErr);
      }
    });
  });
}

//------WATERMARK STICKER (wm)------
export function buildExifBuffer(pack, author, categories = ['']) {
  const json = {
    'sticker-pack-id': crypto.randomBytes(32).toString('hex'),
    'sticker-pack-name': pack,
    'sticker-pack-publisher': author,
    emojis: categories,
  };
  const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');

  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00,
    0x41, 0x57,
    0x07, 0x00,
    0x00, 0x00, 0x00, 0x00,
    0x16, 0x00, 0x00, 0x00,
  ]);
  const exif = Buffer.concat([exifAttr, jsonBuf]);
  exif.writeUIntLE(jsonBuf.length, 14, 4);
  return exif;
}

export async function addWatermark(buffer, text) {
  let pack = 'Sticker';
  let author = String(text || '').trim();
  const sep = String(text || '').indexOf('|');
  if (sep !== -1) {
    pack = String(text).slice(0, sep).trim() || 'Sticker';
    author = String(text).slice(sep + 1).trim() || author;
  }

  const img = new webpmux.Image();
  try {
    await img.load(buffer);
  } catch (_) {
    const webpBuf = await sharp(buffer, { animated: true }).webp().toBuffer();
    await img.load(webpBuf);
  }
  img.exif = buildExifBuffer(pack, author);
  return await img.save(null);
}

// ============================================================
// STICKER MEME (.smeme), BRAT (.brat), & COMPRESS (.compress)
// ============================================================
function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wrapTextLines(text, maxCharsPerLine) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (w.length > maxCharsPerLine) {
      if (cur) { lines.push(cur); cur = ''; }
      for (let i = 0; i < w.length; i += maxCharsPerLine) {
        lines.push(w.slice(i, i + maxCharsPerLine));
      }
      continue;
    }
    const candidate = cur ? `${cur} ${w}` : w;
    if (candidate.length <= maxCharsPerLine) {
      cur = candidate;
    } else {
      if (cur) lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

export async function createStickerMeme(buffer, topText = '', bottomText = '') {
  const top = String(topText || '').trim().toUpperCase();
  const bottom = String(bottomText || '').trim().toUpperCase();

  const pickSize = (txt) => {
    if (txt.length > 48) return { size: 28, maxChars: 24 };
    if (txt.length > 26) return { size: 34, maxChars: 19 };
    return { size: 42, maxChars: 15 };
  };

  const topCfg = pickSize(top);
  const botCfg = pickSize(bottom);
  const topLines = wrapTextLines(top, topCfg.maxChars).slice(0, 3);
  const botLines = wrapTextLines(bottom, botCfg.maxChars).slice(0, 3);

  const topSvg = topLines.map((line, i) => {
    const y = 26 + (i + 1) * Math.round(topCfg.size * 1.12);
    return `<text x="256" y="${y}" text-anchor="middle" font-size="${topCfg.size}" font-weight="900" font-family="Impact, 'Arial Black', 'DejaVu Sans', sans-serif" fill="#FFFFFF" stroke="#000000" stroke-width="7" stroke-linejoin="round" paint-order="stroke fill">${escapeXml(line)}</text>`;
  }).join('');

  const botLineH = Math.round(botCfg.size * 1.12);
  const botStartY = 512 - 22 - (botLines.length - 1) * botLineH;
  const botSvg = botLines.map((line, i) => {
    const y = botStartY + i * botLineH;
    return `<text x="256" y="${y}" text-anchor="middle" font-size="${botCfg.size}" font-weight="900" font-family="Impact, 'Arial Black', 'DejaVu Sans', sans-serif" fill="#FFFFFF" stroke="#000000" stroke-width="7" stroke-linejoin="round" paint-order="stroke fill">${escapeXml(line)}</text>`;
  }).join('');

  const overlaySvg = Buffer.from(
    `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">${topSvg}${botSvg}</svg>`
  );

  const baseBuf = await sharp(buffer)
    .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

  return await sharp(baseBuf)
    .composite([{ input: overlaySvg, top: 0, left: 0 }])
    .webp({ quality: 85 })
    .toBuffer();
}

export async function createBratSticker(text) {
  const clean = String(text || '').trim().toLowerCase().slice(0, 180);
  if (!clean) throw new Error('Teks brat tidak boleh kosong.');

  // Pilih ukuran font otomatis agar pas di kotak 512x512 dengan padding 38px
  let fontSize = 76;
  let maxChars = 10;
  let lines = [];
  for (const preset of [
    { size: 80, maxChars: 9, maxLines: 4 },
    { size: 64, maxChars: 12, maxLines: 5 },
    { size: 52, maxChars: 15, maxLines: 6 },
    { size: 42, maxChars: 19, maxLines: 8 },
    { size: 34, maxChars: 24, maxLines: 10 },
  ]) {
    const attempt = wrapTextLines(clean, preset.maxChars);
    if (attempt.length <= preset.maxLines) {
      fontSize = preset.size;
      maxChars = preset.maxChars;
      lines = attempt;
      break;
    }
    fontSize = preset.size;
    maxChars = preset.maxChars;
    lines = attempt.slice(0, preset.maxLines);
  }

  const lineH = Math.round(fontSize * 1.18);
  const totalH = lines.length * lineH;
  const startY = Math.max(46 + fontSize, Math.round((512 - totalH) / 2 + fontSize * 0.85));

  const textSvg = lines.map((line, i) => {
    const y = startY + i * lineH;
    return `<text x="38" y="${y}" font-size="${fontSize}" font-weight="500" letter-spacing="-1.5" font-family="Arial, Helvetica, 'DejaVu Sans', sans-serif" fill="#000000">${escapeXml(line)}</text>`;
  }).join('');

  const svg = Buffer.from(
    `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">` +
    `<rect width="512" height="512" fill="#FFFFFF"/>` +
    textSvg +
    `</svg>`
  );

  // Sedikit blur halus khas estetika stiker brat
  return await sharp(svg)
    .blur(0.9)
    .webp({ quality: 85 })
    .toBuffer();
}

const QC_THEMES = {
  dark:  { bubble: '#202c33', text: '#e9edef', time: '#8696a0', nameLight: false },
  white: { bubble: '#ffffff', text: '#111b21', time: '#667781', nameLight: true },
  light: { bubble: '#ffffff', text: '#111b21', time: '#667781', nameLight: true },
  green: { bubble: '#005c4b', text: '#e9edef', time: '#a6c9c2', nameLight: false },
  hijau: { bubble: '#005c4b', text: '#e9edef', time: '#a6c9c2', nameLight: false },
  blue:  { bubble: '#1e3a8a', text: '#f8fafc', time: '#93c5fd', nameLight: false },
  biru:  { bubble: '#1e3a8a', text: '#f8fafc', time: '#93c5fd', nameLight: false },
  pink:  { bubble: '#831843', text: '#fdf2f8', time: '#f9a8d4', nameLight: false },
};

const QC_NAME_COLORS_DARK  = ['#53bdeb', '#25d366', '#ffb74d', '#f472b6', '#a78bfa', '#34d399', '#fb7185'];
const QC_NAME_COLORS_LIGHT = ['#0284c7', '#059669', '#d97706', '#db2777', '#7c3aed', '#0d9488', '#e11d48'];
const QC_AVATAR_BG         = ['#00a884', '#7c3aed', '#0284c7', '#d97706', '#db2777', '#059669', '#e11d48'];

function hashStringIdx(str, mod) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return h % mod;
}

export async function createQuoteSticker({
  name = 'User',
  text = '',
  avatarBuffer = null,
  theme = 'dark',
  time = '',
} = {}) {
  const cleanName = String(name || 'User').trim().slice(0, 28) || 'User';
  const cleanText = String(text || '').trim().slice(0, 260);
  if (!cleanText) throw new Error('Teks quote tidak boleh kosong.');

  const pal = QC_THEMES[String(theme || 'dark').toLowerCase()] || QC_THEMES.dark;
  const nameColor = pal.nameLight
    ? QC_NAME_COLORS_LIGHT[hashStringIdx(cleanName, QC_NAME_COLORS_LIGHT.length)]
    : QC_NAME_COLORS_DARK[hashStringIdx(cleanName, QC_NAME_COLORS_DARK.length)];
  const avBg = QC_AVATAR_BG[hashStringIdx(cleanName, QC_AVATAR_BG.length)];

  const fontSize = cleanText.length > 130 ? 19 : 22;
  const maxChars = cleanText.length > 130 ? 27 : 23;
  const lineH = Math.round(fontSize * 1.32);

  // Preserve manual newlines lalu wrap per paragraf
  const lines = [];
  for (const para of cleanText.split(/\r?\n/)) {
    const wrapped = wrapTextLines(para, maxChars);
    if (!wrapped.length) lines.push('');
    else lines.push(...wrapped);
    if (lines.length >= 8) break;
  }
  const finalLines = lines.slice(0, 8);

  const longestLine = Math.max(
    cleanName.length + 2,
    ...finalLines.map((l) => l.length)
  );
  const bubbleW = Math.min(390, Math.max(210, Math.round(longestLine * (fontSize * 0.58) + 46)));
  const bubbleH = Math.min(440, 56 + finalLines.length * lineH + 26);

  const avSize = 68;
  const avX = 18;
  const bubbleX = avX + avSize + 16;
  const bubbleY = Math.max(24, Math.round((512 - bubbleH) / 2));
  const avY = bubbleY;

  const initial = cleanName.charAt(0).toUpperCase() || '?';
  const fallbackAvatarSvg = !avatarBuffer
    ? `<circle cx="${avX + avSize / 2}" cy="${avY + avSize / 2}" r="${avSize / 2}" fill="${avBg}"/>` +
      `<text x="${avX + avSize / 2}" y="${avY + avSize / 2 + 11}" text-anchor="middle" font-size="30" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif" fill="#ffffff">${escapeXml(initial)}</text>`
    : '';

  const textLinesSvg = finalLines.map((line, i) => {
    const y = bubbleY + 56 + i * lineH;
    return `<text x="${bubbleX + 20}" y="${y}" font-size="${fontSize}" font-weight="400" font-family="DejaVu Sans, Arial, sans-serif" fill="${pal.text}">${escapeXml(line)}</text>`;
  }).join('');

  const timeStr = time || new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', hour12: false });

  const svg = Buffer.from(
    `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">` +
    `<defs><filter id="sh" x="-10%" y="-10%" width="125%" height="125%"><feDropShadow dx="0" dy="4" stdDeviation="6" flood-color="#000000" flood-opacity="0.25"/></filter></defs>` +
    `<g filter="url(#sh)">` +
    fallbackAvatarSvg +
    `<path d="M ${bubbleX - 10} ${bubbleY} L ${bubbleX + 8} ${bubbleY} L ${bubbleX + 8} ${bubbleY + 20} Z" fill="${pal.bubble}"/>` +
    `<rect x="${bubbleX}" y="${bubbleY}" width="${bubbleW}" height="${bubbleH}" rx="18" fill="${pal.bubble}"/>` +
    `<text x="${bubbleX + 20}" y="${bubbleY + 30}" font-size="19" font-weight="700" font-family="DejaVu Sans, Arial, sans-serif" fill="${nameColor}">${escapeXml(cleanName)}</text>` +
    textLinesSvg +
    `<text x="${bubbleX + bubbleW - 16}" y="${bubbleY + bubbleH - 12}" text-anchor="end" font-size="13" font-family="DejaVu Sans, Arial, sans-serif" fill="${pal.time}">${escapeXml(timeStr)}</text>` +
    `</g></svg>`
  );

  const composites = [];
  if (avatarBuffer) {
    try {
      const circleMask = Buffer.from(
        `<svg width="${avSize}" height="${avSize}" xmlns="http://www.w3.org/2000/svg"><circle cx="${avSize / 2}" cy="${avSize / 2}" r="${avSize / 2}" fill="#ffffff"/></svg>`
      );
      const circularAv = await sharp(avatarBuffer)
        .resize(avSize, avSize, { fit: 'cover' })
        .composite([{ input: circleMask, blend: 'dest-in' }])
        .png()
        .toBuffer();
      composites.push({ input: circularAv, left: avX, top: avY });
    } catch (_) {
      // Kalau avatar corrupt, tetap lanjut dengan bubble saja
    }
  }

  let pipeline = sharp(svg);
  if (composites.length) {
    pipeline = pipeline.composite(composites);
  }
  return await pipeline.webp({ quality: 90 }).toBuffer();
}

export async function compressImage(buffer, quality = 55) {
  const beforeBytes = buffer.length;
  const out = await sharp(buffer)
    .rotate()
    .resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality, mozjpeg: true, progressive: true })
    .toBuffer();

  return {
    buffer: out,
    beforeBytes,
    afterBytes: out.length,
    mime: 'image/jpeg',
  };
}

export async function compressVideo(buffer) {
  const beforeBytes = buffer.length;
  return new Promise((resolve, reject) => {
    const ts = Date.now();
    const tmpIn = path.join(TMP_DIR, `cmp_in_${ts}.mp4`);
    const tmpOut = path.join(TMP_DIR, `cmp_out_${ts}.mp4`);
    fs.writeFileSync(tmpIn, buffer);

    const args = [
      '-y', '-i', tmpIn,
      '-vf', "scale='min(720,iw)':-2,format=yuv420p",
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '32',
      '-c:a', 'aac', '-b:a', '64k', '-ac', '1',
      '-movflags', '+faststart',
      tmpOut,
    ];

    execFile('ffmpeg', args, { maxBuffer: 100 * 1024 * 1024 }, (err, _stdout, stderr) => {
      try { fs.unlinkSync(tmpIn); } catch (_) {}
      if (err) {
        try { fs.unlinkSync(tmpOut); } catch (_) {}
        const hint = (stderr || '').split('\n').filter(l => /error|invalid/i.test(l)).slice(0, 2).join(' | ');
        return reject(new Error('ffmpeg error: ' + (hint || err.message)));
      }
      try {
        const out = fs.readFileSync(tmpOut);
        fs.unlinkSync(tmpOut);
        resolve({
          buffer: out,
          beforeBytes,
          afterBytes: out.length,
          mime: 'video/mp4',
        });
      } catch (readErr) {
        reject(readErr);
      }
    });
  });
}
