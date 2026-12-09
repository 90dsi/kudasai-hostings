import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const isWin = process.platform === 'win32';

export const uid = (prefix = '') => prefix + crypto.randomBytes(8).toString('hex');

export const botId = () => 'b_' + crypto.randomBytes(4).toString('hex');

export const now = () => Date.now();

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function esc(value = '') {
  return String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

export function clamp(n, min, max) {
  n = Number(n);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

export function maskSecret(value = '') {
  if (!value) return '';
  const s = String(value);
  if (s.length <= 6) return '••••••';
  return '••••••' + s.slice(-4);
}

export function parseEnv(text = '') {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function envKeys(text = '') {
  return Object.keys(parseEnv(text));
}

export function formatBytes(bytes = 0) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatDuration(ms = 0) {
  if (!ms || ms < 0) return '—';
  const total = Math.floor(ms / 1000);
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

export function safeJoin(base, target) {
  const resolvedBase = path.resolve(base);
  const resolved = path.resolve(base, target);
  if (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep)) return null;
  return resolved;
}

export function walkFiles(root, dir = root, depth = 0, acc = []) {
  if (depth > 8 || acc.length > 800) return acc;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'venv' || entry.name === '.git' || entry.name === '__pycache__') continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join('/');
    let size = 0;
    try { size = entry.isFile() ? fs.statSync(full).size : 0; } catch { /* ignore */ }
    acc.push({ path: rel, dir: entry.isDirectory(), size });
    if (entry.isDirectory()) walkFiles(root, full, depth + 1, acc);
  }
  return acc;
}

export function tailFile(file, lines = 200) {
  try {
    const stat = fs.statSync(file);
    const read = Math.min(stat.size, 512 * 1024);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(read);
    fs.readSync(fd, buf, 0, read, Math.max(0, stat.size - read));
    fs.closeSync(fd);
    return buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-lines);
  } catch {
    return [];
  }
}

export function readJsonBodySizeLimit() {
  return '1mb';
}

export function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    createdAt: user.createdAt,
  };
}

export function serializeBot(bot, { includeEnv = false } = {}) {
  if (!bot) return null;
  return {
    id: bot.id,
    ownerId: bot.ownerId,
    ownerName: bot.ownerName,
    name: bot.name,
    type: bot.type,
    description: bot.description,
    contact: bot.contact,
    status: bot.status,
    runtime: bot.runtime,
    runtimeType: bot.runtimeType,
    entry: bot.entry,
    requirementsText: bot.requirementsText,
    envText: includeEnv ? bot.envText : undefined,
    envKeys: envKeys(bot.envText),
    files: bot.files || [],
    fileCount: (bot.files || []).filter((f) => !f.dir).length,
    totalBytes: (bot.files || []).reduce((a, f) => a + (f.size || 0), 0),
    createdAt: bot.createdAt,
    resolvedAt: bot.resolvedAt,
    resolvedBy: bot.resolvedBy,
    resolvedVia: bot.resolvedVia,
    approvedAt: bot.approvedAt,
    rejectionReason: bot.rejectionReason || '',
    adminNote: bot.adminNote || '',
    autoRestart: !!bot.autoRestart,
    scan: bot.scan || null,
    egressAllow: bot.egressAllow || [],
    egressGuard: bot.egressGuard !== false,
  };
}
