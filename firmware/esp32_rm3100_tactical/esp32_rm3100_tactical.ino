/*
 * ============================================================================
 *  MAG-SENTINEL RM3100 v4.0 — DUAL-SENSOR ARRAY FIRMWARE (ESP32)
 *
 *  NEW IN v4.0 (ARRAY):
 *   - Up to TWO RM3100 sensors on one ESP32 (S1 and S2, mounted side by side).
 *       SPI : shared SCK/MOSI/MISO, separate chip-select and DRDY per sensor
 *             S1: CS = GPIO 5,  DRDY = GPIO 4
 *             S2: CS = GPIO 27, DRDY = GPIO 26
 *       I2C : shared SDA 21 / SCL 22. The sensor's SA0 pin picks the slot:
 *             S1: SA0 (pin 1) -> GND  => address 0x20
 *             S2: SA0 (pin 1) -> 3V3  => address 0x21
 *   - Both sensors are triggered back-to-back in single-measurement (POLL) mode
 *     and read after both finish, so S1 and S2 sample the field at the same
 *     moment (within ~0.2 ms). The difference S1 - S2 is only meaningful when
 *     the two readings are simultaneous.
 *   - Works with only one sensor connected (either slot).
 *   - Packets carry ONLY the untouched register bytes and counts per sensor.
 *     Median filtering, zero/tare and all detection now happen in the PC app,
 *     so there is one copy of that processing instead of two.
 *
 *  PACKET (one line per measurement, ~200 bytes, 25 Hz => ~45 % of 115200 baud):
 *   {"t":ms,"n":frame,"cc":400,"g":150.00,
 *    "s":[{"rx":X,"ry":Y,"rz":Z,"hex":"18 hex chars"}, null]}
 *     s[0] = S1, s[1] = S2, null = slot empty or measurement timed out.
 *     uT = counts / g.
 *
 *  COMMANDS (newline-terminated):
 *   START, STOP, BIST, INFO, CC:<50..800>, RATE:<10..35>, ALERT:<0|1>
 *   (TARE is accepted and ignored: zeroing is done in the app.)
 * ============================================================================
 */

#include <Arduino.h>
#include <Wire.h>
#include <math.h>

#define FW_VERSION "4.0"

// ===================== PIN MAP =====================
#define MAX_SENSORS   2
#define PIN_MOSI      23
#define PIN_MISO      19
#define PIN_SCK       18
#define PIN_I2C_SDA   21
#define PIN_I2C_SCL   22
#define PIN_ALERT_LED 2

const int PIN_CS[MAX_SENSORS]   = {5, 27};
const int PIN_DRDY[MAX_SENSORS] = {4, 26};

// ===================== PNI RM3100 REGISTERS =====================
#define REG_POLL      0x00
#define REG_CMM       0x01
#define REG_TMRC      0x0B
#define REG_MX        0x24
#define REG_BIST      0x33
#define REG_STATUS    0x34
#define REG_REVID     0x36

#define POLL_ALL_AXES 0x70
#define TMRC_37HZ     0x96

#define MEAS_TIMEOUT_MS 150

enum BusMode {
  BUS_NONE = 0,
  BUS_SPI_NORM,
  BUS_SPI_SWAP,
  BUS_I2C_21_22,
  BUS_I2C_23_18
};

struct Sensor {
  bool     present;
  uint8_t  addr;      // I2C address (I2C modes only)
  uint8_t  rev;
  uint8_t  bist;      // bit0 X ok, bit1 Y ok, bit2 Z ok
  bool     fresh;     // measurement of this cycle has been read
  uint8_t  raw[9];
  int32_t  c[3];
  uint32_t timeouts;
};

// ===================== GLOBAL STATE =====================
BusMode  g_bus        = BUS_NONE;
int      g_mosi       = PIN_MOSI;
int      g_miso       = PIN_MISO;
bool     g_wireActive = false;
bool     g_streaming  = true;
Sensor   g_s[MAX_SENSORS];
int      g_nSensors   = 0;

uint16_t g_cycleCount = 400;   // CC=400 -> 150 LSB/uT = 6.67 nT/LSB
float    g_gain       = 150.0f;
uint16_t g_rateHz     = 25;
uint32_t g_emitPeriod = 40;

bool     g_measuring   = false;
uint32_t g_lastTrigMs  = 0;
uint32_t g_lastRetryMs = 0;
uint32_t g_frameNo     = 0;

String   g_cmdBuf;

