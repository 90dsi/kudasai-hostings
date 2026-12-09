# Kudasai Hostings

Vibe-coded bot hosting. Users submit their Telegram / Discord bot (files + `requirements.txt` + secrets), an admin reviews it, and on approval the server builds a virtualenv, installs the dependencies and starts the bot. Users get a live dashboard; the admin can approve from the website or a Telegram DM — with a hard guarantee that a request can only be accepted **once**. Discord receives webhook notifications.

```
public/            vibecoded frontend (landing, dashboard, admin)
server/
  index.js         boot + graceful shutdown
  app.js           express wiring, CSP headers
  db.js            JSON store (atomic writes) + paths
  auth.js          scrypt passwords, sessions, CSRF
  runner.js        venv + pip/npm install + process supervisor + logs
  approvals.js     THE approval gate (single source of truth)
  bus.js           internal event bus
  routes/          auth, bots, admin, public endpoints
  security/        upload scanner + egress guard (allow-list, rate limits)
  integrations/    telegram.js (long polling), discord.js (webhook notifier)
storage/           db.json, uploaded bot files, logs, venvs (git-ignored)
```

## Run it

```bash
npm install
npm start
```

- Site: http://localhost:3000
- Dashboard: http://localhost:3000/dashboard.html
- Admin: http://localhost:3000/admin.html

On first boot the owner admin account is created and printed to the console:

```
username: kudasaidxd
email:    kudasaidxd@gmail.com
password: project64
```

The admin panel is locked to this one account. Other users can sign up and use the dashboard, but they never see the admin button and the admin API returns `403` for them. Override the owner account before the first run with env vars:

```powershell
$env:PRIMARY_ADMIN_USERNAME="kudasaidxd"
$env:PRIMARY_ADMIN_EMAIL="kudasaidxd@gmail.com"
$env:PRIMARY_ADMIN_PASSWORD="something-strong"
$env:PORT="3000"
npm start
```

Other users sign up from the landing page. Change the owner password via `POST /api/auth/password` with `{current, next}`.

## How the hosting works

1. A user uploads a zip (or individual files), `requirements.txt` (optional if the zip has one), `.env` secrets, a bot type and a description.
2. The request appears in the admin queue and, if configured, in Telegram DMs and a Discord channel.
3. On **approve** (from the web panel or Telegram):
   - status flips from `pending` to `approved` synchronously — every other rail gets “already approved/rejected”,
   - a per-bot Python venv is created (or `npm install` for Node bots),
   - `pip install -r requirements.txt` runs with the output streamed into the console,
   - the entry file (`main.py` / `bot.py` / `index.js`, auto-detected) starts with the secrets injected,
   - logs stream to the user's dashboard, and Telegram/Discord get the result.
4. Users can start / stop / restart / reinstall from the dashboard; the supervisor auto-restarts crashed bots with a 5s backoff (configurable).

Node bots are detected via `package.json`; everything else uses Python. An admin can override the runtime and entry file in the bot detail modal.

## Telegram setup

1. Talk to **@BotFather**, create a bot, copy the token.
2. In the admin panel → Integrations → Telegram: paste the token, enable, save.
3. Each admin sends `/id` to the bot (or any message, then check the logged ID) and pastes the numeric user ID into **admin user IDs** — comma or space separated.
4. Hit **send test**. Every listed admin should get a DM with a button. New requests arrive the same way with inline **Approve / Reject / Logs / Details** buttons.

There is no chat-ID field: the bot DMs the admin user IDs directly. A user must message the bot once before Telegram allows the bot to DM them.

Commands: `/pending`, `/approve <id>`, `/reject <id> [reason]`, `/status <id>`, `/logs <id> [lines]`, `/bots`, `/stats`, `/startbot`, `/stopbot`, `/restartbot`, `/help`, `/id`.

## Discord setup

Discord is **webhook-only** — no bot token, no slash commands, no gateway.

1. In your Discord server open the channel → **Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL**.
2. Admin panel → Integrations → Discord: paste the URL, enable notifications, save.
3. Hit **send test** — an embed should land in the channel.

Requests, approvals/rejections and deploy results arrive as embeds with an **Open admin panel** button. Approvals themselves happen on the web or in Telegram, and still go through the same single lock.

### The one-accept rule

The web panel and Telegram both call `approveBot` / `rejectBot` in `server/approvals.js`. Those functions check `bot.status === 'pending'` and write the new status in the same synchronous tick (the store is in-process, writes are atomic). There is no await between check and write, so concurrent accept attempts can't both win. The losing attempts return `409 { code: "locked" }`, and their notification messages get edited to show the final state.

## Runtime requirements

- **Node.js 20+** (uses global `fetch`; built for 26)
- **Python 3.10+** for Python bots, with `venv` support
- Windows, Linux or macOS

If Python isn't on `PATH`, set the exact executable path in Admin → Integrations → Runtime.

## Abuse protection (so the host account survives)

A public "run my code" service gets terminated when one user uploads a credential checker or a miner. Four layers stop that:

1. **Static scan on upload** (`server/security/scan.js`) — rejects Microsoft credential checkers, payment scrapers, inbox/code harvesters, combo lists, carders, miners, spam, port scanners, proxies/tunnels and Discord self-bots. Also blocks `discord.py-self` in `requirements.txt`. Findings are stored on the bot and shown in the admin modal.
2. **Human approval** — nothing installs or runs before an admin approves it.
3. **Egress guard** (`server/security/egress.js`) — a forward proxy on `127.0.0.1:8791` that every Python bot is pointed at through `HTTP(S)_PROXY`. It denies private/LAN/loopback destinations, SMTP and database ports, hosts outside the allow-list, and connection floods. Denials are written to the bot console. Python's `requests`, `httpx` and `python-telegram-bot` honour the env vars automatically; Node bots are covered by the scan + review instead.
4. **Limits** — 5 live bots per account, 5 submissions per 30 minutes, 40 MB uploads, 3,000 files per zip.

Default egress allow-list: Telegram, Discord, PyPI, npm, GitHub, OpenAI/Anthropic/Gemini. Add per-bot hosts in the bot modal, or globally in Admin → Integrations → Runtime. The policy users see is at `/terms.html`.

> Free-tier note: on hosts without root, the guard is the strongest control available. If a bot is a Node script, its outbound traffic is not proxied — read those submissions carefully.

## Security notes

- Passwords: scrypt with per-user salt, constant-time compare.
- Sessions: HttpOnly, SameSite=Lax cookies; CSRF token required on all mutating API calls.
- Zip extraction is path-traversal guarded; archives capped at 3,000 files / 250 MB expanded.
- Uploads are never served statically; file previews are owner/admin only and capped.
- The admin panel, approvals and file access are role-checked on the server.
- Bot processes run with the server user's privileges — for production, run the whole thing as an unprivileged user, ideally inside a container/VM.
- Telegram tokens and Discord webhook URLs live in `storage/db.json`; keep that file private.

## Handy env vars

| var | default | meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | bind address |
| `PRIMARY_ADMIN_USERNAME` | `kudasaidxd` | owner account username |
| `PRIMARY_ADMIN_EMAIL` | `kudasaidxd@gmail.com` | owner account email (only this email can open the admin panel) |
| `PRIMARY_ADMIN_PASSWORD` | `project64` | owner account password |

---

Vibecoded with too much caffeine. Ship responsibly. 🌸
