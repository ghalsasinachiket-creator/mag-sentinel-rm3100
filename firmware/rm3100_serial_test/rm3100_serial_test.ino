/*
 * ============================================================================
 *  PNI RM3100 — Simple Arduino Serial Monitor Diagnostic & Live Reader (ESP32)
 *  Baud Rate: 115200 (Open Arduino IDE -> Tools -> Serial Monitor -> 115200)
 * ============================================================================
 *  WIRING (8-Pin 16x15.7mm RM3100 -> ESP32):
 *    Pin 1 (CS/SA0)   -> GPIO 5
 *    Pin 2 (MOSI/SDA) -> GPIO 23  (or GPIO 21 if using I2C)
 *    Pin 3 (MISO/SA1) -> GPIO 19
 *    Pin 4 (SCK/SCL)  -> GPIO 18  (or GPIO 22 if using I2C)
 *    Pin 5 (3.3V)     -> 3V3      (STRICTLY 3.3V!)
 *    Pin 6 (GND)      -> GND
 *    Pin 7 (DRDY)     -> GPIO 4
 *    Pin 8 (I2C/SPI)  -> GND (for SPI) OR 3V3 (for I2C)
 * ============================================================================
 */

#include <Arduino.h>
#include <Wire.h>
#include <math.h>

// Pins
#define PIN_CS    5
#define PIN_MOSI  23
#define PIN_MISO  19
#define PIN_SCK   18
#define PIN_DRDY  4

#define PIN_I2C_SDA 21
#define PIN_I2C_SCL 22

// RM3100 Registers
#define REG_POLL    0x00
#define REG_CMM     0x01
#define REG_CCX     0x04
#define REG_TMRC    0x0B
#define REG_MX      0x24
#define REG_BIST    0x33
#define REG_STATUS  0x34
#define REG_REVID   0x36

enum ActiveMode {
  MODE_NONE = 0,
  MODE_SOFT_SPI_NORMAL,   // MOSI=23, MISO=19
  MODE_SOFT_SPI_SWAPPED,  // MOSI=19, MISO=23 (auto-fixes swapped wires!)
  MODE_I2C_21_22,         // SDA=21, SCL=22
  MODE_I2C_23_18          // SDA=23, SCL=18
};

ActiveMode g_mode = MODE_NONE;
int g_mosi = PIN_MOSI;
int g_miso = PIN_MISO;
uint8_t g_i2cAddr = 0x20;
bool g_wireActive = false;

const float GAIN_CC200 = 75.0f; // Official PNI factory gain at Cycle Count = 200

// ===================== BIT-BANGED SOFTWARE SPI (100% ESP32 Core Proof!) =====================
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

// ===================== UNIFIED READ / WRITE =====================
void writeReg(uint8_t reg, uint8_t val) {
  if (g_mode == MODE_SOFT_SPI_NORMAL || g_mode == MODE_SOFT_SPI_SWAPPED) {
    digitalWrite(PIN_CS, LOW);
    delayMicroseconds(5);
    softSpiTransfer(reg & 0x7F);
    softSpiTransfer(val);
    delayMicroseconds(5);
    digitalWrite(PIN_CS, HIGH);
  } else {
    Wire.beginTransmission(g_i2cAddr);
    Wire.write(reg);
    Wire.write(val);
    Wire.endTransmission();
  }
}

