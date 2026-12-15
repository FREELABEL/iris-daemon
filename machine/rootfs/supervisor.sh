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
#
# Keys out of the agent's reach (#195839): the engine is told IRIS_AGENT_USER=iris-agent, so its shell
# tool runs agent commands as that user (see iris-agent-run). Everything here except the engine runs
# with no-new-privs; the engine needs its one sudo (to iris-agent, nothing else, per sudoers).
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
# The CLI (#196152). The daemon and every `iris` command use ~/.iris/bin/iris, and `iris update`
# replaces the file it runs from, so it must be a real file this user owns. The image carries a
# read-only copy; it is copied here when there is none, when there is a symlink (volumes from
# images up to 1.0.9 linked to the root-owned /usr/local/bin/iris, which no update could replace),
# or when the one here is older than the image's. One that updated itself past the image is kept.
SEED_CLI=/opt/iris-machine/cli/iris
seed_cli() {
  local u="$H/.iris/bin/iris" want have=""
  mkdir -p "$H/.iris/bin"
  [ -L "$u" ] && have="a link to $(readlink "$u")"
  want="$("$SEED_CLI" --version 2>/dev/null | tail -1)"
  if [ -f "$u" ] && [ ! -L "$u" ]; then
    have="$("$u" --version 2>/dev/null | tail -1)"
    if [ -n "$have" ] && [ "$(printf '%s\n%s\n' "$want" "$have" | sort -V | tail -1)" = "$have" ]; then
      return 0
    fi
  fi
  if cp -f "$SEED_CLI" "$u.seed.$$" && chmod 755 "$u.seed.$$" && mv -f "$u.seed.$$" "$u"; then
    log "cli: ${have:-none} → $want at ~/.iris/bin/iris (from the image; it updates itself from here)"
  else
    rm -f "$u.seed.$$"; log "WARNING: could not install the CLI at ~/.iris/bin/iris"
  fi
}
seed_cli
# The engine's IRIS provider (the only one enabled), refreshed on every start. Its key is
# {env:IRIS_API_KEY}, set for the engine process only.
cp -f "$M/opencode.json" "$XDG_CONFIG_HOME/opencode/opencode.json"
# On the desktop image the engine also gets the screen tools (#196094): screen-mcp.js, an MCP server
# the engine starts itself. It drives :99 and hands screenshots to the model.
if [ -f "$M/DESKTOP" ]; then
  node -e 'const fs=require("fs"),f=process.argv[1],c=JSON.parse(fs.readFileSync(f,"utf8"));
    c.mcp=Object.assign({},c.mcp,{screen:{type:"local",command:["node","/opt/iris-machine/screen-mcp.js"],environment:{DISPLAY:":99"},enabled:true}});
    fs.writeFileSync(f,JSON.stringify(c,null,2))' "$XDG_CONFIG_HOME/opencode/opencode.json" \
    || log "WARNING: could not add the screen tools to the engine config"
fi

MACHINE_NAME="$(jget "$H/.iris/machine.json" name)"; MACHINE_NAME="${MACHINE_NAME:-iris-machine}"
USER_ID="$(sed -n 's/^IRIS_USER_ID=//p' "$H/.iris/sdk/.env" 2>/dev/null | head -1)"
export NODE_NAME="$MACHINE_NAME"
log "IRIS machine \"$MACHINE_NAME\" starting ($(cat "$M/VERSION.json" 2>/dev/null))"

NNP=(setpriv --no-new-privs)
# The daemon serves its local API to this user only, and syncs the shared space into the shared folder.
export IRIS_DAEMON_LOCAL_UIDS=self IRIS_SPACE_HOME="$H/iris-space"

# Can the engine run commands as iris-agent, and is that user really cut off from the keys? Checked
# once per boot, recorded in ~/.iris/machine/agent-isolation.json. If not, the engine runs as before
# (agent commands as iris) and the log says so loudly: a platform that forbids sudo (container-wide
# no-new-privs) must not leave a customer with a machine whose engine never starts.
AGENT_USER=""
if id iris-agent >/dev/null 2>&1 && \
   /usr/local/bin/iris-agent-run /bin/sh -c 'test "$(id -un)" = iris-agent && test -z "${IRIS_API_KEY:-}${OPENCODE_SERVER_PASSWORD:-}" && ! cat "$0/.iris/sdk/.env" >/dev/null 2>&1 && ! ls "$0" >/dev/null 2>&1 && test -w "$0/projects"' "$H" >/dev/null 2>&1; then
  AGENT_USER=iris-agent
  printf '{"agent_user":"iris-agent","isolated":true,"checked_at":"%s"}\n' "$(date -u +%FT%TZ)" > "$ST/agent-isolation.json"
  log "agent isolation: on (agent commands run as iris-agent)"
