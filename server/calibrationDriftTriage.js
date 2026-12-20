"use strict";

/**
 * Pure telemetry-based calibration drift triage & linear scale-factor helpers.
 *
 * Ranks all configured (inverter, node) pairs using live poller frames (when
 * actively generating) or recent midday `inverter_5min_param` snapshots so field
 * engineers can focus recalibration on drifted nodes instead of manually tuning
 * all 94 modules.
 *
 * Pure module — no DB, no Modbus, no Express dependencies.
 */

const KNOWN_INVERTERS_MAX = 27;
const KNOWN_NODES_PER_INV = [1, 2, 3, 4];
const LIVE_FRESH_MS = 120_000;
const MIN_ACTIVE_PAC_W = 20_000;
const MIN_IAC_EVAL_A = 100;
const MIN_REACTIVE_PAC_W = 50_000;
const MIN_DC_EFF_W = 40_000;

const PWR_RED_BIT_DEFS = Object.freeze([
  Object.freeze({ mask: 0x0002, label: "Modbus APC" }),
  Object.freeze({ mask: 0x0004, label: "P-vs-F" }),
  Object.freeze({ mask: 0x0008, label: "Grid Fault" }),
  Object.freeze({ mask: 0x0010, label: "High Vdc" }),
  Object.freeze({ mask: 0x0020, label: "Heatsink Temp" }),
  Object.freeze({ mask: 0x0040, label: "P-vs-V" }),
  Object.freeze({ mask: 0x0080, label: "Board Temp" }),
  Object.freeze({ mask: 0x0400, label: "Fans" }),
]);

