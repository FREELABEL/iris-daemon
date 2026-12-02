#!/bin/sh
# Hive relay on Fly (#194957). The certificate for its control host(s) comes from ACME TLS-ALPN-01
# on :443 — no DNS API token anywhere — obtained or renewed BEFORE the relay takes the port.
#
# Failed attempts BACK OFF (1, 5, 15, then 60 min). On 2026-12-02 a 60-second retry, run while DNS
# still pointed at the old relay, hit Let's Encrypt's failed-validation limit and locked issuance out.
#
# A daily check exits the relay when renewal is due (or a control host is missing from the
# certificate); Fly restarts the machine and this script renews on the way back up.
set -u
HOST="${HIVE_RELAY_HOST:?HIVE_RELAY_HOST}"
EXTRA="${HIVE_RELAY_EXTRA_HOSTS:-}"
ACME=/data/acme
CRT="$ACME/certificates/$HOST.crt"
KEY="$ACME/certificates/$HOST.key"
mkdir -p "$ACME" /data/secrets
umask 077
[ -n "${HIVE_RELAY_SECRET:-}" ] || { echo "HIVE_RELAY_SECRET is not set"; exit 1; }
printf '%s' "$HIVE_RELAY_SECRET" > /data/secrets/hive-relay.secret
touch /data/deny.txt

DOMAINS="--domains $HOST"
for h in $(echo "$EXTRA" | tr ',' ' '); do DOMAINS="$DOMAINS --domains $h"; done
lego_tls() { lego --accept-tos --email "${ACME_EMAIL:?set the ACME_EMAIL secret}" --path "$ACME" $DOMAINS --tls --tls.port :443 "$@"; }

# Does the saved certificate name every control host?
covers_all() {
  [ -s "$CRT" ] || return 1
  sans=$(openssl x509 -noout -ext subjectAltName -in "$CRT" 2>/dev/null)
  for h in $HOST $(echo "$EXTRA" | tr ',' ' '); do echo "$sans" | grep -q "DNS:$h" || return 1; done
}

if ! covers_all && [ -s "$CRT" ] && openssl x509 -checkend 86400 -noout -in "$CRT" >/dev/null; then
  # A control host was added. Ask once; if the CA says no, keep serving the names the current
  # certificate has rather than taking the relay down — the daily check asks again.
  lego_tls run || echo "cert: could not add the new control host yet; serving the current certificate"
elif ! covers_all; then
  n=0
  until lego_tls run; do
    n=$((n + 1))
    case $n in 1) wait=60 ;; 2) wait=300 ;; 3) wait=900 ;; *) wait=3600 ;; esac
    echo "cert: issue failed (attempt $n; is DNS for $HOST pointed here?); next try in ${wait}s"
    sleep "$wait"
  done
elif ! openssl x509 -checkend 2592000 -noout -in "$CRT"; then
  lego_tls renew --days 30 || echo "cert: renewal failed; serving the current certificate"
fi
echo "cert: $(openssl x509 -enddate -noout -in "$CRT")"

export HIVE_RELAY_CERT="$CRT" HIVE_RELAY_KEY="$KEY"
export HIVE_RELAY_SECRET_FILE=/data/secrets/hive-relay.secret HIVE_RELAY_DENY_FILE=/data/deny.txt
unset HIVE_RELAY_SECRET
node relay/run.js &
RELAY=$!
( while sleep 86400; do
    openssl x509 -checkend 2592000 -noout -in "$CRT" >/dev/null || { echo "cert: renewal due, restarting"; kill "$RELAY"; }
  done ) &
wait "$RELAY"
exit 1
