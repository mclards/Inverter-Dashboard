"use strict";

/**
 * inverterHealthService.js — Whole-Inverter Health DB Aggregator (Archive-Aware),
 * Historical Backfill, Maintenance Ledger, Trend Snapshots & Export Data Builder
 *
 * Utilizes ALL existing plant data history:
 *   • Hot `adsi.db` + monthly archive shards `db/archive/YYYY-MM.db`
 *     (`alarms` + `inverter_stop_reasons` via archive-aware queries)
 *   • `inverter_stop_reasons_std` + lifetime `inverter_stop_histogram` (ARRAYHISTMOTPARO)
 *   • `inverter_5min_param` (date-indexed bulk scan for peer thermal/yield/insulation/imbalance)
 *   • `daily_report` (14-day + full-history availability & performance trends)
 *   • `igbt_thermal_baseline` (YoY thermal drift & collection progress)
 *   • `inverter_counter_state`, `inverter_firmware_state`, `apc_verify_log`, `grid_control_verify_log`
 *   • `inverter_maintenance_log` (intervention timeline & optional baseline reset)
 *   • `inverter_health_snapshot` (trend history + startup backfill from existing plant history)
 *
 * All database and environment dependencies are injected via `ctx` so this
 * module can be unit- and integration-tested against temporary SQLite DBs.
 */

const fs = require("fs");
const path = require("path");
const inverterHealth = require("./inverterHealth");
const acContactor = require("./acContactorHealth");
const igbtHealth = require("./igbtHealth");
const criticalAlarmPatterns = require("./criticalAlarmPatterns");
const { MOTIVE_LABELS_STD } = require("./motiveLabelsStd");
const { getTargetSerial, lookupSerialOrigin } = require("./serialFixedMap");
const serialNumber = require("./serialNumber");

const DEFAULT_WINDOW_DAYS = 90;
const PEER_WINDOW_DAYS = 14;
const CONEX_WINDOW_DAYS = 30;
const SNAPSHOT_RETAIN_DAYS = 365;
const BACKFILL_MAX_DAYS = 180;
const READAT_DEDUP_BUCKET_MS = 5 * 60 * 1000;
const HEALTH_MODEL_VERSION = "3"; // v3: field-inspection & long-downtime (>=5m) critical alarms only

const VALID_SUBSYSTEMS = new Set([
  "all",
  "igbt",
  "ac_switchgear",
  "cooling",
  "dc_insulation",
  "control_comms",
  "capacity_redundancy",
]);

const VALID_RECORD_TYPES = new Set([
  "maintenance",
  "spare_part",
  "pms",
]);

function _manilaDateDaysAgo(nowMs, daysAgo) {
  const manilaMs = Number(nowMs) + 8 * 3600 * 1000 - Number(daysAgo || 0) * 86_400_000;
  const d = new Date(manilaMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function _manilaEndOfDayMs(dateStr) {
  // End of Manila local day YYYY-MM-DD 23:59:59.999+08:00
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ""));
  if (!m) return Date.now();
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 15, 59, 59, 999);
}

function _safeAll(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params);
  } catch (_) {
    return [];
  }
}

function _safeGet(db, sql, params = []) {
  try {
    return db.prepare(sql).get(...params);
  } catch (_) {
    return null;
  }
}

function _motiveLabel(code) {
  return MOTIVE_LABELS_STD[Number(code)] || `MOTIVO_${code}`;
}

/**
 * Extract 4-digit build year from standard 12-char INGECON SUN Motorola serials
 * e.g. `400152914R91` -> 2014, `400152915R01` -> 2015, `400152A17R53` -> 2017,
 * `400152A19R01` -> 2019, `400152A25R01` -> 2025.
 */
function parseIngeconSerialYear(serial) {
  const s = String(serial || "").trim().toUpperCase();
  if (!s) return null;
  const m = /^400152[0-9A-Z](\d{2})R/.exec(s);
  if (m) {
    const yr = 2000 + Number(m[1]);
    if (yr >= 2010 && yr <= 2039) return yr;
  }
  const m2 = /^400152(\d{2})/.exec(s);
  if (m2) {
    const yr = 2000 + Number(m2[1]);
    if (yr >= 2010 && yr <= 2039) return yr;
  }
  return null;
}

/**
 * Determine whether a node's Power Block is a newer replacement vs original
 * factory hardware by comparing observed/logged serials against the locked
 * original serial map (`FIXED_SERIAL_MAP`, old -> newer) alongside logged
 * `INV-PB` Power Block replacements and lifetime energy counter context.
 */
function classifyNodePowerBlock({
  inverter,
  slave,
  liveSerial = null,
  serialLogs = [],
  pbMaintRow = null,
  etotalKwh = null,
} = {}) {
  const originalSerial = getTargetSerial(inverter, slave);
  const originalYear = parseIngeconSerialYear(originalSerial);
  const cleanLive = String(liveSerial || "").trim();

  let verifiedBySerial = false;
  let observedSerial = null;
  let observedYear = null;
  let relocatedFrom = null;
  let serialStatus = "original";

  if (cleanLive && originalSerial && cleanLive !== originalSerial) {
    observedSerial = cleanLive;
    observedYear = parseIngeconSerialYear(cleanLive);
    const origin = lookupSerialOrigin(cleanLive);
    if (!origin && (observedYear == null || originalYear == null || observedYear > originalYear)) {
      verifiedBySerial = true;
      serialStatus = "newer_serial";
    } else if (origin && (origin.inverter !== Number(inverter) || Number(origin.node) !== Number(slave))) {
      serialStatus = "relocated";
      relocatedFrom = `INV ${origin.inverter} N${origin.node}`;
    } else if (observedYear != null && originalYear != null && observedYear > originalYear) {
      verifiedBySerial = true;
      serialStatus = "newer_serial";
    } else {
      serialStatus = "changed_serial";
    }
  } else if (Array.isArray(serialLogs) && serialLogs.length > 0) {
    // Check historical serial_change_log for an observed foreign newer serial prior to re-serialization
    for (const log of serialLogs) {
      const oldS = String(log.old_serial || "").trim();
      if (!oldS || oldS === originalSerial) continue;
      const oldYr = parseIngeconSerialYear(oldS);
      if (log.origin_inverter == null && oldYr != null && originalYear != null && oldYr > originalYear) {
        verifiedBySerial = true;
        observedSerial = oldS;
        observedYear = oldYr;
        serialStatus = "newer_serial_logged";
        break;
      }
    }
  }

  const isRecordedNewPb = Boolean(pbMaintRow);
  const installedDate = pbMaintRow?.performed_at_ms
    ? _manilaDateDaysAgo(pbMaintRow.performed_at_ms, 0)
    : null;
  const isNewPowerBlock = Boolean(verifiedBySerial || isRecordedNewPb);

  let status = "original";
  if (verifiedBySerial) status = "verified_new";
  else if (isRecordedNewPb) status = "new_power_block";
  else if (serialStatus === "relocated") status = "relocated";

  return {
    status,
    is_new_power_block: isNewPowerBlock,
    verified_by_serial: verifiedBySerial,
    serial_status: serialStatus,
    original_serial: originalSerial,
    original_year: originalYear,
    observed_serial: observedSerial,
    observed_year: observedYear,
    installed_date: installedDate,
    etotal_kwh: Number.isFinite(Number(etotalKwh)) ? Number(etotalKwh) : null,
    relocated_from: relocatedFrom,
  };
}

