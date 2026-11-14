import { db } from '../db.js';
import { bus } from '../bus.js';
import { formatBytes } from '../util.js';

/**
 * Discord bridge — webhook notifications only.
 * Approvals happen on the website or in Telegram; Discord just mirrors
 * new requests, resolutions and deploy results into a channel.
 */
class DiscordBridge {
  constructor() {
    this.status = { state: 'disabled', error: '', since: null };
  }

  cfg() {
    return db.data.settings.discord || {};
  }

  webhookUrl() {
    return String(this.cfg().webhookUrl || '').trim();
  }

  setStatus(state, error = '') {
    this.status = { state, error, since: Date.now() };
  }

  statusPayload() {
    const cfg = this.cfg();
    return {
      enabled: !!cfg.enabled,
      configured: !!cfg.webhookUrl,
      state: this.status.state,
      error: this.status.error,
      webhookSet: !!cfg.webhookUrl,
      notifyNew: !!cfg.notifyNew,
    };
  }

  publicUrl() {
    const { publicUrl } = db.data.settings.site || {};
    const fallback = `http://localhost:${process.env.PORT || 3000}`;
    return String(publicUrl || fallback).replace(/\/$/, '');
  }

  async start() {
    const cfg = this.cfg();
    if (!cfg.enabled) { this.setStatus('disabled'); return; }
    if (!cfg.webhookUrl) { this.setStatus('error', 'Add a Discord webhook URL.'); return; }
    this.setStatus('online');
  }

  stop() {
    if (this.status.state !== 'disabled') this.setStatus('stopped');
  }

  async send(payload, urlOverride) {
    const url = String(urlOverride || this.webhookUrl()).trim();
    if (!url) throw new Error('Add a Discord webhook URL first.');
    const target = url + (url.includes('?') ? '&' : '?') + 'wait=true';
    const res = await fetch(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.message || `Discord webhook HTTP ${res.status}`);
    return data;
  }

  async notifyNewRequest(bot) {
    const cfg = this.cfg();
    if (!cfg.enabled || !cfg.notifyNew || !cfg.webhookUrl) return;

    const url = this.publicUrl() + '/admin.html';
    const reqLines = (bot.requirementsText || '').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#')).length;
    const files = (bot.files || []).filter((f) => !f.dir).length;
    const total = (bot.files || []).reduce((a, f) => a + (f.size || 0), 0);

    const embed = {
      title: `New request · ${bot.name}`,
      description: (bot.description || 'No description provided.').slice(0, 1200),
      color: 0x7c5cff,
      fields: [
        { name: 'Type', value: `${bot.type} bot`, inline: true },
        { name: 'Owner', value: bot.ownerName || 'unknown', inline: true },
        { name: 'Contact', value: bot.contact || '—', inline: true },
        { name: 'Files', value: `${files} · ${formatBytes(total)}`, inline: true },
        { name: 'Requirements', value: reqLines ? `${reqLines} line(s)` : 'none', inline: true },
        { name: 'Request ID', value: `\`${bot.id}\``, inline: true },
      ],
      footer: { text: 'Review and approve in the web panel or on Telegram.' },
      timestamp: new Date().toISOString(),
    };

    try {
      await this.send({
        embeds: [embed],
        components: [{
          type: 1,
          components: [{ type: 2, style: 5, label: 'Open admin panel', url }],
        }],
      });
    } catch (err) {
      console.warn('[discord] notify failed:', err.message);
    }
  }

  async notifyResolved(bot, action, actor) {
    const cfg = this.cfg();
    if (!cfg.enabled || !cfg.webhookUrl) return;
    const ok = action === 'approved';
    const embed = {
      title: ok ? 'Request approved' : 'Request rejected',
      description: ok
        ? `**${bot.name}** approved by ${actor?.name || 'admin'} via ${actor?.channel || 'web'} — installing dependencies now.`
        : `**${bot.name}** rejected by ${actor?.name || 'admin'} via ${actor?.channel || 'web'}.\nReason: ${bot.rejectionReason || '—'}`,
      color: ok ? 0x2ee6a8 : 0xff5c7a,
      fields: [{ name: 'Request ID', value: `\`${bot.id}\``, inline: true }],
      timestamp: new Date().toISOString(),
    };
    try {
      await this.send({ embeds: [embed] });
    } catch (err) {
      console.warn('[discord] resolve notify:', err.message);
    }
  }

  async notifyDeploy(bot, ok, error = '') {
    const cfg = this.cfg();
    if (!cfg.enabled || !cfg.webhookUrl) return;
    const embed = ok
      ? {
        title: 'Bot deployed and running',
        description: `**${bot.name}** is live. PID ${bot.runtime?.pid || '—'} · entry \`${bot.entry || ''}\``,
        color: 0x2ee6a8,
        timestamp: new Date().toISOString(),
      }
      : {
        title: 'Deploy failed',
        description: `**${bot.name}**\n\`\`\`\n${String(error).slice(0, 1200)}\n\`\`\``,
        color: 0xff5c7a,
        timestamp: new Date().toISOString(),
      };
    try { await this.send({ embeds: [embed] }); } catch (err) { console.warn('[discord] deploy notify:', err.message); }
  }

  async test(draft = {}) {
    const url = String(draft.webhookUrl || '').trim() || this.webhookUrl();
    if (!url) throw new Error('Add a Discord webhook URL first.');
    if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//i.test(url)) {
      throw new Error('That does not look like a Discord webhook URL.');
    }
    await this.send({
      embeds: [{
        title: 'Test from Kudasai Hostings',
        description: 'Webhook notifications are working. New requests, approvals and deploy results will show up here.',
        color: 0x45d0ff,
        timestamp: new Date().toISOString(),
      }],
    }, url);
    return { sent: true };
  }
}

export const discord = new DiscordBridge();

bus.on('request:created', (bot) => {
  discord.notifyNewRequest(bot).catch(() => {});
});

bus.on('request:resolved', ({ bot, action, actor }) => {
  discord.notifyResolved(bot, action, actor).catch(() => {});
});

bus.on('bot:deployed', ({ bot, ok, error }) => {
  discord.notifyDeploy(bot, ok, error).catch(() => {});
});

export function startDiscordIfEnabled() {
  discord.start().catch(() => {});
}
