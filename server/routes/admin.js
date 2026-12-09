import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { db, save, getBot, addEvent, botDir, botFilesDir } from '../db.js';
import { requireAdmin, requireCsrf } from '../auth.js';
import { approveBot, rejectBot } from '../approvals.js';
import * as runner from '../runner.js';
import { telegram } from '../integrations/telegram.js';
import { discord } from '../integrations/discord.js';
import { serializeBot, formatDuration, formatBytes, walkFiles, safeJoin } from '../util.js';
import { startEgress, egressStatus } from '../security/egress.js';

const router = Router();

router.use(requireCsrf);
router.use(requireAdmin);

function actor(req) {
  return { channel: 'web', name: req.user.username, id: req.user.id };
}

function counts() {
  const bots = db.data.bots;
  return {
    total: bots.length,
    pending: bots.filter((b) => b.status === 'pending').length,
    approved: bots.filter((b) => b.status === 'approved').length,
    rejected: bots.filter((b) => b.status === 'rejected').length,
    running: bots.filter((b) => b.runtime?.state === 'running').length,
    failed: bots.filter((b) => ['failed', 'crashed'].includes(b.runtime?.state)).length,
    users: db.data.users.filter((u) => u.role !== 'admin').length,
  };
}

function integrationsPayload() {
  const tg = db.data.settings.telegram;
  const dc = db.data.settings.discord;
  return {
    telegram: {
      ...telegram.statusPayload(),
      tokenSet: !!tg.token,
      tokenHint: tg.token ? '••••••' + String(tg.token).slice(-4) : '',
      notifyNew: !!tg.notifyNew,
    },
    discord: {
      ...discord.statusPayload(),
      webhookHint: dc.webhookUrl ? '••••••' + String(dc.webhookUrl).slice(-6) : '',
      notifyNew: !!dc.notifyNew,
    },
  };
}

/* ------------------------------ overview ------------------------------ */

router.get('/overview', async (req, res) => {
  const stats = counts();
  const storageBytes = db.data.bots.reduce((a, b) => a + (b.files || []).reduce((x, f) => x + (f.size || 0), 0), 0);
  res.json({
    ok: true,
    stats,
    storage: { bytes: storageBytes, human: formatBytes(storageBytes) },
    uptime: formatDuration(Date.now() - (db.data.meta.bootedAt || Date.now())),
    integrations: integrationsPayload(),
    python: await runner.pythonInfo(),
    recentEvents: db.data.events.slice(0, 14),
    recentBots: [...db.data.bots].sort((a, b) => b.createdAt - a.createdAt).slice(0, 8).map((b) => serializeBot(b)),
  });
});

/* -------------------------------- bots -------------------------------- */

router.get('/bots', (req, res) => {
  const status = String(req.query.status || '').toLowerCase();
  const q = String(req.query.q || '').toLowerCase().trim();
  let bots = [...db.data.bots].sort((a, b) => b.createdAt - a.createdAt);
  if (status && status !== 'all') bots = bots.filter((b) => b.status === status);
  if (q) {
    bots = bots.filter((b) => [b.name, b.ownerName, b.id, b.contact].join(' ').toLowerCase().includes(q));
  }
  res.json({
    ok: true,
    bots: bots.map((b) => ({ ...serializeBot(b, { includeEnv: true }), stats: runner.runtimeStats(b) })),
  });
});

router.get('/bots/:id', (req, res) => {
  const bot = getBot(req.params.id);
  if (!bot) return res.status(404).json({ ok: false, error: 'Bot not found.' });
  res.json({
    ok: true,
    bot: serializeBot(bot, { includeEnv: true }),
    stats: runner.runtimeStats(bot),
    logs: runner.getLogs(bot.id, 80),
    events: db.data.events.filter((e) => e.botId === bot.id).slice(0, 30),
    notifications: (bot.notifications || []).map((n) => ({ channel: n.channel, kind: n.kind || 'bot', messageId: n.messageId })),
  });
});

router.post('/bots/:id/approve', (req, res) => {
  const result = approveBot(req.params.id, actor(req));
  if (!result.ok) {
    return res.status(result.code === 'not_found' ? 404 : 409).json({ ok: false, error: result.error, code: result.code, bot: result.bot });
  }
  res.json({ ok: true, bot: result.bot, message: 'Approved. Dependencies are installing and the bot will start automatically.' });
});

router.post('/bots/:id/reject', (req, res) => {
  const reason = String(req.body?.reason || '').slice(0, 500);
  const result = rejectBot(req.params.id, actor(req), reason);
  if (!result.ok) {
    return res.status(result.code === 'not_found' ? 404 : 409).json({ ok: false, error: result.error, code: result.code, bot: result.bot });
  }
  res.json({ ok: true, bot: result.bot, message: 'Rejected.' });
});

