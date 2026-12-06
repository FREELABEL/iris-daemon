#!/bin/bash
# Run the IRIS machine image locally the way Railway runs it: one volume at /data, the boot env,
# no extra capabilities (no NET_ADMIN, so no egress lock), no published ports.
#
#   machine/run-local.sh <container-name> <image> <env-file>
#
# The env file holds the boot contract (README) and must be mode 0600: it carries the node key
# and the customer's SDK token. It is read by Docker, never put on a command line.
# No container-wide no-new-privileges: it would stop the engine's one sudo to iris-agent (#195839).
# The entrypoint and supervisor apply no-new-privs to every process except the engine themselves.
set -euo pipefail
name="${1:?container name}"; image="${2:?image}"; envfile="${3:?env file (0600)}"
[ "$(stat -c %a "$envfile" 2>/dev/null || stat -f %Lp "$envfile")" = "600" ] || { echo "$envfile must be mode 600" >&2; exit 1; }
docker volume create "${name}-data" >/dev/null
docker rm -f "$name" >/dev/null 2>&1 || true
docker run -d --name "$name" --hostname "$name" \
  --restart unless-stopped \
  --cpus "${CPUS:-1}" --memory "${MEMORY:-2g}" --memory-swap "${MEMORY:-2g}" --pids-limit 512 \
  --log-opt max-size=10m --log-opt max-file=3 \
  --env-file "$envfile" \
  -v "${name}-data:/data" \
  "$image"
