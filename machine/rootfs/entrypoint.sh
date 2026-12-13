#!/bin/bash
# IRIS machine entrypoint (#194772). Runs as root for three things only, then drops to `iris`:
#   1. own the volume (Railway mounts volumes root-owned),
#   2. write the customer's credentials from the boot env into 0600 files (never echoed),
#   3. best-effort egress lock (only where the platform grants NET_ADMIN; Railway does not).
# The secrets are then REMOVED from the environment the supervisor and everything it starts
# inherit: they live in ~/.iris files (0600, owned by iris) and in the processes that need them.
set -euo pipefail
umask 077
H=/data/home
M=/opt/iris-machine
log() { echo "[entrypoint $(date -u +%FT%TZ)] $*"; }

# 1. Volume ownership. /data may be a fresh root-owned mount; chown recursively only when the
# home is not ours yet (first boot, or a volume restored as root), so a big volume boots fast.
mkdir -p "$H"
chown 1000:1000 /data "$H" 2>/dev/null || log "WARNING: cannot chown /data (read-only volume?)"
SHARED_MARK=/data/.iris-shared-projects-v1
if [ "$(stat -c %u "$H/.iris" 2>/dev/null || echo 1000)" != "1000" ]; then
  log "fixing ownership of $H (first boot on this volume)"
  chown -R 1000:1000 "$H"
  rm -f "$SHARED_MARK"   # the project folders lost their shared group just now
fi

# Keys out of the agent's reach (#195839). The agent's commands run as `iris-agent` (uid 1001):
#   $H           0711 iris        — iris-agent may pass through to the project folders, not list it
#   $H/.iris     0700 iris        — sign-in, node key, engine password: iris only (files 0600)
#   $H/projects, $H/iris-space  2770 iris:iris-projects — shared, read/write for both, setgid
#   /data/agent  0700 iris-agent  — the agent's own home
chmod 711 "$H"
[ -d "$H/.iris" ] && chmod 700 "$H/.iris"
mkdir -p /data/agent && chown 1001:1001 /data/agent && chmod 700 /data/agent
for d in "$H/projects" "$H/iris-space"; do
  mkdir -p "$d" && chown 1000:1100 "$d" && chmod 2770 "$d"
done
# A volume from before #195839 (or just re-owned above): share what is already in them, once.
if [ ! -f "$SHARED_MARK" ]; then
  log "sharing the project folders with the agent's user (once per volume)"
  for d in "$H/projects" "$H/iris-space"; do
    chgrp -R 1100 "$d" && chmod -R g+rwX "$d" && find "$d" -type d -exec chmod g+s {} +
  done
  touch "$SHARED_MARK"
fi

# How to become `iris` with no capabilities. The bounding set keeps only what sudo needs to switch
# to iris-agent (setuid, setgid, audit_write): iris holds no capability itself, and sudoers lets it
# become iris-agent and nothing else. No `--no-new-privs` here, because it is inherited and would stop
# that one sudo: the supervisor applies no-new-privs to everything it starts except the engine.
# Platforms that refuse the bounding-set change (no CAP_SETPCAP) get the plain uid/gid drop.
if setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-all --bounding-set=-all,+setuid,+setgid,+audit_write true 2>/dev/null; then
  DROP=(setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-all --bounding-set=-all,+setuid,+setgid,+audit_write)
else
  log "note: cannot drop the capability bounding set here; dropping uid/gid only"
  DROP=(setpriv --reuid=1000 --regid=1000 --init-groups)
fi
NNP=(setpriv --no-new-privs)

# 2. Credentials from the boot env (see README: the env contract). Written by iris, as iris,
# so the files are iris-owned 0600 from the first byte. configure.js never prints a value.
"${DROP[@]}" "${NNP[@]}" env HOME="$H" /usr/local/bin/node "$M/configure.js"

# 3. Egress: public internet only, nothing on the host's private networks. Container-local; needs
# NET_ADMIN, which Railway (and most PaaS) do not grant: there the provider's per-project
# isolation is what holds (README: Isolation).
if [ "${IRIS_EGRESS_LOCK:-auto}" != "off" ] && iptables -w -L OUTPUT >/dev/null 2>&1; then
  iptables -w -F OUTPUT
  iptables -w -A OUTPUT -o lo -j ACCEPT
  iptables -w -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 \
             192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4; do
    iptables -w -A OUTPUT -d "$net" -j REJECT
  done
  ip6tables -w -P OUTPUT DROP 2>/dev/null || true
  log "egress locked to public addresses"
else
  log "egress lock not applied (no NET_ADMIN here); relying on the provider's network isolation"
fi

# 4. What the customer asked to have on the machine (#196094: iris hive rent --packages/--brew/--agents).
# The root half only: apt packages, and the iris-owned folders install-user.sh fills. WITHOUT the
# secrets: apt runs other people's maintainer scripts. Never fatal: the machine boots regardless.
if [ -n "${IRIS_INSTALL_APT:-}${IRIS_INSTALL_BREW:-}${IRIS_INSTALL_AGENTS:-}" ]; then
  log "installing what was asked for (log: ~/.iris/logs/install.log)"
  env -u NODE_API_KEY -u IRIS_API_KEY -u IRIS_SDK_TOKEN IRIS_HOME="$H" "$M/install-root.sh" || log "WARNING: install-root.sh failed"
fi

# Drop to iris with the secrets gone from the environment.
exec env -u NODE_API_KEY -u IRIS_API_KEY -u IRIS_SDK_TOKEN HOME="$H" USER=iris LOGNAME=iris \
  "${DROP[@]}" "$M/supervisor.sh"
