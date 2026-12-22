/**
 * MAG-SENTINEL RM3100 — RAW READINGS PANEL (v4.0: one or two sensors)
 * ---------------------------------------------------------------------------
 * Shows the sensor output exactly as the ESP32 sends it, and every
 * calculation made from it, step by step with the real numbers.
 * With a two-sensor array, the S1 / S2 buttons pick which sensor is shown and
 * the "S1 vs S2" line compares the two total fields.
 *
 * GUARANTEE: raw values are never changed.
 *   - Raw counts are kept as the integers received (frozen objects).
 *   - Register bytes are shown as the hex text received.
 *   - The last serial line is shown character for character.
 *   - Derived values (µT, |B|, angles, statistics) are computed into SEPARATE
 *     variables beside the raw ones; nothing is smoothed, rounded back or
 *     written over the raw data.
 *
 * Accepted input formats:
 *   A) Firmware v4.0 JSON: {"n":..,"g":..,"s":[{"rx":..,"ry":..,"rz":..,"hex":".."}, null]}
 *   B) Firmware v3.2 JSON: {"n":..,"hex":"..","rx":..,"ry":..,"rz":..,"g":..,"x":..}   (sensor 1)
 *   C) Diagnostic sketches (text): "... (raw: 1234, -567, 890) gain: 75.00"          (sensor 1)
 *   D) Older firmware v3.1 JSON (x,y,z only) -> shown with a warning, because
 *      those are already scaled + median-filtered µT, not raw counts.
 *   E) Older text sketch "X: 12.34 uT | Y: .. | Z: .." -> shown with a warning.
 *
 * onJson()/onText() return the readings found in the line as
 *   [{ idx, x, y, z, zero }]   (µT, idx 0 = S1, 1 = S2, zero = all counts 0)
 * so app.js decodes nothing itself.
 */
