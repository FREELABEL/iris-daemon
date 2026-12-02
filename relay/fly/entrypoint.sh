#!/bin/sh
# Start the Hive relay on Fly.io.
#  1. Its token secret comes from the Fly secret HIVE_RELAY_SECRET (must equal fl-iris-api's) and is
#     written where run.js reads it, 0600. Never printed.
#  2. Its own certificate (relay.t.heyiris.io) comes from Let's Encrypt via lego + Cloudflare DNS-01
#     (Fly secret CF_DNS_API_TOKEN), stored on the volume, renewed every 12 h when < 30 days remain,
#     and picked up by the running relay on SIGHUP without dropping tunnels.
set -eu

ACME_DIR="$HOME/.iris/relay/acme"
CERT="$ACME_DIR/certificates/${HIVE_RELAY_HOST}.crt"
SECRET_FILE="$HOME/.iris/secrets/hive-relay.secret"

mkdir -p "$HOME/.iris/secrets" "$ACME_DIR"
chmod 700 "$HOME/.iris/secrets"

if [ -n "${HIVE_RELAY_SECRET:-}" ]; then
  umask 077
  printf '%s' "$HIVE_RELAY_SECRET" > "$SECRET_FILE"
  umask 022
elif [ ! -s "$SECRET_FILE" ]; then
  echo "relay: HIVE_RELAY_SECRET is not set and no secret is on the volume — tokens from IRIS would not verify. Set it: fly secrets set HIVE_RELAY_SECRET=..." >&2
  exit 1
fi

lego_run() {
  CF_DNS_API_TOKEN="$CF_DNS_API_TOKEN" lego --accept-tos --path "$ACME_DIR" \
    --domains "$HIVE_RELAY_HOST" --dns cloudflare --dns.resolvers 1.1.1.1:53 "$@"
}

if [ ! -s "$CERT" ]; then
  if [ -z "${CF_DNS_API_TOKEN:-}" ]; then
    echo "relay: no certificate for $HIVE_RELAY_HOST on the volume and no CF_DNS_API_TOKEN to get one." >&2
    exit 1
  fi
  echo "relay: requesting a certificate for $HIVE_RELAY_HOST"
  lego_run run
fi

node /app/relay/run.js &
RELAY=$!

# Renewal loop: lego only renews inside 30 days; reload the relay afterwards (it re-reads on SIGHUP).
(
  while sleep 43200; do
    if [ -n "${CF_DNS_API_TOKEN:-}" ] && lego_run renew --days 30; then
      kill -HUP "$RELAY" 2>/dev/null || true
    fi
  done
) &

wait "$RELAY"
