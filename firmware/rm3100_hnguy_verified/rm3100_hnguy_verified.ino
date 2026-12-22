/*
 * ============================================================================
 *  PNI RM3100 — Proven GitHub Reference Code (hnguy169 / PNI Official Spec)
 *  Adapted for ESP32 / Clone ESP32 (Works in BOTH I2C Mode & Pure SPI Mode)
 *  Open Arduino IDE -> Serial Monitor -> 115200 baud
 * ============================================================================
 *
 *  CHOOSE MODE BELOW:
 *    #define USE_I2C 1   -> RECOMMENDED FOR CLONE ESP32 (Only 4 wires to ESP32!)
 *    #define USE_I2C 0   -> Pure Hardware SPI Mode (Keep your current SPI wires)
 *
 *  --- WIRING FOR I2C MODE (USE_I2C = 1) ---
 *    RM3100 Pin 1 (CS/SA0)   -> GND
 *    RM3100 Pin 2 (MOSI/SDA) -> ESP32 GPIO 21 (D21)
 *    RM3100 Pin 3 (MISO/SA1) -> GND
 *    RM3100 Pin 4 (SCK/SCL)  -> ESP32 GPIO 22 (D22)
 *    RM3100 Pin 5 (3.3V)     -> ESP32 3V3   (STRICT 3.3V!)
 *    RM3100 Pin 6 (GND)      -> ESP32 GND
 *    RM3100 Pin 7 (DRDY)     -> ESP32 GPIO 4 (optional)
 *    RM3100 Pin 8 (I2C/SPI)  -> ESP32 3V3   (HIGH = I2C Mode!)
 *
 *  --- WIRING FOR SPI MODE (USE_I2C = 0) ---
 *    RM3100 Pin 1 (CS/SA0)   -> ESP32 GPIO 5  (D5)
 *    RM3100 Pin 2 (MOSI/SDA) -> ESP32 GPIO 23 (D23)
 *    RM3100 Pin 3 (MISO/SA1) -> ESP32 GPIO 19 (D19)
 *    RM3100 Pin 4 (SCK/SCL)  -> ESP32 GPIO 18 (D18)
 *    RM3100 Pin 5 (3.3V)     -> ESP32 3V3   (STRICT 3.3V!)
 *    RM3100 Pin 6 (GND)      -> ESP32 GND
 *    RM3100 Pin 7 (DRDY)     -> ESP32 GPIO 4  (D4)
 *    RM3100 Pin 8 (I2C/SPI)  -> ESP32 GND   (LOW = SPI Mode!)
 * ============================================================================
 */

#include <Arduino.h>
#include <Wire.h>
#include <SPI.h>
#include <math.h>

// >>> SET 1 FOR I2C MODE (RECOMMENDED!), OR 0 FOR SPI MODE <<<
#define USE_I2C     1

// Pins
#define I2C_SDA     21
#define I2C_SCL     22
#define SPI_CS      5
#define SPI_SCK     18
#define SPI_MISO    19
#define SPI_MOSI    23
#define PIN_DRDY    4

// RM3100 Register Addresses (Official PNI Datasheet)
#define RM3100_POLL_REG    0x00
#define RM3100_CMM_REG     0x01
#define RM3100_CCX1_REG    0x04
#define RM3100_TMRC_REG    0x0B
#define RM3100_MX_REG      0x24
#define RM3100_BIST_REG    0x33
#define RM3100_STATUS_REG  0x34
#define RM3100_REVID_REG   0x36  // Always returns 0x22 on healthy RM3100

uint8_t rm3100Addr = 0x20;       // Auto-detected between 0x20..0x23 in I2C mode
const uint16_t CYCLE_COUNT = 200;
const float GAIN = (0.3671f * CYCLE_COUNT) + 1.5f; // ~74.92 LSB/uT

