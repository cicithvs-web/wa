import pino from 'pino';
import chalk from 'chalk';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

//----------CONFIG----------
export const CONFIG = {
  VERSION            : '5.0.0',
  AUTH_FOLDER        : './auth_info',
  RECONNECT_DELAY_MS : 5000,
  MAX_RECONNECT      : 10,
  AUTO_REACT         : true,
  AUTO_REPLY_FILE    : './auto_reply.json',
  PHOTO_STORE_DIR    : './ar_photos',
  TAG_STATE_FILE     : './tag_state.json',
  DOWNLOAD_TMP_DIR   : './download_tmp',
  AUTO_DOWNLOAD_LINKS: true,
  WEB_PORT           : process.env.PORT || 3000, // port buat endpoint /qr

  // Fitur UI Baileys v7 (semua punya fallback otomatis ke teks/media biasa)
  UI_INTERACTIVE     : true, // dropdown menu & tombol quick_reply
  UI_AI_RICH         : true, // AI Rich Response (code block + tabel responsif)
  UI_ALBUM           : true, // gabung multi foto/video downloader jadi 1 album grid
  UI_WELCOME_CARD    : true, // kartu welcome/goodbye dengan avatar grup/member
};

//----------DOWNLOADER PATHS----------
export const ROOT_DIR    = path.join(__dirname, '..');
export const YTDLP_BIN   = path.join(ROOT_DIR, 'bin', 'yt-dlp');
export const COOKIES_DIR = path.join(ROOT_DIR, 'cookies');
export const COOKIES_MAP = {
  'instagram.com': 'instagram.txt',
  'facebook.com' : 'facebook.txt',
  'fb.watch'     : 'facebook.txt',
  'twitter.com'  : 'twitter.txt',
  'x.com'        : 'twitter.txt',
  'youtube.com'  : 'youtube.txt',
  'youtu.be'     : 'youtube.txt',
};
export const URL_REGEX = /https?:\/\/\S+/;
export const DL_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

//----------OWNER-ONLY COMMANDS----------
// Gampang diubah: tambah/hapus nama command (lowercase, tanpa prefix) biar fromMe-only.
export const OWNER_ONLY_COMMANDS = new Set([
  // downloader toggle
  'dloff', 'dlon', 'dlstatus',
  // tag all (invisible & native @all)
  'tag', 'tagon', 'tagoff', 'hidetag', 'tagall',
  // reminders
  'reminder', 'reminders', 'delremind',
  // welcome/goodbye
  'welcome', 'welon', 'weloff', 'setwelcome', 'setbye',
  // prefix
  'setprefix',
  // auto-reply
  'set', 'del', 'listauto',
  // ai — semua setting AI hanya owner
  'ai', 'aion', 'aioff', 'setai', 'aisystem', 'newchat',
  // ui mode & diagnostic
  'uimode', 'testui',
  // anti-hapus pesan
  'antidelete', 'antidel',
  // afk & personal notes
  'afk', 'note', 'notes', 'delnote',
  // menfess control (owner)
  'mfstatus', 'mfon', 'mfoff',
]);

//----------INIT DIRS----------
if (!fs.existsSync(CONFIG.DOWNLOAD_TMP_DIR)) fs.mkdirSync(CONFIG.DOWNLOAD_TMP_DIR, { recursive: true });
if (!fs.existsSync(YTDLP_BIN)) {
  console.log('[WARN] Binary yt-dlp belum ada di ./bin/yt-dlp — jalankan "node download-ytdlp.js" dulu (fitur download IG/X/FB/YouTube butuh ini).');
}

//----------LOGGER----------
export const logger = pino({ level: 'silent' });

export const log = {
  info: (...a) => console.log(chalk.cyan('[INFO]'),   ...a),
  ok  : (...a) => console.log(chalk.green('[OK]'),    ...a),
  warn: (...a) => console.log(chalk.yellow('[WARN]'), ...a),
  err : (...a) => console.log(chalk.red('[ERR]'),     ...a),
  dim : (...a) => console.log(chalk.gray('[LOG]'),    ...a),
};

//----------STATS----------
export const stats = {
  image: 0, video: 0, audio: 0, sticker: 0, failed: 0, download: 0,
  startedAt: Date.now(),
  inc(type) {
    if (type === 'image') this.image++;
    else if (type === 'video') this.video++;
    else if (type === 'audio') this.audio++;
    else if (type === 'sticker') this.sticker++;
    else if (type === 'download') this.download++;
  },
  total() { return this.image + this.video + this.audio + this.sticker + this.download; },
  uptime() {
    const s   = Math.floor((Date.now() - this.startedAt) / 1000);
    const h   = Math.floor(s / 3600);
    const m   = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return `${h}j ${m}m ${sec}d`;
  },
};

//----------JID HELPERS----------
export function isGroupJid(jid = '') { return jid.endsWith('@g.us'); }
export function isPrivateJid(jid = '') { return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid'); }
