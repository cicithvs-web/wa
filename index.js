import makeWASocket, {
  Browsers,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  decodeMessageNode,
  getBinaryNodeChild,
} from '@whiskeysockets/baileys';

import qrcode from 'qrcode-terminal';
import express from 'express';
import QRCode from 'qrcode'; // beda sama qrcode-terminal, ini buat generate PNG
import chalk from 'chalk';
import { CONFIG, log, logger } from './src/config.js';
import { handleAntiDeleteUpdates } from './src/antidelete.js';
import { handleUpsert, flushProcessedMsgs } from './src/handler.js';
import { getCachedMessage } from './src/helpers.js';
import { reminders, setBotSock, scheduleReminder } from './src/reminders.js';
import { handleGroupParticipantsUpdate } from './src/welcome.js';

// ============================================================
// WEB SERVER (liat QR dari browser: /qr)
// ============================================================
let lastQR = null;

const app = express();

app.get('/qr', async (req, res) => {
  if (!lastQR) return res.send('Belum ada QR atau udah connect.');
  try {
    const png = await QRCode.toBuffer(lastQR, { width: 400 });
    res.type('png').send(png);
  } catch (err) {
    log.err(`Route /qr error: ${err.message}`);
    res.status(500).send('Gagal generate QR.');
  }
});

app.listen(CONFIG.WEB_PORT, () => {
  log.ok(`🌐 QR web server jalan di http://localhost:${CONFIG.WEB_PORT}/qr`);
});

// ============================================================
// MAIN BOT (dengan cleanup socket lama agar tidak double listener)
// ============================================================
let reconnectCount = 0;
let isConnecting = false;
let activeSock = null;
let reconnectTimer = null;

function cleanupSocket(sock) {
  if (!sock) return;
  try { sock.ev.removeAllListeners(); } catch (_) {}
  try { sock.ws?.close(); } catch (_) {}
}

