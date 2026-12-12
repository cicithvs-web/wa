import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';
import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { CONFIG, URL_REGEX, OWNER_ONLY_COMMANDS, log, stats, logger, isGroupJid, isPrivateJid } from './config.js';
import { safeSend, safeDownloadMedia } from './helpers.js';
import {
  extractViewOnce,
  processViewOnce,
  getLastViewOnce,
  getViewOnceById,
  getCachedMediaById,
  requestAndWaitViewOnce,
  resolveViewOnceBuffer,
  unwrapMessageContainer,
  hasValidMediaSource,
  isUsableVoEntry,
  extractAnyMedia,
  getViewOncePlaceholder,
} from './viewonce.js';
import { antiDeleteStates, saveAntiDeleteStates, isAntiDeleteOn } from './antidelete.js';
import { tagStates, saveTagStates } from './tag.js';
import { dlOffStates, saveDlOffStates, isAutoDownloadEnabled } from './dl-toggle.js';
import {
  sendSticker, convertStickerToMedia, convertMediaToAudio,
  convertVideoToPtv, addWatermark, toWebpBuffer,
  createStickerMeme, createBratSticker, createQuoteSticker, compressImage, compressVideo,
} from './sticker.js';
import { getAfkState, setAfk, clearAfk, formatAfkDuration } from './afk.js';
import { getNote, setNote, deleteNote, listNotes } from './notes.js';
import {
  normalizeIntlPhone,
  isMenfessEnabled,
  setMenfessEnabled,
  getMenfessStats,
  checkCooldown,
  markCooldown,
  isBlockedByTarget,
  blockSenderForTarget,
  findSessionByJid,
  createMenfessSession,
  acceptMenfessSession,
  endMenfessSession,
  relayMenfessMessage,
  sendForwardedMenfessPayload,
} from './menfess.js';
import { detectPlatform, runDownloader } from './downloader.js';
import { captureQuotedContent, addReminder, cancelReminder, listReminders, formatDueAt } from './reminders.js';
import { autoReplies, saveAutoReplies, photoHash, PHOTO_STORE_DIR } from './autoreply.js';
import { getPrefix, setPrefix } from './prefix.js';
import { handleImageFilter, parseFilterCommand } from './filters.js';
import {
  getWelcomeState, setWelcomeEnabled, setWelcomeMsg, setByeMsg,
  DEFAULT_WELCOME, DEFAULT_BYE,
} from './welcome.js';
import {
  aiConfig, saveAiConfig, isAiEnabled, setAiEnabled,
  isAiGlobalEnabled, setAiGlobal, countAiChatOff,
  clearHistory, clearAllHistory, DEFAULT_SYSTEM_PROMPT, askStatelessAI, extractDocumentText,
} from './ai.js';
import { sendDropdown, sendToggleCard, sendRichTable, sendInteractive, getUiMode, setUiMode } from './ui.js';

// ============================================================
// HELPER: RESOLVE MEDIA DARI PESAN SENDIRI / QUOTED / VIEW ONCE
// ============================================================
// Mengatasi error "No valid media URL or directPath present in message"
// saat .sticker / .wm / .toptv / .tovn / .ask dipakai membalas pesan View Once.
async function resolveMediaBuffer(sock, jid, msg, ctxInfo, allowedTypes = ['image', 'video']) {
  const ownInner = unwrapMessageContainer(msg.message);
  const quotedId = ctxInfo?.stanzaId || null;
  const quotedMsg = ctxInfo?.quotedMessage || null;
  const quotedInner = unwrapMessageContainer(quotedMsg);

  const pickType = (container) => {
    if (!container) return null;
    if (allowedTypes.includes('sticker') && container.stickerMessage) return { type: 'sticker', media: container.stickerMessage };
    if (allowedTypes.includes('image') && container.imageMessage) return { type: 'image', media: container.imageMessage };
    if (allowedTypes.includes('video') && container.videoMessage) return { type: 'video', media: container.videoMessage };
    if (allowedTypes.includes('audio') && container.audioMessage) return { type: 'audio', media: container.audioMessage };
    return null;
  };

  // 1. Media pada pesan sendiri (mis. kirim foto + caption .sticker)
  const ownFound = pickType(ownInner);
  if (ownFound) {
    const buffer = await safeDownloadMedia(sock, msg, logger);
    return { type: ownFound.type, media: ownFound.media, buffer };
  }

  // 2. Cek cache View Once terlebih dahulu (punya buffer / pesan asli lengkap sebelum di-strip WA)
  if (quotedId) {
    let cachedVo = getViewOnceById(quotedId);

    // Jika quoted adalah View Once tapi belum masuk cache (mis. PDO resend belum selesai), minta & tunggu dari HP utama!
    const quotedFoundPreview = pickType(quotedInner);
    if (!cachedVo && quotedFoundPreview && !hasValidMediaSource(quotedFoundPreview.media)) {
      const myNum = sock.user?.id ? sock.user.id.split(':')[0] : '';
      const isQuotedFromMe = Boolean(myNum && ctxInfo?.participant?.startsWith(myNum));
      cachedVo = await requestAndWaitViewOnce(sock, {
        remoteJid: jid,
        fromMe: isQuotedFromMe,
        id: quotedId,
        participant: ctxInfo?.participant || undefined,
      }, 7500);
    }

    if (cachedVo && allowedTypes.includes(cachedVo.vo.type)) {
      const buffer = await resolveViewOnceBuffer(sock, cachedVo);
      if (buffer && buffer.length > 0) {
        return { type: cachedVo.vo.type, media: cachedVo.vo.media, buffer };
      }
    }

    // 2b. Cek cache pesan media asli (jika quotedMessage di-strip url/directPath oleh WA)
    const cachedFullMsg = getCachedMediaById(quotedId);
    if (cachedFullMsg) {
      const cachedInner = unwrapMessageContainer(cachedFullMsg.message);
      const cachedFound = pickType(cachedInner);
      if (cachedFound && hasValidMediaSource(cachedFound.media)) {
        const buffer = await safeDownloadMedia(sock, cachedFullMsg, logger);
        if (buffer && buffer.length > 0) {
          return { type: cachedFound.type, media: cachedFound.media, buffer };
        }
      }
    }
  }

  // 3. Fallback ke quotedMessage yang sudah di-unwrap (termasuk viewOnceMessageV2 / ephemeral)
  const quotedFound = pickType(quotedInner);
  if (quotedFound && quotedId) {
    if (!hasValidMediaSource(quotedFound.media)) {
      throw new Error(
        'Media tidak memiliki URL unduh (pastikan HP utama sedang online dan View Once belum dibuka habis).'
      );
    }
    const targetMsg = {
      key: {
        remoteJid: jid,
        fromMe: false,
        id: quotedId,
        participant: ctxInfo?.participant || jid,
      },
      message: quotedInner,
    };
    const buffer = await safeDownloadMedia(sock, targetMsg, logger);
    return { type: quotedFound.type, media: quotedFound.media, buffer };
  }

  return null;
}

// ============================================================
// COMMAND ALIASES (Perintah Pendek -> Kanonik)
// ============================================================
// Di-resolve sebelum cek OWNER_ONLY_COMMANDS agar proteksi owner tetap berlaku.
const COMMAND_ALIASES = {
  // Info & Sistem
  h: 'help',
  st: 'status',
  stat: 'status',
  p: 'ping',
  up: 'uptime',
  ad: 'antidelete',
  antidel: 'antidelete',
  prefix: 'setprefix',
  ui: 'uimode',
  // Media & Stiker
  o: 'open',
  vo: 'open',
  rvo: 'open',
  s: 'sticker',
  stk: 'sticker',
  stiker: 'sticker',
  img: 'toimage',
  toimg: 'toimage',
  vid: 'tovideo',
  tovid: 'tovideo',
  togif: 'tovideo',
  mp3: 'tomp3',
  audio: 'toaudio',
  vn: 'tovn',
  ptv: 'toptv',
  gray: 'grayscale',
  bw: 'grayscale',
  rot: 'rotate',
  sm: 'smeme',
  meme: 'smeme',
  quote: 'qc',
  quoted: 'qc',
  cmp: 'compress',
  kompres: 'compress',
  // Downloader
  download: 'dl',
  dlstat: 'dlstatus',
  // AI Chat
  q: 'ask',
  tanya: 'ask',
  aisys: 'aisystem',
  nc: 'newchat',
  resetai: 'newchat',
  // Grup
  wel: 'welcome',
  setwel: 'setwelcome',
  ht: 'hidetag',
  ta: 'tagall',
  // Reminder, Notes & Auto-Reply
  rem: 'reminder',
  rems: 'reminders',
  listrem: 'reminders',
  delrem: 'delremind',
  la: 'listauto',
  n: 'note',
  ns: 'notes',
  dn: 'delnote',
  // Menfess
  mf: 'menfess',
  mfaccept: 'mfbalas',
  balas: 'mfbalas',
  bl: 'mfbalas',
  stopmf: 'stopmenfess',
  mfblok: 'menfessblok',
  blokmf: 'menfessblok',
  mfstat: 'mfstatus',
};

// ============================================================
// HELP CATEGORY BUILDERS (Ringkas, Rapi & Hemat Kata)
// ============================================================
const HELP_ALIASES = {
  downloader: 'dl',
  group: 'grup',
  mf: 'menfess',
  scheduler: 'auto',
  reminder: 'auto',
  autoreply: 'auto',
  note: 'auto',
  notes: 'auto',
  system: 'sistem',
  sys: 'sistem',
};

function getHelpCategories(p) {
  return {
    media: {
      section: 'main',
      title: 'Media & Stiker',
      desc: 'View Once, stiker, meme, brat, kompres & filter',
      body:
        `\`${p}open\` / \`${p}vo\` — Buka View Once\n` +
        `\`${p}s\` / \`${p}sticker [pack|author]\` — Buat stiker\n` +
        `\`${p}sm <atas|bawah>\` — Stiker meme (reply foto)\n` +
        `\`${p}brat <teks>\` — Stiker teks ala brat\n` +
        `\`${p}qc [warna] <teks>\` — Stiker quote chat WA\n` +
        `\`${p}cmp\` — Kompres foto / video\n` +
        `\`${p}toimg\` / \`${p}tovid\` — Stiker ke foto/video\n` +
        `\`${p}mp3\` / \`${p}vn\` — Media ke MP3 / VN\n` +
        `\`${p}ptv\` — Video ke Video Note (PTV)\n` +
        `\`${p}wm <pack|author>\` — Ubah EXIF stiker\n\n` +
        `*Filter Foto* (reply, bisa digabung):\n` +
        `\`${p}blur\` \`${p}bw\` \`${p}flip\` \`${p}flipv\` \`${p}rot\` \`${p}crop\` \`${p}dark\` \`${p}bright\``,
    },
    dl: {
      section: 'main',
      title: 'Downloader',
      desc: 'TikTok, IG, X, FB & YouTube',
      body:
        `\`${p}dl <link>\` — Download manual / reply link\n` +
        `\`${p}dlstat\` — Cek status auto-dl\n` +
        `\`${p}dlon\` / \`${p}dloff\` — Toggle auto-dl\n\n` +
        `> Kirim link langsung untuk auto-download (slide otomatis jadi album).`,
    },
    ai: {
      section: 'main',
      title: 'AI Chat',
      desc: 'Tanya AI & analisis foto/PDF/ZIP',
      body:
        `\`${p}ask\` / \`${p}q <tanya>\` — Tanya AI (teks/foto/PDF/ZIP)\n` +
        `\`${p}ai\` — Panel status & kontrol\n` +
        `\`${p}aion\` / \`${p}aioff [all]\` — Toggle AI\n` +
        `\`${p}nc [all]\` — Reset riwayat chat\n` +
        `\`${p}setai <key|model|url>\` — Set API\n` +
        `\`${p}aisys <prompt>\` — Ubah system prompt\n\n` +
        `> Jawaban berisi kode/tabel otomatis diformat rapi.`,
    },
    grup: {
      section: 'main',
      title: 'Manajemen Grup',
      desc: 'Welcome, auto-tag, hidetag & tagall',
      body:
        `\`${p}wel\` — Panel Welcome/Goodbye\n` +
        `\`${p}welon\` / \`${p}weloff\` — Toggle welcome\n` +
        `\`${p}setwel <teks>\` / \`${p}setbye <teks>\`\n` +
        `\`${p}tag\` · \`${p}tagon\` / \`${p}tagoff\` — Auto-tag invisible\n` +
        `\`${p}ht <pesan>\` — Hidetag (mention tanpa teks)\n` +
        `\`${p}ta <pesan>\` — Tagall (@all native)\n\n` +
        `> Placeholder welcome/bye: {name}, {group}, {count}`,
    },
    menfess: {
      section: 'main',
      title: 'Menfess',
      desc: 'Chat anonim 2 arah (teks, foto & VN)',
      body:
        `\`${p}mf <nomor> | <pesan>\` — Kirim menfess anonim\n` +
        `\`${p}mf <nomor> | <samaran> | <pesan>\` — Pakai samaran\n` +
        `\`${p}stopmf\` — Akhiri sesi chat anonim\n` +
        `\`${p}mfblok\` — Blokir pengirim secara anonim\n` +
        `\`${p}mfstat\` — Status & toggle menfess (owner)\n\n` +
        `> Wajib di Private Chat. Mendukung nomor internasional (+60, +65, +1, 08xx), foto & VN.\n` +
        `> Penerima cukup klik tombol *Balas* untuk chat langsung tanpa command.`,
    },
    auto: {
      section: 'extra',
      title: 'Catatan, Reminder & Auto',
      desc: 'Notes pribadi, pengingat & auto-reply',
      body:
        `*Catatan Pribadi* (owner)\n` +
        `\`${p}n add <nama> <isi>\` — Simpan catatan (bisa reply)\n` +
        `\`${p}n <nama>\` — Buka catatan\n` +
        `\`${p}ns\` / \`${p}dn <nama>\` — Daftar & hapus catatan\n\n` +
        `*Reminder*\n` +
        `\`${p}rem <detik>\` — Buat pengingat (reply pesan)\n` +
        `\`${p}rems\` / \`${p}delrem <id>\` — Daftar & hapus\n\n` +
        `*Auto-Reply* (owner)\n` +
        `\`${p}set <trigger> | <balasan>\` — Balasan teks/foto\n` +
        `\`${p}la\` / \`${p}del <trigger>\` — Daftar & hapus`,
    },
    sistem: {
      section: 'extra',
      title: 'Sistem & Info',
      desc: 'Status, AFK, antidelete, prefix & UI',
      body:
        `\`${p}st\` / \`${p}status\` — Statistik bot\n` +
        `\`${p}p\` / \`${p}up\` — Ping & uptime\n` +
        `\`${p}afk [alasan|off]\` — Mode AFK (owner)\n` +
        `\`${p}ad on|off\` — Pulihkan pesan terhapus (owner)\n` +
        `\`${p}prefix <baru>\` — Ubah prefix\n` +
        `\`${p}ui <interactive|rich|text>\` — Mode tampilan\n` +
        `\`${p}testui\` — Uji kompatibilitas UI`,
    },
  };
}

