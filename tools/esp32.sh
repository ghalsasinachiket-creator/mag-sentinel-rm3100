#!/usr/bin/env bash
# ============================================================================
#  MAG-SENTINEL RM3100 — ESP32 firmware helper for Ubuntu / Linux (arduino-cli)
#
#  tools/esp32.sh setup                    one time: install arduino-cli (if missing)
#                                          and the ESP32 Arduino core 2.0.17
#  tools/esp32.sh compile [sketch]         compile only
#  tools/esp32.sh upload  [port] [sketch]  compile + upload   (port: auto | /dev/ttyUSB0 ...)
#  tools/esp32.sh monitor [port]           serial monitor @ 115200 (Ctrl+C to quit)
#  tools/esp32.sh ports                    list serial ports
#
#  sketch = esp32_rm3100_tactical (default, the app firmware) | rm3100_serial_test
#           | rm3100_hnguy_verified        (the folders under firmware/)
#  FQBN=esp32:esp32:<board> overrides the board (default: ESP32 Dev Module).
# ============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
FQBN="${FQBN:-esp32:esp32:esp32}"
CORE="esp32:esp32"
CORE_VERSION="${CORE_VERSION:-2.0.17}"   # the core the firmware was checked against
ESP32_INDEX="https://espressif.github.io/arduino-esp32/package_esp32_index.json"
BAUD=115200
DEFAULT_SKETCH="esp32_rm3100_tactical"

say()  { echo "[esp32] $*"; }
fail() { echo "[esp32] ERROR: $*" >&2; exit 1; }

find_cli() {
  if command -v arduino-cli >/dev/null 2>&1; then command -v arduino-cli; return 0; fi
  if [ -x "$HOME/.local/bin/arduino-cli" ]; then echo "$HOME/.local/bin/arduino-cli"; return 0; fi
  return 1
}

need_cli() {
  CLI="$(find_cli)" || fail "arduino-cli is not installed. Run:  tools/esp32.sh setup"
}

need_core() {
  "$CLI" core list 2>/dev/null | grep -q "^${CORE} " ||
    fail "the ESP32 Arduino core is not installed. Run:  tools/esp32.sh setup"
  # On Linux the core's esptool.py runs on the python3 found on PATH and needs pyserial.
  python3 -c "import serial" 2>/dev/null ||
    fail "$(command -v python3) has no 'pyserial' (the ESP32 build needs it). Run:  tools/esp32.sh setup"
}

# Install pyserial for whichever python3 is active (system, conda env or virtualenv).
ensure_pyserial() {
  command -v python3 >/dev/null 2>&1 || fail "python3 not found. Install it with:  sudo apt install python3"
  if python3 -c "import serial" 2>/dev/null; then return 0; fi
  say "Installing pyserial for $(command -v python3) (needed by the ESP32 build tool esptool) ..."
  local user=--user
  [ -n "${CONDA_PREFIX:-}${VIRTUAL_ENV:-}" ] && user=""
  python3 -m pip install $user pyserial ||
    fail "could not install pyserial. Try:  sudo apt install python3-serial"
}

sketch_dir() {
  local name="${1:-$DEFAULT_SKETCH}"
  name="${name%/}"; name="${name##*/}"; name="${name%.ino}"
  local dir="$ROOT/firmware/$name"
  [ -f "$dir/$name.ino" ] || fail "no sketch '$name'. Choose one of: $(ls "$ROOT/firmware" | tr '\n' ' ')"
  echo "$dir"
}

list_ports() { ls /dev/ttyUSB* /dev/ttyACM* 2>/dev/null || true; }

