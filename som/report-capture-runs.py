#!/usr/bin/env python3
"""#196682 — after each Instagram capture, say what happened per account, so a logged-out or failed
account shows as FAILED in `comms:coverage` instead of looking like nobody wrote.

argv: <start-epoch> <exit-code>. Reads ~/.iris/data/reply-capture.jsonl rows written since start,
and CAPTURE_ACCOUNTS for the accounts that were meant to run. Never fails the capture.
"""
import json, os, sys, socket, pathlib, urllib.request, datetime

home = pathlib.Path.home()
start = float(sys.argv[1]); code = int(sys.argv[2])
wanted = [a.split(":")[0] for a in os.environ.get("CAPTURE_ACCOUNTS", "").split(",") if a.strip()]
seen = {}
log = home / ".iris/data/reply-capture.jsonl"
if log.exists():
    for line in log.read_text().splitlines()[-200:]:
        try:
            r = json.loads(line)
            at = datetime.datetime.fromisoformat(r["at"].replace("Z", "+00:00")).timestamp()
        except Exception:
            continue
        if at >= start - 5:
            seen[r.get("account")] = r

# The capture's own reason per failed account (status + detail), written by capture-replies.spec.ts.
why = {}
flog = home / ".iris/data/reply-capture-failures.jsonl"
if flog.exists():
    for line in flog.read_text().splitlines()[-200:]:
        try:
            r = json.loads(line)
            at = datetime.datetime.fromisoformat(r["at"].replace("Z", "+00:00")).timestamp()
        except Exception:
            continue
        if at >= start - 5:
            why[r.get("account")] = f"{r.get('status')}: {r.get('detail')}"

env = {}
f = home / ".iris/sdk/.env"
if f.exists():
    for line in f.read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1); env[k.strip()] = v.strip().strip('"').strip("'")
tok = os.environ.get("IRIS_API_KEY") or env.get("IRIS_API_KEY")
base = os.environ.get("IRIS_FL_API_URL") or env.get("IRIS_FL_API_URL") or "https://raichu.heyiris.io"

for acct in wanted or list(seen):
    r = seen.get(acct)
    body = {"collector": f"ig-capture:{acct}", "channel": "instagram", "source": f"@{acct}", "node": socket.gethostname(), "every_minutes": 60}
    if r:
        st = r.get("stats") or {}
        body["read"] = int(r.get("read") or 0)
        body["written"] = int(st.get("created") or 0) + int(st.get("new_messages") or 0)
        if st.get("failed"):
            body["error"] = f"{st['failed']} thread(s) failed to record"
    else:
        body["error"] = why.get(acct) or f"no result for @{acct} this run (exit {code}); the capture stopped before reaching it"
    try:
        req = urllib.request.Request(base + "/api/v1/atlas/comms/collector-runs", json.dumps(body).encode(),
                                     {"Content-Type": "application/json", "Accept": "application/json", "Authorization": "Bearer " + (tok or "")})
        urllib.request.urlopen(req, timeout=15)
        print(f"run report: {body['collector']} {'FAILED' if 'error' in body else 'ok'}")
    except Exception as e:
        print(f"run report not sent for {acct} ({type(e).__name__})")
