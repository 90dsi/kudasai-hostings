import { Router } from 'express';
import { db } from '../db.js';
import { sessionPayload } from '../auth.js';
import * as runner from '../runner.js';
import { formatDuration } from '../util.js';

const router = Router();

router.get('/me', (req, res) => {
  res.json({ ok: true, ...sessionPayload(req) });
});

router.get('/public/stats', (req, res) => {
  const bots = db.data.bots;
  res.json({
    ok: true,
    submissions: bots.length,
    approved: bots.filter((b) => b.status === 'approved').length,
    running: bots.filter((b) => b.runtime?.state === 'running').length,
    users: db.data.users.length,
    uptime: formatDuration(Date.now() - (db.data.meta.bootedAt || Date.now())),
    rails: {
      telegram: !!db.data.settings.telegram.enabled,
      discord: !!db.data.settings.discord.enabled,
    },
  });
});

router.get('/public/status', async (req, res) => {
  res.json({
    ok: true,
    name: 'Kudasai Hostings',
    uptime: formatDuration(Date.now() - (db.data.meta.bootedAt || Date.now())),
    python: await runner.pythonInfo(),
    runningBots: runner.activeCount(),
    pending: db.data.bots.filter((b) => b.status === 'pending').length,
  });
});

export default router;
