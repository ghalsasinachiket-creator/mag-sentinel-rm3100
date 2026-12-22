#!/usr/bin/env bash
# ============================================================================
#  MAG-SENTINEL RM3100 — Ubuntu / Linux launcher (same job as LAUNCH_OFFLINE_APP.bat)
#
#  Serves the app/ folder on http://127.0.0.1:8080 (offline, Python 3 only)
#  and opens it in Google Chrome / Chromium / Edge. Web Serial (USB to the
#  ESP32) does NOT work in Firefox.
#
#  Usage:  ./LAUNCH_OFFLINE_APP.sh               start server + open browser
#          ./LAUNCH_OFFLINE_APP.sh --no-browser  start server only
#          PORT=8090 ./LAUNCH_OFFLINE_APP.sh     use another port
#  Keep this terminal open while using the app. Ctrl+C stops the server.
# ============================================================================
set -u

ROOT="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
PORT="${PORT:-8080}"
URL="http://127.0.0.1:${PORT}"
OPEN_BROWSER=1
[ "${1:-}" = "--no-browser" ] && OPEN_BROWSER=0

echo "============================================================================"
echo "  MAG-SENTINEL RM3100 — OFFLINE MAGNETOMETER WORKSTATION (Linux)"
echo "============================================================================"

if ! command -v python3 >/dev/null 2>&1; then
  echo "[ERR] python3 not found. Install it with:  sudo apt install python3"
  exit 1
fi

find_browser() {
  for b in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge microsoft-edge-stable; do
    if command -v "$b" >/dev/null 2>&1; then echo "$b"; return 0; fi
  done
  return 1
}

open_browser() {
  [ "$OPEN_BROWSER" = 1 ] || return 0
  local b
  if ! b="$(find_browser)"; then
    echo "[WARN] No Chrome / Chromium / Edge found. Firefox cannot talk to the ESP32 (no Web Serial)."
    echo "       Install Chrome:  wget -P ~/Downloads https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb"
    echo "                        sudo apt install ~/Downloads/google-chrome-stable_current_amd64.deb"
    echo "       Then open ${URL} in it."
    return 0
  fi
  echo "[OK] Opening ${URL} in ${b} ..."
  # Started from VS Code's snap terminal, these variables point at the snap's own
  # libraries and can crash a normal browser, so they are removed for the browser only.
  env -u GTK_PATH -u GTK_EXE_PREFIX -u GIO_MODULE_DIR -u GDK_PIXBUF_MODULE_FILE \
      -u GDK_PIXBUF_MODULEDIR -u GTK_IM_MODULE_FILE -u GSETTINGS_SCHEMA_DIR -u LOCPATH \
      "$b" "$URL" >/dev/null 2>&1 &
}

port_free() {
  python3 - "$PORT" <<'PY'
import socket, sys
s = socket.socket()
try:
    s.bind(("127.0.0.1", int(sys.argv[1])))
except OSError:
    sys.exit(1)
finally:
    s.close()
PY
}

if ! port_free; then
  if python3 -c "import urllib.request,sys; sys.exit(0 if b'MAG-SENTINEL' in urllib.request.urlopen('${URL}/', timeout=2).read() else 1)" 2>/dev/null; then
    echo "[OK] The workstation is already being served at ${URL} (another terminal)."
    open_browser
    exit 0
  fi
  echo "[ERR] Port ${PORT} is used by another program. Try:  PORT=8090 ./LAUNCH_OFFLINE_APP.sh"
  exit 1
fi

python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$ROOT/app" &
SERVER_PID=$!
trap 'echo; echo "[STOP] Server stopped."; kill "$SERVER_PID" 2>/dev/null; exit 0' INT TERM

for _ in $(seq 1 50); do
  python3 -c "import urllib.request; urllib.request.urlopen('${URL}/', timeout=1)" 2>/dev/null && break
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then echo "[ERR] The web server did not start."; exit 1; fi
  sleep 0.1
done

echo "[OK] Serving $ROOT/app at ${URL}"
echo "     Keep this terminal open while using the app. Press Ctrl+C to stop."
open_browser
wait "$SERVER_PID"
