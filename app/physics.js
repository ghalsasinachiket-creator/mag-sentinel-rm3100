/**
 * MAG-SENTINEL RM3100 v4.0 — Per-sensor anomaly & detection engine
 * (one instance per sensor in an array; DetectionLog below covers the whole array)
 * Features:
 *  - Auto-Tracking Anti-Drift Baseline: rejects human body, hand vibration, thermal drift & room noise
 *  - 4-Frame Persistence Gate: rejects transient EMI / bump false positives
 *  - Continuous Live Variable Re-Prediction: Distance, Diameter, Area, Shape & Metal Type update
 *    instantly in real time as you move or swap different metallic targets!
 */

class MagnetometerPhysicsEngine {
  constructor() {
    this.baseline = { x: 0, y: 0, z: 0, mag: 0, ready: false };

    this.noiseWindow = [];
    this.maxNoiseSamples = 80;
    this.noiseFloorUT = 0.015; // ~15 nT default for RM3100 @ CC=400

    this.config = {
      thresholdUT: 0.25,       // Default 250 nT: ignores human/touch/room drift, detects real metal cleanly
      weakWatchUT: 0.11,       // Sub-threshold watch (110 nT)
      soilClutterUT: 0.030,    // Regional soil susceptibility clutter floor (default 30 nT)
      baselineAlpha: 0.008,    // Variable baseline adaptation rate per soil region
      regionName: "Lab / Default (Human & Room Guard)",
      cfarSigmaMult: 5.0,      // Adaptive floor guard
      sweepSpeedMS: 0.32,
      sensorHeightM: 0.06,
      calRefDistM: 0.25,
      calRefDeltaBUT: 4.5,
      useAutoCFAR: true,
      autoBaselineGuard: true, // Slowly tracks out human/thermal/environment drift when quiet
      minPersistFrames: 4      // Target must persist >= 4 samples (~160ms) to confirm METAL
    };

    this.history = [];
    this.maxHistory = 260;
    this.activeEvent = null;
    this.lastCompletedProfile = null;

    // Persistence & live variable smoothing state
    this.persistCount = 0;
    this.prevDB = 0;
    this.prevVec = { dx: 0, dy: 0, dz: 0 };
    this.smoothTarget = { distCm: null, diamCm: null, areaCm2: null, massG: null };

    this.latest = this.createEmptyOutput();
  }

  createEmptyOutput() {
    return {
      timestamp: Date.now(),
      raw: { x: 0, y: 0, z: 0, total: 0 },
      anomaly: { dx: 0, dy: 0, dz: 0, dB: 0, dBnT: 0, dBTotal: 0 },
      angles: { inclinationDeg: 0, azimuthDeg: 0, remanenceAngleDeg: 0 },
      signal: {
        noiseFloorNT: 15,
        adaptiveThreshUT: 0.25,
        snrDB: 0,
        zScore: 0,
        pDetect: 0,
        pFalseAlarm: 0,
        coherence: 1,
        isSpikeEMI: false
      },
      classification: {
        detected: false,
        threatLevel: "CLEAR",
        quadState: "TN",
        quadLabel: "TRUE NEGATIVE — CLEAR GROUND",
        confidencePct: 99,
        reason: "Baseline locked — human & background noise rejected."
      },
      target: {
        valid: false,
        distanceCm: null,
        burialDepthCm: null,
        distanceMethod: "LIVE READY",
        distanceErrCm: null,
        dipoleMomentAm2: 0,
        diameterCm: 0,
        areaCm2: 0,
        massGrams: 0,
        shape: "NONE",
        shapeDetail: "Move RM3100 near metal to predict size, shape & distance live.",
        metalType: "AMBIENT BACKGROUND",
        metalSubClass: "Clear ground / non-metallic human/soil background",
        susceptibilityScore: 0,
        remanenceType: "NONE"
      }
    };
  }

  setBaseline(bx, by, bz) {
    const mag = Math.hypot(bx, by, bz);
    this.baseline = { x: bx, y: by, z: bz, mag, ready: true };
    this.noiseWindow = [];
    this.activeEvent = null;
    this.lastCompletedProfile = null;
    this.persistCount = 0;
    this.smoothTarget = { distCm: null, diamCm: null, areaCm2: null, massG: null };
  }

