"use strict";

/**
 * Unit Tests: Whole-Inverter Health Scoring Core (`server/inverterHealth.js`)
 *
 * Covers:
 *  - Complete 16-bit alarm partition (11 critical/fault bits vs 5 excluded non-critical bits)
 *  - Complete 31-code stop-reason motive partition (22 critical vs 9 excluded non-critical)
 *  - Comm-glitch rejection (>8 bits set), 15-min per-bit flap dedup, live alarm retention
 *  - Day-1 peer-relative telemetry analytics (heatsink delta-T, cabinet TempINT,
 *    open NTC sensor, silent thermal derating bit 5, Zpos/Zneg & VpvP/VpvN,
 *    non-curtailed peer yield, conversion efficiency, 7-day rolling imbalance)
 *  - Worst-pillar-dominant 6-pillar whole-inverter scoring, hard veto floors,
 *    legacy 2014 Boa/RTOS obsolescence info, missing stage bays, silent/offline handling,
 *    and 7-day trend velocity.
 */

const assert = require("assert");
const ih = require("../inverterHealth");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

console.log("\n[inverterHealthCore.test.js]");

// ── 1. Alarm & Stop-Reason Partition Invariants ─────────────────────────────

test("16-bit alarm mask partitions cleanly into 6 hardware + 5 external/control + 5 non-critical bits", () => {
  assert.strictEqual(ih.NON_CRITICAL_ALARM_BITS.length, 5);
  assert.strictEqual(ih.EXTERNAL_DIAGNOSTIC_ALARM_BITS.length, 5);
  assert.strictEqual(ih.HEALTH_ALARM_CATALOG.length, 6);
  assert.strictEqual(ih.NON_CRITICAL_ALARM_MASK & ih.CRITICAL_HEALTH_ALARM_MASK, 0);
  assert.strictEqual(ih.EXTERNAL_DIAGNOSTIC_ALARM_MASK & ih.CRITICAL_HEALTH_ALARM_MASK, 0);
  assert.strictEqual(ih.NON_CRITICAL_ALARM_MASK & ih.EXTERNAL_DIAGNOSTIC_ALARM_MASK, 0);
  assert.strictEqual(
    (ih.NON_CRITICAL_ALARM_MASK | ih.EXTERNAL_DIAGNOSTIC_ALARM_MASK | ih.CRITICAL_HEALTH_ALARM_MASK) & 0xFFFF,
    0xFFFF,
  );
  assert.strictEqual(ih.CRITICAL_HEALTH_ALARM_MASK, 0x09B4);
  assert.strictEqual(ih.EXTERNAL_DIAGNOSTIC_ALARM_MASK, 0x4648);

  let catalogMask = 0;
  for (const spec of ih.HEALTH_ALARM_CATALOG) {
    catalogMask |= spec.mask;
    assert.strictEqual(spec.mask, 1 << spec.bit);
  }
  assert.strictEqual(catalogMask, ih.CRITICAL_HEALTH_ALARM_MASK);
});

test("31 stop-reason motives (0..30) partition cleanly into 22 critical + 9 non-critical", () => {
  assert.strictEqual(ih.NON_CRITICAL_STOP_MOTIVES.length, 9);
  assert.strictEqual(ih.ALL_CRITICAL_STOP_MOTIVES.length, 22);
  const nonCritSet = new Set(ih.NON_CRITICAL_STOP_MOTIVES);
  const critSet = new Set(ih.ALL_CRITICAL_STOP_MOTIVES);
  assert.strictEqual(critSet.size, 22, "Critical stop motives must have no duplicates");
  for (const code of critSet) {
    assert.strictEqual(nonCritSet.has(code), false, `Motive ${code} in both sets`);
  }
  for (let code = 0; code <= 30; code++) {
    assert.strictEqual(critSet.has(code) || nonCritSet.has(code), true, `Motive ${code} unclassified`);
  }
});

// ── 2. Critical Alarm Classifier ────────────────────────────────────────────

test("classifyCriticalAlarms strictly excludes all 5 non-critical bits and glitches", () => {
  const t0 = 1_700_000_000_000;
  const rows = [
    { ts: t0,              cleared_ts: t0 + 1000, alarm_value: 0x0001 }, // Freq
    { ts: t0 + 1_000_000,  cleared_ts: t0 + 2000, alarm_value: 0x0002 }, // Grid Vac
    { ts: t0 + 2_000_000,  cleared_ts: t0 + 3000, alarm_value: 0x1000 }, // Manual Stop
    { ts: t0 + 3_000_000,  cleared_ts: t0 + 4000, alarm_value: 0x2000 }, // Config Change
    { ts: t0 + 4_000_000,  cleared_ts: t0 + 5000, alarm_value: 0x8000 }, // Low DC / Sunrise-Sunset
    { ts: t0 + 5_000_000,  cleared_ts: t0 + 6000, alarm_value: 0xB003 }, // All 5 non-critical combined
    { ts: t0 + 6_000_000,  cleared_ts: t0 + 7000, alarm_value: 0xFFFF }, // Comm reset glitch (16 bits)
    { ts: t0 + 7_000_000,  cleared_ts: t0 + 8000, alarm_value: 0x01FF }, // 9 bits (>8 glitch threshold)
  ];
  const res = ih.classifyCriticalAlarms(rows);
  assert.strictEqual(res.total_episodes, 0);
  assert.strictEqual(res.live_critical_mask, 0);
  assert.strictEqual(res.non_critical_skipped, 6);
  assert.strictEqual(res.glitch_skipped, 2);
});

test("classifyCriticalAlarms detects all 6 pure hardware fault bits when sustained (>=5m downtime)", () => {
  const t0 = Date.UTC(2026, 6, 15, 1, 0, 0);
  const rows = ih.HEALTH_ALARM_CATALOG.map((spec, idx) => ({
    ts: t0 + idx * 20 * 60_000,
    cleared_ts: t0 + idx * 20 * 60_000 + 600_000, // 10 min downtime (>= 5 min threshold)
    // Combine each critical bit with non-critical Low DC (0x8000) to confirm selective masking
    alarm_value: spec.mask | 0x8000,
  }));
  const res = ih.classifyCriticalAlarms(rows);
  assert.strictEqual(res.total_episodes, 6);
  assert.strictEqual(res.non_critical_skipped, 0);
  assert.strictEqual(res.glitch_skipped, 0);
  for (const spec of ih.HEALTH_ALARM_CATALOG) {
    assert.strictEqual(res.by_bit[spec.bit].episodes, 1, `Expected 1 episode for bit ${spec.bit}`);
  }
});

test("classifyCriticalAlarms excludes external DC field/comms bits, remotely-resettable <5m blips, manual isolation & plant-wide grid events while retaining K1 & sustained hardware faults", () => {
  const sunrise534Manila = Date.UTC(2026, 6, 15, 21, 34, 0) - 86_400_000; // 05:34 Manila
  const midday1100Manila = Date.UTC(2026, 6, 15, 3, 0, 0); // 11:00 Manila
  const plantWideTime    = Date.UTC(2026, 6, 15, 4, 0, 0); // 12:00 Manila

  const wideSample = [1, 2, 3, 4, 5, 6].map((inv) => ({
    ts: plantWideTime + inv * 1000, cleared_ts: plantWideTime + 600_000, inverter: inv, unit: 1, alarm_value: 0x0100,
  }));
  const wideBuckets = ih.buildPlantWideEventBuckets(wideSample);

  const rows = [
    // Excluded external DC field / control-comms info alarms (0% weight in v4):
    { ts: sunrise534Manila,             cleared_ts: sunrise534Manila + 600_000, alarm_value: 0x2240 }, // Sunrise wake-up init
    { ts: midday1100Manila,             cleared_ts: midday1100Manila + 600_000, alarm_value: 0x0008 }, // Watchdog (control info)
    { ts: midday1100Manila + 30_000,    cleared_ts: midday1100Manila + 630_000, alarm_value: 0x0040 }, // ADC/Sync (control info)
    { ts: midday1100Manila + 90_000,    cleared_ts: midday1100Manila + 690_000, alarm_value: 0x0200 }, // DC Prot (external DC field)
    { ts: sunrise534Manila + 180_000,   cleared_ts: sunrise534Manila + 780_000, alarm_value: 0x0400 }, // Insulation (external DC field)
    { ts: midday1100Manila + 180_000,   cleared_ts: midday1100Manila + 780_000, alarm_value: 0x4000 }, // DC Overvoltage (external PV string)
    // Excluded brief <5s control blip & operational artifacts on hardware bits:
    { ts: midday1100Manila + 60_000,    cleared_ts: midday1100Manila + 62_000,  alarm_value: 0x0004 }, // Brief 2s CurrCtrl blip (<5s)
    { ts: midday1100Manila + 120_000,   cleared_ts: midday1100Manila + 900_000, alarm_value: 0x1100 }, // Operator manual stop + AC breaker open
    { ts: midday1100Manila + 150_000,   cleared_ts: midday1100Manila + 900_000, alarm_value: 0x0103 }, // External grid Freq+Vac+AC Prot
    { ts: plantWideTime,                cleared_ts: plantWideTime + 600_000,    alarm_value: 0x0100 }, // Simultaneous 6-inverter grid outage
    // Retained pure inverter hardware faults (fast trips 0x0800/0x0080/0x0020 at any duration + >=5s faults):
    { ts: midday1100Manila + 240_000,   cleared_ts: midday1100Manila + 242_000, alarm_value: 0x0800 }, // Fast-trip Contactor K1
    { ts: midday1100Manila + 250_000,   cleared_ts: midday1100Manila + 252_000, alarm_value: 0x0080 }, // Fast-trip Instantaneous Overcurrent
    { ts: midday1100Manila + 260_000,   cleared_ts: midday1100Manila + 262_000, alarm_value: 0x0020 }, // Fast-trip Overtemperature
    { ts: midday1100Manila + 300_000,   cleared_ts: midday1100Manila + 1_200_000, alarm_value: 0x0210 }, // 15-min sustained RMS OC (bit 4 scored)
  ];

  const res = ih.classifyCriticalAlarms(rows, { plantWideBuckets: wideBuckets });
  assert.strictEqual(res.non_critical_skipped, 6, `Expected 6 external/non-critical rows skipped, got ${res.non_critical_skipped}`);
  assert.strictEqual(res.artifact_skipped, 4, `Expected 4 transient/artifact rows skipped, got ${res.artifact_skipped}`);
  assert.strictEqual(res.by_bit[11].episodes, 1, "Contactor K1 fault must always be retained");
  assert.strictEqual(res.by_bit[7].episodes, 1, "Instantaneous Overcurrent fast-trip must always be retained");
  assert.strictEqual(res.by_bit[5].episodes, 1, "Overtemperature fast-trip must always be retained");
  assert.strictEqual(res.by_bit[4].episodes, 1, "Sustained RMS OC must be retained");
  assert.strictEqual(res.by_bit[2].episodes, 0, "Brief <5s Current Control blip must be excluded");
  assert.strictEqual(res.by_bit[8].episodes, 0, "Grid-coupled, manual-stop, and plant-wide 0x0100 must be excluded");
});

