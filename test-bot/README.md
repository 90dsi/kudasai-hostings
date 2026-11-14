# Kudasai test bot

A tiny bot for testing the full hosting pipeline: submit -> approve -> `pip install` -> run -> logs -> start/stop/restart.

Token included in `.env`: bot **@niggaaasbot** (name: *kudasai bot testing*). The zip ships with the token in `.env`, so it works as-is.

## What it does

| Mode | When | Behaviour |
| --- | --- | --- |
| **Telegram** | `BOT_TOKEN` is set | Long-polls Telegram, replies to any message, and supports `/start`, `/help`, `/ping`, `/id`, `/echo`. |
| **Heartbeat** | `BOT_TOKEN` is empty | Prints `heartbeat #N` every 10s so you can verify install + runtime without a token. |

## Upload it

Use `test-bot.zip` (in the project root). Its files sit at the archive root, and it includes `.env`, so the harness picks up the token automatically. The entry point is auto-detected.

Or upload the files from this folder individually:

- `main.py` (auto-detected entry point)
- `requirements.txt`
- `.env`

Requirements are also detected from the zip, and you can paste them into the form if you upload individual files.

## Secrets

The form's **secrets /.env** box can be left empty when uploading the zip (the included `.env` is read automatically). To paste them manually:

```env
BOT_TOKEN=
BOT_NAME=kudasai-test-bot
GREETING=hello from Kudasai Hostings
HEARTBEAT_SECONDS=10
```

- Clear `BOT_TOKEN` to switch to heartbeat mode.
- `HEARTBEAT_SECONDS` only affects heartbeat mode.

After approval the console should show:

```
[kudasai-test-bot] booting
[kudasai-test-bot] starting in Telegram mode
[kudasai-test-bot] connected as @niggaaasbot (id 9209972337)
[kudasai-test-bot] long polling for messages - press stop in the dashboard to end
```

Then message **@niggaaasbot** on Telegram; it echoes anything you send and answers `/start`, `/help`, `/ping`, `/id`, `/echo`.

## Run locally

```powershell
cd test-bot
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
.\.venv\Scripts\python main.py
```

On Linux/macOS use `.venv/bin/pip` and `.venv/bin/python`.

## Expected pipeline

1. Submit the zip with type **Telegram** (or other) and a short description.
2. Open the request in the admin panel, review the files, download them if you want, then approve or reject.
3. Or approve / reject straight from the Telegram DM buttons (set **admin user IDs** first: DM the bot `/id`).
4. Watch `pip install -r requirements.txt` stream in the console.
5. Message the bot to confirm it is live; use **stop / restart** to test the runner.
