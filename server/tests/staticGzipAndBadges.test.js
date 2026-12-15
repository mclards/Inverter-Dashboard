"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");
const ExcelJS = require("exceljs");

const ih = require("../inverterHealth");
const ihService = require("../inverterHealthService");
const ihXlsx = require("../inverterHealthXlsx");

function test(name, fn) {
  try {
    const out = fn();
    if (out && typeof out.then === "function") {
      return out.then(
        () => console.log(`  PASS: ${name}`),
        (err) => {
          console.error(`  FAIL: ${name}:`, err && err.stack ? err.stack : err);
          process.exitCode = 1;
        },
      );
    }
    console.log(`  PASS: ${name}`);
  } catch (err) {
    console.error(`  FAIL: ${name}:`, err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
  return Promise.resolve();
}

async function run() {
  console.log("[staticGzipAndBadges.test]");

  await test("server/index.js and backend/services/index.js wire gzip static compression, smart caching, and /api/inverter-health/badges", () => {
    for (const rel of ["server/index.js", "backend/services/index.js"]) {
      const src = fs.readFileSync(path.join(__dirname, "../..", rel), "utf8");
      assert.ok(src.includes("createCompressedStaticMiddleware"), `${rel} missing createCompressedStaticMiddleware`);
      assert.ok(src.includes("max-age=31536000, immutable"), `${rel} missing immutable cache header for versioned/vendor assets`);
      assert.ok(src.includes("no-store, no-cache, must-revalidate, proxy-revalidate"), `${rel} missing no-store for HTML`);
      assert.ok(src.includes('app.get("/api/inverter-health/badges"'), `${rel} missing /api/inverter-health/badges route`);
    }
  });

  await test("public/index.html and frontend/public/index.html defer large vendor scripts and tidy filter summary toolbar", () => {
    for (const rel of ["public/index.html", "frontend/public/index.html"]) {
      const html = fs.readFileSync(path.join(__dirname, "../..", rel), "utf8");
      assert.ok(html.includes('defer src="/vendor/chart.umd.min.js"'), `${rel} chart.umd.min.js should use defer`);
      assert.ok(html.includes('defer src="js/jsmpeg.min.js"'), `${rel} jsmpeg.min.js should use defer`);
      assert.ok(html.includes('defer src="/vendor/hls.min.js"'), `${rel} hls.min.js should use defer`);
      assert.ok(html.includes('id="invHealthToolbarSummary"'), `${rel} missing invHealthToolbarSummary`);
    }
  });

  await test("getInverterHealthBadgesFast returns fast snapshot badges without any archive scan", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE inverter_health_snapshot (
        timestamp_ms INTEGER NOT NULL,
        inverter INTEGER NOT NULL,
        health_pct REAL,
        tier TEXT,
        risk_score REAL,
        igbt_risk REAL,
        ac_risk REAL,
        cooling_risk REAL,
        dc_risk REAL,
        control_risk REAL,
        capacity_risk REAL,
        active_stages INTEGER,
        critical_alarm_count INTEGER,
        peer_temp_delta_c REAL,
        thermal_derate_min INTEGER,
        zmin_kohm REAL,
        peer_yield_pct REAL,
        PRIMARY KEY (timestamp_ms, inverter)
      );
    `);
    const ts = Date.now() - 60_000;
    db.prepare(`INSERT INTO inverter_health_snapshot (timestamp_ms, inverter, health_pct, tier) VALUES (?, ?, ?, ?)`).run(ts, 19, 0, "offline");
    db.prepare(`INSERT INTO inverter_health_snapshot (timestamp_ms, inverter, health_pct, tier) VALUES (?, ?, ?, ?)`).run(ts, 27, 49.0, "aging");
    db.prepare(`INSERT INTO inverter_health_snapshot (timestamp_ms, inverter, health_pct, tier) VALUES (?, ?, ?, ?)`).run(ts, 14, 67.9, "watch");

    const ctx = {
      db,
      totalInverters: 27,
      loadIpConfigFromDb: () => ({
        inverters: { 14: "192.168.1.114", 19: "192.168.1.149", 27: "192.168.1.127" },
        units: { 14: [1, 2, 3, 4], 19: [], 27: [1, 4] },
      }),
      queryAlarmsRangeArchiveAware: () => { throw new Error("Archive scan must NOT be called"); },
      queryStopReasonsRangeArchiveAware: () => { throw new Error("Stop archive scan must NOT be called"); },
    };

    const t0 = Date.now();
    const res = ihService.getInverterHealthBadgesFast(ctx);
    const dt = Date.now() - t0;
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.source, "snapshot");
    assert.ok(dt < 250, `Expected <250ms, took ${dt}ms`);
    const inv19 = res.inverters.find((i) => i.inverter === 19);
    const inv27 = res.inverters.find((i) => i.inverter === 27);
    assert.strictEqual(inv19.future_proofing.is_out_of_service, true);
    assert.strictEqual(inv27.tier, "aging");
    assert.strictEqual(inv27.health_pct, 49.0);
    db.close();
  });

  await test("Executive Summary XLSX suppresses >15d fault-free troubleshooting commands", async () => {
    const now = Date.UTC(2026, 11, 15, 4, 0, 0);
    const inv27 = {
      inverter: 27,
      ip: "192.168.1.127",
      health_pct: 49.0,
      risk_score: 51.0,
      tier: "aging",
      tier_label: "Degraded",
      priority_score: 51.0,
      trend: { delta_7d: 0, direction: "stable", prev_health_pct_7d: 49.0 },
      pillars: {
        igbt: { risk: 45, health_pct: 55, tier: "watch", tier_label: "Watch" },
        ac_switchgear: { risk: 18, health_pct: 82, tier: "healthy", tier_label: "Healthy" },
        cooling: { risk: 12, health_pct: 88, tier: "healthy", tier_label: "Healthy", metrics: {} },
        capacity_redundancy: { risk: 50, health_pct: 50, tier: "aging", tier_label: "Degraded" },
      },
      nodes: [1, 4].map((s) => ({ slave: s, configured: true, online: true, tier: "watch", health_pct: 60 })),
      critical_alarms: {
        total_episodes: 8,
        live_mask: 0,
        live_labels: [],
        breakdown: [
          { code: 0x0100, hex: "0x0100", label: "AC Protection Fault", episodes: 2, nodes: [1], days_since: 29, recency_band: "monitoring", live_active: false, action: "Check AC breakers and surge arresters." },
        ],
      },
      top_findings: [
        { severity: "degraded", pillar: "capacity_redundancy", text: "2/4 active nodes (2 Power Blocks missing · -499 kW max)", recency_band: null },
        { severity: "watch", pillar: "igbt", text: "N4 Fatal Error (0x7FFF ×1) (29d fault-free · monitoring)", recency_band: "monitoring", days_since: 29 },
      ],
      recommended_actions: [
        { severity: "degraded", pillar: "capacity_redundancy", action: "Install 2 replacement Power Blocks to restore full 4-node capacity." },
      ],
      future_proofing: {
        is_out_of_service: false, configured_stages: 2, total_bays: 4,
        lost_capacity_kw: 498.8, at_risk_capacity_kw: 0, spares_suggested: ["Power Block (249 kW max)"],
      },
    };
    const fleet = {
      ok: true,
      generated_at_ms: now,
      window_days: null,
      inverters: [inv27],
      summary: {
        fleet_avg_health_pct: 49.0,
        active_fleet_avg_health_pct: 49.0,
        urgent_count: 0, degraded_count: 1, watch_count: 0, healthy_count: 0, offline_count: 0, decommissioned_count: 0,
        total_active_stages: 2, total_bays: 4, lost_capacity_kw: 498.8, at_risk_capacity_kw: 0,
        pillar_averages: { capacity_redundancy: 50.0, igbt: 55.0, ac_switchgear: 82.0, cooling: 88.0 },
      },
      history_coverage: { earliest_date: "2025-02-15", archive_shard_count: 7 },
      maintenance_records: [],
      critical_alarms_trend: { months: [], inverters: [], summary: {} },
    };

    const buf = await ihXlsx.buildFleetInverterHealthXlsx(fleet, { plantName: "ADSI Solar Plant" });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const wsExec = wb.getWorksheet("Executive Summary");
    assert.ok(wsExec, "Executive Summary worksheet missing");
    let execText = "";
    wsExec.eachRow((row) => {
      const invCell = String(row.getCell(3).value || "");
      if (invCell === "INV 27") {
        execText = `${row.getCell(10).value || ""} || ${row.getCell(14).value || ""}`;
      }
    });
    assert.ok(/with no recurrence for 29 days/i.test(execText), `Expected 29-day no-recurrence sentence on Executive Summary, got: ${execText}`);
    assert.ok(!execText.includes("Fault check"), `Must NOT append stale Fault check for 29d-old fault, got: ${execText}`);
    assert.ok(!execText.includes("Fatal Error (7FFFH) locks out"), `Must NOT include stale lockout action, got: ${execText}`);

    const wsSc = wb.getWorksheet("Fleet Scorecard");
    assert.ok(wsSc, "Fleet Scorecard worksheet missing");
    let scText = "";
    wsSc.eachRow((row) => {
      const invCell = String(row.getCell(2).value || "");
      if (invCell === "INV 27") {
        scText = `${row.getCell(22).value || ""} || ${row.getCell(23).value || ""}`;
      }
    });
    assert.ok(/none in the last 15 days/i.test(scText), `Expected 15-day zero-recurrence sentence on Fleet Scorecard, got: ${scText}`);
    assert.ok(!scText.includes("Fault check"), `Must NOT append stale Fault check on Fleet Scorecard, got: ${scText}`);
  });
}

run();
