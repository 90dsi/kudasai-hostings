import { db, saveNow, getBot, addEvent } from './db.js';
import { bus } from './bus.js';
import * as runner from './runner.js';
import { serializeBot } from './util.js';

/**
 * Single source of truth for request resolution.
 *
 * The check + write happen synchronously, so if the web panel, Telegram and
 * Discord all try to accept at the same time, exactly ONE call flips the
 * status from "pending" and the others receive `code: 'locked'`.
 */

function actorLabel(actor) {
  if (!actor) return 'unknown';
  if (typeof actor === 'string') return actor;
  return actor.name || actor.id || actor.channel || 'unknown';
}

export function approveBot(id, actor = { channel: 'web', name: 'admin' }) {
  const bot = getBot(id);
  if (!bot) return { ok: false, code: 'not_found', error: 'Request not found.' };
  if (bot.status !== 'pending') {
    return {
      ok: false,
      code: 'locked',
      error: `Already ${bot.status}${bot.resolvedBy ? ` by ${bot.resolvedBy}` : ''} — nothing else to do.`,
      bot: serializeBot(bot),
    };
  }

  bot.status = 'approved';
  bot.resolvedAt = Date.now();
  bot.resolvedBy = actorLabel(actor);
  bot.resolvedVia = actor.channel || 'web';
  bot.approvedAt = bot.resolvedAt;
  bot.rejectionReason = '';
  bot.runtime.state = 'queued';
  bot.runtime.message = 'Approved — deploy queued.';
  saveNow();

  addEvent({
    type: 'approve',
    botId: bot.id,
    actor: actorLabel(actor),
    message: `${bot.name} approved via ${bot.resolvedVia}`,
  });
  bus.emit('request:resolved', { bot, action: 'approved', actor });

  // Fire and forget — installation might take minutes.
  runner.installAndStart(bot.id, actor).catch(() => { /* recorded on runtime state + logs */ });

  return { ok: true, bot: serializeBot(bot) };
}

export function rejectBot(id, actor = { channel: 'web', name: 'admin' }, reason = '') {
  const bot = getBot(id);
  if (!bot) return { ok: false, code: 'not_found', error: 'Request not found.' };
  if (bot.status !== 'pending') {
    return {
      ok: false,
      code: 'locked',
      error: `Already ${bot.status}${bot.resolvedBy ? ` by ${bot.resolvedBy}` : ''} — nothing else to do.`,
      bot: serializeBot(bot),
    };
  }

  bot.status = 'rejected';
  bot.resolvedAt = Date.now();
  bot.resolvedBy = actorLabel(actor);
  bot.resolvedVia = actor.channel || 'web';
  bot.rejectionReason = String(reason || '').trim().slice(0, 500) || 'No reason provided.';
  bot.runtime.state = 'stopped';
  bot.runtime.message = 'Request rejected.';
  saveNow();

  addEvent({
    type: 'reject',
    botId: bot.id,
    actor: actorLabel(actor),
    message: `${bot.name} rejected via ${bot.resolvedVia}`,
  });
  bus.emit('request:resolved', { bot, action: 'rejected', actor });

  return { ok: true, bot: serializeBot(bot) };
}

export function markInstalledHook() {
  // reserved for future webhooks
}

export function pendingCount() {
  return db.data.bots.filter((b) => b.status === 'pending').length;
}
