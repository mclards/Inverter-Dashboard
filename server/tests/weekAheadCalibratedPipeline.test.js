const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "..", "..");
const exporter = require("../exporter");
const exporterBackend = require("../../backend/services/exporter");

test("UI parity and forecast pipeline polish: Analytics card removed, Settings & Export updated", () => {
  const htmlPub = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const htmlMirror = fs.readFileSync(path.join(ROOT, "frontend", "public", "index.html"), "utf8");
  assert.equal(htmlPub, htmlMirror, "public/index.html and frontend/public/index.html must be mirrored");

  const jsPub = fs.readFileSync(path.join(ROOT, "public", "js", "app.js"), "utf8");
  const jsMirror = fs.readFileSync(path.join(ROOT, "frontend", "public", "js", "app.js"), "utf8");
  assert.equal(jsPub, jsMirror, "public/js/app.js and frontend/public/js/app.js must be mirrored");

  // Cache-bust bumped
  assert.match(htmlPub, /js\/app\.js\?v=\d+\.\d+\.\d+/);

  // Analytics side card no longer renders Day-ahead Generator
  assert.equal(jsPub.includes('<div class="analytics-gen-wrap">'), false);
  assert.equal(jsPub.includes('e.target.closest("#btnDayAheadGenerate")'), false);

  // Settings Forecast Configuration exposes horizon & manual generate controls
  assert.match(htmlPub, /id="setForecastAutoHorizonDays"/);
  assert.match(htmlPub, /id="genDayCount"/);
  assert.match(htmlPub, /id="btnDayAheadGenerate"/);
  assert.match(htmlPub, /id="forecastSourceHint"/);

  // Export section labels and Week-Ahead source selector
  assert.match(htmlPub, /id="expForecastSource"/);
  assert.match(htmlPub, /id="expWeekAheadSource"/);
  assert.match(htmlPub, /<option value="ml" selected>ML Calibrated \(Solcast \+ Local ML\)<\/option>/);
  assert.match(htmlPub, /<option value="analytics" selected>ML Calibrated \(Solcast \+ Local ML\)<\/option>/);
  assert.match(htmlPub, /<option value="solcast">Solcast \(Raw Nameplate\)<\/option>/);

  // Unified Load Data button stays identical for both Export source selections
  assert.match(htmlPub, /id="btnLoadForecastData"[\s\S]*?<span>Load Data<\/span>/);
  assert.equal(/id="btnLoadForecastData"[\s\S]*?<span>Generate ML<\/span>/.test(htmlPub), false);
  const syncFnMatch = jsPub.match(/function syncForecastDatePickerToSource\([^)]*\)\s*\{[\s\S]*?\n\}/);
  assert.ok(syncFnMatch, "syncForecastDatePickerToSource must exist");
  assert.equal(syncFnMatch[0].includes("Generate ML"), false, "syncForecastDatePickerToSource must not rewrite Load Data button label");
  const loadFnMatch = jsPub.match(/async function loadForecastSolcastData\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(loadFnMatch, "loadForecastSolcastData must exist");
  assert.equal(loadFnMatch[0].includes("/api/forecast/generate"), true, "loadForecastSolcastData must invoke unified /api/forecast/generate");
  assert.equal(loadFnMatch[0].includes("syncHorizon: true"), true, "loadForecastSolcastData must request syncHorizon: true");
  assert.equal(loadFnMatch[0].includes("/api/forecast/solcast/load-data"), false, "loadForecastSolcastData must not branch to standalone solcast load-data");

  // Settings locks runtime generation to the Dual Forecaster (no Solcast-only runtime dropdown)
  assert.equal(htmlPub.includes('id="setForecastProvider"'), false);
  assert.match(htmlPub, /id="forecastPipelineStatus"[^>]*data-locked-readonly="1"/);
  assert.match(htmlPub, /Dual Forecaster \(Solcast \+ Local ML\)/);
  assert.match(jsPub, /function unlockSettingsInputs\(\)[\s\S]*?ctrl\.dataset\?\.lockedReadonly === "1"/);

  // Settings Forecast Configuration completeness, validation, and redaction parity
  const horizonSelMatch = htmlPub.match(/<select id="setForecastAutoHorizonDays"[\s\S]*?<\/select>/);
  assert.ok(horizonSelMatch, "setForecastAutoHorizonDays select must exist");
  for (let d = 1; d <= 15; d += 1) {
    assert.match(
      horizonSelMatch[0],
      new RegExp(`<option value="${d}"(?:\\s+selected)?>`),
      `setForecastAutoHorizonDays must include option value="${d}"`,
    );
  }
  const syncProvMatch = jsPub.match(/function syncForecastProviderUi\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(syncProvMatch, "syncForecastProviderUi must exist");
  assert.equal(syncProvMatch[0].includes('"setSolcastToolkitTotpSecret"'), true, "syncForecastProviderUi must disable setSolcastToolkitTotpSecret in API mode");
  const pickCfgMatch = jsPub.match(/function pickSettingsConfigFields\(src\)\s*\{[\s\S]*?\n\}/);
  assert.ok(pickCfgMatch, "pickSettingsConfigFields must exist");
  for (const key of [
    "forecastAutoHorizonDays",
    "forecastExportLimitMw",
    "forecastEstActualWeight",
    "forecastIntradayBlendMax",
    "forecastVirtualNowcastMode",
  ]) {
    assert.equal(pickCfgMatch[0].includes(key), true, `pickSettingsConfigFields must include ${key}`);
  }
  assert.equal(jsPub.includes("Est-actual Weight must be between 0.50 and 1.00"), true);
  assert.equal(jsPub.includes("Intraday Blend Max must be between 0.00 and 1.00"), true);
  const runGenMatch = jsPub.match(/async function runDayAheadGeneration\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(runGenMatch, "runDayAheadGeneration must exist");
  assert.equal(runGenMatch[0].includes("if (btn) btn.disabled = true;"), true, "runDayAheadGeneration must disable Generate Now button while running");
  assert.equal(runGenMatch[0].includes("loadForecastDateOptions"), true, "runDayAheadGeneration must refresh export forecast date options");

  // Backend mirrors match, readForecastProvider always returns ml_local, and syncHorizon anchors Solcast + ML
  const srvPub = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
  const srvMirror = fs.readFileSync(path.join(ROOT, "backend", "services", "index.js"), "utf8");
  assert.equal(srvPub, srvMirror, "server/index.js and backend/services/index.js must be mirrored");
  assert.match(srvPub, /function readForecastProvider\(\)\s*\{[\s\S]*?return "ml_local";\s*\}/);
  assert.match(srvPub, /body\.syncHorizon === true \|\| body\.dayCount == null/);
  assert.match(srvPub, /new Set\(\[localDateStr\(\), \.\.\.targetDates\]\)/);
  const postRedactions = srvPub.match(/const shouldRedact = !browserAuth\.directLoopback\(req\) && !isDev;/g) || [];
  assert.equal(postRedactions.length >= 2, true, "GET and POST /api/settings must both honor isDev redaction parity");
});

test("exportSolcastWeekAhead outputs calibrated ML workbook under Analytics/Week-Ahead", async () => {
  const prevDir = process.env.ADSI_EXPORT_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "adsi-ml-week-"));
  process.env.ADSI_EXPORT_DIR = tmpDir;
  const createdFiles = [];
  try {
    const startDay = "2026-12-17";
    const endDay = "2026-12-23";
    const dateStrings = [startDay, "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22", endDay];
    const days = dateStrings.map((date) => ({ date }));
    const slotRows = dateStrings.flatMap((date) => [
      { date, slot: 144, forecastKwh: 1500 },
      { date, slot: 145, forecastKwh: 1550 },
    ]);
    for (const mod of [exporter, exporterBackend]) {
      const outPath = await mod.exportSolcastWeekAhead({
        days,
        slotRows,
        format: "xlsx",
        resolution: "1hr",
        startDay,
        endDay,
        source: "ml",
      });
      assert.equal(typeof outPath, "string");
      createdFiles.push(outPath);
      const normPath = outPath.replace(/\\/g, "/");
      assert.match(normPath, /\/Analytics\/Week-Ahead\/.*ML Calibrated Week-Ahead 1hr\.xlsx$/);
      assert.equal(fs.existsSync(outPath), true);
    }
  } finally {
    for (const f of createdFiles) {
      try { fs.rmSync(f, { force: true }); } catch {}
    }
    if (prevDir === undefined) delete process.env.ADSI_EXPORT_DIR;
    else process.env.ADSI_EXPORT_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
