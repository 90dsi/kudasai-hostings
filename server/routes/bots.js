import { Router } from 'express';
import multer from 'multer';
import AdmZip from 'adm-zip';
import fs from 'node:fs';
import path from 'node:path';
import { db, save, getBot, createBot, addEvent, TMP_DIR, botDir, botFilesDir, botLogFile, botVenvDir } from '../db.js';
import { requireUser, requireCsrf } from '../auth.js';
import { bus } from '../bus.js';
import * as runner from '../runner.js';
import { serializeBot, walkFiles, safeJoin, uid, formatBytes, envKeys } from '../util.js';
import { scanFiles, scanSummary } from '../security/scan.js';

const router = Router();

const upload = multer({
  dest: TMP_DIR,
  limits: { fileSize: 40 * 1024 * 1024, files: 150, fields: 20 },
});

const BOT_TYPES = new Set(['telegram', 'discord', 'other']);

function decodeName(name = '') {
  // multer/busboy can hand back latin1-mangled names
  if (/[^\x00-\x7F]/.test(name) && !/[^\u0000-\u00ff]/.test(name)) {
    try {
      const fixed = Buffer.from(name, 'latin1').toString('utf8');
      if (!fixed.includes('\uFFFD')) return fixed;
    } catch { /* ignore */ }
  }
  return name;
}

