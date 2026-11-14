import { EventEmitter } from 'node:events';

/**
 * Central nervous system. Integrations subscribe here so the core never needs
 * to import Telegram/Discord code (keeps module graph acyclic).
 *
 * Events:
 *  - request:created  { bot }
 *  - request:resolved { bot, action, actor }
 *  - bot:runtime      { bot, state, message }
 */
export const bus = new EventEmitter();
bus.setMaxListeners(50);