(() => {
  const REF = window.REFERENCE_FIELD || null;
  const $ = (id) => document.getElementById(id);
  const N_SENSORS = 2;
  const LABELS = ["S1", "S2"];

  // ---------- per-sensor state (raw values are stored frozen and never touched) ----------
  function makeState() {
    return {
      latest: null,           // frame shown (frozen while HOLD is on)
      live: null,             // newest frame, never held (used by detection/saturation checks)
      hist: { cx: [], cy: [], cz: [], g: [] },
      integrityChecked: 0, integrityFailed: 0,
      zeroFrames: 0, missed: 0,
      framesThisSec: 0, frameHz: 0, totalFrames: 0,
      processed: null
    };
  }
  const S = Array.from({ length: N_SENSORS }, makeState);

  let view = 0;                 // which sensor the panel shows
  let latestLine = "";          // newest serial line, verbatim
  let dirty = false;
  let hold = false;
  let recording = false;
  const logRows = [];
  const MAX_LOG_ROWS = 200000;
  let lastFrameNo = null;
  let lostLines = 0;
  let statN = 250;
  const MAX_HIST = 2000;
  let ctx = null;               // {calMgrs, sendCmd, log, tare}

  // ---------- helpers ----------
  const signed = (n) => (n > 0 ? "+" : "") + String(n);
  const fx = (v, d) => (v >= 0 ? "+" : "") + v.toFixed(d);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function decodeSigned24FromHex(hex, axisIdx) {
    const b2 = parseInt(hex.substr(axisIdx * 6, 2), 16);
    const b1 = parseInt(hex.substr(axisIdx * 6 + 2, 2), 16);
    const b0 = parseInt(hex.substr(axisIdx * 6 + 4, 2), 16);
    let v = (b2 << 16) | (b1 << 8) | b0;
    if (v & 0x800000) v -= 0x1000000;
    return v;
  }

  function splitBytes(hex, axisIdx) {
    if (!hex) return "— — —";
    const s = hex.substr(axisIdx * 6, 6);
    return `${s.substr(0, 2)} ${s.substr(2, 2)} ${s.substr(4, 2)}`;
  }

  function fieldUT(f) {
    if (!f) return null;
    if (f.kind === "counts") {
      const g = f.gain || 75.0;
      return { x: f.cx / g, y: f.cy / g, z: f.cz / g, g };
    }
    return { x: f.ux, y: f.uy, z: f.uz, g: null };
  }

  function trackLineNumber(n) {
    if (typeof n !== "number") return;
    if (lastFrameNo !== null && n > lastFrameNo + 1) lostLines += n - lastFrameNo - 1;
    lastFrameNo = n;
  }

  // ---------- ingest ----------
  function acceptFrame(idx, f) {
    const st = S[idx];
    const frame = Object.freeze({ ...f, sensor: idx });
    st.totalFrames++;
    st.framesThisSec++;

    if (frame.kind === "counts") {
      const h = st.hist;
      h.cx.push(frame.cx); h.cy.push(frame.cy); h.cz.push(frame.cz); h.g.push(frame.gain);
      if (h.cx.length > MAX_HIST) { h.cx.shift(); h.cy.shift(); h.cz.shift(); h.g.shift(); }
      if (frame.hex && frame.hex.length === 18) {
        st.integrityChecked++;
        const ok = decodeSigned24FromHex(frame.hex, 0) === frame.cx &&
                   decodeSigned24FromHex(frame.hex, 1) === frame.cy &&
                   decodeSigned24FromHex(frame.hex, 2) === frame.cz;
        if (!ok) st.integrityFailed++;
      }
      if (frame.cx === 0 && frame.cy === 0 && frame.cz === 0) st.zeroFrames++;
    }

    if (recording && logRows.length < MAX_LOG_ROWS) logRows.push(frame);
    st.live = frame;
    if (!hold) { st.latest = frame; dirty = true; }

    const u = fieldUT(frame);
    const zero = frame.kind === "counts" && frame.cx === 0 && frame.cy === 0 && frame.cz === 0;
    return { idx, x: u.x, y: u.y, z: u.z, zero };
  }

  /** JSON line from the firmware. Returns the readings it held, or null. */
  function onJson(line, obj) {
    if (!hold) latestLine = line;
    if (obj.evt === "RAW_ZERO") {            // v3.2 all-zero frame (sensor 1)
      S[0].zeroFrames++;
      trackLineNumber(obj.n);
      return null;
    }
    if (obj.evt) return null;

    const now = new Date().toISOString();

    // A) v4.0 array packet
    if (Array.isArray(obj.s)) {
      trackLineNumber(obj.n);
      const gain = Number(obj.g) || null;
      const out = [];
      obj.s.slice(0, N_SENSORS).forEach((e, idx) => {
        if (!e || !Number.isInteger(e.rx) || !Number.isInteger(e.ry) || !Number.isInteger(e.rz)) {
          if (e === null) S[idx].missed++;
          return;
        }
        out.push(acceptFrame(idx, {
          kind: "counts", source: `Firmware v4.0 JSON (${LABELS[idx]})`,
          pcTime: now, espT: obj.t ?? null, n: obj.n ?? null,
          hex: typeof e.hex === "string" ? e.hex.toUpperCase() : null,
          cx: e.rx, cy: e.ry, cz: e.rz,
          gain, gainAssumed: !(gain > 0), cc: obj.cc ?? null, line
        }));
      });
      return out;
    }

    // B) v3.2 single-sensor packet
    if (Number.isInteger(obj.rx) && Number.isInteger(obj.ry) && Number.isInteger(obj.rz)) {
      trackLineNumber(obj.n);
      return [acceptFrame(0, {
        kind: "counts", source: "Firmware v3.2 JSON",
        pcTime: now, espT: obj.t ?? null, n: obj.n ?? null,
        hex: typeof obj.hex === "string" ? obj.hex.toUpperCase() : null,
        cx: obj.rx, cy: obj.ry, cz: obj.rz,
        gain: Number(obj.g) || null, gainAssumed: !(Number(obj.g) > 0),
        cc: obj.cc ?? null, line
      })];
    }

    // D) v3.1 packet (already filtered µT)
    if (typeof obj.x === "number" && typeof obj.y === "number" && typeof obj.z === "number") {
      return [acceptFrame(0, {
        kind: "filteredUT", source: "Firmware v3.1 JSON (NOT raw)",
        pcTime: now, espT: obj.t ?? null,
        ux: obj.x, uy: obj.y, uz: obj.z, cc: obj.cc ?? null, line
      })];
    }
    return null;
  }

  /** Plain-text line from a diagnostic sketch (always sensor 1). Returns readings or null. */
  function onText(line) {
    const mRaw = line.match(/raw:\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)/i);
    if (mRaw) {
      if (!hold) latestLine = line;
      const mG = line.match(/gain[:=]\s*([\d.]+)/i);
      return [acceptFrame(0, {
        kind: "counts", source: "Diagnostic sketch (text)",
        pcTime: new Date().toISOString(), espT: null, n: null, hex: null,
        cx: parseInt(mRaw[1], 10), cy: parseInt(mRaw[2], 10), cz: parseInt(mRaw[3], 10),
        gain: mG ? parseFloat(mG[1]) : 75.0, gainAssumed: !mG, cc: null, line
      })];
    }
    const mUT = line.match(/X:\s*(-?[\d.]+)\s*uT\s*\|\s*Y:\s*(-?[\d.]+)\s*uT\s*\|\s*Z:\s*(-?[\d.]+)\s*uT/i);
    if (mUT) {
      if (!hold) latestLine = line;
      return [acceptFrame(0, {
        kind: "textUT", source: "Old diagnostic sketch (µT text, NOT raw)",
        pcTime: new Date().toISOString(),
        ux: parseFloat(mUT[1]), uy: parseFloat(mUT[2]), uz: parseFloat(mUT[3]), line
      })];
    }
    return null;
  }

  function onProcessed(idx, p) { if (!hold) { S[idx].processed = p; if (idx === view) dirty = true; } }

  function stats(arr, n) {
    const a = arr.slice(-n);
    if (a.length < 2) return null;
    let mean = 0, m2 = 0, min = Infinity, max = -Infinity;
    for (let i = 0; i < a.length; i++) {
      const v = a[i];
      const d = v - mean; mean += d / (i + 1); m2 += d * (v - mean);
      if (v < min) min = v; if (v > max) max = v;
    }
    return { n: a.length, mean, sd: Math.sqrt(m2 / (a.length - 1)), min, max };
  }

  const sensorsSeen = () => S.map((st, i) => (st.totalFrames > 0 ? i : -1)).filter((i) => i >= 0);

  // ---------- rendering ----------
  function renderTabs() {
    const seen = sensorsSeen();
    const tabs = $("rawSensorTabs");
    if (!tabs) return;
    tabs.classList.toggle("hidden", seen.length < 2 && !(seen.length === 1 && seen[0] === 1));
    for (let i = 0; i < N_SENSORS; i++) {
      const b = $(`btnRawS${i + 1}`);
      if (!b) continue;
      b.classList.toggle("active", i === view);
      b.textContent = `${LABELS[i]}${S[i].totalFrames ? "" : " (no data)"}`;
    }
  }

  function renderArrayCheck() {
    const el = $("rawArrayCheck");
    if (!el) return;
    const a = fieldUT(S[0].latest), b = fieldUT(S[1].latest);
    if (!a || !b) { el.innerHTML = `<span class="dim">S1 vs S2: needs both sensors.</span>`; return; }
    const Ba = Math.hypot(a.x, a.y, a.z), Bb = Math.hypot(b.x, b.y, b.z);
    const d = Ba - Bb;
    const pct = (d / ((Ba + Bb) / 2)) * 100;
    let cls = "ok", txt = "agree within 1 % (good: same field, similar gain).";
    if (Math.abs(pct) > 3) { cls = "bad"; txt = "differ by more than 3 %: steel/electronics near one sensor, or a gain/wiring problem."; }
    else if (Math.abs(pct) > 1) { cls = "warn"; txt = "differ by 1–3 %: something magnetic closer to one sensor, or a small gain mismatch."; }
    el.innerHTML = `S1 vs S2 total field: ${Ba.toFixed(3)} − ${Bb.toFixed(3)} = <b>${fx(d, 3)} µT</b> (${fx(pct, 2)} %) ` +
      `<span class="${cls}">— ${txt}</span>`;
  }

  function render() {
    if (!dirty) return;
    dirty = false;
    const seen = sensorsSeen();
    if (S[view].totalFrames === 0 && seen.length) view = seen[0];   // e.g. only S2 is wired
    renderTabs();
    renderArrayCheck();

    const st = S[view];
    const f = st.latest;
    const L = LABELS[view];

    $("rawLine").textContent = latestLine || "(nothing received yet)";
    $("rawFrameInfo").textContent =
      `${L}: ${st.totalFrames} frames • ${st.frameHz} Hz` +
      (f && typeof f.n === "number" ? ` • showing ESP32 line #${f.n}` : "") +
      ` • lost serial lines: ${lostLines}` +
      (st.missed ? ` • ${L} missing in ${st.missed} lines (timeout)` : "") +
      (st.zeroFrames ? ` • all-zero frames: ${st.zeroFrames}` : "");
    $("rawIntegrity").innerHTML = st.integrityChecked
      ? (st.integrityFailed === 0
          ? `<span class="ok">✓ ${L}: bytes → counts check passed on ${st.integrityChecked} frames (decoded here, matches ESP32)</span>`
          : `<span class="bad">✕ ${L}: ${st.integrityFailed} of ${st.integrityChecked} frames: bytes and counts disagree (serial corruption?)</span>`)
      : `<span class="dim">bytes → counts check: needs firmware v3.2 or later</span>`;
    $("rawRecInfo").textContent = recording ? `REC ${logRows.length} frames` : (logRows.length ? `${logRows.length} frames in log` : "");

    const note = $("rawSourceNote");
    if (!f) {
      note.className = "raw-note";
      note.innerHTML = sensorsSeen().length
        ? `No data from <b>${L}</b> yet. Check its chip-select / SA0 wiring (see SETUP_GUIDE), then RETRY SENSOR SCAN.`
        : "Waiting for data. Connect the ESP32 with <b>▶ START LIVE SCAN</b>.";
      return;
    }

    if (f.kind === "counts") {
      note.className = "raw-note ok";
      note.innerHTML = `<b>${L}</b> • Source: <b>${esc(f.source)}</b> — untouched 24-bit counts straight from the RM3100 registers (no filter, no tare, no offsets).` +
        (f.gainAssumed ? ` <span class="warn">Gain not sent by the sketch; assuming 75 LSB/µT (CC 200).</span>` : "");
    } else {
      note.className = "raw-note warn";
      note.innerHTML = `<b>${L}</b> • Source: <b>${esc(f.source)}</b>. These are already converted to µT` +
        (f.kind === "filteredUT" ? " and median-filtered by the ESP32" : " and rounded to 0.01 µT") +
        `, so the true raw counts are not available. <b>Upload firmware v4.0</b> (esp32_rm3100_tactical.ino) to see them.`;
    }

    const u = fieldUT(f);
    const axes = ["x", "y", "z"];
    const counts = f.kind === "counts" ? [f.cx, f.cy, f.cz] : [null, null, null];
    axes.forEach((ax, i) => {
      const bytes = f.kind === "counts" ? splitBytes(f.hex, i) : "n/a";
      $(`rawHex_${ax}`).textContent = f.hex ? bytes : (f.kind === "counts" ? "not sent" : "n/a");
      $(`rawCnt_${ax}`).textContent = counts[i] === null ? "n/a" : signed(counts[i]);
      $(`rawGain_${ax}`).textContent = u.g ? u.g.toFixed(2) : "—";
      $(`rawUT_${ax}`).textContent = fx(u[ax], 4);
      $(`rawNT_${ax}`).textContent = fx(u[ax] * 1000, 1);
      $(`rawCalc_${ax}`).textContent = counts[i] === null
        ? `${u[ax].toFixed(4)} µT (received already in µT)`
        : `${signed(counts[i])} ÷ ${u.g.toFixed(2)} = ${fx(u[ax], 4)} µT`;
    });

    // ----- calculations with the actual numbers -----
    const B = Math.sqrt(u.x * u.x + u.y * u.y + u.z * u.z);
    const H = Math.sqrt(u.x * u.x + u.y * u.y);
    const incl = Math.atan2(u.z, H) * 180 / Math.PI;
    let az = Math.atan2(u.y, u.x) * 180 / Math.PI; if (az < 0) az += 360;
    const p = (v) => (v < 0 ? `(${v.toFixed(3)})` : v.toFixed(3));

    $("calcTotal").innerHTML =
      `√(Bx² + By² + Bz²) = √(${p(u.x)}² + ${p(u.y)}² + ${p(u.z)}²) = √${(B * B).toFixed(2)} = <b>${B.toFixed(3)} µT</b> (${(B * 1000).toFixed(0)} nT)`;
    $("calcH").innerHTML = `√(Bx² + By²) = √(${p(u.x)}² + ${p(u.y)}²) = <b>${H.toFixed(3)} µT</b>`;
    $("calcIncl").innerHTML =
      `atan(Bz ÷ H) = atan(${u.z.toFixed(3)} ÷ ${H.toFixed(3)}) = <b>${incl.toFixed(2)}°</b>` +
      (REF ? ` <span class="dim">(expect ±${REF.incl_deg.toFixed(1)}° only if the board is level: + if sensor Z points down, − if up)</span>` : "");
    $("calcAz").innerHTML =
      `atan2(By, Bx) = atan2(${u.y.toFixed(3)}, ${u.x.toFixed(3)}) = <b>${az.toFixed(1)}°</b> <span class="dim">(direction of the horizontal field in the sensor's X-Y frame; changes as you rotate the board)</span>`;
    $("calcRes").innerHTML = u.g
      ? `1 count = 1000 ÷ ${u.g.toFixed(2)} = <b>${(1000 / u.g).toFixed(2)} nT</b>`
      : `<span class="dim">needs raw counts</span>`;

    // ----- expected vs measured -----
    if (REF) {
      const Fexp = REF.F_nT / 1000;
      const d = B - Fexp;
      const pct = (d / Fexp) * 100;
      $("refF").textContent = `${Fexp.toFixed(3)} µT`;
      $("refH").textContent = `${(REF.H_nT / 1000).toFixed(3)} µT`;
      $("refZ").textContent = `${(REF.Z_nT / 1000).toFixed(3)} µT (down)`;
      $("refI").textContent = `${REF.incl_deg.toFixed(2)}°`;
      $("refD").textContent = `${REF.decl_deg.toFixed(2)}°`;
      $("refMeas").textContent = `${B.toFixed(3)} µT (${L})`;
      $("refDiff").innerHTML = `${B.toFixed(3)} − ${Fexp.toFixed(3)} = <b>${fx(d, 3)} µT</b> (${fx(pct, 1)} %)`;
      let verdict, cls;
      if (Math.abs(pct) <= 5) { verdict = "Matches Earth's field here (within 5 %). Sensor and gain look right."; cls = "ok"; }
      else if (Math.abs(pct) <= 15) { verdict = "Close, but off by more than 5 %: nearby steel, the laptop/ESP32, or a small gain error."; cls = "warn"; }
      else { verdict = "Far from Earth's field: strong local disturbance (steel desk, magnets, battery, USB cable, ESP32 too close) or a wiring/gain problem."; cls = "bad"; }
      const v = $("refVerdict"); v.textContent = verdict; v.className = "ref-verdict " + cls;
      $("refMarker").style.left = `${Math.max(0, Math.min(100, 50 + pct * 2))}%`;
    }

    // ----- statistics on raw counts -----
    const n = statN;
    const tb = $("rawStatsBody");
    const h = st.hist;
    if (f.kind === "counts" && h.cx.length >= 2) {
      const g = f.gain || 75;
      const rows = [["X", h.cx], ["Y", h.cy], ["Z", h.cz]].map(([lbl, arr]) => {
        const s = stats(arr, n);
        return `<tr><td class="c-${lbl.toLowerCase()}">${lbl}</td><td>${s.n}</td><td>${s.mean.toFixed(2)}</td><td>${s.sd.toFixed(2)}</td>` +
          `<td>${(s.sd * 1000 / g).toFixed(1)}</td><td>${signed(s.min)}</td><td>${signed(s.max)}</td><td>${(s.max - s.min)}</td><td>${(s.mean / g).toFixed(4)}</td></tr>`;
      });
      const m = Math.min(n, h.cx.length);
      const bArr = [];
      for (let i = h.cx.length - m; i < h.cx.length; i++) {
        const gi = h.g[i] || g;
        bArr.push(Math.sqrt(h.cx[i] ** 2 + h.cy[i] ** 2 + h.cz[i] ** 2) / gi * 1000);
      }
      const sb = stats(bArr, m);
      rows.push(`<tr><td class="c-t">|B|</td><td>${sb.n}</td><td colspan="2" class="dim">computed per frame →</td><td>${sb.sd.toFixed(1)}</td>` +
        `<td colspan="3" class="dim">${(sb.min / 1000).toFixed(4)} … ${(sb.max / 1000).toFixed(4)} µT</td><td>${(sb.mean / 1000).toFixed(4)}</td></tr>`);
      tb.innerHTML = rows.join("");
    } else {
      tb.innerHTML = `<tr><td colspan="9" class="dim">Statistics need raw counts (firmware v3.2+ or a sketch that prints "raw:").</td></tr>`;
    }

    // ----- processing pipeline (what the rest of the app does to the reading) -----
    const row = (stage, v, note2) =>
      `<tr><td>${stage}</td><td>${v ? fx(v.x, 4) : "—"}</td><td>${v ? fx(v.y, 4) : "—"}</td><td>${v ? fx(v.z, 4) : "—"}</td>` +
      `<td>${v ? Math.hypot(v.x, v.y, v.z).toFixed(4) : "—"}</td><td class="dim">${note2}</td></tr>`;
    const rows = [];
    rows.push(row("① Raw: counts ÷ gain", f.kind === "counts" ? u : null, f.kind === "counts" ? "untouched sensor reading" : "not available with this firmware"));
    const pr = st.processed;
    if (pr) {
      rows.push(row("② Median-of-3", pr.med, "spike filter in the app (last 3 frames)"));
      rows.push(row("③ Hard/soft-iron", pr.cal, `② − offset, × scale (${L}'s own 3D calibration)`));
      rows.push(row("④ Zero baseline", pr.base, "from ZERO/TARE, slowly re-tracked"));
      rows.push(row("⑤ ΔB = ③ − ④", { x: pr.anom.dx, y: pr.anom.dy, z: pr.anom.dz }, "used for metal detection"));
    }
    $("rawPipeBody").innerHTML = rows.join("");
    if (ctx && ctx.calMgrs && ctx.calMgrs[view]) {
      const cm = ctx.calMgrs[view];
      const hi = cm.hardIron, si = cm.softIronScale;
      const active = hi.some((v) => v !== 0) || si.some((v) => v !== 1);
      $("rawIronInfo").innerHTML =
        `${L} hard-iron offset subtracted: [${hi.map((v) => v.toFixed(3)).join(", ")}] µT • soft-iron scale: [${si.map((v) => v.toFixed(3)).join(", ")}]` +
        (active ? ` <span class="warn">— a saved 3D calibration is active and changes stage ③.</span>` : ` <span class="dim">(none active)</span>`);
    }
  }

  // ---------- CSV export of raw frames ----------
  function csvCell(v) {
    if (v === null || v === undefined) return "";
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function exportCSV() {
    if (!logRows.length) { if (ctx && ctx.log) ctx.log("RAW log is empty — press ● RECORD RAW first."); return; }
    const head = ["pc_time_iso", "esp_t_ms", "esp_frame", "sensor", "register_bytes_hex", "x_counts", "y_counts", "z_counts",
      "gain_lsb_per_uT", "cycle_count", "x_uT_computed", "y_uT_computed", "z_uT_computed", "total_uT_computed", "source", "serial_line_verbatim"];
    const lines = [head.join(",")];
    for (const f of logRows) {
      const u = fieldUT(f);
      const tot = Math.sqrt(u.x * u.x + u.y * u.y + u.z * u.z);
      lines.push([
        f.pcTime, f.espT, f.n, LABELS[f.sensor], f.hex,
        f.kind === "counts" ? f.cx : "", f.kind === "counts" ? f.cy : "", f.kind === "counts" ? f.cz : "",
        u.g ?? "", f.cc, u.x, u.y, u.z, tot, f.source, f.line
      ].map(csvCell).join(","));
    }
    const blob = new Blob([lines.join("\r\n")], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `rm3100_raw_${new Date().toISOString().replace(/[:.]/g, "-")}.csv`; a.click();
    URL.revokeObjectURL(url);
  }

  // ---------- wiring ----------
  function setView(i) { view = i; dirty = true; render(); }

  function init(c) {
    ctx = c;
    $("btnRawHold").addEventListener("click", () => {
      hold = !hold;
      $("btnRawHold").textContent = hold ? "▶ RESUME DISPLAY" : "❚❚ HOLD DISPLAY";
      $("btnRawHold").classList.toggle("btn-cyan", hold);
      $("rawHoldTag").classList.toggle("hidden", !hold);
      if (!hold) S.forEach((st) => { st.latest = st.live; });
      dirty = true;
    });
    $("btnRawRec").addEventListener("click", () => {
      recording = !recording;
      if (recording) logRows.length = 0;
      $("btnRawRec").textContent = recording ? "■ STOP RECORDING" : "● RECORD RAW";
      $("btnRawRec").classList.toggle("btn-red", recording);
      dirty = true;
    });
    $("btnRawCSV").addEventListener("click", exportCSV);
    $("selRawN").addEventListener("change", (e) => { statN = parseInt(e.target.value, 10) || 250; dirty = true; });
    $("btnRawToggle").addEventListener("click", () => {
      const body = $("rawBody");
      body.classList.toggle("hidden");
      $("btnRawToggle").textContent = body.classList.contains("hidden") ? "SHOW ▾" : "HIDE ▴";
    });
    for (let i = 0; i < N_SENSORS; i++) {
      const b = $(`btnRawS${i + 1}`);
      if (b) b.addEventListener("click", () => setView(i));
    }
    $("btnResetIron").addEventListener("click", () => {
      if (!ctx || !ctx.calMgrs) return;
      ctx.calMgrs.forEach((cm) => {
        cm.hardIron = [0, 0, 0]; cm.softIronScale = [1, 1, 1];
        cm.activeProfile.hardIron = [0, 0, 0]; cm.activeProfile.softIronScale = [1, 1, 1];
        cm.saveCustom();
      });
      if (ctx.log) ctx.log("Saved 3D hard/soft-iron calibration cleared for all sensors (stage ③ now equals stage ②).");
      if (ctx.tare) ctx.tare("3D calibration cleared");
      dirty = true;
    });

    setInterval(() => {
      S.forEach((st) => { st.frameHz = st.framesThisSec; st.framesThisSec = 0; });
      if (!hold) dirty = true;
    }, 1000);
    setInterval(render, 100);
    dirty = true; render();
  }

  window.RawPanel = {
    init, onJson, onText, onProcessed, setView,
    /** Newest raw field of sensor idx in µT from counts (never held; null if no counts). */
    latestRawUT(idx = 0) { const f = S[idx].live; return f && f.kind === "counts" ? fieldUT(f) : null; },
    sensorsSeen
  };
})();