test("Time-based fault weighting: 6 recent faults outrank 6 older faults with zero artificial window dilution", () => {
  const now = Date.UTC(2026, 6, 15, 4, 0, 0);
  const mkNodeWithAcProt = (agesDays) => {
    const n = makeHealthyNode(1, now);
    const alarmRows = agesDays.map((d) => ({
      ts: now - d * 86_400_000,
      cleared_ts: now - d * 86_400_000 + 600_000, // 10 min long downtime
      alarm_value: 0x0100,
    }));
    n.critical_alarms = ih.classifyCriticalAlarms(alarmRows, { now });
    return n;
  };
  const recent6 = mkNodeWithAcProt([1, 2, 3, 4, 5, 6]);
  const spread6 = mkNodeWithAcProt([30, 80, 130, 180, 240, 320]);
  const r90 = ih.computeInverterHealth({
    inverter: 2, ip: "192.168.1.102", configured_slaves: [1, 2, 3, 4],
    nodes: [recent6, makeHealthyNode(2, now), makeHealthyNode(3, now), makeHealthyNode(4, now)],
    effective_window_days: 90, now,
  });
  const r360Same = ih.computeInverterHealth({
    inverter: 2, ip: "192.168.1.102", configured_slaves: [1, 2, 3, 4],
    nodes: [recent6, makeHealthyNode(2, now), makeHealthyNode(3, now), makeHealthyNode(4, now)],
    effective_window_days: 360, now,
  });
  const rSpread = ih.computeInverterHealth({
    inverter: 2, ip: "192.168.1.102", configured_slaves: [1, 2, 3, 4],
    nodes: [spread6, makeHealthyNode(2, now), makeHealthyNode(3, now), makeHealthyNode(4, now)],
    effective_window_days: 360, now,
  });
  assert.strictEqual(r90.risk_score, r360Same.risk_score, "Same 6 recent faults must score identically across 90d vs 360d windows");
  assert.ok(r90.risk_score > rSpread.risk_score, `6 recent faults (${r90.risk_score}) must outrank 6 older faults spread over 30-320d (${rSpread.risk_score})`);
});

test("classifyCriticalAlarms applies 15-min per-bit flap dedup and retains live alarms across cutoff", () => {
  const t0 = Date.UTC(2026, 6, 15, 2, 0, 0); // 10:00 Asia/Manila (inside solar window)
  const rows = [
    // Two sustained Overtemp flaps 3 min apart -> 1 episode
    { ts: t0,                  cleared_ts: t0 + 600_000,           alarm_value: 0x0020 },
    { ts: t0 + 3 * 60_000,     cleared_ts: t0 + 3 * 60_000 + 600_000, alarm_value: 0x0020 },
    // Another sustained Overtemp 20 min later -> 2nd episode
    { ts: t0 + 20 * 60_000,    cleared_ts: t0 + 20 * 60_000 + 600_000, alarm_value: 0x0020 },
    // Old cleared Contactor K1 fault BEFORE cutoff -> skipped
    { ts: t0 - 10 * 86_400_000, cleared_ts: t0 - 9 * 86_400_000, alarm_value: 0x0800 },
    // Old UNCLEARED (live) AC Protection fault BEFORE cutoff -> MUST still be active!
    { ts: t0 - 10 * 86_400_000, cleared_ts: null, alarm_value: 0x0100 },
  ];
  const res = ih.classifyCriticalAlarms(rows, { cutoffMs: t0 - 1000 });
  assert.strictEqual(res.by_bit[5].episodes, 2);
  assert.strictEqual(res.by_bit[5].raw_rows, 3);
  assert.strictEqual(res.by_bit[11].episodes, 0, "Cleared alarm before cutoff must be excluded");
  assert.strictEqual(res.by_bit[8].live_active, true, "Live uncleared critical alarm must bypass cutoff");
  assert.strictEqual((res.live_critical_mask & 0x0100) !== 0, true);
});

test("Solar-window gate excludes purely nighttime/pre-dawn alarms while keeping daytime & overlapping faults", () => {
  const preDawn530 = Date.UTC(2026, 6, 14, 21, 30, 0); // 2026-07-15 05:30 Manila (before 06:00)
  const night2000  = Date.UTC(2026, 6, 15, 12, 0, 0);  // 2026-07-15 20:00 Manila (after 17:30)
  const midday1000 = Date.UTC(2026, 6, 15, 2, 0, 0);   // 2026-07-15 10:00 Manila (inside 06:00-17:30)
  const rows = [
    { ts: preDawn530, cleared_ts: preDawn530 + 60_000, alarm_value: 0x0100 },         // 05:30-05:31 -> excluded (outside solar window)
    { ts: night2000,  cleared_ts: night2000 + 60_000,  alarm_value: 0x0080 },         // 20:00-20:01 -> excluded (outside solar window)
    { ts: preDawn530, cleared_ts: preDawn530 + 90 * 60_000, alarm_value: 0x0800 },    // 05:30-07:00 -> overlaps solar window -> KEPT!
    { ts: midday1000, cleared_ts: midday1000 + 60_000, alarm_value: 0x0100 },         // 10:00-10:01 -> inside solar window -> KEPT!
  ];
  const res = ih.classifyCriticalAlarms(rows);
  assert.strictEqual(res.skipped_by_reason.outside_solar_window, 2);
  assert.strictEqual(res.by_bit[11].episodes, 1, "Pre-dawn alarm latched into solar window must be counted");
  assert.strictEqual(res.by_bit[8].episodes, 1, "Midday solar-window alarm must be counted");
  assert.strictEqual(res.by_bit[7].episodes, 0, "Nighttime 20:00 alarm must be excluded");
});

// ── 3. Fleet Peer-Relative Telemetry Analytics ──────────────────────────────