function _num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function _round(v, digits = 2) {
  if (v == null || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function _median(nums) {
  if (!nums || !nums.length) return null;
  const s = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Decode input register 30117 power-reduction bitfield into human-readable tags.
 */
function decodePowerReductionBits(bits) {
  const raw = _num(bits);
  if (raw == null || raw <= 0) return [];
  const mask = raw | 0;
  const tags = [];
  for (const d of PWR_RED_BIT_DEFS) {
    if ((mask & d.mask) !== 0) tags.push(d.label);
  }
  return tags;
}

/**
 * Compute target integer scale factor for linear calibration registers (81..90).
 * Target = round(currentFactor * (meterValue / liveValue)).
 */
function computeLinearScaleTarget({ currentFactor, liveValue, meterValue, maxDeltaPct = 50 }) {
  const cur = _num(currentFactor);
  const live = _num(liveValue);
  const meter = _num(meterValue);
  const guard = _num(maxDeltaPct) ?? 50;

  if (cur == null || cur <= 0 || live == null || live <= 0 || meter == null || meter <= 0) {
    return { ok: false, error: "positive currentFactor, liveValue, and meterValue required" };
  }

  const rawTarget = Math.round(cur * (meter / live));
  const clamped = Math.max(1, Math.min(65535, rawTarget));
  const delta = clamped - Math.round(cur);
  const deltaPct = _round(((clamped - cur) / cur) * 100, 2);

  return {
    ok: true,
    current_factor: Math.round(cur),
    target_factor: clamped,
    delta,
    delta_pct: deltaPct,
    exceeds_range_guard: Math.abs(deltaPct) > guard,
    unchanged: clamped === Math.round(cur),
  };
}

function _configuredNodes(ipConfig) {
  const inverters = ipConfig?.inverters || {};
  const units = ipConfig?.units || {};
  const out = [];
  const sortedInvs = Object.keys(inverters)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= KNOWN_INVERTERS_MAX)
    .sort((a, b) => a - b);

  for (const inv of sortedInvs) {
    const ip = String(inverters[inv] ?? inverters[String(inv)] ?? "").trim();
    if (!ip) continue;
    const rawUnits = units[inv] ?? units[String(inv)];
    // Preserve explicitly empty `units: []` as disabled — never re-enable 4 nodes.
    const unitList = Array.isArray(rawUnits)
      ? rawUnits.map(Number).filter((s) => KNOWN_NODES_PER_INV.includes(s)).sort((a, b) => a - b)
      : KNOWN_NODES_PER_INV.slice();
    for (const slave of unitList) {
      out.push({ inverter: inv, ip, slave });
    }
  }
  return out;
}

function _pickNodeSample(inv, ip, slave, liveData, dbRowMap, nowMs) {
  const live = liveData ? liveData[`${inv}_${slave}`] : null;
  if (live && Number(live.online || 0) === 1) {
    const ts = _num(live.ts) || 0;
    const pacW = _num(live.pac);
    const vac1 = _num(live.vac1);
    const vac2 = _num(live.vac2);
    const vac3 = _num(live.vac3);
    const hasVac = vac1 != null && vac2 != null && vac3 != null && (vac1 + vac2 + vac3) > 300;
    if ((nowMs - ts) <= LIVE_FRESH_MS && pacW != null && pacW >= MIN_ACTIVE_PAC_W && hasVac) {
      return {
        source: "live",
        ts_ms: ts,
        date_local: live.day || null,
        slot_index: null,
        pac_w: pacW,
        pdc_w: _num(live.pdc),
        vdc_v: _num(live.vdc),
        idc_a: _num(live.idc),
        vac1_v: vac1,
        vac2_v: vac2,
        vac3_v: vac3,
        iac1_a: _num(live.iac1),
        iac2_a: _num(live.iac2),
        iac3_a: _num(live.iac3),
        qac_var: _num(live.qac_var),
        cosphi: _num(live.cosphi),
        temp_c: _num(live.temp_c),
        tempint_c: _num(live.tempint_c),
        power_reduction_bits: _num(live.power_reduction_bits),
        power_reduction_pct: _num(live.power_reduction_pct),
      };
    }
  }

  const dbRow = dbRowMap.get(`${ip}|${slave}`);
  if (dbRow) {
    return {
      source: "db_5min",
      ts_ms: _num(dbRow.ts_ms),
      date_local: dbRow.date_local || null,
      slot_index: _num(dbRow.slot_index),
      pac_w: _num(dbRow.pac_w),
      pdc_w: _num(dbRow.pdc_w),
      vdc_v: _num(dbRow.vdc_v),
      idc_a: _num(dbRow.idc_a),
      vac1_v: _num(dbRow.vac1_v),
      vac2_v: _num(dbRow.vac2_v),
      vac3_v: _num(dbRow.vac3_v),
      iac1_a: _num(dbRow.iac1_a),
      iac2_a: _num(dbRow.iac2_a),
      iac3_a: _num(dbRow.iac3_a),
      qac_var: _num(dbRow.qac_var_avg),
      cosphi: _num(dbRow.cosphi),
      temp_c: _num(dbRow.temp_c),
      tempint_c: _num(dbRow.tempint_c_avg),
      power_reduction_bits: _num(dbRow.power_reduction_bits_last),
      power_reduction_pct: _num(dbRow.power_reduction_pct_last),
    };
  }

  return null;
}

/**
 * Analyze telemetry across all configured inverter nodes and rank calibration drift.
 */
function analyzeCalibrationDrift({ ipConfig, liveData = {}, recent5MinRows = [], nowMs = Date.now() }) {
  const configured = _configuredNodes(ipConfig);

  const dbRowMap = new Map();
  for (const r of (recent5MinRows || [])) {
    const ip = String(r?.inverter_ip || "").trim();
    const slave = Number(r?.slave);
    if (!ip || !Number.isInteger(slave)) continue;
    const key = `${ip}|${slave}`;
    const prev = dbRowMap.get(key);
    if (!prev || Number(r.ts_ms || 0) > Number(prev.ts_ms || 0)) {
      dbRowMap.set(key, r);
    }
  }

  // Pass 1: collect sample & Vac average per configured node
  const rawNodes = configured.map(({ inverter, ip, slave }) => {
    const sample = _pickNodeSample(inverter, ip, slave, liveData, dbRowMap, nowMs);
    let vacAvg = null;
    if (sample && sample.vac1_v != null && sample.vac2_v != null && sample.vac3_v != null) {
      const m = (sample.vac1_v + sample.vac2_v + sample.vac3_v) / 3;
      if (m > 100) vacAvg = m;
    }
    return { inverter, ip, slave, sample, vacAvg };
  });

  // Compute per-cabinet busbar Vac median (prefer live samples when >=2 live nodes exist)
  const cabLiveVacs = new Map();
  const cabAllVacs = new Map();
  for (const n of rawNodes) {
    if (n.vacAvg == null) continue;
    if (n.sample?.source === "live") {
      if (!cabLiveVacs.has(n.inverter)) cabLiveVacs.set(n.inverter, []);
      cabLiveVacs.get(n.inverter).push(n.vacAvg);
    }
    if (!cabAllVacs.has(n.inverter)) cabAllVacs.set(n.inverter, []);
    cabAllVacs.get(n.inverter).push(n.vacAvg);
  }
  const cabMedVac = new Map();
  for (const [inv, allVals] of cabAllVacs.entries()) {
    const liveVals = cabLiveVacs.get(inv) || [];
    const pool = liveVals.length >= 2 ? liveVals : allVals;
    if (pool.length >= 2) cabMedVac.set(inv, _median(pool));
  }

  // Pass 2: score each node across Vac, Iac, Reactive, DC efficiency, and Thermal derating
  const nodes = [];
  let liveCount = 0;
  let dbCount = 0;

  for (const item of rawNodes) {
    const { inverter, ip, slave, sample, vacAvg } = item;
    if (!sample) {
      nodes.push({
        inverter,
        ip,
        slave,
        source: "none",
        priority: "no_data",
        severity_score: -1,
        vac_status: "no_data",
        iac_status: "no_data",
        reactive_status: "no_data",
        dc_status: "no_data",
        thermal_status: "no_data",
        early_clip_risk: false,
        pwr_flags: [],
        reasons: ["No recent active telemetry"],
        recommended_action: "Wait for daytime telemetry or verify comms",
      });
      continue;
    }

    if (sample.source === "live") liveCount++;
    else if (sample.source === "db_5min") dbCount++;

    const reasons = [];
    const actions = [];
    let score = 0;

    // 1. Vac calibration drift (intra-cabinet delta, phase spread, overvoltage Q-V risk)
    let vacStatus = "ok";
    let vacMax = null;
    let vacPhaseSpread = null;
    let vacCabDelta = null;
    const cabMed = cabMedVac.get(inverter) ?? null;

    if (sample.vac1_v != null && sample.vac2_v != null && sample.vac3_v != null && vacAvg != null) {
      const vacs = [sample.vac1_v, sample.vac2_v, sample.vac3_v];
      vacMax = Math.max(...vacs);
      const vacMin = Math.min(...vacs);
      vacPhaseSpread = _round(vacMax - vacMin, 2);
      if (cabMed != null) vacCabDelta = _round(vacAvg - cabMed, 2);
      const absCab = Math.abs(vacCabDelta || 0);

      if (absCab >= 4.0 || vacPhaseSpread >= 5.0 || vacMax >= 224.0) {
        vacStatus = "priority";
        score += 30;
        actions.push("Cabinet Vac sync (F_E_Vac1-3)");
      } else if (absCab >= 2.0 || vacPhaseSpread >= 3.0 || vacMax >= 220.0) {
        vacStatus = "watch";
        score += 15;
        actions.push("Verify Vac vs multimeter");
      }

      if (absCab >= 2.0) {
        reasons.push(`Cabinet Vac Δ ${vacCabDelta > 0 ? "+" : ""}${vacCabDelta.toFixed(1)} V vs siblings`);
      }
      if (vacPhaseSpread >= 3.0) {
        reasons.push(`Vac phase spread ${vacPhaseSpread.toFixed(1)} V`);
      }
      if (vacMax >= 220.0) {
        reasons.push(`High Vac ${vacMax.toFixed(1)} V (near 225.7 V Q-V trigger)`);
      }
    }

    // 2. Iac spread & premature 400 A ceiling clipping
    let iacStatus = "ok";
    let iacAvg = null;
    let iacMax = null;
    let iacSpreadA = null;
    let iacSpreadPct = null;
    let earlyClipRisk = false;

    if (sample.iac1_a != null && sample.iac2_a != null && sample.iac3_a != null) {
      const iacs = [sample.iac1_a, sample.iac2_a, sample.iac3_a];
      iacAvg = _round((iacs[0] + iacs[1] + iacs[2]) / 3, 1);
      iacMax = _round(Math.max(...iacs), 1);
      const iacMin = Math.min(...iacs);
      iacSpreadA = _round(iacMax - iacMin, 1);
      if (iacAvg >= MIN_IAC_EVAL_A) {
        iacSpreadPct = _round((iacSpreadA / iacAvg) * 100, 2);
        earlyClipRisk = iacMax >= 395 && iacSpreadA >= 8;
        if (earlyClipRisk || iacSpreadPct >= 4.5) {
          iacStatus = "priority";
          score += earlyClipRisk ? 45 : 35;
          actions.unshift(
            earlyClipRisk
              ? "Calibrate F_E_Iac1-3 (1 phase hitting 400 A early)"
              : "Calibrate F_E_Iac1-3 (3-phase imbalance)"
          );
        } else if (iacSpreadPct >= 2.5) {
          iacStatus = "watch";
          score += 18;
          actions.push("Clamp-check Iac1-3");
        }
        if (earlyClipRisk) {
          reasons.push(`Early 400 A clip (${iacs.map((x) => x.toFixed(0)).join("/")} A)`);
        } else if (iacSpreadPct >= 2.5) {
          reasons.push(`Iac spread ${iacSpreadPct.toFixed(1)}% (${iacSpreadA.toFixed(1)} A)`);
        }
      }
    }

    // 3. Reactive power / Q-V drift
    let reactiveStatus = "ok";
    const qacKvar = sample.qac_var != null ? _round(sample.qac_var / 1000, 2) : null;
    if (sample.pac_w != null && sample.pac_w >= MIN_REACTIVE_PAC_W) {
      const absQ = qacKvar != null ? Math.abs(qacKvar) : 0;
      const cos = sample.cosphi != null && sample.cosphi > 0 ? sample.cosphi : null;
      if (absQ >= 12 || (cos != null && cos < 0.985)) {
        reactiveStatus = "priority";
        score += 25;
        actions.push("Check Q / C1n-C3n filter caps & comp_reactiva");
      } else if (absQ >= 5 || (cos != null && cos < 0.995)) {
        reactiveStatus = "watch";
        score += 12;
        actions.push("Verify reactive Q zero");
      }
      if (absQ >= 5) reasons.push(`Reactive Q ${qacKvar > 0 ? "+" : ""}${qacKvar.toFixed(1)} kVAr`);
      if (cos != null && cos < 0.995) reasons.push(`CosPhi ${cos.toFixed(3)}`);
    }

    // 4. DC->AC efficiency outlier (F_E_Vpv / F_E_Ipv drift)
    let dcStatus = "ok";
    let effPct = null;
    if (sample.pdc_w != null && sample.pdc_w >= MIN_DC_EFF_W && sample.pac_w != null && sample.pac_w >= MIN_DC_EFF_W) {
      effPct = _round((sample.pac_w / sample.pdc_w) * 100, 2);
      if (effPct > 99.8 || effPct < 92.0) {
        dcStatus = "priority";
        score += 20;
        actions.push("Check F_E_Vpv / F_E_Ipv");
        reasons.push(`Implausible DC-AC eff ${effPct.toFixed(1)}%`);
      } else if (effPct > 99.2 || effPct < 94.5) {
        dcStatus = "watch";
        score += 10;
        actions.push("Verify Vdc/Idc vs meter");
        reasons.push(`DC-AC eff outlier ${effPct.toFixed(1)}%`);
      }
    }

    // 5. Thermal derating & power-reduction flags
    let thermalStatus = "ok";
    const pwrBits = sample.power_reduction_bits != null ? (sample.power_reduction_bits | 0) : 0;
    const pwrFlags = decodePowerReductionBits(pwrBits);
    const hasBoardOrFan = (pwrBits & (0x0080 | 0x0400)) !== 0;
    const hasHeatsinkDerate = (pwrBits & 0x0020) !== 0;

    if (hasBoardOrFan || (sample.temp_c != null && sample.temp_c >= 76) || (sample.tempint_c != null && sample.tempint_c >= 75)) {
      thermalStatus = "priority";
      score += 25;
      actions.push("Clean cabinet filters & check fans");
    } else if (hasHeatsinkDerate || (sample.temp_c != null && sample.temp_c >= 70) || (sample.tempint_c != null && sample.tempint_c >= 68)) {
      thermalStatus = "watch";
      score += 12;
      actions.push("Inspect cooling & airflow");
    }
    if (sample.temp_c != null && sample.temp_c >= 70) {
      reasons.push(`Heatsink ${sample.temp_c.toFixed(0)} °C`);
    }
    if (sample.tempint_c != null && sample.tempint_c >= 68) {
      reasons.push(`Board TempINT ${sample.tempint_c.toFixed(0)} °C`);
    }
    if (pwrFlags.length) {
      const redTxt = sample.power_reduction_pct != null ? ` (${sample.power_reduction_pct}%)` : "";
      reasons.push(`RedFlags: ${pwrFlags.join(", ")}${redTxt}`);
    }

    const statuses = [vacStatus, iacStatus, reactiveStatus, dcStatus, thermalStatus];
    const priority = statuses.includes("priority")
      ? "priority"
      : (statuses.includes("watch") ? "watch" : "ok");

    nodes.push({
      inverter,
      ip,
      slave,
      source: sample.source,
      ts_ms: sample.ts_ms,
      date_local: sample.date_local,
      slot_index: sample.slot_index,
      priority,
      severity_score: Math.min(100, score),
      vac_status: vacStatus,
      iac_status: iacStatus,
      reactive_status: reactiveStatus,
      dc_status: dcStatus,
      thermal_status: thermalStatus,
      vac1_v: _round(sample.vac1_v, 1),
      vac2_v: _round(sample.vac2_v, 1),
      vac3_v: _round(sample.vac3_v, 1),
      vac_avg_v: _round(vacAvg, 1),
      vac_max_v: _round(vacMax, 1),
      vac_phase_spread_v: vacPhaseSpread,
      vac_cabinet_delta_v: vacCabDelta,
      iac1_a: _round(sample.iac1_a, 1),
      iac2_a: _round(sample.iac2_a, 1),
      iac3_a: _round(sample.iac3_a, 1),
      iac_avg_a: iacAvg,
      iac_max_a: iacMax,
      iac_spread_a: iacSpreadA,
      iac_spread_pct: iacSpreadPct,
      early_clip_risk: earlyClipRisk,
      pac_kw: sample.pac_w != null ? _round(sample.pac_w / 1000, 1) : null,
      pdc_kw: sample.pdc_w != null ? _round(sample.pdc_w / 1000, 1) : null,
      eff_pct: effPct,
      qac_kvar: qacKvar,
      cosphi: sample.cosphi != null ? _round(sample.cosphi, 3) : null,
      temp_c: sample.temp_c != null ? _round(sample.temp_c, 1) : null,
      tempint_c: sample.tempint_c != null ? _round(sample.tempint_c, 1) : null,
      power_reduction_bits: pwrBits,
      power_reduction_pct: sample.power_reduction_pct,
      pwr_flags: pwrFlags,
      reasons: reasons.length ? reasons : ["Within normal tolerances"],
      recommended_action: actions.length ? Array.from(new Set(actions)).join(" · ") : "No recalibration needed",
    });
  }

  const rank = { priority: 0, watch: 1, ok: 2, no_data: 3 };
  nodes.sort((a, b) => {
    const rDiff = (rank[a.priority] ?? 9) - (rank[b.priority] ?? 9);
    if (rDiff !== 0) return rDiff;
    const sDiff = (b.severity_score ?? -1) - (a.severity_score ?? -1);
    if (sDiff !== 0) return sDiff;
    if (a.inverter !== b.inverter) return a.inverter - b.inverter;
    return a.slave - b.slave;
  });

  const summary = {
    total_nodes: nodes.length,
    with_data: nodes.filter((n) => n.priority !== "no_data").length,
    live_nodes: liveCount,
    db_nodes: dbCount,
    priority_count: nodes.filter((n) => n.priority === "priority").length,
    watch_count: nodes.filter((n) => n.priority === "watch").length,
    ok_count: nodes.filter((n) => n.priority === "ok").length,
    no_data_count: nodes.filter((n) => n.priority === "no_data").length,
    early_clip_count: nodes.filter((n) => n.early_clip_risk).length,
    vac_drift_count: nodes.filter((n) => n.vac_status === "priority" || n.vac_status === "watch").length,
    iac_drift_count: nodes.filter((n) => n.iac_status === "priority" || n.iac_status === "watch").length,
    reactive_drift_count: nodes.filter((n) => n.reactive_status === "priority" || n.reactive_status === "watch").length,
    dc_drift_count: nodes.filter((n) => n.dc_status === "priority" || n.dc_status === "watch").length,
    thermal_derate_count: nodes.filter((n) => n.thermal_status === "priority" || n.thermal_status === "watch").length,
  };

  let sourceMode = "none";
  if (liveCount > 0 && dbCount > 0) sourceMode = "mixed";
  else if (liveCount > 0) sourceMode = "live";
  else if (dbCount > 0) sourceMode = "db_5min";

  return {
    ok: true,
    available: true,
    generated_at_ms: nowMs,
    source_mode: sourceMode,
    summary,
    nodes,
  };
}

module.exports = {
  PWR_RED_BIT_DEFS,
  decodePowerReductionBits,
  computeLinearScaleTarget,
  analyzeCalibrationDrift,
};
