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
const SNAPSHOT_RETAIN_DAYS = 730;
const BACKFILL_MAX_DAYS = 730;
const READAT_DEDUP_BUCKET_MS = 5 * 60 * 1000;
const HEALTH_MODEL_VERSION = "5c"; // v5c: Conditional dominance guard, confirmed-alarm wear priority, calibration deadbands, K1/Power Block replacement reset awareness
const TELEMETRY_CACHE_TTL_MS = 5 * 60 * 1000;      // inverter_5min_param updates every 5 min
const FLEET_CACHE_TTL_MS = 2 * 60 * 1000;          // 2-min TTL for short rolling fleet windows
const FLEET_ALL_CACHE_TTL_MS = 10 * 60 * 1000;     // 10-min TTL for All-History archive assessments
const ARCHIVE_BULK_CACHE_TTL_MS = 30 * 60 * 1000;  // 30-min TTL for immutable archive shard scans (invalidated on CRUD)

// Per-DB in-memory caches (WeakMap so test DBs GC cleanly; bypassed when opts.now is explicitly supplied)
const _telemetryCache = new WeakMap();
const _fleetResultCache = new WeakMap();
const _archiveBulkCache = new WeakMap();

function invalidateInverterHealthCache(db) {
  if (!db) return;
  try { _fleetResultCache.delete(db); } catch (_) {}
  try { _archiveBulkCache.delete(db); } catch (_) {}
}

function _getArchiveCached(db, key, ttlMs, loader) {
  if (!db) return loader();
  let map = _archiveBulkCache.get(db);
  if (!map) {
    map = new Map();
    _archiveBulkCache.set(db, map);
  }
  const now = Date.now();
  const hit = map.get(key);
  if (hit && (now - hit.ts) < ttlMs) return hit.data;
  const data = loader();
  map.set(key, { ts: now, data });
  return data;
}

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

function _resolveReplacementResetSubsystems(row) {
  const subs = new Set();
  const isPms = String(row?.record_type || "").toLowerCase() === "pms";
  const isExplicitReset = Number(row?.reset_baseline) === 1;
  if (isPms && !isExplicitReset) return [];
  if (isExplicitReset) {
    subs.add(String(row?.subsystem || "all"));
  }
  const partCode = String(row?.part_code || "").trim();
  const actionType = String(row?.action_type || "").trim();
  const isPowerBlockReplacement = /^INV-PB$/i.test(partCode) ||
    /\b(?:installed|replaced|new|swapped)\b.*power\s*block|\bpower\s*block\b.*\b(?:replaced|replacement|installed|swap|swapped|changed)\b/i.test(actionType);
  const isContactorReplacement = /^INV-(?:CTR|K1|CNT)/i.test(partCode) ||
    /\b(?:replaced|installed|new|changed|swapped)\b.*(?:contactor|\bk1\b)|(?:contactor|\bk1\b).*\b(?:replaced|replacement|installed|changed|swapped)\b/i.test(actionType);
  if (isPowerBlockReplacement) subs.add("igbt");
  if (isContactorReplacement) subs.add("ac_switchgear");
  return [...subs];
}

/**
 * Load effective maintenance reset cutoffs per (inverter, slave, subsystem).
 */
