#!/usr/bin/env bash
# CI-only glue for the Linux Electron job: run the harness against a real, unlocked secret
# service. gnome-keyring owns org.freedesktop.secrets inside a private dbus session, and
# XDG_CURRENT_DESKTOP makes Electron pick the gnome-libsecret backend — without it safeStorage
# falls back to basic_text, which the device factor must (and does) refuse, proving nothing.
set -euo pipefail

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-$(mktemp -d /tmp/xdg-runtime-XXXXXX)}"
chmod 700 "$XDG_RUNTIME_DIR"
export XDG_CURRENT_DESKTOP=GNOME

exec dbus-run-session -- sh -c '
  eval "$(echo ci-keyring-password | gnome-keyring-daemon --unlock --components=secrets 2>/dev/null)"
  attempt=0
  until dbus-send --session --print-reply --dest=org.freedesktop.secrets \
      /org/freedesktop/secrets org.freedesktop.DBus.Peer.Ping >/dev/null 2>&1; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 20 ]; then
      echo "org.freedesktop.secrets never came up on the session bus" >&2
      exit 1
    fi
    sleep 0.5
  done
  xvfb-run -a bun run test:electron
'