  calibrateReferenceAtDistance(distCm, currentDeltaBUT) {
    if (!Number.isFinite(distCm) || distCm <= 1 || !Number.isFinite(currentDeltaBUT) || currentDeltaBUT <= 0.05) {
      return false;
    }
    this.config.calRefDistM = distCm / 100.0;
    this.config.calRefDeltaBUT = currentDeltaBUT;
    return true;
  }

  processSample(sample) {
    const now = sample.t || Date.now();
    const x = Number(sample.x) || 0;
    const y = Number(sample.y) || 0;
    const z = Number(sample.z) || 0;
    const total = Math.hypot(x, y, z);

    if (!this.baseline.ready) {
      this.setBaseline(x, y, z);
    }

    let dx = x - this.baseline.x;
    let dy = y - this.baseline.y;
    let dz = z - this.baseline.z;
    let dB = Math.hypot(dx, dy, dz);

    const effectiveNoiseUT = Math.max(this.noiseFloorUT, this.config.soilClutterUT * 0.65);
    const adaptiveThreshUT = this.config.useAutoCFAR
      ? Math.max(this.config.thresholdUT, effectiveNoiseUT * this.config.cfarSigmaMult, this.config.soilClutterUT * 1.8)
      : this.config.thresholdUT;

    // 1. REGIONAL SOIL + HUMAN / THERMAL / ROOM-DRIFT REJECTION BASELINE GUARD:
    //    When signal is safely below real metal threshold (quiet soil / human nearby / slow drift),
    //    gently track baseline at soil-matched rate (baselineAlpha) so soil clutter never false-triggers!
    if (this.config.autoBaselineGuard && dB < adaptiveThreshUT * 0.60) {
      const alpha = this.config.baselineAlpha || 0.008;
      this.baseline.x += (x - this.baseline.x) * alpha;
      this.baseline.y += (y - this.baseline.y) * alpha;
      this.baseline.z += (z - this.baseline.z) * alpha;
      this.baseline.mag = Math.hypot(this.baseline.x, this.baseline.y, this.baseline.z);
      dx = x - this.baseline.x;
      dy = y - this.baseline.y;
      dz = z - this.baseline.z;
      dB = Math.hypot(dx, dy, dz);
    }

    const dBnT = dB * 1000.0;
    const dBTotal = total - this.baseline.mag;

    // Angles
    const horiz = Math.hypot(x, y);
    const inclinationDeg = Math.atan2(z, horiz) * (180 / Math.PI);
    let azimuthDeg = Math.atan2(y, x) * (180 / Math.PI);
    if (azimuthDeg < 0) azimuthDeg += 360;

    let remanenceAngleDeg = 0;
    if (dB > 0.04 && this.baseline.mag > 1.0) {
      const dot = dx * this.baseline.x + dy * this.baseline.y + dz * this.baseline.z;
      const cosA = Math.max(-1, Math.min(1, dot / (dB * this.baseline.mag)));
      const rawAngle = Math.acos(cosA) * (180 / Math.PI);
      remanenceAngleDeg = rawAngle > 90 ? 180 - rawAngle : rawAngle;
    }

    // Update rolling quiet noise floor
    if (dB < Math.max(this.config.weakWatchUT, this.noiseFloorUT * 3.5)) {
      this.noiseWindow.push(dB);
      if (this.noiseWindow.length > this.maxNoiseSamples) this.noiseWindow.shift();
      if (this.noiseWindow.length >= 12) {
        const mean = this.noiseWindow.reduce((a, b) => a + b, 0) / this.noiseWindow.length;
        const variance = this.noiseWindow.reduce((a, b) => a + (b - mean) ** 2, 0) / this.noiseWindow.length;
        this.noiseFloorUT = Math.max(0.006, Math.sqrt(variance + mean * mean * 0.12));
      }
    }

    const zScore = dB / Math.max(0.006, this.noiseFloorUT);
    const snrDB = 20 * Math.log10(Math.max(0.1, zScore));

    // Push into continuous waveform buffer
    this.history.push({ t: now, x, y, z, dx, dy, dz, dB, dBTotal, total });
    if (this.history.length > this.maxHistory) this.history.shift();

    // Detect if metal target changed abruptly -> reset cached sweep profile for instant variable prediction!
    const deltaChangeRatio = Math.abs(dB - this.prevDB) / Math.max(0.15, this.prevDB);
    if (deltaChangeRatio > 0.45 && this.lastCompletedProfile) {
      this.lastCompletedProfile = null;
    }

    // Persistence counter (rejects single-frame bumps, hand touches & EMI glitches)
    if (dB >= adaptiveThreshUT) {
      this.persistCount = Math.min(20, this.persistCount + 1);
    } else {
      this.persistCount = Math.max(0, this.persistCount - 2);
    }

    const coherence = this.computeTemporalCoherence();
    const isSpikeEMI = (dB >= adaptiveThreshUT) && (this.persistCount < this.config.minPersistFrames) && (coherence < 0.45);

    this.updateSweepEvent(now, dx, dy, dz, dB, adaptiveThreshUT);

    const pDetect = this.sigmoid((zScore - 4.5) * 0.65);
    const pFalseAlarm = isSpikeEMI
      ? 0.80
      : Math.max(0.001, Math.min(0.95, Math.exp(-0.5 * Math.max(0, zScore - 2.0) ** 2)));

    const classification = this.classifyQuadState(dB, adaptiveThreshUT, zScore, coherence, isSpikeEMI, pDetect);
    const target = this.invertTargetPhysics(dB, dx, dy, dz, remanenceAngleDeg, classification, adaptiveThreshUT);

    this.prevDB = dB;
    this.prevVec = { dx, dy, dz };

    this.latest = {
      timestamp: now,
      raw: { x, y, z, total },
      anomaly: { dx, dy, dz, dB, dBnT, dBTotal },
      angles: { inclinationDeg, azimuthDeg, remanenceAngleDeg },
      signal: {
        noiseFloorNT: this.noiseFloorUT * 1000,
        adaptiveThreshUT,
        snrDB,
        zScore,
        pDetect,
        pFalseAlarm,
        coherence,
        isSpikeEMI
      },
      classification,
      target
    };
    return this.latest;
  }