else
  printf '{"agent_user":null,"isolated":false,"checked_at":"%s"}\n' "$(date -u +%FT%TZ)" > "$ST/agent-isolation.json"
  log "WARNING: agent isolation OFF — cannot run commands as iris-agent here (sudo blocked?). The agent's shell runs as iris and can read the machine's keys."
fi

sdk_ready() { grep -q '^IRIS_API_KEY=.' "$H/.iris/sdk/.env" 2>/dev/null; }

run_engine() {
  while true; do
    if ! sdk_ready; then log "engine: no IRIS_API_KEY yet (boot env), waiting"; sleep 30; continue; fi
    local pw; pw="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
    local key; key="$(sed -n 's/^IRIS_API_KEY=//p' "$H/.iris/sdk/.env" | head -1)"
    # Secrets go through the environment of this one child (exported builtins), never argv.
    # umask 007: what the engine writes in the shared project folders stays readable by iris-agent;
    # its own data lives under ~/.iris (0700), so that changes nothing for the keys.
    ( cd "$H/projects" && umask 007 && export IRIS_API_KEY="$key" OPENCODE_CLIENT=desktop \
        ${AGENT_USER:+IRIS_AGENT_USER="$AGENT_USER" IRIS_AGENT_RUN=/usr/local/bin/iris-agent-run} \
        OPENCODE_SERVER_USERNAME=opencode OPENCODE_SERVER_PASSWORD="$pw" \
        OPENCODE_SERVER_ALLOWED_HOSTS="127.0.0.1:${ENGINE_PORT},localhost:${ENGINE_PORT}" && \
      exec iris-cli serve --hostname 127.0.0.1 --port "$ENGINE_PORT" ) >>"$H/.iris/logs/engine.log" 2>&1 &
    local pid=$!
    echo "$pid" > "$ST/engine.pid"
    # What IRIS Desktop publishes for local clients (engine_auth.rs): 0600, written atomically.
    printf '{"version":1,"port":%s,"username":"opencode","password":"%s","pid":%s,"data_home":"%s"}\n' \
      "$ENGINE_PORT" "$pw" "$pid" "$XDG_DATA_HOME" > "$H/.iris/desktop-engine.json.tmp"
    mv -f "$H/.iris/desktop-engine.json.tmp" "$H/.iris/desktop-engine.json"
    unset pw key
    log "engine started (pid $pid, 127.0.0.1:${ENGINE_PORT})"
    wait "$pid"; log "engine exited ($?), restarting in 5 s"
    rm -f "$H/.iris/desktop-engine.json" "$ST/engine.pid"
    sleep 5
  done
}

