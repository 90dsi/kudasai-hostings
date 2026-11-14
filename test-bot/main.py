"""
Kudasai Hostings - test bot
===========================

A tiny Telegram echo bot used to test the submit -> approve -> install -> run flow.

Two modes:
  * BOT_TOKEN set   -> long-polls Telegram and replies to messages.
  * BOT_TOKEN empty -> heartbeat mode. It prints a heartbeat every few seconds so
                       you can confirm the deploy, pip install and logs work
                       without needing a real token.

Everything it prints goes to the dashboard console.
"""

from __future__ import annotations

import os
import signal
import sys
import time

try:
    from dotenv import load_dotenv

    load_dotenv()
except Exception:  # dotenv is optional at runtime
    pass

try:
    import requests
except Exception as exc:  # pragma: no cover - only hit if pip install failed
    print(f"[fatal] requests is not installed: {exc}", flush=True)
    print("[fatal] run: pip install -r requirements.txt", flush=True)
    sys.exit(1)

BOT_TOKEN = (os.getenv("BOT_TOKEN") or "").strip()
BOT_NAME = (os.getenv("BOT_NAME") or "kudasai-test-bot").strip()
GREETING = (os.getenv("GREETING") or "hello from Kudasai Hostings").strip()
HEARTBEAT_SECONDS = max(2.0, float(os.getenv("HEARTBEAT_SECONDS") or 10))
STARTED_AT = time.time()
STOPPING = False

API_ROOT = "https://api.telegram.org"


def log(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def uptime() -> str:
    seconds = int(time.time() - STARTED_AT)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    if hours:
        return f"{hours}h {minutes}m {seconds}s"
    if minutes:
        return f"{minutes}m {seconds}s"
    return f"{seconds}s"


def api(method: str, **params):
    """Call the Telegram Bot API. Raises on network / API errors."""
    response = requests.post(
        f"{API_ROOT}/bot{BOT_TOKEN}/{method}",
        json=params,
        timeout=40,
    )
    try:
        data = response.json()
    except ValueError:
        data = None

    if not response.ok or not data or not data.get("ok"):
        detail = (data or {}).get("description") or f"HTTP {response.status_code}"
        raise RuntimeError(detail)
    return data.get("result")


def send(chat_id: int, text: str, reply_to: int | None = None) -> None:
    payload = {"chat_id": chat_id, "text": text, "disable_web_page_preview": True}
    if reply_to:
        payload["reply_to_message_id"] = reply_to
    try:
        api("sendMessage", **payload)
    except Exception as exc:
        log(f"sendMessage to {chat_id} failed: {exc}")


def help_text() -> str:
    return (
        f"{BOT_NAME} is alive.\n\n"
        "commands:\n"
        "/start - say hi\n"
        "/ping - latency check\n"
        "/id - your chat + user id\n"
        "/help - this message\n\n"
        "anything else is echoed back."
    )


def handle_update(update: dict) -> None:
    message = update.get("message") or update.get("edited_message")
    if not message:
        return

    chat_id = message.get("chat", {}).get("id")
    message_id = message.get("message_id")
    user = message.get("from") or {}
    text = str(message.get("text") or "").strip()

    if not chat_id:
        return

    who = user.get("username") or user.get("first_name") or user.get("id")
    log(f"message from {who} in chat {chat_id}: {text[:120]!r}")

    if not text:
        send(chat_id, "I only understand text right now.", message_id)
        return

    command, _, argument = text.partition(" ")
    command = command.split("@")[0].lower()
    argument = argument.strip()

    if command == "/start":
        send(chat_id, f"{GREETING}!\n\n{help_text()}", message_id)
    elif command == "/help":
        send(chat_id, help_text(), message_id)
    elif command == "/ping":
        send(chat_id, f"pong - up {uptime()}", message_id)
    elif command == "/id":
        send(
            chat_id,
            f"chat id: {chat_id}\nuser id: {user.get('id')}\nusername: @{who}",
            message_id,
        )
    elif command == "/echo":
        send(chat_id, argument or "(nothing to echo)", message_id)
    else:
        send(chat_id, text, message_id)


def run_telegram() -> int:
    log(f"{BOT_NAME} starting in Telegram mode")
    log(f"python {sys.version.split()[0]} - cwd {os.getcwd()}")

    try:
        me = api("getMe")
    except Exception as exc:
        log(f"Telegram rejected the bot token: {exc}")
        return 1

    log(f"connected as @{me.get('username') or me.get('first_name')} (id {me.get('id')})")
    log("long polling for messages - press stop in the dashboard to end")

    offset = None
    failures = 0

    while not STOPPING:
        try:
            params = {
                "timeout": 25,
                "allowed_updates": ["message", "edited_message"],
            }
            if offset is not None:
                params["offset"] = offset
            updates = api("getUpdates", **params)
            failures = 0
            for update in updates or []:
                offset = int(update["update_id"]) + 1
                try:
                    handle_update(update)
                except Exception as exc:
                    log(f"update handling failed: {exc}")
        except Exception as exc:
            failures += 1
            log(f"poll failed ({failures}): {exc}")
            wait = min(30, 3 * failures)
            for _ in range(wait):
                if STOPPING:
                    break
                time.sleep(1)

    log("polling stopped")
    return 0


def run_heartbeat() -> int:
    log(f"{BOT_NAME} starting in heartbeat mode")
    log(f"python {sys.version.split()[0]} - cwd {os.getcwd()}")
    log("BOT_TOKEN is not set, so Telegram polling is skipped.")
    log(f"printing a heartbeat every {HEARTBEAT_SECONDS:g}s - stop it from the dashboard.")
    count = 0
    while not STOPPING:
        count += 1
        log(f"heartbeat #{count} - up {uptime()} - requirements installed and process alive")
        deadline = time.time() + HEARTBEAT_SECONDS
        while time.time() < deadline and not STOPPING:
            time.sleep(0.5)
    log("heartbeat stopped")
    return 0


def handle_signal(signum, _frame):
    global STOPPING
    STOPPING = True
    log(f"received signal {signum}, shutting down...")


def main() -> int:
    signal.signal(signal.SIGINT, handle_signal)
    try:
        signal.signal(signal.SIGTERM, handle_signal)
    except (AttributeError, ValueError):
        pass

    log(f"{BOT_NAME} booting - greeting={GREETING!r}")
    if BOT_TOKEN:
        return run_telegram()
    return run_heartbeat()


if __name__ == "__main__":
    sys.exit(main())