// ===================== REGISTER READ / WRITE =====================
void writeReg(uint8_t reg, uint8_t val) {
#if USE_I2C
  Wire.beginTransmission(rm3100Addr);
  Wire.write(reg);
  Wire.write(val);
  Wire.endTransmission(true);
#else
  SPI.beginTransaction(SPISettings(500000, MSBFIRST, SPI_MODE0));
  digitalWrite(SPI_CS, LOW);
  delayMicroseconds(5);
  SPI.transfer(reg & 0x7F);
  SPI.transfer(val);
  delayMicroseconds(5);
  digitalWrite(SPI_CS, HIGH);
  SPI.endTransaction();
#endif
}

uint8_t readReg(uint8_t reg) {
#if USE_I2C
  Wire.beginTransmission(rm3100Addr);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return 0x00;
  if (Wire.requestFrom(rm3100Addr, (uint8_t)1) < 1) return 0x00;
  return Wire.read();
#else
  SPI.beginTransaction(SPISettings(500000, MSBFIRST, SPI_MODE0));
  digitalWrite(SPI_CS, LOW);
  delayMicroseconds(5);
  SPI.transfer(reg | 0x80);
  uint8_t val = SPI.transfer(0x00);
  delayMicroseconds(5);
  digitalWrite(SPI_CS, HIGH);
  SPI.endTransaction();
  return val;
#endif
}

void readMeasurements(uint8_t *buf9) {
#if USE_I2C
  Wire.beginTransmission(rm3100Addr);
  Wire.write(RM3100_MX_REG);
  Wire.endTransmission(false);
  Wire.requestFrom(rm3100Addr, (uint8_t)9);
  for (int i = 0; i < 9; i++) buf9[i] = Wire.available() ? Wire.read() : 0;
#else
  SPI.beginTransaction(SPISettings(500000, MSBFIRST, SPI_MODE0));
  digitalWrite(SPI_CS, LOW);
  delayMicroseconds(5);
  SPI.transfer(RM3100_MX_REG | 0x80);
  for (int i = 0; i < 9; i++) buf9[i] = SPI.transfer(0x00);
  delayMicroseconds(5);
  digitalWrite(SPI_CS, HIGH);
  SPI.endTransaction();
#endif
}

int32_t decode24(uint8_t b2, uint8_t b1, uint8_t b0) {
  int32_t v = ((int32_t)b2 << 16) | ((int32_t)b1 << 8) | b0;
  if (v & 0x00800000) v |= 0xFF000000;
  return v;
}

void changeCycleCount(uint16_t cc) {
  uint8_t msb = (cc >> 8) & 0xFF;
  uint8_t lsb = cc & 0xFF;
  writeReg(0x04, msb); writeReg(0x05, lsb); // CCX
  writeReg(0x06, msb); writeReg(0x07, lsb); // CCY
  writeReg(0x08, msb); writeReg(0x09, lsb); // CCZ
}

