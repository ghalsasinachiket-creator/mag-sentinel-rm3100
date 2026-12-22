/**
 * MAG-SENTINEL RM3100 v3.0 — Pure Live Hardware Ultra-Sensitive Tactical Controller
 * - Zero Demo/Simulator code: 100% real-time PNI RM3100 USB Serial telemetry
 * - Official PNI RM3100 Datasheet Gain & Ultra-Sensitive Micro-Detail Mode (down to 3.4 nT/LSB)
 * - Huge Auto-Zooming Waveforms + Live Dynamic All-Readings Bar Graph + Subsurface Profile + 2D Map
 */

(() => {
  const engine = new window.MagnetometerPhysicsEngine();
  const calMgr = new window.CalibrationManager();
  calMgr.syncToEngine(engine);

  const $ = (id) => document.getElementById(id);
  const el = {
    connSubtitle: $("connSubtitle"),
    stepUSB: $("stepUSB"),
    stepBIST: $("stepBIST"),
    stepCAL: $("stepCAL"),
    stepSCAN: $("stepSCAN"),

    topSoilSelect: $("topSoilSelect"),
    topSensSelect: $("topSensSelect"),
    btnOneClickStart: $("btnOneClickStart"),
    btnStopScan: $("btnStopScan"),
    btnTare: $("btnTare"),
    btnAudio: $("btnAudio"),
    btnSettings: $("btnSettings"),
    btnCloseSettings: $("btnCloseSettings"),
    settingsDrawer: $("settingsDrawer"),

    hwAlert: $("hwAlert"),
    hwAlertMsg: $("hwAlertMsg"),
    btnRetrySensor: $("btnRetrySensor"),

    statusBanner: $("statusBanner"),
    quadBadge: $("quadBadge"),
    quadHeadline: $("quadHeadline"),
    quadReason: $("quadReason"),
    kpiDB: $("kpiDB"),
    kpiNT: $("kpiNT"),
    kpiSNR: $("kpiSNR"),

    hwBadge: $("hwBadge"),
    valDB: $("valDB"), valDBnT: $("valDBnT"),
    valDX: $("valDX"), valDY: $("valDY"), valDZ: $("valDZ"),
    rawX: $("rawX"), rawY: $("rawY"), rawZ: $("rawZ"),
    valTotal: $("valTotal"), valBist: $("valBist"),
    noiseTag: $("noiseTag"),

    tabProfile: $("tabProfile"),
    tabHeatmap: $("tabHeatmap"),
    wrapProfile: $("wrapProfile"),
    wrapHeatmap: $("wrapHeatmap"),
    btnClearMap: $("btnClearMap"),

    estStatusTag: $("estStatusTag"),
    estDB: $("estDB"), estVec: $("estVec"), estRange: $("estRange"),
    estDist: $("estDist"), estDistDetail: $("estDistDetail"),
    inpEstCalDist: $("inpEstCalDist"), btnEstCal: $("btnEstCal"), btnEstCalClear: $("btnEstCalClear"), estCalInfo: $("estCalInfo"),
    inpEstKnownDist: $("inpEstKnownDist"), estMoment: $("estMoment"), estMomentDetail: $("estMomentDetail"),

    cmTP: $("cmTP"), cmTN: $("cmTN"), cmFP: $("cmFP"), cmFN: $("cmFN"),
    statAcc: $("statAcc"), statPrec: $("statPrec"), statRec: $("statRec"),
    btnVerifyMetal: $("btnVerifyMetal"),
    btnVerifyClear: $("btnVerifyClear"),
    btnExportCSV: $("btnExportCSV"),
    btnResetCM: $("btnResetCM"),

    selCalPreset: $("selCalPreset"),
    btnSpinCal: $("btnSpinCal"),
    btnImportCal: $("btnImportCal"),
    btnExportCal: $("btnExportCal"),
    fileCalInput: $("fileCalInput"),
    selCC: $("selCC"),
    selRate: $("selRate"),
    inpThresh: $("inpThresh"),
    baudSelect: $("baudSelect"),
    btnBistOnly: $("btnBistOnly"),
    btnDisconnectUSB: $("btnDisconnectUSB"),
    hwConsole: $("hwConsole"),

    scopeCanvas: $("scopeCanvas"),
    barsCanvas: $("barsCanvas"),
    profileCanvas: $("profileCanvas"),
    heatmapCanvas: $("heatmapCanvas")
  };

  // ==================== STATE ====================
  let serialPort = null;
  let serialReader = null;
  let serialWriter = null;
  let readablePipeDone = null;
  let writablePipeDone = null;
  let serialKeepReading = false;

  let startWatchdogTimer = null;
  let receivedReplyAfterStart = false;
  let isScanning = false;
  let latestAnalysis = null;
  let hasNewAnalysis = false;
  let lastDomUpdateMs = 0;

  let sampleCountSec = 0;
  let measuredHz = 0;
  let hwInfo = { cc: 400, hz: 25, bist: -1, bus: "USB", online: false, lsbNt: 6.67 };

  const heatmapCols = [];
  const MAX_HEATMAP_COLS = 200;

  // Peak-hold trackers for the dynamic All-Readings mini graph (smoothly decay)
  const peakHold = { dx: 0, dy: 0, dz: 0, dB: 0 };

  let audioCtx = null, oscNode = null, gainNode = null, audioEnabled = false;
  let spinCountdownTimer = null;

  // Sync initial UI dropdowns to active calibration profile
  function syncProfileControls(p) {
    if (el.topSensSelect.querySelector(`option[value="${p.id}"]`)) {
      el.topSensSelect.value = p.id;
      el.selCalPreset.value = p.id;
    }
    el.selCC.value = String(p.cycleCount);
    el.selRate.value = String(p.rateHz);
    el.inpThresh.value = String(p.thresholdUT);
    setStep(el.stepCAL, "done", `3. CAL: ${Math.round(p.thresholdUT * 1000)}nT`);
  }
  syncProfileControls(calMgr.activeProfile);

  // ==================== HELPERS ====================
  function logConsole(msg) {
    const ts = new Date().toLocaleTimeString();
    el.hwConsole.textContent += `\n[${ts}] ${msg}`;
    const lines = el.hwConsole.textContent.split("\n");
    if (lines.length > 100) el.hwConsole.textContent = lines.slice(-100).join("\n");
    el.hwConsole.scrollTop = el.hwConsole.scrollHeight;
  }

  function setStep(pillEl, state, text) {
    pillEl.className = "step-pill" + (state ? " " + state : "");
    if (text) pillEl.textContent = text;
  }

  function showStartStopState(scanning) {
    isScanning = scanning;
    if (scanning) {
      el.btnOneClickStart.classList.add("hidden");
      el.btnStopScan.classList.remove("hidden");
    } else {
      el.btnOneClickStart.classList.remove("hidden");
      el.btnStopScan.classList.add("hidden");
    }
  }

  // ==================== AUDIO SONAR ====================
  function toggleAudio() {
    if (!audioEnabled) {
      try {
        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        audioCtx = new AudioCtor();
        oscNode = audioCtx.createOscillator();
        gainNode = audioCtx.createGain();
        oscNode.type = "triangle";
        oscNode.frequency.value = 280;
        gainNode.gain.value = 0;
        oscNode.connect(gainNode);
        gainNode.connect(audioCtx.destination);
        oscNode.start();
        audioEnabled = true;
        el.btnAudio.textContent = "AUDIO: ON";
        el.btnAudio.classList.add("btn-green");
      } catch (e) {
        logConsole("Audio error: " + e.message);
      }
    } else {
      audioEnabled = false;
      try { if (gainNode) gainNode.gain.value = 0; } catch (_) {}
      try { if (oscNode) oscNode.stop(); } catch (_) {}
      try { if (audioCtx) audioCtx.close(); } catch (_) {}
      audioCtx = oscNode = gainNode = null;
      el.btnAudio.textContent = "AUDIO: OFF";
      el.btnAudio.classList.remove("btn-green");
    }
  }

  function updateAudioTone(a) {
    if (!audioEnabled || !gainNode || !oscNode || !audioCtx) return;
    const now = audioCtx.currentTime;
    if (a.classification.quadState === "TP") {
      const ratio = Math.min(1, Math.log10(1 + a.anomaly.dB / a.signal.adaptiveThreshUT) / 1.4);
      oscNode.frequency.setTargetAtTime(420 + ratio * 1200, now, 0.035);
      gainNode.gain.setTargetAtTime(0.05 + ratio * 0.14, now, 0.035);
    } else if (a.classification.quadState === "FN_RISK") {
      oscNode.frequency.setTargetAtTime(240, now, 0.06);
      gainNode.gain.setTargetAtTime(0.025, now, 0.06);
    } else {
      gainNode.gain.setTargetAtTime(0.0, now, 0.06);
    }
  }

  // ==================== ROBUST WEB SERIAL USB ====================
  async function ensureUSBConnected() {
    if (!("serial" in navigator)) {
      alert("Direct USB Serial requires Google Chrome or Microsoft Edge opened via LAUNCH_OFFLINE_APP.bat (http://127.0.0.1:8080).");
      return false;
    }

    if (serialPort && serialPort.readable && serialWriter && serialKeepReading) {
      return true;
    }

    try {
      const baudRate = parseInt(el.baudSelect.value, 10) || 115200;
      if (!serialPort) {
        serialPort = await navigator.serial.requestPort();
      }
      if (!serialPort.readable || !serialPort.writable) {
        await serialPort.open({ baudRate });
      }
      if (!serialWriter && serialPort.writable) {
        const encoder = new TextEncoderStream();
        writablePipeDone = encoder.readable.pipeTo(serialPort.writable).catch(() => {});
        serialWriter = encoder.writable.getWriter();
      }
      if (!serialKeepReading) {
        serialKeepReading = true;
        startReadLoop();
      }

      setStep(el.stepUSB, "done", "1. USB ✓");
      el.connSubtitle.textContent = `ESP32 CONNECTED @ ${baudRate} BAUD • PNI RM3100 LIVE`;
      logConsole(`USB Serial connected @ ${baudRate} baud.`);
      return true;
    } catch (err) {
      logConsole("USB Connect error: " + err.message);
      setStep(el.stepUSB, "err", "1. USB ERR");
      return false;
    }
  }

  async function startReadLoop() {
    const decoder = new TextDecoderStream();
    readablePipeDone = serialPort.readable.pipeTo(decoder.writable).catch(() => {});
    serialReader = decoder.readable.getReader();
    let buffer = "";

    try {
      while (serialKeepReading) {
        const { value, done } = await serialReader.read();
        if (done) break;
        if (value) {
          buffer += value;
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || "";
          for (const line of lines) {
            if (line.trim()) handleIncomingLine(line.trim());
          }
        }
      }
    } catch (err) {
      if (serialKeepReading) logConsole("Serial stream interrupted: " + err.message);
    } finally {
      try { serialReader.releaseLock(); } catch (_) {}
      serialReader = null;
    }
  }

  async function disconnectUSB() {
    clearTimeout(startWatchdogTimer);
    serialKeepReading = false;
    showStartStopState(false);

    try {
      if (serialReader) await serialReader.cancel().catch(() => {});
      if (readablePipeDone) { await readablePipeDone.catch(() => {}); readablePipeDone = null; }
      if (serialWriter) { await serialWriter.close().catch(() => {}); serialWriter = null; }
      if (writablePipeDone) { await writablePipeDone.catch(() => {}); writablePipeDone = null; }
      if (serialPort) { await serialPort.close().catch(() => {}); serialPort = null; }
    } catch (_) { serialPort = null; }

    setStep(el.stepUSB, "", "1. USB");
    setStep(el.stepBIST, "", "2. BIST");
    setStep(el.stepSCAN, "", "4. LIVE SCAN");
    el.hwAlert.classList.remove("show");
    el.connSubtitle.textContent = "OFFLINE LIVE • DISCONNECTED";
    logConsole("USB Serial disconnected.");
  }

  async function sendCmd(cmd) {
    if (!serialWriter) return false;
    try {
      await serialWriter.write(cmd + "\n");
      logConsole(`TX -> ${cmd}`);
      return true;
    } catch (err) {
      logConsole("TX error: " + err.message);
      return false;
    }
  }

  // ==================== ONE-CLICK START / RESUME LIVE SCAN ====================
  async function oneClickStartScan() {
    clearTimeout(startWatchdogTimer);
    el.hwAlert.classList.remove("show");

    const alreadyOpen = Boolean(serialPort && serialPort.readable && serialWriter && serialKeepReading);
    if (!alreadyOpen) {
      setStep(el.stepUSB, "active", "1. USB...");
      const ok = await ensureUSBConnected();
      if (!ok) return;
      receivedReplyAfterStart = false;
      setStep(el.stepBIST, "active", "2. BIST...");
      setStep(el.stepSCAN, "active", "4. STARTING...");
      showStartStopState(true);

      // Cover ESP32 boot delay cleanly
      setTimeout(() => { if (!receivedReplyAfterStart && isScanning) sendCmd("START"); }, 450);
      setTimeout(() => { if (!receivedReplyAfterStart && isScanning) sendCmd("START"); }, 1650);

      startWatchdogTimer = setTimeout(() => {
        if (!receivedReplyAfterStart && isScanning) {
          setStep(el.stepBIST, "err", "2. NO REPLY");
          setStep(el.stepSCAN, "err", "4. TIMEOUT");
          showStartStopState(false);
          el.hwAlert.classList.add("show");
          el.hwAlertMsg.innerHTML =
            `<strong>No JSON data from ESP32 yet.</strong> Upload <b>v3.2</b> of <code>esp32_rm3100_tactical.ino</code>, close Arduino Serial Monitor, press ESP32 <b>EN/RST</b>, then click <b>RETRY SENSOR SCAN</b>.`;
          logConsole("TIMEOUT: Upload esp32_rm3100_tactical.ino v3.2 and close Arduino Serial Monitor.");
        }
      }, 4800);
    } else {
      // Already connected over USB -> cleanly resume continuous scanning!
      receivedReplyAfterStart = true;
      showStartStopState(true);
      setStep(el.stepSCAN, "done", "4. LIVE SCAN ✓");
      await sendCmd("START");
    }
  }

  async function stopScan() {
    clearTimeout(startWatchdogTimer);
    showStartStopState(false);
    // Clean pause: keeps USB & BIST intact (does NOT disconnect sensor!)
    if (serialWriter) await sendCmd("STOP");
    el.hwAlert.classList.remove("show");
    setStep(el.stepSCAN, "", "4. PAUSED");
    logConsole("Live scanning paused (USB stays connected — click ▶ START LIVE SCAN to resume).");
  }

  // ==================== INCOMING DATA PARSER (NON-BLOCKING) ====================
  function handleIncomingLine(line) {
    if (!line.startsWith("{")) {
      // Diagnostic sketches print readings as text. Show them in the RAW panel (and waveforms).
      const textReading = window.RawPanel ? window.RawPanel.onText(line) : null;
      if (textReading) {
        receivedReplyAfterStart = true;
        clearTimeout(startWatchdogTimer);
        if (!hwInfo.online) {
          hwInfo.online = true;
          hwInfo.bus = "TEXT SKETCH";
          el.hwAlert.classList.remove("show");
          setStep(el.stepUSB, "done", "1. USB ✓");
          setStep(el.stepSCAN, "done", "4. RAW (TEXT SKETCH)");
          showStartStopState(true);
          logConsole("Receiving text readings from a diagnostic sketch — RAW panel active. Upload esp32_rm3100_tactical.ino v3.2 for the full app.");
        }
        ingestSample({ x: textReading.x, y: textReading.y, z: textReading.z });
        return;
      }
      if (line.length > 2 && !line.startsWith("ets ")) logConsole(`ESP32: ${line}`);
      return;
    }
    let obj;
    try { obj = JSON.parse(line); } catch (_) { return; }

    receivedReplyAfterStart = true;
    clearTimeout(startWatchdogTimer);
    if (window.RawPanel) window.RawPanel.onJson(line, obj);

    if (obj.evt) {
      handleHardwareEvent(obj);
      return;
    }

    if (typeof obj.x === "number" && typeof obj.y === "number" && typeof obj.z === "number") {
      if (obj.cc) hwInfo.cc = obj.cc;
      if (obj.hz) hwInfo.hz = obj.hz;
      if (typeof obj.bist === "number") hwInfo.bist = obj.bist;
      if (!hwInfo.online) {
        hwInfo.online = true;
        el.hwAlert.classList.remove("show");
        setStep(el.stepSCAN, "done", "4. LIVE SCAN ✓");
        if (hwInfo.bist === 7) setStep(el.stepBIST, "done", "2. BIST ✓ (X/Y/Z)");
        showStartStopState(true);
      }
      ingestSample(obj);
    }
  }

  function handleHardwareEvent(ev) {
    if (ev.evt === "INFO") {
      hwInfo.cc = ev.cc || hwInfo.cc;
      hwInfo.hz = ev.hz || hwInfo.hz;
      hwInfo.bist = ev.bist ?? hwInfo.bist;
      hwInfo.bus = ev.bus || "LIVE";
      hwInfo.online = Boolean(ev.online);
      hwInfo.lsbNt = ev.lsb_nt || (1000 / ((0.3671 * hwInfo.cc) + 1.5));
      logConsole(`RM3100 INFO (fw ${ev.fw || "?"}): Bus=${ev.bus} REVID=${ev.rev} CC=${ev.cc} (${hwInfo.lsbNt.toFixed(2)} nT/LSB) BIST=${ev.bist}/7`);

      if (!ev.online) {
        setStep(el.stepBIST, "err", "2. NO SENSOR");
        setStep(el.stepSCAN, "err", "4. OFFLINE");
        showStartStopState(false);
        el.hwAlert.classList.add("show");
        el.hwAlertMsg.innerHTML = `<strong>RM3100 not responding (REVID=${ev.rev}).</strong> Check 3.3V/GND & wires, then click <b>RETRY SENSOR SCAN</b>.`;
      } else {
        el.hwAlert.classList.remove("show");
      }
    } else if (ev.evt === "BIST") {
      hwInfo.bist = ev.mask || 0;
      const pass = ev.mask === 7;
      setStep(el.stepBIST, pass ? "done" : "err", pass ? "2. BIST ✓ (X/Y/Z)" : `2. BIST ${ev.mask}/7`);
      logConsole(`BIST COILS: X=${ev.xok ? "PASS" : "FAIL"} Y=${ev.yok ? "PASS" : "FAIL"} Z=${ev.zok ? "PASS" : "FAIL"}`);
    } else if (ev.evt === "TARE_DONE") {
      const c = calMgr.correctSample(ev.bx, ev.by, ev.bz);
      engine.setBaseline(c.x, c.y, c.z);
      setStep(el.stepCAL, "done", "3. CAL + ZERO ✓");
      logConsole(`Zeroed Baseline: X=${c.x.toFixed(2)} Y=${c.y.toFixed(2)} Z=${c.z.toFixed(2)} uT`);
    } else if (ev.evt === "SCAN_STARTED") {
      setStep(el.stepSCAN, "done", "4. LIVE SCAN ✓");
      showStartStopState(true);
      logConsole("Continuous live waveforms STARTED.");
    } else if (ev.evt === "SCAN_STOPPED") {
      setStep(el.stepSCAN, "", "4. PAUSED");
      showStartStopState(false);
    } else if (ev.evt === "ERR") {
      showStartStopState(false);
      el.hwAlert.classList.add("show");
      el.hwAlertMsg.innerHTML = `<strong>HARDWARE ERROR:</strong> ${ev.msg}`;
      logConsole(`ERR: ${ev.msg}`);
    }
  }

  function ingestSample(sample) {
    sampleCountSec++;
    const cal = calMgr.correctSample(sample.x, sample.y, sample.z);
    const analysis = engine.processSample({ ...sample, x: cal.x, y: cal.y, z: cal.z });
    if (window.TargetEstimator) {
      const rawUT = (window.RawPanel && window.RawPanel.latestRawUT()) || { x: sample.x, y: sample.y, z: sample.z };
      analysis.estimate = window.TargetEstimator.compute(
        analysis.anomaly, rawUT, analysis.signal.noiseFloorNT / 1000, parseFloat(el.inpEstKnownDist.value));
    }
    if (window.RawPanel) {
      window.RawPanel.onProcessed({
        fw: { x: sample.x, y: sample.y, z: sample.z },
        cal: { x: cal.x, y: cal.y, z: cal.z },
        base: { x: engine.baseline.x, y: engine.baseline.y, z: engine.baseline.z },
        anom: analysis.anomaly
      });
    }

    const a = analysis.anomaly;
    peakHold.dx = Math.max(Math.abs(a.dx) * 1000, peakHold.dx * 0.95);
    peakHold.dy = Math.max(Math.abs(a.dy) * 1000, peakHold.dy * 0.95);
    peakHold.dz = Math.max(Math.abs(a.dz) * 1000, peakHold.dz * 0.95);
    peakHold.dB = Math.max(a.dBnT, peakHold.dB * 0.95);

    const norm = Math.min(1, Math.log10(1 + a.dB * 8.0) / 2.2);
    heatmapCols.push({ norm, dB: a.dB, quad: analysis.classification.quadState });
    if (heatmapCols.length > MAX_HEATMAP_COLS) heatmapCols.shift();

    // Decoupled from DOM! renderLoop() handles smooth 60 FPS waveforms & 15 Hz text updates.
    latestAnalysis = analysis;
    hasNewAnalysis = true;
    updateAudioTone(analysis);
  }

  // ==================== 3D FIGURE-8 HARD/SOFT-IRON CALIBRATION ====================
  function runSpinCalibration() {
    if (measuredHz < 2) {
      logConsole("Start Live Scan first before running 3D Figure-8 calibration.");
      return;
    }
    calMgr.startSpinCalibration();
    let secs = 8;
    el.btnSpinCal.disabled = true;
    setStep(el.stepCAL, "active", `3. SPIN (${secs}s)`);
    logConsole("3D Calibration STARTED: slowly rotate RM3100 in a Figure-8 for 8s...");

    spinCountdownTimer = setInterval(() => {
      secs--;
      if (secs > 0) {
        el.btnSpinCal.textContent = `ROTATE SENSOR... ${secs}s`;
        setStep(el.stepCAL, "active", `3. SPIN (${secs}s)`);
      } else {
        clearInterval(spinCountdownTimer);
        el.btnSpinCal.disabled = false;
        el.btnSpinCal.textContent = "3D FIGURE-8 CALIBRATE (8s)";
        const res = calMgr.finishSpinCalibration();
        if (res.ok) {
          setStep(el.stepCAL, "done", "3. CAL: 3D CUSTOM ✓");
          logConsole(`3D Cal SAVED (${res.samples} pts): HardIron=[${res.hardIron.map(v => v.toFixed(2)).join(", ")}] uT`);
          sendCmd("TARE");
        } else {
          logConsole("3D Cal notice: " + res.msg);
        }
      }
    }, 1000);
  }

  // ==================== LIVE UI UPDATES (HIGH-PRECISION 1 nT DETAIL) ====================
  function updateUI(a) {
    const q = a.classification.quadState;
    el.statusBanner.className = `status-banner state-${q}`;
    el.quadBadge.className = `quad-badge ${q}`;
    const badges = {
      TP: "TP • METAL",
      TN: "TN • CLEAR",
      FP_RISK: "FP RISK • EMI",
      FN_RISK: "FN RISK • MICRO"
    };
    el.quadBadge.textContent = badges[q] || q;
    el.quadHeadline.textContent = a.classification.quadLabel;
    el.quadReason.textContent = a.classification.reason;

    el.kpiDB.textContent = `${a.anomaly.dB.toFixed(3)} µT`;
    el.kpiNT.textContent = `${Math.round(a.anomaly.dBnT)} nT`;
    el.kpiSNR.textContent = `${a.signal.snrDB.toFixed(1)} dB (${a.classification.confidencePct}%)`;

    // 3 decimal places = 1 nT micro-precision!
    el.valDB.textContent = a.anomaly.dB.toFixed(3);
    el.valDBnT.textContent = `${Math.round(a.anomaly.dBnT)} nT`;
    el.valDX.textContent = (a.anomaly.dx >= 0 ? "+" : "") + a.anomaly.dx.toFixed(3);
    el.valDY.textContent = (a.anomaly.dy >= 0 ? "+" : "") + a.anomaly.dy.toFixed(3);
    el.valDZ.textContent = (a.anomaly.dz >= 0 ? "+" : "") + a.anomaly.dz.toFixed(3);

    // "Raw" now means counts ÷ gain (untouched). Without raw counts, label the processed value honestly.
    const ru = window.RawPanel ? window.RawPanel.latestRawUT() : null;
    if (ru) {
      el.rawX.textContent = `Raw: ${ru.x.toFixed(3)} µT`;
      el.rawY.textContent = `Raw: ${ru.y.toFixed(3)} µT`;
      el.rawZ.textContent = `Raw: ${ru.z.toFixed(3)} µT`;
    } else {
      el.rawX.textContent = `Processed: ${a.raw.x.toFixed(2)} µT`;
      el.rawY.textContent = `Processed: ${a.raw.y.toFixed(2)} µT`;
      el.rawZ.textContent = `Processed: ${a.raw.z.toFixed(2)} µT`;
    }
    el.valTotal.textContent = `${a.raw.total.toFixed(2)}`;

    const bistStr = hwInfo.bist === 7 ? "X✓Y✓Z✓" : (hwInfo.bist < 0 ? "WAIT" : `${hwInfo.bist}/7`);
    el.valBist.textContent = `BIST:${bistStr} • ${measuredHz}Hz`;
    el.noiseTag.textContent = `Noise: ${a.signal.noiseFloorNT.toFixed(1)} nT • Thr: ${Math.round(a.signal.adaptiveThreshUT * 1000)} nT`;
    el.hwBadge.textContent = `PNI CC:${hwInfo.cc} (${hwInfo.lsbNt.toFixed(1)} nT/LSB) • ${hwInfo.bus} • ${measuredHz} Hz`;

    renderEstimate(a);
  }

  // ==================== PHYSICS-BASED TARGET ESTIMATE ====================
  function fmtMoment(m) {
    if (m >= 1) return `${m.toFixed(2)}`;
    if (m >= 0.01) return `${m.toFixed(3)}`;
    return m.toExponential(2);
  }

  function renderEstimate(a) {
    const e = a.estimate;
    if (!e) return;
    const sg = (v) => (v >= 0 ? "+" : "") + v.toFixed(3);
    el.estDB.textContent = `${e.dB.toFixed(3)} µT`;
    el.estVec.textContent = `ΔBx ${sg(e.dx)} • ΔBy ${sg(e.dy)} • ΔBz ${sg(e.dz)} µT`;
    if (e.saturated) {
      el.estRange.innerHTML = `<span style="color:#fca5a5;font-weight:700;">SENSOR SATURATED (an axis ≥ 800 µT): too close, numbers are not valid.</span>`;
    } else {
      el.estRange.textContent = e.weak
        ? `Below ${e.minUsableUT.toFixed(3)} µT (5× noise): no usable target signal.`
        : `= ${(e.dB * 1000).toFixed(0)} nT change from the ZERO baseline`;
    }

    // Distance (calibrated)
    if (!e.cal) {
      el.estDist.textContent = "-- cm";
      el.estDistDetail.textContent = "Not calibrated: distance can't be known from |ΔB| alone.";
      el.estStatusTag.textContent = e.weak ? "NO TARGET SIGNAL" : "ANOMALY • NOT CALIBRATED";
    } else if (e.distance) {
      const d = e.distance;
      el.estDist.textContent = `${d.cm.toFixed(1)} cm`;
      el.estDistDetail.innerHTML =
        `${d.formula}<br>Same orientation as calibration: ${d.sameOrientLo.toFixed(1)}–${d.sameOrientHi.toFixed(1)} cm • ` +
        `if it turns: ${d.anyOrientLo.toFixed(1)}–${d.anyOrientHi.toFixed(1)} cm. Valid only for the calibrated object.`;
      el.estStatusTag.textContent = "CALIBRATED DISTANCE";
    } else {
      el.estDist.textContent = "-- cm";
      el.estDistDetail.textContent = e.saturated ? "Sensor saturated." : "Signal too weak for a distance.";
      el.estStatusTag.textContent = e.weak ? "NO TARGET SIGNAL" : "SATURATED";
    }
    el.estCalInfo.textContent = e.cal
      ? `Calibrated: |ΔB| = ${e.cal.dB.toFixed(3)} µT at ${e.cal.distCm} cm (${new Date(e.cal.time).toLocaleString()}).`
      : "Not calibrated.";

    // Moment
    if (e.moment) {
      const m = e.moment;
      el.estMoment.textContent = `${fmtMoment(m.lo)} – ${fmtMoment(m.hi)} A·m²`;
      el.estMomentDetail.textContent = `${m.formula}, at r = ${m.rCm.toFixed(1)} cm (${m.rSource}); low = end-on (k=2), high = side-on (k=1).`;
    } else {
      el.estMoment.textContent = "-- A·m²";
      el.estMomentDetail.textContent = e.weak || e.saturated
        ? "Needs a usable, unsaturated signal."
        : "Type the distance (or calibrate) to get the moment: m = ΔB · r³ ÷ (1e-7 · k).";
    }
  }

  function renderConfusionMatrix() {
    const m = engine.getConfusionMetrics();
    el.cmTP.textContent = m.tp;
    el.cmTN.textContent = m.tn;
    el.cmFP.textContent = m.fp;
    el.cmFN.textContent = m.fn;
    const pct = (v) => m.total > 0 ? `${(v * 100).toFixed(1)}%` : "--%";
    el.statAcc.textContent = pct(m.accuracy);
    el.statPrec.textContent = pct(m.precision);
    el.statRec.textContent = pct(m.recall);
  }

  // ==================== 1. BIG AUTO-ZOOM MICRO-DETAIL WAVEFORM ====================
  function drawScope() {
    const c = el.scopeCanvas;
    const ctx = c.getContext("2d");
    const w = c.width, h = c.height;

    ctx.fillStyle = "#04070b";
    ctx.fillRect(0, 0, w, h);

    // Grid
    ctx.strokeStyle = "rgba(56, 84, 114, 0.42)";
    ctx.lineWidth = 1;
    for (let i = 1; i < 6; i++) {
      const y = (h / 6) * i;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
    for (let i = 1; i < 12; i++) {
      const x = (w / 12) * i;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }

    const hist = engine.history;
    if (hist.length < 2) {
      ctx.fillStyle = "#6f869e";
      ctx.font = "bold 20px Consolas, monospace";
      ctx.fillText("CONNECT ESP32 & CLICK '▶ START LIVE SCAN' FOR REAL-TIME WAVEFORMS", 80, h * 0.52);
      return;
    }

    // Ultra-sensitive auto-zoom: zooms all the way down to ±0.15 uT (±150 nT) for minute details!
    const thresh = engine.latest.signal.adaptiveThreshUT;
    let maxAbs = Math.max(0.15, thresh * 1.8);
    for (const s of hist) {
      maxAbs = Math.max(maxAbs, Math.abs(s.dx), Math.abs(s.dy), Math.abs(s.dz), s.dB * 1.15);
    }

    const midY = h * 0.56;
    const scaleY = (h * 0.44) / maxAbs;

    // Zero baseline
    ctx.strokeStyle = "rgba(148, 163, 184, 0.45)";
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(0, midY); ctx.lineTo(w, midY); ctx.stroke();

    // Detection threshold dashed line
    const thrY = midY - thresh * scaleY;
    ctx.save();
    ctx.strokeStyle = "#f43f5e";
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.beginPath(); ctx.moveTo(0, thrY); ctx.lineTo(w, thrY); ctx.stroke();
    ctx.restore();

    const plot = (key, color, lw) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.beginPath();
      const step = w / (engine.maxHistory - 1);
      const off = (engine.maxHistory - hist.length) * step;
      for (let i = 0; i < hist.length; i++) {
        const px = off + i * step;
        const py = midY - hist[i][key] * scaleY;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.stroke();
    };

    plot("dx", "rgba(248, 113, 113, 0.88)", 2.1);
    plot("dy", "rgba(52, 211, 153, 0.88)", 2.1);
    plot("dz", "rgba(56, 189, 248, 0.92)", 2.1);
    plot("dB", "#fbbf24", 3.6);

    // Crisp scale labels (switches to nT automatically when zoomed into micro-details!)
    const fmtScale = (v) => v < 1.0 ? `${Math.round(v * 1000)} nT` : `${v.toFixed(2)} µT`;
    ctx.fillStyle = "#e2e8f0";
    ctx.font = "bold 15px Consolas, monospace";
    ctx.fillText(`+${fmtScale(maxAbs)}`, 12, 24);
    ctx.fillText(`0`, 12, midY - 6);
    ctx.fillText(`-${fmtScale(maxAbs)}`, 12, h - 12);
    ctx.fillStyle = "#fb7185";
    ctx.fillText(`THRESHOLD: ${Math.round(thresh * 1000)} nT`, w - 210, Math.max(26, thrY - 8));
  }

  // ==================== 2. DYNAMIC ALL-READINGS LIVE BAR GRAPH ====================
  function drawAllReadingsGraph() {
    const c = el.barsCanvas;
    const ctx = c.getContext("2d");
    const w = c.width, h = c.height;

    ctx.fillStyle = "#04070b";
    ctx.fillRect(0, 0, w, h);

    // Subtle horizontal grid
    ctx.strokeStyle = "rgba(56, 84, 114, 0.35)";
    ctx.lineWidth = 1;
    for (let i = 1; i <= 4; i++) {
      const y = (h / 5) * i;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }

    const ru = window.RawPanel ? window.RawPanel.latestRawUT() : null;
    const r = ru ? { x: ru.x, y: ru.y, z: ru.z, total: Math.hypot(ru.x, ru.y, ru.z) } : engine.latest.raw;
    const a = engine.latest.anomaly;

    // Divider between Raw Field (µT) on left and Micro-Change (nT) on right
    const midX = w * 0.49;
    ctx.strokeStyle = "#344c66";
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(midX, 24); ctx.lineTo(midX, h - 8); ctx.stroke();

    ctx.font = "bold 12px Consolas, monospace";
    ctx.fillStyle = "#94a3b8";
    ctx.fillText(ru ? "RAW FIELD (µT)" : "PROCESSED FIELD (µT)", 14, 18);
    ctx.fillStyle = "#fbbf24";
    ctx.fillText("MICRO CHANGE (nT)", midX + 12, 18);

    const baseLineY = h - 30;
    const maxBarH = h - 72;

    // Left 4 bars: Raw X, Raw Y, Raw Z, Total |B|
    const rawScale = Math.max(85, Math.abs(r.x), Math.abs(r.y), Math.abs(r.z), r.total) * 1.1;
    const rawBars = [
      { label: "X",   val: r.x,     abs: Math.abs(r.x),   color: "#f87171", text: r.x.toFixed(1) },
      { label: "Y",   val: r.y,     abs: Math.abs(r.y),   color: "#34d399", text: r.y.toFixed(1) },
      { label: "Z",   val: r.z,     abs: Math.abs(r.z),   color: "#38bdf8", text: r.z.toFixed(1) },
      { label: "|B|", val: r.total, abs: r.total,         color: "#c084fc", text: r.total.toFixed(1) }
    ];

    const slotL = (midX - 18) / 4;
    rawBars.forEach((b, idx) => {
      const x = 10 + idx * slotL + 6;
      const bw = slotL - 14;
      const bh = Math.max(4, (b.abs / rawScale) * maxBarH);
      const y = baseLineY - bh;

      ctx.fillStyle = b.color;
      ctx.globalAlpha = 0.85;
      ctx.fillRect(x, y, bw, bh);
      ctx.globalAlpha = 1.0;

      ctx.fillStyle = "#f1f5f9";
      ctx.font = "bold 11px Consolas, monospace";
      ctx.fillText(b.text, x - 2, Math.max(34, y - 5));
      ctx.fillStyle = b.color;
      ctx.font = "bold 13px Consolas, monospace";
      ctx.fillText(b.label, x + bw * 0.25, h - 10);
    });

    // Right 4 bars: Micro ΔX, ΔY, ΔZ, |ΔB| in nanoTesla (auto-scales down to 200 nT for ultra detail!)
    const maxNT = Math.max(200, peakHold.dx, peakHold.dy, peakHold.dz, peakHold.dB, engine.latest.signal.adaptiveThreshUT * 1500) * 1.1;
    const deltaBars = [
      { label: "ΔX",  val: Math.abs(a.dx) * 1000, peak: peakHold.dx, color: "#f87171" },
      { label: "ΔY",  val: Math.abs(a.dy) * 1000, peak: peakHold.dy, color: "#34d399" },
      { label: "ΔZ",  val: Math.abs(a.dz) * 1000, peak: peakHold.dz, color: "#38bdf8" },
      { label: "|ΔB|",val: a.dBnT,                peak: peakHold.dB, color: "#fbbf24" }
    ];

    const slotR = (w - midX - 18) / 4;
    deltaBars.forEach((b, idx) => {
      const x = midX + 10 + idx * slotR + 6;
      const bw = slotR - 14;
      const bh = Math.max(3, (b.val / maxNT) * maxBarH);
      const y = baseLineY - bh;

      ctx.fillStyle = b.color;
      ctx.globalAlpha = 0.9;
      ctx.fillRect(x, y, bw, bh);
      ctx.globalAlpha = 1.0;

      // Glowing peak-hold line
      const py = baseLineY - Math.min(maxBarH, (b.peak / maxNT) * maxBarH);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(x, py - 2, bw, 2.5);

      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 11px Consolas, monospace";
      const valTxt = b.val >= 1000 ? `${(b.val / 1000).toFixed(1)}µ` : `${Math.round(b.val)}`;
      ctx.fillText(valTxt, x, Math.max(34, y - 6));

      ctx.fillStyle = b.color;
      ctx.font = "bold 13px Consolas, monospace";
      ctx.fillText(b.label, x + bw * 0.12, h - 10);
    });

    // Baseline axis line
    ctx.strokeStyle = "rgba(148, 163, 184, 0.5)";
    ctx.beginPath(); ctx.moveTo(8, baseLineY); ctx.lineTo(w - 8, baseLineY); ctx.stroke();
  }

  // ==================== 3. DISTANCE VIEW (CALIBRATED OBJECT ONLY) ====================
  function drawSubsurfaceProfile() {
    if (el.wrapProfile.classList.contains("hidden")) return;
    const c = el.profileCanvas;
    const ctx = c.getContext("2d");
    const w = c.width, h = c.height;
    ctx.fillStyle = "#04070b";
    ctx.fillRect(0, 0, w, h);

    const e = engine.latest.estimate;
    const x0 = 70, x1 = w - 24, axisY = h * 0.62;
    const d = e && e.distance;
    const maxCm = d ? Math.max(20, Math.ceil(d.anyOrientHi * 1.3 / 10) * 10) : 100;
    const px = (cm) => x0 + (cm / maxCm) * (x1 - x0);

    // axis
    ctx.strokeStyle = "rgba(148,163,184,0.6)"; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(x0, axisY); ctx.lineTo(x1, axisY); ctx.stroke();
    ctx.fillStyle = "#94a3b8"; ctx.font = "bold 12px Consolas, monospace";
    const step = maxCm <= 40 ? 5 : maxCm <= 100 ? 10 : 25;
    for (let cm = 0; cm <= maxCm; cm += step) {
      const x = px(cm);
      ctx.beginPath(); ctx.moveTo(x, axisY - 4); ctx.lineTo(x, axisY + 4); ctx.stroke();
      ctx.fillText(`${cm}`, x - 6, axisY + 20);
    }
    ctx.fillText("cm from sensor", x1 - 110, axisY + 38);

    // sensor
    ctx.fillStyle = "#1e293b"; ctx.strokeStyle = "#22d3ee"; ctx.lineWidth = 2;
    ctx.fillRect(x0 - 58, axisY - 13, 52, 26); ctx.strokeRect(x0 - 58, axisY - 13, 52, 26);
    ctx.fillStyle = "#22d3ee"; ctx.font = "bold 11px Consolas, monospace";
    ctx.fillText("RM3100", x0 - 54, axisY + 4);

    ctx.font = "bold 13px Consolas, monospace";
    if (!e || e.weak) {
      ctx.fillStyle = "#6f869e";
      ctx.fillText("NO USABLE TARGET SIGNAL", x0 + 20, 44);
      return;
    }
    if (e.saturated) {
      ctx.fillStyle = "#fca5a5";
      ctx.fillText("SENSOR SATURATED — TOO CLOSE", x0 + 20, 44);
      return;
    }
    if (!d) {
      ctx.fillStyle = "#fbbf24";
      ctx.fillText(`|ΔB| = ${e.dB.toFixed(3)} µT — distance unknown`, x0 + 10, 40);
      ctx.fillStyle = "#94a3b8"; ctx.font = "12px Consolas, monospace";
      ctx.fillText("Calibrate with the same object at a known distance", x0 + 10, 62);
      ctx.fillText("(Target Estimate card) to place it on this axis.", x0 + 10, 80);
      return;
    }
    // range bars: wide = any orientation, narrow = same orientation as calibration
    ctx.fillStyle = "rgba(245,158,11,0.25)";
    ctx.fillRect(px(d.anyOrientLo), axisY - 22, px(d.anyOrientHi) - px(d.anyOrientLo), 44);
    ctx.fillStyle = "rgba(16,185,129,0.45)";
    ctx.fillRect(px(d.sameOrientLo), axisY - 14, px(d.sameOrientHi) - px(d.sameOrientLo), 28);
    ctx.fillStyle = "#ffffff";
    ctx.beginPath(); ctx.arc(px(d.cm), axisY, 7, 0, Math.PI * 2); ctx.fill();

    ctx.fillStyle = "#ffffff"; ctx.font = "bold 15px Consolas, monospace";
    ctx.fillText(`${d.cm.toFixed(1)} cm (calibrated object)`, x0 + 10, 34);
    ctx.font = "12px Consolas, monospace";
    ctx.fillStyle = "#6ee7b7"; ctx.fillText(`green: same orientation ${d.sameOrientLo.toFixed(1)}–${d.sameOrientHi.toFixed(1)} cm`, x0 + 10, 56);
    ctx.fillStyle = "#fcd34d"; ctx.fillText(`amber: if it turns ${d.anyOrientLo.toFixed(1)}–${d.anyOrientHi.toFixed(1)} cm`, x0 + 10, 74);
  }

  // ==================== 4. 2D SWEEP HEATMAP & DIPOLE RADAR ====================
  function thermalColor(v) {
    const t = Math.max(0, Math.min(1, v));
    if (t < 0.3) return `rgb(${Math.round(10 + t * 50)}, ${Math.round(25 + t * 220)}, ${Math.round(50 + t * 240)})`;
    if (t < 0.65) { const k = (t - 0.3) / 0.35; return `rgb(${Math.round(25 + k * 225)}, ${Math.round(91 + k * 115)}, ${Math.round(122 - k * 95)})`; }
    const k = (t - 0.65) / 0.35;
    return `rgb(255, ${Math.round(206 - k * 155)}, ${Math.round(27 + k * 10)})`;
  }

  function drawHeatmap() {
    if (el.wrapHeatmap.classList.contains("hidden")) return;
    const c = el.heatmapCanvas;
    const ctx = c.getContext("2d");
    const w = c.width, h = c.height;

    ctx.fillStyle = "#04070b";
    ctx.fillRect(0, 0, w, h);

    const mapW = Math.floor(w * 0.66);
    const colW = mapW / MAX_HEATMAP_COLS;

    for (let i = 0; i < heatmapCols.length; i++) {
      const col = heatmapCols[i];
      const x = Math.floor(i * colW);
      const barH = Math.max(10, col.norm * (h - 24));
      const grad = ctx.createLinearGradient(0, h * 0.5 - barH * 0.5, 0, h * 0.5 + barH * 0.5);
      grad.addColorStop(0, "rgba(8,18,35,0.15)");
      grad.addColorStop(0.5, thermalColor(col.norm));
      grad.addColorStop(1, "rgba(8,18,35,0.15)");
      ctx.fillStyle = grad;
      ctx.fillRect(x, h * 0.5 - barH * 0.5, Math.ceil(colW) + 1, barH);
      if (col.quad === "TP") { ctx.fillStyle = "#ef4444"; ctx.fillRect(x, 0, Math.ceil(colW) + 1, 5); }
    }

    ctx.strokeStyle = "#344c66";
    ctx.beginPath(); ctx.moveTo(mapW, 0); ctx.lineTo(mapW, h); ctx.stroke();

    const cx = mapW + (w - mapW) * 0.5;
    const cy = h * 0.54;
    const rad = Math.min((w - mapW) * 0.38, h * 0.36);

    ctx.strokeStyle = "rgba(56, 84, 114, 0.9)";
    ctx.lineWidth = 1.4;
    for (const f of [0.35, 0.7, 1.0]) { ctx.beginPath(); ctx.arc(cx, cy, rad * f, 0, Math.PI * 2); ctx.stroke(); }
    ctx.fillStyle = "#cbd5e1";
    ctx.font = "bold 12px Consolas, monospace";
    ctx.fillText("DIPOLE RADAR", mapW + 14, 20);

    const a = engine.latest.anomaly;
    if (a.dB > 0.025) {
      const ang = Math.atan2(a.dy, a.dx);
      const len = Math.min(rad, rad * (0.28 + 0.72 * Math.min(1, a.dB / 5.0)));
      ctx.strokeStyle = engine.latest.classification.detected ? "#ef4444" : "#fbbf24";
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(ang) * len, cy - Math.sin(ang) * len); ctx.stroke();
    }
  }

  function renderLoop(nowTs) {
    // Update DOM text at smooth ~15 Hz (every 65 ms) -> ZERO Chrome freeze ever!
    if (hasNewAnalysis && latestAnalysis && (nowTs - lastDomUpdateMs >= 65)) {
      lastDomUpdateMs = nowTs;
      hasNewAnalysis = false;
      updateUI(latestAnalysis);
    }
    drawScope();
    drawAllReadingsGraph();
    drawSubsurfaceProfile();
    drawHeatmap();
    requestAnimationFrame(renderLoop);
  }

  // ==================== SENSITIVITY PRESET HELPER ====================
  function applySensitivityPreset(id) {
    const p = calMgr.applyPreset(id, engine);
    syncProfileControls(p);
    sendCmd(`CC:${p.cycleCount}`);
    setTimeout(() => sendCmd(`RATE:${p.rateHz}`), 250);
    logConsole(`Applied PNI Preset: ${p.name}`);
  }

  function applyRegionalSoil(soilId) {
    const db = window.INDIA_SOIL_PROFILES || {};
    const s = db[soilId] || db.auto_indoor;
    if (!s) return;
    engine.config.soilClutterUT = s.soilClutterNT / 1000.0;
    engine.config.baselineAlpha = s.baselineAlpha;
    engine.config.thresholdUT = s.thresholdUT;
    engine.config.weakWatchUT = s.weakWatchUT;
    engine.config.cfarSigmaMult = s.cfarSigmaMult;
    engine.config.regionName = s.name;
    el.inpThresh.value = String(s.thresholdUT);
    el.selCC.value = String(s.cycleCount);
    setStep(el.stepCAL, "done", `3. SOIL: ${Math.round(s.thresholdUT * 1000)}nT`);
    sendCmd(`CC:${s.cycleCount}`);
    logConsole(`Regional Soil Baseline: ${s.name} | χ=${s.chi_v_1e5_SI}e-5 SI | IGRF=${s.igrfTotalUT}uT | Clutter=${s.soilClutterNT}nT`);
  }

  // ==================== EVENT LISTENERS ====================
  el.btnOneClickStart.addEventListener("click", oneClickStartScan);
  el.btnStopScan.addEventListener("click", stopScan);
  el.btnRetrySensor.addEventListener("click", () => sendCmd("START"));
  el.btnAudio.addEventListener("click", toggleAudio);
  el.btnDisconnectUSB.addEventListener("click", disconnectUSB);

  if (el.topSoilSelect) el.topSoilSelect.addEventListener("change", () => applyRegionalSoil(el.topSoilSelect.value));
  el.topSensSelect.addEventListener("change", () => applySensitivityPreset(el.topSensSelect.value));
  el.selCalPreset.addEventListener("change", () => applySensitivityPreset(el.selCalPreset.value));

  el.btnSettings.addEventListener("click", () => {
    el.settingsDrawer.classList.toggle("open");
    if (el.settingsDrawer.classList.contains("open")) {
      el.settingsDrawer.scrollIntoView({ behavior: "smooth" });
    }
  });
  el.btnCloseSettings.addEventListener("click", () => el.settingsDrawer.classList.remove("open"));

  el.btnTare.addEventListener("click", async () => {
    const sent = await sendCmd("TARE");
    if (!sent && engine.latest.raw.total > 0) {
      const r = engine.latest.raw;
      engine.setBaseline(r.x, r.y, r.z);
      setStep(el.stepCAL, "done", "3. CAL + ZERO ✓");
      logConsole(`Local Zero locked at (${r.x.toFixed(2)}, ${r.y.toFixed(2)}, ${r.z.toFixed(2)}) uT`);
    }
  });

  el.btnBistOnly.addEventListener("click", () => sendCmd("BIST"));

  el.tabProfile.addEventListener("click", () => {
    el.tabProfile.classList.add("active"); el.tabHeatmap.classList.remove("active");
    el.wrapProfile.classList.remove("hidden"); el.wrapHeatmap.classList.add("hidden");
  });
  el.tabHeatmap.addEventListener("click", () => {
    el.tabHeatmap.classList.add("active"); el.tabProfile.classList.remove("active");
    el.wrapHeatmap.classList.remove("hidden"); el.wrapProfile.classList.add("hidden");
  });
  el.btnClearMap.addEventListener("click", () => {
    heatmapCols.length = 0;
    engine.history.length = 0;
    peakHold.dx = peakHold.dy = peakHold.dz = peakHold.dB = 0;
  });

  el.btnSpinCal.addEventListener("click", runSpinCalibration);

  el.btnExportCal.addEventListener("click", () => {
    const blob = new Blob([calMgr.exportJSON()], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = "rm3100_calibrated_profile.json"; a.click();
    URL.revokeObjectURL(url);
  });

  el.btnImportCal.addEventListener("click", () => el.fileCalInput.click());
  el.fileCalInput.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const p = calMgr.importJSON(await file.text(), engine);
      syncProfileControls(p);
      logConsole(`Imported Calibration File: ${p.name || file.name}`);
    } catch (err) { logConsole("Import error: " + err.message); }
  });

  el.btnEstCal.addEventListener("click", () => {
    const d = parseFloat(el.inpEstCalDist.value);
    const r = window.TargetEstimator.calibrate(engine, d);
    logConsole(r.msg);
    el.estCalInfo.textContent = r.msg;
  });
  el.btnEstCalClear.addEventListener("click", () => {
    window.TargetEstimator.clear();
    el.estCalInfo.textContent = "Not calibrated.";
    logConsole("Distance calibration cleared.");
  });

  el.selCC.addEventListener("change", () => sendCmd(`CC:${el.selCC.value}`));
  el.selRate.addEventListener("change", () => sendCmd(`RATE:${el.selRate.value}`));
  el.inpThresh.addEventListener("change", () => {
    engine.config.thresholdUT = Math.max(0.02, parseFloat(el.inpThresh.value) || 0.08);
    logConsole(`Threshold set to ${Math.round(engine.config.thresholdUT * 1000)} nT`);
  });

  el.btnVerifyMetal.addEventListener("click", () => {
    const r = engine.recordGroundTruth(true, "Verified Metal");
    renderConfusionMatrix();
    logConsole(`Ground Truth METAL -> ${r.outcome}`);
  });
  el.btnVerifyClear.addEventListener("click", () => {
    const r = engine.recordGroundTruth(false, "Verified Clear");
    renderConfusionMatrix();
    logConsole(`Ground Truth CLEAR -> ${r.outcome}`);
  });
  el.btnResetCM.addEventListener("click", () => { engine.resetConfusionMatrix(); renderConfusionMatrix(); });
  el.btnExportCSV.addEventListener("click", () => {
    const blob = new Blob([engine.exportCSV()], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = `rm3100_log_${Date.now()}.csv`; a.click();
    URL.revokeObjectURL(url);
  });

  setInterval(() => {
    measuredHz = sampleCountSec;
    sampleCountSec = 0;
  }, 1000);

  if (window.RawPanel) window.RawPanel.init({ calMgr, engine, sendCmd, log: logConsole });

  renderConfusionMatrix();
  requestAnimationFrame(renderLoop);
})();
