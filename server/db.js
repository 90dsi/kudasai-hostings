import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { now, botId, uid } from './util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const STORAGE = path.join(ROOT, 'storage');
export const BOTS_DIR = path.join(STORAGE, 'bots');
export const TMP_DIR = path.join(STORAGE, 'tmp');
export const DB_FILE = path.join(STORAGE, 'db.json');

for (const dir of [STORAGE, BOTS_DIR, TMP_DIR]) fs.mkdirSync(dir, { recursive: true });

const DEFAULTS = {
  meta: { createdAt: now(), seeded: false, bootCount: 0 },
  users: [],
  sessions: [],
  bots: [],
  events: [],
  settings: {
    site: { publicUrl: '' },
    telegram: { enabled: false, token: '', adminIds: '', notifyNew: true },
    discord: {
      enabled: false,
      webhookUrl: '',
      notifyNew: true,
    },
    runtime: { pythonPath: '', autoRestart: true, maxRestarts: 5, installTimeoutMin: 15, egressGuard: true, egressPort: 8791, egressAllow: [] },
  },
};

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      base[key] = deepMerge(base[key] && typeof base[key] === 'object' ? base[key] : {}, value);
    } else if (value !== undefined) {
      base[key] = value;
    }
  }
  return base;
}

function load() {
  if (!fs.existsSync(DB_FILE)) return structuredClone(DEFAULTS);
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const data = deepMerge(structuredClone(DEFAULTS), parsed);
    data.meta.bootCount = (data.meta.bootCount || 0) + 1;
    return data;
  } catch (err) {
    const backup = DB_FILE + '.corrupt-' + Date.now();
    try { fs.copyFileSync(DB_FILE, backup); } catch { /* ignore */ }
    console.error(`[db] failed to read db.json (${err.message}) — starting fresh. Backup: ${backup}`);
    return structuredClone(DEFAULTS);
  }
}

export const db = { data: load() };

let saveTimer = null;
let pending = false;

export function save() {
  // Synchronous + atomic for critical state (approval claims).
  pending = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (!pending) return;
    pending = false;
    writeNow();
  }, 40);
}

export function saveNow() {
  pending = false;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  writeNow();
}

function writeNow() {
  try {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db.data, null, 2), 'utf8');
    fs.renameSync(tmp, DB_FILE);
  } catch (err) {
    console.error('[db] save failed:', err.message);
  }
}

process.on('exit', () => {
  try { writeNow(); } catch { /* ignore */ }
});

// prune expired sessions on boot
const cutoff = Date.now();
db.data.sessions = db.data.sessions.filter((s) => s.expiresAt > cutoff);
saveNow();

export function getBot(id) {
  return db.data.bots.find((b) => b.id === id) || null;
}

export function getBotForUser(id, userId) {
  const bot = getBot(id);
  if (!bot) return null;
  if (bot.ownerId !== userId) return null;
  return bot;
}

export function getUser(id) {
  return db.data.users.find((u) => u.id === id) || null;
}

export function getUserByName(username) {
  const needle = String(username || '').toLowerCase();
  return db.data.users.find((u) => u.username.toLowerCase() === needle) || null;
}

export function addEvent({ type, botId: bid = null, actor = null, message = '' }) {
  db.data.events.unshift({
    id: uid('e_'),
    ts: Date.now(),
    type,
    botId: bid,
    actor,
    message,
  });
  if (db.data.events.length > 500) db.data.events.length = 500;
  save();
}

export function botDir(id) {
  return path.join(BOTS_DIR, id);
}

export function botFilesDir(id) {
  return path.join(botDir(id), 'files');
}

export function botLogFile(id) {
  return path.join(botDir(id), 'console.log');
}

export function botVenvDir(id) {
  return path.join(botDir(id), 'venv');
}

export function createBot(partial) {
  const bot = {
    id: botId(),
    createdAt: now(),
    status: 'pending',
    files: [],
    runtime: { state: 'not_installed', pid: null, startedAt: null, restarts: 0, message: 'Waiting for approval' },
    notifications: [],
    ...partial,
  };
  db.data.bots.push(bot);
  saveNow();
  return bot;
}
