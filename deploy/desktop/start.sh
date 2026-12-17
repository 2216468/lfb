#!/bin/sh
# Starts the desktop services in the background, restarting any that exit, then runs
# LFB in the foreground. Used by Dockerfile.desktop.
#   LFB_DESKTOP_GEOMETRY   starting screen size (default 1280x800; the browser tab
#                          resizes it to fit once connected)
#   LFB_DESKTOP_AUTOSTART  program to open when the desktop starts (default firefox-esr,
#                          set to "none" to open nothing and save memory)
set -eu
export DISPLAY="${DISPLAY:-:1}"
N="${DISPLAY#:}"
GEOMETRY="${LFB_DESKTOP_GEOMETRY:-1280x800}"
AUTOSTART="${LFB_DESKTOP_AUTOSTART:-firefox-esr}"

# Virtual screen + VNC server. No VNC password: it only listens on 127.0.0.1 inside
# the container, and LFB checks the sign-in in front of it.
(
  while true; do
    rm -f "/tmp/.X$N-lock" "/tmp/.X11-unix/X$N"
    Xvnc "$DISPLAY" -geometry "$GEOMETRY" -depth 24 -localhost -rfbport 5900 \
      -SecurityTypes None -AlwaysShared -AcceptSetDesktopSize -nolisten tcp || true
    sleep 2
  done
) &

i=0
while [ ! -S "/tmp/.X11-unix/X$N" ] && [ $i -lt 50 ]; do sleep 0.2; i=$((i + 1)); done

( while true; do fluxbox >/dev/null 2>&1 || true; sleep 2; done ) &
( sleep 3; fbsetroot -solid '#1b2230' >/dev/null 2>&1 || true ) &
( while true; do websockify --web /usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900 >/dev/null 2>&1 || true; sleep 2; done ) &
if [ "$AUTOSTART" != "none" ]; then ( sleep 2; $AUTOSTART >/dev/null 2>&1 ) & fi

exec node /app/server/index.js