test("computeFleetPeerMetrics calculates Day-1 peer delta-T, cabinet TempINT, open NTC, derating, Zmin, non-curtailed yield & imbalance", () => {
  const now = Date.UTC(2026, 6, 15, 6, 0, 0); // 14:00 Manila
  const rows = [];

  // Build 6 midday slots across 5 healthy peer nodes + 1 hot/degraded node + 1 APC-curtailed node
  const slots = [126, 132, 138, 144, 150, 156]; // 10:30 - 13:00 local (>=6 samples required)
  for (const slot of slots) {
    const ts = now - (160 - slot) * 5 * 60_000;
    for (let i = 1; i <= 5; i++) {
      rows.push({
        inverter_ip: `192.168.1.10${i}`,
        slave: 1,
        date_local: "2026-07-15",
        slot_index: slot,
        ts_ms: ts,
        pac_w: 180_000,
        pdc_w: 184_000,
        temp_c: 55.0,
        tempint_c_avg: 42.0,
        tempint_c_max: 43.0,
        zpos_kohm_min: 1800,
        zneg_kohm_min: 1750,
        vpv_p_v_avg: 360,
        vpv_n_v_avg: 358,
        iac1_a: 260, iac2_a: 260, iac3_a: 260,
        vac1_v: 400, vac2_v: 400, vac3_v: 400,
        power_reduction_bits_last: 0,
      });
    }
    // Degraded node: +12 C hotter heatsink, +10 C hotter cabinet, bit-5 thermal derating,
    // low Zpos (180 kOhm), low power yield (135 kW vs 180 kW peer = 75%), phase imbalance
    rows.push({
      inverter_ip: "192.168.1.110",
      slave: 1,
      date_local: "2026-07-15",
      slot_index: slot,
      ts_ms: ts,
      pac_w: 135_000,
      pdc_w: 145_000,
      temp_c: 67.0,
      tempint_c_avg: 52.0,
      tempint_c_max: 58.0,
      zpos_kohm_min: 180,
      zneg_kohm_min: 950,
      vpv_p_v_avg: 280,
      vpv_n_v_avg: 440,
      iac1_a: 210, iac2_a: 185, iac3_a: 205,
      vac1_v: 406, vac2_v: 396, vac3_v: 401,
      power_reduction_bits_last: ih.PWR_RED_BIT_HIGH_TEMP,
    });
    // APC-curtailed node (bit 1 set): low Pac must NOT penalize peer yield
    rows.push({
      inverter_ip: "192.168.1.111",
      slave: 1,
      date_local: "2026-07-15",
      slot_index: slot,
      ts_ms: ts,
      pac_w: 90_000,
      pdc_w: 93_000,
      temp_c: null, // Open NTC sensor while generating 90 kW
      tempint_c_avg: 41.0,
      tempint_c_max: 42.0,
      zpos_kohm_min: 1900,
      zneg_kohm_min: 1900,
      iac1_a: 130, iac2_a: 130, iac3_a: 130,
      vac1_v: 400, vac2_v: 400, vac3_v: 400,
      power_reduction_bits_last: ih.PWR_RED_BIT_MODBUS_APC,
    });
  }

  const peerMap = ih.computeFleetPeerMetrics(rows, { now });
  const healthy = peerMap.get("192.168.1.101|1");
  const hot = peerMap.get("192.168.1.110|1");
  const curtailed = peerMap.get("192.168.1.111|1");

  assert.ok(healthy && hot && curtailed);
  assert.strictEqual(healthy.peer_temp_delta_c, 0);
  assert.strictEqual(hot.peer_temp_delta_c, 12);
  assert.strictEqual(hot.peer_tempint_delta_c, 10);
  assert.strictEqual(hot.tempint_max_c, 58);
  assert.strictEqual(hot.thermal_derate_slots, 6);
  assert.strictEqual(hot.thermal_derate_min, 30);
  assert.strictEqual(hot.zmin_kohm, 180);
  assert.ok(hot.vpv_asymmetry_pct > 20, `Expected high Vpv asymmetry, got ${hot.vpv_asymmetry_pct}`);
  assert.strictEqual(hot.peer_yield_pct, 75);
  assert.ok(hot.iac_imbalance_7d_pct > 5, `Expected Iac imbalance > 5%, got ${hot.iac_imbalance_7d_pct}`);
  assert.ok(hot.vac_imbalance_7d_pct > 1, `Expected Vac imbalance > 1%, got ${hot.vac_imbalance_7d_pct}`);

  // APC-curtailed node should NOT have a low peer_yield_pct penalty, and SHOULD detect open NTC
  assert.strictEqual(curtailed.peer_yield_pct, null);
  assert.strictEqual(curtailed.open_ntc_fault, true);
});

// ── 4. Whole-Inverter 6-Pillar Composite Scoring ────────────────────────────

function makeHealthyNode(slave, now) {
  return {
    slave,
    peer: {
      peer_temp_delta_c: 0.5,
      peer_tempint_delta_c: 0.2,
      tempint_max_c: 43,
      thermal_derate_min: 0,
      zmin_kohm: 1800,
      vpv_asymmetry_pct: 1.5,
      peer_yield_pct: 99.5,
      efficiency_delta_pct: 0.0,
      iac_imbalance_7d_pct: 0.4,
      vac_imbalance_7d_pct: 0.2,
      is_online_now: true,
      last_param_ts_ms: now - 300_000,
    },
    critical_alarms: ih.classifyCriticalAlarms([]),
    stop_counts: {
      frama: 0, thermal: 0, pi_ana: 0, iac_rms: 0, iac_inst: 0, error_fatal: 0,
      contactor: 0, varistors: 0, dc_insul: 0, dc_prot: 0, dsp: 0,
    },
    is_online_now: true,
    last_param_ts_ms: now - 300_000,
  };
}

test("Healthy 4-stage modern inverter scores Healthy (>=90% health)", () => {
  const now = Date.now();
  const res = ih.computeInverterHealth({
    inverter: 2, // modern Linux commboard
    ip: "192.168.1.102",
    configured_slaves: [1, 2, 3, 4],
    nodes: [1, 2, 3, 4].map((s) => makeHealthyNode(s, now)),
    control: { availability_14d_pct: 99.8 },
    now,
  });
  assert.strictEqual(res.tier, "healthy");
  assert.ok(res.health_pct >= 95, `Expected >=95% health, got ${res.health_pct}`);
  assert.strictEqual(res.future_proofing.lost_capacity_kw, 0);
});

test("External DC Field & Control diagnostics carry 0% scoring weight and omit commboard notices", () => {
  const now = Date.now();
  const dirtyExternalNode = makeHealthyNode(1, now);
  dirtyExternalNode.peer.zmin_kohm = 80;
  dirtyExternalNode.peer.peer_yield_pct = 62;
  dirtyExternalNode.stop_counts.aisl_dc = 4;
  dirtyExternalNode.stop_counts.fus_dc = 3;
  dirtyExternalNode.stop_counts.vin = 2;
  dirtyExternalNode.critical_alarms = ih.classifyCriticalAlarms([
    { ts: now - 3600_000, cleared_ts: now - 2400_000, alarm_value: 0x0400 },
    { ts: now - 7200_000, cleared_ts: now - 6000_000, alarm_value: 0x0200 },
    { ts: now - 9000_000, cleared_ts: now - 8000_000, alarm_value: 0x0008 },
  ]);

  const res = ih.computeInverterHealth({
    inverter: 1,
    ip: "192.168.1.101",
    configured_slaves: [1, 2, 3, 4],
    nodes: [dirtyExternalNode, makeHealthyNode(2, now), makeHealthyNode(3, now), makeHealthyNode(4, now)],
    control: { availability_14d_pct: 68.0, dsp_stop_count: 5, rtc_invalid_nodes: 2 },
    now,
  });
  assert.strictEqual(res.tier, "healthy", `External DC/control noise must keep inverter Healthy, got ${res.tier} (risk ${res.risk_score})`);
  assert.ok(res.health_pct >= 95, `Expected >=95% pure hardware health, got ${res.health_pct}`);
  assert.deepStrictEqual(Object.keys(res.pillars), ["igbt", "ac_switchgear", "cooling", "capacity_redundancy"]);
  assert.ok(res.external_diagnostics.dc_field.notes.length >= 2, "DC field notes must populate external_diagnostics");
  assert.strictEqual(res.external_diagnostics.control_comms.notes.some((n) => /commboard|Legacy 2014/i.test(n.text)), false, "Commboard notes must not be emitted");
});

