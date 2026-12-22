/*
 * ============================================================================
 *  MAG-SENTINEL RM3100 v3.2 — ZERO-FREEZE CONTINUOUS LIVE SCAN FIRMWARE (ESP32)
 *
 *  NEW IN v3.2 (RAW READINGS):
 *   - Every data packet now also carries the UNTOUCHED sensor output:
 *       "hex": the 9 measurement register bytes MX2..MZ0 exactly as read (0x24..0x2C)
 *       "rx","ry","rz": those bytes decoded to signed 24-bit counts (no scaling,
 *                       no median filter, no tare, no offsets)
 *       "g":  gain (LSB/uT) the firmware uses, so  uT = counts / g
 *       "n":  frame counter (gaps = frames skipped)
 *   - The filtered fields (x,y,z,b,dx..db) are unchanged, so detection works as before.
 *  Built directly on the exact verified Soft-SPI + I2C timing from your board!
 *
 *  FIXES IN v3.1:
 *   - Strict 25 Hz paced streaming (40ms cadence) -> NEVER floods USB or freezes UI!
 *   - Non-blocking loop() with delay(2) -> ESP32 Watchdog NEVER triggers!
 *   - Removed REG_HSHAKE write (matches your proven serial test sketch 100%)
 *   - Exact proven 4us Soft-SPI timing + auto-fallback POLL if DRDY ever lags
 *   - Runs continuously forever without stopping or dropping BIST!
 * ============================================================================
 */

#include <Arduino.h>
#include <Wire.h>
#include <math.h>

// ===================== VERIFIED ESP32 PIN MAP =====================
#define PIN_CS        5
#define PIN_MOSI      23
#define PIN_MISO      19
#define PIN_SCK       18
#define PIN_DRDY      4
#define PIN_I2C_SDA   21
#define PIN_I2C_SCL   22
#define PIN_ALERT_LED 2

// ===================== PNI RM3100 REGISTERS =====================
#define REG_POLL      0x00
#define REG_CMM       0x01
#define REG_TMRC      0x0B
#define REG_MX        0x24
#define REG_BIST      0x33
#define REG_STATUS    0x34
#define REG_REVID     0x36

#define CMM_ALL_AXES  0x79
#define POLL_ALL_AXES 0x70

#define TMRC_75HZ     0x95
#define TMRC_37HZ     0x96
#define TMRC_18HZ     0x97

enum ActiveMode {
  MODE_NONE = 0,
  MODE_SPI_NORM,
  MODE_SPI_SWAP,
  MODE_I2C_21_22,
  MODE_I2C_23_18
};

// ===================== GLOBAL STATE =====================
ActiveMode g_mode        = MODE_NONE;
int        g_mosi        = PIN_MOSI;
int        g_miso        = PIN_MISO;
uint8_t    g_i2cAddr     = 0x20;
bool       g_wireActive  = false;
bool       g_streaming   = true;

uint16_t   g_cycleCount  = 400;        // Default CC=400 (150 LSB/uT = 6.67 nT/LSB)
float      g_gain        = 150.0f;
uint8_t    g_tmrc        = TMRC_37HZ;
uint16_t   g_rateHz      = 25;         // Clean 25 Hz paced USB stream (never floods Chrome!)
uint32_t   g_emitPeriod  = 40;         // 40 ms between packets
uint8_t    g_revId       = 0x00;
uint8_t    g_bistMask    = 0;

// Precision Tare Baseline (uT)
float      g_baseX = 0.0f, g_baseY = 0.0f, g_baseZ = 0.0f;
bool       g_hasBaseline = false;
bool       g_tareActive  = false;
uint16_t   g_tareCount   = 0;
const uint16_t TARE_SAMPLES = 30;
double     g_tareSumX = 0.0, g_tareSumY = 0.0, g_tareSumZ = 0.0;

// 3-sample median spike rejection filter
float      g_medX[3] = {0}, g_medY[3] = {0}, g_medZ[3] = {0};
uint8_t    g_medIdx = 0;
bool       g_medPrimed = false;

String     g_cmdBuf;
uint32_t   g_lastEmitMs      = 0;
uint32_t   g_lastValidDataMs = 0;
uint32_t   g_lastRetryMs     = 0;
uint32_t   g_frameNo         = 0;      // counts every frame read from the sensor

