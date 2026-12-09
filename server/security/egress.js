/* ============================================================
   Egress guard
   A local allow-listing forward proxy that every bot process is
   given via HTTP(S)_PROXY. It blocks the behaviours hosts punish:

     - private / loopback / link-local destinations (no LAN or
       localhost scanning, no hitting the panel itself)
     - SMTP and other risky ports (no spam, no database probing)
     - destinations that are not on the allow-list
     - connection floods (per-bot and per-host rate limits)

   Python bots (requests / httpx / aiohttp / python-telegram-bot)
   honour these env vars automatically. Node bots do not read proxy
   env vars, so they are covered by the upload scanner and admin
   review instead.

   The proxy binds to 127.0.0.1 only. It never acts as a public
   proxy, so the site itself cannot be flagged as one.
   ============================================================ */

import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import { db } from '../db.js';

const DEFAULT_PORT = 8791;
const WINDOW_MS = 60_000;
const MAX_TOTAL_PER_WINDOW = 300;
const MAX_PER_HOST_PER_WINDOW = 60;

const BLOCKED_PORTS = new Set([25, 465, 587, 23, 445, 3389, 6379, 27017, 11211, 3306, 5432, 9200]);

/** Platforms that normal bots need. Anything else must be added by an admin. */
export const DEFAULT_ALLOW = [
  'api.telegram.org',
  'discord.com',
  'discordapp.com',
  'gateway.discord.gg',
  'cdn.discordapp.com',
  'media.discordapp.net',
  'pypi.org',
  'files.pythonhosted.org',
  'registry.npmjs.org',
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.github.com',
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
];

let server = null;
let activePort = 0;
let onDenied = null;

const buckets = new Map(); // botId -> { total: number[], hosts: Map<string, number[]> }

function settings() {
  return db.data.settings?.runtime || {};
}

export function guardEnabled() {
  return settings().egressGuard !== false;
}

export function guardPort() {
  const n = Number(settings().egressPort);
  return Number.isFinite(n) && n > 1024 && n < 65536 ? Math.floor(n) : DEFAULT_PORT;
}

export function guardReady() {
  return !!server && activePort === guardPort();
}

function parseHostList(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  return String(value || '')
    .split(/[\s,;]+/)
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

function hostMatches(host, entry) {
  const h = host.toLowerCase().replace(/\.$/, '');
  const e = entry.toLowerCase().replace(/^\.+/, '').replace(/\.$/, '');
  if (!e) return false;
  return h === e || h.endsWith(`.${e}`);
}

function allowedHostsFor(bot) {
  const extra = [...parseHostList(settings().egressAllow), ...parseHostList(bot?.egressAllow)];
  return [...DEFAULT_ALLOW, ...extra];
}

function isAllowedHost(host, bot) {
  return allowedHostsFor(bot).some((entry) => hostMatches(host, entry));
}

function isPrivateIp(ip) {
  const v = String(ip || '').toLowerCase();
  if (!v) return true;
  if (net.isIPv4(v)) {
    const [a, b] = v.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(v)) {
    if (v === '::1' || v === '::') return true;
    if (v.startsWith('fc') || v.startsWith('fd')) return true;
    if (v.startsWith('fe80')) return true;
    if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
    return false;
  }
  return true;
}

function botFromAuth(req) {
  const raw = req.headers['proxy-authorization'] || '';
  const match = /^Basic\s+(.+)$/i.exec(raw);
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const user = decoded.split(':')[0];
    const id = user.startsWith('bot-') ? user.slice(4) : '';
    return db.data.bots.find((b) => b.id === id) || null;
  } catch {
    return null;
  }
}

function rateCheck(botId, host) {
  const now = Date.now();
  let bucket = buckets.get(botId);
  if (!bucket) {
    bucket = { total: [], hosts: new Map() };
    buckets.set(botId, bucket);
  }
  bucket.total = bucket.total.filter((t) => now - t < WINDOW_MS);
  if (bucket.total.length >= MAX_TOTAL_PER_WINDOW) return 'connection rate limit exceeded';

  const hostTimes = (bucket.hosts.get(host) || []).filter((t) => now - t < WINDOW_MS);
  if (hostTimes.length >= MAX_PER_HOST_PER_WINDOW) {
    bucket.hosts.set(host, hostTimes);
    return `too many connections to ${host} (limit ${MAX_PER_HOST_PER_WINDOW}/min)`;
  }

  bucket.total.push(now);
  hostTimes.push(now);
  bucket.hosts.set(host, hostTimes);
  return null;
}