test("Clipping headroom & Ingeteam DIGOS 226.73kW/78C spec keep Pmax-clipping <4-node inverters Healthy on Cooling", () => {
  const now = Date.UTC(2026, 6, 15, 6, 0, 0);
  // 2-node inverter clipping at 243 kW (> 226.73 kW nominal) with bits=0x21 and heatsink 75C (< 78C Ambient Temp Reduction)
  const slots = [126, 132, 138, 144, 150, 156];
  const rows = [];
  for (const slot of slots) {
    const ts = now - (160 - slot) * 5 * 60_000;
    for (let i = 1; i <= 4; i++) {
      rows.push({
        inverter_ip: `192.168.1.10${i}`, slave: 1, date_local: "2026-07-15", slot_index: slot, ts_ms: ts,
        pac_w: 175_000, pdc_w: 180_000, temp_c: 58.0, tempint_c_avg: 44.0, tempint_c_max: 45.0,
        iac1_a: 250, iac2_a: 250, iac3_a: 250, vac1_v: 209, vac2_v: 209, vac3_v: 209,
        power_reduction_bits_last: 0,
      });
    }
    // Normal clipping above 226.73 kW nominal at 75C (< 78C): MUST NOT count as harmful thermal derating
    rows.push({
      inverter_ip: "192.168.1.127", slave: 1, date_local: "2026-07-15", slot_index: slot, ts_ms: ts,
      pac_w: 243_500, pdc_w: 249_000, temp_c: 75.0, tempint_c_avg: 50.0, tempint_c_max: 51.0,
      iac1_a: 388, iac2_a: 388, iac3_a: 388, vac1_v: 209, vac2_v: 209, vac3_v: 209,
      power_reduction_bits_last: ih.PWR_RED_BIT_LIMITED | ih.PWR_RED_BIT_HIGH_TEMP,
    });
    // Real harmful derating (>= 78C Ambient Temp Reduction OR output forced below nominal 226.73 kW)
    rows.push({
      inverter_ip: "192.168.1.128", slave: 1, date_local: "2026-07-15", slot_index: slot, ts_ms: ts,
      pac_w: 240_000, pdc_w: 246_000, temp_c: 78.5, tempint_c_avg: 56.0, tempint_c_max: 58.0,
      iac1_a: 382, iac2_a: 382, iac3_a: 382, vac1_v: 209, vac2_v: 209, vac3_v: 209,
      power_reduction_bits_last: ih.PWR_RED_BIT_LIMITED | ih.PWR_RED_BIT_HIGH_TEMP,
    });
  }
  const peerMap = ih.computeFleetPeerMetrics(rows, { now });
  const clipPeer = peerMap.get("192.168.1.127|1");
  const hotPeer  = peerMap.get("192.168.1.128|1");
  assert.strictEqual(clipPeer.thermal_derate_min, 0, "Clipping above 226.73kW nominal at 75C (<78C) must NOT count as harmful thermal derating");
  assert.strictEqual(clipPeer.clipping_thermal_min, 30, "Clipping thermal minutes tracked separately without health penalty");
  assert.strictEqual(hotPeer.thermal_derate_min, 30, "Heatsink >=78C with bit 5 MUST still count as genuine thermal derating");

  const clippingNodes = [1, 2, 3].map((s) => {
    const n = makeHealthyNode(s, now);
    n.peer.peer_temp_delta_c = 8.5; // +8.5C hotter due to 3-node clipping, zero alarms/derating
    n.peer.peer_tempint_delta_c = 5.0;
    return n;
  });
  const res = ih.computeInverterHealth({
    inverter: 16,
    ip: "192.168.1.116",
    configured_slaves: [1, 2, 3],
    nodes: clippingNodes,
    now,
  });
  assert.ok(res.pillars.cooling.risk <= 22, `Passive clipping heat must stay Healthy (<=22 risk), got ${res.pillars.cooling.risk}`);
});

test("Time-decayed fault scoring: <=15d faults score 100% while >15d unreplaced faults retain gentle decaying wear memory & missing nodes never decay", () => {
  const now = Date.UTC(2026, 11, 11, 4, 0, 0);
  // Verify exponential time-decay recency factor w(t) = 0.04 + 0.31 * exp(-(t-15)/30)
  const f3  = ih.computeFaultRecencyFactor(now - 3 * 86_400_000, now);
  const f22 = ih.computeFaultRecencyFactor(now - 22 * 86_400_000, now);
  const f45 = ih.computeFaultRecencyFactor(now - 45 * 86_400_000, now);
  const f90 = ih.computeFaultRecencyFactor(now - 90 * 86_400_000, now);
  assert.strictEqual(f3.band, "active");
  assert.strictEqual(f3.factor, 1.0);
  assert.strictEqual(f22.band, "monitoring");
  assert.ok(f22.factor > 0.20 && f22.factor < 0.35, `Expected w(22d) in (0.20, 0.35), got ${f22.factor}`);
  assert.strictEqual(f45.band, "stabilizing");
  assert.ok(f45.factor > 0.10 && f45.factor < 0.20, `Expected w(45d) in (0.10, 0.20), got ${f45.factor}`);
  assert.strictEqual(f90.band, "historical");
  assert.ok(f90.factor > 0.04 && f90.factor < 0.10, `Expected w(90d) in (0.04, 0.10), got ${f90.factor}`);
  assert.ok(f22.factor > f45.factor && f45.factor > f90.factor && f90.factor >= 0.04, "Decay must be strictly monotone decreasing toward >=0.04 floor");

  // Active fault (3 days ago) on 4-node inverter -> Degraded
  const activeN1 = makeHealthyNode(1, now);
  activeN1.stop_counts.iac_inst = 4;
  activeN1.stop_last_ts = { iac_inst: now - 3 * 86_400_000 };
  const activeRes = ih.computeInverterHealth({
    inverter: 14, ip: "192.168.1.114", configured_slaves: [1, 2, 3, 4],
    nodes: [activeN1, makeHealthyNode(2, now), makeHealthyNode(3, now), makeHealthyNode(4, now)],
    now,
  });
  assert.ok(activeRes.nodes[0].igbt_risk >= 68, `Active 3d-old fault must score >=68 node IGBT risk, got ${activeRes.nodes[0].igbt_risk}`);
  assert.ok(activeRes.pillars.igbt.risk >= 50, `Active 3d-old fault must keep inverter IGBT pillar Degraded (>=50), got ${activeRes.pillars.igbt.risk}`);
  assert.strictEqual(activeRes.top_findings[0].severity, "degraded");

  // Same fault count, but last occurred 80 days ago (unreplaced -> gentle residual wear memory, NOT 100%, yet Healthy)
  const staleN1 = makeHealthyNode(1, now);
  staleN1.stop_counts.iac_inst = 4;
  staleN1.stop_last_ts = { iac_inst: now - 80 * 86_400_000 };
  const staleRes = ih.computeInverterHealth({
    inverter: 17, ip: "192.168.1.137", configured_slaves: [1, 2, 3, 4],
    nodes: [staleN1, makeHealthyNode(2, now), makeHealthyNode(3, now), makeHealthyNode(4, now)],
    now,
  });
  assert.ok(staleRes.pillars.igbt.risk > 0 && staleRes.pillars.igbt.risk <= 12, `80d-clean unreplaced fault must retain gentle wear risk in (0, 12], got ${staleRes.pillars.igbt.risk}`);
  assert.ok(staleRes.pillars.igbt.health_pct >= 88 && staleRes.pillars.igbt.health_pct < 100, `80d-clean unreplaced IGBT must stay Healthy <100%, got ${staleRes.pillars.igbt.health_pct}`);
  assert.strictEqual(staleRes.tier, "healthy", `4-node inverter clean for 80d must be Healthy, got ${staleRes.tier}`);
  assert.strictEqual(staleRes.top_findings[0].severity, "info");
  assert.ok(/Resolved:.*80d fault-free/i.test(staleRes.top_findings[0].text), `Expected resolved recency tag, got: ${staleRes.top_findings[0].text}`);

  // Incomplete 2/4 inverter with 90d-old fault: missing Power Block capacity MUST stay Primary Issue & never decay!
  const capN3 = makeHealthyNode(3, now);
  capN3.stop_counts.iac_inst = 3;
  capN3.stop_last_ts = { iac_inst: now - 90 * 86_400_000 };
  const capRes = ih.computeInverterHealth({
    inverter: 23, ip: "192.168.1.133", configured_slaves: [3, 4],
    nodes: [capN3, makeHealthyNode(4, now)],
    now,
  });
  assert.strictEqual(capRes.pillars.capacity_redundancy.risk, 50, "Missing 2/4 nodes linear physical capacity risk must be 50 (50% active)");
  assert.ok(capRes.pillars.igbt.health_pct >= 94 && capRes.pillars.igbt.health_pct < 100, `90d-old unreplaced fault must retain gentle wear memory, got ${capRes.pillars.igbt.health_pct}`);
  assert.ok(capRes.health_pct > 45 && capRes.health_pct < 50, `2/4 inverter with 90d-old unreplaced fault must score in (45, 50), got ${capRes.health_pct}`);
  assert.ok(/2\/4 active nodes/i.test(capRes.top_findings[0].text), `Missing nodes must outrank 90d-old resolved fault, got: ${capRes.top_findings[0].text}`);
  assert.ok(/Install 2 replacement Power Blocks/i.test(capRes.recommended_actions[0].action), "Missing Power Block installation must be top action");
  assert.strictEqual(capRes.recommended_actions.length, 1, "90d-old resolved fault must NOT emit stale reactive repair actions");

  // Monitoring window (22d ago, 0 in last 15d) on 4/4 inverter: decayed wear > 80d wear, still Healthy, calm monitoring action
  const monN1 = makeHealthyNode(1, now);
  monN1.stop_counts.iac_inst = 4;
  monN1.stop_last_ts = { iac_inst: now - 22 * 86_400_000 };
  const monRes = ih.computeInverterHealth({
    inverter: 14, ip: "192.168.1.114", configured_slaves: [1, 2, 3, 4],
    nodes: [monN1, makeHealthyNode(2, now), makeHealthyNode(3, now), makeHealthyNode(4, now)],
    now,
  });
  assert.ok(monRes.pillars.igbt.risk > 0 && monRes.pillars.igbt.risk <= 12, `22d-clean unreplaced fault must have gentle wear risk in (0, 12], got ${monRes.pillars.igbt.risk}`);
  assert.ok(monRes.pillars.igbt.risk > staleRes.pillars.igbt.risk, `22d wear (${monRes.pillars.igbt.risk}) must exceed 80d wear (${staleRes.pillars.igbt.risk})`);
  assert.strictEqual(monRes.tier, "healthy");
  assert.strictEqual(monRes.top_findings[0].severity, "info");
  assert.ok(/22d fault-free.*monitoring/i.test(monRes.top_findings[0].text), `Expected 15-day fault-free monitoring text, got: ${monRes.top_findings[0].text}`);
  assert.strictEqual(monRes.recommended_actions.length, 1, "Expected 1 calm 15-day fault-free monitoring action");
  assert.ok(/(No critical faults|0 faults) in (the )?last 15 days/i.test(monRes.recommended_actions[0].action), `Expected 15-day monitoring action, got: ${monRes.recommended_actions[0].action}`);
  assert.ok(!/Isolate AC/i.test(monRes.recommended_actions.map((a) => a.action).join(" ")), "Must NOT emit stale Isolate AC command after >15d fault-free");

  // INV 27 scenario: 2/4 inverter with 36d-old Fatal Error (0x7FFF) -> remembers unreplaced wear (94-99% IGBT), NOT crushed to 39.2%
  const inv27N4 = makeHealthyNode(4, now);
  inv27N4.stop_counts.error_fatal = 1;
  inv27N4.stop_last_ts = { error_fatal: now - 36 * 86_400_000 };
  const inv27Res = ih.computeInverterHealth({
    inverter: 27, ip: "192.168.1.127", configured_slaves: [1, 4],
    nodes: [makeHealthyNode(1, now), inv27N4],
    now,
  });
  assert.ok(inv27Res.pillars.igbt.health_pct >= 94 && inv27Res.pillars.igbt.health_pct < 100, `36d-old unreplaced Fatal Error must keep gentle wear memory (94-99% IGBT), got ${inv27Res.pillars.igbt.health_pct}`);
  assert.ok(inv27Res.health_pct > 45 && inv27Res.health_pct < 50, `INV 27 (2/4) with 36d-old Fatal Error must score in (45, 50), got ${inv27Res.health_pct}`);
  assert.ok(/2\/4 active nodes/i.test(inv27Res.top_findings[0].text), `Structural 2/4 gap must outrank 36d fault, got: ${inv27Res.top_findings[0].text}`);
  assert.strictEqual(inv27Res.recommended_actions.length, 1, "Must only emit Power Block install when fault is >15d old");
  assert.ok(/Install 2 replacement Power Blocks/i.test(inv27Res.recommended_actions[0].action));
});