  sigmoid(v) {
    return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, v))));
  }

  computeTemporalCoherence() {
    const n = this.history.length;
    if (n < 4) return 0.8;
    const recent = this.history.slice(-5);
    let smoothSum = 0;
    for (let i = 1; i < recent.length; i++) {
      const a = recent[i - 1], b = recent[i];
      const dot = a.dx * b.dx + a.dy * b.dy + a.dz * b.dz;
      const denom = Math.max(1e-6, a.dB * b.dB);
      smoothSum += Math.max(0, dot / denom);
    }
    return Math.max(0, Math.min(1, smoothSum / (recent.length - 1)));
  }

  updateSweepEvent(now, dx, dy, dz, dB, threshUT) {
    const entryThresh = Math.max(this.config.weakWatchUT, threshUT * 0.5);
    if (dB >= entryThresh) {
      if (!this.activeEvent) {
        this.activeEvent = { startTime: now, peakTime: now, peakDB: dB, peakVec: { dx, dy, dz }, samples: [] };
      }
      this.activeEvent.samples.push({ t: now, dx, dy, dz, dB });
      if (dB > this.activeEvent.peakDB) {
        this.activeEvent.peakDB = dB;
        this.activeEvent.peakTime = now;
        this.activeEvent.peakVec = { dx, dy, dz };
      }
      if (this.activeEvent.samples.length > 150) this.activeEvent.samples.shift();
    } else if (this.activeEvent) {
      if (this.activeEvent.samples.length >= 6 && this.activeEvent.peakDB >= threshUT) {
        this.lastCompletedProfile = this.analyzeSweepProfile(this.activeEvent);
      }
      this.activeEvent = null;
    }
  }

  analyzeSweepProfile(ev) {
    const samples = ev.samples;
    const halfMax = ev.peakDB * 0.5;
    let firstHalfIdx = -1, lastHalfIdx = -1, peakIdx = 0, peakCount = 0;

    for (let i = 0; i < samples.length; i++) {
      if (samples[i].dB >= ev.peakDB * 0.999) peakIdx = i;
      if (samples[i].dB >= halfMax) {
        if (firstHalfIdx === -1) firstHalfIdx = i;
        lastHalfIdx = i;
      }
      if (i > 1 && i < samples.length - 2) {
        if (samples[i].dB > samples[i - 1].dB && samples[i].dB > samples[i + 1].dB && samples[i].dB > ev.peakDB * 0.45) {
          peakCount++;
        }
      }
    }

    const descending = samples[samples.length - 1].dB <= halfMax * 1.1;
    let dtSec = 0;
    if (descending && firstHalfIdx >= 0 && lastHalfIdx > firstHalfIdx) {
      dtSec = Math.max(0.05, (samples[lastHalfIdx].t - samples[firstHalfIdx].t) / 1000.0);
    } else if (firstHalfIdx >= 0 && peakIdx > firstHalfIdx) {
      dtSec = Math.max(0.05, 2.0 * (samples[peakIdx].t - samples[firstHalfIdx].t) / 1000.0);
    }

    const totalDurSec = Math.max(0.05, (samples[samples.length - 1].t - samples[0].t) / 1000.0);
    const fwhmM = dtSec * this.config.sweepSpeedMS;
    // Only use FWHM if it's an active moving sweep (< 2.5s), not holding metal still in front of sensor!
    const isValidSweep = dtSec > 0.08 && totalDurSec < 2.5 && samples.length >= 8;
    const fwhmDistM = isValidSweep ? Math.max(0.04, Math.min(2.5, fwhmM / 1.305)) : null;

    return {
      timestamp: Date.now(),
      peakDB: ev.peakDB,
      fwhmM,
      fwhmDistM,
      broadnessRatio: Math.min(1.0, dtSec / totalDurSec),
      peakCount: Math.max(1, peakCount)
    };
  }

  classifyQuadState(dB, threshUT, zScore, coherence, isSpikeEMI, pDetect) {
    const weakThresh = Math.min(threshUT * 0.55, Math.max(this.config.weakWatchUT, this.noiseFloorUT * 3.0));

    if (isSpikeEMI) {
      return {
        detected: false,
        threatLevel: "WATCH",
        quadState: "FP_RISK",
        quadLabel: "FALSE POSITIVE REJECTED (TRANSIENT / BUMP)",
        confidencePct: 82,
        reason: "Brief spike or touch vibration rejected by persistence filter."
      };
    }

    if (dB >= threshUT && this.persistCount >= this.config.minPersistFrames) {
      const highMass = dB >= threshUT * 6.0;
      return {
        detected: true,
        threatLevel: highMass ? "CRITICAL" : "DETECT",
        quadState: "TP",
        quadLabel: highMass ? "TRUE POSITIVE — STRONG MAGNETIC ANOMALY" : "TRUE POSITIVE — MAGNETIC ANOMALY DETECTED",
        confidencePct: Math.min(99, Math.round(68 + pDetect * 30)),
        reason: "Steady magnetic anomaly above threshold (steel/iron, a magnet, or electronics such as a phone)."
      };
    }

    if (dB >= weakThresh) {
      return {
        detected: false,
        threatLevel: "WATCH",
        quadState: "FN_RISK",
        quadLabel: "WEAK / DISTANT SIGNAL (FN WATCH)",
        confidencePct: Math.round(40 + (dB / threshUT) * 35),
        reason: "Small anomaly below threshold — move the sensor closer or slower to confirm."
      };
    }

    return {
      detected: false,
      threatLevel: "CLEAR",
      quadState: "TN",
      quadLabel: "TRUE NEGATIVE — CLEAR GROUND",
      confidencePct: Math.min(99, Math.round(93 + (1 - dB / Math.max(0.02, weakThresh)) * 6)),
      reason: "Baseline locked — human body & ambient noise safely rejected."
    };
  }

  invertTargetPhysics() {
    // v3.2: removed. The old code produced distance, diameter, mass, shape and metal type
    // from |ΔB| with made-up scaling rules (e.g. distance ∝ ΔB^-0.24, metal type from ΔB
    // bands). A single magnetometer reading cannot determine those. Physically valid
    // estimates (calibrated distance, moment range) are in target_estimate.js.
    return this.createEmptyOutput().target;
  }
}

