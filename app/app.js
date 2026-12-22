/**
 * MAG-SENTINEL RM3100 v4.0 — Live controller for one or two RM3100 sensors
 * ---------------------------------------------------------------------------
 * Each sensor (S1, S2) has its own pipeline:
 *   counts ÷ gain → median-of-3 → hard/soft-iron (its own 3D calibration)
 *   → ZERO baseline → ΔB → MagnetometerPhysicsEngine (threshold + persistence)
 * The array decision combines them: METAL if any sensor detects; the banner
 * shows the strongest sensor and which side (left/right) the signal is on.
 * With firmware v3.x or a diagnostic sketch only S1 exists and the app behaves
 * like v3.2.
 */

(() => {
  const N = 2;
  const LABELS = ["S1", "S2"];
  const S_COLORS = ["#fbbf24", "#22d3ee"];    // S1 amber, S2 cyan (waveforms, radar, array strip)
  const TARE_SAMPLES = 30;                     // ~1.2 s at 25 Hz
  const STALE_MS = 1500;                       // a sensor silent this long drops out of the array decision
  const MAX_HEATMAP_COLS = 200;

  // ==================== PER-SENSOR CHANNELS ====================
  const channels = LABELS.map((label, i) => {
    const calMgr = new window.CalibrationManager(i === 0 ? "rm3100_cal_v31" : "rm3100_cal_v40_s2");
    const engine = new window.MagnetometerPhysicsEngine();
    calMgr.syncToEngine(engine);
    return {
      idx: i, label, color: S_COLORS[i], calMgr, engine,
      est: window.createTargetEstimator(i === 0 ? "rm3100_target_cal_v1" : "rm3100_target_cal_v1_s2"),
      med: [],                 // last 3 readings for the median filter
      tare: null,              // {n, sx, sy, sz} while zeroing
      active: false,           // has delivered data
      lastSeen: 0,
      latest: null,            // latest engine analysis (+ .estimate)
      hw: { present: null, rev: null, bist: -1, addr: null, timeouts: 0 },
      peak: { dx: 0, dy: 0, dz: 0, dB: 0 },
      heat: [],
      count: 0, hz: 0
    };
  });

  // Thresholds/presets come from S1's saved profile; S2 copies them but keeps its own iron calibration.
  function syncProfileToAll() {
    const p = channels[0].calMgr.activeProfile;
    channels.slice(1).forEach((c) => {
      c.calMgr.activeProfile = { ...p, hardIron: [...c.calMgr.hardIron], softIronScale: [...c.calMgr.softIronScale] };
      c.calMgr.syncToEngine(c.engine);
      c.calMgr.saveCustom();
    });
  }
  syncProfileToAll();

  const detLog = new window.DetectionLog();

  // Array layout (which side S1 is on, spacing for phase 2)
  const LAYOUT_KEY = "rm3100_array_layout_v1";
  let layout = { s1Side: "LEFT", spacingCm: 20 };
  try { const s = JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null"); if (s) layout = { ...layout, ...s }; } catch (_) {}
  const saveLayout = () => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch (_) {} };
  const sideOf = (i) => (i === 0 ? layout.s1Side : (layout.s1Side === "LEFT" ? "RIGHT" : "LEFT"));

  const $ = (id) => document.getElementById(id);
  const el = {
    connSubtitle: $("connSubtitle"),
    stepUSB: $("stepUSB"), stepBIST: $("stepBIST"), stepCAL: $("stepCAL"), stepSCAN: $("stepSCAN"),

    topSoilSelect: $("topSoilSelect"), topSensSelect: $("topSensSelect"),
    btnOneClickStart: $("btnOneClickStart"), btnStopScan: $("btnStopScan"), btnTare: $("btnTare"),
    btnAudio: $("btnAudio"), btnSettings: $("btnSettings"), btnCloseSettings: $("btnCloseSettings"),
    settingsDrawer: $("settingsDrawer"),

    hwAlert: $("hwAlert"), hwAlertMsg: $("hwAlertMsg"), btnRetrySensor: $("btnRetrySensor"),

    statusBanner: $("statusBanner"), quadBadge: $("quadBadge"), quadHeadline: $("quadHeadline"), quadReason: $("quadReason"),
    kpiDB: $("kpiDB"), kpiNT: $("kpiNT"), kpiSNR: $("kpiSNR"),

    hwBadge: $("hwBadge"), selScopeView: $("selScopeView"), legendItems: $("legendItems"),
    arrDB: [$("arrDB0"), $("arrDB1")], arrSub: [$("arrSub0"), $("arrSub1")], arrBox: [$("arrBox0"), $("arrBox1")],
    arrSideLbl: [$("arrSide0"), $("arrSide1")], arrSide: $("arrSide"), arrTrig: $("arrTrig"), arrayStrip: $("arrayStrip"),
    lblAxisSrc: $("lblAxisSrc"),
    valDB: $("valDB"), valDBnT: $("valDBnT"),
    valDX: $("valDX"), valDY: $("valDY"), valDZ: $("valDZ"),
    rawX: $("rawX"), rawY: $("rawY"), rawZ: $("rawZ"),
    valTotal: $("valTotal"), valBist: $("valBist"), noiseTag: $("noiseTag"),

    tabProfile: $("tabProfile"), tabHeatmap: $("tabHeatmap"), wrapProfile: $("wrapProfile"), wrapHeatmap: $("wrapHeatmap"),
    btnClearMap: $("btnClearMap"),

    selEstSensor: $("selEstSensor"), estStatusTag: $("estStatusTag"),
    estDB: $("estDB"), estVec: $("estVec"), estRange: $("estRange"),
    estDist: $("estDist"), estDistDetail: $("estDistDetail"),
    inpEstCalDist: $("inpEstCalDist"), btnEstCal: $("btnEstCal"), btnEstCalClear: $("btnEstCalClear"), estCalInfo: $("estCalInfo"),
    inpEstKnownDist: $("inpEstKnownDist"), estMoment: $("estMoment"), estMomentDetail: $("estMomentDetail"),

    cmTP: $("cmTP"), cmTN: $("cmTN"), cmFP: $("cmFP"), cmFN: $("cmFN"),
    statAcc: $("statAcc"), statPrec: $("statPrec"), statRec: $("statRec"),
    btnVerifyMetal: $("btnVerifyMetal"), btnVerifyClear: $("btnVerifyClear"),
    btnExportCSV: $("btnExportCSV"), btnResetCM: $("btnResetCM"),

    selCalPreset: $("selCalPreset"), btnSpinCal: $("btnSpinCal"),
    btnImportCal: $("btnImportCal"), btnExportCal: $("btnExportCal"), fileCalInput: $("fileCalInput"),
    selCC: $("selCC"), selRate: $("selRate"), inpThresh: $("inpThresh"), baudSelect: $("baudSelect"),
    selS1Side: $("selS1Side"), inpSpacing: $("inpSpacing"),
    btnBistOnly: $("btnBistOnly"), btnDisconnectUSB: $("btnDisconnectUSB"), hwConsole: $("hwConsole"),

    scopeCanvas: $("scopeCanvas"), barsCanvas: $("barsCanvas"), profileCanvas: $("profileCanvas"), heatmapCanvas: $("heatmapCanvas")
  };

  // ==================== STATE ====================
  let serialPort = null, serialReader = null, serialWriter = null;
  let readablePipeDone = null, writablePipeDone = null, serialKeepReading = false;

  let startWatchdogTimer = null;
  let receivedReplyAfterStart = false;
  let isScanning = false;
  let latestAnalysis = null;       // combined array analysis
  let hasNewAnalysis = false;
  let lastDomUpdateMs = 0;
  let measuredHz = 0;
  let estIdx = 0;                  // sensor shown in the TARGET ESTIMATE card
  let scopeView = "both";          // "both" | "0" | "1"
  let ledState = null;
  let hwInfo = { cc: 400, hz: 25, bus: "USB", online: false, lsbNt: 6.67, fw: "", nsens: 0 };

  let audioCtx = null, oscNode = null, gainNode = null, audioEnabled = false;
  let spinCountdownTimer = null;

  const activeChannels = () => {
    const now = performance.now();
    return channels.filter((c) => c.active && c.latest && now - c.lastSeen < STALE_MS);
  };

  function syncProfileControls(p) {
    if (el.topSensSelect.querySelector(`option[value="${p.id}"]`)) {
      el.topSensSelect.value = p.id;
      el.selCalPreset.value = p.id;
    }
    el.selCC.value = String(p.cycleCount);
    if (el.selRate.querySelector(`option[value="${p.rateHz}"]`)) el.selRate.value = String(p.rateHz);
    el.inpThresh.value = String(p.thresholdUT);
    setStep(el.stepCAL, "done", `3. CAL: ${Math.round(p.thresholdUT * 1000)}nT`);
  }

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
    el.btnOneClickStart.classList.toggle("hidden", scanning);
    el.btnStopScan.classList.toggle("hidden", !scanning);
  }

  syncProfileControls(channels[0].calMgr.activeProfile);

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

  // ==================== WEB SERIAL USB ====================
  async function ensureUSBConnected() {
    if (!("serial" in navigator)) {
      alert("Direct USB Serial requires Google Chrome or Microsoft Edge opened via LAUNCH_OFFLINE_APP.bat (http://127.0.0.1:8080).");
      return false;
    }
    if (serialPort && serialPort.readable && serialWriter && serialKeepReading) return true;

    try {
      const baudRate = parseInt(el.baudSelect.value, 10) || 115200;
      if (!serialPort) serialPort = await navigator.serial.requestPort();
      if (!serialPort.readable || !serialPort.writable) await serialPort.open({ baudRate });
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
          for (const line of lines) if (line.trim()) handleIncomingLine(line.trim());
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

    hwInfo.online = false;
    ledState = null;
    setStep(el.stepUSB, "", "1. USB");
    setStep(el.stepBIST, "", "2. BIST");
    setStep(el.stepSCAN, "", "4. LIVE SCAN");
    el.hwAlert.classList.remove("show");
    el.connSubtitle.textContent = "OFFLINE LIVE • DISCONNECTED";
    logConsole("USB Serial disconnected.");
  }

  async function sendCmd(cmd, quiet = false) {
    if (!serialWriter) return false;
    try {
      await serialWriter.write(cmd + "\n");
      if (!quiet) logConsole(`TX -> ${cmd}`);
      return true;
    } catch (err) {
      logConsole("TX error: " + err.message);
      return false;
    }
  }

  // ==================== ONE-CLICK START / RESUME ====================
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

      // Cover ESP32 boot delay
      setTimeout(() => { if (!receivedReplyAfterStart && isScanning) sendCmd("START"); }, 450);
      setTimeout(() => { if (!receivedReplyAfterStart && isScanning) sendCmd("START"); }, 1650);

      startWatchdogTimer = setTimeout(() => {
        if (!receivedReplyAfterStart && isScanning) {
          setStep(el.stepBIST, "err", "2. NO REPLY");
          setStep(el.stepSCAN, "err", "4. TIMEOUT");
          showStartStopState(false);
          el.hwAlert.classList.add("show");
          el.hwAlertMsg.innerHTML =
            `<strong>No JSON data from ESP32 yet.</strong> Upload <b>v4.0</b> of <code>esp32_rm3100_tactical.ino</code>, close Arduino Serial Monitor, press ESP32 <b>EN/RST</b>, then click <b>RETRY SENSOR SCAN</b>.`;
          logConsole("TIMEOUT: Upload esp32_rm3100_tactical.ino v4.0 and close Arduino Serial Monitor.");
        }
      }, 4800);
    } else {
      receivedReplyAfterStart = true;
      showStartStopState(true);
      setStep(el.stepSCAN, "done", "4. LIVE SCAN ✓");
      await sendCmd("START");
    }
  }

  async function stopScan() {
    clearTimeout(startWatchdogTimer);
    showStartStopState(false);
    if (serialWriter) await sendCmd("STOP");
    el.hwAlert.classList.remove("show");
    setStep(el.stepSCAN, "", "4. PAUSED");
    logConsole("Live scanning paused (USB stays connected — click ▶ START LIVE SCAN to resume).");
  }

  // ==================== INCOMING DATA ====================
  function markOnline(busLabel, stepText) {
    if (hwInfo.online) return;
    hwInfo.online = true;
    if (busLabel) hwInfo.bus = busLabel;
    el.hwAlert.classList.remove("show");
    setStep(el.stepUSB, "done", "1. USB ✓");
    setStep(el.stepSCAN, "done", stepText || "4. LIVE SCAN ✓");
    showStartStopState(true);
    startTare("first data");
  }

  function handleIncomingLine(line) {
    if (!line.startsWith("{")) {
      // Diagnostic sketches print readings as text (sensor 1 only).
      const rs = window.RawPanel.onText(line);
      if (rs) {
        receivedReplyAfterStart = true;
        clearTimeout(startWatchdogTimer);
        if (!hwInfo.online) {
          markOnline("TEXT SKETCH", "4. RAW (TEXT SKETCH)");
          logConsole("Receiving text readings from a diagnostic sketch (S1 only). Upload esp32_rm3100_tactical.ino v4.0 for the array.");
        }
        rs.forEach((r) => ingestReading(r, Date.now()));
        afterReadings();
        return;
      }
      if (line.length > 2 && !line.startsWith("ets ")) logConsole(`ESP32: ${line}`);
      return;
    }
    let obj;
    try { obj = JSON.parse(line); } catch (_) { return; }

    receivedReplyAfterStart = true;
    clearTimeout(startWatchdogTimer);

    if (obj.evt) {
      window.RawPanel.onJson(line, obj);
      handleHardwareEvent(obj);
      return;
    }

    const rs = window.RawPanel.onJson(line, obj);
    if (!rs) return;
    if (obj.cc) hwInfo.cc = obj.cc;
    if (obj.hz) hwInfo.hz = obj.hz;
    if (typeof obj.bist === "number") channels[0].hw.bist = obj.bist;   // v3.x packets
    markOnline();
    const t = typeof obj.t === "number" ? obj.t : Date.now();
    rs.forEach((r) => ingestReading(r, t));
    afterReadings();
  }

  function describeSensor(c) {
    const h = c.hw;
    if (!h.present) return `${c.label}: not found`;
    const bist = h.bist === 7 ? "BIST ✓" : `BIST ${h.bist}/7`;
    return `${c.label}: REVID ${h.rev}${h.addr && h.addr !== "0x00" ? ` @${h.addr}` : ""} ${bist}${h.timeouts ? ` (${h.timeouts} timeouts)` : ""}`;
  }

  function updateBistStep() {
    const known = channels.filter((c) => c.hw.present);
    if (!known.length) return;
    const parts = known.map((c) => `${c.label}${c.hw.bist === 7 ? "✓" : (c.hw.bist < 0 ? "?" : ` ${c.hw.bist}/7`)}`);
    const allOk = known.every((c) => c.hw.bist === 7);
    setStep(el.stepBIST, allOk ? "done" : "err", `2. BIST ${parts.join(" ")}`);
  }

  function handleHardwareEvent(ev) {
    if (ev.evt === "INFO") {
      hwInfo.fw = ev.fw || hwInfo.fw;
      hwInfo.cc = ev.cc || hwInfo.cc;
      hwInfo.hz = ev.hz || hwInfo.hz;
      hwInfo.bus = ev.bus || "LIVE";
      hwInfo.lsbNt = ev.lsb_nt || (1000 / ((0.3671 * hwInfo.cc) + 1.5));
      if (Array.isArray(ev.sensors)) {
        ev.sensors.slice(0, N).forEach((s, i) => {
          const h = channels[i].hw;
          h.present = Boolean(s.ok);
          h.rev = s.rev; h.addr = s.addr; h.timeouts = s.to || 0;
          h.bist = s.ok ? s.bist : -1;
        });
        hwInfo.nsens = ev.nsens ?? channels.filter((c) => c.hw.present).length;
      } else {
        const h = channels[0].hw;
        h.present = Boolean(ev.online); h.rev = ev.rev; h.bist = ev.bist ?? h.bist;
        hwInfo.nsens = ev.online ? 1 : 0;
      }
      logConsole(`RM3100 INFO (fw ${ev.fw || "?"}): Bus=${ev.bus} CC=${ev.cc} (${hwInfo.lsbNt.toFixed(2)} nT/LSB) • ` +
        (Array.isArray(ev.sensors) ? channels.map(describeSensor).join(" • ") : `REVID=${ev.rev} BIST=${ev.bist}/7`));

      if (!ev.online) {
        setStep(el.stepBIST, "err", "2. NO SENSOR");
        setStep(el.stepSCAN, "err", "4. OFFLINE");
        showStartStopState(false);
        el.hwAlert.classList.add("show");
        el.hwAlertMsg.innerHTML = `<strong>No RM3100 responding.</strong> Check 3.3V/GND, CS (S1 → GPIO 5, S2 → GPIO 27) or I2C SA0 wiring, then click <b>RETRY SENSOR SCAN</b>.`;
      } else {
        el.hwAlert.classList.remove("show");
        if (Array.isArray(ev.sensors) && hwInfo.nsens === 1) {
          const missing = channels.find((c) => !c.hw.present);
          logConsole(`Only one sensor found — running single-sensor mode. For the array, check ${missing.label}'s wiring ` +
            `(SPI: CS → GPIO ${missing.idx === 0 ? 5 : 27}; I2C: SA0 → ${missing.idx === 0 ? "GND" : "3V3"}).`);
        }
        updateBistStep();
      }
    } else if (ev.evt === "BIST") {
      const i = Math.max(0, Math.min(N - 1, (ev.id || 1) - 1));
      const h = channels[i].hw;
      h.present = true;
      h.bist = ev.mask || 0;
      updateBistStep();
      logConsole(`${channels[i].label} BIST COILS: X=${ev.xok ? "PASS" : "FAIL"} Y=${ev.yok ? "PASS" : "FAIL"} Z=${ev.zok ? "PASS" : "FAIL"}`);
    } else if (ev.evt === "SCAN_STARTED") {
      setStep(el.stepSCAN, "done", "4. LIVE SCAN ✓");
      showStartStopState(true);
      logConsole("Continuous live waveforms STARTED.");
      startTare("scan started");
    } else if (ev.evt === "SCAN_STOPPED") {
      setStep(el.stepSCAN, "", "4. PAUSED");
      showStartStopState(false);
    } else if (ev.evt === "ERR") {
      showStartStopState(false);
      el.hwAlert.classList.add("show");
      el.hwAlertMsg.innerHTML = `<strong>HARDWARE ERROR:</strong> ${ev.msg}`;
      logConsole(`ERR: ${ev.msg}`);
    }
    // TARE_START / TARE_DONE from v3.x firmware are ignored: zeroing is done here (startTare).
  }

  // ==================== PER-SENSOR PIPELINE ====================
  const median3 = (a, b, c) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));

  function medianPush(ch, r) {
    ch.med.push({ x: r.x, y: r.y, z: r.z });
    if (ch.med.length > 3) ch.med.shift();
    if (ch.med.length < 3) return { x: r.x, y: r.y, z: r.z };
    const [a, b, c] = ch.med;
    return { x: median3(a.x, b.x, c.x), y: median3(a.y, b.y, c.y), z: median3(a.z, b.z, c.z) };
  }

  function startTare(reason) {
    channels.forEach((c) => { c.tare = { n: 0, sx: 0, sy: 0, sz: 0 }; });
    setStep(el.stepCAL, "active", "3. ZEROING...");
    logConsole(`ZERO/TARE (${reason}): keep the sensors still and away from metal for ~1 s...`);
  }

  function finishTareIfDone() {
    const act = channels.filter((c) => c.active);
    if (act.length && act.every((c) => !c.tare)) setStep(el.stepCAL, "done", "3. CAL + ZERO ✓");
  }

  function ingestReading(r, tMs) {
    const ch = channels[r.idx];
    if (!ch || r.zero) return;   // all-zero glitch frame: shown in RAW panel, kept out of detection
    ch.active = true;
    ch.lastSeen = performance.now();
    ch.count++;

    const m = medianPush(ch, r);
    const cal = ch.calMgr.correctSample(m.x, m.y, m.z);

    if (ch.tare) {
      const t = ch.tare;
      t.sx += cal.x; t.sy += cal.y; t.sz += cal.z; t.n++;
      if (t.n >= TARE_SAMPLES) {
        ch.engine.setBaseline(t.sx / t.n, t.sy / t.n, t.sz / t.n);
        ch.tare = null;
        const b = ch.engine.baseline;
        logConsole(`${ch.label} zeroed: X=${b.x.toFixed(2)} Y=${b.y.toFixed(2)} Z=${b.z.toFixed(2)} µT (|B| ${b.mag.toFixed(2)} µT)`);
        finishTareIfDone();
      }
    }

    const a = ch.engine.processSample({ t: tMs, x: cal.x, y: cal.y, z: cal.z });
    const rawUT = window.RawPanel.latestRawUT(r.idx) || { x: r.x, y: r.y, z: r.z };
    const known = r.idx === estIdx ? parseFloat(el.inpEstKnownDist.value) : NaN;
    a.estimate = ch.est.compute(a.anomaly, rawUT, a.signal.noiseFloorNT / 1000, known);

    window.RawPanel.onProcessed(r.idx, {
      med: m, cal,
      base: { x: ch.engine.baseline.x, y: ch.engine.baseline.y, z: ch.engine.baseline.z },
      anom: a.anomaly
    });

    const an = a.anomaly, pk = ch.peak;
    pk.dx = Math.max(Math.abs(an.dx) * 1000, pk.dx * 0.95);
    pk.dy = Math.max(Math.abs(an.dy) * 1000, pk.dy * 0.95);
    pk.dz = Math.max(Math.abs(an.dz) * 1000, pk.dz * 0.95);
    pk.dB = Math.max(an.dBnT, pk.dB * 0.95);

    ch.heat.push({ norm: Math.min(1, Math.log10(1 + an.dB * 8.0) / 2.2), quad: a.classification.quadState });
    if (ch.heat.length > MAX_HEATMAP_COLS) ch.heat.shift();

    ch.latest = a;
  }

  // ==================== ARRAY DECISION ====================
  function combineArray() {
    const act = activeChannels();
    if (!act.length) return null;
    const ratio = (c) => c.latest.anomaly.dB / Math.max(1e-6, c.latest.signal.adaptiveThreshUT);
    const det = act.filter((c) => c.latest.classification.detected);
    const pool = det.length ? det : act;
    const prim = pool.reduce((b, c) => (ratio(c) > ratio(b) ? c : b));
    const pa = prim.latest;
    const cls = { ...pa.classification };

    // Which side is the signal on? Only meaningful with both sensors and a signal above the watch level.
    let side = null;
    if (act.length === 2 && cls.quadState !== "TN") {
      const q = act[0].latest.anomaly.dB / Math.max(1e-6, act[1].latest.anomaly.dB);
      side = q > 1.5 ? sideOf(0) : (q < 1 / 1.5 ? sideOf(1) : "CENTRE");
    }

    if ((act.length > 1 || prim.idx !== 0) && cls.quadState !== "TN") {   // on clear ground the "strongest" sensor is just noise
      const tag = `[${prim.label}${act.length > 1 ? ` • ${sideOf(prim.idx)}` : ""}] `;
      let extra = "";
      if (det.length === 2) extra = " Both sensors detect it.";
      else if (det.length === 1 && act.length === 2) extra = ` Only ${det[0].label} detects it.`;
      cls.reason = tag + cls.reason + extra;
    }

    const estCh = channels[estIdx];
    return {
      ...pa,
      classification: cls,
      primaryIdx: prim.idx,
      triggeredBy: det.map((c) => c.label).join("+") || "-",
      side,
      nActive: act.length,
      perSensor: act.map((c) => ({ idx: c.idx, label: c.label, dBuT: c.latest.anomaly.dB, quad: c.latest.classification.quadState })),
      estimate: estCh.latest ? estCh.latest.estimate : null
    };
  }

  function afterReadings() {
    const combined = combineArray();
    if (!combined) return;
    latestAnalysis = combined;
    hasNewAnalysis = true;
    updateAudioTone(combined);
    updateAlertLed(combined.classification.detected);
  }

  // Firmware v4.0 drives the ESP32 LED (GPIO 2) from the array decision.
  function updateAlertLed(on) {
    if (!/^4/.test(hwInfo.fw || "") || on === ledState) return;
    ledState = on;
    sendCmd(`ALERT:${on ? 1 : 0}`, true);
  }

  // ==================== 3D FIGURE-8 HARD/SOFT-IRON CALIBRATION ====================
  function runSpinCalibration() {
    const act = channels.filter((c) => c.active);
    if (measuredHz < 2 || !act.length) {
      logConsole("Start Live Scan first before running 3D Figure-8 calibration.");
      return;
    }
    act.forEach((c) => c.calMgr.startSpinCalibration());
    let secs = 8;
    el.btnSpinCal.disabled = true;
    setStep(el.stepCAL, "active", `3. SPIN (${secs}s)`);
    logConsole(`3D Calibration STARTED for ${act.map((c) => c.label).join(" + ")}: rotate the sensor bar slowly in a figure-8 for 8 s...`);

    spinCountdownTimer = setInterval(() => {
      secs--;
      if (secs > 0) {
        el.btnSpinCal.textContent = `ROTATE SENSOR... ${secs}s`;
        setStep(el.stepCAL, "active", `3. SPIN (${secs}s)`);
        return;
      }
      clearInterval(spinCountdownTimer);
      el.btnSpinCal.disabled = false;
      el.btnSpinCal.textContent = "3D FIGURE-8 CALIBRATE (8s)";
      let anyOk = false;
      act.forEach((c) => {
        const res = c.calMgr.finishSpinCalibration();
        if (res.ok) {
          anyOk = true;
          logConsole(`${c.label} 3D Cal SAVED (${res.samples} pts): HardIron=[${res.hardIron.map((v) => v.toFixed(2)).join(", ")}] µT`);
        } else {
          logConsole(`${c.label} 3D Cal notice: ${res.msg}`);
        }
      });
      if (anyOk) startTare("after 3D calibration");
      else setStep(el.stepCAL, "err", "3. SPIN FAILED");
    }, 1000);
  }

  // ==================== LIVE UI UPDATES ====================
  const sg3 = (v) => (v >= 0 ? "+" : "") + v.toFixed(3);

  function readoutChannel(a) {
    if (scopeView === "0" || scopeView === "1") return channels[Number(scopeView)];
    return channels[a.primaryIdx ?? 0];
  }

  function updateArrayStrip(a) {
    const now = performance.now();
    const twoKnown = channels.filter((c) => c.active || c.hw.present).length > 1;
    el.arrayStrip.classList.toggle("single", !twoKnown);
    channels.forEach((c, i) => {
      el.arrSideLbl[i].textContent = sideOf(i);
      const box = el.arrBox[i];
      const live = c.active && c.latest && now - c.lastSeen < STALE_MS;
      box.className = "array-box" + (live ? ` q-${c.latest.classification.quadState}` : " off");
      if (!live) {
        el.arrDB[i].textContent = "—";
        el.arrSub[i].textContent = c.active ? "NO DATA (stalled)" : (c.hw.present === false ? "not connected" : "waiting...");
        return;
      }
      const la = c.latest;
      const ru = window.RawPanel.latestRawUT(i);
      const tot = ru ? Math.hypot(ru.x, ru.y, ru.z) : la.raw.total;
      el.arrDB[i].textContent = `${Math.round(la.anomaly.dBnT)} nT`;
      el.arrSub[i].textContent = `|B| ${tot.toFixed(2)} µT • ${c.hz} Hz • ${c.tare ? "ZEROING" : la.classification.quadState}`;
    });
    el.arrSide.textContent = a.side || "—";
    el.arrTrig.textContent = a.triggeredBy !== "-" ? `detected by ${a.triggeredBy}` : (a.nActive > 1 ? "no detection" : "single sensor");
  }

  function updateUI(a) {
    const q = a.classification.quadState;
    el.statusBanner.className = `status-banner state-${q}`;
    el.quadBadge.className = `quad-badge ${q}`;
    const badges = { TP: "TP • METAL", TN: "TN • CLEAR", FP_RISK: "FP RISK • EMI", FN_RISK: "FN RISK • MICRO" };
    el.quadBadge.textContent = badges[q] || q;
    el.quadHeadline.textContent = a.classification.quadLabel;
    el.quadReason.textContent = a.classification.reason;

    el.kpiDB.textContent = `${a.anomaly.dB.toFixed(3)} µT`;
    el.kpiNT.textContent = `${Math.round(a.anomaly.dBnT)} nT`;
    el.kpiSNR.textContent = `${a.signal.snrDB.toFixed(1)} dB (${a.classification.confidencePct}%)`;

    updateArrayStrip(a);

    // Numeric strip: the sensor picked in the waveform view (or the strongest one)
    const rc = readoutChannel(a);
    const ra = rc.latest;
    const multi = a.nActive > 1 || rc.idx !== 0;
    el.lblAxisSrc.textContent = multi ? `(${rc.label})` : "";
    if (ra) {
      el.valDB.textContent = ra.anomaly.dB.toFixed(3);
      el.valDBnT.textContent = `${Math.round(ra.anomaly.dBnT)} nT`;
      el.valDX.textContent = sg3(ra.anomaly.dx);
      el.valDY.textContent = sg3(ra.anomaly.dy);
      el.valDZ.textContent = sg3(ra.anomaly.dz);
      const ru = window.RawPanel.latestRawUT(rc.idx);
      if (ru) {
        el.rawX.textContent = `Raw: ${ru.x.toFixed(3)} µT`;
        el.rawY.textContent = `Raw: ${ru.y.toFixed(3)} µT`;
        el.rawZ.textContent = `Raw: ${ru.z.toFixed(3)} µT`;
      } else {
        el.rawX.textContent = `Processed: ${ra.raw.x.toFixed(2)} µT`;
        el.rawY.textContent = `Processed: ${ra.raw.y.toFixed(2)} µT`;
        el.rawZ.textContent = `Processed: ${ra.raw.z.toFixed(2)} µT`;
      }
      el.valTotal.textContent = `${ra.raw.total.toFixed(2)}`;
      const b = rc.hw.bist;
      const bistStr = b === 7 ? "X✓Y✓Z✓" : (b < 0 ? "WAIT" : `${b}/7`);
      el.valBist.textContent = `${multi ? rc.label + " " : ""}BIST:${bistStr} • ${rc.hz}Hz`;
      el.noiseTag.textContent = `${multi ? rc.label + " " : ""}Noise: ${ra.signal.noiseFloorNT.toFixed(1)} nT • Thr: ${Math.round(ra.signal.adaptiveThreshUT * 1000)} nT`;
    }

    const nS = Math.max(a.nActive, hwInfo.nsens || 0);
    el.hwBadge.textContent = `PNI CC:${hwInfo.cc} (${hwInfo.lsbNt.toFixed(1)} nT/LSB) • ${hwInfo.bus} • ` +
      `${nS > 1 ? `${nS} SENSORS` : "1 SENSOR"} • ${measuredHz} Hz`;

    renderEstimate(a.estimate, channels[estIdx].label);
  }

  // ==================== PHYSICS-BASED TARGET ESTIMATE ====================
  function fmtMoment(m) {
    if (m >= 1) return `${m.toFixed(2)}`;
    if (m >= 0.01) return `${m.toFixed(3)}`;
    return m.toExponential(2);
  }

  function renderEstimate(e, label) {
    if (!e) {
      el.estStatusTag.textContent = `${label}: NO DATA`;
      return;
    }
    el.estDB.textContent = `${e.dB.toFixed(3)} µT`;
    el.estVec.textContent = `ΔBx ${sg3(e.dx)} • ΔBy ${sg3(e.dy)} • ΔBz ${sg3(e.dz)} µT`;
    if (e.saturated) {
      el.estRange.innerHTML = `<span style="color:#fca5a5;font-weight:700;">SENSOR SATURATED (an axis ≥ 800 µT): too close, numbers are not valid.</span>`;
    } else {
      el.estRange.textContent = e.weak
        ? `Below ${e.minUsableUT.toFixed(3)} µT (5× noise): no usable target signal.`
        : `= ${(e.dB * 1000).toFixed(0)} nT change from the ZERO baseline`;
    }

    let tag;
    if (!e.cal) {
      el.estDist.textContent = "-- cm";
      el.estDistDetail.textContent = "Not calibrated: distance can't be known from |ΔB| alone.";
      tag = e.weak ? "NO TARGET SIGNAL" : "ANOMALY • NOT CALIBRATED";
    } else if (e.distance) {
      const d = e.distance;
      el.estDist.textContent = `${d.cm.toFixed(1)} cm`;
      el.estDistDetail.innerHTML =
        `${d.formula}<br>Same orientation as calibration: ${d.sameOrientLo.toFixed(1)}–${d.sameOrientHi.toFixed(1)} cm • ` +
        `if it turns: ${d.anyOrientLo.toFixed(1)}–${d.anyOrientHi.toFixed(1)} cm. Valid only for the calibrated object.`;
      tag = "CALIBRATED DISTANCE";
    } else {
      el.estDist.textContent = "-- cm";
      el.estDistDetail.textContent = e.saturated ? "Sensor saturated." : "Signal too weak for a distance.";
      tag = e.weak ? "NO TARGET SIGNAL" : "SATURATED";
    }
    el.estStatusTag.textContent = `${label}: ${tag}`;
    el.estCalInfo.textContent = e.cal
      ? `${label} calibrated: |ΔB| = ${e.cal.dB.toFixed(3)} µT at ${e.cal.distCm} cm (${new Date(e.cal.time).toLocaleString()}).`
      : `${label}: not calibrated.`;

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
    const m = detLog.metrics();
    el.cmTP.textContent = m.tp;
    el.cmTN.textContent = m.tn;
    el.cmFP.textContent = m.fp;
    el.cmFN.textContent = m.fn;
    const pct = (v) => (m.total > 0 ? `${(v * 100).toFixed(1)}%` : "--%");
    el.statAcc.textContent = pct(m.accuracy);
    el.statPrec.textContent = pct(m.precision);
    el.statRec.textContent = pct(m.recall);
  }

  // ==================== 1. WAVEFORMS ====================
  function updateLegend() {
    const thr = `<span style="color:#f43f5e;">- - Threshold</span>`;
    if (scopeView === "both") {
      el.legendItems.innerHTML = channels.map((c) =>
        `<span style="color:${c.color};">━━ ${c.label} |ΔB| (${sideOf(c.idx)})</span>`).join("") + thr;
    } else {
      const c = channels[Number(scopeView)];
      el.legendItems.innerHTML =
        `<span class="c-b">━━ ${c.label} |ΔB|</span><span class="c-x">━━ ΔBx</span><span class="c-y">━━ ΔBy</span><span class="c-z">━━ ΔBz</span>` + thr;
    }
  }

  function drawScope() {
    const c = el.scopeCanvas;
    const ctx = c.getContext("2d");
    const w = c.width, h = c.height;
    ctx.fillStyle = "#04070b";
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = "rgba(56, 84, 114, 0.42)";
    ctx.lineWidth = 1;
    for (let i = 1; i < 6; i++) { const y = (h / 6) * i; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
    for (let i = 1; i < 12; i++) { const x = (w / 12) * i; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }

    const shown = scopeView === "both"
      ? channels.filter((ch) => ch.engine.history.length >= 2)
      : [channels[Number(scopeView)]].filter((ch) => ch.engine.history.length >= 2);
    if (!shown.length) {
      ctx.fillStyle = "#6f869e";
      ctx.font = "bold 20px Consolas, monospace";
      ctx.fillText(scopeView === "both" ? "CONNECT ESP32 & CLICK '▶ START LIVE SCAN' FOR REAL-TIME WAVEFORMS"
        : `NO DATA FROM ${channels[Number(scopeView)].label}`, 80, h * 0.52);
      return;
    }

    const thresh = Math.max(...shown.map((ch) => ch.engine.latest.signal.adaptiveThreshUT));
    let maxAbs = Math.max(0.15, thresh * 1.8);
    for (const ch of shown) {
      for (const s of ch.engine.history) {
        maxAbs = scopeView === "both"
          ? Math.max(maxAbs, s.dB * 1.15)
          : Math.max(maxAbs, Math.abs(s.dx), Math.abs(s.dy), Math.abs(s.dz), s.dB * 1.15);
      }
    }

    const midY = scopeView === "both" ? h * 0.92 : h * 0.56;     // |ΔB| only is never negative
    const scaleY = (scopeView === "both" ? h * 0.84 : h * 0.44) / maxAbs;

    ctx.strokeStyle = "rgba(148, 163, 184, 0.45)";
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(0, midY); ctx.lineTo(w, midY); ctx.stroke();

    const thrY = midY - thresh * scaleY;
    ctx.save();
    ctx.strokeStyle = "#f43f5e";
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.beginPath(); ctx.moveTo(0, thrY); ctx.lineTo(w, thrY); ctx.stroke();
    ctx.restore();

    const plot = (ch, key, color, lw) => {
      const hist = ch.engine.history;
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.beginPath();
      const step = w / (ch.engine.maxHistory - 1);
      const off = (ch.engine.maxHistory - hist.length) * step;
      for (let i = 0; i < hist.length; i++) {
        const px = off + i * step;
        const py = midY - hist[i][key] * scaleY;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.stroke();
    };

    if (scopeView === "both") {
      shown.forEach((ch) => plot(ch, "dB", ch.color, 3.2));
    } else {
      const ch = shown[0];
      plot(ch, "dx", "rgba(248, 113, 113, 0.88)", 2.1);
      plot(ch, "dy", "rgba(52, 211, 153, 0.88)", 2.1);
      plot(ch, "dz", "rgba(56, 189, 248, 0.92)", 2.1);
      plot(ch, "dB", "#fbbf24", 3.6);
    }

    const fmtScale = (v) => (v < 1.0 ? `${Math.round(v * 1000)} nT` : `${v.toFixed(2)} µT`);
    ctx.fillStyle = "#e2e8f0";
    ctx.font = "bold 15px Consolas, monospace";
    ctx.fillText(`+${fmtScale(maxAbs)}`, 12, 24);
    ctx.fillText(`0`, 12, midY - 6);
    if (scopeView !== "both") ctx.fillText(`-${fmtScale(maxAbs)}`, 12, h - 12);
    ctx.fillStyle = "#fb7185";
    ctx.fillText(`THRESHOLD: ${Math.round(thresh * 1000)} nT`, w - 210, Math.max(26, thrY - 8));
  }

  // ==================== 2. ALL-READINGS BAR GRAPH (paired S1 / S2) ====================
  function drawAllReadingsGraph() {
    const c = el.barsCanvas;
    const ctx = c.getContext("2d");
    const w = c.width, h = c.height;
    ctx.fillStyle = "#04070b";
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = "rgba(56, 84, 114, 0.35)";
    ctx.lineWidth = 1;
    for (let i = 1; i <= 4; i++) { const y = (h / 5) * i; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }

    const shown = channels.filter((ch) => ch.latest);
    const chans = shown.length ? shown : [channels[0]];
    const pair = chans.length > 1;

    const rawOf = (ch) => {
      const ru = window.RawPanel.latestRawUT(ch.idx);
      if (ru) return { x: ru.x, y: ru.y, z: ru.z, total: Math.hypot(ru.x, ru.y, ru.z) };
      return ch.latest ? ch.latest.raw : { x: 0, y: 0, z: 0, total: 0 };
    };
    const anomOf = (ch) => (ch.latest ? ch.latest.anomaly : { dx: 0, dy: 0, dz: 0, dB: 0, dBnT: 0 });

    const midX = w * 0.49;
    ctx.strokeStyle = "#344c66";
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(midX, 24); ctx.lineTo(midX, h - 8); ctx.stroke();

    ctx.font = "bold 12px Consolas, monospace";
    ctx.fillStyle = "#94a3b8";
    ctx.fillText("RAW FIELD (µT)", 14, 18);
    ctx.fillStyle = "#fbbf24";
    ctx.fillText("CHANGE (nT)", midX + 12, 18);
    if (pair) {
      ctx.fillStyle = "#94a3b8";
      ctx.font = "10px Consolas, monospace";
      ctx.fillText("S1 solid/S2 light", w - 108, 18);
    }

    const baseLineY = h - 30;
    const maxBarH = h - 72;
    const colors = ["#f87171", "#34d399", "#38bdf8"];

    const drawGroups = (x0, width, groups, scale, fmt) => {
      const slot = width / groups.length;
      groups.forEach((g, gi) => {
        const nb = g.vals.length;
        const bwAll = slot - 14;
        const bw = nb > 1 ? (bwAll - 4) / nb : bwAll;
        g.vals.forEach((v, k) => {
          const x = x0 + gi * slot + 6 + k * (bw + 4);
          const bh = Math.max(3, Math.min(maxBarH, (Math.abs(v.val) / scale) * maxBarH));
          const y = baseLineY - bh;
          ctx.globalAlpha = k === 0 ? 0.9 : 0.42;
          ctx.fillStyle = g.color;
          ctx.fillRect(x, y, bw, bh);
          ctx.globalAlpha = 1.0;
          if (k > 0) { ctx.strokeStyle = g.color; ctx.lineWidth = 1.2; ctx.strokeRect(x + 0.5, y + 0.5, bw - 1, bh - 1); }
          if (v.peak !== undefined) {
            const py = baseLineY - Math.min(maxBarH, (v.peak / scale) * maxBarH);
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(x, py - 2, bw, 2.5);
          }
          ctx.fillStyle = "#f1f5f9";
          ctx.font = `bold ${nb > 1 ? 9 : 11}px Consolas, monospace`;
          const txt = fmt(v.val);
          // Paired bars are narrow: stagger the two labels so they don't overlap
          const ty = Math.max(34 + k * 11, y - 5 - (nb > 1 ? k * 11 : 0));
          ctx.fillText(txt, x - 1, ty);
        });
        ctx.fillStyle = g.color;
        ctx.font = "bold 13px Consolas, monospace";
        ctx.fillText(g.label, x0 + gi * slot + slot * 0.3, h - 10);
      });
    };

    // Left: raw field per axis (µT)
    const raws = chans.map(rawOf);
    const rawScale = Math.max(85, ...raws.map((r) => Math.max(Math.abs(r.x), Math.abs(r.y), Math.abs(r.z), r.total))) * 1.1;
    const rawGroups = [
      { label: "X", color: colors[0], vals: raws.map((r) => ({ val: r.x })) },
      { label: "Y", color: colors[1], vals: raws.map((r) => ({ val: r.y })) },
      { label: "Z", color: colors[2], vals: raws.map((r) => ({ val: r.z })) },
      { label: "|B|", color: "#c084fc", vals: raws.map((r) => ({ val: r.total })) }
    ];
    drawGroups(10, midX - 18, rawGroups, rawScale, (v) => v.toFixed(1));

    // Right: change from baseline per axis (nT), with peak hold
    const anoms = chans.map(anomOf);
    const thr = Math.max(...chans.map((ch) => (ch.latest ? ch.latest.signal.adaptiveThreshUT : 0.25)));
    const maxNT = Math.max(200, ...chans.map((ch) => Math.max(ch.peak.dx, ch.peak.dy, ch.peak.dz, ch.peak.dB)), thr * 1500) * 1.1;
    const deltaGroups = [
      { label: "ΔX", color: colors[0], vals: chans.map((ch, k) => ({ val: Math.abs(anoms[k].dx) * 1000, peak: ch.peak.dx })) },
      { label: "ΔY", color: colors[1], vals: chans.map((ch, k) => ({ val: Math.abs(anoms[k].dy) * 1000, peak: ch.peak.dy })) },
      { label: "ΔZ", color: colors[2], vals: chans.map((ch, k) => ({ val: Math.abs(anoms[k].dz) * 1000, peak: ch.peak.dz })) },
      { label: "|ΔB|", color: "#fbbf24", vals: chans.map((ch, k) => ({ val: anoms[k].dBnT, peak: ch.peak.dB })) }
    ];
    drawGroups(midX + 10, w - midX - 18, deltaGroups, maxNT, (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}µ` : `${Math.round(v)}`));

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

    const ch = channels[estIdx];
    const e = ch.latest ? ch.latest.estimate : null;
    const x0 = 70, x1 = w - 24, axisY = h * 0.62;
    const d = e && e.distance;
    const maxCm = d ? Math.max(20, Math.ceil(d.anyOrientHi * 1.3 / 10) * 10) : 100;
    const px = (cm) => x0 + (cm / maxCm) * (x1 - x0);

    ctx.strokeStyle = "rgba(148,163,184,0.6)"; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(x0, axisY); ctx.lineTo(x1, axisY); ctx.stroke();
    ctx.fillStyle = "#94a3b8"; ctx.font = "bold 12px Consolas, monospace";
    const step = maxCm <= 40 ? 5 : maxCm <= 100 ? 10 : 25;
    for (let cm = 0; cm <= maxCm; cm += step) {
      const x = px(cm);
      ctx.beginPath(); ctx.moveTo(x, axisY - 4); ctx.lineTo(x, axisY + 4); ctx.stroke();
      ctx.fillText(`${cm}`, x - 6, axisY + 20);
    }
    ctx.fillText(`cm from ${ch.label}`, x1 - 110, axisY + 38);

    ctx.fillStyle = "#1e293b"; ctx.strokeStyle = ch.color; ctx.lineWidth = 2;
    ctx.fillRect(x0 - 58, axisY - 13, 52, 26); ctx.strokeRect(x0 - 58, axisY - 13, 52, 26);
    ctx.fillStyle = ch.color; ctx.font = "bold 11px Consolas, monospace";
    ctx.fillText(`RM3100 ${ch.label}`, x0 - 57, axisY + 4);

    ctx.font = "bold 13px Consolas, monospace";
    if (!e || e.weak) {
      ctx.fillStyle = "#6f869e";
      ctx.fillText(`${ch.label}: NO USABLE TARGET SIGNAL`, x0 + 20, 44);
      return;
    }
    if (e.saturated) {
      ctx.fillStyle = "#fca5a5";
      ctx.fillText(`${ch.label}: SENSOR SATURATED — TOO CLOSE`, x0 + 20, 44);
      return;
    }
    if (!d) {
      ctx.fillStyle = "#fbbf24";
      ctx.fillText(`${ch.label} |ΔB| = ${e.dB.toFixed(3)} µT — distance unknown`, x0 + 10, 40);
      ctx.fillStyle = "#94a3b8"; ctx.font = "12px Consolas, monospace";
      ctx.fillText("Calibrate with the same object at a known distance", x0 + 10, 62);
      ctx.fillText("(Target Estimate card) to place it on this axis.", x0 + 10, 80);
      return;
    }
    ctx.fillStyle = "rgba(245,158,11,0.25)";
    ctx.fillRect(px(d.anyOrientLo), axisY - 22, px(d.anyOrientHi) - px(d.anyOrientLo), 44);
    ctx.fillStyle = "rgba(16,185,129,0.45)";
    ctx.fillRect(px(d.sameOrientLo), axisY - 14, px(d.sameOrientHi) - px(d.sameOrientLo), 28);
    ctx.fillStyle = "#ffffff";
    ctx.beginPath(); ctx.arc(px(d.cm), axisY, 7, 0, Math.PI * 2); ctx.fill();

    ctx.fillStyle = "#ffffff"; ctx.font = "bold 15px Consolas, monospace";
    ctx.fillText(`${d.cm.toFixed(1)} cm from ${ch.label} (calibrated object)`, x0 + 10, 34);
    ctx.font = "12px Consolas, monospace";
    ctx.fillStyle = "#6ee7b7"; ctx.fillText(`green: same orientation ${d.sameOrientLo.toFixed(1)}–${d.sameOrientHi.toFixed(1)} cm`, x0 + 10, 56);
    ctx.fillStyle = "#fcd34d"; ctx.fillText(`amber: if it turns ${d.anyOrientLo.toFixed(1)}–${d.anyOrientHi.toFixed(1)} cm`, x0 + 10, 74);
  }

  // ==================== 4. SWEEP STRIP (one track per sensor) + DIRECTION ARROWS ====================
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
    // Top track = LEFT sensor, bottom track = RIGHT sensor (single sensor: one full-height track)
    const tracks = channels.filter((ch) => ch.heat.length)
      .sort((a, b) => (sideOf(a.idx) === "LEFT" ? -1 : 1) - (sideOf(b.idx) === "LEFT" ? -1 : 1));
    const trackH = (h - 8) / Math.max(1, tracks.length);

    tracks.forEach((ch, ti) => {
      const top = 4 + ti * trackH;
      const mid = top + trackH / 2;
      for (let i = 0; i < ch.heat.length; i++) {
        const col = ch.heat[i];
        const x = Math.floor(i * colW);
        const barH = Math.max(6, col.norm * (trackH - 12));
        const grad = ctx.createLinearGradient(0, mid - barH / 2, 0, mid + barH / 2);
        grad.addColorStop(0, "rgba(8,18,35,0.15)");
        grad.addColorStop(0.5, thermalColor(col.norm));
        grad.addColorStop(1, "rgba(8,18,35,0.15)");
        ctx.fillStyle = grad;
        ctx.fillRect(x, mid - barH / 2, Math.ceil(colW) + 1, barH);
        if (col.quad === "TP") { ctx.fillStyle = "#ef4444"; ctx.fillRect(x, top, Math.ceil(colW) + 1, 4); }
      }
      if (tracks.length > 1) {
        ctx.fillStyle = ch.color;
        ctx.font = "bold 11px Consolas, monospace";
        ctx.fillText(`${sideOf(ch.idx)} (${ch.label})`, 6, top + 14);
        if (ti > 0) { ctx.strokeStyle = "#344c66"; ctx.beginPath(); ctx.moveTo(0, top); ctx.lineTo(mapW, top); ctx.stroke(); }
      }
    });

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
    ctx.fillText("ΔB DIRECTION (XY)", mapW + 10, 20);

    channels.forEach((ch) => {
      if (!ch.latest) return;
      const a = ch.latest.anomaly;
      if (a.dB <= 0.025) return;
      const ang = Math.atan2(a.dy, a.dx);
      const len = Math.min(rad, rad * (0.28 + 0.72 * Math.min(1, a.dB / 5.0)));
      ctx.strokeStyle = ch.latest.classification.detected ? "#ef4444" : ch.color;
      ctx.lineWidth = 3;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(ang) * len, cy - Math.sin(ang) * len); ctx.stroke();
      ctx.fillStyle = ch.color;
      ctx.font = "bold 11px Consolas, monospace";
      ctx.fillText(ch.label, cx + Math.cos(ang) * (len + 8) - 8, cy - Math.sin(ang) * (len + 8) + 4);
    });
  }

  function renderLoop(nowTs) {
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

  // ==================== PRESETS & SOIL ====================
  function applySensitivityPreset(id) {
    channels.forEach((c) => c.calMgr.applyPreset(id, c.engine));
    const p = channels[0].calMgr.activeProfile;
    syncProfileControls(p);
    sendCmd(`CC:${p.cycleCount}`);
    setTimeout(() => sendCmd(`RATE:${p.rateHz}`), 250);
    setTimeout(() => startTare("cycle count changed"), 600);
    logConsole(`Applied PNI Preset: ${p.name}`);
  }

  function applyRegionalSoil(soilId) {
    const db = window.INDIA_SOIL_PROFILES || {};
    const s = db[soilId] || db.auto_indoor;
    if (!s) return;
    channels.forEach((c) => {
      const cfg = c.engine.config;
      cfg.soilClutterUT = s.soilClutterNT / 1000.0;
      cfg.baselineAlpha = s.baselineAlpha;
      cfg.thresholdUT = s.thresholdUT;
      cfg.weakWatchUT = s.weakWatchUT;
      cfg.cfarSigmaMult = s.cfarSigmaMult;
      cfg.regionName = s.name;
    });
    el.inpThresh.value = String(s.thresholdUT);
    el.selCC.value = String(s.cycleCount);
    setStep(el.stepCAL, "done", `3. SOIL: ${Math.round(s.thresholdUT * 1000)}nT`);
    sendCmd(`CC:${s.cycleCount}`);
    setTimeout(() => startTare("cycle count changed"), 600);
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
    if (el.settingsDrawer.classList.contains("open")) el.settingsDrawer.scrollIntoView({ behavior: "smooth" });
  });
  el.btnCloseSettings.addEventListener("click", () => el.settingsDrawer.classList.remove("open"));

  el.btnTare.addEventListener("click", () => {
    if (!channels.some((c) => c.active)) { logConsole("ZERO/TARE: start the live scan first."); return; }
    startTare("ZERO/TARE button");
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
    channels.forEach((c) => {
      c.heat.length = 0;
      c.engine.history.length = 0;
      c.peak.dx = c.peak.dy = c.peak.dz = c.peak.dB = 0;
    });
  });

  el.selScopeView.addEventListener("change", () => {
    scopeView = el.selScopeView.value;
    updateLegend();
    if (latestAnalysis) updateUI(latestAnalysis);
  });

  el.selEstSensor.addEventListener("change", () => {
    estIdx = Number(el.selEstSensor.value) || 0;
    const ch = channels[estIdx];
    el.estCalInfo.textContent = ch.est.cal
      ? `${ch.label} calibrated: |ΔB| = ${ch.est.cal.dB.toFixed(3)} µT at ${ch.est.cal.distCm} cm.`
      : `${ch.label}: not calibrated.`;
    if (latestAnalysis) { latestAnalysis.estimate = ch.latest ? ch.latest.estimate : null; updateUI(latestAnalysis); }
  });

  el.btnSpinCal.addEventListener("click", runSpinCalibration);

  el.btnExportCal.addEventListener("click", () => {
    const data = {
      sensor: "PNI RM3100",
      array: true,
      layout,
      sensors: channels.map((c) => ({ id: c.label, ...JSON.parse(c.calMgr.exportJSON()) }))
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = "rm3100_calibrated_profile.json"; a.click();
    URL.revokeObjectURL(url);
  });

  el.btnImportCal.addEventListener("click", () => el.fileCalInput.click());
  el.fileCalInput.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (Array.isArray(data.sensors)) {
        // v4.0 array file: one entry per sensor
        data.sensors.slice(0, N).forEach((s, i) => channels[i].calMgr.importJSON(JSON.stringify(s), channels[i].engine));
        if (data.layout) { layout = { ...layout, ...data.layout }; saveLayout(); syncLayoutControls(); }
      } else {
        // v3.x single-sensor file -> S1; thresholds copied to S2
        channels[0].calMgr.importJSON(text, channels[0].engine);
        syncProfileToAll();
      }
      const p = channels[0].calMgr.activeProfile;
      syncProfileControls(p);
      logConsole(`Imported Calibration File: ${p.name || file.name}`);
      startTare("calibration imported");
    } catch (err) { logConsole("Import error: " + err.message); }
    el.fileCalInput.value = "";
  });

  el.btnEstCal.addEventListener("click", () => {
    const ch = channels[estIdx];
    const r = ch.est.calibrate(ch.engine, parseFloat(el.inpEstCalDist.value));
    logConsole(`${ch.label}: ${r.msg}`);
    el.estCalInfo.textContent = `${ch.label}: ${r.msg}`;
  });
  el.btnEstCalClear.addEventListener("click", () => {
    const ch = channels[estIdx];
    ch.est.clear();
    el.estCalInfo.textContent = `${ch.label}: not calibrated.`;
    logConsole(`${ch.label} distance calibration cleared.`);
  });

  el.selCC.addEventListener("change", () => {
    sendCmd(`CC:${el.selCC.value}`);
    setTimeout(() => startTare("cycle count changed"), 600);
  });
  el.selRate.addEventListener("change", () => sendCmd(`RATE:${el.selRate.value}`));
  el.inpThresh.addEventListener("change", () => {
    const t = Math.max(0.02, parseFloat(el.inpThresh.value) || 0.08);
    channels.forEach((c) => { c.engine.config.thresholdUT = t; });
    logConsole(`Threshold set to ${Math.round(t * 1000)} nT (all sensors)`);
  });

  function syncLayoutControls() {
    el.selS1Side.value = layout.s1Side;
    el.inpSpacing.value = String(layout.spacingCm);
    updateLegend();
  }
  el.selS1Side.addEventListener("change", () => {
    layout.s1Side = el.selS1Side.value === "RIGHT" ? "RIGHT" : "LEFT";
    saveLayout();
    updateLegend();
    logConsole(`Array layout: S1 on the ${layout.s1Side}, S2 on the ${sideOf(1)}.`);
  });
  el.inpSpacing.addEventListener("change", () => {
    const v = parseFloat(el.inpSpacing.value);
    if (v > 0) { layout.spacingCm = v; saveLayout(); logConsole(`Sensor spacing set to ${v} cm.`); }
  });

  function snapshotForLog() {
    const a = latestAnalysis;
    if (!a) return null;
    const e = a.estimate;
    return {
      dBuT: a.anomaly.dB,
      snrDB: a.signal.snrDB,
      triggeredBy: a.triggeredBy,
      perSensor: a.perSensor,
      estDistCm: e && e.distance ? e.distance.cm : NaN,
      momentRange: e && e.moment ? `${e.moment.lo.toExponential(2)}-${e.moment.hi.toExponential(2)}` : "-"
    };
  }

  function recordTruth(actual) {
    const predicted = Boolean(latestAnalysis && latestAnalysis.classification.detected);
    const r = detLog.record(predicted, actual, snapshotForLog(), actual ? "Verified Metal" : "Verified Clear");
    renderConfusionMatrix();
    logConsole(`Ground Truth ${actual ? "METAL" : "CLEAR"} -> ${r.outcome}${r.triggeredBy !== "-" ? ` (detected by ${r.triggeredBy})` : ""}`);
  }
  el.btnVerifyMetal.addEventListener("click", () => recordTruth(true));
  el.btnVerifyClear.addEventListener("click", () => recordTruth(false));
  el.btnResetCM.addEventListener("click", () => { detLog.reset(); renderConfusionMatrix(); });
  el.btnExportCSV.addEventListener("click", () => {
    const blob = new Blob([detLog.exportCSV()], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url; a.download = `rm3100_log_${Date.now()}.csv`; a.click();
    URL.revokeObjectURL(url);
  });

  setInterval(() => {
    channels.forEach((c) => { c.hz = c.count; c.count = 0; });
    measuredHz = Math.max(...channels.map((c) => c.hz));
  }, 1000);

  window.RawPanel.init({
    calMgrs: channels.map((c) => c.calMgr),
    sendCmd,
    log: logConsole,
    tare: startTare
  });

  syncLayoutControls();
  renderConfusionMatrix();
  requestAnimationFrame(renderLoop);
})();
