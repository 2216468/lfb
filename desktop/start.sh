#!/bin/sh
# Starts the desktop (Xvnc + Openbox) and serves it to browsers on $PORT.
set -eu

DESKTOP_PASSWORD="${DESKTOP_PASSWORD:-}"
if [ "${#DESKTOP_PASSWORD}" -lt 10 ]; then
  echo "Set DESKTOP_PASSWORD to 10 or more characters." >&2
  exit 1
fi

PORT="${PORT:-10000}"
GEOMETRY="${DESKTOP_SIZE:-1280x720}"
export DISPLAY=:1

# The VNC server only listens inside the container; the password check happens in websockify below.
Xvnc :1 -geometry "$GEOMETRY" -depth 24 -localhost -rfbport 5901 \
  -SecurityTypes None -AlwaysShared -AcceptSetDesktopSize=1 >/tmp/xvnc.log 2>&1 &

i=0
until [ -e /tmp/.X11-unix/X1 ] || [ $i -ge 50 ]; do sleep 0.2; i=$((i + 1)); done

# Restart the desktop session if someone picks "Exit" from the menu.
(while true; do openbox-session >>/tmp/openbox.log 2>&1; sleep 1; done) &

echo "Desktop ready on port $PORT (username: admin)"
exec websockify --web /usr/share/novnc \
  --auth-plugin BasicHTTPAuth --auth-source "admin:$DESKTOP_PASSWORD" --web-auth \
  "0.0.0.0:$PORT" localhost:5901
