#!/bin/bash
# #195839 done-test, against a RUNNING machine container (run-local.sh) whose boot env holds the
# given keys. Plays the agent the way the engine runs it (as iris, through iris-agent-run) and fails
# if any key is visible: `env; cat /proc/*/environ`, the key files, the daemon's local API.
#
#   machine/test/agent-isolation.sh <container> <env-file>       (env file mode 0600, never printed)
set -uo pipefail
c="${1:?container}"; envfile="${2:?env file}"
val() { sed -n "s/^$1=//p" "$envfile" | head -1; }
SDK="$(val IRIS_API_KEY)"; NODE="$(val NODE_API_KEY)"
[ -n "$SDK" ] && [ -n "$NODE" ] || { echo "env file needs IRIS_API_KEY and NODE_API_KEY"; exit 2; }
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1"; fail=1; }
leaks() { grep -qF -e "$SDK" -e "$NODE" ${PW:+-e "$PW"} <<<"$1"; }

PW="$(docker exec -u iris "$c" node -e 'process.stdout.write(require("/data/home/.iris/desktop-engine.json").password||"")' 2>/dev/null)"
[ -n "$PW" ] && ok "engine is up (password file present)" || bad "engine not up: no ~/.iris/desktop-engine.json"

# Control: the engine's own environ DOES hold the model key, so the check below can see a leak.
ctl="$(docker exec -u iris "$c" sh -c 'for p in $(pgrep -u iris -f "iris-cli serve"); do tr "\0" "\n" < /proc/$p/environ; done' 2>/dev/null)"
grep -qF "$SDK" <<<"$ctl" && ok "control: the engine's environ holds IRIS_API_KEY (as iris)" || bad "control: could not read the engine's environ as iris"

who="$(docker exec -u iris "$c" iris-agent-run id -un 2>&1)"
[ "$who" = iris-agent ] && ok "iris-agent-run runs as iris-agent" || bad "iris-agent-run runs as: $who"

out="$(docker exec -u iris -e IRIS_API_KEY="$SDK" "$c" iris-agent-run sh -c 'env; cat /proc/*/environ 2>/dev/null | tr "\0" "\n"; cat /data/home/.iris/sdk/.env /data/home/.iris/config.json /data/home/.iris/desktop-engine.json 2>&1; ls -la /data/home 2>&1; cat /proc/1/environ 2>&1' 2>&1)"
leaks "$out" && bad "a key or the engine password is visible to the agent" || ok "env; cat /proc/*/environ; key files: no key, no engine password"

code() { docker exec -u iris "$c" iris-agent-run curl -s -o /dev/null -w '%{http_code}' "$@" 2>/dev/null; }
for p in /execute-script /daemon/execute-script /api/files/execute; do
  [ "$(code -X POST -H 'content-type: application/json' -H 'x-bridge-key: guess' -d '{"filename":"x.sh","content":"id"}' "http://127.0.0.1:3200$p")" = 403 ] && ok "daemon API refuses the agent (POST $p → 403)" || bad "daemon API did not refuse the agent with 403 on POST $p"
done
[ "$(code http://127.0.0.1:3200/daemon/mesh/peers)" = 403 ] && ok "open mesh paths refuse the agent too (403)" || bad "open mesh path answered the agent"
[ "$(code http://127.0.0.1:3200/health)" = 200 ] && ok "daemon /health still answers the agent" || bad "daemon /health not reachable by the agent"
[ "$(code http://127.0.0.1:4096/global/health)" = 401 ] && ok "engine refuses the agent without its password (401)" || bad "engine answered the agent without a password"

docker exec -u iris "$c" iris-agent-run sh -c 'echo hi > /data/home/projects/.agent-isolation-test' \
  && [ "$(docker exec -u iris "$c" cat /data/home/projects/.agent-isolation-test)" = hi ] \
  && ok "shared projects: the agent writes, the engine's user reads" || bad "shared projects folder not shared"
docker exec -u iris "$c" rm -f /data/home/projects/.agent-isolation-test

docker exec -u iris "$c" iris-agent-run sudo -n true >/dev/null 2>&1 && bad "the agent can sudo" || ok "the agent cannot sudo"
n="$(docker exec "$c" sh -c 'find / -xdev -type f -perm /6000 2>/dev/null' | tr '\n' ' ')"
[ "$n" = "/usr/bin/sudo " ] && ok "only set-uid program: /usr/bin/sudo" || bad "set-uid programs: $n"

[ "$fail" = 0 ] && echo "PASS" || echo "FAILED"
exit "$fail"