// ===================== SETUP =====================
void setup() {
  Serial.begin(115200);
  delay(1000);
  pinMode(PIN_DRDY, INPUT);

  Serial.println("\n================================================");
  Serial.println("  PNI RM3100 — PROVEN ESP32 REFERENCE READER");
  Serial.println("================================================");

#if USE_I2C
  Serial.println("Mode: I2C (SDA=GPIO21, SCL=GPIO22, I2C/SPI pin -> 3.3V)");
  Wire.begin(I2C_SDA, I2C_SCL);
  Wire.setClock(100000); // 100 kHz (works even without external pull-ups)
  Wire.setTimeOut(50);

  // Full I2C bus scan (0x08 .. 0x77)
  Serial.println("Scanning I2C bus (0x08..0x77)...");
  int foundCount = 0;
  for (uint8_t addr = 0x08; addr <= 0x77; addr++) {
    Wire.beginTransmission(addr);
    if (Wire.endTransmission(true) == 0) {
      Serial.printf("  >>> I2C DEVICE FOUND at address 0x%02X <<<\n", addr);
      foundCount++;
      if (addr >= 0x20 && addr <= 0x23) rm3100Addr = addr;
    }
  }
  if (foundCount == 0) {
    Serial.println("  [!] ZERO I2C devices found on GPIO 21/22!");
    Serial.println("      Check: Pin5=3.3V, Pin6=GND, Pin8(I2C/SPI)=3.3V, Pin2=GPIO21, Pin4=GPIO22.");
  }
#else
  Serial.println("Mode: Pure Hardware SPI (SCK=18, MISO=19, MOSI=23, CS=5, I2C/SPI -> GND)");
  pinMode(SPI_CS, OUTPUT);
  digitalWrite(SPI_CS, HIGH);
  SPI.begin(SPI_SCK, SPI_MISO, SPI_MOSI, -1);
  delay(20);
#endif

  // Read REVID (Expected: 0x22) and Power-On Default CCX (Expected: 200)
  uint8_t revid = readReg(RM3100_REVID_REG);
  uint16_t defaultCCX = ((uint16_t)readReg(0x04) << 8) | readReg(0x05);

  Serial.printf("REVID (0x36)       = 0x%02X  (Expected: 0x22)\n", revid);
  Serial.printf("Default CCX (0x04) = %u     (Expected: 200)\n", defaultCCX);

  if (revid == 0x22) {
    Serial.println(">>> SUCCESS! RM3100 DETECTED & HEALTHY! <<<");
  } else {
    Serial.println(">>> WARNING: RM3100 DID NOT RETURN 0x22! <<<");
  }

  // Configure Cycle Count = 200, Continuous Mode 37 Hz
  writeReg(RM3100_CMM_REG, 0x00);
  delay(5);
  changeCycleCount(CYCLE_COUNT);

  // Run Built-In Self-Test (BIST)
  writeReg(RM3100_BIST_REG, 0x8F);
  writeReg(RM3100_POLL_REG, 0x70);
  delay(80);
  uint8_t bist = readReg(RM3100_BIST_REG);
  Serial.printf("BIST Coils -> X:%s  Y:%s  Z:%s  (raw=0x%02X)\n",
                (bist & 0x10) ? "PASS" : "FAIL",
                (bist & 0x20) ? "PASS" : "FAIL",
                (bist & 0x40) ? "PASS" : "FAIL",
                bist);
  writeReg(RM3100_BIST_REG, 0x00);

  // Enable Continuous Measurement Mode on X, Y, Z
  writeReg(RM3100_TMRC_REG, 0x96); // ~37 Hz
  writeReg(RM3100_CMM_REG, 0x79);  // All 3 axes continuous
  Serial.println("\n--- LIVE RM3100 READINGS ---");
}

// ===================== LOOP =====================
void loop() {
  // Poll using either DRDY pin OR STATUS register (works even if DRDY is unplugged!)
  uint8_t status = readReg(RM3100_STATUS_REG);
  if (digitalRead(PIN_DRDY) == HIGH || (status & 0x80)) {
    uint8_t buf[9];
    readMeasurements(buf);

    int32_t rx = decode24(buf[0], buf[1], buf[2]);
    int32_t ry = decode24(buf[3], buf[4], buf[5]);
    int32_t rz = decode24(buf[6], buf[7], buf[8]);

    float x = (float)rx / GAIN;
    float y = (float)ry / GAIN;
    float z = (float)rz / GAIN;
    float mag = sqrtf(x * x + y * y + z * z);

    // "(raw: ...)" = untouched 24-bit register counts; "gain:" lets the PC app do counts / gain itself
    Serial.printf("X: %7.2f uT | Y: %7.2f uT | Z: %7.2f uT | Total: %6.2f uT  (raw: %ld, %ld, %ld) gain: %.2f\n",
                  x, y, z, mag, (long)rx, (long)ry, (long)rz, GAIN);
  } else {
    // Re-trigger single poll fallback in case CMM wasn't latched
    writeReg(RM3100_POLL_REG, 0x70);
    delay(40);
    uint8_t rev = readReg(RM3100_REVID_REG);
    if (rev != 0x22) {
      Serial.printf("[WAIT] No sensor reply (REVID=0x%02X, STATUS=0x%02X, DRDY=%d)\n",
                    rev, status, digitalRead(PIN_DRDY));
      delay(1500);
    }
  }
  delay(150);
}