# A clean engine restart on request (#195866): the daemon writes ~/.iris/machine/restart-engine after
# it saved a new machine key to ~/.iris/sdk/.env; the engine reads its key only at start. TERM, and
# run_engine's loop starts it again with the new key (and a new password, as on every start).
watch_engine_restart() {
  while true; do
    if [ -f "$ST/restart-engine" ]; then
      rm -f "$ST/restart-engine"
      local pid; pid="$(cat "$ST/engine.pid" 2>/dev/null)"
      if [ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null; then
        log "engine: restarting for a new machine key (asked by the daemon)"
      else
        log "engine: restart asked, but no engine is running; it starts with the new key"
      fi
    fi
    sleep 5
  done
}

run_daemon() {
  while true; do
    if ! sdk_ready; then log "daemon: waiting for sign-in (boot env)"; sleep 30; continue; fi
    # The daemon reads node_api_key, api_url and pusher_* from ~/.iris/config.json itself, so
    # the node key is in neither its argv nor its environment.
    ( cd "$H/.iris/bridge" && umask 007 && export DAEMON_DATA_DIR="$H/.iris/data" && exec "${NNP[@]}" node daemon.js ) \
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
# Every try re-checks the marker and ~/.iris/phone.json: if phone access is already on (the owner
# turned it on by hand, any name), the job is done, so a failing retry never runs over it (#195880).
# "On" means enabled AND an address. An older CLI that failed to claim its relay name (a DNS
# timeout at first boot) left enabled:true with no url; taking that for on stopped the retries for
# good, and the machine was never phone ready.
phone_on_now() {
  [ "$(jget "$H/.iris/phone.json" enabled)" = "true" ] && [ -n "$(jget "$H/.iris/phone.json" url)" ]
}

# Enabled with no address: a failed turn-on, not the owner's choice. Retried even after the marker.
phone_half_on() {
  [ "$(jget "$H/.iris/phone.json" enabled)" = "true" ] && [ -z "$(jget "$H/.iris/phone.json" url)" ]
}

first_boot_phone() {
  [ "${IRIS_PHONE_ACCESS:-on}" = "off" ] && { log "phone: IRIS_PHONE_ACCESS=off, leaving it off"; return 0; }
  local tries=0 name="${MACHINE_NAME}-phone" out="$ST/phone-try.log" why
  while true; do
    [ -f "$ST/phone-initialized" ] && ! phone_half_on && return 0
    if phone_on_now; then
      date -u +%FT%TZ > "$ST/phone-initialized"; log "phone: already on, first-boot setup done"; return 0
    fi
    if sdk_ready && daemon_up; then
      if "${NNP[@]}" iris hive phone on --yes --name "$name" >"$out" 2>&1; then
        cat "$out" >>"$H/.iris/logs/machine.log"
        date -u +%FT%TZ > "$ST/phone-initialized"; log "phone: on (tunnel $name)"; return 0
      fi
      cat "$out" >>"$H/.iris/logs/machine.log"
      tries=$((tries + 1)); why="$(grep -v '^[[:space:]]*$' "$out" | tail -1)"
      [ "$tries" -le 3 ] && log "phone: turning on failed (try $tries): $why"
      [ "$tries" -eq 10 ] && log "phone: still off after 10 tries. Last reason: $why. Still retrying every 2 min; to turn it on yourself: iris hive phone on"
      [ "$tries" -ge 3 ] && [ -n "$USER_ID" ] && name="${MACHINE_NAME}-u${USER_ID}-phone"
    fi
    sleep $(( tries < 5 ? 20 : 120 ))
  done
}

apply_kit() {
  local n=0
  while [ "$n" -lt 6 ]; do
    if sdk_ready; then
      ( umask 007 && exec "${NNP[@]}" node "$M/kit-apply.js" ) >>"$H/.iris/logs/machine.log" 2>&1; local rc=$?
      tail -1 "$H/.iris/logs/machine.log" | sed 's/^/[machine] /'
      [ "$rc" -eq 0 ] && return 0
      [ "$rc" -eq 1 ] && return 1
    fi
    n=$((n + 1)); sleep 300
  done
}

trap 'kill 0' TERM INT
# The screen (#196094): only on the desktop image. The engine is started after it with DISPLAY set, so
# an agent's desktop and browser tools draw on it.
if [ -f "$M/DESKTOP" ]; then
  "${NNP[@]}" "$M/desktop.sh" &
  export DISPLAY=:99
  # The daemon's own browser lanes draw on that screen too, so the owner watching sees the agent work:
  # browser_agent (agent-browser) headed, on the system Chromium (its --no-sandbox comes from
  # /etc/chromium.d, see chromium-flags), and Playwright lanes headed. On the plain image these stay unset.
  export AGENT_BROWSER_HEADED=1 AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium IRIS_FORCE_HEADED=1
  log "desktop: screen :99 starting (watch through the phone/relay; nothing listens publicly)"
fi
run_engine &
watch_engine_restart &
run_daemon &
# The kit does not wait for phone access (#195880).
first_boot_phone &
apply_kit &
# The rest of what was asked for (#196094): coding agents and Homebrew, as iris, in the background.
if [ -n "${IRIS_INSTALL_BREW:-}${IRIS_INSTALL_AGENTS:-}" ]; then "${NNP[@]}" "$M/install-user.sh" & fi
# Trim the logs so the volume does not grow without bound.
while true; do
  for f in "$H/.iris/logs/"*.log; do
    [ -f "$f" ] && [ "$(stat -c %s "$f")" -gt 20000000 ] && tail -c 5000000 "$f" > "$f.tmp" && mv -f "$f.tmp" "$f"
  done
  sleep 300
done
