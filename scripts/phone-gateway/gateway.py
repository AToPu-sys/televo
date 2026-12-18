#!/usr/bin/env python3
"""Televo phone verification on this Mac.

Watches the Messages database for incoming "Televo XXXXXXXX" iMessages, reports
the code with the sender's number and answers the sender with a second code to
type into the app. SMS is ignored: its sender can be forged. Needs Full Disk
Access for the app that runs it (Terminal) and permission to control Messages.
"""
import json
import os
import re
import fcntl
import sqlite3
import subprocess
import sys
import time
import urllib.request

DB = os.path.expanduser("~/Library/Messages/chat.db")
CONFIG = os.path.expanduser("~/.config/televo-gateway/env")
CODE = re.compile(rb"Televo\s+([0-9A-Fa-f]{8})(?![0-9A-Za-z])")
APPLE_EPOCH = 978307200
SEEN = os.path.expanduser("~/.config/televo-gateway/seen")
# The number and text are passed as arguments, never pasted into the script.
SEND = [
    "osascript", "-e", "on run argv",
    "-e", 'tell application "Messages" to send (item 2 of argv) to participant (item 1 of argv) '
          "of (1st account whose service type = iMessage)",
    "-e", "end run",
]


def config():
    with open(CONFIG) as f:
        return dict(line.strip().split("=", 1) for line in f if "=" in line)


def recent(db, after_rowid):
    """Incoming messages with a code from the last 15 minutes."""
    since = int((time.time() - 900 - APPLE_EPOCH) * 1_000_000_000)
    rows = db.execute(
        "select m.ROWID, h.id, m.text, m.attributedBody from message m "
        "join handle h on h.ROWID = m.handle_id "
        "where m.is_from_me = 0 and m.service = 'iMessage' and m.ROWID > ? and m.date > ? order by m.ROWID",
        (after_rowid, since),
    )
    for rowid, sender, text, body in rows:
        # Newer macOS keeps the text only inside attributedBody.
        found = CODE.search(text.encode() if text else bytes(body or b""))
        if found:
            yield rowid, sender, found.group(1).decode().upper()


def confirm(cfg, code, sender):
    request = urllib.request.Request(
        cfg["SUPABASE_URL"] + "/rest/v1/rpc/confirm_phone_verification",
        data=json.dumps({"secret": cfg["GATEWAY_SECRET"], "p_code": code, "sender": sender}).encode(),
        headers={"apikey": cfg["SUPABASE_ANON_KEY"], "Content-Type": "application/json",
                 "Authorization": "Bearer " + cfg["SUPABASE_ANON_KEY"]},
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)


def reply(sender, code):
    text = (f"Televo: ваш код {code}. Введите его в приложении. Никому его не сообщайте.\n"
            f"Your code: {code}. Type it in the app. Do not share it.")
    subprocess.run(SEND + [sender, text], check=True, capture_output=True, timeout=60)


def load_seen():
    try:
        with open(SEEN) as f:
            return int(f.read())
    except (OSError, ValueError):
        return 0


def single_instance():
    """Only one gateway at a time, or every code would be answered twice."""
    lock = open(os.path.expanduser("~/.config/televo-gateway/lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        sys.exit("Another gateway is already running.")
    return lock


def main():
    lock = single_instance()  # noqa: F841 (held until the process ends)
    # Keep the Mac awake for as long as this runs.
    subprocess.Popen(["/usr/bin/caffeinate", "-i", "-w", str(os.getpid())])
    cfg = config()
    try:
        db = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
        db.execute("select 1 from message limit 1")
    except sqlite3.Error as error:
        sys.exit(f"No access to Messages ({error}). System Settings → Privacy & Security → "
                 "Full Disk Access → turn on the app that runs this, then run again.")
    # Ask for the permission to send replies now, not on the first code.
    try:
        subprocess.run(["osascript", "-e", 'tell application "Messages" to count of accounts'],
                       check=True, capture_output=True, timeout=120)
    except (subprocess.SubprocessError, OSError):
        sys.exit("Cannot control Messages. System Settings → Privacy & Security → "
                 "Automation → Terminal → turn on Messages, then run again.")
    print("Televo gateway is running. Leave this window open.")
    seen = load_seen()
    while True:
        try:
            for rowid, sender, code in recent(db, seen):
                result = confirm(cfg, code, sender)
                if result.startswith("reply:"):
                    reply(sender, result[6:])
                    result = "reply sent"
                print(time.strftime("%H:%M:%S"), sender[:4] + "…" + sender[-2:], result)
                seen = rowid
                with open(SEEN, "w") as f:
                    f.write(str(seen))
        except Exception as error:  # keep running; the message is retried
            print("error:", type(error).__name__)
        time.sleep(3)


if __name__ == "__main__":
    main()