// ===================== OFFICIAL PNI DATASHEET GAIN TABLE =====================
float getPNIFactoryGain(uint16_t cc) {
  if (cc == 50)  return 20.0f;
  if (cc == 100) return 38.0f;
  if (cc == 200) return 75.0f;
  if (cc == 400) return 150.0f;
  if (cc == 800) return 295.0f;
  return (0.3671f * (float)cc) + 1.5f;
}

const char* busName(BusMode m) {
  switch (m) {
    case BUS_SPI_NORM:  return "SPI";
    case BUS_SPI_SWAP:  return "SPI-SWAP";
    case BUS_I2C_21_22: return "I2C(21/22)";
    case BUS_I2C_23_18: return "I2C(23/18)";
    default:            return "NONE";
  }
}

bool isSpi() { return g_bus == BUS_SPI_NORM || g_bus == BUS_SPI_SWAP; }

// ===================== SOFT-SPI (proven 4 us timing) =====================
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

void allCsHigh() {
  for (int i = 0; i < MAX_SENSORS; i++) {
    pinMode(PIN_CS[i], OUTPUT);
    digitalWrite(PIN_CS[i], HIGH);
  }
}

void softSpiSetup(int mosiPin, int misoPin) {
  if (g_wireActive) { Wire.end(); g_wireActive = false; }
  g_mosi = mosiPin;
  g_miso = misoPin;
  allCsHigh();
  pinMode(PIN_SCK, OUTPUT);  digitalWrite(PIN_SCK, LOW);
  pinMode(g_mosi, OUTPUT);   digitalWrite(g_mosi, LOW);
  pinMode(g_miso, INPUT);
  delay(10);
}

// ===================== PER-SENSOR REGISTER I/O =====================
void spiBegin(int idx) { digitalWrite(PIN_CS[idx], LOW);  delayMicroseconds(5); }
void spiEnd(int idx)   { delayMicroseconds(5); digitalWrite(PIN_CS[idx], HIGH); }

void writeReg(int idx, uint8_t reg, uint8_t val) {
  if (isSpi()) {
    spiBegin(idx);
    softSpiTransfer(reg & 0x7F);
    softSpiTransfer(val);
    spiEnd(idx);
  } else {
    Wire.beginTransmission(g_s[idx].addr);
    Wire.write(reg);
    Wire.write(val);
    Wire.endTransmission(true);
  }
}

uint8_t readReg(int idx, uint8_t reg) {
  if (isSpi()) {
    spiBegin(idx);
    softSpiTransfer(reg | 0x80);
    uint8_t v = softSpiTransfer(0x00);
    spiEnd(idx);
    return v;
  }
  Wire.beginTransmission(g_s[idx].addr);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return 0x00;
  if (Wire.requestFrom(g_s[idx].addr, (uint8_t)1) < 1) return 0x00;
  return Wire.read();
}

bool readBytes(int idx, uint8_t startReg, uint8_t *buf, size_t len) {
  if (isSpi()) {
    spiBegin(idx);
    softSpiTransfer(startReg | 0x80);
    for (size_t i = 0; i < len; i++) buf[i] = softSpiTransfer(0x00);
    spiEnd(idx);
    return true;
  }
  Wire.beginTransmission(g_s[idx].addr);
  Wire.write(startReg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(g_s[idx].addr, (uint8_t)len) < len) return false;
  for (size_t i = 0; i < len; i++) buf[i] = Wire.read();
  return true;
}

bool validRev(uint8_t r) { return (r >= 0x20 && r <= 0x2F); }

// ===================== AUTO-DETECT (both slots) =====================
void clearSensors() {
  g_nSensors = 0;
  for (int i = 0; i < MAX_SENSORS; i++) {
    g_s[i].present = false; g_s[i].addr = 0; g_s[i].rev = 0; g_s[i].bist = 0;
    g_s[i].fresh = false; g_s[i].timeouts = 0;
    memset(g_s[i].raw, 0, sizeof(g_s[i].raw));
    g_s[i].c[0] = g_s[i].c[1] = g_s[i].c[2] = 0;
  }
}

int countPresent() {
  int n = 0;
  for (int i = 0; i < MAX_SENSORS; i++) if (g_s[i].present) n++;
  return n;
}

bool trySpi(BusMode tag, int mosi, int miso) {
  g_bus = tag;
  softSpiSetup(mosi, miso);
  for (int i = 0; i < MAX_SENSORS; i++) {
    uint8_t r = readReg(i, REG_REVID);
    if (validRev(r)) { g_s[i].present = true; g_s[i].rev = r; }
  }
  return countPresent() > 0;
}