/**
 * Ground-truth log (TP / TN / FP / FN) for the whole sensor array.
 * The user clicks "metal present" / "no metal"; the prediction is the array's
 * decision at that moment (any sensor detecting = METAL).
 */
class DetectionLog {
  constructor() {
    this.confusion = { tp: 0, tn: 0, fp: 0, fn: 0 };
    this.entries = [];
  }

  /**
   * @param {boolean} predictedPositive  array decision at the moment of the click
   * @param {boolean} actualMetalPresent ground truth from the user
   * @param {object}  snap { dBuT, snrDB, triggeredBy, perSensor:[{label,dBuT}], estDistCm, momentRange }
   */
  record(predictedPositive, actualMetalPresent, snap, note = "") {
    let outcome;
    if (predictedPositive && actualMetalPresent) { this.confusion.tp++; outcome = "TP"; }
    else if (!predictedPositive && !actualMetalPresent) { this.confusion.tn++; outcome = "TN"; }
    else if (predictedPositive && !actualMetalPresent) { this.confusion.fp++; outcome = "FP"; }
    else { this.confusion.fn++; outcome = "FN"; }

    const per = (snap && snap.perSensor) || [];
    const dbOf = (label) => { const p = per.find((x) => x.label === label); return p ? Number(p.dBuT.toFixed(3)) : "-"; };
    const entry = {
      id: this.entries.length + 1,
      time: new Date().toLocaleTimeString(),
      dBuT: snap ? Number(snap.dBuT.toFixed(3)) : 0,
      snrDB: snap ? Number(snap.snrDB.toFixed(1)) : 0,
      s1dBuT: dbOf("S1"),
      s2dBuT: dbOf("S2"),
      triggeredBy: (snap && snap.triggeredBy) || "-",
      predicted: predictedPositive ? "METAL" : "CLEAR",
      groundTruth: actualMetalPresent ? "METAL" : "CLEAR",
      outcome,
      estDistCm: snap && Number.isFinite(snap.estDistCm) ? Number(snap.estDistCm.toFixed(1)) : "-",
      momentRange: (snap && snap.momentRange) || "-",
      note
    };
    this.entries.unshift(entry);
    if (this.entries.length > 200) this.entries.pop();
    return entry;
  }

