#!/usr/bin/env python3
"""#196684 — which Instagram accounts this machine captures, found instead of configured.

Every Instagram account with a SOM campaign on the platform (`/api/v1/som/campaigns`: ig_account,
bloq_id), kept only if this machine holds its saved session (instagram-auth-<account>.json next to
this script). Prints CAPTURE_ACCOUNTS ("account:board,..."), and to stderr a note per account it
skips. Board: the active campaign's, else the one most of that account's campaigns use, ties to the
oldest campaign. Exits 1 if the platform can't be asked, so the capture never runs on a guess.
"""
import json, os, sys, pathlib, urllib.request, collections

here = pathlib.Path(__file__).resolve().parent
env = {}
for f in (pathlib.Path.home() / ".iris/sdk/.env", pathlib.Path.home() / ".iris/bridge/.env"):
    if f.exists():
        for line in f.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1); env.setdefault(k.strip(), v.strip().strip('"').strip("'"))
tok = os.environ.get("HEYIRIS_TOKEN") or os.environ.get("IRIS_API_KEY") or env.get("IRIS_API_KEY")
base = os.environ.get("IRIS_FL_API_URL") or env.get("IRIS_FL_API_URL") or "https://raichu.heyiris.io"
try:
    req = urllib.request.Request(base + "/api/v1/som/campaigns", headers={"Authorization": "Bearer " + (tok or ""), "Accept": "application/json"})
    d = json.loads(urllib.request.urlopen(req, timeout=20).read())
    d = d.get("data", d)
    rows = d if isinstance(d, list) else (d.get("campaigns") or [])
except Exception as e:
    print(f"capture-accounts: could not read campaigns ({type(e).__name__})", file=sys.stderr)
    sys.exit(1)

by = collections.defaultdict(list)
for c in rows:
    acct = (c.get("ig_account") or "").strip().lstrip("@")
    if acct and c.get("bloq_id"):
        by[acct].append(c)

out = []
for acct, cs in sorted(by.items()):
    if not (here / f"instagram-auth-{acct}.json").exists():
        print(f"capture-accounts: @{acct} skipped, no saved session on this machine", file=sys.stderr)
        continue
    active = [c for c in cs if c.get("active") or c.get("is_live")]
    if active:
        board = active[0]["bloq_id"]
    else:
        n = collections.Counter(c["bloq_id"] for c in cs)
        top = max(n.values())
        board = min((c for c in cs if n[c["bloq_id"]] == top), key=lambda c: c.get("id") or 0)["bloq_id"]
    out.append(f"{acct}:{board}")
print(",".join(out))