function sanitizeName(name = '') {
  const base = path.basename(decodeName(name).replace(/\\/g, '/'));
  return base.replace(/[<>:"|?*\u0000-\u001f]/g, '_').slice(0, 180) || `file_${Date.now()}`;
}

function extractZip(zipPath, dest) {
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries().filter((e) => !e.isDirectory);
  if (!entries.length) throw new Error('The zip archive is empty.');
  if (entries.length > 3000) throw new Error('Too many files in the archive (max 3000).');

  const names = entries.map((e) => e.entryName.replace(/\\/g, '/'));
  let total = 0;
  for (const entry of entries) {
    total += entry.header.size || 0;
    if (total > 250 * 1024 * 1024) throw new Error('Archive expands to more than 250 MB.');
  }

  const tops = new Set(names.map((n) => n.split('/')[0]));
  const strip = tops.size === 1 && names.every((n) => n.includes('/')) ? [...tops][0] + '/' : '';

  for (const entry of entries) {
    let rel = entry.entryName.replace(/\\/g, '/');
    if (strip && rel.startsWith(strip)) rel = rel.slice(strip.length);
    rel = rel.replace(/^\/+/, '');
    if (!rel || rel.startsWith('__MACOSX/') || rel === '.DS_Store') continue;
    const target = safeJoin(dest, rel);
    if (!target) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.getData());
  }
}

function cleanTmp(files = []) {
  for (const f of files) {
    try { fs.unlinkSync(f.path); } catch { /* ignore */ }
  }
}

/* Submission throttle: stops one account from flooding the review queue. */
const submissionLog = new Map(); // userId -> number[]
const SUBMISSION_WINDOW_MS = 30 * 60_000;
const MAX_SUBMISSIONS_PER_WINDOW = 5;
const MAX_LIVE_BOTS_PER_USER = 5;

function submissionThrottle(userId) {
  const now = Date.now();
  const times = (submissionLog.get(userId) || []).filter((t) => now - t < SUBMISSION_WINDOW_MS);
  if (times.length >= MAX_SUBMISSIONS_PER_WINDOW) {
    return `Too many submissions. Try again in ${Math.ceil((SUBMISSION_WINDOW_MS - (now - times[0])) / 60000)} min.`;
  }
  times.push(now);
  submissionLog.set(userId, times);
  return null;
}

function runtimeFor(files) {
  const paths = files.filter((f) => !f.dir).map((f) => f.path);
  const hasPython = paths.some((p) => p.endsWith('.py'));
  const hasPkg = paths.includes('package.json');
  if (hasPython || paths.includes('requirements.txt')) return 'python';
  if (hasPkg) return 'node';
  return 'python';
}

router.use(requireCsrf);

/* ------------------------------- create ------------------------------- */

router.post('/', requireUser, upload.array('files', 150), async (req, res) => {
  const uploaded = req.files || [];
  try {
    const name = String(req.body?.name || '').trim();
    const type = String(req.body?.type || '').trim().toLowerCase();
    const description = String(req.body?.description || '').trim();
    const contact = String(req.body?.contact || '').trim();
    const requirementsText = String(req.body?.requirementsText || '');
    let envText = String(req.body?.envText || '');

    if (name.length < 2 || name.length > 60) {
      return res.status(400).json({ ok: false, error: 'Bot name must be 2–60 characters.' });
    }
    if (!BOT_TYPES.has(type)) {
      return res.status(400).json({ ok: false, error: 'Pick a bot type: telegram, discord or other.' });
    }
    if (description.length > 2000) return res.status(400).json({ ok: false, error: 'Description is too long (max 2000).' });
    if (contact.length > 200) return res.status(400).json({ ok: false, error: 'Contact is too long (max 200).' });
    if (requirementsText.length > 200_000) return res.status(400).json({ ok: false, error: 'requirements.txt is too large.' });
    if (envText.length > 30_000) return res.status(400).json({ ok: false, error: 'Environment text is too large.' });
    if (!uploaded.length) return res.status(400).json({ ok: false, error: 'Upload your bot files (zip is easiest).' });

    const liveBots = db.data.bots.filter((b) => b.ownerId === req.user.id && ['pending', 'approved'].includes(b.status)).length;
    if (liveBots >= MAX_LIVE_BOTS_PER_USER) {
      return res.status(429).json({ ok: false, error: `You already have ${MAX_LIVE_BOTS_PER_USER} pending or approved bots. Delete one before submitting again.` });
    }
    const throttled = submissionThrottle(req.user.id);
    if (throttled) return res.status(429).json({ ok: false, error: throttled });

    const totalBytes = uploaded.reduce((a, f) => a + f.size, 0);
    if (totalBytes > 80 * 1024 * 1024) return res.status(400).json({ ok: false, error: 'Upload is larger than 80 MB.' });

    const bot = createBot({
      ownerId: req.user.id,
      ownerName: req.user.username,
      name,
      type,
      description,
      contact,
      runtimeType: 'python',
      entry: null,
      envText,
      requirementsText: '',
      status: 'pending',
      runtime: { state: 'not_installed', pid: null, startedAt: null, restarts: 0, message: 'Waiting for admin approval' },
    });

    const dir = botDir(bot.id);
    const filesDir = botFilesDir(bot.id);
    fs.mkdirSync(filesDir, { recursive: true });

    for (const file of uploaded) {
      const original = sanitizeName(file.originalname);
      if (/\.zip$/i.test(original)) {
        extractZip(file.path, filesDir);
      } else {
        const target = safeJoin(filesDir, original);
        if (target) fs.copyFileSync(file.path, target);
      }
    }

    let files = walkFiles(filesDir);
    if (!files.some((f) => !f.dir)) throw new Error('No files were extracted from the upload.');

    // requirements.txt handling
    const reqPath = path.join(filesDir, 'requirements.txt');
    if (requirementsText.trim()) {
      fs.writeFileSync(reqPath, requirementsText.replace(/\r\n/g, '\n'), 'utf8');
    }
    if (!fs.existsSync(reqPath)) fs.writeFileSync(reqPath, '', 'utf8');
    let reqOnDisk = '';
    try { reqOnDisk = fs.readFileSync(reqPath, 'utf8').slice(0, 200_000); } catch { /* ignore */ }
    bot.requirementsText = requirementsText.trim() ? requirementsText : reqOnDisk;

    // Static safety scan — block credential checkers, miners, spam, scanners, proxies.
    const scan = scanFiles(filesDir, { requirements: bot.requirementsText });
    bot.scan = scan;
    if (scan.blocked) {
      addEvent({
        type: 'security',
        actor: req.user.username,
        message: `blocked upload "${name}": ${scanSummary(scan)}`,
      });
      throw new Error(
        `Submission blocked by the safety scan: ${scanSummary(scan)}. `
        + 'Credential checkers, carding tools, miners, spam and scanners cannot be hosted here.',
      );
    }

    // .env handling
    const envPath = path.join(filesDir, '.env');
    if (!envText.trim() && fs.existsSync(envPath)) {
      try { envText = fs.readFileSync(envPath, 'utf8').slice(0, 30_000); } catch { /* ignore */ }
    }
    if (!envText.trim()) {
      envText = [
        `# Secrets for ${name} — one KEY=VALUE per line.`,
        '# Injected into the process env and written to .env when the bot starts.',
        '# BOT_TOKEN=your-token-here',
        '',
      ].join('\n');
    }
    bot.envText = envText;

    files = walkFiles(filesDir);
    bot.files = files;
    bot.runtimeType = runtimeFor(files);
    bot.entry = runner.detectEntry(bot);

    if (!bot.entry) {
      throw new Error('Could not find an entry file. Put main.py / bot.py (or index.js) at the top level of the zip.');
    }

    save();
    addEvent({
      type: 'submission',
      botId: bot.id,
      actor: req.user.username,
      message: `${name} submitted (${type} bot, ${files.filter((f) => !f.dir).length} files, ${formatBytes(totalBytes)})`,
    });
    bus.emit('request:created', bot);

    res.status(201).json({ ok: true, bot: serializeBot(bot, { includeEnv: true }) });
  } catch (err) {
    // roll back the half-created bot
    try {
      const bot = db.data.bots[db.data.bots.length - 1];
      if (bot && bot.createdAt > Date.now() - 60_000 && bot.ownerId === req.user?.id) {
        db.data.bots = db.data.bots.filter((b) => b.id !== bot.id);
        fs.rmSync(botDir(bot.id), { recursive: true, force: true });
        save();
      }
    } catch { /* ignore */ }
    res.status(400).json({ ok: false, error: err.message || 'Upload failed.' });
  } finally {
    cleanTmp(uploaded);
  }
});

/* -------------------------------- list -------------------------------- */

router.get('/mine', requireUser, (req, res) => {
  const bots = db.data.bots
    .filter((b) => b.ownerId === req.user.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((b) => ({ ...serializeBot(b, { includeEnv: true }), stats: runner.runtimeStats(b) }));
  res.json({ ok: true, bots });
});

/* ------------------------------ one bot ------------------------------- */

function ownerOrAdmin(req, res, next) {
  const bot = getBot(req.params.id);
  if (!bot) return res.status(404).json({ ok: false, error: 'Bot not found.' });
  if (bot.ownerId !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ ok: false, error: 'Not your bot.' });
  }
  req.bot = bot;
  next();
}

