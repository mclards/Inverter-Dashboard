"use strict";

/**
 * Integration Tests: Archive-Aware Health Service, Historical Backfill,
 * Maintenance Baseline Reset, and All 4 ExcelJS (.xlsx) Exporters
 *
 * Tests `server/inverterHealthService.js` + `server/inverterHealthXlsx.js`
 * against an isolated temporary SQLite hot DB + simulated monthly archive shard.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");
const ExcelJS = require("exceljs");

const svc = require("../inverterHealthService");
const xlsx = require("../inverterHealthXlsx");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

function createFixtureEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "adsi-inv-health-test-"));
  const archiveDir = path.join(tmpDir, "archive");
  fs.mkdirSync(archiveDir, { recursive: true });

  const hotDbPath = path.join(tmpDir, "adsi.db");
  const archDbPath = path.join(archiveDir, "2025-11.db");
  const db = new Database(hotDbPath);
  const archDb = new Database(archDbPath);

  // Minimal hot DB schema matching server/db.js
  db.exec(`
    CREATE TABLE alarms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      cleared_ts INTEGER,
      inverter INTEGER NOT NULL,
      unit INTEGER NOT NULL,
      alarm_value INTEGER NOT NULL
    );
    CREATE TABLE inverter_stop_reasons_std (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inverter_ip TEXT NOT NULL,
      slave INTEGER NOT NULL,
      slot TEXT,
      timestamp_iso TEXT NOT NULL,
      motive_code INTEGER NOT NULL,
      read_at_ms INTEGER NOT NULL
    );
    CREATE TABLE inverter_stop_reasons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inverter_ip TEXT NOT NULL,
      slave INTEGER NOT NULL,
      motparo INTEGER NOT NULL,
      alarma INTEGER,
      event_at_ms INTEGER,
      read_at_ms INTEGER NOT NULL
    );
    CREATE TABLE inverter_stop_histogram (
      inverter_ip TEXT NOT NULL,
      slave INTEGER NOT NULL,
      read_at_ms INTEGER NOT NULL,
      total_count INTEGER NOT NULL DEFAULT 0,
      counters_json TEXT NOT NULL,
      PRIMARY KEY (inverter_ip, slave, read_at_ms)
    );
    CREATE TABLE inverter_5min_param (
      inverter_ip TEXT NOT NULL,
      slave INTEGER NOT NULL,
      date_local TEXT NOT NULL,
      slot_index INTEGER NOT NULL,
      ts_ms INTEGER NOT NULL,
      vdc_v REAL, idc_a REAL, pdc_w REAL, pac_w REAL,
      vac1_v REAL, vac2_v REAL, vac3_v REAL,
      iac1_a REAL, iac2_a REAL, iac3_a REAL,
      temp_c REAL, tempint_c_avg REAL, tempint_c_max REAL,
      zpos_kohm_min REAL, zpos_kohm_last REAL,
      zneg_kohm_min REAL, zneg_kohm_last REAL,
      vpv_p_v_avg REAL, vpv_n_v_avg REAL,
      power_reduction_bits_last INTEGER
    );
    CREATE INDEX idx_p5m_date ON inverter_5min_param(date_local, inverter_ip);
    CREATE TABLE daily_report (
      date TEXT NOT NULL,
      inverter INTEGER NOT NULL,
      availability_pct REAL,
      expected_nodes INTEGER,
      energy_kwh REAL,
      PRIMARY KEY (date, inverter)
    );
    CREATE TABLE inverter_counter_state (
      inverter_ip TEXT NOT NULL,
      slave INTEGER NOT NULL,
      ts_ms INTEGER NOT NULL,
      conexiones_total INTEGER,
      conexiones_delta INTEGER,
      rtc_drift_s REAL,
      rtc_valid INTEGER,
      frozen_counter INTEGER
    );
    CREATE TABLE inverter_firmware_state (
      inverter_ip TEXT NOT NULL,
      slave INTEGER NOT NULL,
      fw_dsp TEXT,
      fw_comm TEXT,
      is_non_canonical INTEGER DEFAULT 0
    );
    CREATE TABLE apc_verify_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts_ms INTEGER NOT NULL,
      inverter INTEGER NOT NULL,
      verified INTEGER NOT NULL
    );
    CREATE TABLE grid_control_verify_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts_ms INTEGER NOT NULL,
      inverter INTEGER NOT NULL,
      verified INTEGER NOT NULL
    );
    CREATE TABLE igbt_thermal_baseline (
      inverter_ip TEXT NOT NULL,
      slave INTEGER NOT NULL,
      month INTEGER NOT NULL,
      baseline_delta_c REAL,
      sample_count INTEGER,
      PRIMARY KEY (inverter_ip, slave, month)
    );
    CREATE TABLE inverter_health_snapshot (
      timestamp_ms INTEGER NOT NULL,
      inverter INTEGER NOT NULL,
      health_pct REAL,
      risk_score REAL,
      tier TEXT,
      igbt_risk REAL,
      ac_risk REAL,
      cooling_risk REAL,
      dc_risk REAL,
      control_risk REAL,
      capacity_risk REAL,
      active_stages INTEGER,
      critical_alarm_count INTEGER,
      peer_temp_delta_c REAL,
      thermal_derate_min REAL,
      zmin_kohm REAL,
      peer_yield_pct REAL,
      PRIMARY KEY (timestamp_ms, inverter)
    );
    CREATE TABLE inverter_maintenance_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inverter INTEGER NOT NULL,
      slave INTEGER NOT NULL DEFAULT 0,
      subsystem TEXT NOT NULL DEFAULT 'all',
      action_type TEXT NOT NULL,
      notes TEXT DEFAULT '',
      performed_by TEXT NOT NULL DEFAULT 'OPERATOR',
      performed_at_ms INTEGER NOT NULL,
      reset_baseline INTEGER NOT NULL DEFAULT 1,
      created_at_ms INTEGER NOT NULL
    );
  `);

  // Monthly archive shard schema (alarms + inverter_stop_reasons)
  archDb.exec(`
    CREATE TABLE alarms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      cleared_ts INTEGER,
      inverter INTEGER NOT NULL,
      unit INTEGER NOT NULL,
      alarm_value INTEGER NOT NULL
    );
    CREATE TABLE inverter_stop_reasons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inverter_ip TEXT NOT NULL,
      slave INTEGER NOT NULL,
      motparo INTEGER NOT NULL,
      alarma INTEGER,
      event_at_ms INTEGER,
      read_at_ms INTEGER NOT NULL
    );
  `);

  const now = Date.UTC(2026, 6, 15, 6, 0, 0); // 2026-07-15 14:00 Manila
  const oldArchTs = Date.UTC(2025, 10, 12, 4, 0, 0); // 2025-11-12 (in archive shard!)

  // Seed archive shard: INV 3 had 2 historical Contactor K1 Faults (0x0800) + 2 FRAMA1 vendor stops,
  // plus external DC Insulation (0x0400) and non-critical Low DC (0x8000) which must be ignored by pure hardware score
  archDb.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
    oldArchTs, oldArchTs + 120_000, 3, 2, 0x0800,
  );
  archDb.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
    oldArchTs + 3_600_000, oldArchTs + 3_720_000, 3, 2, 0x0800,
  );
  archDb.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
    oldArchTs + 5_400_000, oldArchTs + 5_520_000, 3, 2, 0x0400, // external DC field info (not scored)
  );
  archDb.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
    oldArchTs + 7_200_000, oldArchTs + 7_300_000, 3, 1, 0x8000, // non-critical
  );
  archDb.prepare(`INSERT INTO inverter_stop_reasons (inverter_ip, slave, motparo, event_at_ms, read_at_ms) VALUES (?, ?, ?, ?, ?)`).run(
    "192.168.1.103", 2, 29, oldArchTs, oldArchTs,
  );
  archDb.prepare(`INSERT INTO inverter_stop_reasons (inverter_ip, slave, motparo, event_at_ms, read_at_ms) VALUES (?, ?, ?, ?, ?)`).run(
    "192.168.1.103", 2, 29, oldArchTs + 3_600_000, oldArchTs + 3_600_000,
  );

  // Seed hot DB:
  // INV 1 (4 stages): sustained (>=10m downtime) Overtemp + Instantaneous Overcurrent alarms + FRAMA stops -> Urgent/Degraded
  db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
    now - 5 * 86_400_000, now - 5 * 86_400_000 + 600_000, 1, 1, 0x0020,
  );
  db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
    now - 3 * 86_400_000, now - 3 * 86_400_000 + 600_000, 1, 1, 0x0080,
  );
  db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
    now - 2 * 86_400_000, now - 2 * 86_400_000 + 600_000, 1, 1, 0x0080,
  );
  // Non-critical grid/sunrise alarms on INV 2 (must stay Healthy)
  db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
    now - 2 * 86_400_000, now - 2 * 86_400_000 + 60_000, 2, 1, 0x0001,
  );
  db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
    now - 1 * 86_400_000, now - 1 * 86_400_000 + 60_000, 2, 1, 0x8000,
  );
  // Simultaneous all-configured-stages (N1 + N2) daytime alarm on INV 4 (2026-07-14 10:00–10:15 Manila = 15.00 mins downtime)
  const dtStart = Date.UTC(2026, 6, 14, 2, 0, 0); // 10:00 Manila
  db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
    dtStart, dtStart + 15 * 60_000, 4, 1, 0x1000,
  );
  db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
    dtStart, dtStart + 15 * 60_000, 4, 2, 0x1000,
  );

  db.prepare(`INSERT INTO inverter_stop_reasons_std (inverter_ip, slave, slot, timestamp_iso, motive_code, read_at_ms) VALUES (?, ?, ?, ?, ?, ?)`).run(
    "192.168.1.101", 1, "S1", "2026-07-12T10:00:00Z", 29, now - 3 * 86_400_000,
  );
  db.prepare(`INSERT INTO inverter_stop_reasons_std (inverter_ip, slave, slot, timestamp_iso, motive_code, read_at_ms) VALUES (?, ?, ?, ?, ?, ?)`).run(
    "192.168.1.101", 1, "S2", "2026-07-13T11:00:00Z", 7, now - 2 * 86_400_000,
  );

  // Lifetime NVRAM histogram (31-entry ARRAYHISTMOTPARO JSON)
  const histArr = new Array(31).fill(0);
  histArr[29] = 7; // 7 lifetime FRAMA1 stops
  histArr[7] = 4;  // 4 lifetime TEMP stops
  db.prepare(`INSERT INTO inverter_stop_histogram (inverter_ip, slave, read_at_ms, total_count, counters_json) VALUES (?, ?, ?, ?, ?)`).run(
    "192.168.1.101", 1, now - 3 * 86_400_000, 11, JSON.stringify(histArr),
  );

  // Seed 5-min parameters across 5 inverters for 3 days (2026-07-13..15) so backfill & peer baselines work
  const pStmt = db.prepare(`
    INSERT INTO inverter_5min_param
      (inverter_ip, slave, date_local, slot_index, ts_ms,
       pdc_w, pac_w, vac1_v, vac2_v, vac3_v, iac1_a, iac2_a, iac3_a,
       temp_c, tempint_c_avg, tempint_c_max,
       zpos_kohm_min, zneg_kohm_min, vpv_p_v_avg, vpv_n_v_avg, power_reduction_bits_last)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const dStmt = db.prepare(`
    INSERT INTO daily_report (date, inverter, availability_pct, expected_nodes, energy_kwh)
    VALUES (?, ?, ?, ?, ?)
  `);

  const dates = ["2026-07-13", "2026-07-14", "2026-07-15"];
  const invConfigs = [
    { inv: 1, ip: "192.168.1.101", slaves: [1, 2, 3, 4], temp: 68, tint: 55, pac: 155_000, z: 1600, derate: 0x20, avail: 88 },
    { inv: 2, ip: "192.168.1.102", slaves: [1, 2, 3, 4], temp: 54, tint: 41, pac: 182_000, z: 1900, derate: 0,    avail: 99.8 },
    { inv: 3, ip: "192.168.1.103", slaves: [1, 2, 3, 4], temp: 55, tint: 42, pac: 180_000, z: 1850, derate: 0,    avail: 99.2 },
    { inv: 4, ip: "192.168.1.104", slaves: [1, 2],       temp: 55, tint: 42, pac: 180_000, z: 1850, derate: 0,    avail: 99.0 },
    { inv: 5, ip: "192.168.1.105", slaves: [1, 2, 3, 4], temp: 54, tint: 41, pac: 181_000, z: 1850, derate: 0,    avail: 99.6 },
  ];

  for (let dIdx = 0; dIdx < dates.length; dIdx++) {
    const dt = dates[dIdx];
    const dayBaseMs = now - (2 - dIdx) * 86_400_000;
    for (const cfg of invConfigs) {
      dStmt.run(dt, cfg.inv, cfg.avail, cfg.slaves.length, 4200);
      for (const s of cfg.slaves) {
        for (const slot of [132, 138, 144]) {
          pStmt.run(
            cfg.ip, s, dt, slot, dayBaseMs - (150 - slot) * 300_000,
            cfg.pac * 1.025, cfg.pac,
            400, 400, 400,
            cfg.inv === 1 && s === 1 ? 235 : 260,
            cfg.inv === 1 && s === 1 ? 210 : 260,
            cfg.inv === 1 && s === 1 ? 230 : 260,
            cfg.temp, cfg.tint, cfg.tint + 2,
            cfg.z, cfg.z, 360, 360, cfg.derate,
          );
        }
      }
    }
  }

  // Archive-aware query callbacks mirroring server/db.js
  function queryAllAlarmsArchiveAware(startTs, endTs, opts = {}) {
    const inv = opts.inverter != null ? Number(opts.inverter) : null;
    const sql = inv != null
      ? `SELECT id, ts, cleared_ts, inverter, unit, alarm_value FROM alarms WHERE inverter = ? AND ((ts >= ? AND ts <= ?) OR cleared_ts IS NULL)`
      : `SELECT id, ts, cleared_ts, inverter, unit, alarm_value FROM alarms WHERE (ts >= ? AND ts <= ?) OR cleared_ts IS NULL`;
    const params = inv != null ? [inv, startTs, endTs] : [startTs, endTs];
    const aRows = archDb.prepare(sql).all(...params);
    const hRows = db.prepare(sql).all(...params);
    return [...aRows, ...hRows].sort((a, b) => a.ts - b.ts);
  }

  function queryStopReasonsRangeArchiveAware(startTs, endTs, motiveCodes) {
    const ph = motiveCodes.map(() => "?").join(", ");
    const sql = `SELECT inverter_ip, slave, motparo AS code, alarma, event_at_ms, read_at_ms FROM inverter_stop_reasons WHERE read_at_ms >= ? AND read_at_ms <= ? AND motparo IN (${ph})`;
    const aRows = archDb.prepare(sql).all(startTs, endTs, ...motiveCodes);
    const hRows = db.prepare(sql).all(startTs, endTs, ...motiveCodes);
    return [...aRows, ...hRows].sort((a, b) => a.read_at_ms - b.read_at_ms);
  }

  const ipConfig = {
    inverters: Object.fromEntries(invConfigs.map((c) => [String(c.inv), c.ip])),
    units: Object.fromEntries(invConfigs.map((c) => [String(c.inv), c.slaves])),
    poll_interval: Object.fromEntries(invConfigs.map((c) => [String(c.inv), 0.1])),
    losses: Object.fromEntries(invConfigs.map((c) => [String(c.inv), 0])),
  };

  const ctx = {
    db,
    totalInverters: 5,
    ratedKwPerNode: 249.41,
    loadIpConfigFromDb: () => ipConfig,
    getLatestSnapshot: () => ({}),
    listArchiveMonthKeys: () => ["2025-11"],
    queryAllAlarmsArchiveAware,
    queryStopReasonsRangeArchiveAware,
  };

  return {
    tmpDir,
    db,
    archDb,
    ctx,
    now,
    cleanup() {
      try { db.close(); } catch (_) {}
      try { archDb.close(); } catch (_) {}
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    },
  };
}

async function run() {
  console.log("\n[inverterHealthService.test.js]");
  const env = createFixtureEnv();
  try {
    const { ctx, db, now } = env;

    await test("Archive-aware All History incorporates 2025-11 archive shard alarms & stops while 30-day window stays recent", () => {
      const fleet30 = svc.computeFleetInverterHealth(ctx, { windowDays: 30, now });
      const fleetAll = svc.computeFleetInverterHealth(ctx, { windowDays: "all", now });

      assert.strictEqual(fleet30.ok, true);
      assert.strictEqual(fleetAll.all_history, true);
      assert.strictEqual(fleetAll.history_coverage.archive_shard_count, 1);

      const inv3_30 = fleet30.inverters.find((i) => i.inverter === 3);
      const inv3_all = fleetAll.inverters.find((i) => i.inverter === 3);
      assert.strictEqual(inv3_30.critical_alarms.total_episodes, 0, "30d window should not include 2025-11 shard");
      assert.strictEqual(inv3_all.critical_alarms.total_episodes, 2, "All History must merge 2025-11 archive shard Contactor K1 faults while excluding 0x0400");
      assert.strictEqual(inv3_all.critical_alarms.episodes_15d, 0, "2025-11 archive faults are >15d old and must have 0 episodes_15d");
      assert.ok(inv3_all.risk_score > inv3_30.risk_score, "Unreplaced >15d archive faults must retain gentle residual wear memory (not fake 100%)");
      assert.strictEqual(inv3_all.tier, "healthy", "Old archive faults alone must never falsely degrade a clean inverter");
      assert.ok(inv3_all.health_pct >= 95, `Expected clean inverter with old archive faults to stay >=95% health, got ${inv3_all.health_pct}`);
      assert.strictEqual(fleetAll.scoring_fault_window_days, 15, "Fleet payload must report scoring_fault_window_days=15");

      // INV 2 only had non-critical 0x0001 and 0x8000 alarms -> MUST remain Healthy with 0 critical episodes
      const inv2 = fleetAll.inverters.find((i) => i.inverter === 2);
      assert.strictEqual(inv2.critical_alarms.total_episodes, 0);
      assert.strictEqual(inv2.tier, "healthy");

      // INV 1 (hot, derating, FRAMA, overcurrent) must rank highest urgency
      assert.strictEqual(fleet30.inverters[0].inverter, 1);
      assert.ok(fleet30.inverters[0].tier === "aging" || fleet30.inverters[0].tier === "eol");

      // INV 4 (2/4 stages) reports lost capacity
      const inv4 = fleet30.inverters.find((i) => i.inverter === 4);
      assert.strictEqual(inv4.future_proofing.configured_stages, 2);
      assert.ok(inv4.future_proofing.lost_capacity_kw > 490);

      // Verify live TTL cache keys stay isolated across 90d vs All History windows
      const live90 = svc.computeFleetInverterHealth(ctx, { windowDays: 90 });
      const liveAll = svc.computeFleetInverterHealth(ctx, { windowDays: "all" });
      assert.strictEqual(live90.all_history, false);
      assert.strictEqual(live90.window_label, "90 days");
      assert.strictEqual(liveAll.all_history, true);
      assert.strictEqual(liveAll.window_label, "All History");
      svc.invalidateInverterHealthCache(db);
    });

    await test("backfillInverterHealthHistory populates historical snapshots and is idempotent", () => {
      const first = svc.backfillInverterHealthHistory(ctx, { now, maxDays: 30 });
      assert.strictEqual(first.days_backfilled, 2, "Should backfill 2026-07-13 and 2026-07-14");
      assert.strictEqual(first.rows_inserted, 10, "2 days * 5 inverters = 10 snapshots");

      const second = svc.backfillInverterHealthHistory(ctx, { now, maxDays: 30 });
      assert.strictEqual(second.days_backfilled, 0);
      assert.strictEqual(second.rows_inserted, 0);

      // Also test live snapshot capture + retention pruner
      const captured = svc.captureInverterHealthSnapshots(ctx, now);
      assert.strictEqual(captured, 5);
      const pruned = svc.pruneInverterHealthSnapshots(db, now);
      assert.strictEqual(pruned, 0);
    });

    await test("Maintenance baseline reset lowers post-repair risk score while preserving raw history", () => {
      const before = svc.computeFleetInverterHealth(ctx, { windowDays: 90, now });
      const inv1Before = before.inverters.find((i) => i.inverter === 1);
      assert.ok(inv1Before.critical_alarms.total_episodes >= 3);

      // Log repair with formula-injection attempt in notes (also verifies XLSX sanitization below!)
      const rec = svc.addMaintenanceLog(db, {
        inverter: 1,
        slave: 1,
        subsystem: "all",
        action_type: "IGBT Module Replaced",
        notes: "=CMD|' /C calc'!A0 replaced N1 power stage and cleaned cabinet filters",
        performed_by: "ENG_TEST",
        performed_at_ms: now - 60_000,
        reset_baseline: 1,
      });
      assert.ok(rec && rec.id > 0);

      const after = svc.computeFleetInverterHealth(ctx, { windowDays: 90, now });
      const inv1After = after.inverters.find((i) => i.inverter === 1);
      assert.strictEqual(inv1After.critical_alarms.total_episodes, 0, "Reset baseline must clear pre-repair alarm count from score");
      assert.ok(inv1After.risk_score < inv1Before.risk_score, "Risk must drop after baseline-reset maintenance");

      // Raw alarms table is untouched (audit history preserved)
      const rawCount = db.prepare(`SELECT COUNT(*) AS n FROM alarms WHERE inverter = 1`).get().n;
      assert.strictEqual(rawCount, 3);

      // Single-inverter passport includes history, maintenance log, and alarms
      const passport = svc.computeSingleInverterPassport(ctx, 1, { windowDays: "all", now, allEvents: true });
      assert.strictEqual(passport.ok, true);
      assert.ok(passport.history.length >= 2);
      assert.strictEqual(passport.maintenance_log.length, 1);
      assert.ok(passport.recent_critical_alarms.length >= 3);
    });

    await test("CSV export builds valid tabular output with all 5 inverters", () => {
      const fleet = svc.computeFleetInverterHealth(ctx, { windowDays: "all", now });
      const csv = svc.buildInverterHealthCsv(fleet);
      const lines = csv.trim().split(/\r?\n/);
      assert.strictEqual(lines.length, 6, "Header + 5 inverters");
      assert.ok(lines[0].includes("Priority_Rank") && lines[0].includes("Health_Pct") && lines[0].includes("Suggested_Spares"));
    });

    await test("All 4 ExcelJS .xlsx workbooks generate valid round-trippable 8-sheet Executive Fleet XLSX & formula neutralization", async () => {
      const JSZip = require("jszip");
      const fleet = svc.computeFleetInverterHealth(ctx, { windowDays: "all", now, includeExportEvents: true });
      const passport = svc.computeSingleInverterPassport(ctx, 1, { windowDays: "all", now, allEvents: true });

      // 0. Exact YYYY-MM-DD ISO AHI filenames (Manila local date; no "Passport" term)
      assert.strictEqual(
        xlsx.formatExecutiveReportFilename(Date.UTC(2026, 11, 11, 13, 0, 0)),
        "2026-12-11 ADSI Inverter Asset Health Index (AHI) Report.xlsx",
      );
      assert.strictEqual(
        xlsx.formatUnitAssessmentFilename(1, Date.UTC(2026, 11, 11, 13, 0, 0)),
        "2026-12-11 ADSI INV01 Asset Health Index (AHI) Assessment.xlsx",
      );
      assert.strictEqual(fleet.ahi_reference?.model_version, "5c");
      assert.strictEqual(passport.ahi_reference?.model_version, "5c");

      // 1. 8-Sheet Executive Fleet XLSX (Executive Summary + 2 live charts + Fleet Scorecard + 6 historical/trend sheets)
      const fleetBuf = await xlsx.buildFleetInverterHealthXlsx(fleet);
      assert.ok(Buffer.isBuffer(fleetBuf) && fleetBuf.length > 2000);
      assert.strictEqual(fleetBuf.slice(0, 2).toString("ascii"), "PK", "XLSX must be valid ZIP");
      const wbFleet = new ExcelJS.Workbook();
      await wbFleet.xlsx.load(fleetBuf);
      assert.strictEqual(wbFleet.worksheets.length, 8, "Executive Fleet XLSX must have 8 worksheets");
      assert.deepStrictEqual(
        wbFleet.worksheets.map((w) => w.name),
        ["Executive Summary", "Fleet Scorecard", "Health Trend Matrix", "PMS Compliance", "CMS & Spare Parts", "Critical Alarms Trend", "Alarms History", "Downtime Analysis"],
      );

      const cellVal = (c) => (c?.value && typeof c.value === "object" && "result" in c.value ? c.value.result : c?.value);

      // Sheet 1: Executive Summary (7 equal-width KPI cards incl. Pnominal MWac, 2 native charts, Priority Register, Governance Strip, Subsystem Health Basis, NO footer)
      const execWs = wbFleet.getWorksheet("Executive Summary");
      assert.ok(String(execWs.getCell(2, 2).value).includes("INVERTER ASSET HEALTH INDEX (AHI) REPORT"));
      assert.strictEqual(execWs.getCell(5, 2).value, "FLEET ASSET HEALTH INDEX (AHI)");
      assert.strictEqual(execWs.getCell(5, 5).value, "OPERATING UNITS");
      assert.strictEqual(execWs.getCell(5, 8).value, "ACTIVE POWER NODES");
      assert.strictEqual(execWs.getCell(5, 11).value, "PNOMINAL (MWac)");
      assert.ok(String(execWs.getCell(6, 11).value).includes("MWac"), "Pnominal KPI must show MWac");
      assert.ok(String(execWs.getCell(7, 11).value).includes("0.917 MWac / 4 Nodes"));
      assert.strictEqual(execWs.getCell(5, 13).value, "UNITS NEEDING ACTION");
      assert.strictEqual(execWs.getCell(5, 15).value, "CRITICAL INVERTER FAULTS");
      assert.strictEqual(execWs.getCell(5, 17).value, "TOTAL DOWNTIME");
      // Last row of Executive Summary must be Node Capacity Factor basis row (NO confidential footer below)
      assert.strictEqual(String(execWs.getRow(execWs.rowCount).getCell(2).value).trim(), "Node Capacity Factor");
      assert.strictEqual(String(execWs.getRow(execWs.rowCount).getCell(5).value).trim(), "× (Active/4)");

      // Verify 4 native OOXML charts embedded cleanly (2 on Executive Summary, 2 on Critical Alarms Trend) with zero empty folder entries
      const fleetZip = await JSZip.loadAsync(fleetBuf);
      for (const n of [1, 2, 3, 4]) assert.ok(fleetZip.file(`xl/charts/chart${n}.xml`), `Executive Fleet XLSX must embed chart${n}.xml`);
      assert.ok(fleetZip.file("xl/drawings/drawing1.xml"), "Executive Fleet XLSX must embed drawing1.xml");
      assert.ok(fleetZip.file("xl/drawings/drawing2.xml"), "Critical Alarms Trend must embed drawing2.xml");
      assert.strictEqual(fleetZip.file("xl/charts/"), null, "ZIP must not contain empty xl/charts/ directory entry");
      assert.strictEqual(fleetZip.file("xl/drawings/"), null, "ZIP must not contain empty xl/drawings/ directory entry");
      const fChart1Xml = await fleetZip.file("xl/charts/chart1.xml").async("string");
      const fChart2Xml = await fleetZip.file("xl/charts/chart2.xml").async("string");
      const fChart3Xml = await fleetZip.file("xl/charts/chart3.xml").async("string");
      const fChart4Xml = await fleetZip.file("xl/charts/chart4.xml").async("string");
      assert.ok(fChart1Xml.includes("Fleet Asset Health Index (AHI) by Inverter (Lowest to Highest)"));
      assert.ok(fChart2Xml.includes("Fleet Average Hardware Subsystem AHI"));
      assert.ok(fChart2Xml.includes("Power Module IGBTs") && fChart2Xml.includes("AC Contactors (K1)") && fChart2Xml.includes("Cooling &amp; Thermal"));
      assert.ok(!fChart2Xml.includes("Inverter Capacity") && !fChart2Xml.includes("Node Capacity Factor"), "Capacity factor must NOT appear inside the Hardware Subsystem chart");
      assert.ok(fChart3Xml.includes("Fleet Monthly Confirmed Critical Faults"));
      assert.ok(fChart4Xml.includes("Prior 75d vs. Last 15d"));

      // Sheet 2: Fleet Scorecard (Legend + Group Headers + 25-col Priority Table + Fleet Totals + Subsystem Summary & Data Basis)
      const uiWs = wbFleet.getWorksheet("Fleet Scorecard");
      const scEndRow = 8 + fleet.inverters.length;
      const scTotRow = scEndRow + 1;
      const scSubStart = scTotRow + 4;
      assert.ok(String(uiWs.getCell(1, 1).value).includes("COMPLETE FLEET ASSET HEALTH INDEX (AHI) SCORECARD"));
      assert.strictEqual(uiWs.getCell(4, 1).value, "LEGEND");
      assert.strictEqual(uiWs.getCell(7, 1).value, "ASSET IDENTIFICATION");
      assert.strictEqual(uiWs.getCell(7, 4).value, "OVERALL AHI & ALERT TIER");
      assert.strictEqual(uiWs.getCell(7, 8).value, "POWER MODULE NODES (N1–N4)");
      assert.strictEqual(uiWs.getCell(7, 14).value, "SUBSYSTEM HEALTH");
      assert.strictEqual(uiWs.getCell(7, 22).value, "5-YEAR OUTLOOK & ENGINEERING ASSESSMENT");
      assert.strictEqual(uiWs.getCell(8, 2).value, "Inverter");
      assert.strictEqual(uiWs.getCell(8, 3).value, "IP Address");
      assert.strictEqual(uiWs.getCell(8, 5).value, "Alert Tier");
      assert.strictEqual(uiWs.getCell(8, 6).value, "AHI %");
      assert.strictEqual(uiWs.getCell(8, 8).value, "Nodes");
      assert.strictEqual(uiWs.getCell(8, 9).value, "N1");
      assert.strictEqual(uiWs.getCell(8, 13).value, "Total %");
      assert.strictEqual(uiWs.getCell(8, 14).value, "IGBTs");
      assert.strictEqual(uiWs.getCell(8, 15).value, "AC (K1)");
      assert.strictEqual(uiWs.getCell(8, 16).value, "Cooling");
      assert.strictEqual(uiWs.getCell(8, 17).value, "Total %");
      assert.strictEqual(uiWs.getCell(8, 18).value, "Critical Faults\n(All-Time)");
      assert.strictEqual(uiWs.getCell(8, 19).value, "Downtime");
      assert.strictEqual(uiWs.getCell(8, 20).value, "Last PMS");
      assert.strictEqual(uiWs.getCell(8, 21).value, "CMS");
      assert.strictEqual(uiWs.getCell(8, 22).value, "5-Yr Outlook");
      assert.strictEqual(uiWs.getCell(8, 23).value, "Recommended Spares");
      assert.strictEqual(uiWs.getCell(8, 24).value, "Primary Issue");
      assert.strictEqual(uiWs.getCell(8, 25).value, "Recommended Action");
      // Verify live formulas for Nodes % (Col M) and Subsys % (Col Q) inside their parent groups
      assert.ok(String(uiWs.getCell(9, 13).value?.formula || "").includes('LEFT(H9'), "Nodes % (Col M) must use live formula referencing Col H");
      assert.ok(
        uiWs.getCell(scTotRow, 13).value?.formula === `IFERROR(AVERAGE(M9:M${scEndRow}),0)`,
        "Fleet Totals Nodes % must average Col M",
      );
      assert.ok(
        uiWs.getCell(scTotRow, 17).value?.formula === `IFERROR(AVERAGE(Q9:Q${scEndRow}),0)`,
        "Fleet Totals Subsys % must average Col Q",
      );
      // Option A Subsystem Summary & Basis weights (40/32/28 + multiplicative Node Capacity Factor)
      assert.strictEqual(uiWs.getCell(scSubStart, 2).value, "Power Module IGBTs");
      assert.strictEqual(uiWs.getCell(scSubStart, 7).value, "40%");
      assert.strictEqual(uiWs.getCell(scSubStart + 1, 2).value, "AC Contactors (K1)");
      assert.strictEqual(uiWs.getCell(scSubStart + 1, 7).value, "32%");
      assert.strictEqual(uiWs.getCell(scSubStart + 2, 2).value, "Cooling & Thermal");
      assert.strictEqual(uiWs.getCell(scSubStart + 2, 7).value, "28%");
      assert.strictEqual(uiWs.getCell(scSubStart + 3, 2).value, "Node Capacity Factor");
      assert.strictEqual(uiWs.getCell(scSubStart + 3, 7).value, "× (Active/4)");

      // Cross-sheet formula links, uniform '- ' bullets (even single-line!), & zero-clip text wrapping
      assert.ok(String(uiWs.getCell(9, 18).value?.formula || "").startsWith("'Alarms History'!"), "Critical Faults must link to Alarms History");
      assert.ok(String(uiWs.getCell(9, 19).value?.formula || "").startsWith("'Downtime Analysis'!"), "Downtime must link to Downtime Analysis");
      assert.ok(String(uiWs.getCell(9, 20).value?.formula || "").startsWith("'PMS Compliance'!"), "Last PMS must link to PMS Compliance");
      assert.ok(String(uiWs.getCell(9, 21).value?.formula || "").startsWith("'CMS & Spare Parts'!"), "CMS must link to CMS & Spare Parts");
      assert.strictEqual(uiWs.getCell(9, 24).alignment?.wrapText, true, "Primary Issue must enable wrapText");
      assert.strictEqual(uiWs.getCell(9, 25).alignment?.wrapText, true, "Recommended Action must enable wrapText");
      let maxSingleIssueLen = 0;
      let maxSingleRecLen = 0;
      let sawMultiLineRowExpanded = false;
      for (let r = 9; r <= scEndRow; r++) {
        const issTxt = String(uiWs.getCell(r, 24).value || "");
        const recTxt = String(uiWs.getCell(r, 25).value || "");
        assert.ok(issTxt.split(/\r?\n/).every((l) => l.startsWith("- ")), `Primary Issue row ${r} must uniformly start with '- '`);
        assert.ok(recTxt.split(/\r?\n/).every((l) => l.startsWith("- ")), `Recommended Action row ${r} must uniformly start with '- '`);
        assert.ok(!/fault-free · monitoring|0 in last 15d ·|\)\s*\(/i.test(issTxt), `Primary Issue row ${r} must use clean formal prose without shorthand: ${issTxt}`);
        assert.ok(issTxt.split(/\r?\n/).every((l) => l.endsWith(".")), `Primary Issue row ${r} sentences must end with '.': ${issTxt}`);
        assert.ok(recTxt.split(/\r?\n/).every((l) => l.endsWith(".")), `Recommended Action row ${r} sentences must end with '.': ${recTxt}`);
        for (const ln of issTxt.split(/\r?\n/)) maxSingleIssueLen = Math.max(maxSingleIssueLen, ln.length);
        for (const ln of recTxt.split(/\r?\n/)) maxSingleRecLen = Math.max(maxSingleRecLen, ln.length);
        if ((issTxt.includes("\n") || recTxt.includes("\n")) && (uiWs.getRow(r).height || 0) >= 30) {
          sawMultiLineRowExpanded = true;
        }
      }
      assert.ok((uiWs.getColumn(24).width || 0) >= 24, "Primary Issue column must keep a readable width");
      assert.ok((uiWs.getColumn(25).width || 0) >= 24, "Recommended Action column must keep a readable width");
      assert.strictEqual(sawMultiLineRowExpanded, true, "Multi-line Fleet Scorecard rows must expand row height proportionally");

      // Sheet 3: Health Trend Matrix — NEWEST AT TOP -> OLDEST AT BOTTOM + cross-linked to Fleet Scorecard
      const hsWs = wbFleet.getWorksheet("Health Trend Matrix");
      assert.ok(String(hsWs.getCell(1, 1).value).includes("DAILY INVERTER HEALTH TREND MATRIX"));
      assert.strictEqual(hsWs.getCell(4, 1).value, "LEGEND");
      assert.strictEqual(hsWs.getCell(6, 1).value, "Ranking");
      assert.strictEqual(hsWs.getCell(7, 1).value, "Latest Health");
      assert.strictEqual(hsWs.getCell(8, 1).value, "Status Tier");
      assert.strictEqual(hsWs.getCell(9, 1).value, "Active Nodes");
      assert.strictEqual(hsWs.getCell(10, 1).value, "Date");
      assert.strictEqual(hsWs.getCell(10, 2).value, "INV 01");
      assert.strictEqual(hsWs.getCell(10, 6).value, "INV 05");
      assert.strictEqual(hsWs.getCell(10, 7).value, "Fleet Avg");
      assert.strictEqual(String(hsWs.getCell(11, 1).value), "2026-07-15", "Health Trend Matrix must put NEWEST date at top (Row 11)");
      assert.strictEqual(String(hsWs.getCell(hsWs.rowCount, 1).value), "2025-11-12", "Health Trend Matrix must put OLDEST archive date at bottom");
      // Cross-sheet coincidence: Executive Summary FLEET HEALTH INDEX === Fleet Scorecard Avg === Health Trend Matrix Row 7 Fleet Avg
      assert.strictEqual(cellVal(execWs.getCell(6, 2)), cellVal(uiWs.getCell(scTotRow, 6)), "Executive Summary Health must coincide with Fleet Scorecard Total");
      assert.strictEqual(cellVal(uiWs.getCell(scTotRow, 6)), cellVal(hsWs.getCell(7, 7)), "Fleet Scorecard Avg must coincide with Health Trend Matrix Fleet Avg");

      // Sheet 4: PMS Compliance — newest period at top, Fleet % column
      const pmsWs = wbFleet.getWorksheet("PMS Compliance");
      assert.strictEqual(pmsWs.getCell(4, 1).value, "LEGEND");
      assert.strictEqual(pmsWs.getCell(6, 1).value, "Total PMS");
      assert.strictEqual(pmsWs.getCell(7, 1).value, "Latest PMS");
      assert.strictEqual(pmsWs.getCell(8, 1).value, "Period");
      assert.strictEqual(pmsWs.getCell(8, 7).value, "Fleet %");

      // Sheet 5: CMS & Spare Parts — newest date at top, uniform '- ' bullets, no unescaped =CMD| formula injection
      const cmsWs = wbFleet.getWorksheet("CMS & Spare Parts");
      assert.strictEqual(cmsWs.getCell(4, 1).value, "LEGEND");
      assert.strictEqual(cmsWs.getCell(6, 1).value, "Total CMS");
      assert.strictEqual(cmsWs.getCell(7, 1).value, "Latest CMS");
      assert.strictEqual(cmsWs.getCell(8, 1).value, "Date");
      let foundCms = false;
      cmsWs.eachRow((row, rNum) => {
        if (rNum < 9) return;
        row.eachCell((cell, colNum) => {
          if (colNum === 1) return;
          if (typeof cell.value === "string" && cell.value !== "—") {
            assert.ok(cell.value.split(/\r?\n/).every((l) => l.startsWith("- ")), `CMS cell R${rNum}C${colNum} must uniformly start with '- '`);
            if (cell.value.includes("IGBT Module Replaced")) foundCms = true;
            if (/^=CMD\|/.test(cell.value)) assert.fail("Unescaped formula injection found in CMS & Spare Parts!");
          }
        });
      });
      assert.strictEqual(foundCms, true, "Expected logged CMS entry in CMS & Spare Parts sheet");
      assert.ok(String(cmsWs.getCell(1, 1).value).includes("CMS & SPARE PARTS USAGE"), "CMS sheet title must be CMS & Spare Parts Usage");

      // Sheet 6: Critical Alarms Trend — reconciles exactly with the scored per-inverter totals
      const trWs = wbFleet.getWorksheet("Critical Alarms Trend");
      assert.ok(String(trWs.getCell(1, 1).value).includes("INVERTER CRITICAL ALARMS TREND ANALYSIS"));
      assert.strictEqual(trWs.getCell(4, 1).value, "CONFIRMED CRITICAL FAULTS");
      const trHdr = {};
      for (let c = 1; c <= trWs.columnCount; c++) trHdr[String(trWs.getCell(26, c).value)] = c;
      for (const h of ["Inverter", "Total", "Prior 75d", "Last 15d", "90d Total", "Last 30d", "Trend Direction"]) {
        assert.ok(trHdr[h], `Critical Alarms Trend must have a '${h}' column`);
      }
      const trEpisodes = fleet.export_events.critical_alarms_trend?.episodes || [];
      const scoredByInv = new Map(fleet.inverters.map((i) => [`INV ${String(i.inverter).padStart(2, "0")}`, Number(i.critical_alarms?.total_episodes || 0)]));
      let trSheetSum = 0;
      // ExcelJS omits a cached <v> for a zero formula result; Excel recalculates on load (fullCalcOnLoad)
      const numOf = (c) => {
        const x = c?.value;
        return x && typeof x === "object" && "formula" in x ? Number(x.result ?? 0) : Number(x || 0);
      };
      for (let r = 27; r < 27 + fleet.inverters.length; r++) {
        const label = String(trWs.getCell(r, trHdr.Inverter).value);
        const total = numOf(trWs.getCell(r, trHdr.Total));
        assert.strictEqual(total, scoredByInv.get(label), `${label} trend total must equal its scored Critical Inverter Faults`);
        const p75 = Number(trWs.getCell(r, trHdr["Prior 75d"]).value || 0);
        const l15 = Number(trWs.getCell(r, trHdr["Last 15d"]).value || 0);
        assert.strictEqual(numOf(trWs.getCell(r, trHdr["90d Total"])), p75 + l15, `${label} 90d total must equal Prior 75d + Last 15d`);
        trSheetSum += total;
      }
      assert.strictEqual(trSheetSum, trEpisodes.length, "Trend sheet total must equal the confirmed episode list length");
      assert.strictEqual(numOf(trWs.getCell(5, 1)), trSheetSum, "Trend KPI must equal the per-inverter sum");

      // No unverified or fabricated narrative anywhere in the workbook
      for (const ws of wbFleet.worksheets) {
        ws.eachRow((row) => row.eachCell((cell) => {
          const t = typeof cell.value === "string" ? cell.value : (cell.value?.richText ? cell.value.richText.map((x) => x.text).join("") : "");
          assert.ok(!/Blown DC Fuse|CommBoard|Spare Parts & Budget/i.test(t) || ws.name === "CMS & Spare Parts", `Unverified text '${t.slice(0, 60)}' in ${ws.name}`);
          if (ws.name === "CMS & Spare Parts") assert.ok(!/Fire Incident|Blown DC Fuse/i.test(t), "CMS & Spare Parts must hold usage records only");
        }));
      }

      // Sheet 7: Alarms History — newest date at top, >=5s solar-window richText codes, red bold critical fault font, ZERO empty rows
      const alWs = wbFleet.getWorksheet("Alarms History");
      assert.strictEqual(alWs.getCell(4, 1).value, "LEGEND");
      assert.strictEqual(alWs.getCell(6, 1).value, "Ranking");
      assert.strictEqual(alWs.getCell(7, 1).value, "Total Daytime Alarms");
      assert.strictEqual(alWs.getCell(8, 1).value, "Critical Faults (Raw)");
      assert.strictEqual(alWs.getCell(9, 1).value, "Critical Faults (Confirmed)");
      assert.strictEqual(alWs.getCell(10, 1).value, "Date");
      let prevAlDate = null;
      let foundRedDegrading = false;
      alWs.eachRow((row, rNum) => {
        if (rNum < 11) return;
        const dStr = String(row.getCell(1).value);
        if (prevAlDate) assert.ok(dStr <= prevAlDate, `Alarms History must be newest-first (${dStr} after ${prevAlDate})`);
        prevAlDate = dStr;
        let rowHasAlarm = false;
        row.eachCell((cell, colNum) => {
          if (colNum === 1) return;
          if (cell.value && typeof cell.value === "object" && Array.isArray(cell.value.richText)) {
            rowHasAlarm = true;
            for (const run of cell.value.richText) {
              assert.ok(!/1000H/.test(run.text), `Manual Stop (1000H) must not appear in Alarms History (got ${run.text})`);
              if (run.font?.bold && run.font?.color?.argb === "FF7F1D1D" && /0080H|0020H|0800H/.test(run.text)) {
                foundRedDegrading = true;
              }
            }
          }
        });
        assert.strictEqual(rowHasAlarm, true, `Alarms History row ${rNum} (${dStr}) must not be an empty row`);
      });
      assert.strictEqual(foundRedDegrading, true, "Expected red bold hardware degrading alarm code in Alarms History");
      // Cross-sheet coincidence: sum of Alarms History Row 9 === Executive Summary CRITICAL INVERTER FAULTS KPI
      let alScoredSum = 0;
      for (let c = 2; c <= 6; c++) alScoredSum += Number(alWs.getCell(9, c).value || 0);
      assert.strictEqual(cellVal(execWs.getCell(6, 15)), alScoredSum, "Executive Summary Critical Inverter Faults KPI must equal sum of Alarms History Row 9");

      // Sheet 8: Downtime Analysis — newest date at top, INV 4 15-min simultaneous downtime, live SUM/Hrs formulas, ZERO empty rows
      const dtWs = wbFleet.getWorksheet("Downtime Analysis");
      assert.strictEqual(dtWs.getCell(4, 1).value, "LEGEND");
      assert.strictEqual(dtWs.getCell(6, 1).value, "Ranking");
      assert.strictEqual(dtWs.getCell(7, 1).value, "Total DT (Mins)");
      assert.strictEqual(dtWs.getCell(8, 1).value, "Total DT (Hrs)");
      assert.strictEqual(dtWs.getCell(9, 1).value, "Date");
      assert.strictEqual(dtWs.getCell(9, 7).value, "Daily Total");
      assert.strictEqual(cellVal(dtWs.getCell(7, 5)), 15, "INV 4 (Col E) must report 15.00 mins simultaneous downtime");
      assert.strictEqual(cellVal(dtWs.getCell(8, 5)), 0.25, "INV 4 (Col E) must report 0.25 hrs downtime");
      assert.strictEqual(dtWs.getCell(6, 5).value, 1, "INV 4 must rank #1 for highest downtime");
      assert.strictEqual(dtWs.rowCount, 10, "Downtime Analysis sheet must contain ONLY the 1 non-empty downtime date row (no empty rows)");
      // Cross-sheet coincidence: Fleet Scorecard INV 4 Downtime === Downtime Analysis Col E Row 7
      let inv4UiDt = null;
      for (let r = 9; r <= scEndRow; r++) {
        if (uiWs.getCell(r, 2).value === "INV 04") inv4UiDt = cellVal(uiWs.getCell(r, 19));
      }
      assert.strictEqual(inv4UiDt, 15, "Fleet Scorecard INV 04 Downtime must coincide with Downtime Analysis sheet");

      // 2. Single-inverter visual 5-sheet Passport XLSX with native Excel charts + formula neutralization
      const passBuf = await xlsx.buildSingleInverterPassportXlsx(passport);
      assert.strictEqual(passBuf.slice(0, 2).toString("ascii"), "PK");
      const wbPass = new ExcelJS.Workbook();
      await wbPass.xlsx.load(passBuf);
      assert.strictEqual(wbPass.worksheets.length, 5, "Passport XLSX must have 5 worksheets");
      assert.deepStrictEqual(
        wbPass.worksheets.map((w) => w.name),
        ["Summary", "Trend History", "Nodes (N1-N4)", "Critical Alarms", "PMS & Spare Parts"],
      );
      const passSumWs = wbPass.getWorksheet("Summary");
      assert.ok(String(passSumWs.getCell(1, 1).value).includes("INVERTER ASSET HEALTH INDEX (AHI) ASSESSMENT"), "Summary banner must show AHI ASSESSMENT");
      assert.ok(!String(passSumWs.getCell(1, 1).value).toUpperCase().includes("PASSPORT"), "Summary banner must NOT use PASSPORT");
      assert.strictEqual(passSumWs.getCell(4, 1).value, "OVERALL AHI");
      assert.strictEqual(passSumWs.getCell(4, 3).value, "RISK SCORE");
      assert.strictEqual(passSumWs.getCell(4, 4).value, "ACTIVE NODES");
      const passTrendWs = wbPass.getWorksheet("Trend History");
      assert.ok(passTrendWs.rowCount >= 5, "Trend History sheet must contain header + at least 1 data row");
      assert.strictEqual(passTrendWs.getCell(4, 1).value, "Date");
      assert.strictEqual(passTrendWs.getCell(4, 2).value, "Health %");

      // Verify native OOXML charts (Chart 1 = Historical Health Trend line chart, Chart 2 = Hardware Subsystem bar chart)
      const passZip = await JSZip.loadAsync(passBuf);
      assert.ok(passZip.file("xl/charts/chart1.xml"), "Passport XLSX must embed native Chart 1 (Trend Line Chart)");
      assert.ok(passZip.file("xl/charts/chart2.xml"), "Passport XLSX must embed native Chart 2 (Subsystem Bar Chart)");
      assert.ok(passZip.file("xl/drawings/drawing1.xml"), "Passport XLSX must include drawing1.xml");
      assert.ok(passZip.file("xl/drawings/_rels/drawing1.xml.rels"), "Passport XLSX must include drawing1.xml.rels");
      assert.ok(passZip.file("xl/worksheets/_rels/sheet1.xml.rels"), "Passport XLSX must attach drawing to sheet1.xml.rels");
      const chart1Xml = await passZip.file("xl/charts/chart1.xml").async("string");
      const chart2Xml = await passZip.file("xl/charts/chart2.xml").async("string");
      const drawing1Xml = await passZip.file("xl/drawings/drawing1.xml").async("string");
      const sheet1Xml = await passZip.file("xl/worksheets/sheet1.xml").async("string");
      const ctXml = await passZip.file("[Content_Types].xml").async("string");
      assert.ok(chart1Xml.includes("<c:lineChart>") && chart1Xml.includes("'Trend History'!$A$5:"), "Chart 1 must be a live LineChart linked to Trend History");
      assert.ok(chart2Xml.includes('<c:barDir val="bar"/>') && chart2Xml.includes("'Summary'!$C$"), "Chart 2 must be a horizontal BarChart linked to Summary pillars");
      assert.ok(!drawing1Xml.includes(">-"), "Drawing anchor offsets must be non-negative for strict Excel compliance");
      assert.ok(sheet1Xml.includes("<drawing r:id="), "sheet1.xml must reference the embedded drawing");
      assert.ok(
        ctXml.includes('PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"')
        && ctXml.includes('PartName="/xl/charts/chart2.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"')
        && ctXml.includes('PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"'),
        "Content_Types must declare exact OOXML drawing & drawingml.chart MIME types",
      );

      let foundNeutralized = false;
      wbPass.getWorksheet("PMS & Spare Parts").eachRow((row) => {
        row.eachCell((cell) => {
          if (typeof cell.value === "string" && cell.value.startsWith("'=CMD|")) foundNeutralized = true;
          if (typeof cell.value === "string" && cell.value.startsWith("=CMD|")) assert.fail("Unescaped formula in Passport!");
        });
      });
      assert.strictEqual(foundNeutralized, true, "Expected leading apostrophe formula neutralization on Passport sheet");

      // 3. IGBT Fleet XLSX — verify BOTH live flat API shape AND legacy nested shape populate metrics cleanly
      const igbtBuf = await xlsx.buildIgbtFleetXlsx({
        generated_at_ms: now,
        rolling_window_days: 0,
        nodes: [
          {
            inverter: 1, slave: 1, ip: "192.168.1.101",
            health_score: 64.2, tier: "aging",
            frama_total: 4, thermal_trips: 2, pi_ana_trips: 1,
            temp_pe_now_c: 68.5, imbalance_pct: 5.5, yoy_drift_c: 4.1,
            last_event_motive_name: "MOTIVO_PARO_FRAMA1",
          },
          {
            inverter: 2, slave: 2, inverter_ip: "192.168.1.102",
            health_score: 20, tier: "healthy",
            counts: { frama: 1, thermal: 0, pi_sat: 0 },
            current_state: { temp_c: 55, iac_imbalance_pct: 1.2, temp_delta_yoy_c: 0.4 },
            last_event: { motive_label: "FRAMA1", read_at_ms: now - 3600_000 },
          },
        ],
      }, { plantName: "ADSI Digos Plant" });
      assert.strictEqual(igbtBuf.slice(0, 2).toString("ascii"), "PK");
      const wbIgbt = new ExcelJS.Workbook();
      await wbIgbt.xlsx.load(igbtBuf);
      assert.strictEqual(wbIgbt.worksheets.length, 1);
      const igbtWs = wbIgbt.getWorksheet("IGBT Modules");
      assert.ok(String(igbtWs.getCell(2, 1).value).includes("All History"), "rolling_window_days=0 must label All History");
      assert.strictEqual(igbtWs.getCell(5, 5).value, 4, "Flat API frama_total must map to FRAMA column");
      assert.strictEqual(igbtWs.getCell(5, 8).value, 68.5, "Flat API temp_pe_now_c must map to TempCI column");
      assert.strictEqual(igbtWs.getCell(5, 9).value, 5.5, "Flat API imbalance_pct must map to Iac Imbal column");
      assert.strictEqual(igbtWs.getCell(5, 11).value, "IGBT Phase Overcurrent (FRAMA1)", "Flat API last_event_motive_name must be humanized to English");
      assert.strictEqual(igbtWs.getCell(6, 5).value, 1, "Legacy nested counts.frama fallback must still work");

      // 4. AC Contactor (K1) Fleet XLSX — verify flat API, legacy nested, corrupt Conex filtering, humanized Last Event & INV 19 Out of Service
      const ctBuf = await xlsx.buildContactorFleetXlsx({
        generated_at_ms: now,
        rolling_window_days: 0,
        nodes: [
          {
            inverter: 1, slave: 1, ip: "192.168.1.101",
            health_score: 42.5, tier: "watch",
            stop_count: 3, chatter_count: 2,
            vac_imbalance_pct: 1.89, conex_lifetime: 26511,
            last_event_motive_name: "MOTIVO_PARO_CONTACTOR",
          },
          {
            inverter: 2, slave: 2, inverter_ip: "192.168.1.102",
            health_score: 10, tier: "healthy",
            counts: { contactor: 1, chatter: 0 },
            current_state: { vac_imbalance_pct: 0.9, conexiones_total: 12400 },
            last_event: { motive_label: "CONTACTOR", read_at_ms: now - 7200_000 },
          },
          {
            inverter: 9, slave: 1, ip: "192.168.1.139",
            health_score: 0, tier: "healthy",
            stop_count: 0, chatter_count: 0,
            vac_imbalance_pct: 0.48, conex_lifetime: 1336940583, // corrupt 32-bit glitch
            last_event_motive_name: null,
          },
          {
            inverter: 19, slave: 1, ip: "192.168.1.149",
            health_score: 0, tier: "healthy",
            stop_count: 0, chatter_count: 0,
            vac_imbalance_pct: null, conex_lifetime: null, is_online_now: false,
            last_event_motive_name: null,
          },
        ],
      }, { plantName: "ADSI Digos Plant" });
      assert.strictEqual(ctBuf.slice(0, 2).toString("ascii"), "PK");
      const wbCt = new ExcelJS.Workbook();
      await wbCt.xlsx.load(ctBuf);
      assert.strictEqual(wbCt.worksheets.length, 1);
      const ctWs = wbCt.getWorksheet("AC Contactor (K1)");
      assert.ok(String(ctWs.getCell(2, 1).value).includes("All History"), "rolling_window_days=0 must label All History");
      assert.strictEqual(ctWs.getCell(5, 5).value, 3, "Flat API stop_count must map to K1 Stops column");
      assert.strictEqual(ctWs.getCell(5, 6).value, 2, "Flat API chatter_count must map to Chatter column");
      assert.strictEqual(ctWs.getCell(5, 7).value, 1.89, "Flat API vac_imbalance_pct must map to Vac Imbal column");
      assert.strictEqual(ctWs.getCell(5, 8).value, 26511, "Flat API conex_lifetime must map to Conex Lifetime column");
      assert.strictEqual(ctWs.getCell(5, 9).value, "AC Contactor (K1) Trip", "Flat API last_event_motive_name must be humanized to English");
      assert.strictEqual(ctWs.getCell(6, 8).value, 12400, "Legacy nested conexiones_total fallback must still work");
      assert.strictEqual(ctWs.getCell(7, 8).value, "", "Corrupt >1M conex_lifetime must be filtered to blank");
      assert.strictEqual(ctWs.getCell(8, 3).value, "Out of Service", "Out-of-service INV 19 must not display as Healthy in Contactor report");
      assert.strictEqual(ctWs.getCell(8, 4).value, "", "Out-of-service INV 19 must have blank Health % in Contactor report");
    });

    await test("deleteMaintenanceLog removes entry and restores pre-reset risk score", () => {
      const logs = svc.listMaintenanceLogs(db, 1, 10);
      assert.strictEqual(logs.length, 1);
      const del = svc.deleteMaintenanceLog(db, logs[0].id);
      assert.strictEqual(del.deleted, true);
      const restored = svc.computeFleetInverterHealth(ctx, { windowDays: 90, now });
      const inv1 = restored.inverters.find((i) => i.inverter === 1);
      assert.ok(inv1.critical_alarms.total_episodes >= 3);
    });

    await test("addMaintenanceBatch & updateMaintenanceLog support multi-inverter PMS & CMS edits with performed_date", () => {
      const batch = svc.addMaintenanceBatch(db, [
        {
          inverter: 2, slave: 0, subsystem: "all", record_type: "pms",
          part_code: "PMS-2026-Q4", action_type: "Quarterly PMS (2026-Q4)",
          performed_date: "2026-10-15", performed_by: "O&M", reset_baseline: false,
        },
        {
          inverter: 3, slave: 0, subsystem: "all", record_type: "pms",
          part_code: "PMS-2026-Q4", action_type: "Quarterly PMS (2026-Q4)",
          performed_date: "2026-10-15", performed_by: "O&M", reset_baseline: false,
        },
      ]);
      assert.strictEqual(batch.length, 2);
      const updated = svc.updateMaintenanceLog(db, batch[0].id, {
        performed_date: "2026-10-16",
        notes: "Updated date",
      });
      assert.strictEqual(updated.notes, "Updated date");
      assert.strictEqual(new Date(updated.performed_at_ms + 8 * 3600 * 1000).toISOString().slice(0, 10), "2026-10-16");
      // Input hardening checks: reject invalid calendar date, negative qty, non-integer inverter, and safe default reset_baseline=0
      assert.throws(() => svc.addMaintenanceLog(db, { inverter: 2, action_type: "Test", performed_date: "2026-02-31" }), /Invalid calendar date/);
      assert.throws(() => svc.addMaintenanceLog(db, { inverter: 2, action_type: "Test", qty: -3 }), /Invalid quantity/);
      assert.throws(() => svc.addMaintenanceLog(db, { inverter: 2.5, action_type: "Test" }), /Invalid inverter/);
      const defRst = svc.addMaintenanceLog(db, { inverter: 2, action_type: "Routine check" });
      assert.strictEqual(defRst.reset_baseline, 0, "Omitted reset_baseline must default to 0 (never silently wipe fault history)");
      svc.deleteMaintenanceLog(db, defRst.id);
      svc.deleteMaintenanceLog(db, batch[0].id);
      svc.deleteMaintenanceLog(db, batch[1].id);
    });

    await test("seedHistoricalMaintenanceData imports all 313 spare-part, PMS & PB+Contactor records idempotently and retires the legacy INV 19 fire-incident row", () => {
      // Preserve an existing operator row across seeding
      svc.addMaintenanceLog(db, {
        inverter: 27,
        slave: 0,
        subsystem: "all",
        record_type: "maintenance",
        action_type: "Changed Air Filters",
        performed_by: "Inverter Engineer",
        performed_at_ms: now - 3600_000,
        reset_baseline: false,
      });

      const beforeScore = svc.computeFleetInverterHealth(ctx, { windowDays: 90, now })
        .inverters.find((i) => i.inverter === 1).critical_alarms.total_episodes;

      // A legacy DB may still hold the retired synthetic INV 19 'Fire Incident' status row.
      db.prepare(`
        INSERT INTO inverter_maintenance_log
          (inverter, slave, subsystem, record_type, part_code, qty, action_type, notes, performed_by, performed_at_ms, reset_baseline, created_at_ms, source_key)
        VALUES (19, 0, 'all', 'maintenance', 'INCIDENT-FIRE', NULL, 'Fire Incident — Out of Service (Pending Replacement / Decommissioning)', 'legacy', 'PLANT', ?, 0, ?, 'decomm:inv19:fire')
      `).run(now - 86_400_000, now);

      const first = svc.seedHistoricalMaintenanceData(db);
      assert.strictEqual(first.ok, true);
      assert.strictEqual(first.total, 313);
      assert.strictEqual(first.inserted, 313);
      assert.strictEqual(first.skipped, 0);

      // Re-run must be 100% idempotent
      const second = svc.seedHistoricalMaintenanceData(db);
      assert.strictEqual(second.ok, true);
      assert.strictEqual(second.inserted, 0);
      assert.strictEqual(second.skipped, 313);

      // Total rows = 313 seeded + 1 operator row
      const counts = db.prepare(`SELECT record_type, COUNT(*) AS c FROM inverter_maintenance_log GROUP BY record_type`).all();
      const byType = Object.fromEntries(counts.map((r) => [r.record_type, r.c]));
      assert.strictEqual(byType.spare_part, 98);
      assert.strictEqual(byType.pms, 215);
      assert.strictEqual(byType.maintenance, 1, "Only the operator-logged row remains; no synthetic incident row");

      // INV 19's out-of-service state is reported by the incident registry, never as a CMS usage record
      const decommRow = db.prepare(`SELECT * FROM inverter_maintenance_log WHERE source_key = 'decomm:inv19:fire'`).get();
      assert.strictEqual(decommRow, undefined, "Legacy decomm:inv19:fire row must be retired");
      const unverifiedText = db.prepare(`SELECT COUNT(*) AS c FROM inverter_maintenance_log WHERE notes LIKE '%Blown DC Fuse%' OR action_type LIKE 'Fire Incident%'`).get();
      assert.strictEqual(unverifiedText.c, 0, "No unverified 'Blown DC Fuse' / 'Fire Incident' CMS text may remain");
      const operatorRow = db.prepare(`SELECT COUNT(*) AS c FROM inverter_maintenance_log WHERE inverter = 27 AND action_type = 'Changed Air Filters'`).get();
      assert.strictEqual(operatorRow.c, 1, "Operator-logged rows must be preserved");

      // Verify NO seeded PMS notes ever disclose "Date populated" / "schedule sheet" / "PMS Schedule" / "Uniform Quarterly"
      const badPms = db.prepare(`
        SELECT COUNT(*) AS c FROM inverter_maintenance_log
         WHERE record_type = 'pms'
           AND (notes LIKE '%Date populated%' OR notes LIKE '%schedule sheet%' OR notes LIKE '%PMS Schedule%' OR notes LIKE '%Uniform Quarterly%')
      `).get();
      assert.strictEqual(badPms.c, 0, "Seeded PMS notes must never disclose Date populated or schedule sheet prefixes");

      // Simulate a legacy DB PMS row and verify idempotent seed upgrade cleans it while preserving blank future PMS rows
      db.prepare(`UPDATE inverter_maintenance_log SET notes = 'Date populated (no Q1 2025 schedule sheet) | Uniform Quarterly PMS Checklist: old' WHERE source_key = 'pms:2025-Q1:inv1'`).run();
      const blankFuture = svc.addMaintenanceLog(db, {
        inverter: 1, slave: 0, subsystem: "all", record_type: "pms",
        part_code: "PMS-2027-Q1", action_type: "Quarterly PMS (2027-Q1)",
        notes: "", performed_by: "Inverter Engineer", performed_at_ms: now,
      });
      svc.seedHistoricalMaintenanceData(db);
      const cleanedRow = db.prepare(`SELECT notes FROM inverter_maintenance_log WHERE source_key = 'pms:2025-Q1:inv1'`).get();
      assert.ok(cleanedRow.notes.startsWith("1. LOTO Shutdown"), "Legacy Date populated PMS note must be upgraded to tidy activities");
      assert.ok(!/Date populated|schedule sheet/i.test(cleanedRow.notes));
      const keptBlank = db.prepare(`SELECT notes FROM inverter_maintenance_log WHERE id = ?`).get(blankFuture.id);
      assert.strictEqual(keptBlank.notes, "", "Future PMS with no activities must stay completely blank");
      svc.deleteMaintenanceLog(db, blankFuture.id);

      // Exactly the 4 confirmed newly installed Power Blocks + 4 simultaneous AC Contactor replacements must have reset_baseline = 1
      const resetSeeded = db.prepare(`SELECT source_key FROM inverter_maintenance_log WHERE source_key IS NOT NULL AND reset_baseline != 0 ORDER BY source_key`).all();
      assert.deepStrictEqual(
        resetSeeded.map((r) => r.source_key),
        [
          "ctr-new:inv10:n2", "ctr-new:inv14:n3", "ctr-new:inv14:n4", "ctr-new:inv9:n3",
          "pb-new:inv10:n2",  "pb-new:inv14:n3",  "pb-new:inv14:n4",  "pb-new:inv9:n3",
        ],
      );
      // Verify legacy mistaken pb-new:inv10:n1 does not exist and is automatically retired if present
      assert.strictEqual(db.prepare(`SELECT COUNT(*) AS c FROM inverter_maintenance_log WHERE source_key = 'pb-new:inv10:n1'`).get().c, 0);

      const afterScore = svc.computeFleetInverterHealth(ctx, { windowDays: 90, now })
        .inverters.find((i) => i.inverter === 1).critical_alarms.total_episodes;
      assert.strictEqual(afterScore, beforeScore);

      // Check INV 14 N3/N4 (2026-11-10) and INV 9 N3 / INV 10 N2 (2026-11-11) new Power Blocks + simultaneous AC Contactors
      for (const [invId, sl] of [[14, 3], [14, 4], [9, 3], [10, 2]]) {
        const pb = db.prepare(`SELECT * FROM inverter_maintenance_log WHERE inverter = ? AND slave = ? AND part_code = 'INV-PB'`).get(invId, sl);
        assert.ok(pb, `Expected INV-PB record for INV ${invId} N${sl}`);
        assert.strictEqual(pb.reset_baseline, 1, `Expected reset_baseline=1 for new PB INV ${invId} N${sl}`);
        assert.strictEqual(pb.subsystem, "all", `Expected subsystem='all' for new PB INV ${invId} N${sl}`);
        const ctr = db.prepare(`SELECT * FROM inverter_maintenance_log WHERE inverter = ? AND slave = ? AND part_code = 'INV-CTR-370A'`).get(invId, sl);
        assert.ok(ctr, `Expected simultaneous INV-CTR-370A record for INV ${invId} N${sl}`);
        assert.strictEqual(ctr.reset_baseline, 1, `Expected reset_baseline=1 for new AC Contactor INV ${invId} N${sl}`);
        assert.strictEqual(ctr.subsystem, "ac_switchgear", `Expected subsystem='ac_switchgear' for INV ${invId} N${sl}`);
        assert.strictEqual(ctr.performed_at_ms, pb.performed_at_ms, `AC Contactor replacement must share exact install date with Power Block on INV ${invId} N${sl}`);
      }

      // Check historical_context exposes PMS & spare counts on INV 1
      const inv1 = svc.computeFleetInverterHealth(ctx, { windowDays: 90, now })
        .inverters.find((i) => i.inverter === 1);
      assert.strictEqual(inv1.historical_context.pms_count, 8);
      assert.ok(inv1.historical_context.last_pms_date, "Expected last_pms_date");
      assert.ok(inv1.historical_context.spare_parts_count >= 1, "Expected spare_parts_count >= 1 on INV 1");

      // Check All-Time Fleet export exposes PMS History (2025-Q1 = 2025-02-15) and CMS History cleanly
      const allFleet = svc.computeFleetInverterHealth(ctx, { windowDays: "all", now, includeExportEvents: true });
      const q1Row = allFleet.export_events.pms_matrix.rows.find((r) => r.period === "2025-Q1");
      assert.ok(q1Row, "Expected 2025-Q1 row in pms_matrix");
      assert.strictEqual(q1Row.datesByInv[1], "2025-02-15");
      assert.ok(allFleet.export_events.cms_matrix.dates.length > 0, "Expected CMS dates in cms_matrix");
      assert.strictEqual(allFleet.export_events.maintenance_log.length, 314);
    });

    await test("parseIngeconSerialYear & classifyNodePowerBlock verify old->newer serial replacements", () => {
      assert.strictEqual(svc.parseIngeconSerialYear("400152914R91"), 2014);
      assert.strictEqual(svc.parseIngeconSerialYear("400152915R01"), 2015);
      assert.strictEqual(svc.parseIngeconSerialYear("400152A17R53"), 2017);
      assert.strictEqual(svc.parseIngeconSerialYear("400152A19R01"), 2019);
      assert.strictEqual(svc.parseIngeconSerialYear("400152A26R04"), 2026);

      // Original factory serial -> original
      const orig = svc.classifyNodePowerBlock({
        inverter: 9, slave: 3, liveSerial: "400152A17R53",
      });
      assert.strictEqual(orig.status, "original");
      assert.strictEqual(orig.is_new_power_block, false);

      // Newer foreign serial (2026 > 2017) -> verified_new
      const newer = svc.classifyNodePowerBlock({
        inverter: 9, slave: 3, liveSerial: "400152A26R03",
      });
      assert.strictEqual(newer.status, "verified_new");
      assert.strictEqual(newer.is_new_power_block, true);
      assert.strictEqual(newer.verified_by_serial, true);
      assert.strictEqual(newer.original_year, 2017);
      assert.strictEqual(newer.observed_year, 2026);

      // Relocated module from another inverter (INV 13 N1 -> INV 14 N1) -> relocated
      const reloc = svc.classifyNodePowerBlock({
        inverter: 14, slave: 1, liveSerial: "400152A18R61",
      });
      assert.strictEqual(reloc.status, "relocated");
      assert.strictEqual(reloc.is_new_power_block, false);
      assert.strictEqual(reloc.relocated_from, "INV 13 N1");

      // Logged foreign newer serial in serial_change_log (2019 > 2017) -> verified_new
      const loggedNew = svc.classifyNodePowerBlock({
        inverter: 9, slave: 1,
        serialLogs: [{ old_serial: "400152A19R01", new_serial: "400152A17R51", origin_inverter: null }],
      });
      assert.strictEqual(loggedNew.status, "verified_new");
      assert.strictEqual(loggedNew.verified_by_serial, true);
    });

    await test("backfillInverterHealthHistory respects reset_baseline=1 maintenance logs on/after intervention date", () => {
      // Clear snapshots & seed a baseline reset on INV 1 at -36h (after -2d alarm, before yesterday EOD)
      db.prepare(`DELETE FROM inverter_health_snapshot`).run();
      const resetTs = now - 36 * 3600_000;
      const entry = svc.addMaintenanceLog(db, {
        inverter: 1,
        slave: 0,
        subsystem: "all",
        record_type: "maintenance",
        action_type: "Major Overhaul Baseline Reset",
        performed_by: "Inverter Engineer",
        performed_at_ms: resetTs,
        reset_baseline: true,
      });
      const bf = svc.backfillInverterHealthHistory(ctx, { now, maxDays: 30 });
      assert.ok(bf.rows_inserted > 0, "Expected backfill to write snapshots");
      const snaps = db.prepare(`
        SELECT timestamp_ms, critical_alarm_count, igbt_risk, health_pct
          FROM inverter_health_snapshot
         WHERE inverter = 1
         ORDER BY timestamp_ms ASC
      `).all();
      assert.ok(snaps.length >= 2, "Expected pre-reset and post-reset INV 1 snapshots");
      const preSnap = snaps[0];
      const postSnap = snaps[snaps.length - 1];
      assert.ok(preSnap.critical_alarm_count >= 3, "Pre-reset backfill snapshot must retain historical alarms");
      assert.strictEqual(postSnap.critical_alarm_count, 0, "Post-reset backfill snapshot must exclude pre-reset alarms");
      svc.deleteMaintenanceLog(db, entry.id);
    });

    await test("Fleet XLSX marks Out-of-Service INV 19 cleanly across Fleet Overview, Health Summary & PMS History (2026-Q4 = 100% operating)", async () => {
      const postFireNow = Date.UTC(2026, 11, 11, 4, 0, 0);
      const mockFleet = {
        generated_at_ms: postFireNow,
        window_label: "All History",
        history_coverage: { earliest_date: "2025-02-15", archive_shard_count: 1 },
        summary: {
          total_inverters: 2, active_inverters: 2,
          urgent_count: 0, degraded_count: 0, watch_count: 0, healthy_count: 1, offline_count: 1, decommissioned_count: 0,
          fleet_avg_health_pct: 95.0,
          total_active_stages: 4, total_bays: 8, lost_capacity_kw: 997.6, decommissioned_capacity_kw: 0, legacy_commboard_count: 0,
        },
        inverters: [
          {
            inverter: 1, ip: "192.168.1.101", tier: "healthy", tier_label: "Healthy", health_pct: 95.0, risk_score: 5.0,
            trend: { direction: "stable", delta_7d: 0 },
            pillars: { igbt: { health_pct: 95, tier: "healthy" }, ac_switchgear: { health_pct: 100, tier: "healthy" }, cooling: { health_pct: 100, tier: "healthy" }, capacity_redundancy: { health_pct: 100, tier: "healthy" } },
            nodes: [1, 2, 3, 4].map((s) => ({ slave: s, configured: true, tier: "healthy", health_pct: 95 })),
            critical_alarms: { total_episodes: 0 },
            top_findings: [],
            recommended_actions: [],
            future_proofing: { is_out_of_service: false, is_decommissioned: false, configured_stages: 4, total_bays: 4, lost_capacity_kw: 0, is_legacy_commboard: false },
          },
          {
            inverter: 19, ip: "192.168.1.149", tier: "offline", tier_label: "Out of Service", health_pct: 0, risk_score: 100,
            trend: { direction: "stable", delta_7d: null },
            pillars: { igbt: { health_pct: 0, tier: "offline" }, ac_switchgear: { health_pct: 0, tier: "offline" }, cooling: { health_pct: 0, tier: "offline" }, capacity_redundancy: { health_pct: 0, tier: "offline" } },
            nodes: [1, 2, 3, 4].map((s) => ({ slave: s, configured: false, tier: "offline", health_pct: null })),
            critical_alarms: { total_episodes: 0 },
            top_findings: [{ severity: "urgent", text: "Out of service since 2026-08-07 — fire incident; pending replacement" }],
            recommended_actions: [{ severity: "urgent", action: "Replace inverter unit — fire-damaged and non-operating since 2026-08-07; do not re-energize." }],
            future_proofing: { is_out_of_service: true, out_of_service_since: "2026-08-07", out_of_service_reason: "Fire incident", is_decommissioned: false, configured_stages: 0, total_bays: 4, lost_capacity_kw: 997.6, is_legacy_commboard: false },
          },
        ],
        export_events: {
          daily_matrix: {
            dates: ["2026-08-06", "2026-08-07", "2026-12-11"],
            cells: {
              1: { "2026-08-06": { tier: "healthy", health_pct: 96 }, "2026-08-07": { tier: "healthy", health_pct: 95 }, "2026-12-11": { tier: "healthy", health_pct: 95 } },
              19: { "2026-08-06": { tier: "healthy", health_pct: 92 }, "2026-08-07": { tier: "offline", health_pct: 0 }, "2026-12-11": { tier: "offline", health_pct: 0 } },
            },
            rank_by_inv: { 1: 1, 19: 2 },
          },
          pms_matrix: {
            rows: [
              { period: "2026-Q3", datesByInv: { 1: "2026-07-17", 19: "2026-07-17" } },
              { period: "2026-Q4", datesByInv: { 1: "2026-11-12" } },
            ],
          },
          cms_matrix: { dates: [], cells: {} },
          alarms_daily: { dates: [], cells: {}, total_by_inv: { 1: 0, 19: 0 }, critical_by_inv: { 1: 0, 19: 0 }, rank_by_inv: { 1: 1, 19: 2 } },
          downtime_daily: { dates: [], cells: {}, total_min_by_inv: { 1: 0, 19: 0 }, rank_by_inv: { 1: 1, 19: 2 } },
        },
      };
      const buf = await xlsx.buildFleetInverterHealthXlsx(mockFleet);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf);
      const val = (c) => (c?.value && typeof c.value === "object" && "result" in c.value ? c.value.result : c?.value);

      const wsExec = wb.getWorksheet("Executive Summary");
      assert.strictEqual(wsExec.getCell(6, 5).value, "1 / 2", "Operating units KPI must show 1 / 2");
      assert.strictEqual(wsExec.getCell(6, 8).value, "4 / 8", "Active Power Nodes KPI must show 4 / 8");
      assert.strictEqual(wsExec.getCell(6, 11).value, "0.92 / 1.83 MWac", "Pnominal KPI must compute 0.917 MWac per 4-node unit");
      assert.strictEqual(val(wsExec.getCell(6, 2)), 47.5, "Fleet Health Index must include OOS INV 19 at 0% -> (95+0)/2 = 47.5");
      // Capital Replenishment Scope must NOT double-count OOS INV 19's 4 internal Power Blocks
      let capScope = "";
      wsExec.eachRow((row, rNum) => {
        if (String(row.getCell(14).value || "").includes("CAPITAL REPLENISHMENT SCOPE")) capScope = String(wsExec.getCell(rNum + 1, 14).value || "");
      });
      assert.ok(
        capScope.includes("1 Inverter Unit (INV 19)") && !capScope.includes("4 Replacement Power Block"),
        `Capital Replenishment Scope must not double-count OOS inverter's internal Power Blocks (got: ${capScope})`,
      );

      const wsUi = wb.getWorksheet("Fleet Scorecard");
      assert.strictEqual(wsUi.getCell(8, 2).font?.name, "Aptos", "Workbooks must use Aptos font");
      assert.strictEqual(wsUi.getCell(9, 2).value, "INV 19", "Out-of-service INV 19 must sort to top (#1)");
      assert.strictEqual(wsUi.getCell(9, 4).value, "Out of Service");
      assert.strictEqual(val(wsUi.getCell(9, 5)), "RED FLAG", "OOS INV 19 must be a Red Flag");
      assert.strictEqual(wsUi.getCell(9, 6).value, 0, "INV 19 Health % must be numeric 0 for fleet averages");
      assert.strictEqual(wsUi.getCell(9, 8).value, "0/4");
      assert.strictEqual(wsUi.getCell(9, 13).value?.formula, 'ROUND(VALUE(LEFT(H9,FIND("/",H9)-1))/4*100,1)', "INV 19 Nodes % must emit live formula in Col M");
      assert.strictEqual(wsUi.getCell(9, 13).value?.result ?? 0, 0, "INV 19 Nodes % must be 0");
      assert.strictEqual(wsUi.getCell(9, 17).value, 0, "INV 19 Subsys % (Col Q) must be 0");
      assert.strictEqual(val(wsUi.getCell(11, 6)), 47.5, "Fleet Scorecard avg must include OOS INV 19 at 0%");

      const wsHs = wb.getWorksheet("Health Trend Matrix");
      assert.strictEqual(wsHs.getCell(7, 3).value?.formula, "'Fleet Scorecard'!F9", "Latest Health for INV 19 must link to Fleet Scorecard!F9");
      assert.strictEqual(wsHs.getCell(7, 3).value?.result ?? 0, 0, "Latest Health cached value for INV 19 must be 0");
      assert.strictEqual(val(wsHs.getCell(8, 3)), "Out of Service", "Status Tier for INV 19 must be Out of Service");
      assert.strictEqual(wsHs.getCell(11, 3).value, 0, "2026-12-11 must be numeric 0");
      assert.strictEqual(wsHs.getCell(12, 3).value, 0, "2026-08-07 must be numeric 0");
      assert.strictEqual(wsHs.getCell(13, 3).value, 92, "Pre-fire 2026-08-06 health must remain preserved");

      const wsPms = wb.getWorksheet("PMS Compliance");
      // Row 9 = 2026-Q4 (newest at top), Row 10 = 2026-Q3
      assert.strictEqual(wsPms.getCell(9, 1).value, "2026-Q4");
      assert.strictEqual(wsPms.getCell(9, 3).value, "N/A (OOS)", "2026-Q4 cell for INV 19 must be N/A (OOS)");
      assert.strictEqual(val(wsPms.getCell(9, 4)), 1, "2026-Q4 Fleet % must be 100% (1/1 operating)");
      assert.strictEqual(val(wsPms.getCell(6, 3)), 1, "Total PMS for INV 19 must count only 2026-Q3 (1), NOT N/A (OOS)");
      assert.ok(String(wsPms.getCell(6, 3).value?.formula || "").includes('"20*"'), "Total PMS formula must match YYYY-MM-DD dates only");
    });

    await test("Alarms History subtracts 1000H (1200H->0200H, 1003H->0003H, 1400H->0400H), merges manual-stop continuation, and retains 7FFFH Fatal Error", async () => {
      const env2 = createFixtureEnv();
      try {
        // Test date inside seeded window: 2026-07-13 10:00 Manila (02:00 UTC)
        const base = Date.UTC(2026, 6, 13, 2, 0, 0);
        const ins = env2.db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`);
        // INV 2 N1: 0200H followed immediately by manual stop 1200H -> 1000H -> 1200H (must collapse to ONE 0200H!)
        ins.run(base,            base + 300_000, 2, 1, 0x0200);
        ins.run(base + 300_000,  base + 306_000, 2, 1, 0x1200);
        ins.run(base + 306_000,  base + 315_000, 2, 1, 0x1000);
        ins.run(base + 315_000,  base + 600_000, 2, 1, 0x1200);
        // INV 2 N2: standalone 1003H (must subtract 1000H -> 0003H)
        ins.run(base + 1_200_000, base + 1_230_000, 2, 2, 0x1003);
        // INV 2 N3: standalone 1400H (must subtract 1000H -> 0400H)
        ins.run(base + 1_500_000, base + 1_560_000, 2, 3, 0x1400);
        // INV 2 N4: 7FFFH Fatal Error (must NOT subtract 1000H and must render Red Bold as 7FFFH!)
        ins.run(base + 1_800_000, base + 1_920_000, 2, 4, 0x7FFF);

        const fleet2 = svc.computeFleetInverterHealth(env2.ctx, { windowDays: "all", now: env2.now, includeExportEvents: true });
        const day2 = fleet2.export_events.alarms_daily.cells["2026-07-13"]?.[2] || [];
        const codes = day2.map((e) => `${e.hex}(N${e.unit}):${e.degrading ? "HW" : "OP"}`);
        assert.deepStrictEqual(codes, [
          "0200H(N1):OP",
          "0003H(N2):OP",
          "0400H(N3):OP",
          "7FFFH(N4):HW",
          "0001H(N1):OP",
        ], `Unexpected Alarms History codes for INV 2 on 2026-07-13: ${JSON.stringify(codes)}`);

        // Verify XLSX rendering preserves exact subtracted codes and Red Bold for 7FFFH
        const buf2 = await xlsx.buildFleetInverterHealthXlsx(fleet2);
        const wb2 = new ExcelJS.Workbook();
        await wb2.xlsx.load(buf2);
        const alWs2 = wb2.getWorksheet("Alarms History");
        let foundInv2Cell = null;
        alWs2.eachRow((row, rNum) => {
          if (rNum >= 11 && String(row.getCell(1).value) === "2026-07-13") {
            foundInv2Cell = row.getCell(3).value; // Col 3 = Inv. #2
          }
        });
        assert.ok(foundInv2Cell && Array.isArray(foundInv2Cell.richText), "Expected richText cell for INV 2 on 2026-07-13");
        const fullText = foundInv2Cell.richText.map((r) => r.text).join("");
        assert.ok(!/1000H|1200H|1003H|1400H|6FFFH/.test(fullText), `Must not contain raw 1xxxH or 6FFFH (got: ${fullText})`);
        assert.ok(fullText.includes("- 0200H (N1)"), "Expected 0200H (N1)");
        assert.ok(fullText.includes("- 0003H (N2)"), "Expected 0003H (N2)");
        assert.ok(fullText.includes("- 0400H (N3)"), "Expected 0400H (N3)");
        const fatalRun = foundInv2Cell.richText.find((r) => r.text.includes("7FFFH (N4)"));
        assert.ok(fatalRun && fatalRun.font?.bold && fatalRun.font?.color?.argb === "FF7F1D1D", "7FFFH (N4) must render Red Bold");
      } finally {
        env2.cleanup();
      }
    });

    await test("seedHistoricalMaintenanceData repairs legacy Changed Air Filters row without affecting Power Block resets", () => {
      const env3 = createFixtureEnv();
      try {
        svc.seedHistoricalMaintenanceData(env3.db);
        const tsBase = env3.now - 10 * 86_400_000;
        const insM = env3.db.prepare(`
          INSERT INTO inverter_maintenance_log
            (inverter, slave, subsystem, action_type, notes, performed_by, performed_at_ms, reset_baseline, record_type, created_at_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const rAir = insM.run(27, 0, "all", "Changed Air Filters", "Changed Air Filters", "ENG_TEST", tsBase, 1, "maintenance", tsBase);
        const rPb = insM.run(14, 2, "all", "Replaced Power Block N2", "Installed new Power Block", "ENG_TEST", tsBase, 1, "spare_part", tsBase);

        svc.seedHistoricalMaintenanceData(env3.db);

        const airAfter = env3.db.prepare("SELECT subsystem, reset_baseline FROM inverter_maintenance_log WHERE id = ?").get(rAir.lastInsertRowid);
        const pbAfter = env3.db.prepare("SELECT subsystem, reset_baseline FROM inverter_maintenance_log WHERE id = ?").get(rPb.lastInsertRowid);
        assert.strictEqual(airAfter.subsystem, "cooling", "Legacy Changed Air Filters must repair to subsystem='cooling'");
        assert.strictEqual(airAfter.reset_baseline, 0, "Legacy Changed Air Filters must repair to reset_baseline=0");
        assert.strictEqual(pbAfter.subsystem, "all", "Replaced Power Block subsystem='all' must remain untouched");
        assert.strictEqual(pbAfter.reset_baseline, 1, "Replaced Power Block reset_baseline=1 must remain untouched");
      } finally {
        env3.cleanup();
      }
    });

    await test("computeFleetInverterHealth exposes traffic_light, five_yr_outlook, and reconciled critical_alarms_trend; async backfill matches sync", async () => {
      const env4 = createFixtureEnv();
      try {
        svc.invalidateInverterHealthCache(env4.db);
        const fleet = svc.computeFleetInverterHealth(env4.ctx, { windowDays: "all", now: env4.now });
        const tl = fleet.summary?.traffic_light;
        assert.ok(tl, "Expected summary.traffic_light");
        const tlCount = (tl.green_units?.length || 0) + (tl.yellow_units?.length || 0) + (tl.red_units?.length || 0);
        assert.strictEqual(tlCount, fleet.inverters.length, "Traffic-light buckets must sum to total fleet units");

        for (const inv of fleet.inverters) {
          assert.ok(["GREEN", "YELLOW ALERT", "RED FLAG"].includes(inv.alert_tier), `Invalid alert_tier on INV ${inv.inverter}: ${inv.alert_tier}`);
          assert.ok(typeof inv.five_yr_outlook === "string" && inv.five_yr_outlook.length > 0, `Expected five_yr_outlook on INV ${inv.inverter}`);
        }

        const trend = fleet.critical_alarms_trend;
        assert.ok(trend && Array.isArray(trend.months) && trend.months.length > 0, "Expected critical_alarms_trend.months");
        assert.ok(Array.isArray(trend.by_inverter) && trend.by_inverter.length === fleet.inverters.length, "by_inverter must cover all inverters");
        assert.ok(Array.isArray(trend.by_fault_mode), "Expected by_fault_mode array");
        assert.strictEqual(typeof trend.fleet_prior_75d, "number");
        assert.strictEqual(typeof trend.fleet_last_15d, "number");

        const sumInvTrend = trend.by_inverter.reduce((acc, r) => acc + Number(r.total || 0), 0);
        const sumInvEpisodes = fleet.inverters.reduce((acc, inv) => acc + Number(inv.critical_alarms?.total_episodes || 0), 0);
        assert.strictEqual(trend.fleet_total, sumInvTrend, "trend.fleet_total must equal sum of by_inverter totals");
        assert.strictEqual(trend.fleet_total, sumInvEpisodes, "trend.fleet_total must reconcile with per-inverter critical_alarms.total_episodes");

        // Compare sync vs async backfill output
        env4.db.exec("DELETE FROM inverter_health_snapshot");
        const syncRes = svc.backfillInverterHealthHistory(env4.ctx, { now: env4.now, maxDays: 30 });
        const syncRows = env4.db.prepare("SELECT timestamp_ms, inverter, health_pct, risk_score, tier FROM inverter_health_snapshot ORDER BY timestamp_ms, inverter").all();

        env4.db.exec("DELETE FROM inverter_health_snapshot");
        const asyncRes = await svc.backfillInverterHealthHistoryAsync(env4.ctx, { now: env4.now, maxDays: 30 });
        const asyncRows = env4.db.prepare("SELECT timestamp_ms, inverter, health_pct, risk_score, tier FROM inverter_health_snapshot ORDER BY timestamp_ms, inverter").all();

        assert.strictEqual(asyncRes.days_backfilled, syncRes.days_backfilled, "Async backfill days_backfilled must match sync");
        assert.strictEqual(asyncRes.rows_inserted, syncRes.rows_inserted, "Async backfill rows_inserted must match sync");
        assert.deepStrictEqual(asyncRows, syncRows, "Async backfill persisted rows must match sync backfill rows");

        // Verify live assessment (no explicit opts.now) strictly excludes running today rows and anchors to yesterday
        svc.invalidateInverterHealthCache(env4.db);
        const nowReal = Date.now();
        const manilaYest = new Date(nowReal + 8 * 3600_000 - 86_400_000).toISOString().slice(0, 10);
        const manilaToday = new Date(nowReal + 8 * 3600_000).toISOString().slice(0, 10);
        // Fast-trip <5s 0x0080 yesterday (must stay in BOTH Raw & Confirmed so Raw >= Confirmed)
        const yestNoonMs = Date.parse(`${manilaYest}T04:00:00Z`);
        env4.db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
          yestNoonMs, yestNoonMs + 1_500, 3, 1, 0x0080,
        );
        env4.db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, ?, ?, ?)`).run(
          nowReal - 60_000, null, 2, 1, 0x0080,
        );
        env4.db.prepare(`INSERT OR REPLACE INTO daily_report (date, inverter, availability_pct, expected_nodes, energy_kwh) VALUES (?, ?, ?, ?, ?)`).run(
          manilaToday, 2, 50.0, 4, 100.0,
        );
        // Non-K1 0x0240 under motparo=24 and after-sunset motparo=24 must be excluded from daytime K1 contactor stops
        const afterSunsetMs = Date.parse(`${manilaYest}T09:42:00Z`); // 17:42 PHT
        env4.db.prepare(`
          INSERT INTO inverter_stop_reasons (inverter_ip, slave, motparo, alarma, event_at_ms, read_at_ms)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run("192.168.1.104", 1, 24, 0x0240, yestNoonMs, yestNoonMs);
        env4.db.prepare(`
          INSERT INTO inverter_stop_reasons (inverter_ip, slave, motparo, alarma, event_at_ms, read_at_ms)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run("192.168.1.104", 2, 24, 0x0100, afterSunsetMs, afterSunsetMs);

        const liveRes = svc.computeFleetInverterHealth(env4.ctx, { windowDays: "all", includeExportEvents: true });
        assert.strictEqual(liveRes.as_of_date, manilaYest, "Live assessment as_of_date must be last completed Manila day (yesterday)");
        const liveInv2 = liveRes.inverters.find((i) => i.inverter === 2);
        assert.strictEqual(liveInv2.critical_alarms.live_mask, 0, "Running today's alarm must NOT be included in last-full-day live assessment");
        const liveInv4 = liveRes.inverters.find((i) => i.inverter === 4);
        assert.ok(!liveInv4.top_findings.some((f) => /AC Contactor \(K1\) Trip/i.test(f.text)), "0x0240 & after-17:30 dusk stops must be excluded from K1 trips");
        // Verify Raw >= Confirmed invariant for all inverters in alarms_daily
        const alRaw = liveRes.export_events?.alarms_daily?.critical_by_inv || {};
        const alTot = liveRes.export_events?.alarms_daily?.total_by_inv || {};
        for (const invObj of liveRes.inverters) {
          const n = invObj.inverter;
          const conf = Number(invObj.critical_alarms?.total_episodes || 0);
          assert.ok((alRaw[n] || 0) >= conf, `INV ${n}: Critical Faults Raw (${alRaw[n]}) must be >= Confirmed (${conf})`);
          assert.ok((alTot[n] || 0) >= (alRaw[n] || 0), `INV ${n}: Total Alarms (${alTot[n]}) must be >= Raw (${alRaw[n]})`);
        }
        const hsDates = liveRes.export_events?.daily_matrix?.dates || [];
        assert.ok(hsDates.length > 0 && hsDates.every((d) => d <= manilaYest), `Health Trend Matrix dates must not include running today (${manilaToday}); max=${hsDates[hsDates.length - 1]}`);

        // Export XLSX and confirm Sheet 1 Header & Sheet 6 footnote use as_of_date (yesterday)
        const liveBuf = await xlsx.buildFleetInverterHealthXlsx(liveRes, { plantName: "ADSI TEST" });
        const wbLive = new ExcelJS.Workbook();
        await wbLive.xlsx.load(liveBuf);
        const execS = wbLive.getWorksheet("Executive Summary");
        assert.strictEqual(execS.getCell(30, 8).value, "Critical Faults\n(All-Time)");
        assert.ok(String(execS.getCell(7, 15).value || "").includes("All-Time Confirmed"));
        const trS = wbLive.getWorksheet("Critical Alarms Trend");
        const footCell = trS.getCell(trS.lastRow.number, 1).value;
        assert.ok(String(footCell || "").includes(`through ${manilaYest}.`), `Sheet 6 footnote must end at ${manilaYest}, got: ${footCell}`);
      } finally {
        env4.cleanup();
      }
    });

    await test("v5c K1 Contactor and Power Block replacements (even reset_baseline=0) reset per-subsystem alarms & stops in live and backfill", () => {
      const env5 = createFixtureEnv();
      try {
        const tNow = Date.UTC(2026, 11, 20, 4, 0, 0); // 12:00 PHT
        const tPre = tNow - 10 * 86_400_000;
        const tK1Replace = tNow - 5 * 86_400_000;
        const tPbReplace = tNow - 4 * 86_400_000;

        // INV 1 N1: pre-replacement AC/K1 (0x0100) + IGBT (0x0080) alarms
        env5.db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, 1, 1, ?)`).run(tPre, tPre + 60_000, 0x0100);
        env5.db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, 1, 1, ?)`).run(tPre + 3600_000, tPre + 3660_000, 0x0080);
        // INV 1 N1: K1 replacement with reset_baseline=0 -> resets ac_switchgear ONLY
        svc.addMaintenanceLog(env5.db, {
          inverter: 1,
          slave: 1,
          subsystem: "ac_switchgear",
          record_type: "spare_part",
          part_code: "INV-CTR-370A",
          action_type: "Replaced AC Contactor (K1)",
          performed_by: "O&M",
          performed_at_ms: tK1Replace,
          reset_baseline: false,
        });

        // INV 2 N1: pre-replacement IGBT (0x0080) alarm + Power Block replacement with reset_baseline=0 -> resets igbt
        env5.db.prepare(`INSERT INTO alarms (ts, cleared_ts, inverter, unit, alarm_value) VALUES (?, ?, 2, 1, ?)`).run(tPre, tPre + 60_000, 0x0080);
        svc.addMaintenanceLog(env5.db, {
          inverter: 2,
          slave: 1,
          subsystem: "igbt",
          record_type: "spare_part",
          part_code: "INV-PB",
          action_type: "Installed New Power Block",
          performed_by: "O&M",
          performed_at_ms: tPbReplace,
          reset_baseline: false,
        });

        // Daily reports so backfill runs across pre- & post-replacement dates
        const dPre = new Date(tPre + 8 * 3600_000).toISOString().slice(0, 10);
        const dPost = new Date(tNow - 1 * 86_400_000 + 8 * 3600_000).toISOString().slice(0, 10);
        for (const invId of [1, 2]) {
          for (const d of [dPre, dPost]) {
            env5.db.prepare(`
              INSERT OR REPLACE INTO daily_report (date, inverter, availability_pct, expected_nodes, energy_kwh)
              VALUES (?, ?, 100.0, 4, 1000.0)
            `).run(d, invId);
          }
        }

        const live = svc.computeFleetInverterHealth(env5.ctx, { windowDays: "all", now: tNow, force: true });
        const inv1 = live.inverters.find((i) => i.inverter === 1);
        const inv2 = live.inverters.find((i) => i.inverter === 2);
        assert.strictEqual(inv1.pillars.ac_switchgear.health_pct, 100, "K1 replacement (reset_baseline=0) must clear pre-replacement 0x0100 alarm");
        assert.ok(inv1.pillars.igbt.health_pct < 100, "K1 replacement must NOT clear pre-replacement IGBT 0x0080 alarm");
        assert.strictEqual(inv2.pillars.igbt.health_pct, 100, "Power Block replacement (reset_baseline=0) must clear pre-replacement IGBT 0x0080 alarm");

        // Verify backfill also respects reset_baseline=0 replacements
        const bf = svc.backfillInverterHealthHistory(env5.ctx, { now: tNow, maxDays: 30 });
        assert.ok(bf.rows_inserted > 0);
        const inv2Snaps = env5.db.prepare(`
          SELECT critical_alarm_count, igbt_risk FROM inverter_health_snapshot WHERE inverter = 2 ORDER BY timestamp_ms ASC
        `).all();
        assert.ok(inv2Snaps.length >= 2);
        assert.strictEqual(inv2Snaps[inv2Snaps.length - 1].critical_alarm_count, 0, "Backfill post-PB-replacement must exclude pre-replacement IGBT alarm");
      } finally {
        env5.cleanup();
      }
    });
  } finally {
    env.cleanup();
  }

  console.log(`\n[inverterHealthService.test.js] ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
