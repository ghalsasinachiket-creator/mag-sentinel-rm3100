/**
 * MAG-SENTINEL RM3100 v3.1 — PNI Datasheet Calibration + Human/False-Alarm Guard Profiles
 */

const RM3100_FACTORY_PROFILES = {
  clean_field: {
    id: "clean_field",
    name: "HUMAN/CLUTTER GUARD (250 nT • CC400)",
    description: "Ignores human body, hand vibration & room drift; cleanly detects steel metal & buried casings.",
    cycleCount: 400,
    rateHz: 25,
    thresholdUT: 0.25,
    weakWatchUT: 0.11,
    cfarSigmaMult: 5.0,
    calRefDistM: 0.25,
    calRefDeltaBUT: 4.5,
    sweepSpeedMS: 0.32,
    sensorHeightM: 0.06,
    autoBaselineGuard: true,
    minPersistFrames: 4,
    hardIron: [0.0, 0.0, 0.0],
    softIronScale: [1.0, 1.0, 1.0]
  },
  pni_ultra: {
    id: "pni_ultra",
    name: "MICRO PIN ULTRA (100 nT • CC400)",
    description: "High sensitivity (6.67 nT/LSB) for small steel pins, screws & springs.",
    cycleCount: 400,
    rateHz: 25,
    thresholdUT: 0.10,
    weakWatchUT: 0.045,
    cfarSigmaMult: 4.0,
    calRefDistM: 0.22,
    calRefDeltaBUT: 3.5,
    sweepSpeedMS: 0.28,
    sensorHeightM: 0.05,
    autoBaselineGuard: true,
    minPersistFrames: 3,
    hardIron: [0.0, 0.0, 0.0],
    softIronScale: [1.0, 1.0, 1.0]
  },
  pni_extreme: {
    id: "pni_extreme",
    name: "EXTREME DETAIL (60 nT • CC800)",
    description: "Maximum RM3100 resolution (3.39 nT/LSB) for deep/minute ferrous targets.",
    cycleCount: 800,
    rateHz: 16,
    thresholdUT: 0.06,
    weakWatchUT: 0.028,
    cfarSigmaMult: 3.6,
    calRefDistM: 0.20,
    calRefDeltaBUT: 2.2,
    sweepSpeedMS: 0.22,
    sensorHeightM: 0.05,
    autoBaselineGuard: true,
    minPersistFrames: 3,
    hardIron: [0.0, 0.0, 0.0],
    softIronScale: [1.0, 1.0, 1.0]
  },
  uxo_heavy: {
    id: "uxo_heavy",
    name: "HEAVY UXO / AT MINE (600 nT • Soil Reject)",
    description: "Suppresses small debris & red soil; locks strictly onto large steel bodies.",
    cycleCount: 400,
    rateHz: 25,
    thresholdUT: 0.60,
    weakWatchUT: 0.25,
    cfarSigmaMult: 6.0,
    calRefDistM: 0.30,
    calRefDeltaBUT: 8.2,
    sweepSpeedMS: 0.40,
    sensorHeightM: 0.10,
    autoBaselineGuard: true,
    minPersistFrames: 4,
    hardIron: [0.0, 0.0, 0.0],
    softIronScale: [1.0, 1.0, 1.0]
  }
};

class CalibrationManager {
  /**
   * @param {string} storageKey localStorage key. Each sensor of an array keeps its own
   *   hard/soft-iron calibration, so each gets its own key (S1 keeps the v3.x key).
   */
  constructor(storageKey = "rm3100_cal_v31") {
    this.storageKey = storageKey;
    this.activeProfile = { ...RM3100_FACTORY_PROFILES.clean_field };
    this.hardIron = [0, 0, 0];
    this.softIronScale = [1, 1, 1];
    this.spinCalActive = false;
    this.spinBounds = null;
    this.spinSamples = 0;
    this.loadSavedCustom();
  }

  getProfiles() { return RM3100_FACTORY_PROFILES; }

  applyPreset(id, engine) {
    const p = RM3100_FACTORY_PROFILES[id] || RM3100_FACTORY_PROFILES.clean_field;
    // A sensitivity preset only changes thresholds: keep this sensor's saved 3D (iron) calibration.
    this.activeProfile = { ...p, hardIron: [...this.hardIron], softIronScale: [...this.softIronScale] };
    this.syncToEngine(engine);
    this.saveCustom();
    return this.activeProfile;
  }