test("Mixed-age fault isolation & zero All-History dilution: only last 15d episodes trigger floors while >15d adds gentle wear", () => {
  const now = Date.UTC(2026, 11, 22, 15, 59, 59, 999);
  const oldDays = [45, 60, 75, 95, 120];
  const alarmRows = [
    ...oldDays.map((d) => {
      const ts = now - d * 86_400_000 - 12 * 3600_000;
      return { ts, cleared_ts: ts + 3_000, alarm_value: 0x0080 };
    }),
    // 1 recent episode 3 days ago
    (() => {
      const ts = now - 3 * 86_400_000 - 12 * 3600_000;
      return { ts, cleared_ts: ts + 3_000, alarm_value: 0x0080 };
    })(),
  ];
  const classified = ih.classifyCriticalAlarms(alarmRows, { now });
  assert.strictEqual(classified.total_episodes, 6, "All-Time tracked count must be 6");
  assert.strictEqual(classified.total_episodes_15d, 1, "Strict 15d active count must be 1");
  assert.ok(classified.by_bit[7].episodes_wear > 0, "Old >15d episodes must accumulate positive episodes_wear");

  const buildWithWindow = (effDays) => {
    const n1 = makeHealthyNode(1, now);
    n1.critical_alarms = classified;
    return ih.computeInverterHealth({
      inverter: 5, ip: "192.168.1.105", configured_slaves: [1, 2, 3, 4],
      nodes: [n1, makeHealthyNode(2, now), makeHealthyNode(3, now), makeHealthyNode(4, now)],
      effective_window_days: effDays,
      now,
    });
  };
  const resAll = buildWithWindow(700);
  const res15 = buildWithWindow(15);
  assert.strictEqual(resAll.critical_alarms.total_episodes, 6, "Must preserve true All-Time episode count (6)");
  assert.strictEqual(resAll.critical_alarms.episodes_15d, 1, "Must expose exact 15d episode count (1)");
  assert.strictEqual(resAll.critical_alarms.breakdown[0].episodes, 6);
  assert.strictEqual(resAll.critical_alarms.breakdown[0].episodes_15d, 1);
  // Single-fault floor (35) + gentle decayed wear from 5 old trips (<=47), NOT recurring >=2 floor (68)
  assert.ok(resAll.nodes[0].igbt_risk > 35 && resAll.nodes[0].igbt_risk <= 47, `1 recent + 5 old 0x0080 must score in (35, 47], got ${resAll.nodes[0].igbt_risk}`);
  // Zero All-History rate dilution: identical health_pct regardless of effective_window_days
  assert.strictEqual(resAll.health_pct, res15.health_pct, `All History (${resAll.health_pct}%) must match 15d (${res15.health_pct}%) with zero rate dilution`);
  assert.strictEqual(resAll.pillars.igbt.health_pct, res15.pillars.igbt.health_pct);
});

test("Worst-pillar dominance prevents 3 healthy stages from masking 1 dying IGBT stage", () => {
  const now = Date.now();
  const dyingN3 = makeHealthyNode(3, now);
  dyingN3.stop_counts.frama = 4;
  dyingN3.stop_counts.thermal = 4;
  dyingN3.stop_counts.iac_inst = 2;
  dyingN3.peer.iac_imbalance_7d_pct = 9.5;
  dyingN3.peer.peer_temp_delta_c = 11.0;

  const res = ih.computeInverterHealth({
    inverter: 8,
    ip: "192.168.1.108",
    configured_slaves: [1, 2, 3, 4],
    nodes: [makeHealthyNode(1, now), makeHealthyNode(2, now), dyingN3, makeHealthyNode(4, now)],
    control: { availability_14d_pct: 99.0 },
    now,
  });
  assert.ok(res.pillars.igbt.risk >= 65, `Expected high IGBT pillar risk, got ${res.pillars.igbt.risk}`);
  assert.ok(res.tier === "aging" || res.tier === "eol", `Expected Degraded/Urgent, got ${res.tier} (${res.risk_score})`);
  assert.ok(res.health_pct <= 50, `Expected <=50% health, got ${res.health_pct}`);
});

test("Hard veto floors promote fatal stop #28 and live critical alarms immediately", () => {
  const now = Date.now();
  const fatalNode = makeHealthyNode(1, now);
  fatalNode.stop_counts.error_fatal = 1;

  const fatalRes = ih.computeInverterHealth({
    inverter: 9,
    ip: "192.168.1.109",
    configured_slaves: [1, 2, 3, 4],
    nodes: [fatalNode, makeHealthyNode(2, now), makeHealthyNode(3, now), makeHealthyNode(4, now)],
    now,
  });
  assert.strictEqual(fatalRes.tier, "eol");
  assert.ok(fatalRes.risk_score >= 78);

  // Live uncleared AC Protection Fault (0x0100) on otherwise clean inverter
  const liveNode = makeHealthyNode(2, now);
  liveNode.critical_alarms = ih.classifyCriticalAlarms([
    { ts: now - 60_000, cleared_ts: null, alarm_value: 0x0100 },
  ]);
  const liveRes = ih.computeInverterHealth({
    inverter: 10,
    ip: "192.168.1.110",
    configured_slaves: [1, 2, 3, 4],
    nodes: [makeHealthyNode(1, now), liveNode, makeHealthyNode(3, now), makeHealthyNode(4, now)],
    now,
  });
  assert.ok(liveRes.risk_score >= 65, `Live critical alarm must trigger >=65 risk, got ${liveRes.risk_score}`);
  assert.ok(liveRes.tier === "aging" || liveRes.tier === "eol");
  assert.strictEqual(liveRes.critical_alarms.live_mask, 0x0100);
});

