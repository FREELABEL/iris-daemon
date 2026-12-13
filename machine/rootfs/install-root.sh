#!/bin/bash
# What the customer asked to have on the machine (#196094, `iris hive rent --packages/--brew/--agents`):
# the half that needs root, run by entrypoint.sh before it drops to `iris`.
#
#   IRIS_INSTALL_APT    "ffmpeg jq"   Debian packages. They live in the container's own filesystem, so a
#                                     redeploy loses them: installed on every boot where one is missing.
#   IRIS_INSTALL_BREW   (any value)   Homebrew is wanted: /home/linuxbrew becomes a link to
#                                     /data/linuxbrew (on the volume, owned by iris), where install-user.sh
#                                     puts it. Homebrew refuses to run as root; nothing of it runs here.
#   IRIS_INSTALL_AGENTS (any value)   /data/tools, owned by iris, where install-user.sh puts the agents.
#
# Every name is checked against a pattern before use, and passed as one argument after "--": the
# platform validates too, but this runs as root. A failure is logged and recorded, never fatal: the
# machine still boots. Results: ~/.iris/machine/install-apt.json, ~/.iris/logs/install.log.
set -uo pipefail
H="${IRIS_HOME:-/data/home}"
DATA="${IRIS_DATA:-/data}"
LINK="${IRIS_BREW_LINK:-/home/linuxbrew}"
APT_GET="${IRIS_APT_GET:-apt-get}"
DPKG_QUERY="${IRIS_DPKG_QUERY:-dpkg-query}"
LOG="$H/.iris/logs/install.log"
OUT="$H/.iris/machine/install-apt.json"
APT_RE='^[a-z0-9][a-z0-9+.-]{0,62}$'
MAX=40
mkdir -p "$H/.iris/logs" "$H/.iris/machine"
# Found on the first real boot: these were left root-owned on a fresh volume, and the engine and the
# daemon (iris) could not write their logs or pid files, so both crashed in a loop. Everything this
# creates in the home goes back to iris, whatever happens below.
trap 'chown 1000:1000 "$H/.iris" "$H/.iris/logs" "$H/.iris/machine" "$LOG" "$OUT" 2>/dev/null; true' EXIT
log() { echo "[install-root $(date -u +%FT%TZ)] $*" >>"$LOG"; }

words() { # words <value>: the space- or comma-separated names, at most $MAX
  local v="${1//,/ }" n=0 w
  for w in $v; do n=$((n + 1)); [ "$n" -le "$MAX" ] && printf '%s\n' "$w"; done
}

# ── apt ────────────────────────────────────────────────────────────────────────────────────────
declare -A RESULT=()
want=()
for p in $(words "${IRIS_INSTALL_APT:-}"); do
  if [[ "$p" =~ $APT_RE ]]; then want+=("$p"); else RESULT["$p"]="refused: not a package name"; log "refused apt name: $p"; fi
done
missing=()
for p in "${want[@]}"; do
  if "$DPKG_QUERY" -W -f='${Status}' "$p" 2>/dev/null | grep -q 'install ok installed'; then RESULT["$p"]="ok"; else missing+=("$p"); fi
done
if [ "${#missing[@]}" -gt 0 ]; then
  log "apt: installing ${missing[*]}"
  if timeout 900 "$APT_GET" update -qq >>"$LOG" 2>&1; then
    for p in "${missing[@]}"; do
      if DEBIAN_FRONTEND=noninteractive timeout 900 "$APT_GET" install -y -qq --no-install-recommends -- "$p" >>"$LOG" 2>&1; then
        RESULT["$p"]="ok"; log "apt: $p installed"
      else
        RESULT["$p"]="failed"; log "apt: $p FAILED"
      fi
    done
  else
    for p in "${missing[@]}"; do RESULT["$p"]="failed: apt-get update failed"; done
    log "apt: update FAILED"
  fi
  rm -rf /var/lib/apt/lists/* 2>/dev/null || true
fi
if [ "${#RESULT[@]}" -gt 0 ]; then
  # A refused name can hold any character: node writes the JSON, never string pasting.
  for k in "${!RESULT[@]}"; do printf '%s\t%s\n' "$k" "${RESULT[$k]}"; done \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o={};for(const l of s.split("\n")){const i=l.indexOf("\t");if(i>0)o[l.slice(0,i).slice(0,80)]=l.slice(i+1)}process.stdout.write(JSON.stringify(o)+"\n")})' >"$OUT"
fi

# ── where install-user.sh puts things, owned by iris and readable by the agent's user ───────────
if [ -n "${IRIS_INSTALL_AGENTS:-}" ]; then
  mkdir -p "$DATA/tools" && chown 1000:1000 "$DATA/tools" && chmod 755 "$DATA/tools"
fi
if [ -n "${IRIS_INSTALL_BREW:-}" ]; then
  mkdir -p "$DATA/linuxbrew" && chown 1000:1000 "$DATA/linuxbrew" && chmod 755 "$DATA/linuxbrew"
  # Homebrew's bottles are built for /home/linuxbrew/.linuxbrew; the link keeps that path and puts the
  # files on the volume, so a redeploy keeps them.
  if [ ! -e "$LINK" ] || [ -L "$LINK" ]; then ln -sfn "$DATA/linuxbrew" "$LINK"; fi
fi
exit 0