async function authorize(bot, host, port) {
  if (!bot) return 'unknown bot (proxy auth missing)';
  const relaxed = bot.egressGuard === false;
  if (BLOCKED_PORTS.has(port)) return `port ${port} is blocked (mail/database/remote-admin)`;
  if (!host) return 'missing destination host';

  const literal = host.replace(/^\[|\]$/g, '');
  if (net.isIP(literal)) {
    if (isPrivateIp(literal)) return `private address ${literal} is blocked`;
    return 'direct IP destinations are blocked — use a hostname';
  }
  if (/(^|\.)(localhost|local|internal|lan|home|corp)$/i.test(host)) return `private hostname ${host} is blocked`;

  if (!isAllowedHost(host, bot) && !relaxed) return `${host} is not on this bot's allow-list`;

  let addresses = [];
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    return `could not resolve ${host}`;
  }
  if (!addresses.length) return `could not resolve ${host}`;
  if (addresses.some((a) => isPrivateIp(a.address))) return `${host} resolves to a private address`;

  if (relaxed) return null;
  const limited = rateCheck(bot.id, host);
  if (limited) return limited;
  return null;
}

function deny(socket, botId, host, port, reason) {
  try {
    if (socket && !socket.destroyed) {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nblocked by the Kudasai egress guard: ' + reason + '\n');
    }
  } catch { /* ignore */ }
  try {
    onDenied?.({ botId, host, port, reason, at: Date.now() });
  } catch { /* ignore */ }
}

function handleConnect(req, clientSocket, head) {
  const bot = botFromAuth(req);
  const match = /^\[?([^\]]+?)\]?:(\d+)$/.exec(String(req.url || ''));
  const host = (match?.[1] || '').toLowerCase();
  const port = Number(match?.[2]) || 443;

  authorize(bot, host, port).then((reason) => {
    if (reason) {
      deny(clientSocket, bot?.id, host, port, reason);
      return;
    }
    const upstream = net.connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: kudasai-egress\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.setTimeout(120_000, () => upstream.destroy());
    upstream.on('error', () => {
      try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ }
      try { upstream.destroy(); } catch { /* ignore */ }
    });
    clientSocket.on('error', () => { try { upstream.destroy(); } catch { /* ignore */ } });
    clientSocket.on('close', () => { try { upstream.destroy(); } catch { /* ignore */ } });
  }).catch((err) => deny(clientSocket, bot?.id, host, port, err.message || 'internal error'));
}

function handleRequest(req, res) {
  const bot = botFromAuth(req);
  let target;
  try {
    target = new URL(req.url);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('bad proxy request\n');
    return;
  }
  if (target.protocol !== 'http:') {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('only absolute http:// requests are proxied\n');
    return;
  }

  const host = target.hostname.toLowerCase();
  const port = Number(target.port) || 80;

  authorize(bot, host, port).then((reason) => {
    if (reason) {
      onDenied?.({ botId: bot?.id, host, port, reason, at: Date.now() });
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('blocked by the Kudasai egress guard: ' + reason + '\n');
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upstream = http.request({
      host,
      port,
      method: req.method,
      path: target.pathname + target.search,
      headers,
    }, (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    });
    upstream.setTimeout(120_000, () => upstream.destroy());
    upstream.on('error', () => {
      try { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('upstream error\n'); } catch { /* ignore */ }
    });
    req.pipe(upstream);
  }).catch(() => {
    try { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('guard error\n'); } catch { /* ignore */ }
  });
}

/** Start (or restart) the guard on the configured port. */
export function startEgress({ denyHandler } = {}) {
  if (denyHandler) onDenied = denyHandler;
  if (!guardEnabled()) return { ok: false, reason: 'disabled' };
  if (server && activePort === guardPort()) return { ok: true, port: activePort };

  stopEgress();
  const port = guardPort();
  const srv = http.createServer(handleRequest);
  srv.on('connect', handleConnect);
  srv.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
  srv.on('error', (err) => {
    console.error(`[egress] proxy failed on 127.0.0.1:${port} — ${err.message}`);
  });

  try {
    srv.listen(port, '127.0.0.1', () => {
      server = srv;
      activePort = port;
      console.log(`  -  egress guard 127.0.0.1:${port} (allow-list + rate limits)`);
    });
  } catch (err) {
    console.error('[egress] could not start:', err.message);
    return { ok: false, reason: err.message };
  }
  return { ok: true, port };
}

export function stopEgress() {
  if (server) {
    try { server.close(); } catch { /* ignore */ }
    server = null;
    activePort = 0;
  }
}

/** Env vars injected into a bot process so its HTTP clients use the guard. */
export function proxyEnv(botId) {
  if (!guardEnabled() || !server) return {};
  const port = activePort || guardPort();
  const url = `http://bot-${botId}:guard@127.0.0.1:${port}`;
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
    NO_PROXY: '',
    no_proxy: '',
    KUDASAI_EGRESS_GUARD: 'on',
  };
}

export function egressStatus() {
  return {
    enabled: guardEnabled(),
    port: activePort || guardPort(),
    listening: !!server,
    allowlist: [...DEFAULT_ALLOW, ...parseHostList(settings().egressAllow)],
  };
}