test("Missing stage bays (2/4 active) elevate Capacity pillar and track lost kW + spares", () => {
  const now = Date.now();
  const res = ih.computeInverterHealth({
    inverter: 22,
    ip: "192.168.1.122",
    configured_slaves: [1, 2],
    nodes: [makeHealthyNode(1, now), makeHealthyNode(2, now)],
    now,
  });
  assert.strictEqual(res.future_proofing.configured_stages, 2);
  assert.strictEqual(res.pillars.capacity_redundancy.metrics.missing_bays, 2);
  assert.ok(res.future_proofing.lost_capacity_kw > 490);
  assert.strictEqual(res.pillars.capacity_redundancy.risk, 50);
  assert.ok(res.risk_score >= 50);
  assert.ok(res.health_pct <= 50);
  assert.ok(res.tier !== "healthy", `2/4 inverter with zero redundancy must not be Healthy, got ${res.tier}`);
  assert.ok(res.future_proofing.spares_suggested.some((s) => s.includes("Power Block")));
  assert.ok(res.recommended_actions[0]?.action.includes("Install 2 replacement Power Blocks"), "Missing Power Block installation must be top recommendation");
});

test("Completely silent or 0-stage inverter reports Offline, never Healthy", () => {
  const now = Date.now();
  const zeroStage = ih.computeInverterHealth({
    inverter: 20,
    ip: "192.168.1.120",
    configured_slaves: [],
    nodes: [],
    now,
  });
  assert.strictEqual(zeroStage.tier, "offline");
  assert.strictEqual(zeroStage.health_pct, 0);

  const silent = ih.computeInverterHealth({
    inverter: 11,
    ip: "192.168.1.111",
    configured_slaves: [1, 2, 3, 4],
    nodes: [1, 2, 3, 4].map((s) => ({
      slave: s,
      peer: {},
      critical_alarms: ih.classifyCriticalAlarms([]),
      stop_counts: {},
      is_online_now: false,
      last_param_ts_ms: null,
    })),
    now,
  });
  assert.strictEqual(silent.tier, "offline");
  assert.strictEqual(silent.data_quality.is_silent, true);
});

test("Out-of-service Inverter 19 (fire incident since 2026-08-07, not yet decommissioned) recommends inverter unit replacement", () => {
  const postFireMs = Date.UTC(2026, 11, 11, 4, 0, 0); // 2026-12-11
  const oos = ih.computeInverterHealth({
    inverter: 19,
    ip: "192.168.1.149",
    configured_slaves: [],
    nodes: [],
    now: postFireMs,
  });
  assert.strictEqual(oos.tier, "offline");
  assert.strictEqual(oos.tier_label, "Out of Service");
  assert.strictEqual(oos.health_pct, 0);
  assert.strictEqual(oos.future_proofing.is_out_of_service, true);
  assert.strictEqual(oos.future_proofing.is_decommissioned, false);
  assert.strictEqual(oos.future_proofing.pending_decommission, true);
  assert.strictEqual(oos.future_proofing.out_of_service_since, "2026-08-07");
  assert.strictEqual(oos.future_proofing.total_bays, 4);
  assert.ok(oos.future_proofing.lost_capacity_kw > 990);
  assert.ok(oos.future_proofing.spares_suggested.some((s) => /Complete Inverter Unit/i.test(s)));
  assert.ok(/Out of service since 2026-08-07.*fire incident/i.test(oos.top_findings[0]?.text || ""));
  assert.ok(/Replace inverter unit/i.test(oos.recommended_actions[0]?.action || ""));

  // Pre-fire date (< 2026-08-07) is NOT marked out-of-service by incident registry
  const preFireMs = Date.UTC(2026, 6, 1, 4, 0, 0); // 2026-07-01
  const preRes = ih.computeInverterHealth({
    inverter: 19, ip: "192.168.1.149", configured_slaves: [], nodes: [], now: preFireMs,
  });
  assert.strictEqual(preRes.tier, "offline");
  assert.strictEqual(preRes.future_proofing.is_out_of_service, false);

  // If nodes are configured/restored on INV 19, normal scoring resumes automatically
  const restored = ih.computeInverterHealth({
    inverter: 19,
    ip: "192.168.1.149",
    configured_slaves: [1, 2, 3, 4],
    nodes: [1, 2, 3, 4].map((s) => makeHealthyNode(s, postFireMs)),
    now: postFireMs,
  });
  assert.strictEqual(restored.tier, "healthy");
  assert.strictEqual(restored.future_proofing.is_out_of_service, false);
});

test("7-day trend velocity classifies worsening, improving, and stable correctly", () => {
  const now = Date.now();
  const node = makeHealthyNode(1, now);
  node.stop_counts.thermal = 2;
  node.peer.peer_temp_delta_c = 10;

  const worsening = ih.computeInverterHealth({
    inverter: 14,
    ip: "192.168.1.114",
    configured_slaves: [1, 2, 3, 4],
    nodes: [node, makeHealthyNode(2, now), makeHealthyNode(3, now), makeHealthyNode(4, now)],
    trend: { prev_risk_7d: 5 },
    now,
  });
  assert.strictEqual(worsening.trend.direction, "worsening");
  assert.ok(worsening.trend.delta_7d >= 5);

  const improving = ih.computeInverterHealth({
    inverter: 14,
    ip: "192.168.1.114",
    configured_slaves: [1, 2, 3, 4],
    nodes: [1, 2, 3, 4].map((s) => makeHealthyNode(s, now)),
    trend: { prev_risk_7d: 40 },
    now,
  });
  assert.strictEqual(improving.trend.direction, "improving");
  assert.ok(improving.trend.delta_7d <= -5);
});

test("Manual AAV2013IQE01 alignment: stripManualStopMask, 0800H Branch Fault (igbt), and 7FFFH Fatal Error (non-glitch)", () => {
  // 1. Hex subtraction of 1000H (Manual Shutdown) while preserving 7FFFH Fatal Error
  assert.strictEqual(ih.stripManualStopMask(0x1000), 0x0000);
  assert.strictEqual(ih.stripManualStopMask(0x1200), 0x0200);
  assert.strictEqual(ih.stripManualStopMask(0x1003), 0x0003);
  assert.strictEqual(ih.stripManualStopMask(0x1103), 0x0103);
  assert.strictEqual(ih.stripManualStopMask(0x1400), 0x0400);
  assert.strictEqual(ih.stripManualStopMask(0x7FFF), 0x7FFF);

  // 2. 0x0800 maps to Branch Fault on the igbt pillar (per Manual §19.2)
  assert.strictEqual(ih.HEALTH_ALARM_BY_BIT[11].label, "Branch Fault");
  assert.deepStrictEqual(ih.HEALTH_ALARM_BY_BIT[11].pillars, ["igbt"]);

  // 3. 0x7FFF is accepted as dedicated Fatal Error (bit 16) — NOT dropped as glitch and NOT expanding bits 0..14
  const midday = Date.UTC(2026, 6, 15, 3, 0, 0); // 11:00 Manila
  const res = ih.classifyCriticalAlarms([
    { ts: midday, cleared_ts: midday + 120_000, alarm_value: 0x7FFF },
    { ts: midday + 60_000, cleared_ts: midday + 70_000, alarm_value: 0xFFFF }, // real glitch
  ]);
  assert.strictEqual(res.glitch_skipped, 1, "0xFFFF is still skipped as glitch");
  assert.strictEqual(res.total_episodes, 1, "0x7FFF must count as exactly 1 Fatal Error episode");
  assert.strictEqual(res.by_bit[16].episodes, 1, "0x7FFF must record under synthetic bit 16");
  assert.strictEqual(res.by_bit[16].hex, "7FFF");
  assert.strictEqual(res.by_bit[2].episodes, 0, "0x7FFF must NOT expand into bit 2");
  assert.strictEqual(res.by_bit[8].episodes, 0, "0x7FFF must NOT expand into bit 8");
  assert.strictEqual(res.by_bit[11].episodes, 0, "0x7FFF must NOT expand into bit 11");

  // 4. Active 0x7FFF Fatal Error promotes inverter health risk via hard veto floor
  const now = midday + 3600_000;
  const fatalNode = makeHealthyNode(1, now);
  fatalNode.critical_alarms = res;
  const invRes = ih.computeInverterHealth({
    inverter: 14, ip: "192.168.1.114", configured_slaves: [1, 2, 3, 4],
    nodes: [fatalNode, makeHealthyNode(2, now), makeHealthyNode(3, now), makeHealthyNode(4, now)],
    now,
  });
  assert.strictEqual(invRes.tier, "eol");
  assert.ok(invRes.risk_score >= 78);
  assert.ok(invRes.top_findings.some((f) => /Fatal Error.*0x7FFF/i.test(f.text)));
});

