# MAG-SENTINEL RM3100 — Wiring, Pinout & Offline Setup Guide

## 1. Exact Pinout of Your PNI RM3100 Module (`16 × 15.7 mm`, 8-Pin Breakout)

Hold the green PCB face-up with the **8 solder pads on the right edge**, the **tall vertical black Z-axis coil at top-left**, and the **square metallic pad + white arrow at bottom-left** (matching your diagram):

> **Hardware Note:** The pin spacing on this module is **2.0 mm** (NOT standard 2.54 mm breadboard pitch). Use a 2.0 mm header or solder thin silicone wires directly to the 8 pads.
> **Voltage Warning:** **STRICTLY 3.3V ONLY!** Connecting `5V` or `VIN` will permanently destroy the MagI2C ASIC.

| Pin # (Top → Bottom) | RM3100 Silkscreen / Function | **SPI Mode (RECOMMENDED)** → ESP32 | **I²C Mode (Alternative)** → ESP32 |
| :---: | :--- | :--- | :--- |
| **1 (Top)** | `CS / SA0` | **GPIO 5** (VSPI CS) | **GND** (sets I²C address `0x20`) |
| **2** | `MOSI / SDA` | **GPIO 23** (VSPI MOSI) | **GPIO 21** (I²C SDA) |
| **3** | `MISO / SA1` | **GPIO 19** (VSPI MISO) | **GND** (sets I²C address `0x20`) |
| **4** | `SCK / SCL` | **GPIO 18** (VSPI SCK) | **GPIO 22** (I²C SCL) |
| **5** | `3.3V` | **3V3** (3.3V regulated) | **3V3** (3.3V regulated) |
| **6** | `GND` | **GND** | **GND** |
| **7** | `DRDY` (Data Ready) | **GPIO 4** | **GPIO 4** |
| **8 (Bottom)** | `I2C / SPI` (`I2CEN`) | **GND** *(LOW selects SPI)* | **3V3** *(HIGH selects I²C)* |

### Two-Sensor Array (v4.0)

Two RM3100s share one ESP32. S1 is wired exactly as in the table above. S2 shares every bus line and gets its own select and data-ready pins:

| RM3100 pin | **SPI**: S1 → ESP32 | **SPI**: S2 → ESP32 | **I²C**: S1 → ESP32 | **I²C**: S2 → ESP32 |
| :---: | :--- | :--- | :--- | :--- |
| 1 `CS / SA0` | GPIO 5 | **GPIO 27** | GND (addr `0x20`) | **3V3** (addr `0x21`) |
| 2 `MOSI / SDA` | GPIO 23 | GPIO 23 (shared) | GPIO 21 | GPIO 21 (shared) |
| 3 `MISO / SA1` | GPIO 19 | GPIO 19 (shared) | GND | GND |
| 4 `SCK / SCL` | GPIO 18 | GPIO 18 (shared) | GPIO 22 | GPIO 22 (shared) |
| 5 `3.3V` | 3V3 | 3V3 | 3V3 | 3V3 |
| 6 `GND` | GND | GND | GND | GND |
| 7 `DRDY` | GPIO 4 | **GPIO 26** | GPIO 4 (optional) | GPIO 26 (optional) |
| 8 `I2C / SPI` | GND | GND | 3V3 | 3V3 |

- Both sensors must use the same bus type. The firmware finds them automatically and works with either one alone.
- Mount them on one rigid non-magnetic bar, **axes parallel**, 10–25 cm apart. Set the side and spacing in the app's SETTINGS.
- The ESP32 triggers both sensors at the same moment (single-measurement mode) and sends both results in one JSON line: `{"t":..,"n":..,"cc":400,"g":150.00,"s":[{"rx":..,"ry":..,"rz":..,"hex":".."}, {...}]}`.

### Why SPI Mode Is Recommended for Landmine / UXO Detection
- **Immune to I²C bus lockups** from EMI/vibration in field sweeps.
- Clean burst reads of all 9 measurement bytes (`MX`, `MY`, `MZ`) with software SPI (~80 kHz).
- **I²C Mode** needs no code change: the firmware tries SPI first, then I²C, and uses whichever answers.

### Critical Mechanical Best Practices for High Sensitivity
1. **Keep the RM3100 away from the ESP32 & Battery:** ESP32 RF shields, Li-Po battery tabs, and steel screws are ferromagnetic and will saturate/bias your magnetometer. Mount the RM3100 at the end of a **non-magnetic boom** (PVC, fiberglass, carbon-free wood, or 3D-printed PLA with **nylon screws**) at least **25–40 cm away** from the ESP32 and battery.
2. **Use Twisted-Pair Wires** for `3.3V/GND` and signal lines so power currents don't create false magnetic loops.
3. **Keep Sensor Orientation Steady:** Earth's geomagnetic field is ~45,000 nT (~45 µT). Even a 1° tilt changes individual axes by ~780 nT unless you keep the sensor head level during sweeps (or add an IMU later for tilt compensation).

