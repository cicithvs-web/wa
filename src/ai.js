import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import axios from 'axios';
import AdmZip from 'adm-zip';
import { PDFParse } from 'pdf-parse';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { log, logger, isPrivateJid } from './config.js';
import { safeSend } from './helpers.js';
import { sendRichMarkdown } from './ui.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================
// FILES
// ============================================================
const AI_CONFIG_FILE = path.join(__dirname, '..', 'ai_config.json');
const AI_STATE_FILE  = path.join(__dirname, '..', 'ai_state.json');
const AI_MEMORY_FILE = path.join(__dirname, '..', 'ai_memory.json');

const MAX_MEMORY = 50;

// ============================================================
// DEFAULT SYSTEM PROMPT
// ============================================================
export const DEFAULT_SYSTEM_PROMPT =
  'Kamu adalah asisten AI yang ramah dan membantu di WhatsApp. ' +
  'Jawab dalam bahasa yang sama dengan pengguna. ' +
  'Gunakan format WhatsApp: *bold*, _italic_, ~strikethrough~. ' +
  'Untuk kode program gunakan fenced code block lengkap dengan nama bahasa (mis. ```js ... ```), ' +
  'dan untuk perbandingan/daftar terstruktur boleh gunakan tabel Markdown (| Kolom 1 | Kolom 2 |) agar tampil rapi. ' +
  'Jawab dengan ringkas tapi lengkap. ' +
  'Jika ditanya tentang gambar, analisis dengan detail. ' +

  'ATURAN MEMBUAT FILE: ' +
  'Jika pengguna meminta kamu membuat/membuatkan file, script, kode program, atau proyek, ' +
  'tulis setiap file dalam code block dengan anotasi nama tepat setelah backtick pembuka, format: ```file:<nama/path> diikuti isi file. ' +
  'Contoh: ```file:server.js lalu isi kodenya. ' +
  'Jika ada lebih dari satu file, tambahkan satu baris ```zip:<nama-proyek> (tanpa isi) SEBELUM semua blok file agar file dikemas jadi satu arsip bernama <nama-proyek>.zip. ' +
  'Gunakan anotasi file: HANYA saat pengguna benar-benar meminta file/proyek dibuatkan. ' +
  'Kalau pengguna cuma minta contoh atau penjelasan kode singkat, jawab dengan code block biasa TANPA anotasi file:.';

// ============================================================
// LOAD CONFIG
// ============================================================
export const aiConfig = {
  apiKey: '',
  model: '',
  baseUrl: '',
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
};

try {
  if (fs.existsSync(AI_CONFIG_FILE)) {
    const data = JSON.parse(fs.readFileSync(AI_CONFIG_FILE, 'utf8'));
    Object.assign(aiConfig, data);
  }
} catch (_) {}

export function saveAiConfig() {
  try {
    fs.writeFileSync(AI_CONFIG_FILE, JSON.stringify(aiConfig, null, 2), 'utf8');
  } catch (e) {
    log.err(`Save AI config error: ${e.message}`);
  }
}

// ============================================================
// LOAD STATE (global on/off + pengecualian per-chat)
// ============================================================
let aiStates = { global: false, off: {} };

try {
  if (fs.existsSync(AI_STATE_FILE)) {
    const data = JSON.parse(fs.readFileSync(AI_STATE_FILE, 'utf8'));
    if (data && typeof data.global === 'boolean') {
      aiStates = { global: data.global, off: data.off || {} };
    } else if (data && typeof data === 'object') {
      for (const [jid, val] of Object.entries(data)) {
        if (val === false) aiStates.off[jid] = true;
      }
    }
  }
} catch (_) {}

function saveAiStates() {
  try {
    fs.writeFileSync(AI_STATE_FILE, JSON.stringify(aiStates), 'utf8');
  } catch (e) {
    log.err(`Save AI states error: ${e.message}`);
  }
}

export function isAiGlobalEnabled() {
  return aiStates.global === true;
}

export function isAiEnabled(jid) {
  return aiStates.global === true && !aiStates.off[jid];
}