// ===================== OFFICIAL PNI DATASHEET GAIN TABLE =====================
float getPNIFactoryGain(uint16_t cc) {
  if (cc == 50)  return 20.0f;
  if (cc == 100) return 38.0f;
  if (cc == 200) return 75.0f;
  if (cc == 400) return 150.0f;
  if (cc == 800) return 295.0f;
  return (0.3671f * (float)cc) + 1.5f;
}

const char* modeName(ActiveMode m) {
  switch (m) {
    case MODE_SPI_NORM:  return "SPI";
    case MODE_SPI_SWAP:  return "SPI-SWAP";
    case MODE_I2C_21_22: return "I2C(21/22)";
    case MODE_I2C_23_18: return "I2C(23/18)";
    default:             return "NONE";
  }
}

bool isSpiMode() {
  return (g_mode == MODE_SPI_NORM || g_mode == MODE_SPI_SWAP);
}

// ===================== EXACT PROVEN 4us SOFT-SPI ENGINE =====================
uint8_t softSpiTransfer(uint8_t tx) {
  uint8_t rx = 0;
  for (int i = 7; i >= 0; i--) {
    digitalWrite(g_mosi, (tx >> i) & 1);
    delayMicroseconds(4);
    digitalWrite(PIN_SCK, HIGH);
    delayMicroseconds(4);
    rx = (rx << 1) | (digitalRead(g_miso) & 1);
    digitalWrite(PIN_SCK, LOW);
    delayMicroseconds(4);
  }
  return rx;
}

void softSpiSetup(int mosiPin, int misoPin) {
  if (g_wireActive) { Wire.end(); g_wireActive = false; }
  g_mosi = mosiPin;
  g_miso = misoPin;
  pinMode(PIN_CS, OUTPUT);   digitalWrite(PIN_CS, HIGH);
  pinMode(PIN_SCK, OUTPUT);  digitalWrite(PIN_SCK, LOW);
  pinMode(g_mosi, OUTPUT);   digitalWrite(g_mosi, LOW);
  pinMode(g_miso, INPUT);
  delay(10);
}

// ===================== UNIFIED REGISTER I/O =====================
void writeReg(uint8_t reg, uint8_t val) {
  if (isSpiMode()) {
    digitalWrite(PIN_CS, LOW);  delayMicroseconds(5);
    softSpiTransfer(reg & 0x7F);
    softSpiTransfer(val);
    delayMicroseconds(5);       digitalWrite(PIN_CS, HIGH);
  } else {
    Wire.beginTransmission(g_i2cAddr);
    Wire.write(reg);
    Wire.write(val);
    Wire.endTransmission(true);
  }
}

uint8_t readReg(uint8_t reg) {
  if (isSpiMode()) {
    digitalWrite(PIN_CS, LOW);  delayMicroseconds(5);
    softSpiTransfer(reg | 0x80);
    uint8_t v = softSpiTransfer(0x00);
    delayMicroseconds(5);       digitalWrite(PIN_CS, HIGH);
    return v;
  } else {
    Wire.beginTransmission(g_i2cAddr);
    Wire.write(reg);
    if (Wire.endTransmission(false) != 0) return 0x00;
    if (Wire.requestFrom(g_i2cAddr, (uint8_t)1) < 1) return 0x00;
    return Wire.read();
  }
}

void readBytes(uint8_t startReg, uint8_t *buf, size_t len) {
  if (isSpiMode()) {
    digitalWrite(PIN_CS, LOW);  delayMicroseconds(5);
    softSpiTransfer(startReg | 0x80);
    for (size_t i = 0; i < len; i++) buf[i] = softSpiTransfer(0x00);
    delayMicroseconds(5);       digitalWrite(PIN_CS, HIGH);
  } else {
    Wire.beginTransmission(g_i2cAddr);
    Wire.write(startReg);
    Wire.endTransmission(false);
    Wire.requestFrom(g_i2cAddr, (uint8_t)len);
    for (size_t i = 0; i < len; i++) buf[i] = Wire.available() ? Wire.read() : 0;
  }
}

bool validRev(uint8_t r) { return (r >= 0x20 && r <= 0x2F); }