router.get('/:id', requireUser, ownerOrAdmin, (req, res) => {
  const includeEnv = req.bot.ownerId === req.user.id || req.user.role === 'admin';
  res.json({
    ok: true,
    bot: serializeBot(req.bot, { includeEnv }),
    stats: runner.runtimeStats(req.bot),
  });
});

router.get('/:id/logs', requireUser, ownerOrAdmin, (req, res) => {
  const count = Math.min(600, Math.max(10, Number(req.query.lines) || 200));
  res.json({
    ok: true,
    lines: runner.getLogs(req.bot.id, count),
    stats: runner.runtimeStats(req.bot),
    runtime: req.bot.runtime,
  });
});

router.get('/:id/files', requireUser, ownerOrAdmin, (req, res) => {
  res.json({ ok: true, files: req.bot.files || [] });
});

router.get('/:id/download', requireUser, ownerOrAdmin, (req, res) => {
  const dir = botFilesDir(req.bot.id);
  if (!fs.existsSync(dir)) return res.status(404).json({ ok: false, error: 'No files on disk for this bot.' });
  const base = String(req.bot.name || 'bot')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'bot';
  const filename = `${base}-${req.bot.id}.zip`;
  const tmp = path.join(TMP_DIR, `export-${req.bot.id}-${Date.now()}.zip`);
  try {
    const zip = new AdmZip();
    zip.addLocalFolder(dir);
    zip.writeZip(tmp);
    res.download(tmp, filename, () => {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    });
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    res.status(500).json({ ok: false, error: `Could not build the archive: ${err.message}` });
  }
});

