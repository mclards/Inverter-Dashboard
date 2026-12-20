"use strict";

/**
 * Calibration Drift Triage, Linear Scale Calculator & Expanded Thermal Bit tests.
 */

const assert = require("assert");
const {
  decodePowerReductionBits,
  computeLinearScaleTarget,
  analyzeCalibrationDrift,
} = require("../calibrationDriftTriage");
const inverterHealth = require("../inverterHealth");

function test(name, fn) {
  try {
    fn();
    console.log(`  PASS ${name}`);
  } catch (err) {
    console.error(`  FAIL ${name}`);
    console.error(err.stack || err);
    process.exitCode = 1;
  }
}

function run() {
  test("computeLinearScaleTarget: computes rounded scale factor and delta %", () => {
    const res = computeLinearScaleTarget({
      currentFactor: 1115,
      liveValue: 203.0,
      meterValue: 207.0,
      maxDeltaPct: 50,
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.target_factor, 1137);
    assert.strictEqual(res.delta, 22);
    assert.strictEqual(res.exceeds_range_guard, false);
    assert.strictEqual(res.unchanged, false);
  });

  test("computeLinearScaleTarget: flags >50% range guard and rejects invalid inputs", () => {
    const big = computeLinearScaleTarget({
      currentFactor: 1000,
      liveValue: 100,
      meterValue: 180,
      maxDeltaPct: 50,
    });
    assert.strictEqual(big.ok, true);
    assert.strictEqual(big.exceeds_range_guard, true);

    const bad = computeLinearScaleTarget({ currentFactor: 1000, liveValue: 0, meterValue: 207 });
    assert.strictEqual(bad.ok, false);
  });

  test("decodePowerReductionBits: decodes heatsink, board temp, fans, and P-vs-V flags", () => {
    const tags = decodePowerReductionBits(0x0020 | 0x0080 | 0x0400 | 0x0040);
    assert.deepStrictEqual(tags, ["Heatsink Temp", "P-vs-V", "Board Temp", "Fans"]);
  });

  test("analyzeCalibrationDrift: flags cabinet Vac outlier, early 400A clip, Iac spread, Q-V, DC eff, thermal & empty units", () => {
    const now = 1_780_000_000_000;
    const ipConfig = {
      inverters: {
        1: "192.168.1.101",
        14: "192.168.1.114",
        19: "192.168.1.149",
        27: "192.168.1.127",
      },
      units: {
        1: [1, 2, 3],
        14: [1, 2],
        19: [],
        27: [1, 4],
      },
    };

    const liveData = {
      // INV 1: N1 & N2 healthy ~204 V; N3 drifted +4.6 V vs cabinet median
      "1_1": { online: 1, ts: now - 5000, pac: 170000, pdc: 175000, vac1: 204, vac2: 204, vac3: 204, iac1: 277, iac2: 278, iac3: 276, qac_var: 0, cosphi: 1.0, temp_c: 55, tempint_c: 48, power_reduction_bits: 0 },
      "1_2": { online: 1, ts: now - 5000, pac: 170000, pdc: 175000, vac1: 204, vac2: 204, vac3: 204, iac1: 277, iac2: 277, iac3: 277, qac_var: 0, cosphi: 1.0, temp_c: 56, tempint_c: 48, power_reduction_bits: 0 },
      "1_3": { online: 1, ts: now - 5000, pac: 170000, pdc: 175000, vac1: 209, vac2: 209, vac3: 208, iac1: 277, iac2: 276, iac3: 278, qac_var: 0, cosphi: 1.0, temp_c: 56, tempint_c: 48, power_reduction_bits: 0 },
      // INV 14 N1: 6.1% Iac spread + Board Temp derating bit 0x80 + RedPotencia 12%
      "14_1": { online: 1, ts: now - 5000, pac: 227000, pdc: 233000, vac1: 203, vac2: 203, vac3: 202, iac1: 387, iac2: 381, iac3: 364, qac_var: 0, cosphi: 1.0, temp_c: 70, tempint_c: 76, power_reduction_bits: 0x0081, power_reduction_pct: 12 },
      // INV 14 N2: offline live -> falls back to recent5MinRows (Q-V drift + implausible DC efficiency)
      "14_2": { online: 0, ts: now - 5000, pac: 0 },
    };

    const recent5MinRows = [
      {
        inverter_ip: "192.168.1.114", slave: 2, date_local: "2026-08-25", slot_index: 160, ts_ms: now - 3600_000,
        pac_w: 180000, pdc_w: 178000, vac1_v: 203, vac2_v: 202, vac3_v: 203,
        iac1_a: 295, iac2_a: 294, iac3_a: 296, qac_var_avg: -18000, cosphi: 0.98,
        temp_c: 64, tempint_c_avg: 52, power_reduction_bits_last: 0, power_reduction_pct_last: 0,
      },
      // INV 27 N1: early 400A clipping (389.5 / 390.0 / 400.0)
      {
        inverter_ip: "192.168.1.127", slave: 1, date_local: "2026-08-25", slot_index: 160, ts_ms: now - 3600_000,
        pac_w: 239100, pdc_w: 245000, vac1_v: 206, vac2_v: 205, vac3_v: 206,
        iac1_a: 389.5, iac2_a: 390.0, iac3_a: 400.0, qac_var_avg: 0, cosphi: 1.0,
        temp_c: 73, tempint_c_avg: 55, power_reduction_bits_last: 0x0021, power_reduction_pct_last: 4,
      },
      // INV 27 N4: no recent data? omit -> should appear as no_data
    ];

    const res = analyzeCalibrationDrift({ ipConfig, liveData, recent5MinRows, nowMs: now });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.summary.total_nodes, 7); // 3 + 2 + 0 (INV 19 excluded) + 2
    assert.strictEqual(res.summary.early_clip_count, 1);
    assert.strictEqual(res.nodes.some((n) => n.inverter === 19), false);

    const byKey = new Map(res.nodes.map((n) => [`${n.inverter}_${n.slave}`, n]));
    assert.strictEqual(byKey.get("1_1").priority, "ok");
    assert.strictEqual(byKey.get("1_2").priority, "ok");
    assert.strictEqual(byKey.get("1_3").vac_status, "priority");
    assert.strictEqual(byKey.get("1_3").priority, "priority");

    const inv14n1 = byKey.get("14_1");
    assert.strictEqual(inv14n1.source, "live");
    assert.strictEqual(inv14n1.iac_status, "priority");
    assert.strictEqual(inv14n1.thermal_status, "priority");
    assert.strictEqual(inv14n1.power_reduction_pct, 12);

    const inv14n2 = byKey.get("14_2");
    assert.strictEqual(inv14n2.source, "db_5min");
    assert.strictEqual(inv14n2.reactive_status, "priority");
    assert.strictEqual(inv14n2.dc_status, "priority");

    const inv27n1 = byKey.get("27_1");
    assert.strictEqual(inv27n1.early_clip_risk, true);
    assert.strictEqual(inv27n1.iac_status, "priority");

    assert.strictEqual(byKey.get("27_4").priority, "no_data");
  });

  test("inverterHealth: treats PWR_RED_BIT_HIGH_TEMP_BOARD (0x80) and PWR_RED_BIT_FANS (0x400) as true thermal derating", () => {
    assert.strictEqual(inverterHealth.PWR_RED_BIT_HIGH_TEMP_BOARD, 0x80);
    assert.strictEqual(inverterHealth.PWR_RED_BIT_FANS, 0x0400);

    const peers = inverterHealth.computeFleetPeerMetrics([
      {
        inverter_ip: "192.168.1.101", slave: 1, date_local: "2026-08-25", slot_index: 150, ts_ms: 1787630400000,
        pac_w: 225000, pdc_w: 230000, iac1_a: 360, iac2_a: 360, iac3_a: 360, vac1_v: 205, vac2_v: 205, vac3_v: 205,
        temp_c: 65, tempint_c_avg: 74, power_reduction_bits_last: 0x0081,
      },
      {
        inverter_ip: "192.168.1.101", slave: 2, date_local: "2026-08-25", slot_index: 150, ts_ms: 1787630400000,
        pac_w: 225000, pdc_w: 230000, iac1_a: 360, iac2_a: 360, iac3_a: 360, vac1_v: 205, vac2_v: 205, vac3_v: 205,
        temp_c: 65, tempint_c_avg: 50, power_reduction_bits_last: 0x0401,
      },
    ]);
    assert.strictEqual(peers.get("192.168.1.101|1").thermal_derate_slots, 1);
    assert.strictEqual(peers.get("192.168.1.101|2").thermal_derate_slots, 1);
  });
}

run();