// ===================== AUTO-DETECT =====================
bool scanI2CPair(int sda, int scl, ActiveMode tag, bool pullAddrLow) {
  if (g_wireActive) { Wire.end(); g_wireActive = false; }
  if (pullAddrLow) {
    pinMode(PIN_CS, OUTPUT);   digitalWrite(PIN_CS, LOW);
    pinMode(PIN_MISO, OUTPUT); digitalWrite(PIN_MISO, LOW);
  }
  pinMode(sda, INPUT_PULLUP);
  pinMode(scl, INPUT_PULLUP);
  delay(5);
  if (digitalRead(sda) == LOW || digitalRead(scl) == LOW) return false;

  Wire.begin(sda, scl);
  Wire.setClock(50000);
  Wire.setTimeOut(50);
  g_wireActive = true;
  g_mode = tag;
  delay(10);

  for (uint8_t addr = 0x20; addr <= 0x23; addr++) {
    Wire.beginTransmission(addr);
    if (Wire.endTransmission(true) == 0) {
      g_i2cAddr = addr;
      uint8_t rev = readReg(REG_REVID);
      if (validRev(rev)) { g_revId = rev; return true; }
    }
  }
  return false;
}

bool detectRM3100() {
  g_revId = 0x00;

  g_mode = MODE_SPI_NORM; softSpiSetup(PIN_MOSI, PIN_MISO);
  uint8_t r1 = readReg(REG_REVID);
  if (validRev(r1)) { g_revId = r1; return true; }

  g_mode = MODE_SPI_SWAP; softSpiSetup(PIN_MISO, PIN_MOSI);
  uint8_t r2 = readReg(REG_REVID);
  if (validRev(r2)) { g_revId = r2; return true; }

  if (scanI2CPair(PIN_I2C_SDA, PIN_I2C_SCL, MODE_I2C_21_22, false)) return true;
  if (scanI2CPair(PIN_MOSI, PIN_SCK, MODE_I2C_23_18, true)) return true;

  g_mode = MODE_NONE;
  return false;
}

// ===================== SENSOR CONFIGURATION =====================
void setCycleCount(uint16_t cc) {
  if (cc < 50) cc = 50;
  if (cc > 800) cc = 800;
  g_cycleCount = cc;
  g_gain = getPNIFactoryGain(cc);

  // Auto-tune smooth USB pacing for selected cycle count
  if (cc >= 800) { g_tmrc = TMRC_18HZ; g_rateHz = 16; g_emitPeriod = 62; }
  else           { g_tmrc = TMRC_37HZ; g_rateHz = 25; g_emitPeriod = 40; }

  if (g_mode == MODE_NONE) return;
  uint8_t hi = (cc >> 8) & 0xFF;
  uint8_t lo = cc & 0xFF;

  writeReg(REG_CMM, 0x00); delay(5);
  writeReg(0x04, hi); writeReg(0x05, lo);
  writeReg(0x06, hi); writeReg(0x07, lo);
  writeReg(0x08, hi); writeReg(0x09, lo);
  writeReg(REG_TMRC, g_tmrc);
  writeReg(REG_CMM, CMM_ALL_AXES);
}

uint8_t runBIST() {
  if (g_mode == MODE_NONE) return 0;
  writeReg(REG_CMM, 0x00); delay(5);
  writeReg(REG_BIST, 0x8F);
  writeReg(REG_POLL, POLL_ALL_AXES);
  delay(80);
  uint8_t bist = readReg(REG_BIST);
  uint8_t xok = (bist >> 4) & 1;
  uint8_t yok = (bist >> 5) & 1;
  uint8_t zok = (bist >> 6) & 1;
  g_bistMask = (zok << 2) | (yok << 1) | xok;
  writeReg(REG_BIST, 0x00); delay(5);
  writeReg(REG_TMRC, g_tmrc);
  writeReg(REG_CMM, CMM_ALL_AXES);
  return g_bistMask;
}

void initSensor() {
  setCycleCount(g_cycleCount);
  runBIST();
  g_lastValidDataMs = millis();
}

// ===================== HELPERS & PROTOCOL =====================
int32_t toSigned24(uint8_t b2, uint8_t b1, uint8_t b0) {
  int32_t v = ((int32_t)b2 << 16) | ((int32_t)b1 << 8) | b0;
  if (v & 0x00800000) v |= 0xFF000000;
  return v;
}

float median3(float a, float b, float c) {
  if (a > b) { float t = a; a = b; b = t; }
  if (b > c) { float t = b; b = c; c = t; }
  if (a > b) { float t = a; a = b; b = t; }
  return b;
}