export function setAiEnabled(jid, enabled) {
  if (enabled) delete aiStates.off[jid];
  else aiStates.off[jid] = true;
  saveAiStates();
}

export function setAiGlobal(enabled) {
  aiStates.global = enabled;
  saveAiStates();
}

export function countAiChatOff() {
  return Object.keys(aiStates.off).length;
}

// ============================================================
// LOAD MEMORY (per-JID conversation history)
// ============================================================
let aiMemory = {};

try {
  if (fs.existsSync(AI_MEMORY_FILE)) {
    aiMemory = JSON.parse(fs.readFileSync(AI_MEMORY_FILE, 'utf8'));
  }
} catch (_) {}

function saveAiMemory() {
  try {
    fs.writeFileSync(AI_MEMORY_FILE, JSON.stringify(aiMemory), 'utf8');
  } catch (e) {
    log.err(`Save AI memory error: ${e.message}`);
  }
}

export function getHistory(jid) {
  return aiMemory[jid] || [];
}

export function addToHistory(jid, role, content) {
  if (!aiMemory[jid]) aiMemory[jid] = [];
  aiMemory[jid].push({ role, content });

  if (aiMemory[jid].length > MAX_MEMORY) {
    aiMemory[jid] = aiMemory[jid].slice(-MAX_MEMORY);
  }

  saveAiMemory();
}

export function clearHistory(jid) {
  delete aiMemory[jid];
  saveAiMemory();
}

export function clearAllHistory() {
  const count = Object.keys(aiMemory).length;
  aiMemory = {};
  saveAiMemory();
  return count;
}

// ============================================================
// BUILD MESSAGES ARRAY FOR API
// ============================================================
function buildMessages(jid, userContent) {
  const messages = [];
  const sysPrompt = aiConfig.systemPrompt || DEFAULT_SYSTEM_PROMPT;
  messages.push({ role: 'system', content: sysPrompt });

  const history = getHistory(jid);
  for (const entry of history) {
    messages.push({ role: entry.role, content: entry.content });
  }

  messages.push({ role: 'user', content: userContent });
  return messages;
}

// ============================================================
// EXTRACT TEXT FROM DOCUMENT
// ============================================================
const MAX_DOC_READ_CHARS = 100_000;
const MAX_FILE_READ_CHARS = 50_000;
const TEXT_EXTENSIONS = [
  '.txt', '.js', '.ts', '.jsx', '.tsx', '.json', '.html', '.css',
  '.py', '.java', '.c', '.cpp', '.cs', '.php', '.go', '.rs',
  '.sql', '.xml', '.yaml', '.yml', '.md', '.sh', '.bat', '.env',
  '.log', '.csv', '.ini', '.toml', '.cfg', '.rtf', '.svg', '.vue',
  '.rb', '.pl', '.lua', '.r', '.swift', '.kt', '.scala', '.h',
  '.hpp', '.m', '.ps1', '.conf', '.properties', '.gradle', '.make',
  '.dockerfile', '.gitignore', '.editorconfig', '.prettierrc',
];

function isTextExt(name) {
  const lower = name.toLowerCase();
  return TEXT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function extractZipText(buffer, prefix = '') {
  let zip;
  try {
    zip = new AdmZip(buffer);
  } catch (e) {
    throw new Error(`ZIP tidak valid: ${e.message}`);
  }

  const parts = [];
  const entries = zip.getEntries();

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const entryName = prefix + entry.entryName;
    const lower = entry.entryName.toLowerCase();

    if (lower.endsWith('.zip')) {
      try {
        const nested = extractZipText(entry.getData(), entryName + '/');
        if (nested) parts.push(nested);
      } catch (_) {}
      continue;
    }

    if (!isTextExt(entry.entryName)) continue;

    let text;
    try {
      text = entry.getData().toString('utf8');
    } catch (_) { continue; }

    const truncated = text.length > MAX_FILE_READ_CHARS
      ? text.slice(0, MAX_FILE_READ_CHARS) + '\n[...dipotong]'
      : text;
    parts.push(`=== ${entryName} ===\n${truncated}`);
  }

  return parts.join('\n\n');
}