---

## 2. Flashing the ESP32 Firmware

1. Open `firmware/esp32_rm3100_tactical/esp32_rm3100_tactical.ino` in **Arduino IDE** (v2.x) or **PlatformIO**. In Boards Manager install **esp32 by Espressif Systems, version 2.0.17** (the version this firmware is built and tested with).
2. Select your ESP32 board (e.g., **ESP32 Dev Module**) and the USB COM port.
3. No external RM3100 library is required — the firmware drives the PNI MagI2C registers directly (`REVID=0x22`, `BIST`, `CCX/CCY/CCZ`, single measurements via `POLL=0x70`, 24-bit signed decoding).
4. Click **Upload**.

---

## 3. Running the 100% Offline Desktop App

1. Plug your ESP32 into your PC via USB.
2. Double-click **`LAUNCH_OFFLINE_APP.bat`** (uses built-in Python `http.server` on `127.0.0.1:8080` — zero internet and zero extra packages required).
3. In **Google Chrome** or **Microsoft Edge**, click **`▶ START LIVE SCAN`**, pick your ESP32 COM port, and click Connect.
4. The step bar shows the Built-In Self-Test per sensor (`2. BIST S1✓ S2✓`). **`RUN BIST CHECK`** in SETTINGS repeats it.
5. Hold the sensors in clean air/clear ground and click **`ZERO / TARE`** to lock the ambient geomagnetic baseline of each sensor.

---

### Ubuntu / Linux

The `.bat` launcher is Windows-only. On Ubuntu (tested on 22.04), from the project folder:

| Step | Command |
| :--- | :--- |
| One time: firmware tools (arduino-cli + ESP32 core 2.0.17) | `tools/esp32.sh setup` |
| Compile + upload the firmware (port auto-detected) | `tools/esp32.sh upload` (or `tools/esp32.sh upload /dev/ttyUSB0`) |
| Watch the raw serial output (quit with Ctrl+C before using the app) | `tools/esp32.sh monitor` |
| Start the app server and open Chrome | `./LAUNCH_OFFLINE_APP.sh` |

- Use **Google Chrome** (`.deb` from google.com). Firefox has no Web Serial, and the snap Chromium often cannot see serial ports.
- Your user must be in the `dialout` group (`sudo usermod -aG dialout $USER`, then log in again).
- ESP32 boards with a **CH340** USB chip: Ubuntu 22.04's `brltty` grabs the port. Remove it (`sudo apt remove brltty`) unless you use a braille display.
- In **VS Code** (`code .`), the same actions are under **Terminal → Run Task…**; **Ctrl+Shift+B** compiles the firmware.

## 4. Calibrating Distance, Size & Logging TP / TN / FP / FN

1. **Distance Calibration (v3.2):** ZERO/TARE with the object far away, then hold the *same* object still at a measured distance, enter it in the **TARGET ESTIMATE** card and click **CALIBRATE WITH THIS OBJECT**. Distance then follows the dipole law r = r_cal · ∛(ΔB_cal / ΔB) for that object only. Size, mass, shape and metal type are not estimated: a single magnetometer reading cannot separate them from distance.
2. **TP / TN / FP / FN Validation:** During field tests over known buried targets and empty control lanes, click **`✓ VERIFY: METAL PRESENT`** or **`✕ VERIFY: EMPTY / CLUTTER`** to populate the live 2×2 Confusion Matrix (`TP`, `TN`, `FP`, `FN`), Accuracy, Precision, Recall ($P_d$), F1-Score, FPR, FNR, and export the report as CSV.

---

## 5. Physics Reality Check & Future Multi-Sensor Fusion (EMI + GPR)

- **What PNI RM3100 Excels At:** Ultra-sensitive (~6.7 nT/LSB at `CC=400`, ~15 nT noise floor) detection of **ferromagnetic** objects (carbon steel, cast iron, hardened steel UXO casings, anti-personnel mine firing pins/springs, ferritic alloys) at greater depths than basic induction coils, immune to wet/saline soil conductivity.
- **What Requires Your Future EMI & GPR Sensors:** Pure **non-ferrous metals** (aluminum, copper, brass, lead) have near-zero magnetic susceptibility and produce almost no passive magnetometer signal; **plastic-cased / minimum-metal mines** require **Ground Penetrating Radar (GPR)** + **Pulse-Induction EMI** fused with this magnetometer.
- **Safety Disclaimer:** This software & firmware are designed for research, prototyping, and engineering validation. Never rely on an uncertified prototype for live landmine or UXO clearance.