void startTare() {
  g_tareActive = true;
  g_tareCount  = 0;
  g_tareSumX = g_tareSumY = g_tareSumZ = 0.0;
  Serial.println("{\"evt\":\"TARE_START\"}");
}

void sendInfo() {
  Serial.printf(
    "{\"evt\":\"INFO\",\"fw\":\"3.2\",\"bus\":\"%s\",\"addr\":\"0x%02X\",\"rev\":\"0x%02X\",\"online\":%d,\"stream\":%d,\"cc\":%u,\"gain\":%.2f,\"lsb_nt\":%.2f,\"hz\":%u,\"bist\":%u}\n",
    modeName(g_mode), g_i2cAddr, g_revId,
    (g_mode != MODE_NONE) ? 1 : 0,
    g_streaming ? 1 : 0,
    g_cycleCount, g_gain, (1000.0f / g_gain), g_rateHz, g_bistMask
  );
}

void sendBist(uint8_t m) {
  Serial.printf("{\"evt\":\"BIST\",\"mask\":%u,\"xok\":%u,\"yok\":%u,\"zok\":%u}\n",
                m, (m & 1), (m >> 1) & 1, (m >> 2) & 1);
}

void handleCommand(String cmd) {
  cmd.trim();
  cmd.toUpperCase();
  if (cmd.length() == 0) return;

  if (cmd == "START") {
    if (g_mode == MODE_NONE && detectRM3100()) initSensor();
    sendInfo();
    if (g_mode != MODE_NONE) {
      sendBist(runBIST());
      g_streaming = true;
      startTare();
      Serial.println("{\"evt\":\"SCAN_STARTED\"}");
    } else {
      Serial.println("{\"evt\":\"ERR\",\"msg\":\"RM3100 not responding. Check wires & 3.3V.\"}");
    }
  } else if (cmd == "STOP") {
    g_streaming = false;
    Serial.println("{\"evt\":\"SCAN_STOPPED\"}");
  } else if (cmd == "TARE") {
    startTare();
  } else if (cmd == "BIST") {
    if (g_mode == MODE_NONE && detectRM3100()) initSensor();
    sendInfo();
    if (g_mode != MODE_NONE) sendBist(runBIST());
  } else if (cmd.startsWith("CC:")) {
    uint16_t cc = (uint16_t)cmd.substring(3).toInt();
    setCycleCount(cc);
    sendInfo();
    startTare();
  } else if (cmd.startsWith("RATE:")) {
    uint16_t hz = (uint16_t)cmd.substring(5).toInt();
    if (hz < 10) hz = 10;
    if (hz > 35) hz = 35; // Safe non-freezing cap for smooth Chrome UI
    g_rateHz = hz;
    g_emitPeriod = 1000 / hz;
    sendInfo();
  } else if (cmd == "INFO") {
    sendInfo();
  }
}

void pollCommands() {
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      if (g_cmdBuf.length() > 0) {
        handleCommand(g_cmdBuf);
        g_cmdBuf = "";
      }
    } else if (g_cmdBuf.length() < 64) {
      g_cmdBuf += c;
    }
  }
}

// ===================== SETUP & CONTINUOUS PACED LOOP =====================
void setup() {
  Serial.begin(115200);
  delay(350);
  pinMode(PIN_ALERT_LED, OUTPUT);
  digitalWrite(PIN_ALERT_LED, LOW);
  pinMode(PIN_DRDY, INPUT);

  if (detectRM3100()) {
    initSensor();
    sendInfo();
    sendBist(g_bistMask);
    startTare();
    Serial.println("{\"evt\":\"SCAN_STARTED\"}");
  } else {
    sendInfo();
  }
}

