/**
 * MAG-SENTINEL RM3100 — PHYSICS-BASED TARGET ESTIMATE
 * ---------------------------------------------------------------------------
 * Replaces the old "distance / diameter / mass / shape / metal type" guesses.
 *
 * What one 3-axis magnetometer at one spot actually measures is the field
 * vector there. An object far enough away behaves like a magnetic dipole:
 *
 *        B = (µ0 / 4π) · m · k / r³        µ0/4π = 1e-7 T·m/A
 *
 *   m = magnetic moment of the object (A·m²) — unknown, depends on the object
 *   r = distance (m)                         — unknown
 *   k = 1 (sensor beside the dipole) … 2 (sensor on the dipole's axis)
 *
 * One equation, two unknowns: from |ΔB| alone you cannot get distance OR size.
 * So this module only reports what IS determined:
 *
 *  1. |ΔB| and its components (measured).
 *  2. Distance, ONLY after calibrating with the SAME object at a known
 *     distance:  r = r_cal · (ΔB_cal / ΔB)^(1/3)
 *     If the object is held the same way as during calibration this is good
 *     to roughly ±10 %; if it turns, k can change by up to 2x, so r is only
 *     known within a factor 2^(1/3) = 1.26 either way.
 *  3. Magnetic moment, ONLY when you give the distance:
 *     m = ΔB · r³ / (1e-7 · k)  → shown as a range for k = 2 … 1.
 *
 * Both formulas assume a dipole: the distance must be several times (≥ ~3x)
 * the size of the object/magnet. Close to a phone or a large object they fail.
 *
 * Size, mass, shape and material are NOT reported: a small strong magnet close
 * by and a big weak steel object far away can give exactly the same reading.
 */
(() => {
  const SENSOR_LIMIT_UT = 800;        // RM3100 linear range ±800 µT per axis (PNI datasheet)
  const MU0_4PI = 1e-7;

  /** One estimator per sensor: each sensor has its own distance calibration (own storage key). */
  function createTargetEstimator(STORE_KEY = "rm3100_target_cal_v1") {
    let cal = null;                     // { dB: µT, distCm: cm, time: iso }
    try { const s = JSON.parse(localStorage.getItem(STORE_KEY) || "null"); if (s && s.dB > 0 && s.distCm > 0) cal = s; } catch (_) {}

    function save() { try { localStorage.setItem(STORE_KEY, JSON.stringify(cal)); } catch (_) {} }

    /**
     * @param {object} a   anomaly from the engine {dx,dy,dz,dB}  (µT)
     * @param {object} raw latest raw field in µT {x,y,z} (or null)
     * @param {number} noiseUT  current noise floor (µT)
     * @param {number} knownDistCm distance typed by the user (cm) or NaN
     */
    function compute(a, raw, noiseUT, knownDistCm) {
      const out = {
        dB: a.dB, dx: a.dx, dy: a.dy, dz: a.dz,
        saturated: false, weak: false,
        distance: null, moment: null, cal
      };
      if (raw) out.saturated = [raw.x, raw.y, raw.z].some((v) => Math.abs(v) >= SENSOR_LIMIT_UT * 0.98);
      const minUsable = Math.max(0.05, 5 * (noiseUT || 0.015));
      out.weak = a.dB < minUsable;
      out.minUsableUT = minUsable;

      if (cal && !out.weak && !out.saturated) {
        const r = cal.distCm * Math.cbrt(cal.dB / a.dB);
        out.distance = {
          cm: r,
          sameOrientLo: r * 0.9, sameOrientHi: r * 1.1,
          anyOrientLo: r / 1.26, anyOrientHi: r * 1.26,
          formula: `${cal.distCm.toFixed(1)} cm × ∛(${cal.dB.toFixed(3)} ÷ ${a.dB.toFixed(3)})`
        };
      }

      let rCm = Number.isFinite(knownDistCm) && knownDistCm > 0 ? knownDistCm : null;
      let rSource = "typed";
      if (!rCm && out.distance) { rCm = out.distance.cm; rSource = "calibrated estimate"; }
      if (rCm && !out.weak && !out.saturated) {
        const rM = rCm / 100, bT = a.dB * 1e-6;
        const mHi = (bT * rM ** 3) / (MU0_4PI * 1);   // sensor beside the dipole
        const mLo = (bT * rM ** 3) / (MU0_4PI * 2);   // sensor on its axis
        out.moment = {
          lo: mLo, hi: mHi, rCm, rSource,
          formula: `${a.dB.toFixed(3)} µT × (${rM.toFixed(3)} m)³ ÷ (1e-7 × k)`
        };
      }
      return out;
    }

    /** Average |ΔB| over the last n engine samples, for a steadier calibration. */
    function calibrate(engine, distCm, n = 25) {
      if (!(distCm > 0)) return { ok: false, msg: "Enter the distance (cm) between the sensor and the object first." };
      const h = engine.history.slice(-n);
      if (h.length < 5) return { ok: false, msg: "Start the live scan first." };
      const mean = h.reduce((s, x) => s + x.dB, 0) / h.length;
      const sd = Math.sqrt(h.reduce((s, x) => s + (x.dB - mean) ** 2, 0) / Math.max(1, h.length - 1));
      const noise = Math.max(0.015, engine.noiseFloorUT || 0.015);
      if (mean < 5 * noise) return { ok: false, msg: `Signal too weak to calibrate (|ΔB| = ${mean.toFixed(3)} µT). Bring the object closer, after ZERO/TARE with it far away.` };
      if (sd > 0.15 * mean) return { ok: false, msg: `Reading not steady (varies ±${(100 * sd / mean).toFixed(0)} %). Hold the object still and try again.` };
      cal = { dB: mean, distCm, time: new Date().toISOString() };
      save();
      return { ok: true, cal, msg: `Calibrated: |ΔB| = ${mean.toFixed(3)} µT at ${distCm} cm (average of ${h.length} samples).` };
    }

    function clear() { cal = null; try { localStorage.removeItem(STORE_KEY); } catch (_) {} }

    return { compute, calibrate, clear, get cal() { return cal; }, SENSOR_LIMIT_UT };
  }

  window.createTargetEstimator = createTargetEstimator;
  window.TargetEstimator = createTargetEstimator("rm3100_target_cal_v1");   // sensor 1 (v3.x key)
})();
