import fs from 'node:fs';
import { log } from './config.js';

const DL_STATE_FILE = './dl_state.json';
export const dlOffStates = new Map();

function loadDlOffStates() {
  try {
    if (fs.existsSync(DL_STATE_FILE)) {
      const data = JSON.parse(fs.readFileSync(DL_STATE_FILE, 'utf8'));
      for (const [key, value] of Object.entries(data)) {
        dlOffStates.set(key, value);
      }
      log.ok(`✅ Loaded ${dlOffStates.size} dl-off states`);
    }
  } catch (_) {}
}

export function saveDlOffStates() {
  try {
    const data = Object.fromEntries(dlOffStates);
    fs.writeFileSync(DL_STATE_FILE, JSON.stringify(data, null, 2));
  } catch (_) {}
}

export function isAutoDownloadEnabled(jid) {
  return dlOffStates.get(jid) !== true;
}

loadDlOffStates();