function buildCompactFallbackMenu(p) {
  const cats = getHelpCategories(p);
  const lines = Object.entries(cats).map(([key, c]) => `\`${key}\` — ${c.desc}`);
  return (
    lines.join('\n') +
    `\n\n> Prefix: \`${p}\` · Uptime: ${stats.uptime()} · Online\n` +
    `> Ketik \`${p}help <kategori>\` atau \`${p}help all\`.`
  );
}

function buildFullFallbackMenu(p) {
  const cats = getHelpCategories(p);
  return (
    Object.values(cats)
      .map((c) => `*${c.title}*\n${c.body}`)
      .join('\n\n') +
    `\n\n> Prefix: \`${p}\` · Online`
  );
}

//----------COMMAND HANDLER----------

export async function handleCommand(sock, msg, text) {
  const jid = msg.key?.remoteJid;
  const p = getPrefix();
  if (!jid || !text?.startsWith(p)) return;

  const fullCmd = text.trim().split(/\s+/)[0];
  const rawCmd  = fullCmd.slice(p.length).toLowerCase();
  const cmd     = COMMAND_ALIASES[rawCmd] || rawCmd;
  const args    = text.trim().slice(fullCmd.length).trim();

  if (OWNER_ONLY_COMMANDS.has(cmd)) {
    const fromMe = !!msg.key?.fromMe;
    if (!fromMe) {
      await safeSend(sock, jid, { text: 'Perintah ini khusus owner.', quoted: msg });
      return;
    }
  }

  switch (cmd) {

    // ============================================================
    // INFORMASI — INTERACTIVE DROPDOWN MENU (.help / .help <cat>)
    // ============================================================
    case 'help':
    case 'menu': {
      const cats = getHelpCategories(p);
      const rawSub = args.toLowerCase().split(/\s+/)[0];
      const subKey = HELP_ALIASES[rawSub] || rawSub;

      if (rawSub === 'all') {
        await safeSend(sock, jid, { text: buildFullFallbackMenu(p), quoted: msg });
        break;
      }

      if (subKey && cats[subKey]) {
        const cat = cats[subKey];
        await sendToggleCard(sock, jid, {
          title: cat.title,
          body: cat.body,
          footer: 'Online',
          buttons: [
            { id: `${p}help`, text: 'Menu Utama' },
            { id: `${p}status`, text: 'Status Bot' },
          ],
          fallbackText: `*${cat.title}*\n\n${cat.body}\n\n_Ketik \`${p}help\` untuk menu utama._`,
          quoted: msg,
        });
        break;
      }

      if (getUiMode() === 'rich') {
        const tableRows = Object.entries(cats).map(([key, c]) => [
          c.title,
          `${p}help ${key}`,
          c.desc,
        ]);
        await sendRichTable(sock, jid, {
          headerText: `> Prefix: \`${p}\` · Uptime: ${stats.uptime()}`,
          title: 'Kategori Perintah',
          headers: ['Kategori', 'Perintah', 'Ringkasan'],
          rows: tableRows,
          footerText: `Ketik \`${p}help <kategori>\` (mis. \`${p}help media\`) atau \`${p}status\`.`,
          disclaimerText: 'Online',
          fallbackText: buildCompactFallbackMenu(p),
          quoted: msg,
        });
        break;
      }

      const toRow = ([key, c]) => ({
        title: c.title,
        description: c.desc,
        id: `${p}help ${key}`,
      });

      const entries = Object.entries(cats);
      const mainRows = entries.filter(([, c]) => c.section === 'main').map(toRow);
      const extraRows = entries.filter(([, c]) => c.section !== 'main').map(toRow);

      await sendDropdown(sock, jid, {
        title: '',
        body:
          `Pilih kategori di bawah atau ketik \`${p}help <kategori>\`.\n\n` +
          `> Prefix: \`${p}\` · Uptime: ${stats.uptime()}`,
        footer: 'Online',
        buttonLabel: 'Pilih Kategori',
        sections: [
          { title: 'Fitur Utama', rows: mainRows },
          { title: 'Otomasi & Sistem', rows: extraRows },
        ],
        extraButtons: [
          { id: `${p}status`, text: 'Status Bot' },
        ],
        fallbackText: buildCompactFallbackMenu(p),
        quoted: msg,
      });
      break;
    }

    // ============================================================
    // STATUS — AI RICH TABLE
    // ============================================================
    case 'status': {
      const s = stats;
      const fallback =
        `*Bot Status (v${CONFIG.VERSION})*\n\n` +
        `Images   : ${s.image}\n` +
        `Videos   : ${s.video}\n` +
        `Audios   : ${s.audio}\n` +
        `Stickers : ${s.sticker}\n` +
        `Download : ${s.download}\n` +
        `Failed   : ${s.failed}\n` +
        `Total    : ${s.total()}\n\n` +
        `Uptime   : ${s.uptime()}\n` +
        `Prefix   : ${p}\n` +
        `UI Mode  : ${getUiMode()}\n` +
        `Engine   : Baileys v7 ESM`;

      await sendRichTable(sock, jid, {
        headerText: '*Bot Status*',
        title: `Statistik & Informasi (v${CONFIG.VERSION})`,
        headers: ['Metrik', 'Nilai'],
        rows: [
          ['Images', String(s.image)],
          ['Videos', String(s.video)],
          ['Audios', String(s.audio)],
          ['Stickers', String(s.sticker)],
          ['Downloads', String(s.download)],
          ['Failed', String(s.failed)],
          ['Total Media', String(s.total())],
          ['Uptime', s.uptime()],
          ['Prefix', p],
          ['UI Mode', getUiMode()],
          ['Engine', 'Baileys v7 ESM'],
        ],
        footerText: `Ketik *${p}help* untuk membuka menu.`,
        disclaimerText: `Bot v${CONFIG.VERSION}`,
        fallbackText: fallback,
        quoted: msg,
      });
      break;
    }

    case 'ping':
      await safeSend(sock, jid, { text: 'Pong. Bot aktif.' });
      break;

    case 'uptime':
      await safeSend(sock, jid, { text: `*Uptime:* ${stats.uptime()}` });
      break;

    case 'uimode': {
      const target = args.trim().toLowerCase();
      if (!target) {
        await safeSend(sock, jid, {
          text:
            `*UI Mode aktif:* ${getUiMode()}\n\n` +
            `Pilihan:\n` +
            `- *${p}uimode interactive* — Tombol/Dropdown (biz minimal) + AI Rich + Album\n` +
            `- *${p}uimode rich* — AI Rich Tabel/Code + Album (tanpa tombol)\n` +
            `- *${p}uimode text* — Teks standar + Album`,
          quoted: msg,
        });
        break;
      }
      try {
        setUiMode(target);
        await safeSend(sock, jid, {
          text: `UI Mode diubah ke *${target}*.`,
          quoted: msg,
        });
      } catch (e) {
        await safeSend(sock, jid, { text: e.message, quoted: msg });
      }
      break;
    }

    case 'testui': {
      await safeSend(sock, jid, { text: 'Tes 1/4: Teks standar.', quoted: msg });
      await new Promise((r) => setTimeout(r, 800));

      await sendRichTable(sock, jid, {
        headerText: 'Tes 2/4: AI Rich Table',
        title: 'Diagnostik Tabel',
        headers: ['Komponen', 'Status'],
        rows: [['AI Rich Table', 'Terkirim'], ['Engine', 'Baileys v7 ESM']],
        disclaimerText: 'Diagnostik UI',
        fallbackText: 'Tes 2/4 fallback teks.',
      });
      await new Promise((r) => setTimeout(r, 800));

      await sendInteractive(sock, jid, {
        title: 'Tes 3/4: Interactive (biz minimal — default)',
        body: 'Mode default untuk tombol dan dropdown.',
        footer: `Bot v${CONFIG.VERSION}`,
        buttons: [{ id: `${p}ping`, text: 'Tes Ping' }],
        fallbackText: 'Tes 3/4 fallback teks.',
        minimalBizNode: true,
      });
      await new Promise((r) => setTimeout(r, 800));

      await sendInteractive(sock, jid, {
        title: 'Tes 4/4: Interactive (biz + quality_control)',
        body: 'Varian node biz dengan atribut quality_control.',
        footer: `Bot v${CONFIG.VERSION}`,
        buttons: [{ id: `${p}ping`, text: 'Tes Ping' }],
        fallbackText: 'Tes 4/4 fallback teks.',
        minimalBizNode: false,
      });

      await safeSend(sock, jid, {
        text:
          `Diagnostik selesai.\n` +
          `- Gunakan *${p}uimode interactive* jika Tes 3 tampil normal.\n` +
          `- Gunakan *${p}uimode rich* jika hanya Tes 1 & 2 yang tampil.`,
      });
      break;
    }

    // ============================================================
    // MEDIA — VIEW ONCE (.open — cek cache byId DULU!)
    // ============================================================
    case 'open': {
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedId = ctxInfo?.stanzaId;
      const quotedMsg = ctxInfo?.quotedMessage;
      const isGroup = isGroupJid(jid);

      // Tentukan apakah pesan yang di-reply milik akun bot sendiri (support PN & LID)
      const myIds = [sock.user?.id, sock.user?.lid]
        .filter(Boolean)
        .map((x) => String(x).split('@')[0].split(':')[0]);
      const partNum = String(ctxInfo?.participant || '').split('@')[0].split(':')[0];
      const isQuotedFromMe = Boolean(partNum && myIds.includes(partNum));

      const quotedKey = quotedId
        ? {
            remoteJid: jid,
            fromMe: isQuotedFromMe,
            id: quotedId,
            ...(isGroup && ctxInfo?.participant ? { participant: ctxInfo.participant } : {}),
          }
        : null;

      let voData = null;
      let targetMsg = null;
      let failReason = '';

      // 0. CARA REPO: download LANGSUNG dari quotedMessage (dibuat oleh HP yang me-reply).
      if (quotedKey && quotedMsg) {
        const directMsg = { key: quotedKey, message: quotedMsg };
        const ex = extractViewOnce(directMsg) || extractAnyMedia(directMsg);
        const mk = ex?.media?.mediaKey;
        log.info(
          `.open diag: quotedKeys=[${Object.keys(quotedMsg).join(',')}] type=${ex?.type || '-'} ` +
          `mediaKey=${Boolean(mk && mk.length)} directPath=${Boolean(ex?.media?.directPath)} url=${Boolean(ex?.media?.url)}`
        );
        if (!ex) {
          failReason = 'Pesan yang di-reply bukan media View Once.';
        } else if (!(mk && mk.length) || !hasValidMediaSource(ex.media)) {
          failReason =
            'WhatsApp tidak menyertakan kunci/alamat media pada pesan yang di-reply ' +
            '(proteksi View Once dari WA untuk perangkat tertaut).';
        } else {
          try {
            const buf = await safeDownloadMedia(sock, directMsg, logger);
            if (buf && buf.length > 0) {
              voData = { ...ex, chatJid: jid, buffer: buf };
              targetMsg = directMsg;
            } else {
              failReason = 'Download media dari reply menghasilkan buffer kosong.';
            }
          } catch (e) {
            failReason = `Download media gagal: ${e.message}`;
            log.warn(`.open direct download gagal: ${e.message}`);
          }
        }
      }

      // 1. Cache byId — hanya kalau benar-benar punya buffer / sumber media
      if (!voData && quotedId) {
        const byId = getViewOnceById(quotedId);
        if (isUsableVoEntry(byId)) {
          voData = { ...byId.vo, chatJid: jid, buffer: byId.buffer, cacheEntry: byId };
          targetMsg = byId.msg;
        }
      }

      // 2. Tanpa reply -> View Once terakhir di chat ini (kalau usable)
      if (!voData && !quotedId) {
        const lastVo = getLastViewOnce(jid);
        if (isUsableVoEntry(lastVo)) {
          voData = { ...lastVo.vo, chatJid: jid, buffer: lastVo.buffer, cacheEntry: lastVo };
          targetMsg = lastVo.msg;
        }
      }

      // 3. Upaya terakhir: minta HP utama kirim ulang (PDO placeholder resend)
      if (!voData) {
        const pdoKey =
          quotedKey ||
          getViewOncePlaceholder(jid)?.key ||
          getLastViewOnce(jid)?.msg?.key ||
          null;
        if (pdoKey) {
          const fetched = await requestAndWaitViewOnce(sock, pdoKey, 10_000);
          if (isUsableVoEntry(fetched)) {
            voData = { ...fetched.vo, chatJid: jid, buffer: fetched.buffer, cacheEntry: fetched };
            targetMsg = fetched.msg;
          } else if (fetched) {
            failReason =
              (failReason ? failReason + '\n' : '') +
              'HP utama merespons, tapi isi View Once tetap tidak dikirim (diblokir WA untuk perangkat tertaut).';
          } else {
            failReason =
              (failReason ? failReason + '\n' : '') +
              'HP utama tidak merespons permintaan kirim ulang (PDO) dalam 10 detik.';
          }
        }
      }

      if (!voData) {
        await safeSend(sock, jid, {
          text:
            'Gagal membuka View Once.\n' +
            (failReason || `Tidak ada pesan View Once di chat ini.\nReply pesan View Once lalu ketik *${p}open*.`) +
            `\n\nTips: reply langsung pesan View Once-nya dengan *${p}open* (jangan lewat tombol), ` +
            'dan pastikan View Once belum dibuka di HP.',
          quoted: msg,
        });
        break;
      }

      await processViewOnce(sock, voData, msg, targetMsg);
      break;
    }

    // ============================================================
    // GRUP — AUTO TAG, HIDETAG & NATIVE @ALL
    // ============================================================
    case 'tag': {
      if (!isGroupJid(jid)) {
        await safeSend(sock, jid, { text: `Perintah *${p}tag* hanya berlaku di grup.` });
        break;
      }

      const isActive = tagStates.get(jid) === true;
      const groupMeta = await sock.groupMetadata(jid);
      const count = groupMeta.participants.length;

      await sendToggleCard(sock, jid, {
        title: 'Auto-Tag Grup',
        body:
          `Status: *${isActive ? 'ON' : 'OFF'}*\n` +
          `Grup: *${groupMeta.subject}* (${count} member)`,
        footer: 'Pilih aksi di bawah',
        buttons: [
          isActive
            ? { id: `${p}tagoff`, text: 'Matikan Auto-Tag' }
            : { id: `${p}tagon`, text: 'Aktifkan Auto-Tag' },
        ],
        fallbackText: `*Auto-Tag:* ${isActive ? 'ON' : 'OFF'}\n${groupMeta.subject} (${count} member)\n\n${isActive ? `${p}tagoff untuk mematikan` : `${p}tagon untuk mengaktifkan`}`,
        quoted: msg,
      });
      break;
    }

    case 'tagon': {
      if (!isGroupJid(jid)) {
        await safeSend(sock, jid, { text: `Perintah *${p}tagon* hanya berlaku di grup.` });
        break;
      }

      tagStates.set(jid, true);
      saveTagStates();

      const groupMeta = await sock.groupMetadata(jid);
      const count = groupMeta.participants.length;

      await sendToggleCard(sock, jid, {
        title: 'Auto-Tag',
        body: `Status: *ON* (${count} member di-tag invisible).`,
        buttons: [{ id: `${p}tagoff`, text: 'Matikan Auto-Tag' }],
        fallbackText: `Auto-Tag *ON* (${count} member). Matikan: *${p}tagoff*`,
      });
      break;
    }

    case 'tagoff': {
      if (!isGroupJid(jid)) {
        await safeSend(sock, jid, { text: `Perintah *${p}tagoff* hanya berlaku di grup.` });
        break;
      }

      tagStates.set(jid, false);
      saveTagStates();

      await sendToggleCard(sock, jid, {
        title: 'Auto-Tag',
        body: 'Status: *OFF*.',
        buttons: [{ id: `${p}tagon`, text: 'Aktifkan Auto-Tag' }],
        fallbackText: `Auto-Tag *OFF*. Aktifkan: *${p}tagon*`,
      });
      break;
    }

    case 'hidetag': {
      if (!isGroupJid(jid)) {
        await safeSend(sock, jid, { text: `Perintah *${p}hidetag* hanya berlaku di grup.`, quoted: msg });
        break;
      }

      const groupMeta = await sock.groupMetadata(jid);
      const participants = groupMeta.participants.map((pt) => pt.id);
      if (participants.length === 0) {
        await safeSend(sock, jid, { text: 'Tidak ada member yang dapat di-tag.', quoted: msg });
        break;
      }

      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedMsg = ctxInfo?.quotedMessage;

      let tagText = args.trim();
      if (!tagText && quotedMsg) {
        tagText =
          quotedMsg.conversation ||
          quotedMsg.extendedTextMessage?.text ||
          quotedMsg.imageMessage?.caption ||
          quotedMsg.videoMessage?.caption ||
          '';
      }

      if (!tagText) tagText = '*Announcement*';

      const replyTarget = (quotedMsg && ctxInfo?.stanzaId) ? {
        key: {
          remoteJid: jid,
          fromMe: ctxInfo?.participant ? ctxInfo.participant === sock.user?.id : false,
          id: ctxInfo.stanzaId,
          participant: ctxInfo?.participant || jid,
        },
        message: quotedMsg,
      } : null;

      await safeSend(sock, jid, {
        text: tagText,
        mentions: participants,
        ...(replyTarget ? { quoted: replyTarget } : {}),
      });
      break;
    }

    case 'tagall': {
      if (!isGroupJid(jid)) {
        await safeSend(sock, jid, { text: `Perintah *${p}tagall* hanya berlaku di grup.`, quoted: msg });
        break;
      }
      const announcement = args.trim() || 'Pengumuman untuk seluruh member.';
      await safeSend(sock, jid, {
        text: `@all\n\n${announcement}`,
        mentionAll: true,
      });
      break;
    }

    // ============================================================
    // GRUP — WELCOME / GOODBYE
    // ============================================================
    case 'welcome': {
      if (!isGroupJid(jid)) {
        await safeSend(sock, jid, { text: `Perintah *${p}welcome* hanya berlaku di grup.` });
        break;
      }
      const ws = getWelcomeState(jid);
      const enabled = !!ws?.enabled;
      const groupMeta = await sock.groupMetadata(jid);
      const body =
        `Status: *${enabled ? 'ON' : 'OFF'}*\n` +
        `Grup: *${groupMeta.subject}*\n\n` +
        `*Welcome:*\n${ws?.welcomeMsg || DEFAULT_WELCOME}\n\n` +
        `*Goodbye:*\n${ws?.byeMsg || DEFAULT_BYE}\n\n` +
        `Placeholder: {name}, {group}, {count}\n` +
        `Ubah pesan: *${p}setwelcome* / *${p}setbye*`;

      await sendToggleCard(sock, jid, {
        title: 'Welcome / Goodbye',
        body,
        footer: `Bot v${CONFIG.VERSION}`,
        buttons: [
          enabled
            ? { id: `${p}weloff`, text: 'Matikan Welcome' }
            : { id: `${p}welon`, text: 'Aktifkan Welcome' },
        ],
        fallbackText: `${body}\n\n${enabled ? `${p}weloff untuk mematikan` : `${p}welon untuk mengaktifkan`}`,
      });
      break;
    }

    case 'welon': {
      if (!isGroupJid(jid)) {
        await safeSend(sock, jid, { text: `Perintah *${p}welon* hanya berlaku di grup.` });
        break;
      }
      setWelcomeEnabled(jid, true);
      await sendToggleCard(sock, jid, {
        title: 'Welcome / Goodbye',
        body: 'Status: *ON*.',
        buttons: [{ id: `${p}weloff`, text: 'Matikan' }],
        fallbackText: `Welcome/Goodbye *ON*. Matikan: *${p}weloff*`,
      });
      break;
    }

    case 'weloff': {
      if (!isGroupJid(jid)) {
        await safeSend(sock, jid, { text: `Perintah *${p}weloff* hanya berlaku di grup.` });
        break;
      }
      setWelcomeEnabled(jid, false);
      await sendToggleCard(sock, jid, {
        title: 'Welcome / Goodbye',
        body: 'Status: *OFF*.',
        buttons: [{ id: `${p}welon`, text: 'Aktifkan' }],
        fallbackText: `Welcome/Goodbye *OFF*. Aktifkan: *${p}welon*`,
      });
      break;
    }

    case 'setwelcome': {
      if (!isGroupJid(jid)) {
        await safeSend(sock, jid, { text: `Perintah *${p}setwelcome* hanya berlaku di grup.` });
        break;
      }
      if (!args) {
        await safeSend(sock, jid, {
          text:
            `Format: *${p}setwelcome <pesan>*\n\n` +
            `Placeholder:\n- {name} : mention member\n- {group} : nama grup\n- {count} : jumlah member\n\n` +
            `Contoh:\n${p}setwelcome Halo {name}, selamat datang di {group} (member ke-{count}).`,
          quoted: msg,
        });
        break;
      }
      setWelcomeMsg(jid, args);
      await safeSend(sock, jid, { text: `Pesan welcome diperbarui.\n\n${args}`, quoted: msg });
      break;
    }

    case 'setbye': {
      if (!isGroupJid(jid)) {
        await safeSend(sock, jid, { text: `Perintah *${p}setbye* hanya berlaku di grup.` });
        break;
      }
      if (!args) {
        await safeSend(sock, jid, {
          text:
            `Format: *${p}setbye <pesan>*\n\n` +
            `Placeholder:\n- {name} : mention member\n- {group} : nama grup\n- {count} : jumlah member\n\n` +
            `Contoh:\n${p}setbye Sampai jumpa {name}.`,
          quoted: msg,
        });
        break;
      }
      setByeMsg(jid, args);
      await safeSend(sock, jid, { text: `Pesan goodbye diperbarui.\n\n${args}`, quoted: msg });
      break;
    }

    // ============================================================
    // DOWNLOADER
    // ============================================================
    case 'dloff': {
      dlOffStates.set(jid, true);
      saveDlOffStates();
      await sendToggleCard(sock, jid, {
        title: 'Auto-Download',
        body: `Status: *OFF* di chat ini.\nPerintah *${p}dl <link>* tetap tersedia secara manual.`,
        buttons: [{ id: `${p}dlon`, text: 'Aktifkan' }],
        fallbackText: `Auto-download *OFF*. Aktifkan: *${p}dlon*`,
        quoted: msg,
      });
      break;
    }

    case 'dlon': {
      dlOffStates.delete(jid);
      saveDlOffStates();
      await sendToggleCard(sock, jid, {
        title: 'Auto-Download',
        body: 'Status: *ON* di chat ini.\nMulti media otomatis dikirim sebagai Album.',
        buttons: [{ id: `${p}dloff`, text: 'Matikan' }],
        fallbackText: 'Auto-download *ON*.',
        quoted: msg,
      });
      break;
    }

    case 'dlstatus': {
      const enabled = isAutoDownloadEnabled(jid);
      await sendToggleCard(sock, jid, {
        title: 'Auto-Download',
        body: `Status: *${enabled ? 'ON' : 'OFF'}*\nAlbum Grid: *${CONFIG.UI_ALBUM ? 'Aktif' : 'Nonaktif'}*`,
        buttons: [
          enabled
            ? { id: `${p}dloff`, text: 'Matikan' }
            : { id: `${p}dlon`, text: 'Aktifkan' },
        ],
        fallbackText: `Auto-Download: *${enabled ? 'ON' : 'OFF'}*`,
        quoted: msg,
      });
      break;
    }

    case 'dl': {
      const ctxInfo   = msg.message?.extendedTextMessage?.contextInfo;
      const quotedMsg = ctxInfo?.quotedMessage;
      const quotedId  = ctxInfo?.stanzaId;

      let urlMatch = args.match(URL_REGEX);
      let targetQuoted = msg;

      if (!urlMatch && quotedMsg) {
        const quotedText =
          quotedMsg.conversation ||
          quotedMsg.extendedTextMessage?.text ||
          quotedMsg.imageMessage?.caption ||
          quotedMsg.videoMessage?.caption ||
          '';
        urlMatch = quotedText.match(URL_REGEX);
        if (urlMatch && quotedId) {
          targetQuoted = {
            key: {
              remoteJid: jid,
              fromMe: ctxInfo?.participant ? ctxInfo.participant === sock.user?.id : false,
              id: quotedId,
              participant: ctxInfo?.participant || jid,
            },
            message: quotedMsg,
          };
        }
      }

      if (!urlMatch) {
        await safeSend(sock, jid, {
          text: `Format: *${p}dl <link>*\nAtau reply pesan berisi link lalu ketik *${p}dl*.`,
          quoted: msg,
        });
        break;
      }

      const url = urlMatch[0];
      const platform = detectPlatform(url);
      if (!platform) {
        await safeSend(sock, jid, {
          text: 'Link tidak dikenali. Platform didukung: TikTok, Instagram, X/Twitter, Facebook, YouTube.',
          quoted: msg,
        });
        break;
      }

      log.info(`${p}dl request: ${platform} from ${jid}`);
      const statusMsg = await safeSend(sock, jid, { text: 'Memproses download...', quoted: msg });

      try {
        await runDownloader(sock, jid, url, platform, targetQuoted);
        if (statusMsg) { try { await sock.sendMessage(jid, { delete: statusMsg.key }); } catch (_) {} }
        log.ok(`Download berhasil untuk ${platform}`);
      } catch (err) {
        log.err(`Download error: ${err.message}`);
        const errorText = `Download gagal:\n${(err.message || 'unknown error').slice(0, 400)}`;
        if (statusMsg) {
          try { await sock.sendMessage(jid, { text: errorText, edit: statusMsg.key }); }
          catch (_) { await safeSend(sock, jid, { text: errorText, quoted: msg }); }
        } else {
          await safeSend(sock, jid, { text: errorText, quoted: msg });
        }
      }
      break;
    }

    // ============================================================
    // STICKER & MEDIA CONVERTER (mendukung foto/video biasa + View Once!)
    // ============================================================
    case 'sticker': {
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedInner = unwrapMessageContainer(ctxInfo?.quotedMessage);

      if (quotedInner?.stickerMessage) {
        await safeSend(sock, jid, {
          text: `Media tersebut sudah berbentuk stiker. Gunakan *${p}toimage* atau *${p}tovideo* untuk mengonversi.`,
          quoted: msg,
        });
        break;
      }

      try {
        await safeSend(sock, jid, { react: { text: '⏳', key: msg.key } });
        const resolved = await resolveMediaBuffer(sock, jid, msg, ctxInfo, ['image', 'video']);

        if (!resolved) {
          await safeSend(sock, jid, {
            text: `Reply ke foto/video (termasuk View Once) atau kirim media dengan caption *${p}sticker*.`,
            quoted: msg,
          });
          break;
        }

        if (!resolved.buffer || resolved.buffer.length === 0) {
          throw new Error('Buffer media kosong.');
        }

        const isVideo = resolved.type === 'video';
        await sendSticker(sock, jid, resolved.buffer, msg, isVideo, args.trim());
        await safeSend(sock, jid, { react: { text: '✅', key: msg.key } });
        log.ok(`Sticker created from ${resolved.type}`);
      } catch (e) {
        log.err(`Sticker creation failed: ${e.message}`);
        await safeSend(sock, jid, { text: `Gagal membuat stiker: ${e.message}`, quoted: msg });
      }
      break;
    }

    case 'antidelete':
    case 'antidel': {
      const arg = String(args || '').trim().toLowerCase().split(/\s+/)[0];
      if (arg === 'on') antiDeleteStates.set(jid, true);
      else if (arg === 'off') antiDeleteStates.delete(jid);
      else {
        await safeSend(sock, jid, {
          text: `Anti-Hapus Pesan: *${isAntiDeleteOn(jid) ? 'ON' : 'OFF'}*\nGunakan *${p}antidelete on* atau *${p}antidelete off*.\nBot hanya bisa memulihkan pesan yang diterima SETELAH fitur ini aktif (View Once tidak disimpan).`,
          quoted: msg,
        });
        break;
      }
      saveAntiDeleteStates();
      await safeSend(sock, jid, { text: `Anti-Hapus Pesan di chat ini: *${arg.toUpperCase()}*`, quoted: msg });
      break;
    }

    case 'toimg':
    case 'toimage': {
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedMsg = ctxInfo?.quotedMessage;
      const quotedId = ctxInfo?.stanzaId;

      if (!quotedId || !quotedMsg) {
        await safeSend(sock, jid, { text: `Reply ke stiker, lalu ketik *${p}toimage*.`, quoted: msg });
        break;
      }
      if (!quotedMsg?.stickerMessage) {
        await safeSend(sock, jid, { text: 'Pesan yang di-reply bukan stiker.', quoted: msg });
        break;
      }

      const stickerMsg = {
        key: { remoteJid: jid, fromMe: false, id: quotedId, participant: ctxInfo?.participant || jid },
        message: quotedMsg,
      };

      await convertStickerToMedia(sock, jid, stickerMsg, 'image');
      break;
    }

    case 'togif':
    case 'tovideo': {
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedMsg = ctxInfo?.quotedMessage;
      const quotedId = ctxInfo?.stanzaId;

      if (!quotedId || !quotedMsg) {
        await safeSend(sock, jid, { text: `Reply ke stiker, lalu ketik *${p}tovideo*.`, quoted: msg });
        break;
      }
      if (!quotedMsg?.stickerMessage) {
        await safeSend(sock, jid, { text: 'Pesan yang di-reply bukan stiker.', quoted: msg });
        break;
      }

      const stickerMsg = {
        key: { remoteJid: jid, fromMe: false, id: quotedId, participant: ctxInfo?.participant || jid },
        message: quotedMsg,
      };

      await convertStickerToMedia(sock, jid, stickerMsg, 'video');
      break;
    }

    case 'toptv': {
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      try {
        await safeSend(sock, jid, { react: { text: '⏳', key: msg.key } });
        const resolved = await resolveMediaBuffer(sock, jid, msg, ctxInfo, ['video']);
        if (!resolved) {
          await safeSend(sock, jid, {
            text: `Reply ke video (atau kirim video dengan caption *${p}toptv*) untuk diubah menjadi Video Note.`,
            quoted: msg,
          });
          break;
        }
        if (!resolved.buffer || resolved.buffer.length === 0) throw new Error('Buffer video kosong.');

        const ptvBuf = await convertVideoToPtv(resolved.buffer);
        await safeSend(sock, jid, {
          video: ptvBuf,
          mimetype: 'video/mp4',
          ptv: true,
          quoted: msg,
        });
        stats.inc('video');
        await safeSend(sock, jid, { react: { text: '✅', key: msg.key } });
        log.ok(`Video converted to PTV (${(ptvBuf.length / 1024).toFixed(1)} KB)`);
      } catch (e) {
        log.err(`toptv failed: ${e.message}`);
        await safeSend(sock, jid, { text: `Gagal membuat Video Note: ${e.message}`, quoted: msg });
      }
      break;
    }

    case 'tomp3':
    case 'toaudio':
    case 'tovn': {
      const isVn = cmd === 'tovn';
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;

      try {
        await safeSend(sock, jid, { react: { text: '⏳', key: msg.key } });
        const resolved = await resolveMediaBuffer(sock, jid, msg, ctxInfo, ['video', 'audio']);
        if (!resolved) {
          await safeSend(sock, jid, {
            text: `Reply ke video atau audio, lalu ketik *${p}${cmd}*.`,
            quoted: msg,
          });
          break;
        }
        if (!resolved.buffer || resolved.buffer.length === 0) throw new Error('Buffer media kosong.');

        const outAudio = await convertMediaToAudio(resolved.buffer, isVn);

        if (isVn) {
          await safeSend(sock, jid, {
            audio: outAudio,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true,
            quoted: msg,
          });
        } else {
          await safeSend(sock, jid, {
            audio: outAudio,
            mimetype: 'audio/mpeg',
            fileName: 'audio.mp3',
            quoted: msg,
          });
        }

        await safeSend(sock, jid, { react: { text: '✅', key: msg.key } });
        log.ok(`Converted media to ${isVn ? 'VN' : 'MP3'} (${(outAudio.length / 1024).toFixed(1)} KB)`);
      } catch (e) {
        log.err(`Audio convert failed: ${e.message}`);
        await safeSend(sock, jid, { text: `Gagal konversi audio: ${e.message}`, quoted: msg });
      }
      break;
    }

    // ============================================================
    // MEDIA — IMAGE FILTERS
    // ============================================================
    case 'blur':
    case 'grayscale':
    case 'flip':
    case 'flipv':
    case 'rotate':
    case 'crop':
    case 'dark':
    case 'bright': {
      const { names, args: filterArgs } = parseFilterCommand(args, cmd);
      await handleImageFilter(sock, msg, names, filterArgs);
      break;
    }

    // ============================================================
    // MEDIA — WATERMARK STICKER (mendukung stiker, foto, video & View Once)
    // ============================================================
    case 'wm': {
      const wmText = args.trim();
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;

      if (!wmText) {
        await safeSend(sock, jid, {
          text:
            `Format: reply stiker/foto/video lalu ketik *${p}wm <author>* atau *${p}wm <pack> | <author>*.\n\n` +
            `Contoh: ${p}wm Pack | Author\n` +
            `_Watermark tampil pada detail stiker saat di-tap._`,
          quoted: msg,
        });
        break;
      }

      try {
        await safeSend(sock, jid, { react: { text: '⏳', key: msg.key } });
        const resolved = await resolveMediaBuffer(sock, jid, msg, ctxInfo, ['sticker', 'image', 'video']);

        if (!resolved) {
          await safeSend(sock, jid, {
            text: `Reply ke stiker, foto, atau video dengan perintah *${p}wm <author>*.`,
            quoted: msg,
          });
          break;
        }
        if (!resolved.buffer || resolved.buffer.length === 0) throw new Error('Buffer media kosong.');

        let stickerBuf = resolved.buffer;
        if (resolved.type === 'image' || resolved.type === 'video') {
          stickerBuf = await toWebpBuffer(resolved.buffer, resolved.type === 'video');
        }

        const out = await addWatermark(stickerBuf, wmText);

        await sock.sendMessage(jid, { sticker: out, mimetype: 'image/webp' }, { quoted: msg });
        stats.inc('sticker');
        await safeSend(sock, jid, { react: { text: '✅', key: msg.key } });
        log.ok(`Watermark sticker: "${wmText.slice(0, 30)}"`);
      } catch (e) {
        log.err(`wm error: ${e.message}`);
        await safeSend(sock, jid, { text: `Gagal membuat watermark: ${e.message}`, quoted: msg }).catch(() => {});
      }
      break;
    }

    // ============================================================
    // SCHEDULER / REMINDER
    // ============================================================
    case 'reminder': {
      const secArg = parseInt(args.split(/\s+/)[0], 10);

      const ctxInfo   = msg.message?.extendedTextMessage?.contextInfo;
      const quotedId  = ctxInfo?.stanzaId;
      const quotedMsg = ctxInfo?.quotedMessage;

      if (!quotedMsg || !quotedId) {
        await safeSend(sock, jid, {
          text:
            `Reply ke pesan yang ingin dijadwalkan, lalu ketik *${p}reminder <detik>*.\n` +
            `Contoh: ${p}reminder 600 (10 menit)`,
          quoted: msg,
        });
        break;
      }

      if (!secArg || secArg <= 0) {
        await safeSend(sock, jid, {
          text: `Format: *${p}reminder <detik>*\nContoh: ${p}reminder 600`,
          quoted: msg,
        });
        break;
      }

      try {
        const content = await captureQuotedContent(sock, jid, quotedId, quotedMsg, ctxInfo);
        const intervalMs = secArg * 1000;
        const r = addReminder(jid, content, intervalMs);
        await sendToggleCard(sock, jid, {
          title: `Reminder #${r.id} Diset`,
          body:
            `Interval: Tiap *${secArg} detik*\n` +
            `Tipe: *${content.type}*\n` +
            `Jadwal pertama: ${formatDueAt(r.dueAt)}`,
          buttons: [
            { id: `${p}delremind ${r.id}`, text: `Batalkan #${r.id}` },
            { id: `${p}reminders`, text: 'Lihat Semua' },
          ],
          fallbackText:
            `Reminder #${r.id} diset (tiap ${secArg}d, tipe: ${content.type}).\n` +
            `Jadwal pertama: ${formatDueAt(r.dueAt)}\nBatalkan: *${p}delremind ${r.id}*`,
          quoted: msg,
        });
      } catch (e) {
        await safeSend(sock, jid, { text: `Gagal menyimpan reminder: ${e.message}`, quoted: msg });
      }
      break;
    }

    case 'reminders': {
      const list = listReminders(jid);
      if (!list.length) {
        await safeSend(sock, jid, { text: 'Tidak ada reminder aktif di chat ini.' });
        break;
      }
      const body = list.map((r) => {
        const preview = r.content.type === 'text'
          ? r.content.text
          : `[${r.content.type}]${r.content.text ? ' ' + r.content.text : ''}`;
        return `#${r.id} · tiap ${r.intervalMs / 1000}d · ${formatDueAt(r.dueAt)}\n${preview.slice(0, 60)}`;
      }).join('\n\n');

      const rows = list.slice(0, 25).map((r) => {
        const preview = r.content.type === 'text'
          ? r.content.text.slice(0, 40)
          : `[${r.content.type}]`;
        return {
          title: `Hapus Reminder #${r.id}`,
          description: `Tiap ${r.intervalMs / 1000}d · ${preview}`,
          id: `${p}delremind ${r.id}`,
        };
      });

      await sendDropdown(sock, jid, {
        title: `Reminder Aktif (${list.length})`,
        body,
        footer: 'Pilih dari daftar untuk membatalkan',
        buttonLabel: 'Hapus Reminder',
        sections: [{ title: 'Batalkan Reminder', rows }],
        fallbackText: `*Reminder Aktif (${list.length})*\n\n${body}\n\nHapus: *${p}delremind <id>*`,
      });
      break;
    }

    case 'delremind': {
      const idArg = parseInt(args, 10);
      if (!idArg) {
        await safeSend(sock, jid, { text: `Format: *${p}delremind <id>*` });
        break;
      }
      const ok = cancelReminder(idArg, jid);
      await safeSend(sock, jid, {
        text: ok ? `Reminder #${idArg} dibatalkan.` : `Reminder #${idArg} tidak ditemukan.`,
      });
      break;
    }

    // ============================================================
    // SISTEM — SET PREFIX
    // ============================================================
    case 'setprefix': {
      if (!args) {
        await safeSend(sock, jid, {
          text:
            `Format: *${p}setprefix <prefix_baru>*\n` +
            `Prefix aktif: *${p}*`,
          quoted: msg,
        });
        break;
      }
      const newPrefix = args.split(/\s+/)[0];
      if (newPrefix.length > 5) {
        await safeSend(sock, jid, { text: 'Prefix terlalu panjang (maksimal 5 karakter).', quoted: msg });
        break;
      }
      try {
        const oldPrefix = p;
        setPrefix(newPrefix);
        await safeSend(sock, jid, {
          text: `Prefix diubah: *${oldPrefix}* -> *${newPrefix}*\nGunakan *${newPrefix}help* untuk menu.`,
          quoted: msg,
        });
      } catch (e) {
        await safeSend(sock, jid, { text: `Gagal mengubah prefix: ${e.message}`, quoted: msg });
      }
      break;
    }

    // ============================================================
    // AUTO REPLY
    // ============================================================
    case 'listauto': {
      if (!isPrivateJid(jid)) {
        await safeSend(sock, jid, { text: 'Auto-reply hanya tersedia di private chat.' });
        break;
      }
      const keys = Object.keys(autoReplies);
      if (keys.length === 0) {
        await safeSend(sock, jid, { text: `Belum ada auto-reply.\nGunakan *${p}set trigger | balasan* untuk menambah.` });
        break;
      }
      const list = keys.map((k, i) => {
        const e = autoReplies[k];
        const trigLabel = k.startsWith('__photo__') ? `[foto:${k.slice(9, 17)}]` : k;
        const valLabel  = e.type === 'photo' ? `[foto] ${e.caption || ''}` : e.value;
        return `${i + 1}. *${trigLabel}* -> ${valLabel.slice(0, 50)}`;
      }).join('\n');

      const rows = keys.slice(0, 25).map((k) => {
        const e = autoReplies[k];
        const trigLabel = k.startsWith('__photo__') ? `[foto:${k.slice(9, 17)}]` : k;
        const valLabel  = e.type === 'photo' ? `[foto] ${e.caption || ''}` : e.value;
        return {
          title: `Hapus "${trigLabel.slice(0, 24)}"`,
          description: valLabel.slice(0, 60),
          id: `${p}del ${k}`,
        };
      });

      await sendDropdown(sock, jid, {
        title: `Daftar Auto-Reply (${keys.length})`,
        body: list,
        footer: 'Pilih dari daftar untuk menghapus trigger',
        buttonLabel: 'Hapus Auto-Reply',
        sections: [{ title: 'Hapus Trigger', rows }],
        fallbackText: `*Daftar Auto-Reply (${keys.length}):*\n\n${list}\n\nHapus: *${p}del <trigger>*`,
      });
      break;
    }

    case 'del': {
      if (!isPrivateJid(jid)) {
        await safeSend(sock, jid, { text: 'Auto-reply hanya tersedia di private chat.' });
        break;
      }
      const trigger = args.trim().toLowerCase();
      if (!trigger) {
        await safeSend(sock, jid, { text: `Format: *${p}del <trigger>*` });
        break;
      }
      if (!autoReplies[trigger]) {
        await safeSend(sock, jid, { text: `Trigger *${trigger}* tidak ditemukan.` });
        break;
      }
      if (autoReplies[trigger].type === 'photo') {
        try { fs.unlinkSync(path.join(PHOTO_STORE_DIR, autoReplies[trigger].value)); } catch (_) {}
      }
      delete autoReplies[trigger];
      saveAutoReplies(autoReplies);
      await safeSend(sock, jid, { text: `Auto-reply *${trigger}* dihapus.` });
      break;
    }

    case 'set': {
      if (!isPrivateJid(jid)) {
        await safeSend(sock, jid, { text: 'Auto-reply hanya tersedia di private chat.' });
        break;
      }

      const ctxInfo   = msg.message?.extendedTextMessage?.contextInfo;
      const quotedMsg = ctxInfo?.quotedMessage;
      const quotedId  = ctxInfo?.stanzaId;
      const selfPhoto = msg.message?.imageMessage || null;

      let trigger = null;
      let replyEntry = null;

      if (quotedMsg) {
        const qText  = quotedMsg?.conversation || quotedMsg?.extendedTextMessage?.text || null;
        const qPhoto = quotedMsg?.imageMessage || null;

        if (qPhoto) {
          const fakeMsg = {
            key    : { remoteJid: jid, fromMe: false, id: quotedId, participant: ctxInfo?.participant || jid },
            message: quotedMsg,
          };
          try {
            const buf = await downloadMediaMessage(fakeMsg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
            trigger = photoHash(buf);
            const tFile = path.join(PHOTO_STORE_DIR, `trigger_${trigger.slice(9)}.jpg`);
            fs.writeFileSync(tFile, buf);
          } catch (e) {
            await safeSend(sock, jid, { text: 'Gagal mengunduh foto trigger: ' + e.message });
            break;
          }
        } else if (qText) {
          trigger = qText.trim().toLowerCase();
        }

        if (selfPhoto) {
          try {
            const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
            const fname = `reply_${Date.now()}.jpg`;
            fs.writeFileSync(path.join(PHOTO_STORE_DIR, fname), buf);
            replyEntry = { type: 'photo', value: fname, caption: selfPhoto.caption || '' };
          } catch (e) {
            await safeSend(sock, jid, { text: 'Gagal menyimpan foto balasan: ' + e.message });
            break;
          }
        } else {
          replyEntry = { type: 'text', value: args };
        }
      } else {
        if (selfPhoto) {
          trigger = args.toLowerCase();
          try {
            const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
            const fname = `reply_${Date.now()}.jpg`;
            fs.writeFileSync(path.join(PHOTO_STORE_DIR, fname), buf);
            replyEntry = {
              type: 'photo',
              value: fname,
              caption: args.replace(new RegExp(trigger.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), '').trim() || '',
            };
          } catch (e) {
            await safeSend(sock, jid, { text: 'Gagal menyimpan foto: ' + e.message });
            break;
          }
        } else {
          const sep = args.indexOf('|');
          if (sep === -1) {
            await safeSend(sock, jid, {
              text:
                `*Format ${p}set:*\n\n` +
                `1. Teks -> Teks: ${p}set halo | hai juga\n` +
                `2. Teks -> Foto: kirim foto dengan caption ${p}set halo\n` +
                `3. Foto -> Teks: reply foto lalu ${p}set balasan\n` +
                `4. Foto -> Foto: reply foto lalu kirim foto + caption ${p}set`,
            });
            break;
          }
          trigger    = args.slice(0, sep).trim().toLowerCase();
          replyEntry = { type: 'text', value: args.slice(sep + 1).trim() };
        }
      }

      if (!trigger) {
        await safeSend(sock, jid, { text: 'Trigger tidak boleh kosong.' });
        break;
      }
      if (!replyEntry || !replyEntry.value) {
        await safeSend(sock, jid, { text: 'Balasan tidak boleh kosong.' });
        break;
      }

      autoReplies[trigger] = replyEntry;
      saveAutoReplies(autoReplies);

      const trigLabel = trigger.startsWith('__photo__') ? '[foto]' : `*${trigger}*`;
      const valLabel  = replyEntry.type === 'photo' ? '[foto]' : replyEntry.value;
      log.ok(`Auto-reply set: "${trigger}" -> ${valLabel}`);
      await safeSend(sock, jid, {
        text: `Auto-reply disimpan.\nTrigger: ${trigLabel}\nBalasan: ${valLabel}`,
        quoted: msg,
      });
      break;
    }

    // ============================================================
    // AI CHAT
    // ============================================================
    case 'ask': {
      const ctxInfo   = msg.message?.extendedTextMessage?.contextInfo;
      const quotedMsg = ctxInfo?.quotedMessage;
      const quotedId  = ctxInfo?.stanzaId;

      const replyTargetMsg = (quotedMsg && quotedId) ? {
        key: {
          remoteJid: jid,
          fromMe: ctxInfo?.participant ? ctxInfo.participant === sock.user?.id : false,
          id: quotedId,
          participant: ctxInfo?.participant || jid,
        },
        message: quotedMsg,
      } : msg;

      let promptText = args.trim();
      let docContent = null;
      let docName = null;

      const quotedDoc = quotedMsg?.documentMessage;
      if (quotedDoc && quotedId) {
        docName = quotedDoc.fileName || 'unknown';
        const docCaption = quotedDoc.caption || '';
        try {
          await safeSend(sock, jid, { text: `Membaca *${docName}*...`, quoted: msg });
          const docBuf = await downloadMediaMessage(replyTargetMsg, 'buffer', {}, {
            logger, reuploadRequest: sock.updateMediaMessage,
          });
          const extracted = await extractDocumentText(docBuf, docName);
          if (extracted) {
            docContent = extracted.length > 100_000
              ? extracted.slice(0, 100_000) + '\n\n[...dipotong]'
              : extracted;
          } else {
            await safeSend(sock, jid, { text: `Tidak ada teks yang dapat dibaca dari *${docName}*.`, quoted: msg });
            break;
          }
          if (!promptText && docCaption) promptText = docCaption;
        } catch (e) {
          log.err(`ask doc read error: ${e.message}`);
          await safeSend(sock, jid, { text: `Gagal membaca *${docName}*: ${e.message}`, quoted: msg });
          break;
        }
      }

      let quotedText = null;
      if (quotedMsg && !quotedDoc) {
        quotedText =
          quotedMsg.conversation ||
          quotedMsg.extendedTextMessage?.text ||
          quotedMsg.imageMessage?.caption ||
          quotedMsg.videoMessage?.caption ||
          null;
      }

      if (docContent) {
        promptText = promptText
          ? `[Isi file ${docName}]:\n${docContent}\n\n[Pertanyaan/Instruksi]: ${promptText}`
          : `Berikut isi file ${docName}:\n\n${docContent}\n\nJelaskan atau rangkum isi file tersebut.`;
      } else if (quotedText) {
        promptText = promptText
          ? `[Pesan yang di-reply]: "${quotedText}"\n\n[Pertanyaan/Instruksi]: ${promptText}`
          : `Jawab, jelaskan, atau tanggapi pesan berikut:\n"${quotedText}"`;
      }

      let image = null;
      try {
        const resolvedImg = await resolveMediaBuffer(sock, jid, msg, ctxInfo, ['image', 'sticker']);
        if (resolvedImg?.buffer) {
          image = {
            base64: resolvedImg.buffer.toString('base64'),
            mime: resolvedImg.media?.mimetype || 'image/jpeg',
          };
          if (!promptText) promptText = 'Jelaskan gambar ini.';
        }
      } catch (e) {
        log.err(`ask image read error: ${e.message}`);
        await safeSend(sock, jid, { text: `Gagal membaca foto: ${e.message}`, quoted: msg });
        break;
      }

      if (!promptText) {
        await safeSend(sock, jid, {
          text: `Format: *${p}ask <pertanyaan>*\nAtau reply pesan, foto, maupun file (ZIP/PDF/teks) lalu ketik *${p}ask <instruksi>*.`,
          quoted: msg,
        });
        break;
      }

      await askStatelessAI(sock, jid, promptText, replyTargetMsg, image);
      break;
    }

    case 'ai': {
      const globalOn = isAiGlobalEnabled();
      const chatOn = isAiEnabled(jid);
      const hasConfig = !!(aiConfig.apiKey && aiConfig.model && aiConfig.baseUrl);
      const masked = aiConfig.apiKey
        ? aiConfig.apiKey.slice(0, 6) + '...' + aiConfig.apiKey.slice(-4)
        : '(belum diset)';
      const chatLine = isPrivateJid(jid) ? `Chat ini: *${chatOn ? 'ON' : 'OFF'}*\n` : '';

      const body =
        `Global: *${globalOn ? 'ON' : 'OFF'}* · Config: *${hasConfig ? 'Siap' : 'Belum lengkap'}*\n` +
        chatLine +
        `Pengecualian OFF: ${countAiChatOff()} chat\n` +
        `Model: *${aiConfig.model || '-'}*\n` +
        `Key: ${masked}\n` +
        `URL: ${aiConfig.baseUrl || '-'}\n` +
        `AI Rich (Code/Table): *${CONFIG.UI_AI_RICH ? 'Aktif' : 'Nonaktif'}*\n\n` +
        `*System Prompt:*\n${(aiConfig.systemPrompt || DEFAULT_SYSTEM_PROMPT).slice(0, 220)}${(aiConfig.systemPrompt || '').length > 220 ? '...' : ''}`;

      const buttons = [];
      if (!globalOn || (isPrivateJid(jid) && !chatOn)) {
        buttons.push({ id: `${p}aion`, text: 'Aktifkan AI' });
      }
      if (isPrivateJid(jid) && chatOn) {
        buttons.push({ id: `${p}aioff`, text: 'Matikan Chat Ini' });
      }
      if (globalOn) {
        buttons.push({ id: `${p}aioff all`, text: 'Matikan Semua' });
      }
      buttons.push({ id: `${p}newchat`, text: 'Reset Memory' });

      await sendToggleCard(sock, jid, {
        title: 'Panel AI Chat',
        body,
        footer: `Config: ${p}setai · Prompt: ${p}aisystem`,
        buttons,
        fallbackText:
          `${body}\n\n` +
          `${p}aion · ${p}aioff · ${p}aioff all\n` +
          `${p}setai · ${p}aisystem · ${p}newchat · ${p}newchat all`,
      });
      break;
    }

    case 'aion': {
      if (!aiConfig.apiKey || !aiConfig.model || !aiConfig.baseUrl) {
        await safeSend(sock, jid, {
          text:
            `AI belum dikonfigurasi.\n\n` +
            `Format: *${p}setai <apikey>|<model>|<baseurl>*\n` +
            `Contoh: ${p}setai sk-xxx|gpt-4o|https://api.openai.com/v1`,
          quoted: msg,
        });
        break;
      }
      setAiGlobal(true);
      if (isPrivateJid(jid)) setAiEnabled(jid, true);
      const offCount = countAiChatOff();
      const body =
        `AI Chat *ON* untuk semua private chat.\n` +
        `Model: *${aiConfig.model}*\n` +
        `Mendukung teks, foto, PDF, ZIP, serta format Code/Table.` +
        (offCount ? `\nPengecualian OFF: ${offCount} chat.` : '');

      await sendToggleCard(sock, jid, {
        title: 'AI Chat',
        body,
        buttons: [
          ...(isPrivateJid(jid) ? [{ id: `${p}aioff`, text: 'Matikan Chat Ini' }] : []),
          { id: `${p}aioff all`, text: 'Matikan Semua' },
          { id: `${p}newchat`, text: 'Reset Memory' },
        ],
        fallbackText: `${body}\n\nMatikan: *${p}aioff* / *${p}aioff all* · Reset: *${p}newchat*`,
        quoted: msg,
      });
      break;
    }

    case 'aioff': {
      if (args.toLowerCase() === 'all') {
        setAiGlobal(false);
        await sendToggleCard(sock, jid, {
          title: 'AI Chat',
          body: 'AI Chat *OFF* untuk semua chat.',
          buttons: [{ id: `${p}aion`, text: 'Aktifkan' }],
          fallbackText: `AI Chat *OFF* untuk semua chat. Aktifkan: *${p}aion*`,
          quoted: msg,
        });
        break;
      }
      if (!isPrivateJid(jid)) {
        await safeSend(sock, jid, {
          text: `AI auto-reply hanya berjalan di private chat. Gunakan *${p}aioff all* untuk mematikan semua.`,
          quoted: msg,
        });
        break;
      }
      setAiEnabled(jid, false);
      await sendToggleCard(sock, jid, {
        title: 'AI Chat',
        body: `AI Chat *OFF* untuk chat ini.\nStatus global: *${isAiGlobalEnabled() ? 'ON' : 'OFF'}*.`,
        buttons: [
          { id: `${p}aion`, text: 'Aktifkan' },
          { id: `${p}aioff all`, text: 'Matikan Semua' },
        ],
        fallbackText: `AI Chat *OFF* untuk chat ini. Aktifkan: *${p}aion* | Matikan semua: *${p}aioff all*`,
        quoted: msg,
      });
      break;
    }

    case 'setai': {
      if (!args) {
        const masked = aiConfig.apiKey
          ? aiConfig.apiKey.slice(0, 6) + '...' + aiConfig.apiKey.slice(-4)
          : '(kosong)';

        await safeSend(sock, jid, {
          text:
            `*Konfigurasi AI*\n\n` +
            `Key: ${masked}\nModel: ${aiConfig.model || '-'}\nURL: ${aiConfig.baseUrl || '-'}\n\n` +
            `Format: *${p}setai <key>|<model>|<url>*\nGunakan *-* untuk melewati field.\n\n` +
            `Contoh:\n` +
            `${p}setai sk-xxx|gpt-4o|https://api.openai.com/v1\n` +
            `${p}setai -|grok-3|-`,
          quoted: msg,
        });
        break;
      }

      const parts = args.split('|').map((s) => s.trim());
      if (parts.length !== 3) {
        await safeSend(sock, jid, {
          text: `Format harus terdiri dari 3 bagian dipisah *|*:\n*${p}setai <apikey>|<model>|<baseurl>*`,
          quoted: msg,
        });
        break;
      }

      const [newKey, newModel, newUrl] = parts;
      const changed = [];

      if (newKey && newKey !== '-') {
        aiConfig.apiKey = newKey;
        changed.push('- API Key diperbarui');
      }
      if (newModel && newModel !== '-') {
        aiConfig.model = newModel;
        changed.push(`- Model: *${newModel}*`);
      }
      if (newUrl && newUrl !== '-') {
        aiConfig.baseUrl = newUrl.replace(/\/+$/, '');
        changed.push(`- Base URL: ${aiConfig.baseUrl}`);
      }

      if (changed.length === 0) {
        await safeSend(sock, jid, { text: 'Tidak ada konfigurasi yang diubah.', quoted: msg });
        break;
      }

      saveAiConfig();
      await sendToggleCard(sock, jid, {
        title: 'Konfigurasi AI Diperbarui',
        body: changed.join('\n'),
        buttons: [{ id: `${p}aion`, text: 'Aktifkan AI' }],
        fallbackText: `Konfigurasi AI diperbarui.\n${changed.join('\n')}\n\nAktifkan: *${p}aion*`,
        quoted: msg,
      });
      break;
    }

    case 'aisystem': {
      if (!args) {
        await safeSend(sock, jid, {
          text:
            `*System Prompt AI*\n\n${aiConfig.systemPrompt || DEFAULT_SYSTEM_PROMPT}\n\n` +
            `Ubah: *${p}aisystem <prompt>*\nReset: *${p}aisystem reset*`,
          quoted: msg,
        });
        break;
      }

      if (args.toLowerCase() === 'reset') {
        aiConfig.systemPrompt = DEFAULT_SYSTEM_PROMPT;
        saveAiConfig();
        await safeSend(sock, jid, { text: 'System prompt dikembalikan ke default.', quoted: msg });
        break;
      }

      aiConfig.systemPrompt = args;
      saveAiConfig();
      await safeSend(sock, jid, {
        text: `System prompt diperbarui.\n\n${args.slice(0, 500)}${args.length > 500 ? '...' : ''}`,
        quoted: msg,
      });
      break;
    }

    case 'newchat': {
      if (args.toLowerCase() === 'all') {
        const count = clearAllHistory();
        await safeSend(sock, jid, {
          text: `Riwayat AI di semua chat direset (${count} chat).`,
          quoted: msg,
        });
        break;
      }
      clearHistory(jid);
      await safeSend(sock, jid, {
        text: `Riwayat AI chat ini direset.\nReset semua chat: *${p}newchat all*`,
        quoted: msg,
      });
      break;
    }

    // ============================================================
    // MEDIA — STICKER MEME (.smeme / .sm)
    // ============================================================
    case 'smeme': {
      const rawText = args.trim();
      if (!rawText) {
        await safeSend(sock, jid, {
          text: `Reply foto/stiker lalu ketik \`${p}sm <atas>|<bawah>\` atau \`${p}sm <teks bawah>\`.`,
          quoted: msg,
        });
        break;
      }

      let topText = '';
      let bottomText = '';
      const sep = rawText.indexOf('|');
      if (sep !== -1) {
        topText = rawText.slice(0, sep).trim();
        bottomText = rawText.slice(sep + 1).trim();
      } else {
        bottomText = rawText;
      }

      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      try {
        await safeSend(sock, jid, { react: { text: '⏳', key: msg.key } });
        const resolved = await resolveMediaBuffer(sock, jid, msg, ctxInfo, ['image', 'sticker']);
        if (!resolved || !resolved.buffer?.length) {
          await safeSend(sock, jid, {
            text: `Reply ke foto/stiker atau kirim foto dengan caption \`${p}sm <atas>|<bawah>\`.`,
            quoted: msg,
          });
          break;
        }
        const webpBuf = await createStickerMeme(resolved.buffer, topText, bottomText);
        await sock.sendMessage(jid, { sticker: webpBuf, mimetype: 'image/webp' }, { quoted: msg });
        stats.inc('sticker');
        await safeSend(sock, jid, { react: { text: '✅', key: msg.key } });
      } catch (e) {
        log.err(`smeme error: ${e.message}`);
        await safeSend(sock, jid, { text: `Gagal buat sticker meme: ${e.message}`, quoted: msg });
      }
      break;
    }

    // ============================================================
    // MEDIA — BRAT STICKER (.brat)
    // ============================================================
    case 'brat': {
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedText =
        ctxInfo?.quotedMessage?.conversation ||
        ctxInfo?.quotedMessage?.extendedTextMessage?.text ||
        ctxInfo?.quotedMessage?.imageMessage?.caption ||
        '';
      const bratText = (args.trim() || quotedText.trim());

      if (!bratText) {
        await safeSend(sock, jid, {
          text: `Format: \`${p}brat <teks>\` atau reply pesan teks.`,
          quoted: msg,
        });
        break;
      }

      try {
        await safeSend(sock, jid, { react: { text: '⏳', key: msg.key } });
        const webpBuf = await createBratSticker(bratText);
        await sock.sendMessage(jid, { sticker: webpBuf, mimetype: 'image/webp' }, { quoted: msg });
        stats.inc('sticker');
        await safeSend(sock, jid, { react: { text: '✅', key: msg.key } });
      } catch (e) {
        log.err(`brat error: ${e.message}`);
        await safeSend(sock, jid, { text: `Gagal buat stiker brat: ${e.message}`, quoted: msg });
      }
      break;
    }

    // ============================================================
    // MEDIA — QUOTE CHAT STICKER (.qc [warna] <teks> / reply pesan)
    // ============================================================
    case 'qc': {
      const THEME_SET = new Set(['dark', 'white', 'light', 'green', 'hijau', 'blue', 'biru', 'pink']);
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      const quotedMsg = ctxInfo?.quotedMessage || null;
      const quotedText =
        quotedMsg?.conversation ||
        quotedMsg?.extendedTextMessage?.text ||
        quotedMsg?.imageMessage?.caption ||
        quotedMsg?.videoMessage?.caption ||
        '';

      let theme = 'dark';
      let customText = args.trim();
      const firstTok = customText.split(/\s+/)[0]?.toLowerCase() || '';
      const afterFirst = customText.slice(firstTok.length).trim();

      if (THEME_SET.has(firstTok) && (afterFirst || quotedText.trim())) {
        theme = firstTok;
        customText = afterFirst;
      }

      const finalText = (customText || quotedText.trim());
      if (!finalText) {
        await safeSend(sock, jid, {
          text:
            `Format: \`${p}qc <teks>\` atau reply pesan + \`${p}qc\`\n` +
            `Warna opsional: \`dark\`, \`white\`, \`green\`, \`blue\`, \`pink\`\n` +
            `Contoh: \`${p}qc white Halo dunia\``,
          quoted: msg,
        });
        break;
      }

      // Tentukan JID & nama pengirim (yang di-reply jika ada, atau pengirim perintah)
      const myJid = sock.user?.id ? `${sock.user.id.split(':')[0]}@s.whatsapp.net` : '';
      let targetJid = '';
      let senderName = '';

      if (quotedMsg) {
        targetJid = ctxInfo?.participant || (msg.key?.fromMe ? jid : myJid);
        const targetNum = (targetJid || '').split('@')[0].split(':')[0];
        const myNum = (myJid || '').split('@')[0];
        if (targetNum && targetNum === myNum) {
          senderName = sock.user?.name || msg.pushName || 'Me';
        } else {
          senderName = targetNum ? `+${targetNum}` : 'User';
        }
      } else {
        targetJid = msg.key?.fromMe ? myJid : (msg.key?.participant || jid);
        senderName = msg.pushName || (msg.key?.fromMe ? (sock.user?.name || 'Me') : 'User');
      }

      try {
        await safeSend(sock, jid, { react: { text: '⏳', key: msg.key } });

        let avatarBuffer = null;
        if (targetJid) {
          try {
            const ppUrl = await sock.profilePictureUrl(targetJid, 'image');
            if (ppUrl) {
              const resp = await axios.get(ppUrl, { responseType: 'arraybuffer', timeout: 4000 });
              if (resp?.data) avatarBuffer = Buffer.from(resp.data);
            }
          } catch (_) {
            // Foto profil privat / tidak ada -> otomatis fallback ke avatar inisial
          }
        }

        const webpBuf = await createQuoteSticker({
          name: senderName,
          text: finalText,
          avatarBuffer,
          theme,
        });

        await sock.sendMessage(jid, { sticker: webpBuf, mimetype: 'image/webp' }, { quoted: msg });
        stats.inc('sticker');
        await safeSend(sock, jid, { react: { text: '✅', key: msg.key } });
      } catch (e) {
        log.err(`qc error: ${e.message}`);
        await safeSend(sock, jid, { text: `Gagal buat quote sticker: ${e.message}`, quoted: msg });
      }
      break;
    }

    // ============================================================
    // MEDIA — COMPRESS FOTO / VIDEO (.compress / .cmp)
    // ============================================================
    case 'compress': {
      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      const fmtSize = (b) => (b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(2)} MB` : `${(b / 1024).toFixed(1)} KB`);

      try {
        await safeSend(sock, jid, { react: { text: '⏳', key: msg.key } });
        const resolved = await resolveMediaBuffer(sock, jid, msg, ctxInfo, ['image', 'video']);
        if (!resolved || !resolved.buffer?.length) {
          await safeSend(sock, jid, {
            text: `Reply foto/video (termasuk View Once) atau kirim media dengan caption \`${p}cmp\`.`,
            quoted: msg,
          });
          break;
        }

        const isVideo = resolved.type === 'video';
        const res = isVideo
          ? await compressVideo(resolved.buffer)
          : await compressImage(resolved.buffer);

        const diffPct = res.beforeBytes > 0
          ? Math.round(((res.beforeBytes - res.afterBytes) / res.beforeBytes) * 100)
          : 0;
        const sign = diffPct >= 0 ? `-${diffPct}%` : `+${Math.abs(diffPct)}%`;
        const caption = `Kompres selesai: ${fmtSize(res.beforeBytes)} -> ${fmtSize(res.afterBytes)} (${sign})`;

        if (isVideo) {
          await sock.sendMessage(jid, { video: res.buffer, mimetype: res.mime, caption }, { quoted: msg });
          stats.inc('video');
        } else {
          await sock.sendMessage(jid, { image: res.buffer, mimetype: res.mime, caption }, { quoted: msg });
          stats.inc('image');
        }
        await safeSend(sock, jid, { react: { text: '✅', key: msg.key } });
      } catch (e) {
        log.err(`compress error: ${e.message}`);
        await safeSend(sock, jid, { text: `Gagal kompres media: ${e.message}`, quoted: msg });
      }
      break;
    }

    // ============================================================
    // MODE AFK OWNER (.afk [alasan|off])
    // ============================================================
    case 'afk': {
      const sub = args.trim().toLowerCase();
      if (sub === 'off') {
        const ended = clearAfk();
        await safeSend(sock, jid, {
          text: ended
            ? `Mode AFK dinonaktifkan (durasi: *${ended.durationText}*).`
            : 'Mode AFK memang sedang tidak aktif.',
          quoted: msg,
        });
        break;
      }

      if (sub === 'status') {
        const st = getAfkState();
        await safeSend(sock, jid, {
          text: st.active
            ? `*AFK Aktif*\nAlasan: ${st.reason}\nDurasi: ${formatAfkDuration(Date.now() - st.since)}`
            : 'Mode AFK tidak aktif.',
          quoted: msg,
        });
        break;
      }

      const st = setAfk(args);
      await safeSend(sock, jid, {
        text: `*Mode AFK Aktif*\nAlasan: ${st.reason}\n\n> Otomatis mati saat kamu mengirim pesan lagi.`,
        quoted: msg,
      });
      break;
    }

    // ============================================================
    // CATATAN PRIBADI (.note / .n, .notes / .ns, .delnote / .dn)
    // ============================================================
    case 'note': {
      const raw = args.trim();
      if (!raw) {
        await safeSend(sock, jid, {
          text:
            `*Catatan Pribadi*\n` +
            `\`${p}n add <nama> <isi>\` — Simpan catatan (bisa reply)\n` +
            `\`${p}n <nama>\` — Buka catatan\n` +
            `\`${p}ns\` / \`${p}dn <nama>\` — Daftar & hapus`,
          quoted: msg,
        });
        break;
      }

      const firstWord = raw.split(/\s+/)[0].toLowerCase();
      const rest = raw.slice(firstWord.length).trim();

      if (firstWord === 'add' || firstWord === 'set') {
        const nameToken = rest.split(/\s+/)[0] || '';
        const inlineContent = rest.slice(nameToken.length).trim();
        const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
        const quotedContent =
          ctxInfo?.quotedMessage?.conversation ||
          ctxInfo?.quotedMessage?.extendedTextMessage?.text ||
          ctxInfo?.quotedMessage?.imageMessage?.caption ||
          ctxInfo?.quotedMessage?.videoMessage?.caption ||
          '';
        const finalContent = inlineContent || quotedContent.trim();

        if (!nameToken || !finalContent) {
          await safeSend(sock, jid, {
            text: `Format: \`${p}n add <nama> <isi>\` atau reply pesan teks + \`${p}n add <nama>\`.`,
            quoted: msg,
          });
          break;
        }

        try {
          const saved = setNote(nameToken, finalContent);
          await safeSend(sock, jid, {
            text: `Catatan \`${saved.name}\` disimpan.\nPanggil dengan: \`${p}n ${saved.name}\``,
            quoted: msg,
          });
        } catch (e) {
          await safeSend(sock, jid, { text: `Gagal simpan catatan: ${e.message}`, quoted: msg });
        }
        break;
      }

      if (firstWord === 'del' || firstWord === 'rm') {
        if (!rest) {
          await safeSend(sock, jid, { text: `Format: \`${p}dn <nama>\``, quoted: msg });
          break;
        }
        const ok = deleteNote(rest);
        await safeSend(sock, jid, {
          text: ok ? `Catatan \`${rest.toLowerCase()}\` dihapus.` : `Catatan \`${rest}\` tidak ditemukan.`,
          quoted: msg,
        });
        break;
      }

      if (firstWord === 'list') {
        const all = listNotes();
        if (!all.length) {
          await safeSend(sock, jid, { text: `Belum ada catatan. Buat dengan \`${p}n add <nama> <isi>\`.`, quoted: msg });
          break;
        }
        const txt = all.map((it) => `\`${it.name}\` — ${it.text.replace(/\s+/g, ' ').slice(0, 40)}`).join('\n');
        await safeSend(sock, jid, { text: `*Daftar Catatan (${all.length})*\n\n${txt}`, quoted: msg });
        break;
      }

      const found = getNote(raw);
      if (!found) {
        await safeSend(sock, jid, {
          text: `Catatan \`${raw}\` tidak ditemukan.\nLihat daftar: \`${p}ns\``,
          quoted: msg,
        });
        break;
      }

      await safeSend(sock, jid, { text: found.text, quoted: msg });
      break;
    }

    case 'notes': {
      const all = listNotes();
      if (!all.length) {
        await safeSend(sock, jid, {
          text: `Belum ada catatan.\nBuat dengan: \`${p}n add <nama> <isi>\``,
          quoted: msg,
        });
        break;
      }

      const rows = all.slice(0, 25).map((it) => ({
        title: it.name,
        description: it.text.replace(/\s+/g, ' ').slice(0, 60),
        id: `${p}n ${it.name}`,
      }));

      const fallback =
        `*Daftar Catatan (${all.length})*\n\n` +
        all.map((it) => `\`${it.name}\` — ${it.text.replace(/\s+/g, ' ').slice(0, 45)}`).join('\n') +
        `\n\n> Buka: \`${p}n <nama>\` · Hapus: \`${p}dn <nama>\``;

      await sendDropdown(sock, jid, {
        title: `Daftar Catatan (${all.length})`,
        body: `Pilih catatan di bawah atau ketik \`${p}n <nama>\`.`,
        footer: 'Online',
        buttonLabel: 'Buka Catatan',
        sections: [{ title: 'Catatan Tersimpan', rows }],
        fallbackText: fallback,
        quoted: msg,
      });
      break;
    }

    case 'delnote': {
      const name = args.trim();
      if (!name) {
        await safeSend(sock, jid, { text: `Format: \`${p}dn <nama>\``, quoted: msg });
        break;
      }
      const ok = deleteNote(name);
      await safeSend(sock, jid, {
        text: ok ? `Catatan \`${name.toLowerCase()}\` dihapus.` : `Catatan \`${name}\` tidak ditemukan.`,
        quoted: msg,
      });
      break;
    }

    // ============================================================
    // MENFESS ANONIM 2 ARAH (.menfess / .mf, .mfbalas, .stopmf, .mfblok)
    // ============================================================
    case 'menfess': {
      if (!isPrivateJid(jid)) {
        await safeSend(sock, jid, {
          text: `Perintah \`${p}mf\` hanya bisa dipakai di *Private Chat* agar identitas kamu aman.`,
          quoted: msg,
        });
        break;
      }

      if (!isMenfessEnabled()) {
        await safeSend(sock, jid, { text: 'Fitur Menfess sedang dinonaktifkan oleh owner.', quoted: msg });
        break;
      }

      const raw = args.trim();
      if (!raw) {
        await safeSend(sock, jid, {
          text:
            `*Kirim Menfess Anonim*\n` +
            `\`${p}mf <nomor> | <pesan>\`\n` +
            `\`${p}mf <nomor> | <samaran> | <pesan>\`\n\n` +
            `> Mendukung nomor internasional (+60, +65, +1, 08xx) serta kirim/reply *foto* atau *VN*.`,
          quoted: msg,
        });
        break;
      }

      if (!msg.key?.fromMe) {
        const waitSec = checkCooldown(jid);
        if (waitSec > 0) {
          await safeSend(sock, jid, {
            text: `Tunggu *${waitSec} detik* lagi sebelum mengirim menfess baru.`,
            quoted: msg,
          });
          break;
        }
      }

      const parts = raw.split('|').map((s) => s.trim());
      const rawPhone = parts[0] || '';
      let alias = 'Anonim';
      let messageText = '';

      if (parts.length >= 3) {
        alias = parts[1] || 'Anonim';
        messageText = parts.slice(2).join(' | ').trim();
      } else if (parts.length === 2) {
        messageText = parts[1] || '';
      }

      const phone = normalizeIntlPhone(rawPhone);
      if (!phone) {
        await safeSend(sock, jid, {
          text: `Nomor tidak valid. Contoh: \`${p}mf 628123456789 | Halo!\` atau \`${p}mf +60123456789 | Halo!\``,
          quoted: msg,
        });
        break;
      }

      const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
      let mediaResolved = null;
      try {
        mediaResolved = await resolveMediaBuffer(sock, jid, msg, ctxInfo, ['image', 'audio']);
      } catch (_) {}

      if (!messageText && !mediaResolved?.buffer?.length) {
        await safeSend(sock, jid, {
          text: `Pesan tidak boleh kosong. Ketik teks setelah \`|\` atau lampirkan/reply *foto* / *VN*.`,
          quoted: msg,
        });
        break;
      }

      try {
        await safeSend(sock, jid, { react: { text: '⏳', key: msg.key } });

        let targetJid = `${phone}@s.whatsapp.net`;
        if (typeof sock.onWhatsApp === 'function') {
          const [check] = await sock.onWhatsApp(phone);
          if (!check?.exists) {
            await safeSend(sock, jid, { text: `Nomor *+${phone}* tidak terdaftar di WhatsApp.`, quoted: msg });
            break;
          }
          if (check.jid) targetJid = check.jid;
        }

        const senderNum = jid.split('@')[0].split(':')[0];
        const targetNum = targetJid.split('@')[0].split(':')[0];
        if (senderNum && targetNum && senderNum === targetNum) {
          await safeSend(sock, jid, { text: 'Tidak bisa mengirim menfess ke nomor sendiri.', quoted: msg });
          break;
        }

        if (isBlockedByTarget(targetJid, jid)) {
          await safeSend(sock, jid, { text: 'Penerima memblokir pesan menfess dari kamu.', quoted: msg });
          break;
        }

        createMenfessSession({ senderJid: jid, targetJid, alias });
        markCooldown(jid);

        // 1. Kirim isi pesan dengan label Diteruskan (Forwarded) + simpan link reply 2 arah
        await sendForwardedMenfessPayload(sock, targetJid, {
          text: messageText,
          mediaType: mediaResolved?.type || null,
          mediaBuffer: mediaResolved?.buffer || null,
          mimetype: mediaResolved?.media?.mimetype || '',
          isPtt: Boolean(mediaResolved?.media?.ptt),
          sourceMsg: msg,
        });

        // 2. Kirim kartu interaktif dengan tombol Balas / Akhiri / Blokir
        await sendToggleCard(sock, targetJid, {
          title: 'Menfess Baru',
          body:
            `Dari: *${alias}*\n` +
            `Klik *Balas* untuk langsung chat anonim (teks, foto, VN) tanpa perlu ketik command.`,
          footer: 'Online',
          buttons: [
            { id: `${p}mfbalas`, text: 'Balas' },
            { id: `${p}stopmf`, text: 'Akhiri' },
            { id: `${p}mfblok`, text: 'Blokir' },
          ],
          fallbackText:
            `*Menfess Baru* (Dari: *${alias}*)\n` +
            `Ketik \`${p}mfbalas\` untuk mulai balas, \`${p}stopmf\` untuk akhiri, atau \`${p}mfblok\` untuk blokir.`,
        });

        await sendToggleCard(sock, jid, {
          title: 'Menfess Terkirim',
          body:
            `Tujuan: *+${phone}*\nSamaran: *${alias}*\n\n` +
            `> Jika penerima menekan *Balas*, kamu bisa langsung chat bolak-balik di sini (teks, foto, VN).`,
          footer: 'Online',
          buttons: [{ id: `${p}stopmf`, text: 'Akhiri Sesi' }],
          fallbackText: `Menfess terkirim ke *+${phone}* (Samaran: *${alias}*).\nKetik \`${p}stopmf\` untuk membatalkan/mengakhiri sesi.`,
          quoted: msg,
        });

        await safeSend(sock, jid, { react: { text: '✅', key: msg.key } });
      } catch (e) {
        log.err(`menfess error: ${e.message}`);
        await safeSend(sock, jid, { text: `Gagal mengirim menfess: ${e.message}`, quoted: msg });
      }
      break;
    }

    case 'mfbalas': {
      const session = findSessionByJid(jid);
      if (!session) {
        await safeSend(sock, jid, { text: 'Tidak ada sesi menfess aktif untuk dibalas.', quoted: msg });
        break;
      }

      const wasPending = session.status !== 'active';
      acceptMenfessSession(jid);

      if (wasPending) {
        await sendToggleCard(sock, session.targetJid, {
          title: 'Mode Balas Anonim Aktif',
          body:
            `Langsung kirim *teks*, *foto*, atau *VN* di chat ini tanpa command.\n` +
            `Reply pesan juga otomatis tampil sebagai reply di pengirim.`,
          footer: 'Online',
          buttons: [
            { id: `${p}stopmf`, text: 'Akhiri' },
            { id: `${p}mfblok`, text: 'Blokir' },
          ],
          fallbackText:
            `*Mode Balas Anonim Aktif*\nLangsung kirim teks/foto/VN tanpa command.\n` +
            `Ketik \`${p}stopmf\` untuk akhiri atau \`${p}mfblok\` untuk blokir.`,
        });

        await sendToggleCard(sock, session.senderJid, {
          title: 'Penerima Mulai Membalas',
          body:
            `Sesi chat anonim sekarang *aktif*! Langsung kirim *teks*, *foto*, atau *VN* di sini tanpa command.`,
          footer: 'Online',
          buttons: [{ id: `${p}stopmf`, text: 'Akhiri Sesi' }],
          fallbackText:
            `*Penerima Mulai Membalas*\nLangsung kirim teks/foto/VN di sini tanpa command.\nKetik \`${p}stopmf\` untuk akhiri.`,
        });
      }

      // Jika user mengetik `.balas <pesan>` secara manual, langsung teruskan pesannya
      if (args.trim()) {
        const fakeTextMsg = {
          ...msg,
          message: { conversation: args.trim() },
        };
        await relayMenfessMessage(sock, fakeTextMsg, session);
      }
      break;
    }

    case 'stopmenfess': {
      const ended = endMenfessSession(jid);
      if (!ended) {
        await safeSend(sock, jid, { text: 'Tidak ada sesi menfess yang sedang aktif.', quoted: msg });
        break;
      }

      const norm = jid.split('@')[0].split(':')[0];
      const peerJid = ended.senderJid.startsWith(norm) ? ended.targetJid : ended.senderJid;

      await safeSend(sock, jid, { text: 'Sesi menfess telah diakhiri.', quoted: msg });
      await safeSend(sock, peerJid, { text: 'Lawan bicara telah mengakhiri sesi menfess.' });
      break;
    }

    case 'menfessblok': {
      const session = findSessionByJid(jid);
      if (!session) {
        await safeSend(sock, jid, { text: 'Tidak ada sesi menfess untuk diblokir.', quoted: msg });
        break;
      }

      const myNum = jid.split('@')[0].split(':')[0];
      if (!session.targetJid.startsWith(myNum)) {
        await safeSend(sock, jid, { text: 'Hanya penerima menfess yang bisa memblokir pengirim.', quoted: msg });
        break;
      }

      blockSenderForTarget(session.targetJid, session.senderJid);
      endMenfessSession(jid);

      await safeSend(sock, jid, {
        text: 'Pengirim telah diblokir secara anonim. Ia tidak bisa mengirim menfess ke kamu lagi.',
        quoted: msg,
      });
      await safeSend(sock, session.senderJid, { text: 'Sesi menfess telah diakhiri.' });
      break;
    }

    case 'mfstatus': {
      const st = getMenfessStats();
      const label = st.enabled ? 'AKTIF' : 'NONAKTIF';
      const body =
        `Status Global : *${label}*\n` +
        `Sesi Aktif    : ${st.activeSessions}\n` +
        `Menunggu Balas: ${st.pendingSessions}`;

      await sendToggleCard(sock, jid, {
        title: 'Status Menfess',
        body,
        footer: 'Online',
        buttons: [
          st.enabled
            ? { id: `${p}mfoff`, text: 'Nonaktifkan' }
            : { id: `${p}mfon`, text: 'Aktifkan' },
        ],
        fallbackText: `*Status Menfess*\n\n${body}\n\nToggle: \`${p}mfon\` / \`${p}mfoff\``,
        quoted: msg,
      });
      break;
    }

    case 'mfon': {
      setMenfessEnabled(true);
      await safeSend(sock, jid, { text: 'Fitur Menfess *diaktifkan*.', quoted: msg });
      break;
    }

    case 'mfoff': {
      setMenfessEnabled(false);
      await safeSend(sock, jid, { text: 'Fitur Menfess *dinonaktifkan*.', quoted: msg });
      break;
    }

    default:
      break;
  }
}