  syncToEngine(engine) {
    if (!engine) return;
    engine.config.thresholdUT = this.activeProfile.thresholdUT;
    engine.config.weakWatchUT = this.activeProfile.weakWatchUT;
    engine.config.cfarSigmaMult = this.activeProfile.cfarSigmaMult;
    engine.config.calRefDistM = this.activeProfile.calRefDistM;
    engine.config.calRefDeltaBUT = this.activeProfile.calRefDeltaBUT;
    engine.config.sweepSpeedMS = this.activeProfile.sweepSpeedMS;
    engine.config.sensorHeightM = this.activeProfile.sensorHeightM;
    engine.config.autoBaselineGuard = this.activeProfile.autoBaselineGuard !== false;
    engine.config.minPersistFrames = this.activeProfile.minPersistFrames || 4;
  }

  correctSample(rawX, rawY, rawZ) {
    if (this.spinCalActive) this.feedSpinSample(rawX, rawY, rawZ);
    return {
      x: (rawX - this.hardIron[0]) * this.softIronScale[0],
      y: (rawY - this.hardIron[1]) * this.softIronScale[1],
      z: (rawZ - this.hardIron[2]) * this.softIronScale[2]
    };
  }

  startSpinCalibration() {
    this.spinCalActive = true;
    this.spinSamples = 0;
    this.spinBounds = {
      minX: Infinity, maxX: -Infinity,
      minY: Infinity, maxY: -Infinity,
      minZ: Infinity, maxZ: -Infinity
    };
  }

  feedSpinSample(x, y, z) {
    const b = this.spinBounds;
    if (!b) return;
    if (x < b.minX) b.minX = x; if (x > b.maxX) b.maxX = x;
    if (y < b.minY) b.minY = y; if (y > b.maxY) b.maxY = y;
    if (z < b.minZ) b.minZ = z; if (z > b.maxZ) b.maxZ = z;
    this.spinSamples++;
  }

  finishSpinCalibration() {
    this.spinCalActive = false;
    const b = this.spinBounds;
    if (!b || this.spinSamples < 25) {
      return { ok: false, msg: "Not enough live samples collected during Figure-8 spin." };
    }
    const hx = (b.maxX + b.minX) * 0.5;
    const hy = (b.maxY + b.minY) * 0.5;
    const hz = (b.maxZ + b.minZ) * 0.5;
    const rx = Math.max(5, (b.maxX - b.minX) * 0.5);
    const ry = Math.max(5, (b.maxY - b.minY) * 0.5);
    const rz = Math.max(5, (b.maxZ - b.minZ) * 0.5);
    const avgR = (rx + ry + rz) / 3.0;

    this.hardIron = [hx, hy, hz];
    this.softIronScale = [
      Math.max(0.7, Math.min(1.4, avgR / rx)),
      Math.max(0.7, Math.min(1.4, avgR / ry)),
      Math.max(0.7, Math.min(1.4, avgR / rz))
    ];
    this.activeProfile.hardIron = [...this.hardIron];
    this.activeProfile.softIronScale = [...this.softIronScale];
    this.saveCustom();
    return { ok: true, hardIron: this.hardIron, softIronScale: this.softIronScale, samples: this.spinSamples };
  }

  saveCustom() {
    try { localStorage.setItem(this.storageKey, JSON.stringify(this.activeProfile)); } catch (_) {}
  }

  loadSavedCustom() {
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.thresholdUT === "number") {
        this.activeProfile = { ...this.activeProfile, ...parsed };
        if (Array.isArray(parsed.hardIron)) this.hardIron = [...parsed.hardIron];
        if (Array.isArray(parsed.softIronScale)) this.softIronScale = [...parsed.softIronScale];
      }
    } catch (_) {}
  }

  exportJSON() {
    return JSON.stringify({
      sensor: "PNI RM3100",
      datasheetSource: "PNI Sensor Corporation Official RM3100 User Manual",
      factoryGainTable_LSB_per_uT: { CC50: 20, CC100: 38, CC200: 75, CC400: 150, CC800: 295 },
      profile: this.activeProfile
    }, null, 2);
  }

  importJSON(jsonText, engine) {
    const data = JSON.parse(jsonText);
    const p = data.profile || data;
    if (typeof p.thresholdUT !== "number") throw new Error("Invalid calibration JSON");
    this.activeProfile = { ...RM3100_FACTORY_PROFILES.clean_field, ...p };
    this.hardIron = Array.isArray(p.hardIron) ? [...p.hardIron] : [0, 0, 0];
    this.softIronScale = Array.isArray(p.softIronScale) ? [...p.softIronScale] : [1, 1, 1];
    this.syncToEngine(engine);
    this.saveCustom();
    return this.activeProfile;
  }
}

window.RM3100_FACTORY_PROFILES = RM3100_FACTORY_PROFILES;
window.CalibrationManager = CalibrationManager;