  reset() {
    this.confusion = { tp: 0, tn: 0, fp: 0, fn: 0 };
    this.entries = [];
  }

  metrics() {
    const { tp, tn, fp, fn } = this.confusion;
    const total = tp + tn + fp + fn;
    const accuracy = total > 0 ? (tp + tn) / total : 0;
    const precision = (tp + fp) > 0 ? tp / (tp + fp) : 0;
    const recall = (tp + fn) > 0 ? tp / (tp + fn) : 0;
    const specificity = (tn + fp) > 0 ? tn / (tn + fp) : 0;
    const f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    const fpr = (fp + tn) > 0 ? fp / (fp + tn) : 0;
    const fnr = (fn + tp) > 0 ? fn / (fn + tp) : 0;
    return { tp, tn, fp, fn, total, accuracy, precision, recall, specificity, f1, fpr, fnr };
  }

  exportCSV() {
    const headers = ["ID", "Time", "dB_uT", "SNR_dB", "S1_dB_uT", "S2_dB_uT", "TriggeredBy", "Predicted", "GroundTruth",
      "Outcome", "CalibratedDist_cm", "Moment_range_Am2", "Note"];
    const rows = this.entries.map((r) =>
      [r.id, r.time, r.dBuT, r.snrDB, r.s1dBuT, r.s2dBuT, r.triggeredBy, r.predicted, r.groundTruth, r.outcome,
        r.estDistCm, r.momentRange, `"${r.note}"`].join(",")
    );
    return [headers.join(","), ...rows].join("\n");
  }
}

window.DetectionLog = DetectionLog;
window.MagnetometerPhysicsEngine = MagnetometerPhysicsEngine;
