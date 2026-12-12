import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const NOTES_FILE = path.join(__dirname, '..', 'notes.json');

let notesStore = {}; // key -> { text, updatedAt }

function loadNotes() {
  try {
    if (!fs.existsSync(NOTES_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(NOTES_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      notesStore = raw;
      log.dim(`📝 Loaded ${Object.keys(notesStore).length} personal notes`);
    }
  } catch (_) {}
}

function saveNotes() {
  try {
    fs.writeFileSync(NOTES_FILE, JSON.stringify(notesStore, null, 2), 'utf8');
  } catch (e) {
    log.warn(`Gagal simpan notes.json: ${e.message}`);
  }
}

loadNotes();

export function normalizeNoteKey(name) {
  return String(name || '').trim().toLowerCase().replace(/\s+/g, '_').slice(0, 40);
}

export function getNote(name) {
  const key = normalizeNoteKey(name);
  if (!key || !notesStore[key]) return null;
  return { name: key, ...notesStore[key] };
}

export function setNote(name, text) {
  const key = normalizeNoteKey(name);
  const content = String(text || '').trim();
  if (!key) throw new Error('Nama catatan tidak valid.');
  if (!content) throw new Error('Isi catatan tidak boleh kosong.');
  notesStore[key] = { text: content, updatedAt: Date.now() };
  saveNotes();
  return { name: key, ...notesStore[key] };
}

export function deleteNote(name) {
  const key = normalizeNoteKey(name);
  if (!key || !notesStore[key]) return false;
  delete notesStore[key];
  saveNotes();
  return true;
}

export function listNotes() {
  return Object.entries(notesStore)
    .map(([name, val]) => ({
      name,
      text: val?.text || '',
      updatedAt: val?.updatedAt || 0,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
