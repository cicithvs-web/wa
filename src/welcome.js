import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './config.js';
import { sendWelcomeCard } from './ui.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WELCOME_FILE = path.join(__dirname, '..', 'welcome_state.json');

let welcomeStates = {};

try {
  if (fs.existsSync(WELCOME_FILE)) {
    welcomeStates = JSON.parse(fs.readFileSync(WELCOME_FILE, 'utf8'));
  }
} catch (_) {}

export function saveWelcomeStates() {
  try {
    fs.writeFileSync(WELCOME_FILE, JSON.stringify(welcomeStates, null, 2), 'utf8');
  } catch (e) {
    log.err(`Save welcome states error: ${e.message}`);
  }
}

export const DEFAULT_WELCOME = 'Halo {name}, selamat datang di *{group}*.\nAnda adalah member ke-{count}.';
export const DEFAULT_BYE     = 'Sampai jumpa {name}, telah meninggalkan *{group}*.';

export function getWelcomeState(jid) {
  return welcomeStates[jid] || null;
}

function ensureState(jid) {
  if (!welcomeStates[jid]) {
    welcomeStates[jid] = {
      enabled: false,
      welcomeMsg: DEFAULT_WELCOME,
      byeMsg: DEFAULT_BYE,
    };
  }
  return welcomeStates[jid];
}

export function setWelcomeEnabled(jid, enabled) {
  ensureState(jid).enabled = enabled;
  saveWelcomeStates();
}

export function setWelcomeMsg(jid, msg) {
  ensureState(jid).welcomeMsg = msg;
  saveWelcomeStates();
}

export function setByeMsg(jid, msg) {
  ensureState(jid).byeMsg = msg;
  saveWelcomeStates();
}

function formatWelcomeMsg(template, { name, group, count }) {
  return template
    .replace(/{name}/gi, name)
    .replace(/{group}/gi, group)
    .replace(/{count}/gi, String(count));
}

export async function handleGroupParticipantsUpdate(sock, { id, participants, action }) {
  try {
    if (action !== 'add' && action !== 'remove') return;

    const state = getWelcomeState(id);
    if (!state || !state.enabled) return;

    let groupName = 'Grup';
    let memberCount = 0;
    try {
      const groupMeta = await sock.groupMetadata(id);
      groupName = groupMeta.subject || 'Grup';
      memberCount = groupMeta.participants?.length || 0;
    } catch (e) {
      log.dim(`Gagal ambil metadata grup untuk welcome: ${e.message}`);
    }

    const template = action === 'add'
      ? (state.welcomeMsg || DEFAULT_WELCOME)
      : (state.byeMsg || DEFAULT_BYE);

    for (const rawParticipant of participants) {
      // Di Baileys v7, participant bisa berupa string JID atau objek { id }
      const participant = typeof rawParticipant === 'string'
        ? rawParticipant
        : rawParticipant?.id || '';
      if (!participant) continue;

      const botId = sock.user?.id ? sock.user.id.split(':')[0] + '@s.whatsapp.net' : '';
      if (participant === botId || participant === sock.user?.id) continue;

      const participantNumber = participant.split('@')[0];
      const mentionText = `@${participantNumber}`;

      const text = formatWelcomeMsg(template, {
        name: mentionText,
        group: groupName,
        count: memberCount,
      });

      await sendWelcomeCard(sock, id, {
        text,
        mentions: [participant],
        title: action === 'add' ? 'Selamat Datang' : 'Sampai Jumpa',
        subtitle: `${groupName} · ${memberCount} member`,
        participantJid: participant,
        groupJid: id,
      });

      log.info(`[WELCOME] ${action === 'add' ? 'Welcome' : 'Goodbye'} dikirim untuk ${participantNumber} di ${groupName}`);
    }
  } catch (err) {
    log.err(`handleGroupParticipantsUpdate error: ${err.message}`);
  }
}