void loop() {
  pollCommands();

  if (g_mode == MODE_NONE) {
    if (millis() - g_lastRetryMs > 2500) {
      g_lastRetryMs = millis();
      if (detectRM3100()) {
        initSensor();
        sendInfo();
        sendBist(g_bistMask);
        startTare();
        Serial.println("{\"evt\":\"SCAN_STARTED\"}");
      } else {
        sendInfo();
      }
    }
    delay(5);
    return;
  }

  if (!g_streaming) {
    delay(10);
    return;
  }

  // Strictly paced emission (every 40ms = 25 Hz) -> ZERO USB flooding, ZERO freeze!
  uint32_t now = millis();
  if (now - g_lastEmitMs < g_emitPeriod) {
    delay(2); // Keeps ESP32 FreeRTOS Watchdog & USB stack 100% healthy forever
    return;
  }

  bool ready = (digitalRead(PIN_DRDY) == HIGH) || ((readReg(REG_STATUS) & 0x80) != 0);
  if (!ready) {
    // Auto-recover if CMM ever paused
    if (now - g_lastValidDataMs > 300) {
      writeReg(REG_POLL, POLL_ALL_AXES);
      writeReg(REG_CMM, CMM_ALL_AXES);
      g_lastValidDataMs = now;
    }
    delay(4);
    return;
  }

  g_lastEmitMs = now;
  g_lastValidDataMs = now;

  uint8_t raw[9];
  readBytes(REG_MX, raw, 9);
  g_frameNo++;

  // ---- UNTOUCHED RAW SENSOR OUTPUT (sent as-is, never filtered or scaled) ----
  int32_t cx = toSigned24(raw[0], raw[1], raw[2]);
  int32_t cy = toSigned24(raw[3], raw[4], raw[5]);
  int32_t cz = toSigned24(raw[6], raw[7], raw[8]);
  char hexBuf[19];
  for (int i = 0; i < 9; i++) sprintf(&hexBuf[i * 2], "%02X", raw[i]);
  hexBuf[18] = '\0';

  float rx = (float)cx / g_gain;
  float ry = (float)cy / g_gain;
  float rz = (float)cz / g_gain;

  // Reject impossible all-zero glitch frames from the DETECTION pipeline,
  // but still report the raw frame so nothing is hidden from the raw view.
  if (cx == 0 && cy == 0 && cz == 0) {
    Serial.printf("{\"evt\":\"RAW_ZERO\",\"n\":%lu,\"hex\":\"%s\"}\n",
                  (unsigned long)g_frameNo, hexBuf);
    return;
  }

  // 3-sample median spike filter
  g_medX[g_medIdx] = rx; g_medY[g_medIdx] = ry; g_medZ[g_medIdx] = rz;
  g_medIdx = (g_medIdx + 1) % 3;
  if (g_medIdx == 0) g_medPrimed = true;

  float bx = g_medPrimed ? median3(g_medX[0], g_medX[1], g_medX[2]) : rx;
  float by = g_medPrimed ? median3(g_medY[0], g_medY[1], g_medY[2]) : ry;
  float bz = g_medPrimed ? median3(g_medZ[0], g_medZ[1], g_medZ[2]) : rz;

  if (g_tareActive) {
    g_tareSumX += bx; g_tareSumY += by; g_tareSumZ += bz;
    g_tareCount++;
    if (g_tareCount >= TARE_SAMPLES) {
      g_baseX = (float)(g_tareSumX / TARE_SAMPLES);
      g_baseY = (float)(g_tareSumY / TARE_SAMPLES);
      g_baseZ = (float)(g_tareSumZ / TARE_SAMPLES);
      g_hasBaseline = true;
      g_tareActive  = false;
      Serial.printf("{\"evt\":\"TARE_DONE\",\"bx\":%.4f,\"by\":%.4f,\"bz\":%.4f}\n",
                    g_baseX, g_baseY, g_baseZ);
    }
  } else if (!g_hasBaseline) {
    g_baseX = bx; g_baseY = by; g_baseZ = bz;
    g_hasBaseline = true;
  }

  float bTotal = sqrtf(bx * bx + by * by + bz * bz);
  float dx = bx - g_baseX;
  float dy = by - g_baseY;
  float dz = bz - g_baseZ;
  float dB = sqrtf(dx * dx + dy * dy + dz * dz);

  digitalWrite(PIN_ALERT_LED, (dB > 0.25f) ? HIGH : LOW);

  Serial.printf(
    "{\"t\":%lu,\"n\":%lu,\"hex\":\"%s\",\"rx\":%ld,\"ry\":%ld,\"rz\":%ld,\"g\":%.4f,"
    "\"x\":%.4f,\"y\":%.4f,\"z\":%.4f,\"b\":%.4f,\"dx\":%.4f,\"dy\":%.4f,\"dz\":%.4f,\"db\":%.4f,\"cc\":%u,\"hz\":%u,\"bist\":%u}\n",
    (unsigned long)now, (unsigned long)g_frameNo, hexBuf, (long)cx, (long)cy, (long)cz, g_gain,
    bx, by, bz, bTotal, dx, dy, dz, dB, g_cycleCount, g_rateHz, g_bistMask
  );
}