test("Option A weights: 3 hardware subsystems sum to 1.00 (40/32/28) and Node Capacity Factor is multiplicative", () => {
  const sw = ih.SUBSYSTEM_WEIGHTS;
  assert.strictEqual(sw.igbt, 0.40);
  assert.strictEqual(sw.ac_switchgear, 0.32);
  assert.strictEqual(sw.cooling, 0.28);
  assert.strictEqual(Math.round((sw.igbt + sw.ac_switchgear + sw.cooling) * 1000) / 1000, 1.0);

  const pw = ih.PILLAR_WEIGHTS;
  assert.strictEqual(pw.capacity_redundancy, 0.00);
  assert.strictEqual(pw.igbt, 0.40);
  assert.strictEqual(pw.ac_switchgear, 0.32);
  assert.strictEqual(pw.cooling, 0.28);
  assert.strictEqual(pw.dc_insulation, 0.00);
  assert.strictEqual(pw.control_comms, 0.00);

  const now = Date.UTC(2026, 6, 15, 4, 0, 0);
  const invRes = ih.computeInverterHealth({
    inverter: 1, ip: "192.168.1.101", configured_slaves: [1, 2, 3, 4],
    nodes: [1, 2, 3, 4].map((s) => makeHealthyNode(s, now)),
    now,
  });
  assert.strictEqual(invRes.pillars.capacity_redundancy.label, "Node Capacity Factor");
  assert.strictEqual(invRes.pillars.igbt.label, "Power Module IGBTs");
  assert.strictEqual(invRes.pillars.ac_switchgear.label, "AC Contactors (K1)");
  assert.strictEqual(invRes.pillars.cooling.label, "Cooling & Thermal");
});

test("Option A differentiates incomplete 3/4 and 2/4 inverters by actual subsystem health", () => {
  const now = Date.UTC(2026, 6, 15, 4, 0, 0);
  const degNode = makeHealthyNode(1, now);
  degNode.stop_counts.frama = 2;
  degNode.stop_counts.thermal = 2;
  degNode.peer.iac_imbalance_7d_pct = 6.5;

  // 3/4 healthy vs 3/4 degraded subsystems
  const inv3Clean = ih.computeInverterHealth({
    inverter: 18, ip: "192.168.1.148", configured_slaves: [2, 3, 4],
    nodes: [2, 3, 4].map((s) => makeHealthyNode(s, now)),
    now,
  });
  const inv3Deg = ih.computeInverterHealth({
    inverter: 13, ip: "192.168.1.143", configured_slaves: [1, 3, 4],
    nodes: [degNode, makeHealthyNode(3, now), makeHealthyNode(4, now)],
    now,
  });
  assert.strictEqual(inv3Clean.health_pct, 75.0);
  assert.strictEqual(inv3Clean.tier, "watch");
  assert.ok(inv3Clean.health_pct > inv3Deg.health_pct, `Expected clean 3/4 (${inv3Clean.health_pct}) > degraded 3/4 (${inv3Deg.health_pct})`);
  assert.strictEqual(inv3Deg.health_pct, Math.round((0.75 * inv3Deg.subsystem_health_pct) * 10) / 10);

  // 2/4 healthy vs 2/4 degraded subsystems
  const inv2Clean = ih.computeInverterHealth({
    inverter: 23, ip: "192.168.1.133", configured_slaves: [3, 4],
    nodes: [3, 4].map((s) => makeHealthyNode(s, now)),
    now,
  });
  const inv2Deg = ih.computeInverterHealth({
    inverter: 27, ip: "192.168.1.127", configured_slaves: [1, 4],
    nodes: [degNode, makeHealthyNode(4, now)],
    now,
  });
  assert.strictEqual(inv2Clean.health_pct, 50.0);
  assert.strictEqual(inv2Clean.tier, "aging");
  assert.ok(inv2Clean.health_pct > inv2Deg.health_pct, `Expected clean 2/4 (${inv2Clean.health_pct}) > degraded 2/4 (${inv2Deg.health_pct})`);
  assert.strictEqual(inv2Deg.health_pct, Math.round((0.5 * inv2Deg.subsystem_health_pct) * 10) / 10);
});

test("Daytime staged wake-up keeps physical Inverter Capacity intact and only flags full-inverter outages", () => {
  const now = Date.UTC(2026, 11, 14, 23, 17, 0); // 07:17 PHT morning ramp-up
  const awakeN1 = makeHealthyNode(1, now);
  const sleepingN2 = { ...makeHealthyNode(2, now), is_online_now: false, peer: { ...makeHealthyNode(2, now).peer, is_online_now: false } };
  const sleepingN3 = { ...makeHealthyNode(3, now), is_online_now: false, peer: { ...makeHealthyNode(3, now).peer, is_online_now: false } };
  const awakeN4 = makeHealthyNode(4, now);

  // 2/4 nodes awake during morning ramp-up: NO false breaker alert & capacity remains 100%
  const rampRes = ih.computeInverterHealth({
    inverter: 1, ip: "192.168.1.101", configured_slaves: [1, 2, 3, 4],
    nodes: [awakeN1, sleepingN2, sleepingN3, awakeN4],
    plant_generating_now: true,
    now,
  });
  assert.strictEqual(rampRes.pillars.capacity_redundancy.health_pct, 100);
  assert.strictEqual(rampRes.tier, "healthy");
  assert.ok(!rampRes.top_findings.some((f) => /offline during daytime/i.test(f.text)), "Partial staged wake-up must NOT trigger daytime offline alert");

  // 0/4 configured nodes awake while plant generates: flags full inverter offline, physical capacity remains 100% (4/4 configured)
  const allOff = [1, 2, 3, 4].map((s) => ({ ...makeHealthyNode(s, now), is_online_now: false, peer: { ...makeHealthyNode(s, now).peer, is_online_now: false } }));
  const offRes = ih.computeInverterHealth({
    inverter: 10, ip: "192.168.1.110", configured_slaves: [1, 2, 3, 4],
    nodes: allOff,
    plant_generating_now: true,
    now,
  });
  assert.strictEqual(offRes.pillars.capacity_redundancy.health_pct, 100);
  assert.ok(offRes.top_findings.some((f) => /All 4 configured nodes offline during daytime generation/i.test(f.text)));
});

test("Confirmed alarm counts are never inflated by stop-log counts and monitoring findings sort newest-first", () => {
  const now = Date.UTC(2026, 11, 14, 15, 59, 59, 999);
  const n1 = makeHealthyNode(1, now);
  // Simulate 5 confirmed daytime (12:00 PHT) 0x0080 alarm episodes ~29d ago alongside 14 raw stop-log entries + 3 K1 trips 19d ago
  n1.critical_alarms = ih.classifyCriticalAlarms(
    [0, 1, 2, 3, 4].map((idx) => {
      const noonMs = now - (29 + idx) * 86_400_000 - 12 * 3600_000;
      return { ts: noonMs, cleared_ts: noonMs + 2_000, alarm_value: 0x0080 };
    }),
    { now },
  );
  n1.stop_counts.iac_inst = 14;
  n1.stop_counts.contactor = 3;
  n1.stop_last_ts = {
    iac_inst: now - 29 * 86_400_000,
    contactor: now - 19 * 86_400_000,
  };

  // Healthy node with a stale historical single stop-log entry and 0 alarm rows must NOT emit fake 0x0080 badge
  const n2 = makeHealthyNode(2, now);
  n2.stop_counts.iac_inst = 1;
  n2.stop_last_ts = { iac_inst: now - 129 * 86_400_000 };

  const res = ih.computeInverterHealth({
    inverter: 14,
    ip: "192.168.1.114",
    configured_slaves: [1, 2, 3, 4],
    nodes: [n1, n2, makeHealthyNode(3, now), makeHealthyNode(4, now)],
    now,
  });

  // Finding count for 0x0080 must match confirmed alarms (5), NOT raw stop-logs (14)
  assert.ok(
    res.top_findings.some((f) => /0x0080 ×5/.test(f.text)),
    `Expected exact confirmed count 0x0080 ×5, got: ${res.top_findings.map((f) => f.text).join(" | ")}`,
  );
  assert.ok(!res.top_findings.some((f) => /0x0080 ×14/.test(f.text)), "Must NOT inflate 0x0080 badge to 14");
  assert.ok(!res.top_findings.some((f) => /N2 Instantaneous Overcurrent.*0x0080/.test(f.text)), "Must NOT emit fake 0x0080 hex badge for stop-log-only node");

  // Newest monitoring event (19d K1 trip) must appear first and match Recommended Action (19d)
  assert.ok(/19d fault-free/.test(res.top_findings[0].text), `Expected 19d finding first, got: ${res.top_findings[0].text}`);
  assert.ok(/0 faults in last 15 days.*19d ago/i.test(res.recommended_actions[0].action), `Action must match newest 19d age: ${res.recommended_actions[0].action}`);
});

test("AHI_METHODOLOGY_REFERENCE is frozen and cites all 5 standards and v5c formulas", () => {
  const ref = ih.AHI_METHODOLOGY_REFERENCE;
  assert.ok(ref && Object.isFrozen(ref), "AHI_METHODOLOGY_REFERENCE must be frozen");
  assert.strictEqual(ref.model_version, "5c");
  assert.ok(Object.isFrozen(ref.standards) && ref.standards.length === 5);
  const codes = ref.standards.map((s) => s.code).join(" | ");
  for (const needle of ["ISO 55000", "CIGRE TB 761", "CNAIM", "IEC 61724-1", "AAV2013IQE01_"]) {
    assert.ok(codes.includes(needle), `Missing standard citation: ${needle}`);
  }
  assert.ok(ref.formulas && Object.isFrozen(ref.formulas));
  assert.ok(String(ref.formulas.overall).includes("Active Nodes / 4"));
  assert.ok(String(ref.formulas.subsystem).includes("0.40"));
  assert.ok(String(ref.formulas.subsystem).includes("worst ≥ 25"));
  assert.ok(String(ref.formulas.time_weighting).includes("exp"));
});

