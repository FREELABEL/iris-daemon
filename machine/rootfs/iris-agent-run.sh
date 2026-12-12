#!/bin/sh
# Run one command as the agent's OS user (#195839), installed as /usr/local/bin/iris-agent-run.
#
# The engine gets IRIS_AGENT_USER=iris-agent and IRIS_AGENT_RUN=/usr/local/bin/iris-agent-run; its
# shell tool runs every agent command through this (or `sudo -n -u iris-agent` itself):
#   - sudo resets the environment: none of the engine's secrets (IRIS_API_KEY, the engine password)
#   - HOME=/data/agent, umask 007 (files in the shared project folders stay readable by the engine)
#   - setpriv --no-new-privs: nothing the agent runs can gain privileges (sudo included)
# iris-agent cannot read ~/.iris (0700, iris), the engine's /proc/<pid>/environ (another uid), or use
# the daemon's local API (local-peer.js). To stop a command: `iris-agent-run kill -TERM -- -<pgid>`
# (the engine's user cannot signal iris-agent's processes directly; sudo relays TERM/INT/HUP to them).
[ "$#" -gt 0 ] || { echo "usage: iris-agent-run <command> [args...]" >&2; exit 64; }
exec sudo -n -u iris-agent -H -- /usr/bin/setpriv --no-new-privs -- "$@"
