"""Check an IRIS machine from outside, the way the iPhone app reaches it (#194772).

    MACHINE_TOKEN_FILE=~/.iris/some-token MACHINE_USER_ID=5624 MACHINE_NODE=iris-machine-test \
      python3 -I machine/verify.py [--chat]

Lists the account's nodes, asks for a phone token, then calls the machine through the Hive relay:
/global/health, /session, and with --chat one real chat turn (the session is deleted after).
The account token is read from a file (never argv) and no token is printed.
"""
import base64, json, os, sys, time, urllib.error, urllib.request

API = os.environ.get("MACHINE_API_URL", "https://freelabel.net")
tok = open(os.path.expanduser(os.environ["MACHINE_TOKEN_FILE"])).read().strip()
uid = os.environ["MACHINE_USER_ID"]
name = os.environ["MACHINE_NODE"]


def req(url, auth, method="GET", body=None, t=60):
    r = urllib.request.Request(url, method=method, data=(json.dumps(body).encode() if body is not None else None),
                               headers={"Authorization": auth, "Accept": "application/json", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=t) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except Exception as e:  # timeouts, DNS
        return 0, str(e).encode()


ok = True
s, b = req(f"{API}/api/v6/nodes/?user_id={uid}", "Bearer " + tok)
nodes = json.loads(b).get("nodes", []) if s == 200 else []
node = next((n for n in nodes if n.get("name") == name), None)
print("list nodes:", s, "listed" if node else "NOT listed",
      node and {k: node.get(k) for k in ("id", "connection_status", "phone")})
if not node:
    sys.exit(1)
s, b = req(f"{API}/api/v6/nodes/{node['id']}/phone-token?user_id={uid}", "Bearer " + tok, "POST", {})
d = json.loads(b) if s == 200 else {}
print("phone-token:", s, "url=", d.get("url"))
if s != 200:
    print(b[:300].decode(errors="replace"))
    sys.exit(1)
basic = "Basic " + base64.b64encode(f"iris:{d['token']}".encode()).decode()
clean = lambda x: x[:160].decode(errors="replace").replace(d["token"], "<tok>")
for p in ["/global/health", "/session"]:
    s, b = req(d["url"] + p, basic)
    ok &= s == 200
    print(f"GET {p}:", s, clean(b))
s, _ = req(d["url"] + "/global/health", "Basic " + base64.b64encode(b"iris:hp1.bogus").decode())
print("GET /global/health with a bad token:", s)
ok &= s in (401, 403)

if "--chat" in sys.argv:
    s, b = req(d["url"] + "/session", basic, "POST", {"title": "IRIS machine check"})
    print("POST /session:", s)
    sid = json.loads(b)["id"]
    t0 = time.time()
    s, b = req(d["url"] + f"/session/{sid}/message", basic, "POST",
               {"model": {"providerID": "iris", "modelID": "iris-ai"},
                "parts": [{"type": "text", "text": "Reply with exactly: machine ok"}]}, t=240)
    print("POST /session/{id}/message:", s, f"({time.time() - t0:.0f} s)")
    try:
        m = json.loads(b)
        print("  error:", m.get("info", {}).get("error"))
        print("  text:", [p.get("text") for p in m.get("parts", []) if p.get("type") == "text"])
        ok &= s == 200 and any(p.get("type") == "text" and p.get("text") for p in m.get("parts", []))
    except Exception:
        print(b[:400])
        ok = False
    s, _ = req(d["url"] + f"/session/{sid}", basic, "DELETE")
    print("DELETE session:", s)

print("RESULT:", "PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