function scheduleReconnect() {
  if (reconnectTimer) return; // cegah timer reconnect dobel
  if (reconnectCount >= CONFIG.MAX_RECONNECT) {
    log.err('Reconnect limit reached.');
    process.exit(1);
  }
  reconnectCount++;
  log.warn(`Reconnect ${reconnectCount}/${CONFIG.MAX_RECONNECT}...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot();
  }, CONFIG.RECONNECT_DELAY_MS);
}

async function startBot() {
  if (isConnecting) return;
  isConnecting = true;

  try {
    // Pastikan socket lama benar-benar bersih sebelum buat koneksi baru
    if (activeSock) {
      cleanupSocket(activeSock);
      activeSock = null;
    }

    console.log(chalk.cyan(`
╔═════════════════════════════════════════════════════════════╗
║   📸  WhatsApp Bot — Baileys v7 ESM + Interactive & AI UI  ║
║   Version : ${CONFIG.VERSION}                                         ║
║   ✨ Album | Dropdown Menu | Toggle Buttons | AI Rich UI   ║
╚═════════════════════════════════════════════════════════════╝
`));

    const { version } = await fetchLatestBaileysVersion();
    const { state, saveCreds } = await useMultiFileAuthState(CONFIG.AUTH_FOLDER);

    const sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      logger,
      // Default Ubuntu/Chrome agar login QR & Pairing Code selalu stabil.
      // Opsional: set WA_BROWSER=android di env jika ingin uji coba mode companion Android.
      browser: process.env.WA_BROWSER === 'android'
        ? Browsers.android('13')
        : ['Ubuntu', 'Chrome', '22.04'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      emitOwnEvents: false,              // cegah pesan buatan bot sendiri di-emit ulang sebagai 'append'
      generateHighQualityLinkPreview: false,
      keepAliveIntervalMs: 25_000,
      retryRequestDelayMs: 2_000,
      getMessage: async (key) => getCachedMessage(key),
    });

    activeSock = sock;

    // ──────────────────────────────────────────────────────────────────
    // FIX VIEW ONCE DI BAILEYS v7 (Restorasi perilaku Baileys v6)
    // ──────────────────────────────────────────────────────────────────
    // Di Baileys v7 (7.0.0-rc14), messages-recv.js mengecualikan
    // unavailableType === 'view_once_unavailable_fanout' dari requestPlaceholderResend,
    // sehingga pesan View Once masuk di-drop diam-diam (berbeda dengan Baileys v6).
    // Listener ini menangkap node tersebut dan meminta HP utama mengirim ulang
    // isi View Once via PDO (sama persis seperti yang dilakukan Baileys v6).
    sock.ws.on('CB:message', async (node) => {
      if (activeSock !== sock) return;
      try {
        const encNode = getBinaryNodeChild(node, 'enc');
        const unavailableNode = getBinaryNodeChild(node, 'unavailable');
        if (!encNode && unavailableNode?.attrs?.type === 'view_once_unavailable_fanout') {
          const meId = state.creds.me?.id;
          const meLid = state.creds.me?.lid || '';
          if (!meId || typeof sock.requestPlaceholderResend !== 'function') return;

          const { fullMessage: msg } = decodeMessageNode(node, meId, meLid);
          const cleanKey = {
            remoteJid: msg.key.remoteJid,
            fromMe: msg.key.fromMe,
            id: msg.key.id,
            participant: msg.key.participant,
          };
          const msgData = {
            key: msg.key,
            messageTimestamp: msg.messageTimestamp,
            pushName: msg.pushName,
            participant: msg.participant,
            verifiedBizName: msg.verifiedBizName,
          };
          log.info(`View Once masuk (${cleanKey.id}), meminta data media dari HP utama...`);
          await sock.requestPlaceholderResend(cleanKey, msgData);
        }
      } catch (err) {
        log.warn(`VO placeholder resend hook error: ${err.message}`);
      }
    });

    let pairingRequested = false;
    const pairingPhone = (process.env.PAIRING_PHONE || '').replace(/[^0-9]/g, '');

    sock.ev.on('connection.update', async (update) => {
      // Abaikan event dari socket lama yang sudah digantikan
      if (activeSock !== sock) return;

      const { connection, lastDisconnect, qr, receivedPendingNotifications } = update;
      if (qr && pairingPhone && !state.creds.registered && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(pairingPhone);
          const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
          log.ok(`🔑 PAIRING CODE untuk +${pairingPhone}: ${formatted}`);
        } catch (e) {
          pairingRequested = false;
          log.err(`Gagal request pairing code: ${e.message}`);
        }
      } else if (qr) {
        lastQR = qr;
        qrcode.generate(qr, { small: true });
        log.info(`Scan QR di atas (atau buka http://localhost:${CONFIG.WEB_PORT}/qr).`);
      }
      if (connection === 'connecting') {
        log.info('🔄 Menghubungkan ke WhatsApp...');
      }
      if (connection === 'open') {
        reconnectCount = 0;
        isConnecting = false;
        lastQR = null;
        setBotSock(sock);
        log.ok('✅ Bot connected! (Baileys v7 ESM)');
        log.info('📥 Menunggu pesan...');

        for (const r of reminders.values()) {
          if (!r.timer) scheduleReminder(r);
        }
      }
      if (receivedPendingNotifications) {
        log.ok('📬 Pending notifications synced — koneksi fully ready.');
      }
      if (connection === 'close') {
        isConnecting = false;
        cleanupSocket(sock);
        if (activeSock === sock) activeSock = null;

        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          log.err('Logged out. Hapus auth_info dan restart.');
          return;
        }
        scheduleReconnect();
      }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', (payload) => {
      if (activeSock !== sock) return;
      log.dim(`[UPSERT] type=${payload.type} count=${payload.messages?.length || 0}`);
      handleUpsert(sock, payload).catch((err) => {
        log.err(`messages.upsert error: ${err.message}`);
      });
    });

    sock.ev.on('messages.update', (updates) => {
      if (activeSock !== sock) return;
      handleAntiDeleteUpdates(sock, updates).catch((e) => log.err(`antidelete: ${e.message}`));
      for (const u of updates) {
        log.dim(`[MSG_UPDATE] jid=${u.key?.remoteJid} id=${u.key?.id} update=${JSON.stringify(u.update)}`);
      }
    });

    sock.ev.on('group-participants.update', (update) => {
      if (activeSock !== sock) return;
      handleGroupParticipantsUpdate(sock, update).catch((err) => {
        log.err(`group-participants.update error: ${err.message}`);
      });
    });

    return sock;
  } catch (err) {
    isConnecting = false;
    log.err(`startBot error: ${err.message}`);
    scheduleReconnect();
  }
}

// ============================================================
// GUARD
// ============================================================
process.on('unhandledRejection', (reason) => {
  log.err(`unhandledRejection: ${reason?.message || reason}`);
});
process.on('uncaughtException', (err) => {
  log.err(`uncaughtException: ${err.message}`);
});
process.on('SIGINT', () => {
  log.warn('SIGINT. Shutting down...');
  flushProcessedMsgs();
  cleanupSocket(activeSock);
  process.exit(0);
});
process.on('SIGTERM', () => {
  log.warn('SIGTERM. Shutting down...');
  flushProcessedMsgs();
  cleanupSocket(activeSock);
  process.exit(0);
});

startBot();
