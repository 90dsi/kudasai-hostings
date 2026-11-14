import http from 'node:http';
import { db, saveNow } from './db.js';
import { seedAdmin } from './auth.js';
import app from './app.js';
import * as runner from './runner.js';
import { telegram, startTelegramIfEnabled } from './integrations/telegram.js';
import { discord, startDiscordIfEnabled } from './integrations/discord.js';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

db.data.meta.bootedAt = Date.now();
runner.normalizeOnBoot();

const seeded = seedAdmin();
saveNow();

const server = http.createServer(app);

server.listen(PORT, HOST, () => {
  const url = `http://localhost:${PORT}`;
  console.log('');
  console.log('  +----------------------------------------------+');
  console.log('  |   K U D A S A I   H O S T I N G S            |');
  console.log('  +----------------------------------------------+');
  console.log(`  -  site        ${url}`);
  console.log(`  -  dashboard   ${url}/dashboard.html`);
  console.log(`  -  admin       ${url}/admin.html`);
  if (seeded) {
    console.log('');
    console.log('  +- admin credentials --------------------------');
    console.log(`  |  username: ${seeded.username}`);
    console.log(`  |  email:    ${seeded.email}`);
    console.log(`  |  password: ${seeded.password}`);
    console.log('  |  (admin panel is locked to this account)');
    console.log('  +----------------------------------------------');
  }
  console.log('');

  startTelegramIfEnabled();
  startDiscordIfEnabled();
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Set PORT=3001 (or another port) and try again.`);
    process.exit(1);
  }
  console.error('[server]', err);
});

process.on('uncaughtException', (err) => {
  console.error('[uncaught]', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[unhandled]', err?.message || err);
});

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`\n[${signal}] shutting down…`);
  try { telegram.stop(); } catch { /* ignore */ }
  try { discord.stop(); } catch { /* ignore */ }
  try { await runner.shutdown(); } catch { /* ignore */ }
  try { saveNow(); } catch { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