function _escapeCsv(v) {
  const s = String(v == null ? "" : v);
  return (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r"))
    ? `"${s.replace(/"/g, '""')}"`
    : s;
}

/**
 * Parse windowDays from query param / option.
 * Supports: "all" | 0 (entire archive-aware plant history), or integer days [7..3650].
 */
function parseHealthWindowOption(raw) {
  if (raw === "all" || raw === "ALL" || raw === 0 || raw === "0") {
    return { allHistory: true, windowDays: 0, label: "All History" };
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    return { allHistory: false, windowDays: DEFAULT_WINDOW_DAYS, label: `${DEFAULT_WINDOW_DAYS} days` };
  }
  const clamped = Math.max(7, Math.min(3650, Math.floor(n)));
  return { allHistory: false, windowDays: clamped, label: `${clamped} days` };
}

/**
 * Load effective maintenance reset cutoffs per (inverter, slave, subsystem).
 */
function loadMaintenanceResetCutoffs(db) {
  const rows = _safeAll(db, `
    SELECT inverter, slave, subsystem, MAX(performed_at_ms) AS reset_ts
      FROM inverter_maintenance_log
     WHERE reset_baseline = 1
     GROUP BY inverter, slave, subsystem
  `);
  const map = new Map();
  for (const r of rows) {
    const key = `${Number(r.inverter)}|${Number(r.slave || 0)}|${String(r.subsystem || "all")}`;
    map.set(key, Number(r.reset_ts || 0));
  }
  return function getEffectiveCutoff(inv, slave, subsystem, baseCutoffMs) {
    let eff = Number(baseCutoffMs) || 0;
    const keys = [
      `${inv}|0|all`,
      `${inv}|0|${subsystem}`,
      `${inv}|${slave}|all`,
      `${inv}|${slave}|${subsystem}`,
    ];
    for (const k of keys) {
      const ts = map.get(k);
      if (ts && ts > eff) eff = ts;
    }
    return eff;
  };
}

/**
 * Compute 7-day rolling under-load Iac & Vac imbalance per (ip|slave) in one
 * bulk date-indexed query. Used by both Whole-Inverter and IGBT/Contactor endpoints.
 */
function loadRollingImbalance7d(db, nowMs = Date.now()) {
  const dateCutoff = _manilaDateDaysAgo(nowMs, 7);
  const rows = _safeAll(db, `
    SELECT inverter_ip, slave, iac1_a, iac2_a, iac3_a, vac1_v, vac2_v, vac3_v, ts_ms
      FROM inverter_5min_param
     WHERE date_local >= ?
  `, [dateCutoff]);

  const byNode = new Map();
  for (const r of rows) {
    const key = `${r.inverter_ip}|${Number(r.slave)}`;
    let arr = byNode.get(key);
    if (!arr) {
      arr = [];
      byNode.set(key, arr);
    }
    arr.push(r);
  }

  const out = new Map();
  for (const [key, list] of byNode) {
    const iacRes = igbtHealth.medianImbalanceWithCount(list);
    const vacPct = acContactor.vacImbalanceUnderLoad(list);
    let lastTs = null;
    for (const r of list) {
      const ts = Number(r.ts_ms);
      if (Number.isFinite(ts) && (lastTs == null || ts > lastTs)) lastTs = ts;
    }
    out.set(key, {
      iac_imbalance_pct: iacRes.value,
      iac_sample_count: iacRes.sample_count,
      vac_imbalance_pct: vacPct,
      last_param_ts_ms: lastTs,
    });
  }
  return out;
}

function _resolveFleetInventory(ipConfig, totalInverters = 27) {
  const invMap = ipConfig?.inverters || {};
  const unitsMap = ipConfig?.units || {};
  const out = [];
  const keys = Object.keys(invMap).map(Number).filter((n) => Number.isFinite(n) && n >= 1);
  const maxInv = Math.max(totalInverters, keys.length ? Math.max(...keys) : 0);

  for (let inv = 1; inv <= maxInv; inv++) {
    const ip = String(invMap[String(inv)] || invMap[inv] || "").trim();
    const rawUnits = unitsMap[String(inv)] ?? unitsMap[inv];
    const configuredSlaves = Array.isArray(rawUnits)
      ? [...new Set(rawUnits.map(Number).filter((s) => Number.isFinite(s) && s >= 1 && s <= 4))].sort((a, b) => a - b)
      : (ip ? [1, 2, 3, 4] : []);
    out.push({ inverter: inv, ip, configured_slaves: configuredSlaves });
  }
  return out;
}

/**
 * Load ALL alarms archive-aware across hot DB + monthly archive shards.
 */
function _loadAlarmsArchiveAware(ctx, cutoffMs, nowMs, inverter = null) {
  if (typeof ctx.queryAllAlarmsArchiveAware === "function") {
    try {
      return ctx.queryAllAlarmsArchiveAware(cutoffMs, nowMs, inverter ? { inverter } : {});
    } catch (_) {}
  }
  const db = ctx.db;
  if (inverter) {
    return _safeAll(db, `
      SELECT id, ts, cleared_ts, inverter, unit, alarm_value
        FROM alarms
       WHERE inverter = ? AND (ts >= ? OR cleared_ts IS NULL)
       ORDER BY ts ASC
    `, [Number(inverter), cutoffMs]);
  }
  return _safeAll(db, `
    SELECT id, ts, cleared_ts, inverter, unit, alarm_value
      FROM alarms
     WHERE ts >= ? OR cleared_ts IS NULL
     ORDER BY ts ASC
  `, [cutoffMs]);
}

/**
 * Load ALL critical stop-reason events across:
 *   1. `inverter_stop_reasons_std` (hot DB)
 *   2. `inverter_stop_reasons` (hot DB + ALL archive shards via queryStopReasonsRangeArchiveAware)
 * Deduplicated per (ip, slave, motive, 5-min bucket).
 */
function _loadCriticalStopEventsBulk(ctx, cutoffMs, nowMs) {
  const db = ctx.db;
  const codes = inverterHealth.ALL_CRITICAL_STOP_MOTIVES;
  const ph = codes.map(() => "?").join(", ");

  const stdRows = _safeAll(db, `
    SELECT inverter_ip, slave, motive_code AS code, read_at_ms, timestamp_iso
      FROM inverter_stop_reasons_std
     WHERE read_at_ms >= ? AND read_at_ms <= ? AND motive_code IN (${ph})
  `, [cutoffMs, nowMs, ...codes]);

  let vdrRows = [];
  if (typeof ctx.queryStopReasonsRangeArchiveAware === "function") {
    try {
      vdrRows = ctx.queryStopReasonsRangeArchiveAware(cutoffMs, nowMs, codes) || [];
    } catch (_) {
      vdrRows = [];
    }
  } else {
    vdrRows = _safeAll(db, `
      SELECT inverter_ip, slave, motparo AS code, read_at_ms, event_at_ms
        FROM inverter_stop_reasons
       WHERE read_at_ms >= ? AND read_at_ms <= ? AND motparo IN (${ph})
    `, [cutoffMs, nowMs, ...codes]);
  }

  const seen = new Set();
  const byNode = new Map();
  const allEvents = [];
  const pushRow = (ip, slave, code, readAtMs, isoStr, source) => {
    const ts = Number(readAtMs || 0);
    const c = Number(code);
    const s = Number(slave);
    const bucket = Math.floor(ts / READAT_DEDUP_BUCKET_MS);
    const dedupKey = `${ip}|${s}|${c}|${bucket}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    const ev = {
      inverter_ip: ip,
      slave: s,
      motive_code: c,
      motive_name: _motiveLabel(c),
      read_at_ms: ts,
      timestamp_iso: isoStr || new Date(ts).toISOString(),
      source,
    };
    allEvents.push(ev);
    const nodeKey = `${ip}|${s}`;
    let list = byNode.get(nodeKey);
    if (!list) {
      list = [];
      byNode.set(nodeKey, list);
    }
    list.push(ev);
  };

  for (const r of stdRows) {
    pushRow(r.inverter_ip, r.slave, r.code, r.read_at_ms, r.timestamp_iso, "std");
  }
  for (const r of vdrRows) {
    const code = r.motparo != null ? r.motparo : r.code;
    const evMs = Number(r.event_at_ms);
    const iso = (Number.isFinite(evMs) && evMs > 0)
      ? new Date(evMs).toISOString()
      : new Date(Number(r.read_at_ms)).toISOString();
    pushRow(r.inverter_ip, r.slave, code, r.read_at_ms, iso, "vendor");
  }

  for (const list of byNode.values()) {
    list.sort((a, b) => b.read_at_ms - a.read_at_ms);
  }
  allEvents.sort((a, b) => b.read_at_ms - a.read_at_ms);
  return { byNode, allEvents };
}

/**
 * Load latest lifetime ARRAYHISTMOTPARO histogram per (ip|slave) for historical
 * NVRAM context (captures pre-dashboard lifetime stop totals stored inside the inverter).
 */
function _loadLifetimeHistograms(db) {
  const rows = _safeAll(db, `
    SELECT h.inverter_ip, h.slave, h.read_at_ms, h.total_count, h.counters_json
      FROM inverter_stop_histogram h
      JOIN (
        SELECT inverter_ip, slave, MAX(read_at_ms) AS max_ts
          FROM inverter_stop_histogram
         GROUP BY inverter_ip, slave
      ) m ON m.inverter_ip = h.inverter_ip AND m.slave = h.slave AND m.max_ts = h.read_at_ms
  `);
  const map = new Map();
  const criticalSet = new Set(inverterHealth.ALL_CRITICAL_STOP_MOTIVES);
  for (const r of rows) {
    let parsed = [];
    try { parsed = JSON.parse(r.counters_json || "[]"); } catch (_) { parsed = []; }
    const criticalTotals = {};
    let criticalSum = 0;
    if (Array.isArray(parsed)) {
      for (let code = 0; code < parsed.length; code++) {
        const cnt = Number(parsed[code] || 0);
        if (cnt > 0 && criticalSet.has(code)) {
          criticalTotals[_motiveLabel(code)] = cnt;
          criticalSum += cnt;
        }
      }
    }
    map.set(`${r.inverter_ip}|${Number(r.slave)}`, {
      read_at_ms: Number(r.read_at_ms),
      total_lifetime_stops: Number(r.total_count || 0),
      critical_lifetime_stops: criticalSum,
      critical_breakdown: criticalTotals,
    });
  }
  return map;
}

function _countStopsForNode(events, cutoffBySubsystem) {
  const counts = {
    thermal: 0,
    frama: 0,
    pi_ana: 0,
    iac_rms: 0,
    iac_inst: 0,
    error_fatal: 0,
    contactor: 0,
    varistors: 0,
    vin: 0,
    aisl_dc: 0,
    fus_dc: 0,
    dsp: 0,
    total_critical: 0,
  };
  if (!Array.isArray(events)) return counts;

  for (const e of events) {
    const c = Number(e.motive_code);
    const ts = Number(e.read_at_ms || 0);
    if ((c === 7 || c === 21) && ts >= cutoffBySubsystem.cooling) {
      counts.thermal++; counts.total_critical++;
    } else if ((c === 13 || c === 29 || c === 30) && ts >= cutoffBySubsystem.igbt) {
      counts.frama++; counts.total_critical++;
    } else if (c === 26 && ts >= cutoffBySubsystem.igbt) {
      counts.pi_ana++; counts.total_critical++;
    } else if (c === 6 && ts >= cutoffBySubsystem.igbt) {
      counts.iac_rms++; counts.total_critical++;
    } else if (c === 14 && ts >= cutoffBySubsystem.igbt) {
      counts.iac_inst++; counts.total_critical++;
    } else if (c === 28 && ts >= cutoffBySubsystem.igbt) {
      counts.error_fatal++; counts.total_critical++;
    } else if ((c === 22 || c === 23 || c === 24) && ts >= cutoffBySubsystem.ac_switchgear) {
      counts.contactor++; counts.total_critical++;
    } else if (c === 4 && ts >= cutoffBySubsystem.ac_switchgear) {
      counts.varistors++; counts.total_critical++;
    } else if (c === 1 && ts >= cutoffBySubsystem.dc_insulation) {
      counts.vin++; counts.total_critical++;
    } else if (c === 5 && ts >= cutoffBySubsystem.dc_insulation) {
      counts.aisl_dc++; counts.total_critical++;
    } else if ((c === 20 || c === 17) && ts >= cutoffBySubsystem.dc_insulation) {
      counts.fus_dc++; counts.total_critical++;
    } else if ((c === 8 || c === 16 || c === 18 || c === 25 || c === 27) && ts >= cutoffBySubsystem.control_comms) {
      counts.dsp++; counts.total_critical++;
    }
  }
  return counts;
}

/**
 * Inspect database + archive shards to report exact historical data span utilized.
 */
function getHistoryCoverageSummary(ctx) {
  const db = ctx.db;
  const archiveMonths = typeof ctx.listArchiveMonthKeys === "function"
    ? ctx.listArchiveMonthKeys()
    : [];
  const minReport = _safeGet(db, `SELECT MIN(date) AS d, MAX(date) AS mx, COUNT(DISTINCT date) AS days FROM daily_report`);
  const minParam = _safeGet(db, `SELECT MIN(date_local) AS d, MAX(date_local) AS mx, COUNT(DISTINCT date_local) AS days FROM inverter_5min_param`);
  const minAlarmHot = _safeGet(db, `SELECT MIN(ts) AS ts FROM alarms`);
  const minMaint = _safeGet(db, `SELECT MIN(performed_at_ms) AS ts, COUNT(*) AS cnt FROM inverter_maintenance_log`);
  const earliestArchive = archiveMonths.length > 0 ? `${archiveMonths[0]}-01` : null;
  const earliestMaint = minMaint?.ts ? _manilaDateDaysAgo(minMaint.ts, 0) : null;
  const candidates = [
    minReport?.d || null,
    minParam?.d || null,
    earliestArchive,
    minAlarmHot?.ts ? _manilaDateDaysAgo(minAlarmHot.ts, 0) : null,
    earliestMaint,
  ].filter(Boolean).sort();

  return {
    earliest_date: candidates[0] || null,
    archive_months: archiveMonths,
    archive_shard_count: archiveMonths.length,
    daily_report_days: Number(minReport?.days || 0),
    param_5min_days: Number(minParam?.days || 0),
    earliest_daily_report: minReport?.d || null,
    earliest_param_5min: minParam?.d || null,
    earliest_maintenance: earliestMaint,
    maintenance_records: Number(minMaint?.cnt || 0),
  };
}

/**
 * computeFleetInverterHealth(ctx, opts) → complete 27-inverter fleet assessment
 */
function computeFleetInverterHealth(ctx, opts = {}) {
  const db = ctx.db;
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const win = parseHealthWindowOption(opts.windowDays);
  const cutoffMs = win.allHistory ? 0 : (now - win.windowDays * 86_400_000);
  const ratedKw = Number(ctx.ratedKwPerNode) > 0 ? Number(ctx.ratedKwPerNode) : 249.41;

  const ipConfig = ctx.loadIpConfigFromDb ? ctx.loadIpConfigFromDb() : { inverters: {}, units: {} };
  const inventory = _resolveFleetInventory(ipConfig, Number(ctx.totalInverters) || 27);
  const getResetCutoff = loadMaintenanceResetCutoffs(db);

  // 1. Bulk 14-day (or full available if sparse) 5-min parameter query (date-indexed)
  const peerStartDate = _manilaDateDaysAgo(now, PEER_WINDOW_DAYS);
  let paramRows = _safeAll(db, `
    SELECT inverter_ip, slave, date_local, slot_index, ts_ms,
           vdc_v, idc_a, pdc_w, pac_w,
           vac1_v, vac2_v, vac3_v, iac1_a, iac2_a, iac3_a,
           temp_c, tempint_c_avg, tempint_c_max,
           zpos_kohm_min, zpos_kohm_last, zneg_kohm_min, zneg_kohm_last,
           vpv_p_v_avg, vpv_n_v_avg, power_reduction_bits_last
      FROM inverter_5min_param
     WHERE date_local >= ?
  `, [peerStartDate]);

  // If the last 14 days have zero 5-min param rows (e.g. offline/historical analysis DB),
  // fall back to the most recent 14 distinct dates present in inverter_5min_param!
  if (paramRows.length === 0) {
    const latestDateRow = _safeGet(db, `SELECT MAX(date_local) AS d FROM inverter_5min_param`);
    if (latestDateRow?.d) {
      const anchorMs = _manilaEndOfDayMs(latestDateRow.d);
      const fallbackStart = _manilaDateDaysAgo(anchorMs, PEER_WINDOW_DAYS);
      paramRows = _safeAll(db, `
        SELECT inverter_ip, slave, date_local, slot_index, ts_ms,
               vdc_v, idc_a, pdc_w, pac_w,
               vac1_v, vac2_v, vac3_v, iac1_a, iac2_a, iac3_a,
               temp_c, tempint_c_avg, tempint_c_max,
               zpos_kohm_min, zpos_kohm_last, zneg_kohm_min, zneg_kohm_last,
               vpv_p_v_avg, vpv_n_v_avg, power_reduction_bits_last
          FROM inverter_5min_param
         WHERE date_local >= ? AND date_local <= ?
      `, [fallbackStart, latestDateRow.d]);
    }
  }

  const peerMetricsMap = inverterHealth.computeFleetPeerMetrics(paramRows, {
    ratedKwPerNode: ratedKw,
    now,
    imbalanceWindowDays: 7,
  });

  let liveGeneratingNodes = 0;
  for (const m of peerMetricsMap.values()) {
    if (m.is_online_now && (m.latest_pac_w || 0) >= 15000) liveGeneratingNodes++;
  }
  const plantGeneratingNow = liveGeneratingNodes >= 3;

  // 2. Bulk ARCHIVE-AWARE alarms query (hot DB + all monthly archive shards!)
  const alarmRowsAll = _loadAlarmsArchiveAware(ctx, cutoffMs, now);
  const plantWideBuckets = inverterHealth.buildPlantWideEventBuckets(alarmRowsAll);
  const alarmsByInvUnit = new Map();
  for (const r of alarmRowsAll) {
    const key = `${Number(r.inverter)}|${Number(r.unit)}`;
    let list = alarmsByInvUnit.get(key);
    if (!list) {
      list = [];
      alarmsByInvUnit.set(key, list);
    }
    list.push(r);
  }

  // History coverage & effective window length (for >90d rate normalization)
  const historyCoverage = getHistoryCoverageSummary(ctx);
  let effectiveWindowDays = win.windowDays;
  if (win.allHistory) {
    const earliestMs = historyCoverage.earliest_date
      ? Date.parse(`${historyCoverage.earliest_date}T00:00:00Z`)
      : NaN;
    effectiveWindowDays = Number.isFinite(earliestMs) && now > earliestMs
      ? Math.max(90, Math.min(3650, Math.round((now - earliestMs) / 86_400_000)))
      : 180;
  }

  // 3. Bulk ARCHIVE-AWARE critical stop-reason events (std + vendor SCOPE hot & archive)
  const { byNode: stopsByNode, allEvents: allCriticalStopEvents } = _loadCriticalStopEventsBulk(ctx, cutoffMs, now);

  // 3b. Lifetime ARRAYHISTMOTPARO histogram snapshots (pre-dashboard NVRAM history)
  const lifetimeHistMap = _loadLifetimeHistograms(db);

  // 4. Bulk 30-day Conex snapshots for K1 mechanical cycle rate
  const conexStartDate = _manilaDateDaysAgo(now, CONEX_WINDOW_DAYS);
  const conexRowsAll = _safeAll(db, `
    SELECT inverter_ip, slave, ts_ms, conex_lifetime_last
      FROM inverter_5min_param
     WHERE date_local >= ? AND conex_lifetime_last IS NOT NULL
     ORDER BY ts_ms ASC
  `, [conexStartDate]);
  const conexByNode = new Map();
  for (const r of conexRowsAll) {
    const key = `${r.inverter_ip}|${Number(r.slave)}`;
    let list = conexByNode.get(key);
    if (!list) {
      list = [];
      conexByNode.set(key, list);
    }
    list.push({ ts_ms: r.ts_ms, value: r.conex_lifetime_last });
  }

  // 5. Bulk counter/RTC state (including lifetime etotal_kwh for new-PB context)
  const counterRows = _safeAll(db, `
    SELECT inverter, unit, rtc_valid, rtc_drift_s, counter_advancing, etotal_kwh
      FROM inverter_counter_state
  `);
  const countersByInv = new Map();
  const etotalByInvUnit = new Map();
  for (const r of counterRows) {
    const inv = Number(r.inverter);
    let list = countersByInv.get(inv);
    if (!list) { list = []; countersByInv.set(inv, list); }
    list.push(r);
    if (r.etotal_kwh != null && Number.isFinite(Number(r.etotal_kwh))) {
      etotalByInvUnit.set(`${inv}|${Number(r.unit)}`, Number(r.etotal_kwh));
    }
  }

  // 6. Bulk firmware homogeneity state
  const fwRows = _safeAll(db, `
    SELECT inverter_ip, slave, inverter_id, model_code, firmware_main, firmware_aux, canonical_match
      FROM inverter_firmware_state
  `);
  const fwByIp = new Map();
  for (const r of fwRows) {
    let list = fwByIp.get(r.inverter_ip);
    if (!list) { list = []; fwByIp.set(r.inverter_ip, list); }
    list.push(r);
  }

  // 7. Full-history & 14-day daytime availability + energy performance from daily_report
  const availStartDate14 = _manilaDateDaysAgo(now, PEER_WINDOW_DAYS);
  const report14Rows = _safeAll(db, `
    SELECT inverter, AVG(availability_pct) AS avg_avail, AVG(performance_pct) AS avg_perf, COUNT(*) AS day_count
      FROM daily_report
     WHERE date >= ? AND expected_nodes > 0
     GROUP BY inverter
  `, [availStartDate14]);
  const avail14ByInv = new Map();
  for (const r of report14Rows) {
    avail14ByInv.set(Number(r.inverter), {
      avg_avail: Number(r.avg_avail),
      avg_perf: Number(r.avg_perf || 0),
      day_count: Number(r.day_count || 0),
    });
  }

  const reportWinSql = win.allHistory
    ? `SELECT inverter, AVG(availability_pct) AS avg_avail, AVG(performance_pct) AS avg_perf, SUM(kwh_total) AS total_kwh, SUM(alarm_count) AS total_alarms, COUNT(*) AS day_count, MIN(date) AS first_date, MAX(date) AS last_date FROM daily_report WHERE expected_nodes > 0 GROUP BY inverter`
    : `SELECT inverter, AVG(availability_pct) AS avg_avail, AVG(performance_pct) AS avg_perf, SUM(kwh_total) AS total_kwh, SUM(alarm_count) AS total_alarms, COUNT(*) AS day_count, MIN(date) AS first_date, MAX(date) AS last_date FROM daily_report WHERE date >= ? AND expected_nodes > 0 GROUP BY inverter`;
  const reportWinRows = _safeAll(db, reportWinSql, win.allHistory ? [] : [_manilaDateDaysAgo(now, win.windowDays)]);
  const reportWinByInv = new Map();
  for (const r of reportWinRows) {
    reportWinByInv.set(Number(r.inverter), {
      avg_avail: Number(r.avg_avail),
      avg_perf: Number(r.avg_perf || 0),
      total_kwh: Math.round(Number(r.total_kwh || 0) * 10) / 10,
      day_count: Number(r.day_count || 0),
      first_date: r.first_date,
      last_date: r.last_date,
    });
  }

  // 8. Bulk APC / Grid-control verification reliability
  const apcRows = _safeAll(db, `SELECT inverter_ip, result FROM apc_verify_log WHERE write_ts_ms >= ?`, [cutoffMs]);
  const gcRows = _safeAll(db, `SELECT inverter_ip, result FROM grid_control_verify_log WHERE write_ts_ms >= ?`, [cutoffMs]);
  const cmdStatsByIp = new Map();
  for (const r of [...apcRows, ...gcRows]) {
    if (!r.inverter_ip || r.result === "pending") continue;
    let s = cmdStatsByIp.get(r.inverter_ip);
    if (!s) { s = { total: 0, fail: 0 }; cmdStatsByIp.set(r.inverter_ip, s); }
    s.total++;
    if (r.result !== "ok") s.fail++;
  }

  // 9. 7-day prior whole-inverter snapshot for degradation velocity (delta_7d)
  const snap7dCutoff = now - 6 * 86_400_000;
  const snap7dMin = now - 14 * 86_400_000;
  const priorSnaps = _safeAll(db, `
    SELECT s.inverter, s.risk_score, s.health_pct, s.timestamp_ms
      FROM inverter_health_snapshot s
      JOIN (
        SELECT inverter, MAX(timestamp_ms) AS max_ts
          FROM inverter_health_snapshot
         WHERE timestamp_ms <= ? AND timestamp_ms >= ?
         GROUP BY inverter
      ) latest ON latest.inverter = s.inverter AND latest.max_ts = s.timestamp_ms
  `, [snap7dCutoff, snap7dMin]);
  const priorSnapByInv = new Map();
  for (const r of priorSnaps) priorSnapByInv.set(Number(r.inverter), r);

  // 9b. Bulk maintenance / spare-parts / PMS counts per inverter
  try { ensureMaintenanceSchema(db); } catch (_) {}
  const maintStatRows = _safeAll(db, `
    SELECT inverter,
           SUM(CASE WHEN record_type = 'spare_part' THEN 1 ELSE 0 END) AS spare_parts_count,
           SUM(CASE WHEN record_type = 'pms' THEN 1 ELSE 0 END) AS pms_count,
           MAX(CASE WHEN record_type = 'pms' THEN performed_at_ms ELSE NULL END) AS last_pms_ms,
           MAX(CASE WHEN record_type = 'spare_part' THEN performed_at_ms ELSE NULL END) AS last_spare_ms,
           COUNT(*) AS total_maint_count
      FROM inverter_maintenance_log
     GROUP BY inverter
  `);
  const maintStatsByInv = new Map();
  for (const r of maintStatRows) {
    maintStatsByInv.set(Number(r.inverter), {
      spare_parts_count: Number(r.spare_parts_count || 0),
      pms_count: Number(r.pms_count || 0),
      last_pms_ms: r.last_pms_ms != null ? Number(r.last_pms_ms) : null,
      last_spare_ms: r.last_spare_ms != null ? Number(r.last_spare_ms) : null,
      total_maint_count: Number(r.total_maint_count || 0),
    });
  }

  // 9c. Bulk Power Block replacements + serial_change_log for old->newer serial verification
  const pbMaintRows = _safeAll(db, `
    SELECT inverter, slave, part_code, action_type, performed_at_ms
      FROM inverter_maintenance_log
     WHERE slave BETWEEN 1 AND 4
       AND (part_code = 'INV-PB' OR action_type LIKE '%Power Block%')
     ORDER BY performed_at_ms DESC
  `);
  const pbMaintByNode = new Map();
  for (const r of pbMaintRows) {
    const k = `${Number(r.inverter)}|${Number(r.slave)}`;
    if (!pbMaintByNode.has(k)) pbMaintByNode.set(k, r);
  }
  const serialLogRows = _safeAll(db, `
    SELECT inverter_id, slave, old_serial, new_serial, acted_at_ms, origin_inverter, origin_node
      FROM serial_change_log
     WHERE slave BETWEEN 1 AND 4
     ORDER BY acted_at_ms DESC
  `);
  const serialLogsByNode = new Map();
  for (const r of serialLogRows) {
    const k = `${Number(r.inverter_id)}|${Number(r.slave)}`;
    let list = serialLogsByNode.get(k);
    if (!list) { list = []; serialLogsByNode.set(k, list); }
    list.push(r);
  }

  // 10. Assemble holistic health for every inverter
  const inverters = [];
  const tierCounts = { eol: 0, aging: 0, watch: 0, healthy: 0, offline: 0 };
  let healthSum = 0;
  let healthCount = 0;
  let totalActiveStages = 0;
  let totalBays = 0;
  let totalLostKw = 0;
  let totalAtRiskKw = 0;
  let legacyCommCount = 0;
  let totalCritAlarmsFleet = 0;
  let liveCritInverters = 0;

  const targetList = opts.onlyInverter != null
    ? inventory.filter((x) => x.inverter === Number(opts.onlyInverter))
    : inventory;

  for (const entry of targetList) {
    const inv = entry.inverter;
    const ip = entry.ip;
    const configuredSlaves = entry.configured_slaves;

    const nodeInputs = [];
    let invDspStopCount = 0;
    const nodeLifetimeHist = {};
    const nodeYoyMap = {};

    for (const slave of configuredSlaves) {
      const nodeKey = `${ip}|${slave}`;
      const peer = peerMetricsMap.get(nodeKey) || {};
      const rawNodeAlarms = alarmsByInvUnit.get(`${inv}|${slave}`) || [];
      const alarmResetCutoff = getResetCutoff(inv, slave, "all", cutoffMs);
      const critAlarmSummary = inverterHealth.classifyCriticalAlarms(rawNodeAlarms, {
        cutoffMs: alarmResetCutoff,
        plantWideBuckets,
      });

      const acCutoff = getResetCutoff(inv, slave, "ac_switchgear", cutoffMs);
      const acAlarmRows = rawNodeAlarms.filter((r) => Number(r.ts || 0) >= acCutoff);
      const chatterCount = acContactor.detectChatter(acAlarmRows);

      const cutoffBySub = {
        igbt: getResetCutoff(inv, slave, "igbt", cutoffMs),
        cooling: getResetCutoff(inv, slave, "cooling", cutoffMs),
        ac_switchgear: acCutoff,
        dc_insulation: getResetCutoff(inv, slave, "dc_insulation", cutoffMs),
        control_comms: getResetCutoff(inv, slave, "control_comms", cutoffMs),
      };
      const stopEvents = stopsByNode.get(nodeKey) || [];
      const stopCounts = _countStopsForNode(stopEvents, cutoffBySub);
      invDspStopCount += stopCounts.dsp;

      const conexList = conexByNode.get(nodeKey) || [];
      const cycleStats = acContactor.computeCycleRatePerDay(conexList);
      // Guard against corrupted 32-bit Modbus register spikes (a 1 MW solar K1 cannot physically cycle > 500/day)
      const safeCycleRate = (cycleStats.rate_per_day != null && cycleStats.rate_per_day <= 500)
        ? cycleStats.rate_per_day
        : null;
      const conexLast = conexList.length > 0 ? Number(conexList[conexList.length - 1].value) : null;

      let yoyDriftC = null;
      if (typeof ctx.computeYoyThermalBlock === "function" && ip) {
        try {
          const yoy = ctx.computeYoyThermalBlock(ip, slave);
          yoyDriftC = yoy?.yoy_drift_c ?? null;
          nodeYoyMap[slave] = yoy;
        } catch (_) {}
      }

      let critPatterns = [];
      if (typeof ctx.loadCriticalPatterns === "function") {
        try {
          critPatterns = ctx.loadCriticalPatterns(inv, slave, now) || [];
        } catch (_) {}
      } else {
        const recent48h = rawNodeAlarms.filter((r) => Number(r.ts || 0) >= now - criticalAlarmPatterns.DEFAULT_WINDOW_MS);
        critPatterns = criticalAlarmPatterns.evaluateCriticalPatterns(recent48h, { now });
      }

      if (lifetimeHistMap.has(nodeKey)) nodeLifetimeHist[slave] = lifetimeHistMap.get(nodeKey);

      nodeInputs.push({
        slave,
        peer,
        critical_alarms: critAlarmSummary,
        stop_counts: stopCounts,
        chatter_count: chatterCount,
        contactor_alarm_episodes: critAlarmSummary.by_bit[11]?.episodes || 0,
        conex_lifetime: conexLast,
        cycle_rate_per_day: safeCycleRate,
        yoy_drift_c: yoyDriftC,
        critical_patterns: critPatterns,
        is_online_now: Boolean(peer.is_online_now),
        last_param_ts_ms: peer.last_param_ts_ms ?? null,
      });
    }

    const invCounters = (countersByInv.get(inv) || []).filter((c) => configuredSlaves.includes(Number(c.unit)));
    let rtcInvalidNodes = 0;
    let frozenCounterNodes = 0;
    let rtcDriftMaxS = null;
    for (const c of invCounters) {
      if (Number(c.rtc_valid) === 0) rtcInvalidNodes++;
      if (Number(c.counter_advancing) === 0) frozenCounterNodes++;
      const d = Math.abs(Number(c.rtc_drift_s));
      if (Number.isFinite(d) && (rtcDriftMaxS == null || d > rtcDriftMaxS)) rtcDriftMaxS = d;
    }

    const invFw = (fwByIp.get(ip) || []).filter((f) => configuredSlaves.includes(Number(f.slave)));
    let fwDriftNodes = 0;
    const fwVersions = new Set();
    for (const f of invFw) {
      if (f.canonical_match === 0) fwDriftNodes++;
      if (f.firmware_main) fwVersions.add(`${f.firmware_main}|${f.firmware_aux || ""}`);
    }

    const cmdStat = cmdStatsByIp.get(ip) || { total: 0, fail: 0 };
    const cmdFailRatePct = cmdStat.total > 0 ? (cmdStat.fail / cmdStat.total) * 100 : null;

    const r14 = avail14ByInv.get(inv) || null;
    const rWin = reportWinByInv.get(inv) || null;
    // Prefer 14d availability; fall back to full historical daily_report average if recent 14d empty
    const effectiveAvail = r14 ? r14.avg_avail : (rWin ? rWin.avg_avail : null);

    const priorSnap = priorSnapByInv.get(inv) || null;
    const invResult = inverterHealth.computeInverterHealth({
      inverter: inv,
      ip,
      configured_slaves: configuredSlaves,
      nodes: nodeInputs,
      control: {
        dsp_stop_count: invDspStopCount,
        availability_14d_pct: effectiveAvail,
        rtc_invalid_nodes: rtcInvalidNodes,
        rtc_drift_max_s: rtcDriftMaxS,
        frozen_counter_nodes: frozenCounterNodes,
        firmware_drift_nodes: fwDriftNodes,
        firmware_distinct_versions: fwVersions.size,
        command_fail_rate_pct: cmdFailRatePct,
        command_total_count: cmdStat.total,
      },
      trend: {
        prev_risk_7d: priorSnap?.risk_score ?? null,
        prev_health_7d: priorSnap?.health_pct ?? null,
      },
      plant_generating_now: plantGeneratingNow,
      rated_kw_per_node: ratedKw,
      effective_window_days: effectiveWindowDays,
      now,
    });

    // Attach per-node Power Block serial verification (old->newer) & new-PB markers
    const newPowerBlocks = [];
    for (const node of invResult.nodes || []) {
      const s = Number(node.slave);
      const cached = ip ? serialNumber.getCachedSerial(ip, s) : null;
      const liveSerial = cached && !cached.error && cached.serial ? cached.serial : null;
      const pbInfo = classifyNodePowerBlock({
        inverter: inv,
        slave: s,
        liveSerial,
        serialLogs: serialLogsByNode.get(`${inv}|${s}`) || [],
        pbMaintRow: pbMaintByNode.get(`${inv}|${s}`) || null,
        etotalKwh: etotalByInvUnit.has(`${inv}|${s}`) ? etotalByInvUnit.get(`${inv}|${s}`) : null,
      });
      node.power_block = pbInfo;
      if (pbInfo.is_new_power_block) {
        newPowerBlocks.push({
          slave: s,
          status: pbInfo.status,
          verified_by_serial: pbInfo.verified_by_serial,
          original_serial: pbInfo.original_serial,
          observed_serial: pbInfo.observed_serial,
          installed_date: pbInfo.installed_date,
          etotal_kwh: pbInfo.etotal_kwh,
        });
      }
    }

    // Attach enriched historical context (daily_report window stats, firmware list, lifetime histograms, YoY, PMS & spares)
    const maintStat = maintStatsByInv.get(inv) || null;
    invResult.historical_context = {
      report_days: rWin?.day_count || 0,
      report_first_date: rWin?.first_date || null,
      report_last_date: rWin?.last_date || null,
      availability_window_pct: rWin ? Math.round(rWin.avg_avail * 10) / 10 : null,
      total_kwh_window: rWin?.total_kwh || 0,
      firmware_versions: [...fwVersions],
      rtc_drift_max_s: rtcDriftMaxS != null ? Math.round(rtcDriftMaxS * 10) / 10 : null,
      command_total: cmdStat.total,
      command_failures: cmdStat.fail,
      lifetime_histograms: nodeLifetimeHist,
      yoy_baselines: nodeYoyMap,
      spare_parts_count: maintStat?.spare_parts_count || 0,
      pms_count: maintStat?.pms_count || 0,
      last_pms_date: maintStat?.last_pms_ms ? _manilaDateDaysAgo(maintStat.last_pms_ms, 0) : null,
      last_spare_date: maintStat?.last_spare_ms ? _manilaDateDaysAgo(maintStat.last_spare_ms, 0) : null,
      maintenance_total_count: maintStat?.total_maint_count || 0,
      new_power_blocks: newPowerBlocks,
    };

    inverters.push(invResult);

    if (tierCounts[invResult.tier] != null) tierCounts[invResult.tier]++;
    else tierCounts.offline++;
    if (invResult.health_pct != null && invResult.tier !== "offline") {
      healthSum += invResult.health_pct;
      healthCount++;
    }
    totalActiveStages += invResult.future_proofing.configured_stages;
    totalBays += invResult.future_proofing.total_bays;
    totalLostKw += Number(invResult.future_proofing.lost_capacity_kw || 0);
    totalAtRiskKw += Number(invResult.future_proofing.at_risk_capacity_kw || 0);
    if (invResult.future_proofing.is_legacy_commboard) legacyCommCount++;
    totalCritAlarmsFleet += Number(invResult.critical_alarms.total_episodes || 0);
    if (invResult.critical_alarms.live_mask !== 0) liveCritInverters++;
  }

  inverters.sort((a, b) => {
    const pa = Number(a.priority_score || 0);
    const pb = Number(b.priority_score || 0);
    if (pb !== pa) return pb - pa;
    return a.inverter - b.inverter;
  });

  const out = {
    ok: true,
    generated_at_ms: now,
    rolling_window_days: win.allHistory ? 0 : win.windowDays,
    window_label: win.label,
    all_history: win.allHistory,
    peer_window_days: PEER_WINDOW_DAYS,
    plant_generating_now: plantGeneratingNow,
    history_coverage: historyCoverage,
    effective_window_days: effectiveWindowDays,
    inverters,
    summary: {
      total_inverters: inverters.length,
      urgent_count: tierCounts.eol,
      degraded_count: tierCounts.aging,
      watch_count: tierCounts.watch,
      healthy_count: tierCounts.healthy,
      offline_count: tierCounts.offline,
      attention_needed_count: tierCounts.eol + tierCounts.aging + tierCounts.watch,
      fleet_avg_health_pct: healthCount > 0 ? Math.round((healthSum / healthCount) * 10) / 10 : null,
      total_active_stages: totalActiveStages,
      total_bays: totalBays,
      lost_capacity_kw: Math.round(totalLostKw * 10) / 10,
      at_risk_capacity_kw: Math.round(totalAtRiskKw * 10) / 10,
      legacy_commboard_count: legacyCommCount,
      total_critical_alarms: totalCritAlarmsFleet,
      live_critical_inverters: liveCritInverters,
    },
    alarms_policy: {
      included_bits: inverterHealth.HEALTH_ALARM_CATALOG.map((a) => ({
        bit: a.bit, hex: `0x${a.hex}`, label: a.label, severity: a.severity, pillars: a.pillars,
      })),
      excluded_non_critical_bits: [
        { bit: 0, hex: "0x0001", label: "Frequency Alarm (External Grid)" },
        { bit: 1, hex: "0x0002", label: "Voltage Alarm (External Grid)" },
        { bit: 12, hex: "0x1000", label: "Manual Shutdown (Info)" },
        { bit: 13, hex: "0x2000", label: "Configuration Change (Info)" },
        { bit: 15, hex: "0x8000", label: "DC Undervoltage / Low Power (Irradiance)" },
      ],
    },
  };

  if (opts.includeExportEvents) {
    // Full archive-aware critical alarm list (filtered to real hardware faults) & critical stops for XLSX
    const exportAlarms = [];
    for (const r of alarmRowsAll) {
      const verdict = inverterHealth.filterHardwareAlarmRow(r, { plantWideBuckets });
      if (!verdict.accepted) continue;
      const v = Number(r.alarm_value) & 0xFFFF;
      const critBits = verdict.criticalBits;

      const labels = [];
      const pillars = new Set();
      let sev = "fault";
      for (const spec of inverterHealth.HEALTH_ALARM_CATALOG) {
        if ((critBits & spec.mask) !== 0) {
          labels.push(`${spec.label} (0x${spec.hex})`);
          for (const p of spec.pillars) pillars.add(p);
          if (spec.severity === "critical") sev = "critical";
        }
      }
      exportAlarms.push({
        inverter: Number(r.inverter),
        unit: Number(r.unit),
        ts: Number(r.ts),
        cleared_ts: r.cleared_ts != null ? Number(r.cleared_ts) : null,
        duration_s: r.cleared_ts != null ? Math.max(0, Math.round((Number(r.cleared_ts) - Number(r.ts)) / 1000)) : null,
        alarm_hex: "0x" + v.toString(16).toUpperCase().padStart(4, "0"),
        severity: sev,
        critical_labels: labels.join(" + "),
        pillars: [...pillars].join(", "),
        live: r.cleared_ts == null,
      });
    }
    exportAlarms.sort((a, b) => b.ts - a.ts);

    const ipToInv = new Map(inventory.map((e) => [e.ip, e.inverter]));
    const exportStops = allCriticalStopEvents.map((e) => ({
      inverter: ipToInv.get(e.inverter_ip) || 0,
      ...e,
    }));

    // Build all-time day-by-day Daily Health Matrix (Inverter 1..27 × Dates from earliest history)
    const todayDateStr = _manilaDateDaysAgo(now, 0);
    const startDateStr = win.allHistory
      ? (historyCoverage.earliest_date || historyCoverage.earliest_daily_report || _manilaDateDaysAgo(now, 90))
      : _manilaDateDaysAgo(now, Math.max(0, win.windowDays - 1));

    const drRows = _safeAll(db, `
      SELECT date, inverter, availability_pct, expected_nodes
        FROM daily_report
       WHERE date >= ? AND date <= ?
       ORDER BY date ASC
    `, [startDateStr, todayDateStr]);

    const snapRows = _safeAll(db, `
      SELECT timestamp_ms, inverter, health_pct, tier
        FROM inverter_health_snapshot
       WHERE timestamp_ms >= ? AND timestamp_ms <= ?
       ORDER BY timestamp_ms ASC
    `, [cutoffMs, now]);

    const allMaintLogs = listMaintenanceLogs(db, null, 2000);
    const maintDays = new Map();
    const dateSet = new Set();

    for (const m of allMaintLogs) {
      const dStr = _manilaDateDaysAgo(Number(m.performed_at_ms), 0);
      if (dStr < startDateStr || dStr > todayDateStr) continue;
      dateSet.add(dStr);
      const k = `${Number(m.inverter)}|${dStr}`;
      const cur = maintDays.get(k) || { hasPms: false, hasSpare: false, hasNewPb: false, hasMaint: false };
      if (m.record_type === "pms") cur.hasPms = true;
      else if (m.record_type === "spare_part") {
        cur.hasSpare = true;
        if (String(m.part_code || "").toUpperCase() === "INV-PB" || /power\s*block/i.test(String(m.action_type || ""))) {
          cur.hasNewPb = true;
        }
      } else {
        cur.hasMaint = true;
      }
      maintDays.set(k, cur);
    }

    const drByInvDate = new Map();
    for (const r of drRows) {
      dateSet.add(r.date);
      drByInvDate.set(`${Number(r.inverter)}|${r.date}`, {
        avail: r.availability_pct != null ? Number(r.availability_pct) : null,
        expected: Number(r.expected_nodes || 0),
      });
    }

    const snapByInvDate = new Map();
    for (const r of snapRows) {
      const dStr = _manilaDateDaysAgo(Number(r.timestamp_ms), 0);
      if (dStr >= startDateStr && dStr <= todayDateStr) {
        dateSet.add(dStr);
        snapByInvDate.set(`${Number(r.inverter)}|${dStr}`, {
          health_pct: r.health_pct != null ? Number(r.health_pct) : null,
          tier: r.tier || "offline",
        });
      }
    }
    dateSet.add(todayDateStr);

    // Index long-downtime critical alarms & critical stops by (inv|date)
    const alarmDays = new Map();
    for (const a of exportAlarms) {
      const dStr = _manilaDateDaysAgo(a.ts, 0);
      if (dStr >= startDateStr && dStr <= todayDateStr) dateSet.add(dStr);
      const k = `${a.inverter}|${dStr}`;
      const cur = alarmDays.get(k) || { count: 0, maxDurS: 0, hasSevere: false };
      cur.count++;
      if ((a.duration_s || 0) > cur.maxDurS) cur.maxDurS = a.duration_s || 0;
      if (a.severity === "critical" || a.live || (a.duration_s || 0) >= 900) cur.hasSevere = true;
      alarmDays.set(k, cur);
    }
    const stopDays = new Map();
    for (const s of exportStops) {
      if (!s.inverter) continue;
      const dStr = _manilaDateDaysAgo(s.read_at_ms, 0);
      if (dStr >= startDateStr && dStr <= todayDateStr) dateSet.add(dStr);
      const k = `${s.inverter}|${dStr}`;
      const cur = stopDays.get(k) || { count: 0, severe: false };
      cur.count++;
      if ([5, 13, 14, 20, 28, 29, 30].includes(Number(s.motive_code))) cur.severe = true;
      stopDays.set(k, cur);
    }

    const sortedDates = [...dateSet].sort();
    const liveByInv = new Map(inverters.map((i) => [i.inverter, i]));
    const matrixCells = {};
    const _dateDiffDays = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
    const _maintTagFor = (m) => {
      if (!m) return "";
      if (m.hasNewPb) return "NEW PB";
      if (m.hasPms && m.hasSpare) return "PMS+PART";
      if (m.hasSpare) return "PART";
      if (m.hasPms) return "PMS";
      if (m.hasMaint) return "MAINT";
      return "";
    };

    for (const entry of inventory) {
      const inv = entry.inverter;
      const cfgStages = entry.configured_slaves.length;
      const invCells = {};
      let lastSnap = null;
      for (const dStr of sortedDates) {
        const key = `${inv}|${dStr}`;
        const mInfo = maintDays.get(key) || null;
        const maintTag = _maintTagFor(mInfo);

        if (dStr === todayDateStr) {
          const live = liveByInv.get(inv);
          if (live) {
            invCells[dStr] = { tier: live.tier || "offline", health_pct: live.health_pct, maint_tag: maintTag || undefined };
            continue;
          }
        }
        const snap = snapByInvDate.get(key);
        const dr = drByInvDate.get(key);
        const al = alarmDays.get(key);
        const st = stopDays.get(key);

        // Pre-telemetry maintenance/PMS/spare date (e.g. 2025 before daily_report existed)
        if (!dr && !snap && !al && !st) {
          if (mInfo) {
            invCells[dStr] = {
              tier: (mInfo.hasNewPb || mInfo.hasSpare) ? "spare" : "pms",
              health_pct: null,
              maint_tag: maintTag,
            };
          }
          continue;
        }

        if (cfgStages === 0 || (dr && dr.expected === 0)) {
          invCells[dStr] = { tier: "offline", health_pct: 0, maint_tag: maintTag || undefined };
          continue;
        }
        if (snap) {
          lastSnap = { ...snap, dateStr: dStr };
          let tier = snap.tier;
          let hp = snap.health_pct;
          if (al?.hasSevere) {
            tier = "eol";
            hp = Math.min(hp ?? 20, 20);
          }
          invCells[dStr] = { tier, health_pct: hp, maint_tag: maintTag || undefined };
          continue;
        }

        const avail = dr?.avail ?? 100;
        let risk = 0;
        if (avail <= 0) {
          invCells[dStr] = { tier: "offline", health_pct: 0, maint_tag: maintTag || undefined };
          continue;
        }
        if (avail < 50) risk = Math.max(risk, 80);
        else if (avail < 80) risk = Math.max(risk, 55);
        else if (avail < 95) risk = Math.max(risk, 30);

        if (cfgStages <= 2) risk = Math.max(risk, 50);
        else if (cfgStages === 3) risk = Math.max(risk, 28);

        if (al) {
          risk = Math.max(risk, al.hasSevere ? 82 : 58);
        }
        if (st) {
          risk = Math.max(risk, st.severe ? 78 : 52);
        }
        // Carry forward recent weekly snapshot baseline across intra-week days (eliminates false 100% green stripes)
        if (lastSnap && lastSnap.health_pct != null && _dateDiffDays(lastSnap.dateStr, dStr) <= 8) {
          const snapRisk = Math.max(0, Math.min(100, 100 - Number(lastSnap.health_pct)));
          risk = Math.max(risk, snapRisk);
        }
        const tier = inverterHealth.tierForRisk(risk);
        invCells[dStr] = { tier, health_pct: Math.round((100 - risk) * 10) / 10, maint_tag: maintTag || undefined };
      }
      matrixCells[inv] = invCells;
    }

    out.export_events = {
      critical_alarms: exportAlarms,
      critical_stops: exportStops,
      maintenance_log: allMaintLogs,
      peer_metrics_by_node: Object.fromEntries(peerMetricsMap.entries()),
      daily_matrix: {
        dates: sortedDates,
        cells: matrixCells,
      },
    };
  }

  if (opts._returnPlantWideBuckets) out._plantWideBuckets = plantWideBuckets;
  return out;
}

/**
 * computeSingleInverterPassport(ctx, inv, opts) → full Inverter Health Passport
 */
function computeSingleInverterPassport(ctx, inv, opts = {}) {
  const db = ctx.db;
  const invNum = Number(inv);
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const win = parseHealthWindowOption(opts.windowDays);
  const cutoffMs = win.allHistory ? 0 : (now - win.windowDays * 86_400_000);

  const fleet = computeFleetInverterHealth(ctx, {
    windowDays: opts.windowDays,
    now,
    onlyInverter: invNum,
    _returnPlantWideBuckets: true,
  });
  const detail = fleet.inverters[0];
  if (!detail) return null;
  const plantWideBuckets = fleet._plantWideBuckets;

  // Archive-aware genuine hardware critical alarms for this inverter
  const rawAlarms = _loadAlarmsArchiveAware(ctx, cutoffMs, now, invNum);
  const recentCriticalAlarms = [];
  for (let i = rawAlarms.length - 1; i >= 0; i--) {
    const r = rawAlarms[i];
    const verdict = inverterHealth.filterHardwareAlarmRow(r, { plantWideBuckets });
    if (!verdict.accepted) continue;
    const v = Number(r.alarm_value) & 0xFFFF;
    const critBits = verdict.criticalBits;
    const labels = [];
    for (const spec of inverterHealth.HEALTH_ALARM_CATALOG) {
      if ((critBits & spec.mask) !== 0) labels.push(`${spec.label} (0x${spec.hex})`);
    }
    recentCriticalAlarms.push({
      id: r.id,
      unit: Number(r.unit),
      ts: Number(r.ts),
      cleared_ts: r.cleared_ts != null ? Number(r.cleared_ts) : null,
      duration_s: r.cleared_ts != null ? Math.max(0, Math.round((Number(r.cleared_ts) - Number(r.ts)) / 1000)) : null,
      alarm_hex: "0x" + v.toString(16).toUpperCase().padStart(4, "0"),
      critical_labels: labels,
      live: r.cleared_ts == null,
    });
    if (!opts.allEvents && recentCriticalAlarms.length >= 40) break;
  }

  const ip = detail.ip;
  const { byNode: stopsMap } = ip ? _loadCriticalStopEventsBulk(ctx, cutoffMs, now) : { byNode: new Map() };
  const recentCriticalStops = [];
  for (let s = 1; s <= 4; s++) {
    const list = stopsMap.get(`${ip}|${s}`) || [];
    for (const e of list) recentCriticalStops.push({ slave: s, ...e });
  }
  recentCriticalStops.sort((a, b) => b.read_at_ms - a.read_at_ms);

  // Trend history (use full window or all history)
  const historyRows = _safeAll(db, `
    SELECT timestamp_ms, health_pct, risk_score, tier,
           igbt_risk, ac_risk, cooling_risk, dc_risk, control_risk, capacity_risk,
           active_stages, critical_alarm_count, peer_temp_delta_c, thermal_derate_min,
           zmin_kohm, peer_yield_pct
      FROM inverter_health_snapshot
     WHERE inverter = ? AND timestamp_ms >= ?
     ORDER BY timestamp_ms ASC
  `, [invNum, cutoffMs]);

  const maintenanceLog = listMaintenanceLogs(db, invNum, 150);

  return {
    ok: true,
    generated_at_ms: now,
    rolling_window_days: win.allHistory ? 0 : win.windowDays,
    window_label: win.label,
    all_history: win.allHistory,
    history_coverage: fleet.history_coverage,
    inverter: detail,
    recent_critical_alarms: opts.allEvents ? recentCriticalAlarms : recentCriticalAlarms.slice(0, 40),
    recent_critical_stops: opts.allEvents ? recentCriticalStops : recentCriticalStops.slice(0, 40),
    history: historyRows,
    maintenance_log: maintenanceLog,
    alarms_policy: fleet.alarms_policy,
  };
}

// ─── Startup Historical Backfill of inverter_health_snapshot ─────────────────

/**
 * backfillInverterHealthHistory(ctx, opts) → { days_backfilled, rows_inserted }
 *
 * Reconstructs historical daily snapshots in `inverter_health_snapshot` from
 * existing historical `daily_report`, archive-aware `alarms`, archive-aware
 * `inverter_stop_reasons*`, and `inverter_5min_param` rows so the trend chart
 * and 7-day velocity delta (`delta_7d`) have immediate historical continuity
 * across all existing data (up to BACKFILL_MAX_DAYS).
 *
 * Idempotent: skips dates that already have a snapshot recorded.
 */
function backfillInverterHealthHistory(ctx, opts = {}) {
  const db = ctx.db;
  if (!db || !db.open) return { days_backfilled: 0, rows_inserted: 0 };

  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const maxDays = Math.max(7, Math.min(365, Number(opts.maxDays) || BACKFILL_MAX_DAYS));
  const earliestDate = _manilaDateDaysAgo(now, maxDays);
  const yesterdayDate = _manilaDateDaysAgo(now, 1);

  // Discover all historical dates present in daily_report or inverter_5min_param
  const reportDates = _safeAll(db, `
    SELECT DISTINCT date AS d FROM daily_report WHERE date >= ? AND date <= ? ORDER BY d ASC
  `, [earliestDate, yesterdayDate]).map((r) => r.d);
  const paramDates = _safeAll(db, `
    SELECT DISTINCT date_local AS d FROM inverter_5min_param WHERE date_local >= ? AND date_local <= ? ORDER BY d ASC
  `, [earliestDate, yesterdayDate]).map((r) => r.d);

  const allDates = [...new Set([...reportDates, ...paramDates])].sort();
  if (allDates.length === 0) return { days_backfilled: 0, rows_inserted: 0 };

  // One-time model calibration rebuild: if `settings` exists and stored
  // inverter_health_model_version != HEALTH_MODEL_VERSION, clear older
  // pre-calibration snapshots once so historical trends match the calibrated curve.
  try {
    const hasSettings = _safeGet(db, `SELECT name FROM sqlite_master WHERE type='table' AND name='settings'`);
    if (hasSettings) {
      const verRow = _safeGet(db, `SELECT value FROM settings WHERE key = 'inverter_health_model_version'`);
      if (String(verRow?.value || "") !== HEALTH_MODEL_VERSION) {
        db.prepare(`DELETE FROM inverter_health_snapshot`).run();
        db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('inverter_health_model_version', ?)`).run(HEALTH_MODEL_VERSION);
      }
    }
  } catch (_) {}

  // Find dates that already have at least one snapshot
  const existingRows = _safeAll(db, `SELECT DISTINCT timestamp_ms FROM inverter_health_snapshot`);
  const existingDates = new Set(existingRows.map((r) => _manilaDateDaysAgo(r.timestamp_ms, 0)));
  const missingDates = allDates.filter((d) => !existingDates.has(d));
  if (missingDates.length === 0) return { days_backfilled: 0, rows_inserted: 0 };

  const ipConfig = ctx.loadIpConfigFromDb ? ctx.loadIpConfigFromDb() : { inverters: {}, units: {} };
  const inventory = _resolveFleetInventory(ipConfig, Number(ctx.totalInverters) || 27);
  const ratedKw = Number(ctx.ratedKwPerNode) > 0 ? Number(ctx.ratedKwPerNode) : 249.41;

  // Bulk load archive-aware alarms & stops across full backfill horizon + 90d lookback
  const fullStartMs = _manilaEndOfDayMs(missingDates[0]) - 90 * 86_400_000;
  const fullEndMs = _manilaEndOfDayMs(missingDates[missingDates.length - 1]);
  const allAlarms = _loadAlarmsArchiveAware(ctx, Math.max(0, fullStartMs), fullEndMs);
  const plantWideBuckets = inverterHealth.buildPlantWideEventBuckets(allAlarms);
  const { byNode: allStopsByNode } = _loadCriticalStopEventsBulk(ctx, Math.max(0, fullStartMs), fullEndMs);
  const allReports = _safeAll(db, `
    SELECT date, inverter, availability_pct FROM daily_report WHERE date >= ? AND date <= ? AND expected_nodes > 0
  `, [_manilaDateDaysAgo(_manilaEndOfDayMs(missingDates[0]), 14), missingDates[missingDates.length - 1]]);

  const reportsByInvDate = new Map();
  for (const r of allReports) {
    reportsByInvDate.set(`${Number(r.inverter)}|${r.date}`, Number(r.availability_pct));
  }

  const alarmsByInvUnit = new Map();
  for (const r of allAlarms) {
    const key = `${Number(r.inverter)}|${Number(r.unit)}`;
    let list = alarmsByInvUnit.get(key);
    if (!list) { list = []; alarmsByInvUnit.set(key, list); }
    list.push(r);
  }

  // Sample weekly for dates older than 30 days (keeps backfill super fast <500ms)
  // and daily for the most recent 30 days so 7d/30d trends have daily resolution!
  const recent30Date = _manilaDateDaysAgo(now, 30);
  const datesToCompute = [];
  let lastOlderIdx = -999;
  missingDates.forEach((d, idx) => {
    if (d >= recent30Date || idx - lastOlderIdx >= 7 || idx === 0) {
      datesToCompute.push(d);
      if (d < recent30Date) lastOlderIdx = idx;
    }
  });

  const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO inverter_health_snapshot
      (timestamp_ms, inverter, health_pct, risk_score, tier,
       igbt_risk, ac_risk, cooling_risk, dc_risk, control_risk, capacity_risk,
       active_stages, critical_alarm_count, peer_temp_delta_c, thermal_derate_min,
       zmin_kohm, peer_yield_pct)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let rowsInserted = 0;
  const runTx = db.transaction((batch) => {
    for (const row of batch) {
      insertStmt.run(...row);
      rowsInserted++;
    }
  });

  const batchRows = [];
  for (const dateStr of datesToCompute) {
    const dayEndMs = _manilaEndOfDayMs(dateStr);
    const winStartMs = dayEndMs - 90 * 86_400_000;
    const peerStartStr = _manilaDateDaysAgo(dayEndMs, 7);

    // Load 7-day 5-min param slice for this historical day (date-indexed)
    const dayParams = _safeAll(db, `
      SELECT inverter_ip, slave, date_local, slot_index, ts_ms,
             vdc_v, idc_a, pdc_w, pac_w,
             vac1_v, vac2_v, vac3_v, iac1_a, iac2_a, iac3_a,
             temp_c, tempint_c_avg, tempint_c_max,
             zpos_kohm_min, zpos_kohm_last, zneg_kohm_min, zneg_kohm_last,
             vpv_p_v_avg, vpv_n_v_avg, power_reduction_bits_last
        FROM inverter_5min_param
       WHERE date_local >= ? AND date_local <= ?
    `, [peerStartStr, dateStr]);
    const peerMap = inverterHealth.computeFleetPeerMetrics(dayParams, {
      ratedKwPerNode: ratedKw,
      now: dayEndMs,
      imbalanceWindowDays: 7,
    });

    for (const entry of inventory) {
      const inv = entry.inverter;
      const ip = entry.ip;
      const configuredSlaves = entry.configured_slaves;
      const nodeInputs = [];
      let invDspStops = 0;

      for (const slave of configuredSlaves) {
        const rawAlarms = (alarmsByInvUnit.get(`${inv}|${slave}`) || [])
          .filter((a) => Number(a.ts || 0) <= dayEndMs && Number(a.ts || 0) >= winStartMs)
          .map((a) => ({
            ...a,
            // Treat alarm as cleared if cleared_ts <= dayEndMs, or historical snapshot non-live
            cleared_ts: a.cleared_ts != null && Number(a.cleared_ts) <= dayEndMs ? a.cleared_ts : dayEndMs,
          }));
        const critAlarms = inverterHealth.classifyCriticalAlarms(rawAlarms, {
          cutoffMs: winStartMs,
          plantWideBuckets,
        });
        const stops = (allStopsByNode.get(`${ip}|${slave}`) || [])
          .filter((e) => e.read_at_ms <= dayEndMs && e.read_at_ms >= winStartMs);
        const stopCounts = _countStopsForNode(stops, {
          igbt: winStartMs, cooling: winStartMs, ac_switchgear: winStartMs,
          dc_insulation: winStartMs, control_comms: winStartMs,
        });
        invDspStops += stopCounts.dsp;
        const peer = peerMap.get(`${ip}|${slave}`) || {};

        nodeInputs.push({
          slave,
          peer: { ...peer, is_online_now: peer.sample_count > 0 || reportsByInvDate.has(`${inv}|${dateStr}`) },
          critical_alarms: critAlarms,
          stop_counts: stopCounts,
          chatter_count: acContactor.detectChatter(rawAlarms),
          is_online_now: peer.sample_count > 0 || reportsByInvDate.has(`${inv}|${dateStr}`),
          last_param_ts_ms: peer.last_param_ts_ms ?? (reportsByInvDate.has(`${inv}|${dateStr}`) ? dayEndMs : null),
        });
      }

      // 7-day rolling availability from daily_report
      let avSum = 0, avCnt = 0;
      for (let dOff = 0; dOff < 7; dOff++) {
        const dKey = _manilaDateDaysAgo(dayEndMs, dOff);
        const av = reportsByInvDate.get(`${inv}|${dKey}`);
        if (av != null) { avSum += av; avCnt++; }
      }

      const res = inverterHealth.computeInverterHealth({
        inverter: inv,
        ip,
        configured_slaves: configuredSlaves,
        nodes: nodeInputs,
        control: {
          dsp_stop_count: invDspStops,
          availability_14d_pct: avCnt > 0 ? avSum / avCnt : null,
        },
        plant_generating_now: false,
        rated_kw_per_node: ratedKw,
        now: dayEndMs,
      });

      batchRows.push([
        dayEndMs,
        inv,
        res.health_pct,
        res.risk_score,
        res.tier,
        res.pillars.igbt.risk,
        res.pillars.ac_switchgear.risk,
        res.pillars.cooling.risk,
        res.pillars.dc_insulation.risk,
        res.pillars.control_comms.risk,
        res.pillars.capacity_redundancy.risk,
        res.future_proofing.configured_stages,
        res.critical_alarms.total_episodes,
        res.pillars.cooling.metrics.worst_peer_temp_delta_c,
        res.pillars.cooling.metrics.thermal_derate_min_14d,
        res.pillars.dc_insulation.metrics.zmin_kohm,
        res.pillars.dc_insulation.metrics.worst_peer_yield_pct,
      ]);
    }
  }

  if (batchRows.length > 0) runTx(batchRows);
  return { days_backfilled: datesToCompute.length, rows_inserted: rowsInserted };
}

