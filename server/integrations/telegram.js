import { db, save, getBot, addEvent } from '../db.js';
import { bus } from '../bus.js';
import { approveBot, rejectBot } from '../approvals.js';
import * as runner from '../runner.js';
import { esc, sleep, formatDuration } from '../util.js';

const API_ROOT = 'https://api.telegram.org';

/**
 * Telegram bridge — long polling, no external deps.
 * Admin commands + inline approve/reject buttons. Every action goes through
 * approvals.js so a request can only ever be accepted once.
 */
class TelegramBridge {
  constructor() {
    this.generation = 0;
    this.offset = 0;
    this.me = null;
    this.running = false;
    this.retryTimer = null;
    this.status = { state: 'disabled', me: null, error: '', since: null };
    this.busy = false;
  }

  cfg() {
    return db.data.settings.telegram || {};
  }

  token() {
    return String(this.cfg().token || '').trim();
  }

  adminChatIds() {
    return String(this.cfg().adminIds || '')
      .split(/[\s,]+/)
      .map((id) => id.trim())
      .filter(Boolean);
  }

  targetChat() {
    return this.adminChatIds()[0] || '';
  }

  setStatus(state, error = '') {
    this.status = { state, me: this.me?.username || null, error, since: Date.now() };
  }

  statusPayload() {
    const cfg = this.cfg();
    return {
      enabled: !!cfg.enabled,
      configured: !!(cfg.token && this.adminChatIds().length),
      state: this.status.state,
      error: this.status.error,
      me: this.me ? { id: this.me.id, username: this.me.username, name: this.me.first_name } : null,
      adminIds: cfg.adminIds || '',
      webhookMode: false,
    };
  }