export async function extractDocumentText(buffer, fileName) {
  const name = fileName.toLowerCase();

  if (isTextExt(name)) {
    return buffer.toString('utf8');
  }

  if (name.endsWith('.pdf')) {
    let parser = null;
    try {
      parser = new PDFParse({ data: buffer });
      const data = await parser.getText();
      return data?.text || '';
    } catch (e) {
      return `[Gagal baca PDF: ${e.message}]`;
    } finally {
      if (parser) {
        try { await parser.destroy(); } catch (_) {}
      }
    }
  }

  if (name.endsWith('.zip')) {
    const combined = extractZipText(buffer);
    if (!combined) return null;
    return combined.length > MAX_DOC_READ_CHARS
      ? combined.slice(0, MAX_DOC_READ_CHARS) + '\n\n[...dipotong karena terlalu panjang]'
      : combined;
  }

  return null;
}

// ============================================================
// CALL AI API
// ============================================================
async function callAI(messages) {
  if (!aiConfig.apiKey || !aiConfig.model || !aiConfig.baseUrl) {
    throw new Error('AI belum dikonfigurasi. Gunakan perintah setai.');
  }

  const baseUrl = aiConfig.baseUrl.replace(/\/+$/, '');

  const response = await axios.post(
    `${baseUrl}/chat/completions`,
    {
      model: aiConfig.model,
      messages,
    },
    {
      headers: {
        Authorization: `Bearer ${aiConfig.apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: 120_000,
    }
  );

  const result = response.data;
  const answer = result?.choices?.[0]?.message?.content || '';

  if (!answer) {
    throw new Error('AI tidak memberikan respons');
  }

  return answer;
}

// ============================================================
// CLEAN ANSWER (hanya ubah **bold** di luar code block)
// ============================================================
function cleanAnswerOutsideCode(text) {
  const parts = String(text || '').split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => (idx % 2 === 1 ? part : part.replace(/\*\*/g, '*')))
    .join('');
}

// ============================================================
// PARSE GENERATED FILES (kontrak ```file:<nama> dan ```zip:<nama>)
// ============================================================
function sanitizeFileName(name) {
  let clean = String(name || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
  clean = clean.replace(/[^\w.\-\/ ]/g, '_').trim();
  return clean || 'file.txt';
}

function sanitizeProjectName(name) {
  const clean = String(name || '')
    .replace(/\.zip$/i, '')
    .replace(/[^\w.\- ]/g, '_')
    .trim()
    .replace(/\s+/g, '-');
  return clean || 'ai-project';
}

export function parseGeneratedFiles(rawText) {
  const files = [];
  let zipName = null;

  const zipMatch = rawText.match(/```zip:([^\n`]+)```/);
  if (zipMatch) zipName = sanitizeProjectName(zipMatch[1]);

  const fileRe = /```file:([^\n`]+)\n([\s\S]*?)```/g;
  let m;
  while ((m = fileRe.exec(rawText)) !== null) {
    const name = sanitizeFileName(m[1]);
    let content = m[2];
    if (content.endsWith('\n')) content = content.slice(0, -1);
    files.push({ name, content });
  }

  if (!files.length) return { files: [], zipName: null, textRemainder: rawText };

  const remainder = rawText
    .replace(/```zip:[^\n`]+```/g, '')
    .replace(/```file:[^\n`]+\n[\s\S]*?```/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { files, zipName, textRemainder: remainder };
}

export async function sendGeneratedFiles(sock, jid, files, zipName, quotedMsg) {
  if (!files.length) return;

  if (files.length === 1) {
    const f = files[0];
    await safeSend(sock, jid, {
      document: Buffer.from(f.content, 'utf8'),
      fileName: f.name.split('/').pop(),
      mimetype: 'text/plain',
      quoted: quotedMsg,
    });
    return;
  }

  const zip = new AdmZip();
  for (const f of files) zip.addFile(f.name, Buffer.from(f.content, 'utf8'));
  const outName = (zipName || 'ai-project') + '.zip';

  await safeSend(sock, jid, {
    document: zip.toBuffer(),
    fileName: outName,
    mimetype: 'application/zip',
    quoted: quotedMsg,
  });
}

// Kirim jawaban AI: pakai AI Rich Response kalau ada code block / tabel,
// kalau teks polos langsung kirim teks WA biasa (split otomatis jika >4000 char).
async function sendAiFormattedReply(sock, jid, rawText, quotedMsg) {
  const cleaned = cleanAnswerOutsideCode(rawText);
  const sentAsRich = await sendRichMarkdown(sock, jid, cleaned, {
    disclaimerText: aiConfig.model ? `AI · ${aiConfig.model}` : 'AI Assistant',
    quoted: quotedMsg,
  });
  if (!sentAsRich) {
    await sendLongWhatsApp(sock, jid, cleaned, quotedMsg);
  }
}

// ============================================================
// DEBOUNCE / BATCH PESAN
// ============================================================
const AI_DEBOUNCE_MS = 4_000;
const AI_MAX_WAIT_MS = 15_000;

const aiBuffers = new Map();

function isAiConfigured() {
  return !!(aiConfig.apiKey && aiConfig.model && aiConfig.baseUrl);
}

async function extractAiPart(sock, msg) {
  const jid = msg.key.remoteJid;
  const textContent =
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text ||
    null;
  const imageMsg = msg.message?.imageMessage || null;
  const docMsg   = msg.message?.documentMessage || null;

  if (imageMsg) {
    try {
      const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
        logger,
        reuploadRequest: sock.updateMediaMessage,
      });
      const caption = imageMsg.caption || '';
      return {
        text: caption,
        image: { mime: imageMsg.mimetype || 'image/jpeg', base64: buffer.toString('base64') },
        summary: `[Kirim Foto]${caption ? ': ' + caption : ''}`,
      };
    } catch (e) {
      log.err(`AI foto download error: ${e.message}`);
      await safeSend(sock, jid, { text: 'Gagal membaca foto.', quoted: msg });
      return null;
    }
  }

  if (docMsg) {
    try {
      const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
        logger,
        reuploadRequest: sock.updateMediaMessage,
      });
      const fileName = docMsg.fileName || 'unknown';
      const caption = docMsg.caption || '';

      const imgExts = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
      if (imgExts.some((ext) => fileName.toLowerCase().endsWith(ext))) {
        return {
          text: caption,
          image: { mime: docMsg.mimetype || 'image/jpeg', base64: buffer.toString('base64') },
          summary: `[Kirim Gambar HD]: ${fileName}`,
        };
      }

      const extractedText = await extractDocumentText(buffer, fileName);
      if (extractedText === null) {
        await safeSend(sock, jid, {
          text: `Format file *${fileName}* belum didukung.\nFormat yang didukung: TXT, PDF, ZIP (file teks), JS, PY, JSON, HTML, CSS, dan file kode/teks lainnya.`,
          quoted: msg,
        });
        return null;
      }

      const truncated = extractedText.length > MAX_DOC_READ_CHARS
        ? extractedText.slice(0, MAX_DOC_READ_CHARS) + '\n\n[...dipotong karena terlalu panjang]'
        : extractedText;

      return {
        text: `FILE: ${fileName}${caption ? ' — ' + caption : ''}\n\n${truncated}`,
        summary: `[Kirim File: ${fileName}]: ${caption || '(tanpa caption)'}`,
      };
    } catch (e) {
      log.err(`AI doc download error: ${e.message}`);
      await safeSend(sock, jid, { text: 'Gagal membaca dokumen.', quoted: msg });
      return null;
    }
  }

  if (textContent) return { text: textContent, summary: textContent };
  return null;
}

function combineParts(parts) {
  const texts = parts.map((pt) => pt.text).filter((t) => t && t.trim());
  const images = parts.filter((pt) => pt.image).map((pt) => pt.image);

  let text = texts.join('\n');
  if (!text && images.length) {
    text = images.length > 1 ? 'Apa yang ada di gambar-gambar ini?' : 'Apa yang ada di gambar ini?';
  }

  const content = images.length
    ? [
        { type: 'text', text },
        ...images.map((img) => ({
          type: 'image_url',
          image_url: { url: `data:${img.mime};base64,${img.base64}` },
        })),
      ]
    : text;

  return {
    content,
    summary: parts.map((pt) => pt.summary).join('\n'),
    hasMedia: images.length > 0,
  };
}

function getAiErrorMessage(err) {
  if (err.response?.status === 401) return 'API key tidak valid. Periksa kembali lewat perintah setai.';
  if (err.response?.status === 429) return 'Rate limit tercapai. Silakan coba lagi beberapa saat.';
  if (err.response?.status === 404) return 'Model tidak ditemukan. Periksa kembali nama model.';
  if (err.code === 'ECONNABORTED') return 'Permintaan AI timeout (>2 menit). Coba pertanyaan lebih ringkas.';
  return 'AI error: ' + (err.message || 'Unknown error');
}

async function processAiBatch(sock, jid, parts, quotedMsg) {
  try {
    const { content, summary, hasMedia } = combineParts(parts);

    await sock.presenceSubscribe(jid);
    await sock.sendPresenceUpdate('composing', jid);

    addToHistory(jid, 'user', summary || '[media]');

    const messages = buildMessages(jid, content);
    const rawAnswer = await callAI(messages);

    addToHistory(jid, 'assistant', rawAnswer);

    const gen = parseGeneratedFiles(rawAnswer);
    if (gen.files.length) {
      if (gen.textRemainder) {
        await sendAiFormattedReply(sock, jid, gen.textRemainder, quotedMsg);
      }
      await sendGeneratedFiles(sock, jid, gen.files, gen.zipName, quotedMsg);
      log.ok(`📦 AI generated ${gen.files.length} file(s) for ${jid}${gen.zipName ? ' as ' + gen.zipName + '.zip' : ''}`);
    } else {
      await sendAiFormattedReply(sock, jid, rawAnswer, quotedMsg);
    }

    await sock.sendPresenceUpdate('available', jid);
    log.ok(`🤖 AI replied to ${jid} (${parts.length} pesan digabung, ${hasMedia ? 'media' : 'text'})`);
  } catch (err) {
    log.err(`AI processAiBatch error: ${err.message}`);
    try { await sock.sendPresenceUpdate('available', jid); } catch (_) {}
    await safeSend(sock, jid, { text: getAiErrorMessage(err), quoted: quotedMsg });
  }
}

function scheduleAiFlush(jid) {
  const buf = aiBuffers.get(jid);
  if (!buf || buf.processing) return;

  if (buf.timer) clearTimeout(buf.timer);
  const due = Math.min(buf.lastAt + AI_DEBOUNCE_MS, buf.firstAt + AI_MAX_WAIT_MS);
  buf.timer = setTimeout(() => {
    flushAiBuffer(jid).catch((e) => log.err(`AI flush error: ${e.message}`));
  }, Math.max(0, due - Date.now()));
}

async function flushAiBuffer(jid) {
  const buf = aiBuffers.get(jid);
  if (!buf || buf.processing || !buf.parts.length) return;

  if (buf.timer) { clearTimeout(buf.timer); buf.timer = null; }

  const pending = buf.parts;
  const quoted  = buf.lastMsg;
  const sock    = buf.sock;
  buf.parts = [];
  buf.processing = true;

  try {
    const parts = (await Promise.all(pending)).filter(Boolean);
    if (!parts.length || !isAiEnabled(jid) || !isAiConfigured()) return;
    await processAiBatch(sock, jid, parts, quoted);
  } finally {
    buf.processing = false;
    if (buf.parts.length) scheduleAiFlush(jid);
    else aiBuffers.delete(jid);
  }
}

// ============================================================
// HANDLE AI MESSAGE (dipanggil dari handler.js)
// ============================================================
export async function handleAiMessage(sock, msg) {
  const jid = msg.key?.remoteJid;
  if (!jid || !isPrivateJid(jid)) return false;
  if (!isAiEnabled(jid)) return false;
  if (!isAiConfigured()) return false;

  const hasContent = !!(
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text ||
    msg.message?.imageMessage ||
    msg.message?.documentMessage
  );
  if (!hasContent) return false;

  let buf = aiBuffers.get(jid);
  if (!buf) {
    buf = { sock, parts: [], firstAt: 0, lastAt: 0, lastMsg: null, timer: null, processing: false };
    aiBuffers.set(jid, buf);
  }

  const now = Date.now();
  if (!buf.parts.length) buf.firstAt = now;
  buf.lastAt = now;
  buf.lastMsg = msg;
  buf.sock = sock;

  buf.parts.push(extractAiPart(sock, msg).catch((e) => {
    log.err(`AI extract error: ${e.message}`);
    return null;
  }));

  scheduleAiFlush(jid);
  return true;
}

// ============================================================
// SEND LONG MESSAGE (split kalau >4000 chars)
// ============================================================
async function sendLongWhatsApp(sock, jid, text, quotedMsg) {
  const LIMIT = 4000;

  if (text.length <= LIMIT) {
    await safeSend(sock, jid, { text, quoted: quotedMsg });
    return;
  }

  const lines = text.split('\n');
  const chunks = [];
  let current = '';
  let codeBlockOpen = false;
  let codeLang = '';

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      codeBlockOpen = !codeBlockOpen;
      if (codeBlockOpen) {
        codeLang = line.trim().replace(/`/g, '');
      } else {
        codeLang = '';
      }
    }

    if (current.length + line.length + 1 > LIMIT) {
      if (codeBlockOpen) current += '\n```';
      chunks.push(current);
      if (codeBlockOpen) current = '```' + codeLang + '\n' + line + '\n';
      else current = line + '\n';
    } else {
      current += line + '\n';
    }
  }

  if (current.trim().length > 0) chunks.push(current);

  for (let i = 0; i < chunks.length; i++) {
    const suffix = (i < chunks.length - 1) ? '\n\n_...bersambung_' : '';
    await safeSend(sock, jid, {
      text: chunks[i] + suffix,
      ...(i === 0 ? { quoted: quotedMsg } : {}),
    });
    if (i < chunks.length - 1) {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

// ============================================================
// STATELESS AI ASK (untuk command .ask di grup atau private)
// ============================================================
export async function askStatelessAI(sock, jid, promptText, replyTargetMsg, image = null) {
  if (!aiConfig.apiKey || !aiConfig.model || !aiConfig.baseUrl) {
    await safeSend(sock, jid, {
      text: 'AI belum dikonfigurasi (API key, model, atau base URL masih kosong). Hubungi owner.',
      quoted: replyTargetMsg,
    });
    return;
  }

  try {
    await sock.presenceSubscribe(jid);
    await sock.sendPresenceUpdate('composing', jid);

    const sysPrompt = aiConfig.systemPrompt || DEFAULT_SYSTEM_PROMPT;
    const userContent = image
      ? [
          { type: 'text', text: promptText },
          { type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.base64}` } },
        ]
      : promptText;
    const messages = [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: userContent },
    ];

    const rawAnswer = await callAI(messages);

    const gen = parseGeneratedFiles(rawAnswer);
    if (gen.files.length) {
      if (gen.textRemainder) {
        await sendAiFormattedReply(sock, jid, gen.textRemainder, replyTargetMsg);
      }
      await sendGeneratedFiles(sock, jid, gen.files, gen.zipName, replyTargetMsg);
      log.ok(`📦 AI ask generated ${gen.files.length} file(s) for ${jid}${gen.zipName ? ' as ' + gen.zipName + '.zip' : ''}`);
    } else {
      await sendAiFormattedReply(sock, jid, rawAnswer, replyTargetMsg);
    }
    await sock.sendPresenceUpdate('available', jid);
  } catch (err) {
    log.err(`AI askStatelessAI error: ${err.message}`);
    try { await sock.sendPresenceUpdate('available', jid); } catch (_) {}
    await safeSend(sock, jid, { text: getAiErrorMessage(err), quoted: replyTargetMsg });
  }
}
