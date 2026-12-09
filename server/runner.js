import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { db, save, getBot, botDir, botFilesDir, botLogFile, botVenvDir, addEvent } from './db.js';
import { bus } from './bus.js';
import { formatBytes, isWin, sleep } from './util.js';
import { proxyEnv } from './security/egress.js';

const children = new Map(); // botId -> { child, intentional, restarts, startedAt, timer }
const restartTimers = new Map();
const buffers = new Map(); // botId -> string[]
const locks = new Map();
const MAX_BUFFER = 1200;
const MAX_LOG_BYTES = 4 * 1024 * 1024;

function withLock(id, fn) {
  const prev = locks.get(id) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tracked = run.finally(() => {
    if (locks.get(id) === tracked) locks.delete(id);
  });
  locks.set(id, tracked);
  return run;
}

function venvPython(id) {
  return isWin
    ? path.join(botVenvDir(id), 'Scripts', 'python.exe')
    : path.join(botVenvDir(id), 'bin', 'python');
}

function nodeBin() {
  return isWin ? 'node.exe' : 'node';
}

function emitRuntime(bot, message) {
  if (message) bot.runtime.message = message;
  bot.runtime.updatedAt = Date.now();
  save();
  bus.emit('bot:runtime', { bot, state: bot.runtime.state, message: bot.runtime.message });
}

function getSettings() {
  return db.data.settings.runtime || {};
}

function ensureLogDir(id) {
  fs.mkdirSync(botDir(id), { recursive: true });
}

function sanitizeLine(line) {
  const s = String(line).replace(/\u001b\[[0-9;]*m/g, '');
  return s.length > 4000 ? s.slice(0, 4000) + ' …' : s;
}

export function pushLog(id, text, { stderr = false } = {}) {
  ensureLogDir(id);
  const stamp = new Date().toISOString().slice(11, 19);
  const line = `[${stamp}]${stderr ? ' !' : ''} ${sanitizeLine(text)}`;
  let buf = buffers.get(id);
  if (!buf) {
    buf = [];
    buffers.set(id, buf);
  }
  buf.push(line);
  if (buf.length > MAX_BUFFER) buf.splice(0, buf.length - MAX_BUFFER);
  try {
    const file = botLogFile(id);
    try {
      if (fs.statSync(file).size > MAX_LOG_BYTES) fs.renameSync(file, file + '.old');
    } catch { /* no file yet */ }
    fs.appendFile(file, line + '\n', () => {});
  } catch { /* ignore */ }
}

export function getLogs(id, count = 200) {
  const buf = buffers.get(id);
  if (buf && buf.length) return buf.slice(-count);
  try {
    const raw = fs.readFileSync(botLogFile(id), 'utf8');
    return raw.split(/\r?\n/).filter(Boolean).slice(-count);
  } catch {
    return [];
  }
}

export function clearLogs(id) {
  buffers.set(id, []);
  try { fs.writeFileSync(botLogFile(id), ''); } catch { /* ignore */ }
}

function attachOutput(id, child) {
  let partial = { out: '', err: '' };
  const handle = (streamName) => (chunk) => {
    partial[streamName] += chunk.toString();
    const parts = partial[streamName].split(/\r?\n/);
    partial[streamName] = parts.pop() || '';
    for (const line of parts) {
      if (line.trim()) pushLog(id, line, { stderr: streamName === 'err' });
    }
  };
  child.stdout?.on('data', handle('out'));
  child.stderr?.on('data', handle('err'));
  child.on('exit', () => {
    if (partial.out.trim()) pushLog(id, partial.out);
    if (partial.err.trim()) pushLog(id, partial.err, { stderr: true });
    partial = { out: '', err: '' };
  });
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (isWin) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGTERM');
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, 4000);
    }
  } catch { /* ignore */ }
}

