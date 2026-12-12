import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PREFIX_FILE = path.join(__dirname, '..', 'prefix.json');
let currentPrefix = '.';

// Load dari file kalau ada
try {
  if (fs.existsSync(PREFIX_FILE)) {
    const data = JSON.parse(fs.readFileSync(PREFIX_FILE, 'utf8'));
    if (data.prefix && typeof data.prefix === 'string') {
      currentPrefix = data.prefix;
    }
  }
} catch (_) {}

export function getPrefix() {
  return currentPrefix;
}

export function setPrefix(newPrefix) {
  if (!newPrefix || typeof newPrefix !== 'string') {
    throw new Error('Prefix harus berupa teks');
  }
  if (newPrefix.length > 5) {
    throw new Error('Prefix terlalu panjang! Maksimal 5 karakter');
  }
  currentPrefix = newPrefix;
  fs.writeFileSync(PREFIX_FILE, JSON.stringify({ prefix: newPrefix }), 'utf8');
}