function loadMaintenanceResetCutoffs(db) {
  const rows = _safeAll(db, `
    SELECT inverter, slave, subsystem, record_type, part_code, action_type, performed_at_ms, reset_baseline
      FROM inverter_maintenance_log
     WHERE performed_at_ms IS NOT NULL
  `);
  const map = new Map();
  for (const r of rows) {
    const ts = Number(r.performed_at_ms || 0);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const inv = Number(r.inverter);
    const slave = Number(r.slave || 0);
    for (const sub of _resolveReplacementResetSubsystems(r)) {
      const key = `${inv}|${slave}|${sub}`;
      const prev = map.get(key) || 0;
      if (ts > prev) map.set(key, ts);
    }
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
function _loadAlarmsArchiveAware(ctx, cutoffMs, nowMs, inverter = null, cacheOpts = {}) {
  const exec = () => {
    let rows = null;
    if (typeof ctx.queryAllAlarmsArchiveAware === "function") {
      try {
        rows = ctx.queryAllAlarmsArchiveAware(cutoffMs, nowMs, inverter ? { inverter } : {});
      } catch (_) { rows = null; }
    }
    if (!Array.isArray(rows)) {
      const db = ctx.db;
      if (inverter) {
        rows = _safeAll(db, `
          SELECT id, ts, cleared_ts, inverter, unit, alarm_value
            FROM alarms
           WHERE inverter = ? AND (ts >= ? OR cleared_ts IS NULL) AND ts <= ?
           ORDER BY ts ASC
        `, [Number(inverter), cutoffMs, nowMs]);
      } else {
        rows = _safeAll(db, `
          SELECT id, ts, cleared_ts, inverter, unit, alarm_value
            FROM alarms
           WHERE (ts >= ? OR cleared_ts IS NULL) AND ts <= ?
           ORDER BY ts ASC
        `, [cutoffMs, nowMs]);
      }
    }
    return rows.filter((r) => Number(r?.ts || 0) <= nowMs);
  };
  if (cacheOpts.useArchiveCache && !inverter && ctx.db) {
    const bucket = cutoffMs <= 0 ? "all" : Math.floor(cutoffMs / 300_000);
    const endDateStr = _manilaDateDaysAgo(nowMs, 0);
    return _getArchiveCached(ctx.db, `alarms|${bucket}|${endDateStr}`, ARCHIVE_BULK_CACHE_TTL_MS, exec);
  }
  return exec();
}

/**
 * Load ALL critical stop-reason events across:
 *   1. `inverter_stop_reasons_std` (hot DB)
 *   2. `inverter_stop_reasons` (hot DB + ALL archive shards via queryStopReasonsRangeArchiveAware)
 * Deduplicated per (ip, slave, motive, 5-min bucket).
 */
function _loadCriticalStopEventsBulk(ctx, cutoffMs, nowMs, cacheOpts = {}) {
  const exec = () => {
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
        SELECT inverter_ip, slave, motparo AS code, read_at_ms, event_at_ms, alarma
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
      const ts = Number(r.read_at_ms || 0);
      if (ts <= 0 || ts < cutoffMs || ts > nowMs) continue;
      if (!inverterHealth.overlapsSolarWindow(ts, ts)) continue;
      pushRow(r.inverter_ip, r.slave, r.code, ts, r.timestamp_iso, "std");
    }
    for (const r of vdrRows) {
      const code = r.motparo != null ? r.motparo : r.code;
      const evMs = Number(r.event_at_ms);
      const evTs = (Number.isFinite(evMs) && evMs > 0) ? evMs : Number(r.read_at_ms || 0);
      if (evTs <= 0 || evTs < cutoffMs || evTs > nowMs) continue;
      // Only daytime solar-window stops represent active generation/contactor events (excludes 00:10 sweeps & after-17:30 dusk disconnects)
      if (!inverterHealth.overlapsSolarWindow(evTs, evTs)) continue;
      // Exclude non-K1 0x0240 (DC Protection + ADC Sync) rows misfiled under motparo=24 when K1 bit (0x0100) is absent
      if (Number(code) === 24 && r.alarma != null) {
        const al = Number(r.alarma) & 0xFFFF;
        if ((al & 0x0240) === 0x0240 && (al & 0x0100) === 0) continue;
      }
      const iso = new Date(evTs).toISOString();
      pushRow(r.inverter_ip, r.slave, code, evTs, iso, "vendor");
    }

    for (const list of byNode.values()) {
      list.sort((a, b) => b.read_at_ms - a.read_at_ms);
    }
    allEvents.sort((a, b) => b.read_at_ms - a.read_at_ms);
    return { byNode, allEvents };
  };
  if (cacheOpts.useArchiveCache && ctx.db) {
    const bucket = cutoffMs <= 0 ? "all" : Math.floor(cutoffMs / 300_000);
    const endDateStr = _manilaDateDaysAgo(nowMs, 0);
    return _getArchiveCached(ctx.db, `stops|${bucket}|${endDateStr}`, ARCHIVE_BULK_CACHE_TTL_MS, exec);
  }
  return exec();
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

function _countStopsForNode(events, cutoffBySubsystem, nowMs = null) {
  const hasNow = nowMs != null && Number.isFinite(Number(nowMs));
  const cutoff15d = hasNow ? (Number(nowMs) - 15 * 86_400_000) : null;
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
    recent_15d: hasNow ? {
      thermal: 0,
      frama: 0,
      pi_ana: 0,
      iac_rms: 0,
      iac_inst: 0,
      error_fatal: 0,
      contactor: 0,
      varistors: 0,
    } : null,
    wear_gt15d: hasNow ? {
      thermal: 0,
      frama: 0,
      pi_ana: 0,
      iac_rms: 0,
      iac_inst: 0,
      error_fatal: 0,
      contactor: 0,
      varistors: 0,
    } : null,
    last_ts: {
      thermal: null,
      frama: null,
      pi_ana: null,
      iac_rms: null,
      iac_inst: null,
      error_fatal: null,
      contactor: null,
      varistors: null,
    },
  };
  if (!Array.isArray(events)) return counts;

  const bumpTs = (key, ts) => {
    if (ts > 0 && (counts.last_ts[key] == null || ts > counts.last_ts[key])) {
      counts.last_ts[key] = ts;
    }
    if (counts.recent_15d && cutoff15d != null && ts >= cutoff15d && counts.recent_15d[key] != null) {
      counts.recent_15d[key]++;
    } else if (counts.wear_gt15d && cutoff15d != null && ts > 0 && ts < cutoff15d && counts.wear_gt15d[key] != null) {
      counts.wear_gt15d[key] += inverterHealth.computeFaultRecencyFactor(ts, nowMs).factor;
    }
  };

  for (const e of events) {
    const c = Number(e.motive_code);
    const ts = Number(e.read_at_ms || 0);
    if ((c === 7 || c === 21) && ts >= cutoffBySubsystem.cooling) {
      counts.thermal++; counts.total_critical++; bumpTs("thermal", ts);
    } else if ((c === 13 || c === 29 || c === 30) && ts >= cutoffBySubsystem.igbt) {
      counts.frama++; counts.total_critical++; bumpTs("frama", ts);
    } else if (c === 26 && ts >= cutoffBySubsystem.igbt) {
      counts.pi_ana++; counts.total_critical++; bumpTs("pi_ana", ts);
    } else if (c === 6 && ts >= cutoffBySubsystem.igbt) {
      counts.iac_rms++; counts.total_critical++; bumpTs("iac_rms", ts);
    } else if (c === 14 && ts >= cutoffBySubsystem.igbt) {
      counts.iac_inst++; counts.total_critical++; bumpTs("iac_inst", ts);
    } else if (c === 28 && ts >= cutoffBySubsystem.igbt) {
      counts.error_fatal++; counts.total_critical++; bumpTs("error_fatal", ts);
    } else if ((c === 22 || c === 23 || c === 24) && ts >= cutoffBySubsystem.ac_switchgear) {
      counts.contactor++; counts.total_critical++; bumpTs("contactor", ts);
    } else if (c === 4 && ts >= cutoffBySubsystem.ac_switchgear) {
      counts.varistors++; counts.total_critical++; bumpTs("varistors", ts);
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

function _popcount16(v) {
  let x = (Number(v) | 0) & 0xFFFF;
  x = x - ((x >> 1) & 0x5555);
  x = (x & 0x3333) + ((x >> 2) & 0x3333);
  x = (x + (x >> 4)) & 0x0F0F;
  return ((x * 0x0101) >> 8) & 0xFF;
}

function _extractChatterStats(_alarmRows, _cutoffMs) {
  // Per Inverter Manual AAV2013IQE01_ §19.2 & §19.4.4, 0x0800 (bit 11) is Power Block Branch Fault
  // (not K1 contactor chatter), while K1n contactor faults are signaled via 0x0100 + stop motive 24.
  return { count: 0, last_ts: null };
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

function _classifyAlertTier(inv) {
  const isOos = Boolean(inv?.future_proofing?.is_out_of_service) || inv?.tier === "offline" || inv?.tier === "decommissioned";
  if (isOos || inv?.tier === "eol" || inv?.tier === "aging") return "RED FLAG";
  if (inv?.tier === "watch") return "YELLOW ALERT";
  return "GREEN";
}

function _deriveFiveYearOutlook(inv) {
  const isOos = Boolean(inv?.future_proofing?.is_out_of_service) || inv?.tier === "offline" || inv?.tier === "decommissioned";
  if (isOos) return "Replace Unit";
  const cfg = inv?.future_proofing?.configured_stages ?? 0;
  const miss = Math.max(0, (inv?.future_proofing?.total_bays ?? 4) - cfg);
  if (inv?.tier === "eol" || inv?.tier === "aging") {
    return miss > 0 ? `Priority Upgrade (${miss} Node${miss > 1 ? "s" : ""} Missing)` : "Priority Intervention";
  }
  if (inv?.tier === "watch") {
    return miss > 0 ? `Watch (${miss} Node${miss > 1 ? "s" : ""} Missing)` : "Watch (Fault Monitoring)";
  }
  return "5-Yr Reliable";
}

function _buildTrafficLightSummary(inverters) {
  const green = [];
  const yellow = [];
  const red = [];
  for (const inv of inverters || []) {
    const n = Number(inv.inverter);
    const tier = inv.alert_tier || _classifyAlertTier(inv);
    if (tier === "RED FLAG") red.push(n);
    else if (tier === "YELLOW ALERT") yellow.push(n);
    else green.push(n);
  }
  green.sort((a, b) => a - b);
  yellow.sort((a, b) => a - b);
  red.sort((a, b) => a - b);
  const total = Math.max(1, (inverters || []).length);
  return {
    green_units: green,
    yellow_units: yellow,
    red_units: red,
    green_pct: Math.round((green.length / total) * 100),
    yellow_pct: Math.round((yellow.length / total) * 100),
    red_pct: Math.round((red.length / total) * 100),
  };
}

function _buildCriticalAlarmsTrendSummary(inverters, episodes, resets, nowMs) {
  const DAY_MS = 86_400_000;
  const list = Array.isArray(episodes) ? episodes : [];
  const invList = Array.isArray(inverters) ? inverters : [];
  const reportDate = _manilaDateDaysAgo(nowMs, 0);
  const reportMonth = reportDate.slice(0, 7);
  const firstMonth = list.length > 0 ? list[0].month : reportMonth;

  const months = [];
  let [y, m] = firstMonth.split("-").map(Number);
  const [ey, em] = reportMonth.split("-").map(Number);
  while (y < ey || (y === ey && m <= em)) {
    months.push(`${y}-${String(m).padStart(2, "0")}`);
    m++;
    if (m > 12) { m = 1; y++; }
    if (months.length >= 24) break;
  }
  if (months.length === 0) months.push(reportMonth);

  const fullResetByInv = new Map();
  for (const r of resets || []) {
    if (String(r.subsystem || "") === "all" && Number(r.slave || 0) === 0) {
      fullResetByInv.set(Number(r.inverter), {
        date: _manilaDateDaysAgo(Number(r.performed_at_ms || 0), 0),
        action: String(r.action_type || "Baseline Reset"),
      });
    }
  }

  const byInverter = [...invList]
    .sort((a, b) => Number(a.inverter) - Number(b.inverter))
    .map((invObj) => {
      const n = Number(invObj.inverter);
      const isOos = Boolean(invObj?.future_proofing?.is_out_of_service) || invObj?.tier === "offline" || invObj?.tier === "decommissioned";
      const eps = list.filter((e) => Number(e.inverter) === n);
      const byMonth = {};
      for (const ym of months) byMonth[ym] = 0;
      const byCode = {};
      let prior75 = 0; let last15 = 0; let prior30 = 0; let last30 = 0;
      let lastTs = null; let lastDate = "—";
      for (const e of eps) {
        if (byMonth[e.month] != null) byMonth[e.month]++;
        const age = nowMs - Number(e.ts || 0);
        if (age <= 15 * DAY_MS) last15++;
        else if (age <= 90 * DAY_MS) prior75++;
        if (age <= 30 * DAY_MS) last30++;
        else if (age <= 60 * DAY_MS) prior30++;
        if (lastTs == null || e.ts > lastTs) { lastTs = e.ts; lastDate = e.date; }
        const ck = `${e.label} (${e.hex})`;
        byCode[ck] = (byCode[ck] || 0) + 1;
      }
      const total = eps.length;
      const total90 = prior75 + last15;
      const prior15Rate = prior75 / 5;
      const daysQuiet = lastTs != null ? Math.max(0, Math.round((nowMs - lastTs) / DAY_MS)) : null;

      let verdict = "Clean (0 Faults)";
      let sortRank = 6;
      if (isOos) { verdict = "Out of Service"; sortRank = 7; }
      else if (total === 0) { verdict = "Clean (0 Faults)"; sortRank = 6; }
      else if (last15 >= 2 && last15 > prior15Rate) { verdict = "Worsening ↑"; sortRank = 1; }
      else if (last15 >= 2) { verdict = "Recurring →"; sortRank = 2; }
      else if (last15 === 1 && prior75 === 0) { verdict = "Isolated (1 Recent)"; sortRank = 3; }
      else if (last15 === 1 && prior15Rate < 1.5) { verdict = "Recurring →"; sortRank = 2; }
      else if (prior75 > 0 && last15 < prior15Rate) { verdict = "Improving ↓"; sortRank = 4; }
      else { verdict = "Resolved / Quiet"; sortRank = 5; }

      const topTypes = Object.entries(byCode)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([k, v]) => `${k} ×${v}`)
        .join("; ");
      const extraTypes = Object.keys(byCode).length > 3 ? ` (+${Object.keys(byCode).length - 3} more)` : "";
      const resetNote = fullResetByInv.get(n);
      const faultSummary = isOos
        ? `Out of service since ${invObj?.future_proofing?.out_of_service_since || "2026-08-07"}`
        : (total > 0
          ? `${topTypes}${extraTypes}`
          : (resetNote ? `0 post-reset (baseline reset ${resetNote.date}: ${resetNote.action})` : "No confirmed critical inverter faults"));

      return {
        inverter: n,
        label: `INV ${String(n).padStart(2, "0")}`,
        status: invObj?.tier_label || (isOos ? "Out of Service" : "Healthy"),
        tier: invObj?.tier || "healthy",
        is_oos: isOos,
        by_month: byMonth,
        total,
        prior_75d: prior75,
        last_15d: last15,
        total_90d: total90,
        prior_30d: prior30,
        last_30d: last30,
        last_fault_date: lastDate,
        days_quiet: daysQuiet,
        verdict,
        sort_rank: sortRank,
        fault_summary: faultSummary,
      };
    });

  byInverter.sort((a, b) => {
    if (a.sort_rank !== b.sort_rank) return a.sort_rank - b.sort_rank;
    if (a.sort_rank === 1 || a.sort_rank === 2 || a.sort_rank === 3) return (b.last_15d - a.last_15d) || (b.prior_75d - a.prior_75d) || (b.total - a.total);
    if (a.sort_rank === 4) return (b.prior_75d - a.prior_75d) || (b.total - a.total) || (a.inverter - b.inverter);
    if (a.sort_rank === 5) return (b.total - a.total) || (a.inverter - b.inverter);
    return a.inverter - b.inverter;
  });

  const faultMap = new Map();
  for (const e of list) {
    const key = `${e.hex}|${e.label}`;
    if (!faultMap.has(key)) {
      const mObj = {};
      for (const ym of months) mObj[ym] = 0;
      faultMap.set(key, { hex: e.hex, label: e.label, by_month: mObj, total: 0, prior_75d: 0, last_15d: 0, last_ts: null, last_seen: "—", by_inv: {} });
    }
    const st = faultMap.get(key);
    if (st.by_month[e.month] != null) st.by_month[e.month]++;
    st.total++;
    const age = nowMs - Number(e.ts || 0);
    if (age <= 15 * DAY_MS) st.last_15d++;
    else if (age <= 90 * DAY_MS) st.prior_75d++;
    if (st.last_ts == null || e.ts > st.last_ts) { st.last_ts = e.ts; st.last_seen = e.date; }
    st.by_inv[e.inverter] = (st.by_inv[e.inverter] || 0) + 1;
  }

  const fleetTotal = byInverter.reduce((a, r) => a + r.total, 0);
  const byFaultMode = [...faultMap.values()].map((ft) => {
    const total90 = ft.prior_75d + ft.last_15d;
    const prior15Rate = ft.prior_75d / 5;
    const daysQuiet = ft.last_ts != null ? Math.max(0, Math.round((nowMs - ft.last_ts) / DAY_MS)) : null;
    let verdict = "Quiet / Resolved";
    if (ft.last_15d >= 2 && ft.last_15d > prior15Rate) verdict = "Worsening ↑";
    else if (ft.last_15d >= 2) verdict = "Recurring →";
    else if (ft.last_15d === 1 && ft.prior_75d === 0) verdict = "Isolated";
    else if (ft.prior_75d > 0 && ft.last_15d < prior15Rate) verdict = "Improving ↓";
    const topUnits = Object.entries(ft.by_inv)
      .sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]))
      .slice(0, 5)
      .map(([invK, cnt]) => `INV ${String(invK).padStart(2, "0")} (×${cnt})`)
      .join(", ");
    const extraUnits = Object.keys(ft.by_inv).length > 5 ? ` +${Object.keys(ft.by_inv).length - 5} more` : "";
    return {
      hex: ft.hex,
      label: ft.label,
      by_month: ft.by_month,
      total: ft.total,
      prior_75d: ft.prior_75d,
      last_15d: ft.last_15d,
      total_90d: total90,
      share_pct: fleetTotal > 0 ? Math.round((ft.total / fleetTotal) * 1000) / 10 : 0,
      last_seen: ft.last_seen,
      days_quiet: daysQuiet,
      verdict,
      affected_inverters: `${topUnits}${extraUnits}`,
    };
  }).sort((a, b) => (b.last_15d - a.last_15d) || (b.prior_75d - a.prior_75d) || (b.total - a.total));

  const fleetByMonth = {};
  for (const ym of months) fleetByMonth[ym] = byInverter.reduce((a, r) => a + (r.by_month[ym] || 0), 0);
  const fleetPrior75 = byInverter.reduce((a, r) => a + r.prior_75d, 0);
  const fleetLast15 = byInverter.reduce((a, r) => a + r.last_15d, 0);
  const fleetTotal90 = fleetPrior75 + fleetLast15;
  const fleetPrior15Pace = Math.round((fleetPrior75 / 5) * 10) / 10;
  const fleetPacePct = fleetPrior15Pace > 0
    ? Math.round(((fleetLast15 - fleetPrior15Pace) / fleetPrior15Pace) * 100)
    : (fleetLast15 > 0 ? 100 : 0);
  const fleetPrior30 = byInverter.reduce((a, r) => a + r.prior_30d, 0);
  const fleetLast30 = byInverter.reduce((a, r) => a + r.last_30d, 0);
  const fleetPct30 = fleetPrior30 > 0 ? Math.round(((fleetLast30 - fleetPrior30) / fleetPrior30) * 100) : (fleetLast30 > 0 ? 100 : 0);
  const lastEp = list.length > 0 ? list[list.length - 1] : null;

  return {
    months,
    fleet_by_month: fleetByMonth,
    fleet_total: fleetTotal,
    fleet_prior_75d: fleetPrior75,
    fleet_last_15d: fleetLast15,
    fleet_total_90d: fleetTotal90,
    fleet_prior_30d: fleetPrior30,
    fleet_last_30d: fleetLast30,
    fleet_pct_30d: fleetPct30,
    fleet_prior_15d_pace: fleetPrior15Pace,
    fleet_pace_pct: fleetPacePct,
    fleet_last_fault_date: lastEp ? lastEp.date : "—",
    fleet_days_quiet: lastEp ? Math.max(0, Math.round((nowMs - Number(lastEp.ts)) / DAY_MS)) : null,
    counts: {
      worsening: byInverter.filter((r) => r.sort_rank === 1).length,
      recurring: byInverter.filter((r) => r.sort_rank === 2).length,
      isolated: byInverter.filter((r) => r.sort_rank === 3).length,
      improving: byInverter.filter((r) => r.sort_rank === 4).length,
      resolved: byInverter.filter((r) => r.sort_rank === 5).length,
      clean: byInverter.filter((r) => r.sort_rank === 6).length,
      oos: byInverter.filter((r) => r.sort_rank === 7).length,
    },
    by_inverter: byInverter,
    by_fault_mode: byFaultMode,
  };
}

/**
 * computeFleetInverterHealth(ctx, opts) → complete 27-inverter fleet assessment
 */
function computeFleetInverterHealth(ctx, opts = {}) {
  const db = ctx.db;
  const hasExplicitNow = opts.now != null && Number.isFinite(Number(opts.now));
  const rawNow = hasExplicitNow ? Number(opts.now) : Date.now();
  // Live assessments & exports strictly cover completed full Manila days through yesterday
  // (23:59:59.999 PHT), excluding the running/incomplete current day.
  const useLastFullDay = !hasExplicitNow && opts.includeRunningDay !== true;
  const maxDateStr = useLastFullDay ? _manilaDateDaysAgo(rawNow, 1) : _manilaDateDaysAgo(rawNow, 0);
  const now = useLastFullDay ? _manilaEndOfDayMs(maxDateStr) : rawNow;
  const win = parseHealthWindowOption(opts.windowDays);
  const cutoffMs = win.allHistory ? 0 : (now - win.windowDays * 86_400_000);
  const ratedKw = Number(ctx.ratedKwPerNode) > 0 ? Number(ctx.ratedKwPerNode) : 249.41;

  // Serve cached full-fleet result on live requests (bypassed on explicit now, onlyInverter, force, or maintenance mutation)
  const canUseCache = Boolean(db && !hasExplicitNow && !opts.onlyInverter && !opts._returnPlantWideBuckets && !opts.force);
  const fleetCacheKey = `${win.allHistory ? "all" : win.windowDays}|${opts.includeExportEvents ? "exp" : "std"}|${maxDateStr}`;
  const fleetCacheTtlMs = win.allHistory ? FLEET_ALL_CACHE_TTL_MS : FLEET_CACHE_TTL_MS;
  if (canUseCache) {
    const dbMap = _fleetResultCache.get(db);
    const cached = dbMap?.get(fleetCacheKey);
    if (cached && (rawNow - cached.ts) < fleetCacheTtlMs) {
      return cached.result;
    }
  }

  const ipConfig = ctx.loadIpConfigFromDb ? ctx.loadIpConfigFromDb() : { inverters: {}, units: {} };
  const inventory = _resolveFleetInventory(ipConfig, Number(ctx.totalInverters) || 27);
  const getResetCutoff = loadMaintenanceResetCutoffs(db);

  // 1. Bulk 14-day peer telemetry & 30-day boundary Conex cycle rate (5-min per-DB cache on live requests)
  let peerMetricsMap;
  let plantGeneratingNow;
  let conexByNode;

  const canUseTelCache = Boolean(db && !hasExplicitNow && !opts.force);
  const telCached = canUseTelCache ? _telemetryCache.get(db) : null;
  if (telCached && (rawNow - telCached.ts) < TELEMETRY_CACHE_TTL_MS && telCached.ratedKw === ratedKw && telCached.maxDateStr === maxDateStr) {
    peerMetricsMap = telCached.peerMetricsMap;
    plantGeneratingNow = telCached.plantGeneratingNow;
    conexByNode = telCached.conexByNode;
  } else {
    const peerStartDate = _manilaDateDaysAgo(now, PEER_WINDOW_DAYS);
    let paramRows = _safeAll(db, `
      SELECT inverter_ip, slave, date_local, slot_index, ts_ms,
             vdc_v, idc_a, pdc_w, pac_w,
             vac1_v, vac2_v, vac3_v, iac1_a, iac2_a, iac3_a,
             temp_c, tempint_c_avg, tempint_c_max,
             zpos_kohm_min, zpos_kohm_last, zneg_kohm_min, zneg_kohm_last,
             vpv_p_v_avg, vpv_n_v_avg, power_reduction_bits_last
        FROM inverter_5min_param
       WHERE date_local >= ? AND date_local <= ?
    `, [peerStartDate, maxDateStr]);

    // If the last 14 days have zero 5-min param rows (e.g. offline/historical analysis DB),
    // fall back to the most recent 14 distinct dates present up to maxDateStr!
    if (paramRows.length === 0) {
      const latestDateRow = _safeGet(db, `SELECT MAX(date_local) AS d FROM inverter_5min_param WHERE date_local <= ?`, [maxDateStr]);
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

    peerMetricsMap = inverterHealth.computeFleetPeerMetrics(paramRows, {
      ratedKwPerNode: ratedKw,
      now,
      imbalanceWindowDays: 7,
    });

    let liveGeneratingNodes = 0;
    for (const m of peerMetricsMap.values()) {
      if (m.is_online_now && (m.latest_pac_w || 0) >= 15000) liveGeneratingNodes++;
    }
    plantGeneratingNow = useLastFullDay ? false : (liveGeneratingNodes >= 3);

    // Sample only boundary days (2 days at 30d start + 3 most recent completed days) for K1 monotone cycle rate
    const conexStartDate = _manilaDateDaysAgo(now, CONEX_WINDOW_DAYS);
    const conexStartEnd  = _manilaDateDaysAgo(now, Math.max(0, CONEX_WINDOW_DAYS - 2));
    const conexRecentStart = _manilaDateDaysAgo(now, 3);
    const conexRowsAll = _safeAll(db, `
      SELECT inverter_ip, slave, ts_ms, conex_lifetime_last
        FROM inverter_5min_param
       WHERE ((date_local >= ? AND date_local <= ?) OR (date_local >= ? AND date_local <= ?))
         AND conex_lifetime_last IS NOT NULL
       ORDER BY ts_ms ASC
    `, [conexStartDate, conexStartEnd, conexRecentStart, maxDateStr]);
    conexByNode = new Map();
    for (const r of conexRowsAll) {
      const key = `${r.inverter_ip}|${Number(r.slave)}`;
      let list = conexByNode.get(key);
      if (!list) {
        list = [];
        conexByNode.set(key, list);
      }
      list.push({ ts_ms: r.ts_ms, value: r.conex_lifetime_last });
    }

    if (canUseTelCache) {
      _telemetryCache.set(db, { ts: rawNow, ratedKw, maxDateStr, peerMetricsMap, plantGeneratingNow, conexByNode });
    }
  }

  // 2. Bulk ARCHIVE-AWARE alarms query (hot DB + all monthly archive shards!)
  const alarmRowsAll = _loadAlarmsArchiveAware(ctx, cutoffMs, now, null, { useArchiveCache: canUseCache });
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
  const { byNode: stopsByNode, allEvents: allCriticalStopEvents } = _loadCriticalStopEventsBulk(ctx, cutoffMs, now, { useArchiveCache: canUseCache });

  // 3b. Lifetime ARRAYHISTMOTPARO histogram snapshots (pre-dashboard NVRAM history)
  const lifetimeHistMap = _loadLifetimeHistograms(db);

  // 4. (conexByNode populated above from 5-min cached boundary query)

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

  // 7. Full-history & 14-day daytime availability + energy performance from daily_report (up to maxDateStr)
  const availStartDate14 = _manilaDateDaysAgo(now, PEER_WINDOW_DAYS);
  const report14Rows = _safeAll(db, `
    SELECT inverter, AVG(availability_pct) AS avg_avail, AVG(performance_pct) AS avg_perf, COUNT(*) AS day_count
      FROM daily_report
     WHERE date >= ? AND date <= ? AND expected_nodes > 0
     GROUP BY inverter
  `, [availStartDate14, maxDateStr]);
  const avail14ByInv = new Map();
  for (const r of report14Rows) {
    avail14ByInv.set(Number(r.inverter), {
      avg_avail: Number(r.avg_avail),
      avg_perf: Number(r.avg_perf || 0),
      day_count: Number(r.day_count || 0),
    });
  }

  const reportWinSql = win.allHistory
    ? `SELECT inverter, AVG(availability_pct) AS avg_avail, AVG(performance_pct) AS avg_perf, SUM(kwh_total) AS total_kwh, SUM(alarm_count) AS total_alarms, COUNT(*) AS day_count, MIN(date) AS first_date, MAX(date) AS last_date FROM daily_report WHERE date <= ? AND expected_nodes > 0 GROUP BY inverter`
    : `SELECT inverter, AVG(availability_pct) AS avg_avail, AVG(performance_pct) AS avg_perf, SUM(kwh_total) AS total_kwh, SUM(alarm_count) AS total_alarms, COUNT(*) AS day_count, MIN(date) AS first_date, MAX(date) AS last_date FROM daily_report WHERE date >= ? AND date <= ? AND expected_nodes > 0 GROUP BY inverter`;
  const reportWinRows = _safeAll(db, reportWinSql, win.allHistory ? [maxDateStr] : [_manilaDateDaysAgo(now, win.windowDays), maxDateStr]);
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

  // 8. Bulk APC / Grid-control verification reliability (up to completed day cutoff)
  const apcRows = _safeAll(db, `SELECT inverter_ip, result FROM apc_verify_log WHERE write_ts_ms >= ? AND write_ts_ms <= ?`, [cutoffMs, now]);
  const gcRows = _safeAll(db, `SELECT inverter_ip, result FROM grid_control_verify_log WHERE write_ts_ms >= ? AND write_ts_ms <= ?`, [cutoffMs, now]);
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
  const tierCounts = { eol: 0, aging: 0, watch: 0, healthy: 0, offline: 0, decommissioned: 0 };
  let healthSum = 0;
  let healthCount = 0;
  let totalActiveStages = 0;
  let totalBays = 0;
  let totalLostKw = 0;
  let totalDecommKw = 0;
  let totalAtRiskKw = 0;
  let legacyCommCount = 0;
  let totalCritAlarmsFleet = 0;
  let liveCritInverters = 0;

  const targetList = opts.onlyInverter != null
    ? inventory.filter((x) => x.inverter === Number(opts.onlyInverter))
    : inventory;

  const criticalTrendEpisodes = [];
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
      const acCutoff = getResetCutoff(inv, slave, "ac_switchgear", cutoffMs);
      const cutoffBySub = {
        all: alarmResetCutoff,
        igbt: getResetCutoff(inv, slave, "igbt", cutoffMs),
        cooling: getResetCutoff(inv, slave, "cooling", cutoffMs),
        ac_switchgear: acCutoff,
        dc_insulation: getResetCutoff(inv, slave, "dc_insulation", cutoffMs),
        control_comms: getResetCutoff(inv, slave, "control_comms", cutoffMs),
      };
      const critAlarmSummary = inverterHealth.classifyCriticalAlarms(rawNodeAlarms, {
        cutoffMs: alarmResetCutoff,
        cutoffBySubsystem: cutoffBySub,
        plantWideBuckets,
        collectEpisodes: true,
        now,
      });
      for (const ep of critAlarmSummary.episode_log || []) {
        const dStr = _manilaDateDaysAgo(ep.ts, 0);
        criticalTrendEpisodes.push({
          ts: ep.ts,
          date: dStr,
          month: dStr.slice(0, 7),
          inverter: inv,
          node: Number(slave),
          bit: ep.bit,
          hex: ep.hex,
          label: ep.label,
          severity: ep.severity,
        });
      }

      const chatterStats = _extractChatterStats(rawNodeAlarms, acCutoff);
      const chatterCount = chatterStats.count;

      const stopEvents = stopsByNode.get(nodeKey) || [];
      const stopCounts = _countStopsForNode(stopEvents, cutoffBySub, now);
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
        stop_last_ts: stopCounts.last_ts,
        chatter_count: chatterCount,
        chatter_last_ts: chatterStats.last_ts,
        contactor_alarm_episodes: 0,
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
    invResult.alert_tier = _classifyAlertTier(invResult);
    invResult.five_yr_outlook = _deriveFiveYearOutlook(invResult);

    inverters.push(invResult);

    if (tierCounts[invResult.tier] != null) tierCounts[invResult.tier]++;
    else tierCounts.offline++;
    if (invResult.health_pct != null && invResult.tier !== "decommissioned") {
      healthSum += invResult.health_pct;
      healthCount++;
    }
    totalActiveStages += invResult.future_proofing.configured_stages;
    totalBays += invResult.future_proofing.total_bays;
    totalLostKw += Number(invResult.future_proofing.lost_capacity_kw || 0);
    totalDecommKw += Number(invResult.future_proofing.decommissioned_capacity_kw || 0);
    totalAtRiskKw += Number(invResult.future_proofing.at_risk_capacity_kw || 0);
    if (invResult.future_proofing.is_legacy_commboard) legacyCommCount++;
    totalCritAlarmsFleet += Number(invResult.critical_alarms.total_episodes || 0);
    if (invResult.critical_alarms.live_mask !== 0) liveCritInverters++;
  }

  const _urgencyOrder = (inv) => {
    if (inv?.future_proofing?.is_out_of_service) return -1;
    const t = inv?.tier;
    return t === "eol" ? 0 : t === "aging" ? 1 : t === "watch" ? 2 : t === "healthy" ? 3 : t === "offline" ? 4 : 5;
  };
  inverters.sort((a, b) => {
    const ta = _urgencyOrder(a);
    const tb = _urgencyOrder(b);
    if (ta !== tb) return ta - tb;
    const ra = Number(a.risk_score ?? 0);
    const rb = Number(b.risk_score ?? 0);
    if (rb !== ra) return rb - ra;
    const ca = Number(a.critical_alarms?.total_episodes || 0);
    const cb = Number(b.critical_alarms?.total_episodes || 0);
    if (cb !== ca) return cb - ca;
    return a.inverter - b.inverter;
  });

  criticalTrendEpisodes.sort((a, b) => a.ts - b.ts);
  const resetRowsSummary = _safeAll(db, `
    SELECT inverter, slave, subsystem, action_type, performed_at_ms
      FROM inverter_maintenance_log
     WHERE reset_baseline = 1
     ORDER BY performed_at_ms ASC
  `).map((m) => ({
    inverter: Number(m.inverter),
    slave: Number(m.slave || 0),
    subsystem: String(m.subsystem || "all"),
    action_type: String(m.action_type || ""),
    performed_at_ms: Number(m.performed_at_ms),
  }));
  const trafficLightSummary = _buildTrafficLightSummary(inverters);
  const criticalAlarmsTrend = _buildCriticalAlarmsTrendSummary(inverters, criticalTrendEpisodes, resetRowsSummary, now);

  const out = {
    ok: true,
    generated_at_ms: rawNow,
    as_of_date: maxDateStr,
    data_cutoff_ms: now,
    rolling_window_days: win.allHistory ? 0 : win.windowDays,
    window_label: win.label,
    all_history: win.allHistory,
    scoring_fault_window_days: inverterHealth.FAULT_RECENCY_ACTIVE_DAYS || 15,
    peer_window_days: PEER_WINDOW_DAYS,
    plant_generating_now: plantGeneratingNow,
    history_coverage: historyCoverage,
    effective_window_days: effectiveWindowDays,
    out_of_service_inverters: inverterHealth.OUT_OF_SERVICE_INVERTERS,
    decommissioned_inverters: {},
    inverters,
    summary: {
      total_inverters: inverters.length,
      active_inverters: inverters.length - tierCounts.decommissioned,
      urgent_count: tierCounts.eol,
      degraded_count: tierCounts.aging,
      watch_count: tierCounts.watch,
      healthy_count: tierCounts.healthy,
      offline_count: tierCounts.offline,
      decommissioned_count: tierCounts.decommissioned,
      attention_needed_count: tierCounts.eol + tierCounts.aging + tierCounts.watch,
      fleet_avg_health_pct: healthCount > 0 ? Math.round((healthSum / healthCount) * 10) / 10 : null,
      total_active_stages: totalActiveStages,
      total_bays: totalBays,
      lost_capacity_kw: Math.round(totalLostKw * 10) / 10,
      decommissioned_capacity_kw: Math.round(totalDecommKw * 10) / 10,
      at_risk_capacity_kw: Math.round(totalAtRiskKw * 10) / 10,
      total_critical_alarms: totalCritAlarmsFleet,
      live_critical_inverters: liveCritInverters,
      traffic_light: trafficLightSummary,
    },
    critical_alarms_trend: criticalAlarmsTrend,
    ahi_reference: inverterHealth.AHI_METHODOLOGY_REFERENCE,
    alarms_policy: {
      included_bits: inverterHealth.SCORED_ALARM_SPECS.map((a) => ({
        bit: a.bit, hex: `0x${a.hex}`, label: a.label, severity: a.severity, pillars: a.pillars,
      })),
      excluded_non_critical_bits: [
        { bit: 0, hex: "0x0001", label: "Frequency Alarm (External Grid)" },
        { bit: 1, hex: "0x0002", label: "Voltage Alarm (External Grid)" },
        { bit: 3, hex: "0x0008", label: "DSP Watchdog Reset (Control Info)" },
        { bit: 6, hex: "0x0040", label: "ADC / Sync Error (Control Info; 0x0240 precursor still scored)" },
        { bit: 9, hex: "0x0200", label: "DC Protection Fault (External DC Field Info)" },
        { bit: 10, hex: "0x0400", label: "Insulation / Ground Fault (External DC Field Info)" },
        { bit: 12, hex: "0x1000", label: "Manual Shutdown (Info)" },
        { bit: 13, hex: "0x2000", label: "Configuration Change (Info)" },
        { bit: 14, hex: "0x4000", label: "DC Overvoltage >1000 Vdc (External PV String Voc)" },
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
      const v = inverterHealth.stripManualStopMask(Number(r.alarm_value) & 0xFFFF);
      const critBits = verdict.criticalBits;

      const labels = [];
      const pillars = new Set();
      let sev = "fault";
      for (const spec of inverterHealth.SCORED_ALARM_SPECS) {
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

    // ── 1. All-Time Archive-Aware Telemetry Horizon + Maintenance Logs ──
    const todayDateStr = _manilaDateDaysAgo(now, 0);
    let archiveActivityRows = [];
    const loadDailyActivity = () => {
      if (typeof ctx.queryDailyEnergyActivityArchiveAware === "function") {
        try {
          return ctx.queryDailyEnergyActivityArchiveAware(cutoffMs, now) || [];
        } catch (_) {
          return [];
        }
      }
      return _safeAll(db, `
        SELECT strftime('%Y-%m-%d', (ts / 1000) + 28800, 'unixepoch') AS date,
               inverter,
               SUM(kwh_inc) AS kwh,
               COUNT(*) AS energy_buckets
          FROM energy_5min
         WHERE ts BETWEEN ? AND ?
         GROUP BY date, inverter
      `, [cutoffMs, now]);
    };
    archiveActivityRows = (canUseCache && db)
      ? _getArchiveCached(db, `activity|${cutoffMs <= 0 ? "all" : Math.floor(cutoffMs / 300_000)}|${todayDateStr}`, ARCHIVE_BULK_CACHE_TTL_MS, loadDailyActivity)
      : loadDailyActivity();

    const earliestCandidates = [
      historyCoverage.earliest_daily_report,
      historyCoverage.earliest_param_5min,
    ];
    if (archiveActivityRows.length > 0 && archiveActivityRows[0]?.date) {
      earliestCandidates.push(archiveActivityRows[0].date);
    }
    for (const r of alarmRowsAll) {
      const ts = Number(r?.ts || 0);
      if (ts > 0) {
        earliestCandidates.push(_manilaDateDaysAgo(ts, 0));
        break;
      }
    }
    if (allCriticalStopEvents.length > 0) {
      let minStopTs = Infinity;
      for (const s of allCriticalStopEvents) {
        const ts = Number(s?.read_at_ms || 0);
        if (ts > 0 && ts < minStopTs) minStopTs = ts;
      }
      if (Number.isFinite(minStopTs)) earliestCandidates.push(_manilaDateDaysAgo(minStopTs, 0));
    }
    const validEarliest = earliestCandidates.filter((d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    const telemetryStartStr = win.allHistory
      ? (validEarliest[0] || _manilaDateDaysAgo(now, 90))
      : _manilaDateDaysAgo(now, Math.max(0, win.windowDays - 1));
    const allMaintLogs = listMaintenanceLogs(db, null, 2500);

    // Sheet 2: PMS History (YYYY-QX / YYYY-AS / YYYY-US rows × Inv #1..#27)
    const pmsByPeriod = new Map();
    const pmsYears = new Set();
    for (const m of allMaintLogs) {
      if (m.record_type !== "pms") continue;
      const dStr = _manilaDateDaysAgo(Number(m.performed_at_ms), 0);
      const pc = String(m.part_code || "").trim();
      const act = String(m.action_type || "").trim();
      let period = "";
      const mPc = /^PMS-(\d{4}-(?:Q[1-4]|AS|US))$/i.exec(pc);
      const mAct = /(\d{4}-(?:Q[1-4]|AS|US))/i.exec(act);
      if (mPc) period = mPc[1].toUpperCase();
      else if (mAct) period = mAct[1].toUpperCase();
      else {
        const y = Number(dStr.slice(0, 4)) || 2026;
        const mo = Number(dStr.slice(5, 7)) || 1;
        const q = Math.min(4, Math.max(1, Math.ceil(mo / 3)));
        period = `${y}-Q${q}`;
      }
      const yr = Number(period.slice(0, 4));
      if (Number.isFinite(yr)) pmsYears.add(yr);
      let rowObj = pmsByPeriod.get(period);
      if (!rowObj) { rowObj = {}; pmsByPeriod.set(period, rowObj); }
      rowObj[Number(m.inverter)] = dStr;
    }
    const curManilaYear = Number(todayDateStr.slice(0, 4)) || new Date().getUTCFullYear();
    if (pmsYears.size === 0 || !pmsYears.has(curManilaYear)) {
      pmsYears.add(curManilaYear);
    }
    const sortedPmsYears = [...pmsYears].sort((a, b) => a - b);
    const pmsRows = [];
    for (const yr of sortedPmsYears) {
      for (const suffix of ["Q1", "Q2", "Q3", "Q4", "AS", "US"]) {
        const key = `${yr}-${suffix}`;
        pmsRows.push({ period: key, datesByInv: pmsByPeriod.get(key) || {} });
      }
    }

    // Sheet 3: CMS History (Corrective Maintenance / Spare Parts / PB replacements)
    const cmsByDateInv = new Map();
    const cmsDateSet = new Set();
    const _cleanCmsLine = (m) => {
      const stage = m.slave ? ` [Node ${m.slave}]` : "";
      let extra = "";
      const notes = String(m.notes || "").trim();
      if (notes) {
        const remMatch = /Remarks:\s*(.+)$/i.exec(notes);
        if (remMatch) extra = ` — ${remMatch[1].trim()}`;
        else if (!/^Part:/i.test(notes)) extra = ` — ${notes}`;
        else if (/Confirmed very new Power Block/i.test(notes)) extra = " — New Power Block";
      }
      return `- ${String(m.action_type || "").trim()}${stage}${extra}`;
    };
    // Chronological order (oldest first)
    const cmsSorted = [...allMaintLogs]
      .filter((m) => m.record_type !== "pms")
      .sort((a, b) => Number(a.performed_at_ms) - Number(b.performed_at_ms) || Number(a.id) - Number(b.id));
    for (const m of cmsSorted) {
      const dStr = _manilaDateDaysAgo(Number(m.performed_at_ms), 0);
      if (!win.allHistory && dStr < telemetryStartStr) continue;
      if (dStr > todayDateStr) continue;
      cmsDateSet.add(dStr);
      const k = `${dStr}|${Number(m.inverter)}`;
      let lines = cmsByDateInv.get(k);
      if (!lines) { lines = []; cmsByDateInv.set(k, lines); }
      lines.push(_cleanCmsLine(m));
    }
    const cmsDates = [...cmsDateSet].sort();
    const cmsCells = {};
    for (const dStr of cmsDates) {
      const dayObj = {};
      for (const entry of inventory) {
        const lines = cmsByDateInv.get(`${dStr}|${entry.inverter}`);
        if (lines && lines.length) dayObj[entry.inverter] = lines.join("\n");
      }
      cmsCells[dStr] = dayObj;
    }

    // ── 2. Sheet 4: Alarms History (>= 5s chronological codes, red font for degrading hardware) ──
    const _pop16 = (v) => {
      let x = (Number(v) | 0) & 0xFFFF;
      x = x - ((x >> 1) & 0x5555);
      x = (x & 0x3333) + ((x >> 2) & 0x3333);
      x = (x + (x >> 4)) & 0x0F0F;
      return ((x * 0x0101) >> 8) & 0xFF;
    };
    const alarmsByDateInv = new Map();
    const alarmDateSet = new Set();
    const alarmTotalByInv = {};
    const alarmCriticalByInv = {};
    for (const entry of inventory) {
      alarmTotalByInv[entry.inverter] = 0;
      alarmCriticalByInv[entry.inverter] = 0;
    }
    const sortedAlarmsAsc = [...alarmRowsAll].sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
    const lastCleanByInvUnitCode = new Map();
    for (const r of sortedAlarmsAsc) {
      const inv = Number(r.inverter || 0);
      if (inv < 1 || inv > inventory.length) continue;
      const rawVal = Number(r.alarm_value);
      if (!Number.isFinite(rawVal) || rawVal === 0) continue;
      const low16 = rawVal & 0xFFFF;
      const isFatal = low16 === inverterHealth.FATAL_ERROR_ALARM_VALUE; // 7FFFH Fatal Error (Manual §19.2 & §19.4.12)
      if (!isFatal && _pop16(low16) > 8) continue; // skip comm reset glitches (e.g. 0xFFFF)
      const isAlwaysKeep = isFatal || (low16 & inverterHealth.FIELD_INSPECTION_ALWAYS_MASK) !== 0;
      const ts = Number(r.ts || 0);
      if (ts < cutoffMs || ts <= 0) continue;
      const isLive = r.cleared_ts == null;
      const endMs = isLive ? now : Number(r.cleared_ts);
      const durSec = isLive ? Infinity : Math.max(0, (endMs - ts) / 1000);
      if (!isLive && durSec < 5 && !isAlwaysKeep) continue; // retain fast-trip 0080H/0800H/0020H/7FFFH so Raw >= Confirmed
      // Solar-window alarms only (06:00-17:30 PHT).
      // Per Manual AAV2013IQE01_ §19.1.3 & §19.2, alarm codes are hexadecimal sums of active bits:
      // subtract 1000H (Manual Shutdown) from composite codes (e.g. 1200H -> 0200H, 1003H -> 0003H, 1400H -> 0400H)
      // while preserving 7FFFH (Fatal Error) verbatim and dropping pure 1000H, 8000H, 2000H, and 2240H wake-up init.
      if (!isLive && !inverterHealth.overlapsSolarWindow(ts, r.cleared_ts)) continue;
      const hadManualStop = !isFatal && (low16 & 0x1000) !== 0;
      const cleanVal = inverterHealth.stripManualStopMask(low16);
      if (cleanVal === 0) continue; // pure 1000H (Manual Shutdown)
      if (!isFatal && (cleanVal & ~0xA000) === 0) continue; // pure 8000H (Panel Voltage/Low Power) / 2000H (Configuration)
      if (!isFatal && (cleanVal & 0x2000) !== 0 && (cleanVal & ~0x2248) === 0) continue; // sunrise wake-up init (2240H / 3240H)

      const dStr = _manilaDateDaysAgo(ts, 0);
      if (dStr < telemetryStartStr || dStr > todayDateStr) continue;
      alarmDateSet.add(dStr);

      // Separate alarms that degrade inverter hardware itself (red bold) from generation-loss-only alarms (gray)
      const hwVerdict = inverterHealth.filterHardwareAlarmRow(r, {
        plantWideBuckets,
        minDowntimeSec: isAlwaysKeep ? 0 : 5,
      });
      const degrading = Boolean(hwVerdict.accepted);
      const rawCritBits = degrading ? (isFatal ? 1 : Math.max(1, _pop16(hwVerdict.criticalBits))) : 0;

      const unit = Number(r.unit || 0);
      // If 1000H (Manual Shutdown) was toggled on/off during the SAME ongoing fault on the same node
      // (e.g. 0200H immediately followed by 1200H -> 0200H within 60s), merge into the prior alarm entry
      // instead of duplicating the underlying code.
      const dedupKey = `${dStr}|${inv}|${unit}|${cleanVal}`;
      const prev = lastCleanByInvUnitCode.get(dedupKey);
      if (prev && (hadManualStop || prev.hadManualStop) && ts <= prev.endMs + 60_000) {
        if (endMs > prev.endMs) prev.endMs = endMs;
        prev.hadManualStop = prev.hadManualStop || hadManualStop;
        if (degrading && !prev.item.degrading) {
          prev.item.degrading = true;
          alarmCriticalByInv[inv] = (alarmCriticalByInv[inv] || 0) + rawCritBits;
        }
        continue;
      }

      const hexCode = cleanVal.toString(16).toUpperCase().padStart(4, "0") + "H";
      const k = `${dStr}|${inv}`;
      let list = alarmsByDateInv.get(k);
      if (!list) { list = []; alarmsByDateInv.set(k, list); }
      const item = { hex: hexCode, unit, degrading };
      list.push(item);
      lastCleanByInvUnitCode.set(dedupKey, { endMs, hadManualStop, item });
      alarmTotalByInv[inv] = (alarmTotalByInv[inv] || 0) + 1;
      if (degrading) alarmCriticalByInv[inv] = (alarmCriticalByInv[inv] || 0) + rawCritBits;
    }

    // Alarm ranking: Rank 1 = MOST alarm occurrences -> Rank 27 = least
    const alarmRankOrder = [...inventory]
      .map((e) => e.inverter)
      .sort((a, b) => (alarmTotalByInv[b] || 0) - (alarmTotalByInv[a] || 0) || (alarmCriticalByInv[b] || 0) - (alarmCriticalByInv[a] || 0) || a - b);
    const alarmRankByInv = {};
    alarmRankOrder.forEach((inv, idx) => { alarmRankByInv[inv] = idx + 1; });

    // ── 3. Sheet 5: Whole-Inverter Downtime (all configured stages stopped by alarms during solar hours) ──
    const _manilaSolarWindowUtc = (dateStr) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
      if (!m) return null;
      const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
      // 06:00 Manila = 22:00 prev UTC; 17:30 Manila = 09:30 UTC
      const startUtc = Date.UTC(y, mo, d, 6 - 8, 0, 0, 0);
      const endUtc = Math.min(now, Date.UTC(y, mo, d, 17 - 8, 30, 0, 0));
      return endUtc > startUtc ? [startUtc, endUtc] : null;
    };
    const _mergeIntervals = (arr) => {
      if (!arr || arr.length <= 1) return arr || [];
      arr.sort((a, b) => a[0] - b[0]);
      const out = [arr[0].slice()];
      for (let i = 1; i < arr.length; i++) {
        const last = out[out.length - 1];
        if (arr[i][0] <= last[1]) last[1] = Math.max(last[1], arr[i][1]);
        else out.push(arr[i].slice());
      }
      return out;
    };

    const invCfgSlavesMap = new Map(inventory.map((e) => [e.inverter, new Set(e.configured_slaves)]));
    // stageIntervalsByInvDate: `${inv}|${dStr}` -> Map<slave, Array<[start, end]>>
    const stageIntervalsByInvDate = new Map();
    const dtDateSet = new Set();

    for (const r of sortedAlarmsAsc) {
      const inv = Number(r.inverter || 0);
      const cfgSet = invCfgSlavesMap.get(inv);
      if (!cfgSet || cfgSet.size === 0) continue;
      const unit = Number(r.unit || 0);
      if (!cfgSet.has(unit)) continue;
      const low16 = Number(r.alarm_value) & 0xFFFF;
      if (low16 === 0 || (low16 !== inverterHealth.FATAL_ERROR_ALARM_VALUE && _pop16(low16) > 8)) continue;
      // Exclude pure 0x8000 (low irradiance/night sleep); include 1000H manual stop, 7FFFH Fatal Error & all fault alarms
      if ((low16 & ~0x8000) === 0) continue;

      const sMs = Math.max(cutoffMs, Number(r.ts || 0));
      const eMs = r.cleared_ts != null ? Number(r.cleared_ts) : now;
      if (eMs <= sMs) continue;

      const startDay = _manilaDateDaysAgo(sMs, 0);
      const endDay = _manilaDateDaysAgo(Math.min(eMs, now), 0);
      // Cap multi-day span iteration safely
      let curDate = startDay < telemetryStartStr ? telemetryStartStr : startDay;
      const maxDate = endDay > todayDateStr ? todayDateStr : endDay;
      let guard = 0;
      while (curDate <= maxDate && guard++ < 400) {
        const winUtc = _manilaSolarWindowUtc(curDate);
        if (winUtc) {
          const cs = Math.max(sMs, winUtc[0]);
          const ce = Math.min(eMs, winUtc[1]);
          if (ce > cs) {
            const key = `${inv}|${curDate}`;
            let bySlave = stageIntervalsByInvDate.get(key);
            if (!bySlave) { bySlave = new Map(); stageIntervalsByInvDate.set(key, bySlave); }
            let list = bySlave.get(unit);
            if (!list) { list = []; bySlave.set(unit, list); }
            list.push([cs, ce]);
            dtDateSet.add(curDate);
          }
        }
        // Advance curDate by +1 day
        const nextUtc = Date.parse(`${curDate}T00:00:00Z`) + 86_400_000;
        curDate = new Date(nextUtc).toISOString().slice(0, 10);
      }
    }

    const downtimeByDateInv = {};
    const totalDowntimeMinByInv = {};
    for (const entry of inventory) totalDowntimeMinByInv[entry.inverter] = 0;

    for (const [key, bySlave] of stageIntervalsByInvDate.entries()) {
      const [invStr, dStr] = key.split("|");
      const inv = Number(invStr);
      const cfgSet = invCfgSlavesMap.get(inv);
      const needed = cfgSet ? cfgSet.size : 0;
      if (needed === 0 || bySlave.size < needed) continue;

      // Sweep-line across all K configured stages: count intervals where active === K
      const events = [];
      for (const sl of cfgSet) {
        const merged = _mergeIntervals(bySlave.get(sl));
        if (!merged.length) { events.length = 0; break; }
        for (const [a, b] of merged) {
          events.push([a, 1], [b, -1]);
        }
      }
      if (!events.length) continue;
      events.sort((x, y) => x[0] - y[0] || y[1] - x[1]);

      let active = 0;
      let prevTs = null;
      let wholeInvMs = 0;
      for (const [t, delta] of events) {
        if (active === needed && prevTs != null && t > prevTs) {
          wholeInvMs += (t - prevTs);
        }
        active += delta;
        prevTs = t;
      }
      const mins = Math.round((wholeInvMs / 60000) * 100) / 100;
      if (mins > 0) {
        if (!downtimeByDateInv[dStr]) downtimeByDateInv[dStr] = {};
        downtimeByDateInv[dStr][inv] = mins;
        totalDowntimeMinByInv[inv] = Math.round(((totalDowntimeMinByInv[inv] || 0) + mins) * 100) / 100;
      }
    }

    // Downtime ranking: Rank 1 = MOST downtime minutes -> Rank 27 = least
    const dtRankOrder = [...inventory]
      .map((e) => e.inverter)
      .sort((a, b) => (totalDowntimeMinByInv[b] || 0) - (totalDowntimeMinByInv[a] || 0) || a - b);
    const dtRankByInv = {};
    dtRankOrder.forEach((inv, idx) => { dtRankByInv[inv] = idx + 1; });

    // ── 4. Sheet 1: Daily Health Summary Matrix (continuous telemetry dates × Inv #1..#27) ──
    const drRows = _safeAll(db, `
      SELECT date, inverter, availability_pct, expected_nodes
        FROM daily_report
       WHERE date >= ? AND date <= ?
       ORDER BY date ASC
    `, [telemetryStartStr, todayDateStr]);

    const snapRows = _safeAll(db, `
      SELECT timestamp_ms, inverter, health_pct, tier
        FROM inverter_health_snapshot
       WHERE timestamp_ms >= ? AND timestamp_ms <= ?
       ORDER BY timestamp_ms ASC
    `, [cutoffMs, now]);

    const dateSet = new Set();
    const drByInvDate = new Map();
    for (const r of drRows) {
      dateSet.add(r.date);
      drByInvDate.set(`${Number(r.inverter)}|${r.date}`, {
        avail: r.availability_pct != null ? Number(r.availability_pct) : null,
        expected: Number(r.expected_nodes || 0),
      });
    }

    // Merge hot + monthly archive shard daily energy/readings activity (fills gaps & pre-daily_report months)
    const actByInvDate = new Map();
    for (const a of archiveActivityRows) {
      if (!a || !a.date || a.date < telemetryStartStr || a.date > todayDateStr) continue;
      dateSet.add(a.date);
      actByInvDate.set(`${Number(a.inverter)}|${a.date}`, {
        kwh: Number(a.kwh || 0),
        energy_buckets: Number(a.energy_buckets || 0),
        active_units: Number(a.active_units || 0),
        reading_rows: Number(a.reading_rows || 0),
      });
    }

    const snapByInvDate = new Map();
    for (const r of snapRows) {
      const dStr = _manilaDateDaysAgo(Number(r.timestamp_ms), 0);
      if (dStr >= telemetryStartStr && dStr <= todayDateStr) {
        dateSet.add(dStr);
        snapByInvDate.set(`${Number(r.inverter)}|${dStr}`, {
          health_pct: r.health_pct != null ? Number(r.health_pct) : null,
          tier: r.tier || "offline",
        });
      }
    }
    for (const dStr of alarmDateSet) dateSet.add(dStr);
    for (const dStr of dtDateSet) dateSet.add(dStr);
    dateSet.add(todayDateStr);

    // Index long-downtime hardware critical alarms & critical stops by (inv|date)
    const alarmDays = new Map();
    for (const a of exportAlarms) {
      const dStr = _manilaDateDaysAgo(a.ts, 0);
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
      const k = `${s.inverter}|${dStr}`;
      const cur = stopDays.get(k) || { count: 0, severe: false };
      cur.count++;
      if ([13, 14, 28, 29, 30].includes(Number(s.motive_code))) cur.severe = true;
      stopDays.set(k, cur);
    }

    const sortedDates = [...dateSet].sort();
    const liveByInv = new Map(inverters.map((i) => [i.inverter, i]));
    const matrixCells = {};
    const _dateDiffDays = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

    for (const entry of inventory) {
      const inv = entry.inverter;
      const cfgStages = entry.configured_slaves.length;
      const oosRec = cfgStages === 0 ? inverterHealth.getOutOfServiceInfo(inv, entry.configured_slaves) : null;
      const invCells = {};
      let lastSnap = null;
      for (const dStr of sortedDates) {
        const key = `${inv}|${dStr}`;
        if (dStr === todayDateStr) {
          const live = liveByInv.get(inv);
          if (live) {
            invCells[dStr] = { tier: live.tier || "offline", health_pct: live.health_pct };
            continue;
          }
        }
        if (oosRec && dStr >= oosRec.since_date) {
          invCells[dStr] = { tier: "offline", health_pct: 0 };
          continue;
        }
        const snap = snapByInvDate.get(key);
        const dr = drByInvDate.get(key);
        const act = actByInvDate.get(key);
        const al = alarmDays.get(key);
        const st = stopDays.get(key);
        const dtMin = downtimeByDateInv[dStr]?.[inv] || 0;

        if (!dr && !act && !snap && !al && !st && dtMin <= 0) continue;

        const effStages = cfgStages > 0
          ? cfgStages
          : (dr?.expected > 0
              ? dr.expected
              : (act?.active_units > 0 ? act.active_units : (act && (act.kwh > 0 || act.reading_rows > 0) ? 4 : 0)));

        if (effStages === 0 || (dr && dr.expected === 0)) {
          invCells[dStr] = { tier: "offline", health_pct: 0 };
          continue;
        }
        if (snap) {
          lastSnap = { ...snap, dateStr: dStr };
          let tier = snap.tier;
          let hp = snap.health_pct;
          if (tier === "decommissioned") {
            invCells[dStr] = { tier: "decommissioned", health_pct: null };
            continue;
          }
          if (al?.hasSevere || dtMin >= 120) {
            tier = "eol";
            hp = Math.min(hp ?? 20, 20);
          } else if (dtMin >= 30 && hp != null) {
            hp = Math.min(hp, 49);
            tier = inverterHealth.tierForRisk(100 - hp);
          }
          invCells[dStr] = { tier, health_pct: hp };
          continue;
        }

        let avail = dr?.avail ?? null;
        if (avail == null && act) {
          if (act.kwh > 0 || act.reading_rows > 0) {
            avail = act.active_units > 0 && effStages > 0
              ? Math.min(100, (act.active_units / effStages) * 100)
              : 100;
          } else {
            avail = 0;
          }
        }
        if (avail == null) avail = 100;
        let risk = 0;
        if (avail <= 0) {
          invCells[dStr] = { tier: "offline", health_pct: 0 };
          continue;
        }
        if (avail < 50) risk = Math.max(risk, 80);
        else if (avail < 80) risk = Math.max(risk, 55);
        else if (avail < 95) risk = Math.max(risk, 30);

        if (dtMin >= 120) risk = Math.max(risk, 80);
        else if (dtMin >= 30) risk = Math.max(risk, 55);
        else if (dtMin >= 5) risk = Math.max(risk, 28);

        if (al) risk = Math.max(risk, al.hasSevere ? 82 : 58);
        if (st) risk = Math.max(risk, st.severe ? 78 : 52);

        if (lastSnap && lastSnap.health_pct != null && _dateDiffDays(lastSnap.dateStr, dStr) <= 8) {
          const snapRisk = Math.max(0, Math.min(100, 100 - Number(lastSnap.health_pct)));
          risk = Math.max(risk, snapRisk);
        }
        const subHealth = Math.max(0, 100 - risk);
        const capFactor = Math.min(4, Math.max(0, effStages)) / 4;
        const hp = Math.round((capFactor * subHealth) * 10) / 10;
        const effRisk = Math.round((100 - hp) * 10) / 10;
        const tier = inverterHealth.tierForRisk(effRisk);
        invCells[dStr] = { tier, health_pct: hp };
      }
      matrixCells[inv] = invCells;
    }

    // Health Summary Ranking: Rank 1 = HEALTHIEST -> active inverters ranked cleanly, decommissioned unranked (null)
    const healthRankOrder = [...inverters].sort((a, b) => {
      const aOff = a.tier === "decommissioned" ? 2 : (a.tier === "offline" || (a.future_proofing?.configured_stages ?? 0) === 0 ? 1 : 0);
      const bOff = b.tier === "decommissioned" ? 2 : (b.tier === "offline" || (b.future_proofing?.configured_stages ?? 0) === 0 ? 1 : 0);
      if (aOff !== bOff) return aOff - bOff;
      const ah = a.health_pct ?? -1;
      const bh = b.health_pct ?? -1;
      if (bh !== ah) return bh - ah;
      const ad = totalDowntimeMinByInv[a.inverter] || 0;
      const bd = totalDowntimeMinByInv[b.inverter] || 0;
      if (ad !== bd) return ad - bd;
      const ac = a.critical_alarms?.total_episodes || 0;
      const bc = b.critical_alarms?.total_episodes || 0;
      if (ac !== bc) return ac - bc;
      return a.inverter - b.inverter;
    });
    const healthRankByInv = {};
    let activeRankIdx = 1;
    healthRankOrder.forEach((invObj) => {
      healthRankByInv[invObj.inverter] = invObj.tier === "decommissioned" ? null : activeRankIdx++;
    });

    // Materialize Alarms History per-date cells cleanly
    const alarmDates = [...sortedDates];
    const alarmsCells = {};
    for (const dStr of alarmDates) {
      const dayObj = {};
      for (const entry of inventory) {
        const list = alarmsByDateInv.get(`${dStr}|${entry.inverter}`);
        if (list && list.length) dayObj[entry.inverter] = list;
      }
      alarmsCells[dStr] = dayObj;
    }

    // Reuse confirmed Critical Inverter Fault episodes already collected in the main per-node pass
    out.export_events = {
      critical_alarms: exportAlarms,
      critical_alarms_trend: {
        episodes: criticalTrendEpisodes,
        resets: resetRowsSummary,
        summary: criticalAlarmsTrend,
      },
      critical_stops: exportStops,
      maintenance_log: allMaintLogs,
      peer_metrics_by_node: Object.fromEntries(peerMetricsMap.entries()),
      daily_matrix: {
        dates: sortedDates,
        cells: matrixCells,
        rank_by_inv: healthRankByInv,
      },
      pms_matrix: {
        rows: pmsRows,
      },
      cms_matrix: {
        dates: cmsDates,
        cells: cmsCells,
      },
      alarms_daily: {
        dates: alarmDates,
        cells: alarmsCells,
        total_by_inv: alarmTotalByInv,
        critical_by_inv: alarmCriticalByInv,
        rank_by_inv: alarmRankByInv,
      },
      downtime_daily: {
        dates: sortedDates,
        cells: downtimeByDateInv,
        total_min_by_inv: totalDowntimeMinByInv,
        rank_by_inv: dtRankByInv,
      },
    };
  }

  if (opts._returnPlantWideBuckets) out._plantWideBuckets = plantWideBuckets;
  if (canUseCache) {
    let dbMap = _fleetResultCache.get(db);
    if (!dbMap) {
      dbMap = new Map();
      _fleetResultCache.set(db, dbMap);
    }
    dbMap.set(fleetCacheKey, { ts: rawNow, result: out });
  }
  return out;
}

/**
 * computeSingleInverterPassport(ctx, inv, opts) → full Inverter Health Passport
 */
function computeSingleInverterPassport(ctx, inv, opts = {}) {
  const db = ctx.db;
  const invNum = Number(inv);
  const hasExplicitNow = opts.now != null && Number.isFinite(Number(opts.now));
  const now = hasExplicitNow ? Number(opts.now) : Date.now();
  const win = parseHealthWindowOption(opts.windowDays);
  const cutoffMs = win.allHistory ? 0 : (now - win.windowDays * 86_400_000);

  const fleetOpts = {
    windowDays: opts.windowDays,
    onlyInverter: invNum,
    _returnPlantWideBuckets: true,
  };
  if (hasExplicitNow) fleetOpts.now = now;
  const fleet = computeFleetInverterHealth(ctx, fleetOpts);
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
    const v = inverterHealth.stripManualStopMask(Number(r.alarm_value) & 0xFFFF);
    const critBits = verdict.criticalBits;
    const labels = [];
    for (const spec of inverterHealth.SCORED_ALARM_SPECS) {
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
    ahi_reference: inverterHealth.AHI_METHODOLOGY_REFERENCE,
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
function _prepareBackfillPlan(ctx, opts = {}) {
  const db = ctx.db;
  if (!db || !db.open) return null;

  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const maxDays = Math.max(7, Math.min(730, Number(opts.maxDays) || BACKFILL_MAX_DAYS));
  const earliestDate = _manilaDateDaysAgo(now, maxDays);
  const yesterdayDate = _manilaDateDaysAgo(now, 1);

  // Discover all historical dates present in hot DB (daily_report, inverter_5min_param)
  // AND monthly archive shards (energy_5min / readings)
  const reportDates = _safeAll(db, `
    SELECT DISTINCT date AS d FROM daily_report WHERE date >= ? AND date <= ? ORDER BY d ASC
  `, [earliestDate, yesterdayDate]).map((r) => r.d);
  const paramDates = _safeAll(db, `
    SELECT DISTINCT date_local AS d FROM inverter_5min_param WHERE date_local >= ? AND date_local <= ? ORDER BY d ASC
  `, [earliestDate, yesterdayDate]).map((r) => r.d);
  const archiveDates = [];
  if (typeof ctx.queryDailyEnergyActivityArchiveAware === "function") {
    try {
      const actStartMs = _manilaEndOfDayMs(earliestDate) - 86_400_000;
      const actEndMs = _manilaEndOfDayMs(yesterdayDate);
      const actRows = ctx.queryDailyEnergyActivityArchiveAware(Math.max(0, actStartMs), actEndMs) || [];
      for (const a of actRows) {
        if (a?.date && a.date >= earliestDate && a.date <= yesterdayDate) archiveDates.push(a.date);
      }
    } catch (_) {}
  }

  const allDates = [...new Set([...reportDates, ...paramDates, ...archiveDates])].sort();
  if (allDates.length === 0) return null;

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

  // Check snapshot coverage BEFORE scanning heavy alarm/stop archives so an up-to-date
  // DB short-circuits in milliseconds with zero archive shard I/O.
  const existingRows = _safeAll(db, `SELECT DISTINCT timestamp_ms FROM inverter_health_snapshot`);
  const existingDates = new Set(existingRows.map((r) => _manilaDateDaysAgo(r.timestamp_ms, 0)));
  const missingDates = allDates.filter((d) => !existingDates.has(d));
  if (missingDates.length === 0) return null;

  const recent30Date = _manilaDateDaysAgo(now, 30);
  const coveredOlderDates = new Set(existingDates);
  const _hasCoverageWithinDays = (dStr, maxGap) => {
    const baseMs = _manilaEndOfDayMs(dStr);
    for (let off = -maxGap; off <= maxGap; off++) {
      if (coveredOlderDates.has(_manilaDateDaysAgo(baseMs, off))) return true;
    }
    return false;
  };
  const datesToCompute = [];
  for (const d of missingDates) {
    if (d >= recent30Date) {
      datesToCompute.push(d);
    } else if (!_hasCoverageWithinDays(d, 6)) {
      datesToCompute.push(d);
      coveredOlderDates.add(d);
    }
  }
  if (datesToCompute.length === 0) return null;

  const ipConfig = ctx.loadIpConfigFromDb ? ctx.loadIpConfigFromDb() : { inverters: {}, units: {} };
  const inventory = _resolveFleetInventory(ipConfig, Number(ctx.totalInverters) || 27);
  const ratedKw = Number(ctx.ratedKwPerNode) > 0 ? Number(ctx.ratedKwPerNode) : 249.41;

  // Bulk load all-history archive-aware alarms & stops so snapshots match computeFleetInverterHealth(windowDays="all")
  const historyCoverage = getHistoryCoverageSummary(ctx);
  const earliestMs = historyCoverage.earliest_date
    ? Date.parse(`${historyCoverage.earliest_date}T00:00:00Z`)
    : _manilaEndOfDayMs(allDates[0]) - 86_400_000;
  const fullEndMs = _manilaEndOfDayMs(datesToCompute[datesToCompute.length - 1]);
  const allAlarms = _loadAlarmsArchiveAware(ctx, 0, fullEndMs);
  const plantWideBuckets = inverterHealth.buildPlantWideEventBuckets(allAlarms);
  const { byNode: allStopsByNode } = _loadCriticalStopEventsBulk(ctx, 0, fullEndMs);
  const allReports = _safeAll(db, `
    SELECT date, inverter, availability_pct FROM daily_report WHERE date >= ? AND date <= ? AND expected_nodes > 0
  `, [_manilaDateDaysAgo(_manilaEndOfDayMs(datesToCompute[0]), 14), datesToCompute[datesToCompute.length - 1]]);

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

  const resetEventsByKey = new Map();
  const resetRows = _safeAll(db, `
    SELECT inverter, slave, subsystem, record_type, part_code, action_type, performed_at_ms, reset_baseline
      FROM inverter_maintenance_log
     WHERE performed_at_ms IS NOT NULL
  `);
  for (const r of resetRows) {
    const ts = Number(r.performed_at_ms || 0);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const inv = Number(r.inverter);
    const slave = Number(r.slave || 0);
    for (const sub of _resolveReplacementResetSubsystems(r)) {
      const key = `${inv}|${slave}|${sub}`;
      let list = resetEventsByKey.get(key);
      if (!list) { list = []; resetEventsByKey.set(key, list); }
      list.push(ts);
    }
  }
  const getBackfillResetCutoff = (inv, slave, subsystem, baseCutoffMs, asOfMs) => {
    let eff = Number(baseCutoffMs) || 0;
    const keys = [
      `${inv}|0|all`,
      `${inv}|0|${subsystem}`,
      `${inv}|${slave}|all`,
      `${inv}|${slave}|${subsystem}`,
    ];
    for (const k of keys) {
      const list = resetEventsByKey.get(k);
      if (!list) continue;
      for (const ts of list) {
        if (ts <= asOfMs && ts > eff) eff = ts;
      }
    }
    return eff;
  };

  const dayParamCache = new Map();
  const _getParamsForDate = (dKey) => {
    if (dayParamCache.has(dKey)) return dayParamCache.get(dKey);
    const rows = _safeAll(db, `
      SELECT inverter_ip, slave, date_local, slot_index, ts_ms,
             vdc_v, idc_a, pdc_w, pac_w,
             vac1_v, vac2_v, vac3_v, iac1_a, iac2_a, iac3_a,
             temp_c, tempint_c_avg, tempint_c_max,
             zpos_kohm_min, zpos_kohm_last, zneg_kohm_min, zneg_kohm_last,
             vpv_p_v_avg, vpv_n_v_avg, power_reduction_bits_last
        FROM inverter_5min_param
       WHERE date_local = ?
    `, [dKey]);
    dayParamCache.set(dKey, rows);
    return rows;
  };

  return {
    db, recent30Date, datesToCompute, inventory, ratedKw, earliestMs,
    plantWideBuckets, alarmsByInvUnit, allStopsByNode, reportsByInvDate,
    getBackfillResetCutoff, dayParamCache, _getParamsForDate,
  };
}

function _computeBackfillRowsForDate(plan, dateStr) {
  const {
    recent30Date, inventory, ratedKw, earliestMs, plantWideBuckets,
    alarmsByInvUnit, allStopsByNode, reportsByInvDate,
    getBackfillResetCutoff, dayParamCache, _getParamsForDate,
  } = plan;
  const dayEndMs = _manilaEndOfDayMs(dateStr);
  const winStartMs = 0;
  const effectiveWindowDays = Number.isFinite(earliestMs) && dayEndMs > earliestMs
    ? Math.max(90, Math.min(3650, Math.round((dayEndMs - earliestMs) / 86_400_000)))
    : 180;
  const peerStartStr = _manilaDateDaysAgo(dayEndMs, 7);

  let peerMap;
  if (dateStr >= recent30Date) {
    for (const k of dayParamCache.keys()) {
      if (k < peerStartStr) dayParamCache.delete(k);
    }
    const dayParams = [];
    for (let off = 7; off >= 0; off--) {
      const dKey = _manilaDateDaysAgo(dayEndMs, off);
      const list = _getParamsForDate(dKey);
      for (let i = 0; i < list.length; i++) dayParams.push(list[i]);
    }
    peerMap = inverterHealth.computeFleetPeerMetrics(dayParams, {
      ratedKwPerNode: ratedKw,
      now: dayEndMs,
      imbalanceWindowDays: 7,
    });
  } else {
    peerMap = new Map();
  }

  const outRows = [];
  for (const entry of inventory) {
    const inv = entry.inverter;
    const ip = entry.ip;
    let configuredSlaves = entry.configured_slaves;
    if (configuredSlaves.length === 0) {
      const oosMeta = inverterHealth.OUT_OF_SERVICE_INVERTERS[inv];
      if (oosMeta && dateStr < oosMeta.since_date && reportsByInvDate.has(`${inv}|${dateStr}`)) {
        configuredSlaves = [1, 2, 3, 4];
      }
    }
    const nodeInputs = [];
    let invDspStops = 0;

    for (const slave of configuredSlaves) {
      const alarmCutoff = getBackfillResetCutoff(inv, slave, "all", winStartMs, dayEndMs);
      const acCutoff = getBackfillResetCutoff(inv, slave, "ac_switchgear", winStartMs, dayEndMs);
      const bfCutoffBySub = {
        all: alarmCutoff,
        igbt: getBackfillResetCutoff(inv, slave, "igbt", winStartMs, dayEndMs),
        cooling: getBackfillResetCutoff(inv, slave, "cooling", winStartMs, dayEndMs),
        ac_switchgear: acCutoff,
        dc_insulation: getBackfillResetCutoff(inv, slave, "dc_insulation", winStartMs, dayEndMs),
        control_comms: getBackfillResetCutoff(inv, slave, "control_comms", winStartMs, dayEndMs),
      };
      const rawAlarms = (alarmsByInvUnit.get(`${inv}|${slave}`) || [])
        .filter((a) => Number(a.ts || 0) <= dayEndMs && Number(a.ts || 0) >= winStartMs)
        .map((a) => ({
          ...a,
          cleared_ts: a.cleared_ts != null && Number(a.cleared_ts) <= dayEndMs ? a.cleared_ts : dayEndMs,
        }));
      const critAlarms = inverterHealth.classifyCriticalAlarms(rawAlarms, {
        cutoffMs: alarmCutoff,
        cutoffBySubsystem: bfCutoffBySub,
        plantWideBuckets,
        now: dayEndMs,
      });
      const bfChatter = _extractChatterStats(rawAlarms, acCutoff);
      const stops = (allStopsByNode.get(`${ip}|${slave}`) || [])
        .filter((e) => e.read_at_ms <= dayEndMs && e.read_at_ms >= winStartMs);
      const stopCounts = _countStopsForNode(stops, bfCutoffBySub, dayEndMs);
      invDspStops += stopCounts.dsp;
      const peer = peerMap.get(`${ip}|${slave}`) || {};

      nodeInputs.push({
        slave,
        peer: { ...peer, is_online_now: peer.sample_count > 0 || reportsByInvDate.has(`${inv}|${dateStr}`) },
        critical_alarms: critAlarms,
        stop_counts: stopCounts,
        stop_last_ts: stopCounts.last_ts,
        chatter_count: bfChatter.count,
        chatter_last_ts: bfChatter.last_ts,
        is_online_now: peer.sample_count > 0 || reportsByInvDate.has(`${inv}|${dateStr}`),
        last_param_ts_ms: peer.last_param_ts_ms ?? (reportsByInvDate.has(`${inv}|${dateStr}`) ? dayEndMs : null),
      });
    }

    let avSum = 0; let avCnt = 0;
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
      effective_window_days: effectiveWindowDays,
      now: dayEndMs,
    });

    outRows.push([
      dayEndMs, inv, res.health_pct, res.risk_score, res.tier,
      res.pillars.igbt.risk, res.pillars.ac_switchgear.risk, res.pillars.cooling.risk,
      0, 0, res.pillars.capacity_redundancy.risk,
      res.future_proofing.configured_stages, res.critical_alarms.total_episodes,
      res.pillars.cooling.metrics.worst_peer_temp_delta_c, res.pillars.cooling.metrics.thermal_derate_min_14d,
      res.external_diagnostics?.dc_field?.zmin_kohm ?? null, res.external_diagnostics?.dc_field?.worst_peer_yield_pct ?? null,
    ]);
  }
  return outRows;
}

function _commitBackfillRows(db, batchRows) {
  if (!batchRows.length) return 0;
  const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO inverter_health_snapshot
      (timestamp_ms, inverter, health_pct, risk_score, tier,
       igbt_risk, ac_risk, cooling_risk, dc_risk, control_risk, capacity_risk,
       active_stages, critical_alarm_count, peer_temp_delta_c, thermal_derate_min,
       zmin_kohm, peer_yield_pct)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let rowsInserted = 0;
  db.transaction((batch) => {
    for (const row of batch) {
      insertStmt.run(...row);
      rowsInserted++;
    }
  })(batchRows);
  invalidateInverterHealthCache(db);
  return rowsInserted;
}

function backfillInverterHealthHistory(ctx, opts = {}) {
  const plan = _prepareBackfillPlan(ctx, opts);
  if (!plan) return { days_backfilled: 0, rows_inserted: 0 };
  const batchRows = [];
  for (const dateStr of plan.datesToCompute) {
    batchRows.push(..._computeBackfillRowsForDate(plan, dateStr));
  }
  const rowsInserted = _commitBackfillRows(plan.db, batchRows);
  return { days_backfilled: plan.datesToCompute.length, rows_inserted: rowsInserted };
}

async function backfillInverterHealthHistoryAsync(ctx, opts = {}) {
  const plan = _prepareBackfillPlan(ctx, opts);
  if (!plan) return { days_backfilled: 0, rows_inserted: 0 };
  const batchRows = [];
  for (const dateStr of plan.datesToCompute) {
    batchRows.push(..._computeBackfillRowsForDate(plan, dateStr));
    if (plan.datesToCompute.length > 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  if (!plan.db || !plan.db.open) return { days_backfilled: 0, rows_inserted: 0 };
  const rowsInserted = _commitBackfillRows(plan.db, batchRows);
  return { days_backfilled: plan.datesToCompute.length, rows_inserted: rowsInserted };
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
  // Upgrade confirmed newly-installed Power Block & simultaneous AC Contactor rows
  // (and retire legacy mistaken pb-new:inv10:n1 seed, since INV 10 N2 is the verified new unit)
  // so their pre-replacement alarms/stops are excluded and install dates/notes stay synchronized.
  try {
    db.prepare(`DELETE FROM inverter_maintenance_log WHERE source_key = 'pb-new:inv10:n1'`).run();
    const syncKeys = [
      "pb-new:inv14:n3", "ctr-new:inv14:n3",
      "pb-new:inv14:n4", "ctr-new:inv14:n4",
      "pb-new:inv9:n3",  "ctr-new:inv9:n3",
      "pb-new:inv10:n2", "ctr-new:inv10:n2",
    ];
    const updSeed = db.prepare(`
      UPDATE inverter_maintenance_log
         SET inverter = ?, slave = ?, subsystem = ?, part_code = ?, qty = ?,
             action_type = ?, notes = ?, performed_at_ms = ?, reset_baseline = ?
       WHERE source_key = ?
    `);
    for (const sk of syncKeys) {
      const rec = records.find((r) => r.source_key === sk);
      if (!rec) continue;
      updSeed.run(
        Number(rec.inverter),
        Number(rec.slave || 0),
        String(rec.subsystem || "all"),
        String(rec.part_code || ""),
        rec.qty != null ? Number(rec.qty) : null,
        String(rec.action_type || ""),
        String(rec.notes || ""),
        Number(rec.performed_at_ms),
        Number(rec.reset_baseline) ? 1 : 0,
        sk,
      );
    }
    // Retire the legacy synthetic INV 19 "Fire Incident" row. It was a seeded status note, not a
    // CMS / Spare Parts usage record, and it carried unverified detail. INV 19's out-of-service
    // state is reported from the incident registry instead. Only the exact seeded source_key is
    // removed; operator-logged records (source_key IS NULL) are never touched.
    db.prepare(`DELETE FROM inverter_maintenance_log WHERE source_key = 'decomm:inv19:fire'`).run();
    // Repair routine 'Changed Air Filters' records mistakenly saved as full-inverter reset_baseline=1
    const airFilterFix = db.prepare(`
      UPDATE inverter_maintenance_log
         SET subsystem = 'cooling', reset_baseline = 0
       WHERE LOWER(TRIM(action_type)) = 'changed air filters'
         AND subsystem = 'all'
         AND reset_baseline = 1
    `).run();
    if (airFilterFix.changes > 0) invalidateInverterHealthCache(db);
    // Tidy legacy seeded PMS notes (strip "Date populated..." / "PMS Schedule" / "Uniform Quarterly" prefixes)
    const sampleCleanPms = records.find((r) => r.record_type === "pms" && r.notes);
    if (sampleCleanPms) {
      db.prepare(`
        UPDATE inverter_maintenance_log
           SET notes = ?
         WHERE record_type = 'pms'
           AND source_key LIKE 'pms:%'
           AND (
             notes LIKE '%Date populated%'
             OR notes LIKE '%PMS Schedule%'
             OR notes LIKE '%Uniform Quarterly PMS Checklist%'
           )
      `).run(String(sampleCleanPms.notes));
    }
  } catch (_) {}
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

function _parsePerformedAtMs(payload, fallbackMs = Date.now()) {
  if (Number.isFinite(Number(payload?.performed_at_ms)) && Number(payload.performed_at_ms) > 0) {
    return Number(payload.performed_at_ms);
  }
  const ds = String(payload?.performed_date || "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ds);
  if (m) {
    const yr = Number(m[1]);
    const mo = Number(m[2]);
    const dy = Number(m[3]);
    if (yr < 2015 || yr > 2100 || mo < 1 || mo > 12 || dy < 1 || dy > 31) {
      throw new Error(`Invalid performed_date: ${ds}`);
    }
    // Verify real calendar date (rejects impossible dates like 2026-02-31)
    const utcMs = Date.UTC(yr, mo - 1, dy, 4, 0, 0, 0);
    const chk = new Date(utcMs);
    if (chk.getUTCFullYear() !== yr || chk.getUTCMonth() + 1 !== mo || chk.getUTCDate() !== dy) {
      throw new Error(`Invalid calendar date: ${ds}`);
    }
    // Store at 12:00 Asia/Manila (04:00 UTC) so date_local stays exact in UTC+8
    return utcMs;
  }
  if (ds) throw new Error(`Invalid performed_date format (expected YYYY-MM-DD): ${ds}`);
  return fallbackMs;
}

function _parseSafeQty(raw) {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 10000) {
    throw new Error("Invalid quantity (must be between 0 and 10,000)");
  }
  return n;
}

function addMaintenanceLog(db, payload = {}) {
  try { ensureMaintenanceSchema(db); } catch (_) {}
  const inv = Number(payload.inverter);
  if (!Number.isInteger(inv) || inv < 1 || inv > 99) {
    throw new Error("Invalid inverter number");
  }
  const slave = Number(payload.slave || 0);
  if (!Number.isInteger(slave) || slave < 0 || slave > 4) {
    throw new Error("Invalid node/slave (must be 0 for all nodes or 1–4)");
  }
  const subsystem = VALID_SUBSYSTEMS.has(String(payload.subsystem || "all"))
    ? String(payload.subsystem || "all")
    : "all";
  const recordType = VALID_RECORD_TYPES.has(String(payload.record_type || "maintenance"))
    ? String(payload.record_type)
    : "maintenance";
  const partCode = String(payload.part_code || "").trim().slice(0, 80);
  const qtyNum = _parseSafeQty(payload.qty);
  const actionType = String(payload.action_type || "").trim().slice(0, 160);
  if (!actionType) throw new Error("action_type is required");
  const notes = String(payload.notes || "").trim().slice(0, 1500);
  const performedBy = String(payload.performed_by || "Inverter Engineer").trim().slice(0, 80) || "Inverter Engineer";
  const now = Date.now();
  const performedAtMs = _parsePerformedAtMs(payload, now);
  // Explicit opt-in only: omitted reset_baseline must never silently wipe historical fault scoring
  const resetBaseline = payload.reset_baseline === true || Number(payload.reset_baseline) === 1 ? 1 : 0;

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

  invalidateInverterHealthCache(db);
  return _safeGet(db, `SELECT * FROM inverter_maintenance_log WHERE id = ?`, [info.lastInsertRowid]);
}

function addMaintenanceBatch(db, items = []) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("At least one maintenance entry is required");
  }
  if (items.length > 54) {
    throw new Error("Batch size cannot exceed 54 entries");
  }
  try { ensureMaintenanceSchema(db); } catch (_) {}
  const created = [];
  const tx = db.transaction((list) => {
    for (const item of list) {
      created.push(addMaintenanceLog(db, item));
    }
  });
  tx(items);
  return created;
}

function updateMaintenanceLog(db, id, payload = {}) {
  try { ensureMaintenanceSchema(db); } catch (_) {}
  const rowId = Number(id);
  if (!Number.isFinite(rowId) || rowId <= 0) throw new Error("Invalid maintenance log id");
  const existing = _safeGet(db, `SELECT * FROM inverter_maintenance_log WHERE id = ?`, [rowId]);
  if (!existing) return null;

  const inv = payload.inverter != null ? Number(payload.inverter) : Number(existing.inverter);
  if (!Number.isInteger(inv) || inv < 1 || inv > 99) throw new Error("Invalid inverter number");
  const slave = payload.slave != null ? Number(payload.slave) : Number(existing.slave || 0);
  if (!Number.isInteger(slave) || slave < 0 || slave > 4) throw new Error("Invalid node/slave (must be 0 or 1–4)");
  const subsystem = payload.subsystem != null && VALID_SUBSYSTEMS.has(String(payload.subsystem))
    ? String(payload.subsystem)
    : (existing.subsystem || "all");
  const recordType = payload.record_type != null && VALID_RECORD_TYPES.has(String(payload.record_type))
    ? String(payload.record_type)
    : (existing.record_type || "maintenance");
  const partCode = payload.part_code != null
    ? String(payload.part_code).trim().slice(0, 80)
    : String(existing.part_code || "");
  const qtyNum = payload.qty !== undefined
    ? _parseSafeQty(payload.qty)
    : (existing.qty != null ? Number(existing.qty) : null);
  const actionType = payload.action_type != null
    ? String(payload.action_type).trim().slice(0, 160)
    : String(existing.action_type || "");
  if (!actionType) throw new Error("action_type is required");
  const notes = payload.notes != null
    ? String(payload.notes).trim().slice(0, 1500)
    : String(existing.notes || "");
  const performedBy = payload.performed_by != null && String(payload.performed_by).trim()
    ? String(payload.performed_by).trim().slice(0, 80)
    : String(existing.performed_by || "Inverter Engineer");
  const performedAtMs = _parsePerformedAtMs(payload, Number(existing.performed_at_ms || Date.now()));
  const resetBaseline = payload.reset_baseline !== undefined
    ? (payload.reset_baseline === false || Number(payload.reset_baseline) === 0 ? 0 : 1)
    : Number(existing.reset_baseline ? 1 : 0);

  db.prepare(`
    UPDATE inverter_maintenance_log
       SET inverter = ?, slave = ?, subsystem = ?, record_type = ?, part_code = ?, qty = ?,
           action_type = ?, notes = ?, performed_by = ?, performed_at_ms = ?, reset_baseline = ?
     WHERE id = ?
  `).run(inv, slave, subsystem, recordType, partCode, qtyNum, actionType, notes, performedBy, performedAtMs, resetBaseline, rowId);

  invalidateInverterHealthCache(db);
  return _safeGet(db, `SELECT * FROM inverter_maintenance_log WHERE id = ?`, [rowId]);
}

function deleteMaintenanceLog(db, id) {
  const rowId = Number(id);
  if (!Number.isFinite(rowId) || rowId <= 0) throw new Error("Invalid maintenance log id");
  const info = db.prepare(`DELETE FROM inverter_maintenance_log WHERE id = ?`).run(rowId);
  if (info.changes > 0) invalidateInverterHealthCache(db);
  return { deleted: info.changes > 0, id: rowId };
}

// ─── Periodic Trend Snapshot Writer & Pruner ─────────────────────────────────

function captureInverterHealthSnapshots(ctx, nowMs) {
  const db = ctx.db;
  if (!db || !db.open) return 0;
  const hasExplicitNow = nowMs != null && Number.isFinite(Number(nowMs));
  const lastFullDayStr = _manilaDateDaysAgo(Date.now(), 1);
  const tsNow = hasExplicitNow ? Number(nowMs) : _manilaEndOfDayMs(lastFullDayStr);
  const fleetOpts = { windowDays: "all" };
  if (hasExplicitNow) fleetOpts.now = tsNow;
  const fleet = computeFleetInverterHealth(ctx, fleetOpts);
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
        tsNow,
        inv.inverter,
        inv.health_pct,
        inv.risk_score,
        inv.tier,
        inv.pillars.igbt.risk,
        inv.pillars.ac_switchgear.risk,
        inv.pillars.cooling.risk,
        0,
        0,
        inv.pillars.capacity_redundancy.risk,
        inv.future_proofing.configured_stages,
        inv.critical_alarms.total_episodes,
        inv.pillars.cooling.metrics.worst_peer_temp_delta_c,
        inv.pillars.cooling.metrics.thermal_derate_min_14d,
        inv.external_diagnostics?.dc_field?.zmin_kohm ?? null,
        inv.external_diagnostics?.dc_field?.worst_peer_yield_pct ?? null,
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
    "Capacity_Risk",
    "Critical_Alarms_Window",
    "Live_Critical_Alarms",
    "Worst_Peer_Temp_Delta_C",
    "Thermal_Derate_Min_14d",
    "PMS_Done",
    "Last_PMS",
    "Spare_Parts_Used",
    "Top_Findings",
    "Recommended_Actions",
    "Suggested_Spares",
  ];

  const lines = [headers.join(",")];
  const list = fleetData?.inverters || [];
  list.forEach((inv, idx) => {
    const hc = inv.historical_context || {};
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
      inv.pillars.capacity_redundancy.risk,
      inv.critical_alarms.total_episodes,
      inv.critical_alarms.live_labels.join(" | "),
      inv.pillars.cooling.metrics.worst_peer_temp_delta_c ?? "",
      inv.pillars.cooling.metrics.thermal_derate_min_14d ?? 0,
      hc.pms_count || 0,
      hc.last_pms_date || "",
      hc.spare_parts_count || 0,
      inv.top_findings.slice(0, 3).map((f) => f.text).join(" ; "),
      inv.recommended_actions.slice(0, 3).map((a) => a.action).join(" ; "),
      inv.future_proofing.spares_suggested.join(" | "),
    ];
    lines.push(row.map(_escapeCsv).join(","));
  });

  return lines.join("\r\n") + "\r\n";
}

function getInverterHealthBadgesFast(ctx = {}) {
  const db = ctx.db;
  const now = Date.now();
  if (db) {
    const dbMap = _fleetResultCache.get(db);
    let cached = null;
    if (dbMap) {
      const prefixes = ["all|std|", "all|exp|", "90|std|"];
      for (const prefix of prefixes) {
        let best = null;
        for (const [k, v] of dbMap.entries()) {
          if ((k === prefix.slice(0, -1) || k.startsWith(prefix)) && (!best || Number(v?.ts || 0) > Number(best.ts || 0))) {
            best = v;
          }
        }
        if (best) { cached = best; break; }
      }
    }
    if (cached && (now - cached.ts) < ARCHIVE_BULK_CACHE_TTL_MS && Array.isArray(cached.result?.inverters)) {
      return {
        ok: true,
        source: "cache",
        generated_at_ms: cached.result.generated_at_ms || cached.ts,
        inverters: cached.result.inverters.map((inv) => ({
          inverter: inv.inverter,
          tier: inv.tier,
          tier_label: inv.tier_label,
          health_pct: inv.health_pct,
          future_proofing: { is_out_of_service: Boolean(inv.future_proofing?.is_out_of_service) },
          top_findings: Array.isArray(inv.top_findings) ? inv.top_findings.slice(0, 1) : [],
        })),
      };
    }
  }

  const ipConfig = ctx.loadIpConfigFromDb ? ctx.loadIpConfigFromDb() : { inverters: {}, units: {} };
  const totalInverters = Number(ctx.totalInverters) || 27;
  const inventory = _resolveFleetInventory(ipConfig, totalInverters);
  const snapMap = new Map();
  if (db) {
    const snapRows = _safeAll(db, `
      SELECT s.inverter, s.health_pct, s.tier, s.timestamp_ms
        FROM inverter_health_snapshot s
        JOIN (
          SELECT inverter, MAX(timestamp_ms) AS max_ts
            FROM inverter_health_snapshot
           GROUP BY inverter
        ) latest ON s.inverter = latest.inverter AND s.timestamp_ms = latest.max_ts
    `);
    for (const r of snapRows) snapMap.set(Number(r.inverter), r);
  }

  const inverters = inventory.map((item) => {
    const invNo = Number(item.inverter);
    const cfg = Array.isArray(item.configured_slaves) ? item.configured_slaves : [];
    const oosInfo = inverterHealth.getOutOfServiceInfo(invNo, cfg, now);
    if (oosInfo) {
      return {
        inverter: invNo,
        tier: "offline",
        tier_label: oosInfo.status_label || "Out of Service",
        health_pct: 0,
        future_proofing: { is_out_of_service: true },
        top_findings: [{
          severity: "urgent",
          pillar: "capacity_redundancy",
          text: `Out of service since ${oosInfo.since_date} — ${String(oosInfo.reason || "fire incident").toLowerCase()}; pending replacement`,
        }],
      };
    }
    const snap = snapMap.get(invNo);
    const tier = snap?.tier || (cfg.length === 0 ? "offline" : "healthy");
    const hp = snap?.health_pct != null ? Math.round(Number(snap.health_pct) * 10) / 10 : null;
    const miss = Math.max(0, 4 - cfg.length);
    return {
      inverter: invNo,
      tier,
      tier_label: inverterHealth.TIER_LABELS?.[tier] || tier,
      health_pct: hp,
      future_proofing: { is_out_of_service: false },
      top_findings: miss > 0 ? [{
        severity: miss >= 2 ? "degraded" : "watch",
        pillar: "capacity_redundancy",
        text: `${cfg.length}/4 active nodes (${miss} Power Block${miss > 1 ? "s" : ""} missing)`,
      }] : [],
    };
  });

  return {
    ok: true,
    source: "snapshot",
    generated_at_ms: now,
    inverters,
  };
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
  getInverterHealthBadgesFast,
  invalidateInverterHealthCache,
  backfillInverterHealthHistory,
  backfillInverterHealthHistoryAsync,
  ensureMaintenanceSchema,
  seedHistoricalMaintenanceData,
  parseIngeconSerialYear,
  classifyNodePowerBlock,
  listMaintenanceLogs,
  addMaintenanceLog,
  addMaintenanceBatch,
  updateMaintenanceLog,
  deleteMaintenanceLog,
  captureInverterHealthSnapshots,
  pruneInverterHealthSnapshots,
  buildInverterHealthCsv,
};
