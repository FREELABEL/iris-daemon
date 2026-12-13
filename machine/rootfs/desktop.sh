#!/bin/bash
# The machine's screen (#196094), started by supervisor.sh only on the desktop image (marker file
# /opt/iris-machine/DESKTOP, written at build time with DESKTOP=1). It gives an agent a real display
# to use desktop apps and a browser on, and gives the owner a way to watch.
#
#   Xvfb :99      the virtual screen (1440x900). DISPLAY=:99 is exported to the engine by the supervisor.
#   fluxbox       a small window manager, so apps get windows that can be focused and moved.
#   x11vnc        the screen as VNC, bound to 127.0.0.1 ONLY. Nothing on this machine listens for the
#                 screen on a public interface: watching goes through the authenticated phone/relay
#                 path, never an open port (the viewer route is the next slice of #196094).
#   websockify    noVNC on 127.0.0.1:6080, for that viewer.
# Each one is restarted if it exits. Logs: ~/.iris/logs/desktop.log
set -uo pipefail
umask 077
H=$HOME
LOG="$H/.iris/logs/desktop.log"
mkdir -p "$H/.iris/logs"
export DISPLAY=:99
GEOM="${IRIS_DESKTOP_GEOMETRY:-1440x900x24}"
log() { echo "[desktop $(date -u +%FT%TZ)] $*" >>"$LOG"; }

keep() { # keep <name> <command...>: run it, and start it again if it exits
  local name=$1; shift
  ( while true; do "$@" >>"$LOG" 2>&1; log "$name exited ($?); restarting in 2s"; sleep 2; done ) &
}

keep xvfb Xvfb :99 -screen 0 "$GEOM" -nolisten tcp -nolisten unix -listen local
for i in $(seq 1 50); do xdpyinfo -display :99 >/dev/null 2>&1 && break; sleep 0.1; done
# Debian's fluxbox style sets an image wallpaper through fbsetbg, which finds no setter here and opens
# an error window over the screen. An overlay is not enough: on a new X server the style is applied
# before it. So fluxbox gets a copy of the style with the wallpaper lines swapped for a flat colour.
FB="$H/.fluxbox"
mkdir -p "$FB"
{ grep -v '^background' /usr/share/fluxbox/styles/Squared_for_Debian/theme.cfg
  printf 'background: flat\nbackground.color: #111318\n'; } >"$FB/iris-style"
grep -q '^session.styleFile:' "$FB/init" 2>/dev/null \
  && sed -i "s|^session.styleFile:.*|session.styleFile: $FB/iris-style|" "$FB/init" \
  || printf 'session.styleFile: %s\n' "$FB/iris-style" >>"$FB/init"
keep fluxbox fluxbox
keep x11vnc x11vnc -display :99 -localhost -rfbport 5900 -forever -shared -nopw -quiet
keep websockify websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900
log "screen :99 up ($GEOM); vnc 127.0.0.1:5900; novnc 127.0.0.1:6080"
wait
