#!/usr/bin/env python3
"""
MAG-SENTINEL RM3100 — Optional Local Python USB Serial Bridge
-------------------------------------------------------------
Use this ONLY if you prefer connecting via Python instead of Chrome/Edge's
built-in direct Web Serial API, OR if you want automatic raw disk logging.

Install once (when online):
    pip install pyserial websockets

Run offline:
    python bridge/serial_bridge.py --port COM5 --baud 115200
(Omit --port to auto-detect the ESP32 USB-UART port.)
"""

import argparse
import asyncio
import json
import sys
import time
from pathlib import Path

try:
    import serial
    import serial.tools.list_ports
    import websockets
except ImportError as exc:
    print(f"[ERR] Missing package: {exc}")
    print("Install with: pip install pyserial websockets")
    print("Or just use LAUNCH_OFFLINE_APP.bat + 'CONNECT ESP32 USB' in Chrome/Edge (zero pip installs!).")
    sys.exit(1)


def find_esp32_port():
    ports = list(serial.tools.list_ports.comports())
    if not ports:
        return None
    for p in ports:
        desc = f"{p.description} {p.manufacturer}".lower()
        if any(k in desc for k in ("cp210", "ch340", "ch910", "ftdi", "silicon labs", "usb-serial", "esp32")):
            return p.device
    return ports[0].device


async def run_bridge(port: str, baud: int, ws_port: int, log_file: str | None):
    print(f"[BRIDGE] Opening {port} @ {baud} baud...")
    ser = serial.Serial(port, baud, timeout=0.05)
    time.sleep(0.5)
    print(f"[BRIDGE] Serial open! Starting WebSocket server on ws://127.0.0.1:{ws_port}")

    clients = set()
    log_fp = open(log_file, "a", encoding="utf-8") if log_file else None
    if log_fp:
        print(f"[BRIDGE] Logging raw telemetry to {log_file}")

    async def ws_handler(websocket):
        clients.add(websocket)
        print(f"[WS] Client connected ({len(clients)} active)")
        try:
            async for msg in websocket:
                cmd = str(msg).strip()
                if cmd:
                    ser.write((cmd + "\n").encode("utf-8"))
                    print(f"[TX] -> {cmd}")
        finally:
            clients.discard(websocket)
            print(f"[WS] Client disconnected ({len(clients)} active)")

    async def serial_reader_task():
        loop = asyncio.get_running_loop()
        while True:
            raw = await loop.run_in_executor(None, ser.readline)
            if not raw:
                await asyncio.sleep(0.002)
                continue
            line = raw.decode("utf-8", errors="ignore").strip()
            if not line:
                continue
            if log_fp:
                log_fp.write(line + "\n")
                log_fp.flush()
            if clients:
                dead = []
                for ws in list(clients):
                    try:
                        await ws.send(line)
                    except Exception:
                        dead.append(ws)
                for ws in dead:
                    clients.discard(ws)

    async with websockets.serve(ws_handler, "127.0.0.1", ws_port):
        await serial_reader_task()


def main():
    parser = argparse.ArgumentParser(description="MAG-SENTINEL RM3100 USB Serial -> WebSocket Bridge")
    parser.add_argument("--port", help="COM port (e.g. COM5). Auto-detected if omitted.")
    parser.add_argument("--baud", type=int, default=115200, help="Baud rate (default: 115200)")
    parser.add_argument("--ws-port", type=int, default=8765, help="WebSocket port (default: 8765)")
    parser.add_argument("--log", default=None, help="Optional file path to record raw JSON telemetry")
    args = parser.parse_args()

    port = args.port or find_esp32_port()
    if not port:
        print("[ERR] No USB serial ports found. Plug in your ESP32 and retry.")
        sys.exit(1)

    try:
        asyncio.run(run_bridge(port, args.baud, args.ws_port, args.log))
    except KeyboardInterrupt:
        print("\n[BRIDGE] Stopped by user.")


if __name__ == "__main__":
    main()