// I2C address = 0x20 | (SA1 << 1) | SA0.  Slot = SA0, so S1 = SA0 low, S2 = SA0 high.
bool tryI2C(int sda, int scl, BusMode tag, bool driveAddrPins) {
  if (g_wireActive) { Wire.end(); g_wireActive = false; }
  if (driveAddrPins) {
    // Sensors wired for I2C on the SPI pins: CS/SA0 lines and MISO/SA1 are driven here.
    pinMode(PIN_CS[0], OUTPUT); digitalWrite(PIN_CS[0], LOW);   // S1 SA0 = 0
    pinMode(PIN_CS[1], OUTPUT); digitalWrite(PIN_CS[1], HIGH);  // S2 SA0 = 1
    pinMode(PIN_MISO, OUTPUT);  digitalWrite(PIN_MISO, LOW);    // SA1 = 0
  }
  pinMode(sda, INPUT_PULLUP);
  pinMode(scl, INPUT_PULLUP);
  delay(5);
  if (digitalRead(sda) == LOW || digitalRead(scl) == LOW) return false;

  Wire.begin(sda, scl);
  Wire.setClock(100000);
  Wire.setTimeOut(50);
  g_wireActive = true;
  g_bus = tag;
  delay(10);

  for (uint8_t addr = 0x20; addr <= 0x23; addr++) {
    int slot = addr & 0x01;
    if (g_s[slot].present) continue;
    Wire.beginTransmission(addr);
    if (Wire.endTransmission(true) == 0) {
      g_s[slot].addr = addr;
      uint8_t rev = readReg(slot, REG_REVID);
      if (validRev(rev)) { g_s[slot].present = true; g_s[slot].rev = rev; }
    }
  }
  return countPresent() > 0;
}

bool detectSensors() {
  clearSensors();
  if (trySpi(BUS_SPI_NORM, PIN_MOSI, PIN_MISO)) { g_nSensors = countPresent(); return true; }
  clearSensors();
  if (trySpi(BUS_SPI_SWAP, PIN_MISO, PIN_MOSI)) { g_nSensors = countPresent(); return true; }
  clearSensors();
  if (tryI2C(PIN_I2C_SDA, PIN_I2C_SCL, BUS_I2C_21_22, false)) { g_nSensors = countPresent(); return true; }
  clearSensors();
  if (tryI2C(PIN_MOSI, PIN_SCK, BUS_I2C_23_18, true)) { g_nSensors = countPresent(); return true; }
  clearSensors();
  g_bus = BUS_NONE;
  return false;
}

// ===================== SENSOR CONFIGURATION =====================
void setCycleCount(uint16_t cc) {
  if (cc < 50) cc = 50;
  if (cc > 800) cc = 800;
  g_cycleCount = cc;
  g_gain = getPNIFactoryGain(cc);

  // One 3-axis measurement at CC800 takes ~27 ms, so keep the period above that.
  if (cc >= 800) { g_rateHz = 16; g_emitPeriod = 62; }
  else           { g_rateHz = 25; g_emitPeriod = 40; }

  uint8_t hi = (cc >> 8) & 0xFF;
  uint8_t lo = cc & 0xFF;
  for (int i = 0; i < MAX_SENSORS; i++) {
    if (!g_s[i].present) continue;
    writeReg(i, REG_CMM, 0x00);           // continuous mode OFF -> single measurements (POLL)
    delay(2);
    writeReg(i, 0x04, hi); writeReg(i, 0x05, lo);
    writeReg(i, 0x06, hi); writeReg(i, 0x07, lo);
    writeReg(i, 0x08, hi); writeReg(i, 0x09, lo);
    writeReg(i, REG_TMRC, TMRC_37HZ);
  }
  g_measuring = false;
}

uint8_t runBIST(int idx) {
  if (!g_s[idx].present) return 0;
  writeReg(idx, REG_CMM, 0x00); delay(5);
  writeReg(idx, REG_BIST, 0x8F);
  writeReg(idx, REG_POLL, POLL_ALL_AXES);
  delay(80);
  uint8_t b = readReg(idx, REG_BIST);
  uint8_t xok = (b >> 4) & 1;
  uint8_t yok = (b >> 5) & 1;
  uint8_t zok = (b >> 6) & 1;
  g_s[idx].bist = (zok << 2) | (yok << 1) | xok;
  writeReg(idx, REG_BIST, 0x00); delay(5);
  return g_s[idx].bist;
}

