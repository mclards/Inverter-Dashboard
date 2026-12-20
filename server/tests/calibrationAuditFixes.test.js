"use strict";

/**
 * Regression tests for the Utility Tool deep verification audit fixes.
 * Pure Node (no better-sqlite3 ABI needed) — runs inside scripts/smoke-all.js.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const { registerCalibrationRoutes } = require("../calibrationRoutes");
const calibrationSession = require("../calibrationSession");

function makeFakeApp() {
  const routes = new Map();
  return {
    routes,
    get(p, ...handlers) { routes.set(`GET ${p}`, handlers); },
    post(p, ...handlers) { routes.set(`POST ${p}`, handlers); },
    delete(p, ...handlers) { routes.set(`DELETE ${p}`, handlers); },
  };
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

async function runHandlers(handlers, req) {
  const res = makeRes();
  let idx = 0;
  async function next() {
    if (idx >= handlers.length) return;
    const h = handlers[idx++];
    // Skip express.json() middleware in fake unit harness
    if (h.name === "jsonParser") return next();
    let advanced = false;
    const maybe = h(req, res, () => { advanced = true; });
    if (maybe && typeof maybe.then === "function") await maybe;
    if (advanced) await next();
  }
  await next();
  return res;
}

async function testSnapshotRestoreUnsignedU16() {
  calibrationSession.abortAll("test_reset");
  const app = makeFakeApp();
  const captured = [];
  // 15 values: hr[80]=0x1F1F (7967), hr[81..93]=1000, hr[94]=0xFF42 (65346)
  const regs = [7967, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 65346];
  const regHex = regs.map((v) => String(v).padStart(4, "0")).join(" ");

  registerCalibrationRoutes(app, {
    isRemoteMode: () => false,
    proxyToRemote: () => {},
    requireTopologyAuth: (req, res, next) => next(),
    callPython: async (url, method, body) => {
      if (url.startsWith("/calibration/state/")) {
        return {
          ok: true,
          live: { state_raw: 2, state_phase: 2, state_blocked: 0, state_grid_fault: 0, pct_of_pn: 70.0 },
        };
      }
      if (url === "/calibration/write-bulk") {
        captured.push(body);
        return { ok: true, writes: body.writes.map((w) => ({ ...w, verify_ok: true })) };
      }
      return { ok: true };
    },
    loadIpConfigFromDb: () => ({ inverters: { 1: "192.168.1.101" }, units: { 1: [1] } }),
    getConfiguredNodeSet: () => new Set(["1_1"]),
    isAuthorizedPlantWideControl: () => true,
    getActiveCriticalBlock: () => null,
    isCalibrationWritesEnabled: () => true,
    setSetting: () => {},
    insertCalibrationSnapshot: () => 1,
    getLatestCalibrationSnapshot: () => null,
    listCalibrationSnapshots: () => [],
    getCalibrationSnapshotById: () => ({
      id: 42,
      inverter_id: 1,
      slave: 1,
      source: "manual",
      valid_cfg_code: 0x1F1F,
      reg_block_hex: regHex,
    }),
    deleteCalibrationSnapshotById: () => 1,
    insertCalibrationWriteLog: () => 1,
    listCalibrationWriteLog: () => [],
    insertCalibrationSession: () => 1,
    updateCalibrationSessionEnd: () => 1,
    getCalibrationSession: () => null,
    listRecentCalibrationSessions: () => [],
    insertAuditLogRow: () => true,
    broadcastUpdate: () => {},
    setActivePowerPct: async () => ({ ok: true }),
  });

  const s = calibrationSession.begin({ inverter: 1, slave: 1, operator: "test" });
  try {
    const res = await runHandlers(app.routes.get("POST /api/calibration/restore"), {
      body: { snapshot_id: 42, session_id: s.session_id, max_delta_pct: null, force_safety_gate: true },
    });
    assert.strictEqual(res.statusCode, 200, "restore should succeed");
    assert.strictEqual(captured.length, 1, "write-bulk should be called once");
    const off94 = captured[0].writes.find((w) => w.offset === 94);
    assert.ok(off94, "offset 94 write must be present");
    assert.strictEqual(off94.value, 65346, "offset 94 (0xFF42) must remain unsigned 65346, not -190");
    assert.strictEqual(captured[0].max_delta_pct, null, "max_delta_pct=null must be forwarded");
  } finally {
    calibrationSession.abortAll("test_cleanup");
  }
}

async function testConsignAutoReleaseAndSessionCloseOnAbort() {
  calibrationSession.abortAll("test_reset");
  const app = makeFakeApp();
  const released = [];
  const endedRows = [];

  registerCalibrationRoutes(app, {
    isRemoteMode: () => false,
    proxyToRemote: () => {},
    requireTopologyAuth: (req, res, next) => next(),
    callPython: async () => ({ ok: true }),
    loadIpConfigFromDb: () => ({ inverters: { 3: "192.168.1.103" }, units: { 3: [2] } }),
    getConfiguredNodeSet: () => new Set(["3_2"]),
    isAuthorizedPlantWideControl: () => true,
    getActiveCriticalBlock: () => null,
    isCalibrationWritesEnabled: () => true,
    setSetting: () => {},
    insertCalibrationSnapshot: () => 1,
    getLatestCalibrationSnapshot: () => null,
    listCalibrationSnapshots: () => [],
    getCalibrationSnapshotById: () => null,
    deleteCalibrationSnapshotById: () => 0,
    insertCalibrationWriteLog: () => 1,
    listCalibrationWriteLog: () => [],
    insertCalibrationSession: () => 1,
    updateCalibrationSessionEnd: (sid, reason, counters) => {
      endedRows.push({ sid, reason, counters });
      return 1;
    },
    getCalibrationSession: () => null,
    listRecentCalibrationSessions: () => [],
    insertAuditLogRow: () => true,
    broadcastUpdate: () => {},
    setActivePowerPct: async (ip, slave, pct) => {
      released.push({ ip, slave, pct });
      return { ok: true };
    },
  });

  const s = calibrationSession.begin({ inverter: 3, slave: 2, operator: "test" });
  calibrationSession.incrementConsign();
  calibrationSession.abortAll("page_leave");
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(released.length, 1, "abort with consign_writes>0 must release consign");
  assert.deepStrictEqual(released[0], { ip: "192.168.1.103", slave: 2, pct: 100 });
  assert.strictEqual(endedRows.length, 1, "abort must close persisted session row");
  assert.strictEqual(endedRows[0].sid, s.session_id);
  assert.strictEqual(endedRows[0].reason, "page_leave");
}

async function testSingleTransportBlocksCrossInverterCopy() {
  calibrationSession.abortAll("test_reset");
  const app = makeFakeApp();
  registerCalibrationRoutes(app, {
    isRemoteMode: () => false,
    proxyToRemote: () => {},
    requireTopologyAuth: (req, res, next) => next(),
    callPython: async () => ({ ok: true }),
    loadIpConfigFromDb: () => ({
      inverters: { 1: "192.168.1.101", 2: "192.168.1.102" },
      units: { 1: [1, 2], 2: [1, 2] },
    }),
    getConfiguredNodeSet: () => new Set(["1_1", "1_2", "2_1", "2_2"]),
    isAuthorizedPlantWideControl: () => true,
    getActiveCriticalBlock: () => null,
    isCalibrationWritesEnabled: () => true,
    setSetting: () => {},
    insertCalibrationSnapshot: () => 1,
    getLatestCalibrationSnapshot: () => null,
    listCalibrationSnapshots: () => [],
    getCalibrationSnapshotById: () => null,
    deleteCalibrationSnapshotById: () => 0,
    insertCalibrationWriteLog: () => 1,
    listCalibrationWriteLog: () => [],
    insertCalibrationSession: () => 1,
    updateCalibrationSessionEnd: () => 1,
    getCalibrationSession: () => null,
    listRecentCalibrationSessions: () => [],
    insertAuditLogRow: () => true,
    broadcastUpdate: () => {},
    setActivePowerPct: async () => ({ ok: true }),
    isSingleTransport: () => true,
  });

  const s = calibrationSession.begin({ inverter: 1, slave: 1, operator: "test" });
  try {
    const res = await runHandlers(app.routes.get("POST /api/calibration/copy"), {
      body: { session_id: s.session_id, source_inverter: 2, source_slave: 1 },
    });
    assert.strictEqual(res.statusCode, 400, "cross-inverter copy must be rejected in single-transport mode");
    assert.match(String(res.body?.error || ""), /single-transport/i);
  } finally {
    calibrationSession.abortAll("test_cleanup");
  }
}

function testStaticAuditInvariants() {
  const appJs = fs.readFileSync(path.join(ROOT, "public/js/app.js"), "utf8");
  const indexHtml = fs.readFileSync(path.join(ROOT, "public/index.html"), "utf8");
  const calibSrv = fs.readFileSync(path.join(ROOT, "server/calibratorServer.js"), "utf8");
  const calibMain = fs.readFileSync(path.join(ROOT, "server/calibratorMain.js"), "utf8");

  // Bug 1: Tab B MarchaParo / ConsignaDeVin toggle & Write All safety
  assert.ok(appJs.includes('data-initial-checked="${isOn ? "1" : "0"}"'), "app.js must track initial checkbox state");
  assert.ok(appJs.includes("if (initState === undefined || curState === initState) return;"), "Write All must skip unchanged checkboxes");
  assert.ok(appJs.includes('enumName === "EnumMarchaParo"'), "app.js must map EnumMarchaParo labels");

  // Bug 6: NumeroNodoModbus protected, units corrected, Per. Vacio Factor-only
  assert.ok(/"ValidCfgCode",\s*"FechaConfiguracion",\s*"NumGrabaciones",\s*"NumeroNodoModbus"/.test(appJs), "NumeroNodoModbus must be protected in UI");
  assert.ok(appJs.includes('Freq_min_temp_value:       "×0.01 Hz"'), "Freq_min_temp_value unit must indicate raw c100");
  assert.ok(appJs.includes('CX_Waiting_Time_PI:        "s"'), "CX_Waiting_Time_PI unit must be seconds");
  assert.ok(appJs.includes("Number(f.offset) >= 81 && Number(f.offset) <= 89"), "Meter mode must exclude offset 90 (Per. Vacio)");

  // Port 9270 default & standalone auth enforcement
  assert.ok(calibSrv.includes('calibratorPythonBase = "http://127.0.0.1:9270"'), "calibratorServer default Python port must be 9270");
  assert.ok(calibMain.includes('"http://127.0.0.1:9270"'), "calibratorMain default Python port must be 9270");
  assert.ok(calibSrv.includes("return _isValidTopologyKey(key, Date.now());"), "calibratorServer must enforce adsiMM in isAuthorizedPlantWideControl");
  assert.ok(calibSrv.includes("isSingleTransport: () => true"), "calibratorServer must mark single-transport mode");

  // Port 7128 selector & cabinet scope in Firmware Upgrade modal
  assert.ok(indexHtml.includes('id="fwTcpProto"'), "index.html must expose #fwTcpProto selector");
  assert.ok(!indexHtml.includes('value="mbap502"'), "index.html must not expose blocked mbap502 option");
  assert.ok(indexHtml.includes('id="fwQuickFiles"'), "index.html must expose #fwQuickFiles quick-pick bar");
  assert.ok(indexHtml.includes('id="fwScope"'), "index.html must expose #fwScope selector");
  assert.ok(indexHtml.includes('<option value="64">64 (136 B &mdash; compact)</option>'), "index.html must expose 64-word compact frame length");
  assert.ok(calibSrv.includes('app.get("/api/firmware/transport-check"'), "calibratorServer must expose /api/firmware/transport-check");
  assert.ok(appJs.includes("tcp_protocol: p.tcp_protocol"), "app.js must send tcp_protocol on firmware requests");
  assert.ok(appJs.includes("/api/firmware/flash-cabinet"), "app.js must call /api/firmware/flash-cabinet for cabinet updates");

  // Field Check tab, Disconnect, Backup JSON export, and Cabinet Settings Write
  assert.ok(indexHtml.includes('id="fcalCheckView"'), "index.html must expose #fcalCheckView");
  assert.ok(indexHtml.includes('id="btnFcalTransportDisconnect"'), "index.html must expose Disconnect button");
  assert.ok(indexHtml.includes('id="btnFcalConfigWriteCabinet"'), "index.html must expose Write to N1-N4 button");
  assert.ok(indexHtml.includes('id="btnFcalBackupExport"'), "index.html must expose Backup Export JSON button");
  assert.ok(appJs.includes("/api/calibration/cabinet-check"), "app.js must call /api/calibration/cabinet-check");
  assert.ok(appJs.includes('field === "NumeroNodoCAN" || field === "NumeroNodoModbus"'), "Cabinet settings write must skip node-address fields");
  assert.ok(calibSrv.includes('app.post("/api/transport/disconnect"'), "calibratorServer must expose /api/transport/disconnect");
  assert.ok(!calibSrv.includes('app.get("/api/calibration/cabinet-check"'), "calibratorServer must not duplicate /api/calibration/cabinet-check");
  assert.ok(calibSrv.includes("getActiveTransportInfo:"), "calibratorServer must pass getActiveTransportInfo");
  assert.ok(calibSrv.includes("node-check"), "calibratorServer callPython shim must rewrite node-check");
  assert.ok(calibSrv.includes('app.post("/api/firmware/flash-cabinet", requireTopologyAuth'), "calibratorServer must auth-gate /api/firmware/flash-cabinet");

  // Final deep-verification audit regressions
  const styleCss = fs.readFileSync(path.join(ROOT, "public/css/style.css"), "utf8");
  const calibRoutes = fs.readFileSync(path.join(ROOT, "server/calibrationRoutes.js"), "utf8");
  assert.ok(calibRoutes.includes('app.get("/api/calibration/cabinet-check"'), "calibrationRoutes must mount unified /api/calibration/cabinet-check");
  assert.ok(/#fcalCheckView\s*\{\s*order:\s*3;\s*\}/.test(styleCss), "style.css must set order: 3 on #fcalCheckView");
  assert.ok(styleCss.includes("#page-field-calibration #fieldCalibrationSection > #fcalCheckView[hidden]"), "style.css must hide #fcalCheckView[hidden]");
  assert.ok(styleCss.includes("#page-field-calibration .fcal-transport-disconnect[hidden] {\n  display: none !important;\n}") || styleCss.includes("#page-field-calibration .fcal-transport-disconnect[hidden] {\r\n  display: none !important;\r\n}"), "style.css must hide Disconnect button when [hidden]");
  assert.ok(appJs.includes('if (view === "check") return _fcalRunCabinetCheck();'), "_fcalHandleRead must route check tab");
  assert.ok(appJs.includes('if (view === "triage") return _fcalLoadDriftTriage({ force: true });'), "_fcalHandleRead must route triage tab");
  assert.ok(appJs.includes("const session = await _fcalEnsureSession();") && appJs.includes("if (FieldCalibrationUI.mode !== \"CALIBRATION\" && !FieldCalibrationUI.session)"), "_fcalHandleRestore must use _fcalEnsureSession() when in Calibration Mode");
  assert.ok(appJs.includes('if (j.batch) {\n        tail +=') || appJs.includes('if (j.batch) {\r\n        tail +='), "_fwRenderJob must append (tail +=) so CABINET SUMMARY is preserved when j.done");
}

async function testCabinetCheckUnifiedRoute() {
  // Main dashboard mode: inverter=5 resolves IP and configured units [1,2]
  const appDash = makeFakeApp();
  const dashCalls = [];
  registerCalibrationRoutes(appDash, {
    isRemoteMode: () => false,
    proxyToRemote: () => {},
    requireTopologyAuth: (req, res, next) => next(),
    callPython: async (url) => {
      dashCalls.push(url);
      return {
        ok: true,
        rtt_ms: 19.2,
        identity: { serial: "400152914R81", model_code: "AAV1003BD" },
        calibration: { valid_cfg_code_ok: true, valid_cfg_code_hex: "0x1F1F", fields: [] },
        live: { vac_avg_v: 207.5, temp_ci_c: null, temp_ci_fault: true, state_phase: 2 },
      };
    },
    loadIpConfigFromDb: () => ({
      inverters: { 5: "192.168.1.105", 19: "192.168.1.119" },
      units: { 5: [1, 2], 19: [] },
    }),
    getConfiguredNodeSet: () => new Set(["5_1", "5_2"]),
    isAuthorizedPlantWideControl: () => true,
    getActiveCriticalBlock: () => null,
    isCalibrationWritesEnabled: () => false,
    setSetting: () => {},
    insertCalibrationSnapshot: () => 1,
    getLatestCalibrationSnapshot: () => null,
    listCalibrationSnapshots: () => [],
    getCalibrationSnapshotById: () => null,
    deleteCalibrationSnapshotById: () => 0,
    insertCalibrationWriteLog: () => 1,
    listCalibrationWriteLog: () => [],
    insertCalibrationSession: () => 1,
    updateCalibrationSessionEnd: () => 1,
    getCalibrationSession: () => null,
    listRecentCalibrationSessions: () => [],
    insertAuditLogRow: () => true,
    broadcastUpdate: () => {},
    setActivePowerPct: async () => ({ ok: true }),
  });

  const badRes = await runHandlers(appDash.routes.get("GET /api/calibration/cabinet-check"), { query: {} });
  assert.strictEqual(badRes.statusCode, 400, "main dashboard mode must require inverter query param");

  const okRes = await runHandlers(appDash.routes.get("GET /api/calibration/cabinet-check"), { query: { inverter: "5" } });
  assert.strictEqual(okRes.statusCode, 200);
  assert.strictEqual(okRes.body.summary.queried_count, 2, "must use configured units [1,2]");
  assert.strictEqual(okRes.body.summary.online_count, 2);
  assert.strictEqual(okRes.body.summary.alarmed_count, 2, "temp_ci_fault must count as alarmed");
  assert.strictEqual(okRes.body.summary.maint_count, 0, "no maint flags in this fixture");
  assert.deepStrictEqual(dashCalls, [
    "/calibration/node-check/192.168.1.105/1",
    "/calibration/node-check/192.168.1.105/2",
  ]);

  // Maint-only flag (e.g. ALARMA_RESET_WD after firmware flash) must increment
  // summary.maint_count without inflating summary.alarmed_count.
  const appMaint = makeFakeApp();
  registerCalibrationRoutes(appMaint, {
    isRemoteMode: () => false,
    proxyToRemote: () => {},
    requireTopologyAuth: (req, res, next) => next(),
    callPython: async () => ({
      ok: true,
      rtt_ms: 15.0,
      identity: { serial: "400152A17R21", model_code: "AAV1003BC" },
      calibration: { valid_cfg_code_ok: true, valid_cfg_code_hex: "0x1F1F", fields: [] },
      live: { vac_avg_v: 202.0, state_phase: 0, alarm_inst_names: [], alarm_latched_names: [], alarm_maint_names: ["ALARMA_RESET_WD"] },
    }),
    loadIpConfigFromDb: () => ({ inverters: { 8: "192.168.1.138" }, units: { 8: [1] } }),
    getConfiguredNodeSet: () => new Set(["8_1"]),
    isAuthorizedPlantWideControl: () => true,
    getActiveCriticalBlock: () => null,
    isCalibrationWritesEnabled: () => false,
    setSetting: () => {},
    insertCalibrationSnapshot: () => 1,
    getLatestCalibrationSnapshot: () => null,
    listCalibrationSnapshots: () => [],
    getCalibrationSnapshotById: () => null,
    deleteCalibrationSnapshotById: () => 0,
    insertCalibrationWriteLog: () => 1,
    listCalibrationWriteLog: () => [],
    insertCalibrationSession: () => 1,
    updateCalibrationSessionEnd: () => 1,
    getCalibrationSession: () => null,
    listRecentCalibrationSessions: () => [],
    insertAuditLogRow: () => true,
    broadcastUpdate: () => {},
    setActivePowerPct: async () => ({ ok: true }),
  });
  const maintRes = await runHandlers(appMaint.routes.get("GET /api/calibration/cabinet-check"), { query: { inverter: "8" } });
  assert.strictEqual(maintRes.statusCode, 200);
  assert.strictEqual(maintRes.body.summary.alarmed_count, 0, "ALARMA_RESET_WD must not count as alarmed");
  assert.strictEqual(maintRes.body.summary.maint_count, 1, "ALARMA_RESET_WD must count in maint_count");

  const emptyUnitsRes = await runHandlers(appDash.routes.get("GET /api/calibration/cabinet-check"), { query: { inverter: "19" } });
  assert.strictEqual(emptyUnitsRes.statusCode, 200);
  assert.strictEqual(emptyUnitsRes.body.summary.queried_count, 0, "must preserve explicit empty units: []");

  // Single-transport standalone mode
  const appSingle = makeFakeApp();
  const singleCalls = [];
  registerCalibrationRoutes(appSingle, {
    isRemoteMode: () => false,
    proxyToRemote: () => {},
    requireTopologyAuth: (req, res, next) => next(),
    callPython: async (url) => {
      singleCalls.push(url);
      return {
        ok: true,
        rtt_ms: 25.0,
        identity: { serial: "400152914R82", model_code: "AAV1003BD" },
        calibration: { valid_cfg_code_ok: true, valid_cfg_code_hex: "0x1F1F", fields: [] },
        live: { vac_avg_v: 208.0, state_phase: 2 },
      };
    },
    loadIpConfigFromDb: () => ({ inverters: { 5: "192.168.1.105" }, units: { 5: [1, 2] } }),
    getConfiguredNodeSet: () => new Set(["5_1", "5_2"]),
    isAuthorizedPlantWideControl: () => true,
    getActiveCriticalBlock: () => null,
    isCalibrationWritesEnabled: () => true,
    setSetting: () => {},
    insertCalibrationSnapshot: () => 1,
    getLatestCalibrationSnapshot: () => null,
    listCalibrationSnapshots: () => [],
    getCalibrationSnapshotById: () => null,
    deleteCalibrationSnapshotById: () => 0,
    insertCalibrationWriteLog: () => 1,
    listCalibrationWriteLog: () => [],
    insertCalibrationSession: () => 1,
    updateCalibrationSessionEnd: () => 1,
    getCalibrationSession: () => null,
    listRecentCalibrationSessions: () => [],
    insertAuditLogRow: () => true,
    broadcastUpdate: () => {},
    setActivePowerPct: async () => ({ ok: true }),
    isSingleTransport: () => true,
    getActiveTransportInfo: () => ({ transport: "COM", inverter: 5, inverter_ip: "127.0.0.1" }),
  });

  const sRes = await runHandlers(appSingle.routes.get("GET /api/calibration/cabinet-check"), { query: { slaves: "1,3" } });
  assert.strictEqual(sRes.statusCode, 200);
  assert.strictEqual(sRes.body.transport, "COM");
  assert.deepStrictEqual(singleCalls, [
    "/calibration/node-check/127.0.0.1/1",
    "/calibration/node-check/127.0.0.1/3",
  ]);
}

async function run() {
  await testSnapshotRestoreUnsignedU16();
  console.log("  PASS testSnapshotRestoreUnsignedU16");
  await testConsignAutoReleaseAndSessionCloseOnAbort();
  console.log("  PASS testConsignAutoReleaseAndSessionCloseOnAbort");
  await testSingleTransportBlocksCrossInverterCopy();
  console.log("  PASS testSingleTransportBlocksCrossInverterCopy");
  await testCabinetCheckUnifiedRoute();
  console.log("  PASS testCabinetCheckUnifiedRoute");
  testStaticAuditInvariants();
  console.log("  PASS testStaticAuditInvariants");
  console.log("calibrationAuditFixes.test.js: ALL TESTS PASSED");
}

run().catch((err) => {
  console.error(err.stack || err);
  process.exit(1);
});
