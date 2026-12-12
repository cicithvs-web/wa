import fs from 'node:fs';
import { log } from './config.js';

const TAG_STATE_FILE = './tag_state.json';
export const tagStates = new Map();

function loadTagStates() {
  try {
    if (fs.existsSync(TAG_STATE_FILE)) {
      const data = JSON.parse(fs.readFileSync(TAG_STATE_FILE, 'utf8'));
      for (const [key, value] of Object.entries(data)) {
        tagStates.set(key, value);
      }
      log.ok(`✅ Loaded ${tagStates.size} tag states`);
    }
  } catch (_) {}
}

export function saveTagStates() {
  try {
    const data = Object.fromEntries(tagStates);
    fs.writeFileSync(TAG_STATE_FILE, JSON.stringify(data, null, 2));
  } catch (_) {}
}

loadTagStates();