void runAllBIST() {
  for (int i = 0; i < MAX_SENSORS; i++) if (g_s[i].present) runBIST(i);
  g_measuring = false;
}

void initSensors() {
  for (int i = 0; i < MAX_SENSORS; i++) {
    pinMode(PIN_DRDY[i], INPUT_PULLDOWN);   // unconnected DRDY reads LOW -> STATUS register is used
  }
  setCycleCount(g_cycleCount);
  runAllBIST();
}

// ===================== HELPERS & PROTOCOL =====================
int32_t toSigned24(uint8_t b2, uint8_t b1, uint8_t b0) {
  int32_t v = ((int32_t)b2 << 16) | ((int32_t)b1 << 8) | b0;
  if (v & 0x00800000) v |= 0xFF000000;
  return v;
}

void sendInfo() {
  uint8_t firstBist = 0;
  uint8_t firstRev = 0;
  for (int i = 0; i < MAX_SENSORS; i++) {
    if (g_s[i].present) { firstBist = g_s[i].bist; firstRev = g_s[i].rev; break; }
  }
  Serial.printf(
    "{\"evt\":\"INFO\",\"fw\":\"%s\",\"bus\":\"%s\",\"online\":%d,\"stream\":%d,\"cc\":%u,"
    "\"gain\":%.2f,\"lsb_nt\":%.2f,\"hz\":%u,\"nsens\":%d,\"rev\":\"0x%02X\",\"bist\":%u,\"sensors\":[",
    FW_VERSION, busName(g_bus), (g_nSensors > 0) ? 1 : 0, g_streaming ? 1 : 0, g_cycleCount,
    g_gain, (1000.0f / g_gain), g_rateHz, g_nSensors, firstRev, firstBist);
  for (int i = 0; i < MAX_SENSORS; i++) {
    const Sensor &s = g_s[i];
    Serial.printf("%s{\"id\":%d,\"ok\":%d,\"cs\":%d,\"drdy\":%d,\"addr\":\"0x%02X\",\"rev\":\"0x%02X\",\"bist\":%u,\"to\":%lu}",
                  i ? "," : "", i + 1, s.present ? 1 : 0, PIN_CS[i], PIN_DRDY[i], s.addr, s.rev, s.bist,
                  (unsigned long)s.timeouts);
  }
  Serial.println("]}");
}

void sendBist() {
  for (int i = 0; i < MAX_SENSORS; i++) {
    if (!g_s[i].present) continue;
    uint8_t m = g_s[i].bist;
    Serial.printf("{\"evt\":\"BIST\",\"id\":%d,\"mask\":%u,\"xok\":%u,\"yok\":%u,\"zok\":%u}\n",
                  i + 1, m, (m & 1), (m >> 1) & 1, (m >> 2) & 1);
  }
}

void announceScan() {
  sendInfo();
  sendBist();
  Serial.println("{\"evt\":\"SCAN_STARTED\"}");
}