  async api(method, payload = {}, timeoutMs = 20000, tokenOverride) {
    const token = String(tokenOverride || this.token() || '').trim();
    if (!token) throw new Error('Telegram token is not set.');
    const res = await fetch(`${API_ROOT}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    if (!res.ok || !data || data.ok === false) {
      const desc = data?.description || `HTTP ${res.status}`;
      throw new Error(desc);
    }
    return data.result;
  }

  async start() {
    this.stop();
    const cfg = this.cfg();
    if (!cfg.enabled) { this.setStatus('disabled'); return; }
    if (!this.token()) { this.setStatus('error', 'Token missing'); return; }

    const gen = ++this.generation;
    this.running = true;
    this.setStatus('connecting');
    try {
      const me = await this.api('getMe');
      if (gen !== this.generation) return;
      this.me = me;
      try { await this.api('deleteWebhook', { drop_pending_updates: false }); } catch { /* ignore */ }
      this.setStatus('online');
      this.loop(gen);
    } catch (err) {
      if (gen !== this.generation) return;
      this.setStatus('error', err.message);
      this.scheduleRetry(gen);
    }
  }

  scheduleRetry(gen) {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      if (gen === this.generation && this.cfg().enabled) {
        this.start();
      }
    }, 45000);
  }

  stop() {
    this.generation++;
    this.running = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.status.state !== 'disabled') this.setStatus('stopped');
  }

  async loop(gen) {
    while (this.running && gen === this.generation) {
      try {
        const updates = await this.api(
          'getUpdates',
          { offset: this.offset, timeout: 25, allowed_updates: ['message', 'callback_query'] },
          35000,
        );
        for (const update of updates) {
          this.offset = update.update_id + 1;
          this.handleUpdate(update, gen).catch((err) => {
            console.error('[telegram] update error:', err.message);
          });
        }
      } catch (err) {
        if (gen !== this.generation) return;
        this.setStatus('error', err.message);
        await sleep(4000);
      }
    }
  }

  isAdmin(userId, _chatId) {
    return this.adminChatIds().includes(String(userId));
  }

  canTalk(chatId) {
    return this.adminChatIds().includes(String(chatId));
  }

  async sendTo(chatId, text, extra = {}, tokenOverride) {
    if (!chatId) return null;
    return this.api('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    }, 20000, tokenOverride);
  }

  async send(text, extra = {}) {
    return this.sendTo(this.targetChat(), text, extra);
  }

  async sendAll(text, extra = {}, tokenOverride) {
    const ids = this.adminChatIds();
    const sent = [];
    for (const id of ids) {
      try {
        const msg = await this.sendTo(id, text, extra, tokenOverride);
        if (msg) sent.push(msg);
      } catch (err) {
        console.warn(`[telegram] send to ${id} failed:`, err.message);
      }
    }
    return sent;
  }

  async editMessage(chatId, messageId, text, extra = {}) {
    try {
      return await this.api('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...extra,
      });
    } catch (err) {
      if (!/not modified/i.test(err.message)) console.warn('[telegram] edit failed:', err.message);
      return null;
    }
  }

  async answerCallback(id, text = '', alert = false) {
    try {
      await this.api('answerCallbackQuery', { callback_query_id: id, text, show_alert: alert });
    } catch { /* ignore */ }
  }

  async handleUpdate(update, gen) {
    if (update.callback_query) return this.handleCallback(update.callback_query, gen);
    if (update.message?.text) return this.handleMessage(update.message, gen);
    return null;
  }

  async handleCallback(query, _gen) {
    const chatId = query.message?.chat?.id;
    const messageId = query.message?.message_id;
    const userId = query.from?.id;
    const data = String(query.data || '');

    if (!chatId || !this.isAdmin(userId, chatId)) {
      return this.answerCallback(query.id, 'Not authorized.', true);
    }

    const parts = data.split('|');
    const scope = parts[0];
    const action = parts[1];
    const botId = parts[2];

    if (scope === 'nav') {
      await this.answerCallback(query.id);
      const view = await this.navView(action);
      return this.editMessage(chatId, messageId, view.text, view.keyboard ? { reply_markup: view.keyboard } : {});
    }

    if (scope === 'act') {
      const bot = getBot(botId);
      if (!bot) return this.answerCallback(query.id, 'Request not found.', true);

      if (action === 'approve') {
        const res = approveBot(botId, { channel: 'telegram', name: `@${query.from.username || query.from.id}`, id: String(userId) });
        if (!res.ok) return this.answerCallback(query.id, `${res.error}`, true);
        await this.answerCallback(query.id, `Approved ${bot.name}`);
        await this.send(`<b>${esc(bot.name)}</b> approved via Telegram. Installing dependencies now…`);
        return;
      }

      if (action === 'reject') {
        const res = rejectBot(botId, { channel: 'telegram', name: `@${query.from.username || query.from.id}`, id: String(userId) }, 'Rejected from Telegram');
        if (!res.ok) return this.answerCallback(query.id, `${res.error}`, true);
        await this.answerCallback(query.id, `Rejected ${bot.name}`);
        await this.send(`<b>${esc(bot.name)}</b> rejected via Telegram.`);
        return;
      }

      if (action === 'logs') {
        await this.answerCallback(query.id);
        const logs = runner.getLogs(botId, 40).join('\n') || 'No logs yet.';
        return this.editMessage(chatId, messageId, `<b>${esc(bot.name)}</b> logs\n<pre>${esc(logs.slice(-3200))}</pre>`, {
          reply_markup: { inline_keyboard: [[{ text: '< Back', callback_data: `act|status|${botId}` }]] },
        });
      }

      if (action === 'status') {
        await this.answerCallback(query.id);
        return this.editMessage(chatId, messageId, this.botDetail(bot), {
          reply_markup: { inline_keyboard: [[{ text: '< Pending', callback_data: 'nav|pending' }]] },
        });
      }

      if (['start', 'stop', 'restart'].includes(action)) {
        try {
          if (action === 'start') await runner.startBot(botId, { channel: 'telegram', name: `@${query.from.username || userId}` });
          if (action === 'stop') await runner.stopBot(botId, { channel: 'telegram', name: `@${query.from.username || userId}` });
          if (action === 'restart') await runner.restartBot(botId, { channel: 'telegram', name: `@${query.from.username || userId}` });
          await this.answerCallback(query.id, `${action} done`);
        } catch (err) {
          await this.answerCallback(query.id, `${err.message}`, true);
        }
        const fresh = getBot(botId);
        return this.editMessage(chatId, messageId, this.botDetail(fresh), {
          reply_markup: { inline_keyboard: this.botActionKeyboard(fresh) },
        });
      }
    }

    return this.answerCallback(query.id, 'Unknown action');
  }

  async handleMessage(message, _gen) {
    const chatId = message.chat?.id;
    const userId = message.from?.id;
    const text = String(message.text || '').trim();
    if (!text.startsWith('/')) return null;

    const [rawCommand, ...args] = text.split(/\s+/);
    const command = rawCommand.replace(/@\w+$/, '').toLowerCase();
    const respond = (body, extra = {}) => this.api('sendMessage', {
      chat_id: chatId,
      text: body,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...extra,
    }).catch((err) => console.error('[telegram] send:', err.message));

    if (command === '/id' || command === '/whoami') {
      return respond(`Your Telegram user ID: <code>${userId}</code>\n\nAdd it under <b>Admin → Integrations → Telegram → admin user IDs</b> so the bot can DM you requests.`);
    }

    if (!this.targetChat()) {
      return respond('No admin user IDs configured yet. Open <b>Admin → Integrations → Telegram</b>, send /id to this bot and add your numeric user ID.');
    }

    if (!this.isAdmin(userId, chatId)) return null;

    try {
      switch (command) {
        case '/start':
        case '/help':
        case '/menu': {
          return respond(this.helpText(), { reply_markup: this.mainKeyboard() });
        }
        case '/pending':
        case '/requests': {
          const pending = db.data.bots.filter((b) => b.status === 'pending');
          if (!pending.length) return respond('No pending requests. The queue is zen.');
          const rows = pending.slice(0, 10).map((b) => ([
            { text: `Approve ${b.name}`.slice(0, 32), callback_data: `act|approve|${b.id}` },
            { text: 'Reject', callback_data: `act|reject|${b.id}` },
            { text: 'Logs', callback_data: `act|logs|${b.id}` },
            { text: 'Details', callback_data: `act|status|${b.id}` },
          ]));
          const text = `<b>${pending.length} pending request${pending.length === 1 ? '' : 's'}</b>\n\n` +
            pending.slice(0, 10).map((b) => `• <b>${esc(b.name)}</b> · ${b.type} · <code>${b.id}</code>`).join('\n');
          return respond(text, { reply_markup: { inline_keyboard: rows } });
        }
        case '/bots': {
          const bots = [...db.data.bots].sort((a, b) => b.createdAt - a.createdAt).slice(0, 15);
          if (!bots.length) return respond('No bots submitted yet.');
          const lines = bots.map((b) => {
            const dot = b.runtime?.state === 'running' ? 'running' : b.status === 'pending' ? 'pending' : b.status === 'rejected' ? 'rejected' : 'idle';
            return `${dot} <b>${esc(b.name)}</b> · ${b.type} · <code>${b.id}</code>\n   ${b.status} / ${b.runtime?.state || '—'}`;
          });
          return respond(`<b>Bots</b>\n\n${lines.join('\n')}`, {
            reply_markup: { inline_keyboard: bots.slice(0, 5).map((b) => [{ text: `${b.name}`.slice(0, 40), callback_data: `act|status|${b.id}` }]) },
          });
        }
        case '/status': {
          const bot = getBot(args[0]);
          if (!bot) return respond('Usage: <code>/status b_xxxxxxxx</code>');
          return respond(this.botDetail(bot), { reply_markup: { inline_keyboard: this.botActionKeyboard(bot) } });
        }
        case '/approve': {
          if (!args[0]) return respond('Usage: <code>/approve b_xxxxxxxx</code>');
          const bot = getBot(args[0]);
          if (!bot) return respond('Request not found.');
          const res = approveBot(bot.id, { channel: 'telegram', name: `@${message.from.username || userId}`, id: String(userId) });
          if (!res.ok) return respond(`${esc(res.error)}`);
          return respond(`<b>${esc(bot.name)}</b> approved. Installing dependencies and starting it now.`);
        }
        case '/reject': {
          if (!args[0]) return respond('Usage: <code>/reject b_xxxxxxxx optional reason</code>');
          const bot = getBot(args[0]);
          if (!bot) return respond('Request not found.');
          const reason = args.slice(1).join(' ') || 'Rejected from Telegram';
          const res = rejectBot(bot.id, { channel: 'telegram', name: `@${message.from.username || userId}`, id: String(userId) }, reason);
          if (!res.ok) return respond(`${esc(res.error)}`);
          return respond(`<b>${esc(bot.name)}</b> rejected.\nReason: ${esc(reason)}`);
        }
        case '/logs': {
          const bot = getBot(args[0]);
          if (!bot) return respond('Usage: <code>/logs b_xxxxxxxx [lines]</code>');
          const count = Math.min(150, Math.max(5, Number(args[1]) || 40));
          const logs = runner.getLogs(bot.id, count).join('\n') || 'No logs yet.';
          return respond(`<b>${esc(bot.name)}</b>\n<pre>${esc(logs.slice(-3400))}</pre>`);
        }
        case '/startbot':
        case '/stopbot':
        case '/restartbot': {
          const bot = getBot(args[0]);
          if (!bot) return respond(`Usage: <code>${command} b_xxxxxxxx</code>`);
          const actor = { channel: 'telegram', name: `@${message.from.username || userId}`, id: String(userId) };
          if (command === '/startbot') await runner.startBot(bot.id, actor);
          if (command === '/stopbot') await runner.stopBot(bot.id, actor);
          if (command === '/restartbot') await runner.restartBot(bot.id, actor);
          return respond(`${command.replace('/', '')} · <b>${esc(bot.name)}</b> is now <b>${getBot(bot.id).runtime.state}</b>.`);
        }
        case '/stats': {
          return respond(await this.statsText());
        }
        default:
          return respond(`Unknown command. Try /help`);
      }
    } catch (err) {
      return respond(`${esc(err.message)}`);
    }
  }

  mainKeyboard() {
    const rows = [
      [
        { text: 'Pending', callback_data: 'nav|pending' },
        { text: 'Bots', callback_data: 'nav|bots' },
      ],
      [
        { text: 'Stats', callback_data: 'nav|stats' },
        { text: 'Help', callback_data: 'nav|help' },
      ],
    ];
    try {
      const { publicUrl } = db.data.settings.site || {};
      if (publicUrl) rows.push([{ text: 'Open admin panel', url: publicUrl.replace(/\/$/, '') + '/admin.html' }]);
    } catch { /* ignore */ }
    return { inline_keyboard: rows };
  }

  botActionKeyboard(bot) {
    const running = bot.runtime?.state === 'running';
    return [
      [
        running
          ? { text: 'Stop', callback_data: `act|stop|${bot.id}` }
          : { text: 'Start', callback_data: `act|start|${bot.id}` },
        { text: 'Restart', callback_data: `act|restart|${bot.id}` },
      ],
      [{ text: 'Logs', callback_data: `act|logs|${bot.id}` }],
    ];
  }

  async navView(action) {
    if (action === 'pending') {
      const pending = db.data.bots.filter((b) => b.status === 'pending');
      const rows = pending.slice(0, 8).map((b) => ([
        { text: `Approve ${b.name}`.slice(0, 32), callback_data: `act|approve|${b.id}` },
        { text: 'Reject', callback_data: `act|reject|${b.id}` },
        { text: 'Details', callback_data: `act|status|${b.id}` },
      ]));
      rows.push([{ text: '< Menu', callback_data: 'nav|help' }]);
      return {
        text: pending.length
          ? `<b>${pending.length} pending</b>\n\n` + pending.map((b) => `• <b>${esc(b.name)}</b> · ${b.type} · <code>${b.id}</code>`).join('\n')
          : 'No pending requests.',
        keyboard: { inline_keyboard: rows },
      };
    }
    if (action === 'stats') {
      return { text: await this.statsText(), keyboard: this.mainKeyboard() };
    }
    if (action === 'bots') {
      const bots = [...db.data.bots].sort((a, b) => b.createdAt - a.createdAt).slice(0, 12);
      const text = bots.length
        ? `<b>Bots</b>\n\n` + bots.map((b) => {
          const dot = b.runtime?.state === 'running' ? 'running' : b.status === 'pending' ? 'pending' : 'idle';
          return `${dot} <b>${esc(b.name)}</b> · <code>${b.id}</code> · ${b.status}/${b.runtime?.state || '—'}`;
        }).join('\n')
        : 'No bots yet.';
      return { text, keyboard: { inline_keyboard: bots.slice(0, 6).map((b) => [{ text: `${b.name}`.slice(0, 40), callback_data: `act|status|${b.id}` }]) } };
    }
    return { text: this.helpText(), keyboard: this.mainKeyboard() };
  }

  helpText() {
    return [
      '<b>Kudasai Hostings — control room</b>',
      '',
      '<b>Review</b>',
      '/pending — queue with approve/reject buttons',
      '/approve &lt;id&gt; — accept &amp; deploy',
      '/reject &lt;id&gt; [reason] — decline',
      '/status &lt;id&gt; — details',
      '/bots — every submission',
      '',
      '<b>Ops</b>',
      '/startbot &lt;id&gt; · /stopbot &lt;id&gt; · /restartbot &lt;id&gt;',
      '/logs &lt;id&gt; [lines] — console tail',
      '/stats — platform stats',
      '/id — your numeric Telegram user ID',
      '',
      'Buttons below work too. Approvals are locked between Telegram and the web panel — whichever you tap first wins.',
    ].join('\n');
  }

  botDetail(bot) {
    if (!bot) return 'Bot not found.';
    const uptime = bot.runtime?.startedAt && bot.runtime.state === 'running'
      ? formatDuration(Date.now() - bot.runtime.startedAt)
      : '—';
    return [
      `<b>${esc(bot.name)}</b>`,
      `<code>${bot.id}</code> · ${esc(bot.type)} bot`,
      '',
      `<b>Request:</b> ${bot.status}${bot.resolvedBy ? ` by ${esc(bot.resolvedBy)}` : ''}`,
      `<b>Runtime:</b> ${bot.runtime?.state || '—'}${bot.runtime?.pid ? ` · pid ${bot.runtime.pid}` : ''}`,
      `<b>Uptime:</b> ${uptime}`,
      `<b>Restarts:</b> ${bot.runtime?.restarts || 0}`,
      `<b>Entry:</b> <code>${esc(bot.entry || '—')}</code> (${bot.runtimeType || '?'})`,
      `<b>Owner:</b> ${esc(bot.ownerName || '—')}`,
      `<b>Files:</b> ${(bot.files || []).filter((f) => !f.dir).length}`,
      bot.rejectionReason ? `<b>Reason:</b> ${esc(bot.rejectionReason)}` : '',
      bot.runtime?.message ? `\n<i>${esc(bot.runtime.message)}</i>` : '',
    ].filter(Boolean).join('\n');
  }

  async statsText() {
    const bots = db.data.bots;
    const pending = bots.filter((b) => b.status === 'pending').length;
    const approved = bots.filter((b) => b.status === 'approved').length;
    const rejected = bots.filter((b) => b.status === 'rejected').length;
    const running = bots.filter((b) => b.runtime?.state === 'running').length;
    const uptime = formatDuration(Date.now() - (db.data.meta.bootedAt || Date.now()));
    return [
      '<b>Kudasai Hostings</b>',
      '',
      `Pending: <b>${pending}</b>`,
      `Approved: <b>${approved}</b>`,
      `Rejected: <b>${rejected}</b>`,
      `Running right now: <b>${running}</b>`,
      `Users: <b>${db.data.users.length}</b>`,
      `Server uptime: <b>${uptime}</b>`,
    ].join('\n');
  }

  async notifyNewRequest(bot) {
    if (!this.cfg().enabled || !this.cfg().notifyNew || !this.targetChat()) return;
    const reqLines = (bot.requirementsText || '').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#')).length;
    const text = [
      '<b>New hosting request</b>',
      '',
      `<b>${esc(bot.name)}</b> · ${esc(bot.type)} bot`,
      `${esc(bot.ownerName || 'unknown')}${bot.contact ? ` · ${esc(bot.contact)}` : ''}`,
      `${(bot.files || []).filter((f) => !f.dir).length} files · requirements: ${reqLines ? `${reqLines} line(s)` : 'none'}`,
      `<code>${bot.id}</code>`,
      bot.description ? `\n<i>${esc(String(bot.description).slice(0, 350))}</i>` : '',
    ].filter(Boolean).join('\n');

    const keyboard = {
      inline_keyboard: [
        [
          { text: 'Approve', callback_data: `act|approve|${bot.id}` },
          { text: 'Reject', callback_data: `act|reject|${bot.id}` },
        ],
        [
          { text: 'Logs', callback_data: `act|logs|${bot.id}` },
          { text: 'Details', callback_data: `act|status|${bot.id}` },
        ],
      ],
    };
    const { publicUrl } = db.data.settings.site || {};
    if (publicUrl) keyboard.inline_keyboard.push([{ text: 'Open admin panel', url: publicUrl.replace(/\/$/, '') + '/admin.html' }]);

    try {
      const msgs = await this.sendAll(text, { reply_markup: keyboard });
      if (msgs.length) {
        for (const msg of msgs) {
          bot.notifications = (bot.notifications || []).concat({
            channel: 'telegram',
            chatId: msg.chat.id,
            messageId: msg.message_id,
          });
        }
        save();
      }
    } catch (err) {
      console.warn('[telegram] notify failed:', err.message);
    }
  }

  async notifyResolved(bot, action, actor) {
    const label = action === 'approved' ? '<b>Approved</b>' : '<b>Rejected</b>';
    const by = actor?.name || 'admin';
    const text = [
      `${label} · <b>${esc(bot.name)}</b>`,
      `by ${esc(by)} via ${esc(actor?.channel || 'web')}`,
      action === 'approved' ? 'Dependencies are installing — the bot will start automatically.' : `Reason: ${esc(bot.rejectionReason || '—')}`,
      '',
      `<code>${bot.id}</code>`,
    ].join('\n');

    for (const note of bot.notifications || []) {
      if (note.channel !== 'telegram') continue;
      await this.editMessage(note.chatId, note.messageId, text, { reply_markup: { inline_keyboard: [] } });
    }
    if (!(bot.notifications || []).some((n) => n.channel === 'telegram')) {
      await this.sendAll(text).catch(() => {});
    }
  }

  async notifyDeploy(bot, ok, error = '') {
    if (!this.cfg().enabled) return;
    if (ok) {
      await this.sendAll(`<b>${esc(bot.name)}</b> deployed &amp; running.\nPID ${bot.runtime?.pid || '—'} · entry <code>${esc(bot.entry || '')}</code>`).catch(() => {});
    } else {
      await this.sendAll(`<b>Deploy failed</b> for ${esc(bot.name)}\n\n<pre>${esc(String(error).slice(0, 1200))}</pre>\n\nFix the files or requirements, then retry from the panel.`).catch(() => {});
    }
  }

  async test(draft = {}) {
    const token = String(draft.token || '').trim() || this.token();
    if (!token) throw new Error('Add a bot token first.');
    let me;
    try {
      me = await this.api('getMe', {}, 20000, token);
    } catch (err) {
      throw new Error(`Telegram rejected the bot token: ${err.message}`);
    }
    const ids = draft.adminIds !== undefined
      ? String(draft.adminIds || '').split(/[\s,]+/).map((v) => v.trim()).filter(Boolean)
      : this.adminChatIds();
    if (!ids.length) {
      return { me, sent: 0, message: `Connected as @${me.username || me.first_name}, but no admin user IDs are set, so no DM was sent.` };
    }
    let sent = 0;
    for (const id of ids) {
      try {
        const msg = await this.sendTo(
          id,
          `<b>Test from Kudasai Hostings</b>\n\nConnected as @${esc(me.username || me.first_name)}. Buttons, commands and approvals are ready.`,
          {},
          token,
        );
        if (msg) sent += 1;
      } catch (err) {
        if (sent === 0) throw new Error(`${err.message} (has that user started a chat with the bot?)`);
      }
    }
    return { me, sent };
  }
}

export const telegram = new TelegramBridge();

bus.on('request:created', (bot) => {
  telegram.notifyNewRequest(bot).catch(() => {});
});

bus.on('request:resolved', ({ bot, action, actor }) => {
  telegram.notifyResolved(bot, action, actor).catch(() => {});
});

bus.on('bot:deployed', ({ bot, ok, error }) => {
  telegram.notifyDeploy(bot, ok, error).catch(() => {});
});

export function startTelegramIfEnabled() {
  const cfg = db.data.settings.telegram;
  if (cfg?.enabled && cfg?.token) telegram.start();
  else telegram.setStatus('disabled');
}
