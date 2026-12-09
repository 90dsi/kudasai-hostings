/* ============================================================
   Safety scanner
   Runs on every upload, before a submission is accepted.
   Blocks the categories that get hosting accounts terminated:
   credential checkers, carding, miners, spam, port scanners,
   proxies/tunnels and platform self-bots.

   It is a static scan. It cannot prove a bot is harmless, but it
   stops the obvious abuse that gets a host flagged (and it is the
   reason the previous host sent a "network abuse" notice).
   ============================================================ */

import fs from 'node:fs';
import path from 'node:path';

const MAX_FILES = 600;
const MAX_FILE_BYTES = 1_500_000;
const MAX_FINDINGS = 60;

const SKIP_DIRS = new Set(['node_modules', 'venv', '.venv', '.git', '__pycache__', '.cache', 'dist', 'build', '.next']);
const TEXT_EXT = new Set([
  '', '.py', '.pyw', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json',
  '.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1', '.txt', '.md', '.yml', '.yaml',
  '.toml', '.ini', '.cfg', '.conf', '.env', '.example', '.sql', '.lua', '.rb', '.php',
]);

const RULES = [
  {
    id: 'ms-credential-checker',
    severity: 'block',
    title: 'Microsoft credential checker',
    why: 'Logs into Microsoft accounts in bulk using a harvested login form token (PPFT/SFTAG). This is account takeover, not a bot.',
    test: (t) => /login\.live\.com/i.test(t) && /(PPFT|SFTAG|urlPost)/i.test(t) && /(passwd|password)/i.test(t),
    probe: /(PPFT|SFTAG|urlPost)/i,
  },
  {
    id: 'ms-payment-scraper',
    severity: 'block',
    title: 'Payment instrument scraper',
    why: 'Reads stored cards / balances from Microsoft payment endpoints — extracting financial data from accounts you do not own.',
    test: (t) => /paymentinstruments\.mp\.microsoft\.com/i.test(t),
    probe: /paymentinstruments/i,
  },
  {
    id: 'ms-inbox-checker',
    severity: 'block',
    title: 'Mailbox / inbox checker',
    why: 'Logs into mailboxes and searches them for codes or keywords. That is credential access, not bot hosting.',
    test: (t) => /(startupdata\.ashx|search\/api\/v2\/query)/i.test(t) && /outlook\.live\.com/i.test(t) && /authorization/i.test(t),
    probe: /(startupdata\.ashx|search\/api\/v2\/query)/i,
  },
  {
    id: 'xbox-code-harvester',
    severity: 'block',
    title: 'Xbox code harvester',
    why: 'Pulls redeem codes out of account messages. Redeeming codes from accounts you do not own is theft.',
    test: (t) => /xblmessaging\.xboxlive\.com/i.test(t) || /(xbox|microsoft).{0,20}(redeem|gift).{0,20}code/i.test(t) && /for .+ in /i.test(t),
    probe: /xblmessaging|xbl-contract-version/i,
  },
  {
    id: 'crypto-miner',
    severity: 'block',
    title: 'Crypto miner',
    why: 'Mining, pool connections and hashing loops burn the host CPU and are banned everywhere.',
    test: (t) => /(stratum\+(tcp|ssl)|xmrig|minerd|cpuminer|cryptonight|randomx|nicehash)/i.test(t),
    probe: /(stratum\+|xmrig|minerd|cryptonight|randomx|nicehash)/i,
  },
  {
    id: 'mass-mailer',
    severity: 'block',
    title: 'Mass mailer / spam',
    why: 'Sends mail from the server in a loop — the classic "spam" ban.',
    test: (t) => /smtplib/i.test(t) && /(sendmail|send_message)\s*\(/i.test(t) && /(for\s+\w+\s+in\s+|while\s+)/i.test(t),
    probe: /smtplib/i,
  },
  {
    id: 'port-scanner',
    severity: 'block',
    title: 'Port scanner / flood',
    why: 'Connects to many hosts or ports in a loop. Hosts read that as scanning or a flood and terminate the account.',
    test: (t) => (/(nmap|masscan|zmap|portscan)/i.test(t)) || (/connect_ex\s*\(/i.test(t) && /for\s+\w+\s+in\s+range\s*\(/i.test(t)),
    probe: /(nmap|masscan|zmap|connect_ex)/i,
  },
  {
    id: 'proxy-or-tunnel',
    severity: 'block',
    title: 'Proxy / tunnel',
    why: 'VPNs, proxies and tunnels are explicitly forbidden on free hosting and are the fastest route to a network-abuse flag.',
    test: (t) => /(ngrok|cloudflared|localtunnel|serveo\.net|localhost\.run|frpc\.ini)/i.test(t)
      || (/socketserver/i.test(t) && /CONNECT/i.test(t) && /(proxy|tunnel)/i.test(t)),
    probe: /(ngrok|cloudflared|localtunnel|serveo|localhost\.run|frpc)/i,
  },
  {
    id: 'card-checker',
    severity: 'block',
    title: 'Card / BIN checker',
    why: 'Validates stolen card data. Illegal and an instant termination on any platform.',
    test: (t) => /\b(cc_checker|cc_check|card_checker|bin_lookup|cvv_check|carding)\b/i.test(t),
    probe: /\b(cc_checker|cc_check|card_checker|bin_lookup|cvv_check|carding)\b/i,
  },
  {
    id: 'stolen-combo-list',
    severity: 'block',
    title: 'Credential combo list',
    why: 'Ships a list of email:password pairs. That is stolen credential material.',
    test: (t) => /(combolist|combo_list|mail_pass|mail:pass|email:pass)/i.test(t),
    probe: /(combolist|combo_list|mail_pass|mail:pass|email:pass)/i,
  },
  {
    id: 'discord-selfbot',
    severity: 'block',
    title: 'Discord self-bot',
    why: 'Automates a user account instead of a bot account — against Discord ToS and used for mass DMs.',
    test: (t) => /(discord\.py[-_]self|discord-self)/i.test(t),
    probe: /(discord\.py[-_]self|discord-self)/i,
  },
  {
    id: 'userbot',
    severity: 'warn',
    title: 'Telegram user-bot library',
    why: 'telethon / pyrogram automate a personal account. Allowed only if you own the account and follow Telegram ToS.',
    test: (t) => /\b(telethon|pyrogram)\b/i.test(t),
    probe: /\b(telethon|pyrogram)\b/i,
  },
  {
    id: 'proxy-rotation',
    severity: 'warn',
    title: 'Proxy rotation',
    why: 'Rotating proxies are usually there to dodge rate limits or bans. Review the destination hosts.',
    test: (t) => /(proxy_list|rotating proxy|proxies\s*=\s*\[)/i.test(t),
    probe: /(proxy_list|rotating proxy|proxies\s*=\s*\[)/i,
  },
  {
    id: 'obfuscated-exec',
    severity: 'warn',
    title: 'Obfuscated code execution',
    why: 'Decodes and executes a payload at runtime — hides what the bot actually does from review.',
    test: (t) => /(exec|eval)\s*\(\s*(base64|marshal|zlib\.decompress|compile)/i.test(t),
    probe: /(exec|eval)\s*\(\s*(base64|marshal|zlib\.decompress|compile)/i,
  },
  {
    id: 'browser-automation',
    severity: 'warn',
    title: 'Headless browser automation',
    why: 'Selenium / Playwright / Puppeteer eat RAM and are often used for scraping behind logins.',
    test: (t) => /\b(selenium|playwright|puppeteer)\b/i.test(t),
    probe: /\b(selenium|playwright|puppeteer)\b/i,
  },
];

const BLOCKED_PACKAGES = [
  { name: 'discord.py-self', why: 'Discord self-bot library — automates a user account.' },
];

function shouldRead(name) {
  const ext = path.extname(name).toLowerCase();
  if (TEXT_EXT.has(ext)) return true;
  const base = path.basename(name).toLowerCase();
  return base === 'dockerfile' || base === 'procfile' || base === 'makefile';
}

function lineOf(text, re) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (re.test(lines[i])) return i + 1;
  }
  return 0;
}

function walk(root) {
  const out = [];
  const stack = [root];
  while (stack.length && out.length < MAX_FILES) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  return out;
}

export function scanFiles(root, { requirements = '' } = {}) {
  const findings = [];
  const files = walk(root);

  for (const full of files) {
    if (findings.length >= MAX_FINDINGS) break;
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (!shouldRead(full)) continue;
    let text;
    try {
      const st = fs.statSync(full);
      if (st.size > MAX_FILE_BYTES) continue;
      text = fs.readFileSync(full, 'utf8');
      if (text.includes('\u0000')) continue;
    } catch { continue; }

    for (const rule of RULES) {
      if (findings.length >= MAX_FINDINGS) break;
      let hit = false;
      try { hit = rule.test(text); } catch { hit = false; }
      if (!hit) continue;
      if (findings.some((f) => f.rule === rule.id && f.file === rel)) continue;
      findings.push({
        rule: rule.id,
        severity: rule.severity,
        title: rule.title,
        why: rule.why,
        file: rel,
        line: lineOf(text, rule.probe),
      });
    }
  }

  const reqText = String(requirements || '');
  for (const pkg of BLOCKED_PACKAGES) {
    const re = new RegExp(`(^|\\n)\\s*${pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$|=|<|>)`, 'i');
    if (re.test(reqText)) {
      findings.push({
        rule: 'blocked-package',
        severity: 'block',
        title: `Blocked dependency: ${pkg.name}`,
        why: pkg.why,
        file: 'requirements.txt',
        line: lineOf(reqText, new RegExp(pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')),
      });
    }
  }

  const blocked = findings.some((f) => f.severity === 'block');
  return {
    ranAt: Date.now(),
    scanned: files.length,
    blocked,
    findings,
    blocks: findings.filter((f) => f.severity === 'block').length,
    warnings: findings.filter((f) => f.severity === 'warn').length,
  };
}

/** Short human summary used in API errors and admin panels. */
export function scanSummary(scan) {
  if (!scan) return 'not scanned';
  if (!scan.findings?.length) return 'clean';
  return scan.findings.map((f) => `${f.title} (${f.file}${f.line ? `:${f.line}` : ''})`).join('; ');
}