void handleCommand(String cmd) {
  cmd.trim();
  cmd.toUpperCase();
  if (cmd.length() == 0) return;

  if (cmd == "START") {
    // Re-detect if a slot is empty (a sensor may have been plugged in since boot).
    if (g_nSensors < MAX_SENSORS) {
      if (detectSensors()) initSensors();
    } else {
      runAllBIST();
    }
    if (g_nSensors > 0) {
      g_streaming = true;
      announceScan();
    } else {
      sendInfo();
      Serial.println("{\"evt\":\"ERR\",\"msg\":\"No RM3100 responding. Check wires, CS/SA0 pins & 3.3V.\"}");
    }
  } else if (cmd == "STOP") {
    g_streaming = false;
    g_measuring = false;
    Serial.println("{\"evt\":\"SCAN_STOPPED\"}");
  } else if (cmd == "BIST") {
    if (g_nSensors == 0 && detectSensors()) initSensors();
    else runAllBIST();
    sendInfo();
    sendBist();
  } else if (cmd.startsWith("CC:")) {
    setCycleCount((uint16_t)cmd.substring(3).toInt());
    sendInfo();
  } else if (cmd.startsWith("RATE:")) {
    uint16_t hz = (uint16_t)cmd.substring(5).toInt();
    uint16_t cap = (g_cycleCount >= 800) ? 25 : 35;   // measurement time limits the rate
    if (hz < 10) hz = 10;
    if (hz > cap) hz = cap;
    g_rateHz = hz;
    g_emitPeriod = 1000 / hz;
    sendInfo();
  } else if (cmd.startsWith("ALERT:")) {
    digitalWrite(PIN_ALERT_LED, cmd.substring(6).toInt() ? HIGH : LOW);
  } else if (cmd == "INFO") {
    sendInfo();
  } else if (cmd == "TARE") {
    // v4.0: zero/tare is done in the PC app. Accepted for compatibility.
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

// ===================== SYNCHRONISED MEASUREMENT =====================
void triggerAll() {
  for (int i = 0; i < MAX_SENSORS; i++) {
    g_s[i].fresh = false;
    if (g_s[i].present) writeReg(i, REG_POLL, POLL_ALL_AXES);
  }
}

bool sensorReady(int idx) {
  if (digitalRead(PIN_DRDY[idx]) == HIGH) return true;
  return (readReg(idx, REG_STATUS) & 0x80) != 0;
}

void emitFrame(uint32_t now) {
  char buf[360];
  int len = snprintf(buf, sizeof(buf), "{\"t\":%lu,\"n\":%lu,\"cc\":%u,\"g\":%.2f,\"s\":[",
                     (unsigned long)now, (unsigned long)g_frameNo, g_cycleCount, g_gain);
  for (int i = 0; i < MAX_SENSORS && len < (int)sizeof(buf); i++) {
    const Sensor &s = g_s[i];
    if (i) buf[len++] = ',';
    if (!s.present || !s.fresh) {
      len += snprintf(buf + len, sizeof(buf) - len, "null");
      continue;
    }
    char hex[19];
    for (int k = 0; k < 9; k++) sprintf(&hex[k * 2], "%02X", s.raw[k]);
    hex[18] = '\0';
    len += snprintf(buf + len, sizeof(buf) - len, "{\"rx\":%ld,\"ry\":%ld,\"rz\":%ld,\"hex\":\"%s\"}",
                    (long)s.c[0], (long)s.c[1], (long)s.c[2], hex);
  }
  if (len < (int)sizeof(buf) - 3) {
    buf[len++] = ']'; buf[len++] = '}'; buf[len] = '\0';
    Serial.println(buf);
  }
}

// ===================== SETUP & LOOP =====================
void setup() {
  Serial.begin(115200);
  delay(350);
  pinMode(PIN_ALERT_LED, OUTPUT);
  digitalWrite(PIN_ALERT_LED, LOW);

  if (detectSensors()) {
    initSensors();
    announceScan();
  } else {
    sendInfo();
  }
}

void loop() {
  pollCommands();

  if (g_nSensors == 0) {
    if (millis() - g_lastRetryMs > 2500) {
      g_lastRetryMs = millis();
      if (detectSensors()) { initSensors(); announceScan(); }
      else sendInfo();
    }
    delay(5);
    return;
  }

  if (!g_streaming) { delay(10); return; }

  uint32_t now = millis();

  // 1) Start a measurement on every sensor at the same moment.
  if (!g_measuring) {
    if (now - g_lastTrigMs < g_emitPeriod) { delay(1); return; }
    g_lastTrigMs = now;
    triggerAll();
    g_measuring = true;
    return;
  }

  // 2) Read each sensor once its measurement is done.
  bool allDone = true;
  for (int i = 0; i < MAX_SENSORS; i++) {
    Sensor &s = g_s[i];
    if (!s.present || s.fresh) continue;
    if (sensorReady(i) && readBytes(i, REG_MX, s.raw, 9)) {
      s.c[0] = toSigned24(s.raw[0], s.raw[1], s.raw[2]);
      s.c[1] = toSigned24(s.raw[3], s.raw[4], s.raw[5]);
      s.c[2] = toSigned24(s.raw[6], s.raw[7], s.raw[8]);
      s.fresh = true;
    } else {
      allDone = false;
    }
  }

  if (!allDone) {
    if (now - g_lastTrigMs < MEAS_TIMEOUT_MS) { delayMicroseconds(300); return; }
    for (int i = 0; i < MAX_SENSORS; i++) if (g_s[i].present && !g_s[i].fresh) g_s[i].timeouts++;
  }

  // 3) Send both readings in one line (a timed-out sensor is sent as null).
  g_frameNo++;
  emitFrame(g_lastTrigMs);
  g_measuring = false;
}