pick_port() {
  local want="${1:-auto}"
  if [ "$want" != "auto" ] && [ -n "$want" ]; then
    [ -e "$want" ] || fail "$want does not exist. Plugged-in ports: $(list_ports | tr '\n' ' ')"
    PORT="$want"
  else
    local ports; ports="$(list_ports)"
    local n; n="$(printf '%s' "$ports" | grep -c . || true)"
    if [ "$n" -eq 0 ]; then
      echo "[esp32] No ESP32 serial port found (/dev/ttyUSB* or /dev/ttyACM*)." >&2
      echo "        - Use a DATA USB cable (many cables are charge-only)." >&2
      if dpkg -s brltty >/dev/null 2>&1; then
        echo "        - brltty is installed: on Ubuntu 22.04 it grabs CH340 USB-serial chips." >&2
        echo "          Unless you use a braille display:  sudo apt remove brltty   (then re-plug)" >&2
      fi
      echo "        - Watch what the kernel says while you plug it in:  sudo dmesg -w" >&2
      exit 1
    fi
    if [ "$n" -gt 1 ]; then
      fail "several serial ports found: $(echo $ports). Pass one, e.g.  tools/esp32.sh upload /dev/ttyUSB0"
    fi
    PORT="$ports"
  fi
  if [ ! -r "$PORT" ] || [ ! -w "$PORT" ]; then
    fail "no permission for $PORT. Run  sudo usermod -aG dialout \$USER  then log out and back in."
  fi
  say "Using port $PORT"
}

cmd_setup() {
  if ! CLI="$(find_cli)"; then
    say "Installing arduino-cli into ~/.local/bin (official Arduino install script) ..."
    mkdir -p "$HOME/.local/bin"
    # The install script reads BINDIR (without it, it installs into ./bin of the current folder).
    # Run it from a temp folder so a stray ./bin can never land in the project.
    (cd "$(mktemp -d)" && curl -fsSL https://raw.githubusercontent.com/arduino/arduino-cli/master/install.sh | BINDIR="$HOME/.local/bin" sh)
    CLI="$HOME/.local/bin/arduino-cli"
    [ -x "$CLI" ] || fail "arduino-cli install failed."
    case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) say "Note: ~/.local/bin is not on PATH in this shell; it will be after you log in again." ;; esac
  fi
  say "arduino-cli: $("$CLI" version | head -1)"
  "$CLI" config init >/dev/null 2>&1 || true            # keeps an existing config
  if ! "$CLI" config dump 2>/dev/null | grep -q "package_esp32_index.json"; then
    "$CLI" config add board_manager.additional_urls "$ESP32_INDEX"
  fi
  say "Updating board index ..."
  "$CLI" core update-index
  say "Installing ${CORE}@${CORE_VERSION} (first time takes a few minutes) ..."
  "$CLI" core install "${CORE}@${CORE_VERSION}"
  ensure_pyserial
  say "Setup done. Next:  tools/esp32.sh upload"
}

cmd_compile() {
  need_cli; need_core
  local dir; dir="$(sketch_dir "${1:-}")"
  say "Compiling $(basename "$dir") for $FQBN ..."
  "$CLI" compile --fqbn "$FQBN" "$dir"
}

cmd_upload() {
  need_cli; need_core
  pick_port "${1:-auto}"
  local dir; dir="$(sketch_dir "${2:-}")"
  say "Compiling + uploading $(basename "$dir") to $PORT ..."
  if ! "$CLI" compile --fqbn "$FQBN" --upload -p "$PORT" "$dir"; then
    echo "[esp32] Upload failed. Common causes:" >&2
    echo "        - The port is busy: click DISCONNECT USB in the app (or close its tab) and close any serial monitor." >&2
    echo "        - Stuck at 'Connecting...': hold the ESP32 BOOT button until the upload starts." >&2
    exit 1
  fi
  say "Upload done. Close any serial monitor, then click ▶ START LIVE SCAN in the app."
}

cmd_monitor() {
  need_cli
  pick_port "${1:-auto}"
  say "Serial monitor @ $BAUD baud. Ctrl+C to quit (the app can't connect while this is open)."
  "$CLI" monitor -p "$PORT" -c "baudrate=$BAUD"
}

cmd_ports() {
  if CLI="$(find_cli)"; then "$CLI" board list; return; fi
  local ports; ports="$(list_ports)"
  if [ -n "$ports" ]; then echo "$ports"; else say "No serial ports found (/dev/ttyUSB*, /dev/ttyACM*). Is the ESP32 plugged in?"; fi
}

case "${1:-help}" in
  setup)   cmd_setup ;;
  compile) cmd_compile "${2:-}" ;;
  upload)  cmd_upload "${2:-auto}" "${3:-}" ;;
  monitor) cmd_monitor "${2:-auto}" ;;
  ports)   cmd_ports ;;
  *)       sed -n '3,14p' "$0" | sed -e 's/^#$//' -e 's/^#  //' ;;
esac