uint8_t readReg(uint8_t reg) {
  if (g_mode == MODE_SOFT_SPI_NORMAL || g_mode == MODE_SOFT_SPI_SWAPPED) {
    digitalWrite(PIN_CS, LOW);
    delayMicroseconds(5);
    softSpiTransfer(reg | 0x80);
    uint8_t v = softSpiTransfer(0x00);
    delayMicroseconds(5);
    digitalWrite(PIN_CS, HIGH);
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
  if (g_mode == MODE_SOFT_SPI_NORMAL || g_mode == MODE_SOFT_SPI_SWAPPED) {
    digitalWrite(PIN_CS, LOW);
    delayMicroseconds(5);
    softSpiTransfer(startReg | 0x80);
    for (size_t i = 0; i < len; i++) buf[i] = softSpiTransfer(0x00);
    delayMicroseconds(5);
    digitalWrite(PIN_CS, HIGH);
  } else {
    Wire.beginTransmission(g_i2cAddr);
    Wire.write(startReg);
    Wire.endTransmission(false);
    Wire.requestFrom(g_i2cAddr, (uint8_t)len);
    for (size_t i = 0; i < len; i++) buf[i] = Wire.available() ? Wire.read() : 0;
  }
}

bool validRev(uint8_t r) { return (r >= 0x20 && r <= 0x2F); }

// ===================== DIAGNOSTIC PROBE =====================
bool scanI2CPair(int sda, int scl, ActiveMode modeTag, bool pullAddrLow) {
  if (g_wireActive) { Wire.end(); g_wireActive = false; }
  if (pullAddrLow) {
    pinMode(PIN_CS, OUTPUT);   digitalWrite(PIN_CS, LOW);
    pinMode(PIN_MISO, OUTPUT); digitalWrite(PIN_MISO, LOW);
  }
  pinMode(sda, INPUT_PULLUP);
  pinMode(scl, INPUT_PULLUP);
  delay(5);

  if (digitalRead(sda) == LOW || digitalRead(scl) == LOW) {
    Serial.printf("  [I2C SDA=%d SCL=%d] Skipped (line held LOW)\n", sda, scl);
    return false;
  }

  Wire.begin(sda, scl);
  Wire.setClock(50000); // 50 kHz safe speed with internal pull-ups
  Wire.setTimeOut(50);
  g_wireActive = true;
  g_mode = modeTag;
  delay(10);

  bool anyAck = false;
  for (uint8_t addr = 0x20; addr <= 0x23; addr++) {
    Wire.beginTransmission(addr);
    if (Wire.endTransmission(true) == 0) {
      anyAck = true;
      g_i2cAddr = addr;
      uint8_t rev = readReg(REG_REVID);
      Serial.printf("  [I2C SDA=%d SCL=%d] ACK at 0x%02X -> REVID = 0x%02X\n", sda, scl, addr, rev);
      if (validRev(rev)) return true;
    }
  }
  if (!anyAck) {
    Serial.printf("  [I2C SDA=%d SCL=%d] No RM3100 found at 0x20..0x23\n", sda, scl);
  }
  return false;
}

bool detectRM3100() {
  Serial.println("\n------------------------------------------------------------");
  Serial.println("Scanning for PNI RM3100...");
  Serial.printf("  DRDY Pin (GPIO %d) = %s\n", PIN_DRDY, digitalRead(PIN_DRDY) ? "HIGH" : "LOW");

  // 1. Software SPI Normal (MOSI=23, MISO=19, SCK=18, CS=5)
  g_mode = MODE_SOFT_SPI_NORMAL;
  softSpiSetup(PIN_MOSI, PIN_MISO);
  uint8_t r1 = readReg(REG_REVID);
  Serial.printf("  [Test 1: SPI Normal MOSI=23 MISO=19] REVID = 0x%02X\n", r1);
  if (validRev(r1)) return true;

  // 2. Software SPI Swapped (MOSI=19, MISO=23, SCK=18, CS=5)
  g_mode = MODE_SOFT_SPI_SWAPPED;
  softSpiSetup(PIN_MISO, PIN_MOSI);
  uint8_t r2 = readReg(REG_REVID);
  Serial.printf("  [Test 2: SPI Swapped MOSI=19 MISO=23] REVID = 0x%02X\n", r2);
  if (validRev(r2)) return true;

  // 3. I2C on standard pins (SDA=21, SCL=22)
  if (scanI2CPair(PIN_I2C_SDA, PIN_I2C_SCL, MODE_I2C_21_22, false)) return true;

  // 4. I2C on SPI-wired pins (SDA=23, SCL=18)
  if (scanI2CPair(PIN_MOSI, PIN_SCK, MODE_I2C_23_18, true)) return true;

  g_mode = MODE_NONE;
  Serial.println(">>> RM3100 NOT FOUND! Check 3.3V, GND, Soldering & Pin 1 vs Pin 8! <<<");
  return false;
}

void initRM3100() {
  Serial.println("\n============================================================");
  Serial.print("SUCCESS! PNI RM3100 DETECTED via: ");
  if (g_mode == MODE_SOFT_SPI_NORMAL)  Serial.println("SPI (MOSI=23, MISO=19, SCK=18, CS=5)");
  if (g_mode == MODE_SOFT_SPI_SWAPPED) Serial.println("SPI SWAPPED (MOSI=19, MISO=23, SCK=18, CS=5)");
  if (g_mode == MODE_I2C_21_22)        Serial.printf("I2C (SDA=21, SCL=22, Addr=0x%02X)\n", g_i2cAddr);
  if (g_mode == MODE_I2C_23_18)        Serial.printf("I2C (SDA=23, SCL=18, Addr=0x%02X)\n", g_i2cAddr);
  Serial.println("============================================================");

  // Set Cycle Count = 200 (0x00C8) on X, Y, Z -> Gain = 75 LSB/uT
  writeReg(REG_CMM, 0x00);
  delay(5);
  writeReg(0x04, 0x00); writeReg(0x05, 0xC8); // CCX = 200
  writeReg(0x06, 0x00); writeReg(0x07, 0xC8); // CCY = 200
  writeReg(0x08, 0x00); writeReg(0x09, 0xC8); // CCZ = 200

  uint16_t ccx = ((uint16_t)readReg(0x04) << 8) | readReg(0x05);
  Serial.printf("Cycle Count Readback CCX = %u (Expected 200)\n", ccx);

  // Run Built-In Self-Test (BIST)
  writeReg(REG_BIST, 0x8F);
  writeReg(REG_POLL, 0x70);
  delay(80);
  uint8_t bist = readReg(REG_BIST);
  Serial.printf("BIST Coil Check -> X:%s | Y:%s | Z:%s\n",
                (bist & 0x10) ? "PASS" : "FAIL",
                (bist & 0x20) ? "PASS" : "FAIL",
                (bist & 0x40) ? "PASS" : "FAIL");
  writeReg(REG_BIST, 0x00);

  // Start Continuous Measurement Mode (37 Hz)
  writeReg(REG_TMRC, 0x96);
  writeReg(REG_CMM, 0x79);
  Serial.println("\n--- LIVE MAGNETOMETER READINGS (microTesla, uT) ---");
}

int32_t toSigned24(uint8_t b2, uint8_t b1, uint8_t b0) {
  int32_t v = ((int32_t)b2 << 16) | ((int32_t)b1 << 8) | (int32_t)b0;
  if (v & 0x00800000) v |= 0xFF000000;
  return v;
}

void setup() {
  Serial.begin(115200);
  delay(800);
  pinMode(PIN_DRDY, INPUT);
  Serial.println("\n=== PNI RM3100 SERIAL MONITOR TESTER ===");

  if (detectRM3100()) {
    initRM3100();
  }
}

void loop() {
  if (g_mode == MODE_NONE) {
    delay(3000);
    if (detectRM3100()) {
      initRM3100();
    }
    return;
  }

  // Wait for DRDY pin OR STATUS register bit 7
  if (digitalRead(PIN_DRDY) == HIGH || (readReg(REG_STATUS) & 0x80)) {
    uint8_t raw[9];
    readBytes(REG_MX, raw, 9);

    int32_t cx = toSigned24(raw[0], raw[1], raw[2]);   // untouched raw counts
    int32_t cy = toSigned24(raw[3], raw[4], raw[5]);
    int32_t cz = toSigned24(raw[6], raw[7], raw[8]);
    float bx = (float)cx / GAIN_CC200;
    float by = (float)cy / GAIN_CC200;
    float bz = (float)cz / GAIN_CC200;
    float total = sqrtf(bx * bx + by * by + bz * bz);

    Serial.printf("X: %8.2f uT | Y: %8.2f uT | Z: %8.2f uT | Total |B|: %7.2f uT  (raw: %ld, %ld, %ld) gain: %.2f\n",
                  bx, by, bz, total, (long)cx, (long)cy, (long)cz, GAIN_CC200);
    delay(150);
  }
}