// ─── Maintenance Log & Historical Seed Helpers ───────────────────────────────

// Memoize verified DB handles so read endpoints never issue DDL write-locks
// (CREATE UNIQUE INDEX / ALTER TABLE) on every request under WAL load.
const _ensuredMaintSchemaDbs = new WeakSet();

function ensureMaintenanceSchema(db, { ensureIndex = false } = {}) {
  if (!db || !db.open) return false;
  if (!ensureIndex && _ensuredMaintSchemaDbs.has(db)) return true;
  const cols = _safeAll(db, `PRAGMA table_info(inverter_maintenance_log)`);
  if (!cols.length) return false;
  const names = new Set(cols.map((c) => c.name));
  let altered = false;
  if (!names.has("record_type")) {
    db.exec(`ALTER TABLE inverter_maintenance_log ADD COLUMN record_type TEXT NOT NULL DEFAULT 'maintenance'`);
    altered = true;
  }
  if (!names.has("part_code")) {
    db.exec(`ALTER TABLE inverter_maintenance_log ADD COLUMN part_code TEXT DEFAULT ''`);
    altered = true;
  }
  if (!names.has("qty")) {
    db.exec(`ALTER TABLE inverter_maintenance_log ADD COLUMN qty REAL DEFAULT NULL`);
    altered = true;
  }
  if (!names.has("source_key")) {
    db.exec(`ALTER TABLE inverter_maintenance_log ADD COLUMN source_key TEXT DEFAULT NULL`);
    altered = true;
  }
  if (altered || ensureIndex) {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_inv_maint_source_key ON inverter_maintenance_log(source_key) WHERE source_key IS NOT NULL`);
  }
  _ensuredMaintSchemaDbs.add(db);
  return true;
}

/**
 * seedHistoricalMaintenanceData(db, opts)
 *
 * Idempotently imports plant Spare Parts Usage and Quarterly PMS records from
 * `data/maintenanceHistorySeed.json` using `source_key` uniqueness (`INSERT OR IGNORE`).
 * All imported historical rows keep `reset_baseline = 0` so they never reset or
 * distort live health alarm/stop scoring, and user-logged rows are untouched.
 */
function seedHistoricalMaintenanceData(db, opts = {}) {
  if (!db || !db.open) return { ok: false, inserted: 0, skipped: 0, total: 0 };
  if (!ensureMaintenanceSchema(db, { ensureIndex: true })) {
    return { ok: false, inserted: 0, skipped: 0, total: 0, reason: "table_missing" };
  }

  let records = Array.isArray(opts.records) ? opts.records : null;
  if (!records) {
    const seedPath = opts.seedPath || path.join(__dirname, "data", "maintenanceHistorySeed.json");
    if (!fs.existsSync(seedPath)) {
      return { ok: false, inserted: 0, skipped: 0, total: 0, reason: "seed_missing" };
    }
    const raw = JSON.parse(fs.readFileSync(seedPath, "utf8"));
    records = Array.isArray(raw?.records) ? raw.records : [];
  }

  const now = Date.now();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO inverter_maintenance_log
      (inverter, slave, subsystem, record_type, part_code, qty, action_type, notes,
       performed_by, performed_at_ms, reset_baseline, created_at_ms, source_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let inserted = 0;
  let skipped = 0;
  const runTx = db.transaction((list) => {
    for (const rec of list) {
      const inv = Number(rec.inverter);
      if (!Number.isFinite(inv) || inv < 1 || inv > 99) {
        skipped++;
        continue;
      }
      const slave = Number.isFinite(Number(rec.slave)) ? Math.max(0, Math.min(4, Number(rec.slave))) : 0;
      const subsystem = VALID_SUBSYSTEMS.has(String(rec.subsystem || "all")) ? String(rec.subsystem) : "all";
      const recordType = VALID_RECORD_TYPES.has(String(rec.record_type || "maintenance"))
        ? String(rec.record_type)
        : "maintenance";
      const partCode = String(rec.part_code || "").trim().slice(0, 80);
      const qtyNum = rec.qty != null && rec.qty !== "" && Number.isFinite(Number(rec.qty)) ? Number(rec.qty) : null;
      const actionType = String(rec.action_type || "").trim().slice(0, 160);
      if (!actionType) {
        skipped++;
        continue;
      }
      const notes = String(rec.notes || "").trim().slice(0, 1500);
      const performedBy = String(rec.performed_by || "PLANT").trim().slice(0, 80) || "PLANT";
      const performedAtMs = Number.isFinite(Number(rec.performed_at_ms)) && Number(rec.performed_at_ms) > 0
        ? Number(rec.performed_at_ms)
        : now;
      const resetBaseline = Number(rec.reset_baseline) ? 1 : 0;
      const sourceKey = rec.source_key ? String(rec.source_key).trim().slice(0, 160) : null;

      const info = stmt.run(
        inv, slave, subsystem, recordType, partCode, qtyNum,
        actionType, notes, performedBy, performedAtMs, resetBaseline, now, sourceKey,
      );
      if (info.changes > 0) inserted++;
      else skipped++;
    }
  });

  runTx(records);
  return { ok: true, inserted, skipped, total: records.length };
}

function listMaintenanceLogs(db, inv = null, limit = 150, recordType = null) {
  const lim = Math.max(1, Math.min(5000, Number(limit) || 150));
  const hasExtended = (() => {
    try {
      ensureMaintenanceSchema(db);
      const cols = _safeAll(db, `PRAGMA table_info(inverter_maintenance_log)`);
      return cols.some((c) => c.name === "record_type");
    } catch (_) {
      return false;
    }
  })();

  const typeFilter = recordType && VALID_RECORD_TYPES.has(String(recordType)) ? String(recordType) : null;

  if (hasExtended) {
    const clauses = [];
    const params = [];
    if (inv != null) {
      clauses.push("inverter = ?");
      params.push(Number(inv));
    }
    if (typeFilter) {
      clauses.push("record_type = ?");
      params.push(typeFilter);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(lim);
    return _safeAll(db, `
      SELECT id, inverter, slave, subsystem, record_type, part_code, qty,
             action_type, notes, performed_by, performed_at_ms, reset_baseline, created_at_ms
        FROM inverter_maintenance_log
       ${whereSql}
       ORDER BY performed_at_ms DESC, id DESC
       LIMIT ?
    `, params);
  }

  const rows = inv != null
    ? _safeAll(db, `
        SELECT id, inverter, slave, subsystem, action_type, notes, performed_by,
               performed_at_ms, reset_baseline, created_at_ms
          FROM inverter_maintenance_log
         WHERE inverter = ?
         ORDER BY performed_at_ms DESC, id DESC
         LIMIT ?
      `, [Number(inv), lim])
    : _safeAll(db, `
        SELECT id, inverter, slave, subsystem, action_type, notes, performed_by,
               performed_at_ms, reset_baseline, created_at_ms
          FROM inverter_maintenance_log
         ORDER BY performed_at_ms DESC, id DESC
         LIMIT ?
      `, [lim]);
  return rows.map((r) => ({ ...r, record_type: "maintenance", part_code: "", qty: null }));
}

function addMaintenanceLog(db, payload = {}) {
  try { ensureMaintenanceSchema(db); } catch (_) {}
  const inv = Number(payload.inverter);
  if (!Number.isFinite(inv) || inv < 1 || inv > 99) {
    throw new Error("Invalid inverter number");
  }
  const slave = Number(payload.slave || 0);
  if (!Number.isFinite(slave) || slave < 0 || slave > 4) {
    throw new Error("Invalid node/slave (must be 0 for all stages or 1–4)");
  }
  const subsystem = VALID_SUBSYSTEMS.has(String(payload.subsystem || "all"))
    ? String(payload.subsystem || "all")
    : "all";
  const recordType = VALID_RECORD_TYPES.has(String(payload.record_type || "maintenance"))
    ? String(payload.record_type)
    : "maintenance";
  const partCode = String(payload.part_code || "").trim().slice(0, 80);
  const qtyNum = payload.qty != null && payload.qty !== "" && Number.isFinite(Number(payload.qty))
    ? Number(payload.qty)
    : null;
  const actionType = String(payload.action_type || "").trim().slice(0, 160);
  if (!actionType) throw new Error("action_type is required");
  const notes = String(payload.notes || "").trim().slice(0, 1500);
  const performedBy = String(payload.performed_by || "OPERATOR").trim().slice(0, 80) || "OPERATOR";
  const now = Date.now();
  const performedAtMs = Number.isFinite(Number(payload.performed_at_ms)) && Number(payload.performed_at_ms) > 0
    ? Number(payload.performed_at_ms)
    : now;
  const resetBaseline = payload.reset_baseline === false || Number(payload.reset_baseline) === 0 ? 0 : 1;

  const hasExtended = _safeAll(db, `PRAGMA table_info(inverter_maintenance_log)`).some((c) => c.name === "record_type");
  const info = hasExtended
    ? db.prepare(`
        INSERT INTO inverter_maintenance_log
          (inverter, slave, subsystem, record_type, part_code, qty, action_type, notes, performed_by, performed_at_ms, reset_baseline, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(inv, slave, subsystem, recordType, partCode, qtyNum, actionType, notes, performedBy, performedAtMs, resetBaseline, now)
    : db.prepare(`
        INSERT INTO inverter_maintenance_log
          (inverter, slave, subsystem, action_type, notes, performed_by, performed_at_ms, reset_baseline, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(inv, slave, subsystem, actionType, notes, performedBy, performedAtMs, resetBaseline, now);

  return _safeGet(db, `SELECT * FROM inverter_maintenance_log WHERE id = ?`, [info.lastInsertRowid]);
}

function deleteMaintenanceLog(db, id) {
  const rowId = Number(id);
  if (!Number.isFinite(rowId) || rowId <= 0) throw new Error("Invalid maintenance log id");
  const info = db.prepare(`DELETE FROM inverter_maintenance_log WHERE id = ?`).run(rowId);
  return { deleted: info.changes > 0, id: rowId };
}

// ─── Periodic Trend Snapshot Writer & Pruner ─────────────────────────────────

function captureInverterHealthSnapshots(ctx, nowMs = Date.now()) {
  const db = ctx.db;
  if (!db || !db.open) return 0;
  const fleet = computeFleetInverterHealth(ctx, { windowDays: DEFAULT_WINDOW_DAYS, now: nowMs });
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO inverter_health_snapshot
      (timestamp_ms, inverter, health_pct, risk_score, tier,
       igbt_risk, ac_risk, cooling_risk, dc_risk, control_risk, capacity_risk,
       active_stages, critical_alarm_count, peer_temp_delta_c, thermal_derate_min,
       zmin_kohm, peer_yield_pct)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertTx = db.transaction((list) => {
    for (const inv of list) {
      stmt.run(
        nowMs,
        inv.inverter,
        inv.health_pct,
        inv.risk_score,
        inv.tier,
        inv.pillars.igbt.risk,
        inv.pillars.ac_switchgear.risk,
        inv.pillars.cooling.risk,
        inv.pillars.dc_insulation.risk,
        inv.pillars.control_comms.risk,
        inv.pillars.capacity_redundancy.risk,
        inv.future_proofing.configured_stages,
        inv.critical_alarms.total_episodes,
        inv.pillars.cooling.metrics.worst_peer_temp_delta_c,
        inv.pillars.cooling.metrics.thermal_derate_min_14d,
        inv.pillars.dc_insulation.metrics.zmin_kohm,
        inv.pillars.dc_insulation.metrics.worst_peer_yield_pct,
      );
    }
  });
  insertTx(fleet.inverters || []);
  return (fleet.inverters || []).length;
}

function pruneInverterHealthSnapshots(db, nowMs = Date.now()) {
  if (!db || !db.open) return 0;
  const cutoff = nowMs - SNAPSHOT_RETAIN_DAYS * 86_400_000;
  const info = db.prepare(`DELETE FROM inverter_health_snapshot WHERE timestamp_ms < ?`).run(cutoff);
  return Number(info?.changes || 0);
}

// ─── Capital-Planning / Future-Proofing CSV Export ───────────────────────────

function buildInverterHealthCsv(fleetData) {
  const headers = [
    "Priority_Rank",
    "Inverter",
    "IP",
    "Status_Tier",
    "Health_Pct",
    "Risk_Score",
    "Trend_7d_Delta",
    "Active_Stages",
    "Total_Bays",
    "Lost_Capacity_kW",
    "At_Risk_Capacity_kW",
    "IGBT_Risk",
    "AC_Switchgear_Risk",
    "Cooling_Risk",
    "DC_Insulation_Risk",
    "Control_Comms_Risk",
    "Capacity_Risk",
    "Critical_Alarms_Window",
    "Live_Critical_Alarms",
    "Worst_Peer_Temp_Delta_C",
    "Thermal_Derate_Min_14d",
    "Min_Insulation_kOhm",
    "Worst_Peer_Yield_Pct",
    "Availability_14d_Pct",
    "Availability_Window_Pct",
    "Commboard_Generation",
    "Top_Findings",
    "Recommended_Actions",
    "Suggested_Spares",
  ];

  const lines = [headers.join(",")];
  const list = fleetData?.inverters || [];
  list.forEach((inv, idx) => {
    const row = [
      idx + 1,
      `INV ${String(inv.inverter).padStart(2, "0")}`,
      inv.ip,
      inv.tier_label,
      inv.health_pct ?? "",
      inv.risk_score ?? "",
      inv.trend?.delta_7d != null ? `${inv.trend.delta_7d > 0 ? "+" : ""}${inv.trend.delta_7d}` : "",
      inv.future_proofing.configured_stages,
      inv.future_proofing.total_bays,
      inv.future_proofing.lost_capacity_kw,
      inv.future_proofing.at_risk_capacity_kw,
      inv.pillars.igbt.risk,
      inv.pillars.ac_switchgear.risk,
      inv.pillars.cooling.risk,
      inv.pillars.dc_insulation.risk,
      inv.pillars.control_comms.risk,
      inv.pillars.capacity_redundancy.risk,
      inv.critical_alarms.total_episodes,
      inv.critical_alarms.live_labels.join(" | "),
      inv.pillars.cooling.metrics.worst_peer_temp_delta_c ?? "",
      inv.pillars.cooling.metrics.thermal_derate_min_14d ?? 0,
      inv.pillars.dc_insulation.metrics.zmin_kohm ?? "",
      inv.pillars.dc_insulation.metrics.worst_peer_yield_pct ?? "",
      inv.pillars.control_comms.metrics.availability_14d_pct ?? "",
      inv.historical_context?.availability_window_pct ?? "",
      inv.future_proofing.commboard_label,
      inv.top_findings.slice(0, 3).map((f) => f.text).join(" ; "),
      inv.recommended_actions.slice(0, 3).map((a) => a.action).join(" ; "),
      inv.future_proofing.spares_suggested.join(" | "),
    ];
    lines.push(row.map(_escapeCsv).join(","));
  });

  return lines.join("\r\n") + "\r\n";
}

module.exports = {
  DEFAULT_WINDOW_DAYS,
  PEER_WINDOW_DAYS,
  VALID_SUBSYSTEMS,
  VALID_RECORD_TYPES,
  parseHealthWindowOption,
  getHistoryCoverageSummary,
  loadMaintenanceResetCutoffs,
  loadRollingImbalance7d,
  computeFleetInverterHealth,
  computeSingleInverterPassport,
  backfillInverterHealthHistory,
  ensureMaintenanceSchema,
  seedHistoricalMaintenanceData,
  parseIngeconSerialYear,
  classifyNodePowerBlock,
  listMaintenanceLogs,
  addMaintenanceLog,
  deleteMaintenanceLog,
  captureInverterHealthSnapshots,
  pruneInverterHealthSnapshots,
  buildInverterHealthCsv,
};
