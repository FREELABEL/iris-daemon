#!/bin/bash
# What the customer asked to have on the machine (#196094): the half that runs as `iris`, started in the
# background by supervisor.sh so the machine is usable while it works. install-root.sh has already made
# /data/tools and /data/linuxbrew (behind /home/linuxbrew), owned by iris. Both are on the volume, so
# this installs once per machine and every later boot only checks.
#
#   IRIS_INSTALL_AGENTS "claude codex"   coding agents, from npm into /data/tools (bin on PATH, and in
#                                        sudo's secure_path so the agent's own commands find them)
#   IRIS_INSTALL_BREW   "jq ripgrep"     Homebrew formulae. Homebrew is cloned into its prefix the first
#                                        time (its documented no-sudo install: the installer wants sudo)
#
# The agents are a fixed list, never an npm name from outside: `iris` is already on every machine, and
# Grok waits for an official CLI. Formula names are checked against a pattern and passed after "--".
# Results: ~/.iris/machine/install.json (with install-root.sh's apt results), ~/.iris/logs/install.log.
set -uo pipefail
# The machine runs under umask 077. Tools installed under it were readable by iris alone, and every
# agent command (iris-agent) got "Permission denied" (found on the first real boot). These folders are
# meant to be run by the agent: 022 here, and anything installed before is opened up at the end.
umask 022
H="${HOME:-/data/home}"
TOOLS="${IRIS_TOOLS:-/data/tools}"
PREFIX="${IRIS_BREW_PREFIX:-/home/linuxbrew/.linuxbrew}"
NPM="${IRIS_NPM:-npm}"
GIT="${IRIS_GIT:-git}"
LOG="$H/.iris/logs/install.log"
OUT="$H/.iris/machine/install.json"
BREW_RE='^[a-z0-9][a-z0-9+._@-]{0,62}(/[a-z0-9][a-z0-9._-]{0,62}){0,2}$'
MAX=40
mkdir -p "$H/.iris/logs" "$H/.iris/machine"
log() { echo "[install $(date -u +%FT%TZ)] $*" >>"$LOG"; }
words() { local v="${1//,/ }" n=0 w; for w in $v; do n=$((n + 1)); [ "$n" -le "$MAX" ] && printf '%s\n' "$w"; done; }

declare -A AGENTS=() BREW=()
agent_package() {
  case "$1" in
    claude) echo "@anthropic-ai/claude-code" ;;
    codex) echo "@openai/codex" ;;
    *) return 1 ;;
  esac
}
agent_bin() { case "$1" in claude) echo claude ;; codex) echo codex ;; esac; }

# ── coding agents ──────────────────────────────────────────────────────────────────────────────
for a in $(words "${IRIS_INSTALL_AGENTS:-}"); do
  if ! pkg="$(agent_package "$a")"; then AGENTS["$a"]="refused: not an agent IRIS installs (claude, codex)"; log "refused agent: $a"; continue; fi
  if [ -x "$TOOLS/bin/$(agent_bin "$a")" ]; then AGENTS["$a"]="ok"; continue; fi
  log "agents: installing $a ($pkg)"
  if timeout 900 "$NPM" install -g --no-fund --no-audit --prefix "$TOOLS" "$pkg" >>"$LOG" 2>&1; then
    AGENTS["$a"]="ok"; log "agents: $a installed"
  else
    AGENTS["$a"]="failed"; log "agents: $a FAILED"
  fi
done

# ── Homebrew ───────────────────────────────────────────────────────────────────────────────────
formulae=()
for f in $(words "${IRIS_INSTALL_BREW:-}"); do
  if [[ "$f" =~ $BREW_RE ]]; then formulae+=("$f"); else BREW["$f"]="refused: not a formula name"; log "refused brew name: $f"; fi
done
if [ "${#formulae[@]}" -gt 0 ]; then
  export HOMEBREW_NO_ANALYTICS=1 HOMEBREW_NO_ENV_HINTS=1 HOMEBREW_NO_AUTO_UPDATE=1
  BREW_BIN="$PREFIX/bin/brew"
  if [ ! -x "$BREW_BIN" ]; then
    log "brew: installing Homebrew into $PREFIX"
    mkdir -p "$PREFIX" 2>>"$LOG"
    if timeout 900 "$GIT" clone --depth 1 https://github.com/Homebrew/brew "$PREFIX/Homebrew" >>"$LOG" 2>&1; then
      mkdir -p "$PREFIX/bin" && ln -sfn ../Homebrew/bin/brew "$BREW_BIN"
    else
      log "brew: Homebrew could not be installed"
    fi
  fi
  if [ -x "$BREW_BIN" ]; then
    for f in "${formulae[@]}"; do
      if "$BREW_BIN" list --formula -- "$f" >/dev/null 2>&1; then BREW["$f"]="ok"; continue; fi
      log "brew: installing $f"
      if timeout 1800 "$BREW_BIN" install --quiet -- "$f" >>"$LOG" 2>&1; then BREW["$f"]="ok"; log "brew: $f installed"
      else BREW["$f"]="failed"; log "brew: $f FAILED"; fi
    done
  else
    for f in "${formulae[@]}"; do BREW["$f"]="failed: Homebrew could not be installed"; done
  fi
fi

# Readable and runnable by the agent's user, never writable by it (the folders stay iris-owned).
for d in "$TOOLS" "$PREFIX"; do [ -d "$d" ] && chmod -R go+rX,go-w "$d" 2>>"$LOG"; done

# ── one status file, apt results included ─────────────────────────────────────────────────────
{ for k in "${!AGENTS[@]}"; do printf 'agents\t%s\t%s\n' "$k" "${AGENTS[$k]}"; done
  for k in "${!BREW[@]}"; do printf 'brew\t%s\t%s\n' "$k" "${BREW[$k]}"; done; } \
  | APT_FILE="$H/.iris/machine/install-apt.json" node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  const o={apt:{},agents:{},brew:{},updated_at:new Date().toISOString()}
  try{o.apt=JSON.parse(require("fs").readFileSync(process.env.APT_FILE,"utf8"))}catch{}
  for(const l of s.split("\n")){const p=l.split("\t");if(p.length>=3)o[p[0]][p[1].slice(0,80)]=p.slice(2).join("\t")}
  process.stdout.write(JSON.stringify(o)+"\n")})' >"$OUT.tmp" && mv -f "$OUT.tmp" "$OUT"
log "done: $(cat "$OUT")"
exit 0
