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
if [ "$(stat -c %u "$H/.iris" 2>/dev/null || echo 1000)" != "1000" ]; then
  log "fixing ownership of $H (first boot on this volume)"
  chown -R 1000:1000 "$H"
fi
chmod 700 "$H"

# How to become `iris` with no capabilities. Platforms that refuse the bounding-set change (no
# CAP_SETPCAP) get the plain uid/gid drop; as uid 1000 with no file caps it holds none anyway.
if setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-all --bounding-set=-all --no-new-privs true 2>/dev/null; then
  DROP=(setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-all --bounding-set=-all --no-new-privs)
else
  log "note: cannot drop the capability bounding set here; dropping uid/gid only"
  DROP=(setpriv --reuid=1000 --regid=1000 --init-groups --no-new-privs)
fi

# 2. Credentials from the boot env (see README: the env contract). Written by iris, as iris,
# so the files are iris-owned 0600 from the first byte. configure.js never prints a value.
"${DROP[@]}" env HOME="$H" /usr/local/bin/node "$M/configure.js"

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

# Drop to iris with the secrets gone from the environment.
exec env -u NODE_API_KEY -u IRIS_API_KEY -u IRIS_SDK_TOKEN HOME="$H" USER=iris LOGNAME=iris \
  "${DROP[@]}" "$M/supervisor.sh"