router.get('/:id/download-file', requireUser, ownerOrAdmin, (req, res) => {
  const rel = String(req.query.path || '');
  if (!rel) return res.status(400).json({ ok: false, error: 'Missing path.' });
  const full = safeJoin(botFilesDir(req.bot.id), rel);
  if (!full || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    return res.status(404).json({ ok: false, error: 'File not found.' });
  }
  res.download(full, path.basename(rel));
});

router.get('/:id/file', requireUser, ownerOrAdmin, (req, res) => {
  const rel = String(req.query.path || '');
  if (!rel) return res.status(400).json({ ok: false, error: 'Missing path.' });
  const full = safeJoin(botFilesDir(req.bot.id), rel);
  if (!full || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    return res.status(404).json({ ok: false, error: 'File not found.' });
  }
  const stat = fs.statSync(full);
  if (stat.size > 400 * 1024) return res.status(400).json({ ok: false, error: 'File is too big to preview (>400 KB).' });
  const buf = fs.readFileSync(full);
  const binary = buf.includes(0);
  res.json({
    ok: true,
    path: rel,
    size: stat.size,
    binary,
    content: binary ? '' : buf.toString('utf8'),
  });
});

router.patch('/:id/env', requireUser, ownerOrAdmin, (req, res) => {
  if (req.bot.ownerId !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ ok: false, error: 'Not your bot.' });
  }
  const text = String(req.body?.envText ?? '');
  if (text.length > 30_000) return res.status(400).json({ ok: false, error: 'Environment text is too large.' });
  req.bot.envText = text;
  save();
  addEvent({ type: 'env', botId: req.bot.id, actor: req.user.username, message: `Environment updated (${envKeys(text).length} keys)` });
  res.json({ ok: true, envKeys: envKeys(text), note: 'Restart the bot to apply the new environment.' });
});

router.post('/:id/action', requireUser, ownerOrAdmin, async (req, res) => {
  const action = String(req.body?.action || '');
  const bot = req.bot;
  const actor = { channel: 'web', name: req.user.username, id: req.user.id };
  if (bot.status !== 'approved') {
    return res.status(400).json({ ok: false, error: 'This bot has not been approved yet.' });
  }
  try {
    if (action === 'start') await runner.startBot(bot.id, actor);
    else if (action === 'stop') await runner.stopBot(bot.id, actor);
    else if (action === 'restart') await runner.restartBot(bot.id, actor);
    else if (action === 'reinstall') await runner.installAndStart(bot.id, actor);
    else return res.status(400).json({ ok: false, error: 'Unknown action.' });
    res.json({ ok: true, bot: serializeBot(getBot(bot.id), { includeEnv: true }), stats: runner.runtimeStats(getBot(bot.id)) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.delete('/:id', requireUser, ownerOrAdmin, async (req, res) => {
  const bot = req.bot;
  try {
    await runner.stopBot(bot.id, { channel: 'web', name: req.user.username }).catch(() => {});
  } catch { /* ignore */ }
  db.data.bots = db.data.bots.filter((b) => b.id !== bot.id);
  save();
  try { fs.rmSync(botDir(bot.id), { recursive: true, force: true }); } catch { /* ignore */ }
  addEvent({ type: 'delete', botId: bot.id, actor: req.user.username, message: `${bot.name} deleted` });
  res.json({ ok: true });
});

export default router;
