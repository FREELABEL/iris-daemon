#!/bin/sh
# /usr/local/bin/iris on an IRIS machine (#196152). Not the CLI: a pointer to it.
#
# The CLI lives at ~/.iris/bin/iris of the user `iris`, a real file that user owns, so `iris update`
# can replace it in place (the supervisor seeds it from the image on every boot). Up to machine
# image 1.0.9 the CLI was here, root-owned, and every `iris update` on a rented machine failed:
#   iris upgrade failed: EACCES: permission denied, mkdtemp '/usr/local/bin/.iris2-update-…'
#
# Anyone who still calls /usr/local/bin/iris gets the user's CLI when they can read it, and the
# image's copy otherwise (the agent's user `iris-agent` cannot enter ~/.iris, by design: #195839).
# A symlink there is never followed: on a volume from an older image it points back at this file.
u=/data/home/.iris/bin/iris
if [ -f "$u" ] && [ ! -L "$u" ] && [ -x "$u" ]; then exec "$u" "$@"; fi
exec /opt/iris-machine/cli/iris "$@"
