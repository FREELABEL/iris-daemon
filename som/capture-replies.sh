#!/usr/bin/env bash
# Standalone Instagram reply capture (#191269).
#
# Read-only: it opens each account's DM inbox, reads every thread it can reach, and writes
# the replies to the CRM. It never sends a message and never runs the outreach batch.
#
# Run it from cron / systemd / a Hive schedule, not from a send run:
#
#   7 * * * *  flock -n /tmp/iris-reply-capture.lock ~/.iris/bridge/som/capture-replies.sh >> ~/.iris/data/reply-capture.log 2>&1
#   Daily email: 45 13 * * *  ~/.iris/bridge/som/reply-digest.sh >> ~/.iris/data/reply-digest.log 2>&1
#
# Configuration (env or ~/.iris/bridge/.env):
#   HEYIRIS_TOKEN        required
#   CAPTURE_ACCOUNTS     optional override, "account:board,...". Unset (the normal case), the accounts
#                        come from the platform: capture-accounts.py (#196684)
#                        (or IG_ACCOUNT + BOARD_ID for one account)
#   CAPTURE_LIMIT        max conversations per account (default 500)
#   CAPTURE_SCROLLS      scroll attempts per account (default 60)
#   IRIS_FL_API_URL      default https://raichu.heyiris.io
#   DRY_RUN=1            match and report, write nothing
set -euo pipefail

cd "$(dirname "$0")"

for env_file in "$HOME/.iris/bridge/.env" "$HOME/.iris/sdk/.env" .env; do
  if [ -f "$env_file" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$env_file"
    set +a
  fi
done

# #196684 — the accounts come from the platform (each SOM campaign's ig_account and board), kept
# when this machine holds the account's saved session. CAPTURE_ACCOUNTS still overrides, for a
# one-off run. Nothing about which accounts exist is written here or in crontab.
if [ -z "${CAPTURE_ACCOUNTS:-}" ] && [ -z "${IG_ACCOUNT:-}" ]; then
  CAPTURE_ACCOUNTS="$(python3 -I "$HOME/.iris/bridge/som/capture-accounts.py")" || { echo "capture-replies: could not find the accounts to capture" >&2; exit 1; }
  if [ -z "$CAPTURE_ACCOUNTS" ]; then echo "capture-replies: no Instagram account with a saved session on this machine"; exit 0; fi
  export CAPTURE_ACCOUNTS
  echo "capture-replies: accounts $CAPTURE_ACCOUNTS"
fi

# The SDK login writes IRIS_API_KEY; the specs read HEYIRIS_TOKEN.
export HEYIRIS_TOKEN="${HEYIRIS_TOKEN:-${IRIS_API_KEY:-}}"

if [ -z "${HEYIRIS_TOKEN:-}" ]; then
  echo "capture-replies: HEYIRIS_TOKEN is not set" >&2
  exit 1
fi

mkdir -p ../test-results

# playwright.config.ts runs headed; a server with no display needs a virtual one.
# Not exec: after the run, each account reports how it went (#196682), so a logged-out account
# shows as FAILED in comms:coverage instead of looking like a quiet inbox.
START=$(date +%s)
set +e
if [ -z "${DISPLAY:-}" ] && command -v xvfb-run >/dev/null 2>&1; then
  xvfb-run -a npx playwright test capture-replies.spec.ts --config playwright.config.ts "${@}"
else
  npx playwright test capture-replies.spec.ts --config playwright.config.ts "${@}"
fi
RC=$?
python3 -I "$HOME/.iris/bridge/som/report-capture-runs.py" "$START" "$RC"

# Comments on our recent posts, same accounts and sessions (#196665). It reports its own runs
# (ig-comments:<account>); a failure here never hides the DM result above.
if [ "${CAPTURE_COMMENTS:-1}" != "0" ] && [ -f capture-comments.spec.ts ]; then
  if [ -z "${DISPLAY:-}" ] && command -v xvfb-run >/dev/null 2>&1; then
    xvfb-run -a npx playwright test capture-comments.spec.ts --config playwright.config.ts || echo "capture-replies: comment capture failed (see ig-comments runs in comms:coverage)" >&2
  else
    npx playwright test capture-comments.spec.ts --config playwright.config.ts || echo "capture-replies: comment capture failed (see ig-comments runs in comms:coverage)" >&2
  fi
fi
exit $RC