test("v5c Flaw 1: true 40/32/28 weighted average when healthy, dominance guard when worst <=75%", () => {
  const now = Date.UTC(2026, 11, 22, 4, 0, 0);
  // Healthy case: drive all 3 subsystems mildly (<25 risk) via live telemetry/stops
  const healthyNode = {
    slave: 1,
    peer: { iac_imbalance_7d_pct: 3.0, vac_imbalance_7d_pct: 2.0, peer_temp_delta_c: 6.0, is_online_now: true, sample_count: 50, last_param_ts_ms: now },
    critical_alarms: ih.classifyCriticalAlarms([], { now }),
    stop_counts: {},
    is_online_now: true,
    last_param_ts_ms: now,
  };
  const hRes = ih.computeInverterHealth({ inverter: 1, configured_slaves: [1, 2, 3, 4], nodes: [1, 2, 3, 4].map((s) => ({ ...healthyNode, slave: s })), now });
  const rI = hRes.pillars.igbt.risk;
  const rA = hRes.pillars.ac_switchgear.risk;
  const rC = hRes.pillars.cooling.risk;
  assert.ok(Math.max(rI, rA, rC) < 25, `Expected all subsystems healthy (<25 risk), got ${rI}/${rA}/${rC}`);
  const expectedHealthySub = Math.round((100 - (0.40 * rI + 0.32 * rA + 0.28 * rC)) * 10) / 10;
  assert.ok(Math.abs(hRes.subsystem_health_pct - expectedHealthySub) <= 0.15, `Expected true 40/32/28 avg ~${expectedHealthySub}%, got ${hRes.subsystem_health_pct}%`);

  // Dominance case: 1 IGBT instant overcurrent in last 15d pushes IGBT risk >= 35 (health <= 65%)
  const t5d = now - 5 * 86_400_000;
  const domAlarms = ih.classifyCriticalAlarms([{ ts: t5d, cleared_ts: t5d + 60_000, alarm_value: 0x0080 }], { now, requireSolarWindow: false });
  const domRes = ih.computeInverterHealth({
    inverter: 2,
    configured_slaves: [1, 2, 3, 4],
    nodes: [1, 2, 3, 4].map((s) => ({
      slave: s,
      peer: { is_online_now: true, sample_count: 50, last_param_ts_ms: now },
      critical_alarms: s === 1 ? domAlarms : ih.classifyCriticalAlarms([], { now }),
      stop_counts: {},
      is_online_now: true,
      last_param_ts_ms: now,
    })),
    now,
  });
  const dI = domRes.pillars.igbt.risk;
  const dA = domRes.pillars.ac_switchgear.risk;
  const dC = domRes.pillars.cooling.risk;
  const weightedOnly = 100 - (0.40 * dI + 0.32 * dA + 0.28 * dC);
  assert.ok(dI >= 25, `Expected IGBT risk >= 25, got ${dI}`);
  assert.ok(domRes.subsystem_health_pct < weightedOnly - 2.0, `Expected dominance guard to pull subsystem health below 40/32/28 avg (${weightedOnly.toFixed(1)}%), got ${domRes.subsystem_health_pct}%`);
});

test("v5c Flaw 2: raw un-gated pi_ana stop floods >15d ago inflict zero IGBT wear penalty", () => {
  const now = Date.UTC(2026, 11, 22, 4, 0, 0);
  const t60d = now - 60 * 86_400_000;
  const res = ih.computeInverterHealth({
    inverter: 8,
    configured_slaves: [1, 2, 3, 4],
    nodes: [1, 2, 3, 4].map((s) => ({
      slave: s,
      peer: { is_online_now: true, sample_count: 50, last_param_ts_ms: now },
      critical_alarms: ih.classifyCriticalAlarms([], { now }),
      stop_counts: s === 1 ? { pi_ana: 39, recent_15d: { pi_ana: 0 }, wear_gt15d: { pi_ana: 4.5 }, last_ts: { pi_ana: t60d } } : {},
      is_online_now: true,
      last_param_ts_ms: now,
    })),
    now,
  });
  assert.strictEqual(res.pillars.igbt.health_pct, 100, `Expected 0 IGBT wear penalty from raw pi_ana stop flood, got ${res.pillars.igbt.health_pct}%`);
});

test("v5c Flaw 3: calibration deadbands ignore mild Iac <= 2.5% and Vac <= 1.5%, while Iac >= 5% triggers Watch", () => {
  const now = Date.UTC(2026, 11, 22, 4, 0, 0);
  const cleanRes = ih.computeInverterHealth({
    inverter: 5,
    configured_slaves: [1, 2, 3, 4],
    nodes: [1, 2, 3, 4].map((s) => ({
      slave: s,
      peer: { iac_imbalance_7d_pct: 2.4, vac_imbalance_7d_pct: 1.4, is_online_now: true, sample_count: 50, last_param_ts_ms: now },
      critical_alarms: ih.classifyCriticalAlarms([], { now }),
      stop_counts: {},
      is_online_now: true,
      last_param_ts_ms: now,
    })),
    now,
  });
  assert.strictEqual(cleanRes.pillars.igbt.health_pct, 100, `Expected 100% IGBT at Iac=2.4%, got ${cleanRes.pillars.igbt.health_pct}%`);
  assert.strictEqual(cleanRes.pillars.ac_switchgear.health_pct, 100, `Expected 100% AC/K1 at Vac=1.4%/Iac=2.4%, got ${cleanRes.pillars.ac_switchgear.health_pct}%`);

  const highRes = ih.computeInverterHealth({
    inverter: 15,
    configured_slaves: [1, 2, 3, 4],
    nodes: [1, 2, 3, 4].map((s) => ({
      slave: s,
      peer: { iac_imbalance_7d_pct: s === 3 ? 7.6 : 1.0, vac_imbalance_7d_pct: 0.5, is_online_now: true, sample_count: 50, last_param_ts_ms: now },
      critical_alarms: ih.classifyCriticalAlarms([], { now }),
      stop_counts: {},
      is_online_now: true,
      last_param_ts_ms: now,
    })),
    now,
  });
  const node3 = highRes.nodes.find((n) => n.slave === 3);
  assert.ok(node3.igbt_risk >= 28 && node3.health_pct <= 72, `Expected N3 Watch (igbt_risk>=28, health<=72%) at Iac=7.6%, got risk=${node3.igbt_risk} health=${node3.health_pct}%`);
  assert.ok(highRes.pillars.igbt.health_pct < 80, `Expected aggregated IGBT pillar <80% at N3 Iac=7.6% (got ${highRes.pillars.igbt.health_pct}%)`);
  assert.ok(highRes.pillars.ac_switchgear.health_pct < 100, `Expected Iac=7.6% to also contribute to AC/K1, got ${highRes.pillars.ac_switchgear.health_pct}%`);
});

test("v5c per-subsystem cutoffBySubsystem clears pre-replacement K1 alarms without wiping IGBT alarms", () => {
  const base = Date.UTC(2026, 10, 1, 4, 0, 0); // 12:00 PHT
  const k1ResetTs = base + 10 * 86_400_000;
  const rows = [
    { ts: base + 1 * 86_400_000, cleared_ts: base + 1 * 86_400_000 + 60_000, alarm_value: 0x0100 }, // pre-K1 AC/K1 fault -> cleared
    { ts: base + 2 * 86_400_000, cleared_ts: base + 2 * 86_400_000 + 60_000, alarm_value: 0x0080 }, // pre-K1 IGBT fault -> kept!
    { ts: base + 12 * 86_400_000, cleared_ts: base + 12 * 86_400_000 + 60_000, alarm_value: 0x0100 }, // post-K1 AC/K1 fault -> kept!
  ];
  const res = ih.classifyCriticalAlarms(rows, {
    cutoffMs: 0,
    cutoffBySubsystem: { all: 0, ac_switchgear: k1ResetTs, igbt: 0 },
    now: base + 15 * 86_400_000,
    requireSolarWindow: false,
  });
  assert.strictEqual(res.by_bit[8].episodes, 1, "Only post-replacement 0x0100 alarm must remain");
  assert.strictEqual(res.by_bit[7].episodes, 1, "Pre-K1-replacement 0x0080 IGBT alarm must be preserved");
  assert.strictEqual(res.total_episodes, 2);
});

console.log(`\n[inverterHealthCore.test.js] ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