function run(cmd, args, { cwd, timeout = 120000, onLine, env } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env: { ...process.env, ...env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
        windowsHide: true,
        shell: isWin && /\.(cmd|bat)$/i.test(cmd),
      });
    } catch (err) {
      return reject(err);
    }
    let combined = '';
    let settled = false;
    const timer = timeout
      ? setTimeout(() => {
        if (settled) return;
        settled = true;
        killTree(child);
        reject(new Error(`Command timed out after ${Math.round(timeout / 60000)} min: ${cmd}`));
      }, timeout)
      : null;
    const collect = (data) => {
      const text = data.toString();
      combined += text;
      if (combined.length > 2_000_000) combined = combined.slice(-500_000);
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) onLine?.(line);
      }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(new Error(`Could not start ${cmd}: ${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code === 0) return resolve(combined);
      const tail = combined.trim().split(/\r?\n/).slice(-15).join('\n');
      reject(new Error(`${cmd} exited with code ${code}${tail ? `\n${tail}` : ''}`));
    });
  });
}

let cachedPython = null;

export async function resolvePython(force = false) {
  if (cachedPython && !force) return cachedPython;
  const configured = (getSettings().pythonPath || '').trim();
  const candidates = configured ? [configured] : isWin ? ['python', 'py', 'python3'] : ['python3', 'python'];
  for (const candidate of candidates) {
    try {
      await run(candidate, ['-c', 'import sys; print(sys.version.split()[0])'], { timeout: 15000 });
      cachedPython = candidate;
      return candidate;
    } catch { /* try next */ }
  }
  cachedPython = null;
  throw new Error('Python was not found on this machine. Set the Python path in Admin → Integrations → Runtime.');
}

export async function pythonInfo() {
  try {
    const bin = await resolvePython();
    const out = await run(bin, ['-c', 'import sys; print(sys.version.split()[0])'], { timeout: 15000 });
    return { found: true, path: bin, version: out.trim() };
  } catch (err) {
    return { found: false, path: '', version: '', error: err.message };
  }
}

function entryCandidates(bot) {
  const preferred = bot.runtimeType === 'node'
    ? ['index.js', 'bot.js', 'main.js', 'app.js', 'server.js']
    : ['main.py', 'bot.py', 'app.py', 'run.py', 'start.py', '__main__.py'];
  const all = [...preferred];
  const files = (bot.files || []).filter((f) => !f.dir).map((f) => f.path);
  for (const f of files) {
    if (f.includes('/')) continue;
    if (bot.runtimeType === 'node' && f.endsWith('.js')) all.push(f);
    if (bot.runtimeType !== 'node' && f.endsWith('.py')) all.push(f);
  }
  return [...new Set(all)];
}

export function detectEntry(bot) {
  const files = new Set((bot.files || []).filter((f) => !f.dir).map((f) => f.path));
  for (const candidate of entryCandidates(bot)) {
    if (files.has(candidate)) return candidate;
  }
  // nested fallback (one level deep)
  for (const f of files) {
    if (bot.runtimeType === 'node' && /^[^/]+\/(index|bot|main|app)\.js$/.test(f)) return f;
    if (bot.runtimeType !== 'node' && /^[^/]+\/(main|bot|app|run)\.py$/.test(f)) return f;
  }
  return null;
}

async function install(bot) {
  const files = botFilesDir(bot.id);
  fs.mkdirSync(files, { recursive: true });
  const timeout = Math.max(2, Number(getSettings().installTimeoutMin) || 15) * 60_000;

  bot.runtimeType = bot.runtimeType || (fs.existsSync(path.join(files, 'package.json')) ? 'node' : 'python');
  bot.entry = bot.entry || detectEntry(bot);
  if (!bot.entry) {
    throw new Error('Could not detect an entry point. Add main.py / bot.py at the archive root, or set the entry file in the admin panel.');
  }
  if (!fs.existsSync(path.join(files, bot.entry))) {
    throw new Error(`Entry point "${bot.entry}" is missing from the uploaded files.`);
  }

  pushLog(bot.id, `— install started · runtime=${bot.runtimeType} · entry=${bot.entry}`, {});
  emitRuntime(bot, `Installing dependencies for ${bot.name}…`);

  if (bot.runtimeType === 'node') {
    if (fs.existsSync(path.join(files, 'package.json'))) {
      pushLog(bot.id, 'npm install --omit=dev');
      await run(isWin ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
        cwd: files,
        timeout,
        onLine: (line) => pushLog(bot.id, line),
      });
    } else {
      pushLog(bot.id, 'No package.json found — skipping npm install.');
    }
    return;
  }

  const python = await resolvePython();
  pushLog(bot.id, `Using Python: ${python}`);
  const venvPy = venvPython(bot.id);
  if (!fs.existsSync(venvPy)) {
    pushLog(bot.id, 'Creating virtual environment…');
    await run(python, ['-m', 'venv', botVenvDir(bot.id)], { timeout: 180_000, onLine: (line) => pushLog(bot.id, line) });
  }
  const reqFile = path.join(files, 'requirements.txt');
  if (fs.existsSync(reqFile)) {
    pushLog(bot.id, 'pip install -r requirements.txt');
    const pipArgs = ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '-r', 'requirements.txt'];
    try {
      await run(venvPy, pipArgs, { cwd: files, timeout, onLine: (line) => pushLog(bot.id, line) });
    } catch (err) {
      // A single broken optional dependency shouldn't always kill the deploy, but we surface it.
      pushLog(bot.id, `pip install failed: ${err.message}`, { stderr: true });
      throw err;
    }
  } else {
    // Still make sure pip exists in the venv for shared-library packages.
    try { await run(venvPy, ['-m', 'ensurepip', '--upgrade'], { cwd: files, timeout: 120_000 }); } catch { /* optional */ }
    pushLog(bot.id, 'No requirements.txt found — skipping pip install.');
  }
}

function writeEnvFile(bot) {
  if (!bot.envText || !bot.envText.trim()) return;
  const file = path.join(botFilesDir(bot.id), '.env');
  fs.writeFileSync(file, bot.envText.replace(/\r\n/g, '\n'), 'utf8');
}

function buildEnv(bot) {
  const env = {};
  const text = (bot.envText || '').replace(/\r?\n/g, '\n');
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

async function startInternal(bot, actor, { isRestart = false } = {}) {
  const pendingRestart = restartTimers.get(bot.id);
  if (pendingRestart) {
    clearTimeout(pendingRestart);
    restartTimers.delete(bot.id);
  }
  const existing = children.get(bot.id);
  if (existing && existing.child.exitCode === null) {
    emitRuntime(bot, 'Already running.');
    return { ok: true, already: true };
  }

  const files = botFilesDir(bot.id);
  const installed = bot.runtimeType === 'node'
    ? fs.existsSync(path.join(files, bot.entry || 'index.js'))
    : fs.existsSync(venvPython(bot.id));
  if (!installed) {
    throw new Error('Dependencies are not installed yet. Approve/deploy the bot first (or click Reinstall).');
  }

  writeEnvFile(bot);
  const entry = bot.entry || detectEntry(bot);
  if (!entry || !fs.existsSync(path.join(files, entry))) {
    throw new Error(`Entry file "${entry || '?'}" not found.`);
  }

  const cmd = bot.runtimeType === 'node' ? nodeBin() : venvPython(bot.id);
  const child = spawn(cmd, [entry], {
    cwd: files,
    env: {
      ...process.env,
      ...buildEnv(bot),
      ...proxyEnv(bot.id),
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
      HOSTED_BY: 'kudasai-hostings',
      BOT_ID: bot.id,
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const rec = {
    child,
    intentional: false,
    restarts: isRestart ? (existing?.restarts || 0) + 1 : 0,
    startedAt: Date.now(),
    timer: null,
  };
  children.set(bot.id, rec);

  bot.runtime.state = 'running';
  bot.runtime.pid = child.pid;
  bot.runtime.startedAt = Date.now();
  bot.runtime.restarts = rec.restarts;
  bot.runtime.exitCode = null;
  bot.runtime.message = `Running since ${new Date().toLocaleTimeString()}`;
  save();
  pushLog(bot.id, `— bot started (pid ${child.pid}) by ${actorLabel(actor)}`);
  addEvent({ type: 'runtime', botId: bot.id, actor: actorLabel(actor), message: `${bot.name} started` });
  bus.emit('bot:runtime', { bot, state: 'running', message: bot.runtime.message });

  attachOutput(bot.id, child);

  child.on('error', (err) => {
    pushLog(bot.id, `spawn error: ${err.message}`, { stderr: true });
    bot.runtime.state = 'crashed';
    bot.runtime.message = `Failed to start: ${err.message}`;
    save();
    bus.emit('bot:runtime', { bot, state: 'crashed', message: bot.runtime.message });
  });

  child.on('exit', (code, signal) => {
    const recNow = children.get(bot.id);
    if (!recNow || recNow.child !== child) return;
    children.delete(bot.id);
    const wasIntentional = recNow.intentional;
    bot.runtime.pid = null;
    bot.runtime.exitCode = code;
    pushLog(bot.id, `— bot exited · code=${code} signal=${signal || 'none'}${wasIntentional ? ' (manual stop)' : ''}`);

    if (wasIntentional) {
      bot.runtime.state = 'stopped';
      bot.runtime.message = 'Stopped by admin.';
      save();
      bus.emit('bot:runtime', { bot, state: 'stopped', message: bot.runtime.message });
      return;
    }

    const maxRestarts = Number(getSettings().maxRestarts) || 0;
    if (getSettings().autoRestart && recNow.restarts < maxRestarts) {
      bot.runtime.state = 'restarting';
      bot.runtime.message = `Crashed (code ${code}). Restarting in 5s… (${recNow.restarts + 1}/${maxRestarts})`;
      save();
      bus.emit('bot:runtime', { bot, state: 'restarting', message: bot.runtime.message });
      const timer = setTimeout(() => {
        restartTimers.delete(bot.id);
        startInternal(bot, { channel: 'system', name: 'auto-restart' }, { isRestart: true }).catch((err) => {
          pushLog(bot.id, `auto-restart failed: ${err.message}`, { stderr: true });
          bot.runtime.state = 'crashed';
          bot.runtime.message = err.message;
          save();
        });
      }, 5000);
      restartTimers.set(bot.id, timer);
      return;
    }

    bot.runtime.state = 'crashed';
    bot.runtime.message = `Exited with code ${code}. Check the console logs.`;
    save();
    bus.emit('bot:runtime', { bot, state: 'crashed', message: bot.runtime.message });
  });

  return { ok: true, pid: child.pid };
}

function actorLabel(actor) {
  if (!actor) return 'system';
  if (typeof actor === 'string') return actor;
  return actor.name || actor.id || actor.channel || 'system';
}

async function stopInternal(bot) {
  const pendingRestart = restartTimers.get(bot.id);
  if (pendingRestart) {
    clearTimeout(pendingRestart);
    restartTimers.delete(bot.id);
  }
  const rec = children.get(bot.id);
  if (!rec) {
    bot.runtime.state = fs.existsSync(botVenvDir(bot.id)) || bot.runtime.state === 'installing' ? 'stopped' : bot.runtime.state;
    if (bot.runtime.state === 'running') bot.runtime.state = 'stopped';
    bot.runtime.pid = null;
    save();
    return { ok: true, already: true };
  }
  rec.intentional = true;
  if (rec.timer) clearTimeout(rec.timer);
  pushLog(bot.id, '— stopping bot…');
  killTree(rec.child);
  for (let i = 0; i < 40; i++) {
    if (rec.child.exitCode !== null) break;
    await sleep(150);
  }
  children.delete(bot.id);
  bot.runtime.state = 'stopped';
  bot.runtime.pid = null;
  bot.runtime.message = 'Stopped.';
  save();
  return { ok: true };
}

export async function installAndStart(id, actor = null) {
  return withLock(id, async () => {
    const bot = getBot(id);
    if (!bot) throw new Error('Bot not found');
    bot.runtime.state = 'installing';
    bot.runtime.message = 'Installing dependencies…';
    save();
    try {
      await install(bot);
      bot.runtime.installedAt = Date.now();
      bot.runtime.state = 'installed';
      bot.runtime.message = 'Dependencies installed.';
      save();
      const res = await startInternal(bot, actor);
      addEvent({ type: 'deploy', botId: bot.id, actor: actorLabel(actor), message: `${bot.name} deployed and running` });
      bus.emit('bot:deployed', { bot, ok: true, error: '' });
      return res;
    } catch (err) {
      bot.runtime.state = 'failed';
      bot.runtime.message = err.message;
      save();
      pushLog(bot.id, `DEPLOY FAILED: ${err.message}`, { stderr: true });
      addEvent({ type: 'deploy_failed', botId: bot.id, actor: actorLabel(actor), message: `${bot.name}: ${err.message}` });
      bus.emit('bot:runtime', { bot, state: 'failed', message: err.message });
      bus.emit('bot:deployed', { bot, ok: false, error: err.message });
      throw err;
    }
  });
}

export async function startBot(id, actor = null) {
  return withLock(id, async () => {
    const bot = getBot(id);
    if (!bot) throw new Error('Bot not found');
    const res = await startInternal(bot, actor);
    return res;
  });
}

export async function stopBot(id, actor = null) {
  return withLock(id, async () => {
    const bot = getBot(id);
    if (!bot) throw new Error('Bot not found');
    pushLog(id, `— stop requested by ${actorLabel(actor)}`);
    const res = await stopInternal(bot);
    addEvent({ type: 'runtime', botId: id, actor: actorLabel(actor), message: `${bot.name} stopped` });
    return res;
  });
}

export async function restartBot(id, actor = null) {
  return withLock(id, async () => {
    const bot = getBot(id);
    if (!bot) throw new Error('Bot not found');
    pushLog(id, `— restart requested by ${actorLabel(actor)}`);
    await stopInternal(bot);
    await sleep(600);
    return startInternal(bot, actor, { isRestart: true });
  });
}

export function isRunning(id) {
  const rec = children.get(id);
  return !!rec && rec.child.exitCode === null;
}

export function activeCount() {
  let n = 0;
  for (const [, rec] of children) if (rec.child.exitCode === null) n++;
  return n;
}

export function runtimeStats(bot) {
  let logBytes = 0;
  try { logBytes = fs.statSync(botLogFile(bot.id)).size; } catch { /* ignore */ }
  const rec = children.get(bot.id);
  return {
    running: isRunning(bot.id),
    pid: rec?.child.pid || null,
    uptimeMs: bot.runtime.startedAt && isRunning(bot.id) ? Date.now() - bot.runtime.startedAt : 0,
    restarts: bot.runtime.restarts || 0,
    logBytes,
    logHuman: formatBytes(logBytes),
    entry: bot.entry,
    runtimeType: bot.runtimeType,
    installedAt: bot.runtime.installedAt || null,
  };
}

export function normalizeOnBoot() {
  let changed = false;
  for (const bot of db.data.bots) {
    if (['running', 'installing', 'restarting'].includes(bot.runtime?.state)) {
      bot.runtime.state = 'stopped';
      bot.runtime.pid = null;
      bot.runtime.message = 'Server restarted — start the bot from the dashboard.';
      changed = true;
    }
  }
  if (changed) saveNowSafe();
}

function saveNowSafe() {
  try { save(); } catch { /* ignore */ }
}

export async function shutdown() {
  for (const [id, rec] of children) {
    rec.intentional = true;
    if (rec.timer) clearTimeout(rec.timer);
    pushLog(id, '— server shutting down, stopping bot…');
    killTree(rec.child);
  }
  await sleep(800);
}