router.post('/bots/:id/action', async (req, res) => {
  const bot = getBot(req.params.id);
  if (!bot) return res.status(404).json({ ok: false, error: 'Bot not found.' });
  const action = String(req.body?.action || '');
  try {
    if (action === 'start') await runner.startBot(bot.id, actor(req));
    else if (action === 'stop') await runner.stopBot(bot.id, actor(req));
    else if (action === 'restart') await runner.restartBot(bot.id, actor(req));
    else if (action === 'reinstall') await runner.installAndStart(bot.id, actor(req));
    else if (action === 'clear-logs') runner.clearLogs(bot.id);
    else return res.status(400).json({ ok: false, error: 'Unknown action.' });
    const fresh = getBot(bot.id);
    res.json({ ok: true, bot: serializeBot(fresh, { includeEnv: true }), stats: runner.runtimeStats(fresh), logs: runner.getLogs(bot.id, 80) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.patch('/bots/:id', (req, res) => {
  const bot = getBot(req.params.id);
  if (!bot) return res.status(404).json({ ok: false, error: 'Bot not found.' });
  const body = req.body || {};

  if (body.entry != null) {
    const entry = String(body.entry).trim();
    const full = safeJoin(botFilesDir(bot.id), entry);
    if (!full || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      return res.status(400).json({ ok: false, error: 'Entry file does not exist in the uploaded files.' });
    }
    bot.entry = entry;
  }
  if (body.runtimeType != null) {
    if (!['python', 'node'].includes(body.runtimeType)) return res.status(400).json({ ok: false, error: 'Runtime must be python or node.' });
    bot.runtimeType = body.runtimeType;
  }
  if (body.adminNote != null) bot.adminNote = String(body.adminNote).slice(0, 2000);
  if (body.autoRestart != null) bot.autoRestart = !!body.autoRestart;
  if (body.egressGuard != null) bot.egressGuard = !!body.egressGuard;
  if (body.egressAllow != null) {
    const list = Array.isArray(body.egressAllow) ? body.egressAllow : String(body.egressAllow).split(/[\s,;]+/);
    bot.egressAllow = list
      .map((v) => String(v).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
      .filter((v) => /^[a-z0-9.*-]+(\.[a-z0-9.*-]+)+$/.test(v))
      .slice(0, 50);
  }
  if (body.name != null && String(body.name).trim().length >= 2) bot.name = String(body.name).trim().slice(0, 60);
  if (body.description != null) bot.description = String(body.description).slice(0, 2000);

  save();
  res.json({ ok: true, bot: serializeBot(bot, { includeEnv: true }) });
});

router.delete('/bots/:id', async (req, res) => {
  const bot = getBot(req.params.id);
  if (!bot) return res.status(404).json({ ok: false, error: 'Bot not found.' });
  await runner.stopBot(bot.id, actor(req)).catch(() => {});
  db.data.bots = db.data.bots.filter((b) => b.id !== bot.id);
  save();
  try { fs.rmSync(botDir(bot.id), { recursive: true, force: true }); } catch { /* ignore */ }
  addEvent({ type: 'delete', botId: bot.id, actor: req.user.username, message: `${bot.name} deleted by admin` });
  res.json({ ok: true });
});

/* ------------------------------- settings ----------------------------- */

router.get('/settings', (req, res) => {
  const s = db.data.settings;
  res.json({
    ok: true,
    settings: {
      site: { publicUrl: s.site?.publicUrl || '' },
      runtime: { ...s.runtime },
      telegram: { ...s.telegram, token: undefined },
      discord: { ...s.discord, botToken: undefined, webhookUrl: undefined },
    },
    integrations: integrationsPayload(),
    egress: egressStatus(),
  });
});

function str(value, max = 500) {
  return String(value ?? '').trim().slice(0, max);
}

router.put('/settings', async (req, res) => {
  const body = req.body || {};
  const s = db.data.settings;

  if (body.site) {
    s.site = s.site || {};
    s.site.publicUrl = str(body.site.publicUrl, 300).replace(/\/+$/, '');
    if (s.site.publicUrl && !/^https?:\/\//i.test(s.site.publicUrl)) {
      return res.status(400).json({ ok: false, error: 'Public URL must start with http:// or https://' });
    }
  }

  if (body.telegram) {
    const t = body.telegram;
    s.telegram.enabled = !!t.enabled;
    s.telegram.adminIds = str(t.adminIds, 500);
    s.telegram.notifyNew = t.notifyNew !== false;
    if (str(t.token)) s.telegram.token = str(t.token, 300);
    if (t.clearToken) s.telegram.token = '';
    delete s.telegram.chatId;
  }

  if (body.discord) {
    const d = body.discord;
    s.discord.enabled = !!d.enabled;
    s.discord.notifyNew = d.notifyNew !== false;
    if (str(d.webhookUrl)) {
      if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//i.test(str(d.webhookUrl))) {
        return res.status(400).json({ ok: false, error: 'That does not look like a Discord webhook URL.' });
      }
      s.discord.webhookUrl = str(d.webhookUrl, 500);
    }
    if (d.clearWebhook) s.discord.webhookUrl = '';
    delete s.discord.botToken;
    delete s.discord.channelId;
    delete s.discord.guildId;
    delete s.discord.adminIds;
  }

  if (body.runtime) {
    const r = body.runtime;
    s.runtime.pythonPath = str(r.pythonPath, 400);
    if (r.autoRestart != null) s.runtime.autoRestart = !!r.autoRestart;
    if (r.maxRestarts != null) s.runtime.maxRestarts = Math.max(0, Math.min(50, Number(r.maxRestarts) || 0));
    if (r.installTimeoutMin != null) s.runtime.installTimeoutMin = Math.max(2, Math.min(120, Number(r.installTimeoutMin) || 15));
    if (r.egressGuard != null) s.runtime.egressGuard = !!r.egressGuard;
    if (r.egressPort != null) {
      const p = Number(r.egressPort);
      s.runtime.egressPort = Number.isFinite(p) && p > 1024 && p < 65536 ? Math.floor(p) : 8791;
    }
    if (r.egressAllow != null) {
      const list = Array.isArray(r.egressAllow) ? r.egressAllow : String(r.egressAllow).split(/[\s,;]+/);
      s.runtime.egressAllow = list
        .map((v) => String(v).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
        .filter((v) => /^[a-z0-9.*-]+(\.[a-z0-9.*-]+)+$/.test(v))
        .slice(0, 100);
    }
  }

  save();
  addEvent({ type: 'settings', actor: req.user.username, message: 'Integration settings updated' });

  // restart bridges with new credentials
  telegram.start().catch(() => {});
  discord.start().catch(() => {});
  runner.resolvePython(true).catch(() => {});
  startEgress();

  res.json({ ok: true, integrations: integrationsPayload(), egress: egressStatus() });
});

router.post('/integrations/test', async (req, res) => {
  const service = String(req.body?.service || '');
  const draft = req.body?.draft && typeof req.body.draft === 'object' ? req.body.draft : {};
  try {
    if (service === 'telegram') {
      const out = await telegram.test(draft);
      const who = `@${out.me.username || out.me.first_name}`;
      const message = out.sent
        ? `Telegram connected as ${who}. Test DM sent to ${out.sent} admin${out.sent === 1 ? '' : 's'}.`
        : out.message || `Telegram connected as ${who}, but no admin user IDs are set so no DM was sent.`;
      return res.json({ ok: true, message, detail: out });
    }
    if (service === 'discord') {
      await discord.test(draft);
      return res.json({ ok: true, message: 'Discord test sent to the webhook.' });
    }
    res.status(400).json({ ok: false, error: 'Unknown service.' });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/integrations/reconnect', (req, res) => {
  telegram.start().catch(() => {});
  discord.start().catch(() => {});
  res.json({ ok: true });
});

/* -------------------------------- users ------------------------------- */

router.get('/users', (req, res) => {
  const users = db.data.users
    .filter((u) => u.role !== 'admin')
    .map((u) => {
      const bots = db.data.bots
        .filter((b) => b.ownerId === u.id)
        .sort((a, b) => b.createdAt - a.createdAt);
      return {
        id: u.id,
        username: u.username,
        email: u.email,
        role: u.role,
        createdAt: u.createdAt,
        bots: bots.length,
        pending: bots.filter((b) => b.status === 'pending').length,
        approved: bots.filter((b) => b.status === 'approved').length,
        rejected: bots.filter((b) => b.status === 'rejected').length,
        running: bots.filter((b) => b.runtime?.state === 'running').length,
        botList: bots.map((b) => ({
          id: b.id,
          name: b.name,
          type: b.type,
          status: b.status,
          runtimeState: b.runtime?.state || 'stopped',
          createdAt: b.createdAt,
        })),
      };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
  res.json({ ok: true, users });
});

/* -------------------------------- events ------------------------------ */

router.get('/events', (req, res) => {
  const limit = Math.min(300, Math.max(10, Number(req.query.limit) || 100));
  res.json({ ok: true, events: db.data.events.slice(0, limit) });
});

export default router;
