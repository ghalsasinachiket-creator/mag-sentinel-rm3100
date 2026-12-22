# MAG-SENTINEL RM3100

Offline magnetometer workstation for buried-ferrous-metal research: **one or two PNI RM3100** magneto-inductive sensors on an **ESP32**, streamed over USB to a browser app that runs entirely offline (Chrome / Edge, Web Serial).

> **Research prototype.** Never rely on it for real landmine or UXO clearance. A magnetometer only sees ferromagnetic metal (steel, iron); aluminium, copper, brass and plastic-cased minimum-metal mines need EMI / GPR sensors.

## What it does

- **Firmware** (`firmware/esp32_rm3100_tactical`, v4.0): finds up to two RM3100s on SPI or I²C automatically, triggers both at the same moment, and sends the untouched register bytes and counts as one JSON line per reading (25 Hz).
- **App** (`app/`): per-sensor pipeline (median filter → hard/soft-iron calibration → zero baseline → threshold + persistence detection), array decision (METAL if either sensor detects, plus which side: LEFT / CENTRE / RIGHT), raw-readings panel with an Earth-field check (IGRF-14) and an S1-vs-S2 agreement check, waveforms, paired bar graphs, per-sensor sweep tracks, physics-based distance / magnetic-moment estimate, TP/TN/FP/FN log with CSV export.
- Still works with a single sensor, with the older v3.2 firmware and with the text diagnostic sketches.

## Quick start — Windows

1. **Download**: *Code → Download ZIP* on this page, then extract it anywhere.
2. **Flash the ESP32** (once, or after firmware changes): in **Arduino IDE 2**, install the board package **esp32 by Espressif Systems, version 2.0.17**, open `firmware/esp32_rm3100_tactical/esp32_rm3100_tactical.ino`, select **ESP32 Dev Module** and your COM port, and click **Upload**. Close the Serial Monitor afterwards.
3. **Run**: double-click **`LAUNCH_OFFLINE_APP.bat`** (uses Python if installed, otherwise a built-in PowerShell server) and keep its window open. Chrome or Edge opens `http://127.0.0.1:8080`.
4. Click **▶ START LIVE SCAN**, pick the ESP32's COM port, keep the sensors still for ~1 s while they zero.

No COM port? Install the CP210x or CH340 USB-to-UART driver for your board.

## Quick start — Ubuntu / Linux

```bash
tools/esp32.sh setup        # once: arduino-cli + ESP32 core 2.0.17 + pyserial
tools/esp32.sh upload       # compile + flash (auto-detects /dev/ttyUSB* / ttyACM*)
./LAUNCH_OFFLINE_APP.sh     # serve the app and open Chrome
```

Use Google Chrome (Firefox has no Web Serial). In VS Code the same actions are under *Terminal → Run Task…*. Details, including `dialout` and `brltty` fixes, are in the setup guides.

## Wiring (summary)

**3.3 V only.** Full pin tables: [`WIRING_AND_SETUP_GUIDE.md`](WIRING_AND_SETUP_GUIDE.md) and [`SETUP_GUIDE_READ_FIRST.txt`](SETUP_GUIDE_READ_FIRST.txt).

| RM3100 pin | SPI: S1 | SPI: S2 | I²C: S1 | I²C: S2 |
| :--- | :--- | :--- | :--- | :--- |
| 1 CS / SA0 | GPIO 5 | GPIO 27 | GND (0x20) | 3V3 (0x21) |
| 2 MOSI / SDA | GPIO 23 | GPIO 23 | GPIO 21 | GPIO 21 |
| 3 MISO / SA1 | GPIO 19 | GPIO 19 | GND | GND |
| 4 SCK / SCL | GPIO 18 | GPIO 18 | GPIO 22 | GPIO 22 |
| 5 3.3 V / 6 GND | 3V3 / GND | 3V3 / GND | 3V3 / GND | 3V3 / GND |
| 7 DRDY | GPIO 4 | GPIO 26 | GPIO 4 (opt.) | GPIO 26 (opt.) |
| 8 I2C / SPI | GND | GND | 3V3 | 3V3 |

Mount both sensors on one rigid non-magnetic bar, axes parallel, 10–25 cm apart, with the ESP32 and battery 25–40 cm away.

## Repository layout

| Path | Contents |
| :--- | :--- |
| `app/` | Offline browser app (HTML/CSS/JS, no build step) |
| `firmware/esp32_rm3100_tactical/` | Main ESP32 firmware (v4.0, 1–2 sensors) |
| `firmware/rm3100_serial_test/`, `firmware/rm3100_hnguy_verified/` | Single-sensor diagnostic sketches for the Serial Monitor |
| `LAUNCH_OFFLINE_APP.bat`, `server_fallback.ps1` | Windows launcher |
| `LAUNCH_OFFLINE_APP.sh`, `tools/esp32.sh`, `.vscode/tasks.json` | Ubuntu launcher, firmware helper and VS Code tasks |
| `bridge/serial_bridge.py` | Optional serial → WebSocket bridge (not used by the app) |

## Status and roadmap

- **Phase 1 (done):** two-sensor firmware and array app. Each sensor still detects on its own, so tilting the bar by ~0.3° can look like a target.
- **Phase 2 (next, needs real sensor data):** gradient detection on S1 − S2 with a joint calibration of the two sensors, which cancels the Earth field and most of the tilt error.
- **Phase 3:** stereo audio towards the target side and a finer left/right position estimate.
