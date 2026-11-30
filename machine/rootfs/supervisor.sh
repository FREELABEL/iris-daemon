#!/bin/bash
# IRIS machine supervisor (#194772), as `iris`. Keeps two things running and does two first-boot
# jobs, from the files configure.js wrote (no secret is in this process's environment):
#   engine   `iris-cli serve`, the sidecar IRIS Desktop runs, password-protected like Desktop,
#            publishing ~/.iris/desktop-engine.json (0600) for local clients and the phone endpoint
#   daemon   this repo's daemon: Hive node + phone endpoint (127.0.0.1:3291) + relay tunnel
#   phone    first boot only: `iris hive phone on`, so the iPhone app can open the machine. If the
#            customer turns it off later it stays off (the daemon restarts the tunnel from
#            ~/.iris/phone.json on every boot while it is on).
#   kit      the starter kit, applied idempotently every boot until it is complete
# Either service is restarted if it exits.
set -uo pipefail
umask 077
H=$HOME
M=/opt/iris-machine
ST="$H/.iris/machine"
mkdir -p "$H/.iris/logs" "$ST" "$H/projects" \
  "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CONFIG_HOME/opencode" "$XDG_CACHE_HOME"

log() { echo "[machine $(date -u +%FT%TZ)] $*"; }
jget() { node -e 'try{const v=require(process.argv[1])[process.argv[2]];if(v!=null)process.stdout.write(String(v))}catch{}' "$1" "$2"; }

# The daemon lives in the image; the CLI and the daemon both expect it at ~/.iris/bridge.
[ -L "$H/.iris/bridge" ] || { rm -rf "$H/.iris/bridge"; ln -s /opt/iris-daemon "$H/.iris/bridge"; }
# The daemon looks for the CLI at ~/.iris/bin/iris; without it, it would re-install the CLI.
mkdir -p "$H/.iris/bin"; [ -e "$H/.iris/bin/iris" ] || ln -s /usr/local/bin/iris "$H/.iris/bin/iris"
# The engine's IRIS provider (the only one enabled), refreshed on every start. Its key is
# {env:IRIS_API_KEY}, set for the engine process only.
cp -f "$M/opencode.json" "$XDG_CONFIG_HOME/opencode/opencode.json"

MACHINE_NAME="$(jget "$H/.iris/machine.json" name)"; MACHINE_NAME="${MACHINE_NAME:-iris-machine}"
USER_ID="$(sed -n 's/^IRIS_USER_ID=//p' "$H/.iris/sdk/.env" 2>/dev/null | head -1)"
export NODE_NAME="$MACHINE_NAME"
log "IRIS machine \"$MACHINE_NAME\" starting ($(cat "$M/VERSION.json" 2>/dev/null))"

sdk_ready() { grep -q '^IRIS_API_KEY=.' "$H/.iris/sdk/.env" 2>/dev/null; }

run_engine() {
  while true; do
    if ! sdk_ready; then log "engine: no IRIS_API_KEY yet (boot env), waiting"; sleep 30; continue; fi
    local pw; pw="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
    local key; key="$(sed -n 's/^IRIS_API_KEY=//p' "$H/.iris/sdk/.env" | head -1)"
    # Secrets go through the environment of this one child (exported builtins), never argv.
    ( cd "$H/projects" && export IRIS_API_KEY="$key" OPENCODE_CLIENT=desktop \
        OPENCODE_SERVER_USERNAME=opencode OPENCODE_SERVER_PASSWORD="$pw" \
        OPENCODE_SERVER_ALLOWED_HOSTS="127.0.0.1:${ENGINE_PORT},localhost:${ENGINE_PORT}" && \
      exec iris-cli serve --hostname 127.0.0.1 --port "$ENGINE_PORT" ) >>"$H/.iris/logs/engine.log" 2>&1 &
    local pid=$!
    # What IRIS Desktop publishes for local clients (engine_auth.rs): 0600, written atomically.
    printf '{"version":1,"port":%s,"username":"opencode","password":"%s","pid":%s,"data_home":"%s"}\n' \
      "$ENGINE_PORT" "$pw" "$pid" "$XDG_DATA_HOME" > "$H/.iris/desktop-engine.json.tmp"
    mv -f "$H/.iris/desktop-engine.json.tmp" "$H/.iris/desktop-engine.json"
    unset pw key
    log "engine started (pid $pid, 127.0.0.1:${ENGINE_PORT})"
    wait "$pid"; log "engine exited ($?), restarting in 5 s"
    rm -f "$H/.iris/desktop-engine.json"
    sleep 5
  done
}

run_daemon() {
  while true; do
    if ! sdk_ready; then log "daemon: waiting for sign-in (boot env)"; sleep 30; continue; fi
    # The daemon reads node_api_key, api_url and pusher_* from ~/.iris/config.json itself, so
    # the node key is in neither its argv nor its environment.
    ( cd "$H/.iris/bridge" && export DAEMON_DATA_DIR="$H/.iris/data" && exec node daemon.js ) \
      >>"$H/.iris/logs/daemon.log" 2>&1 &
    local pid=$!
    log "daemon started (pid $pid)"
    wait "$pid"; log "daemon exited ($?), restarting in 10 s"
    sleep 10
  done
}

daemon_up() { curl -fsS -m 3 "http://127.0.0.1:${A2A_PORT:-3200}/health" >/dev/null 2>&1; }

# First boot: phone access on. The marker means "we turned it on once"; after that the customer
# owns the switch. The tunnel name is <machine>-phone; if that name is taken on the relay, fall
# back to one that includes the account id.
first_boot_phone() {
  [ -f "$ST/phone-initialized" ] && return 0
  [ "${IRIS_PHONE_ACCESS:-on}" = "off" ] && { log "phone: IRIS_PHONE_ACCESS=off, leaving it off"; return 0; }
  local tries=0 name="${MACHINE_NAME}-phone"
  while true; do
    if sdk_ready && daemon_up; then
      if iris hive phone on --yes --name "$name" >>"$H/.iris/logs/machine.log" 2>&1; then
        date -u +%FT%TZ > "$ST/phone-initialized"; log "phone: on (tunnel $name)"; return 0
      fi
      tries=$((tries + 1)); log "phone: turning on failed (try $tries, see ~/.iris/logs/machine.log)"
      [ "$tries" -ge 3 ] && [ -n "$USER_ID" ] && name="${MACHINE_NAME}-u${USER_ID}-phone"
    fi
    sleep $(( tries < 5 ? 20 : 120 ))
  done
}

apply_kit() {
  local n=0
  while [ "$n" -lt 6 ]; do
    if sdk_ready; then
      node "$M/kit-apply.js" >>"$H/.iris/logs/machine.log" 2>&1; local rc=$?
      tail -1 "$H/.iris/logs/machine.log" | sed 's/^/[machine] /'
      [ "$rc" -eq 0 ] && return 0
      [ "$rc" -eq 1 ] && return 1
    fi
    n=$((n + 1)); sleep 300
  done
}

trap 'kill 0' TERM INT
run_engine &
run_daemon &
( first_boot_phone; apply_kit ) &
# Trim the logs so the volume does not grow without bound.
while true; do
  for f in "$H/.iris/logs/"*.log; do
    [ -f "$f" ] && [ "$(stat -c %s "$f")" -gt 20000000 ] && tail -c 5000000 "$f" > "$f.tmp" && mv -f "$f.tmp" "$f"
  done
  sleep 300
done
