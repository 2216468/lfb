# A small Linux desktop you open in a browser tab (noVNC). Nothing to install on any device.
# Deployed as the "lfb-desktop" service in ../render.yaml.
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tigervnc-standalone-server openbox tint2 xterm pcmanfm x11-xserver-utils \
      novnc python3-websockify firefox-esr \
      fonts-dejavu-core dbus-x11 procps ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Opening the site goes straight to the desktop.
RUN printf '%s\n' '<!DOCTYPE html><meta charset="utf-8"><title>Desktop</title>' \
      '<meta http-equiv="refresh" content="0; url=vnc.html?autoconnect=1&amp;resize=remote&amp;reconnect=1&amp;reconnect_delay=3000">' \
      > /usr/share/novnc/index.html

# Firefox settings that keep memory low (the free plan has 512 MB).
COPY firefox-lowmem.js /usr/lib/firefox-esr/defaults/pref/lowmem.js

RUN useradd -m -s /bin/bash user
COPY --chown=user:user openbox-autostart /home/user/.config/openbox/autostart
COPY start.sh /usr/local/bin/start-desktop
RUN chmod 755 /usr/local/bin/start-desktop

USER user
WORKDIR /home/user
CMD ["start-desktop"]
