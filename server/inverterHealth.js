"use strict";

/**
 * inverterHealth.js — Comprehensive Whole-Inverter Health & Future-Proofing Core
 *
 * Pure, deterministic, side-effect-free scoring engine for the 27-inverter
 * INGECON SUN PMax fleet (4 physical power stages N1–N4 + shared cabinet,
 * cooling, AC switchgear, DC field/insulation, control board, and commboard).
 *
 * Design goals:
 *   1. Whole-inverter assessment: rolls up all 4 bays (including missing/lost
 *      stages) AND non-node devices (cooling/fans, AC protection, DC insulation,
 *      control/DSP/commboard, firmware/obsolescence) into one actionable score.
 *   2. Comprehensive critical-alarm coverage: evaluates ALL 11 hardware-fault
 *      and critical alarm bits (0x4FFC) and ALL 22 hardware-fault stop motives,
 *      while explicitly excluding the 5 non-critical operational/grid/info
 *      alarms (0x0001 Freq, 0x0002 Grid Vac, 0x1000 Manual Stop, 0x2000 Config,
 *      0x8000 Low DC/Irradiance) and comm-glitch bitmasks (>8 bits set).
 *   3. Early degradation ("Watch") detection on Day 1: uses peer-relative
 *      thermal delta (cancels ambient temperature without a weather sensor),
 *      cabinet TempINT, silent thermal derating (reg 30117 bit 5), DC ground
 *      impedance (Zpos/Zneg), peer-normalized yield & conversion efficiency,
 *      and 7-day rolling under-load imbalance.
 *   4. Worst-pillar-dominant aggregation: a single dying stage or critical
 *      hardware fault is never averaged away by healthy sibling stages.
 *   5. Intuitive health output: exposes BOTH `health_pct` (100% = Healthy →
 *      0% = Critical) and `risk_score` (0 = Healthy → 100 = Critical).
 */

const igbtHealth = require("./igbtHealth");
const acContactor = require("./acContactorHealth");

// ─── Complete 16-Bit Alarm Classification (INGECON SUN PMax 920TL) ───────────
// Non-critical operational / grid-external / informational bits — EXCLUDED from
// inverter hardware degradation scoring:
//   bit 0  (0x0001) Frequency Alarm        — external grid frequency excursion
//   bit 1  (0x0002) Voltage Alarm          — external grid voltage excursion
//   bit 12 (0x1000) Manual Shutdown        — operator / E-stop / door switch
//   bit 13 (0x2000) Configuration Change   — informational parameter/FW update
//   bit 15 (0x8000) DC Undervoltage / Low  — normal sunrise/sunset/cloud power
const NON_CRITICAL_ALARM_BITS = Object.freeze([0, 1, 12, 13, 15]);
const NON_CRITICAL_ALARM_MASK = 0xB003; // (1<<0)|(1<<1)|(1<<12)|(1<<13)|(1<<15)

// All 11 hardware-fault and critical alarm bits mapped in the catalog:
//   0x4FFC = bits {2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 14}
const CRITICAL_HEALTH_ALARM_MASK = 0x4FFC;
// Always field-inspection critical bits (physical hardware/array checks required
// regardless of clearance time):
//   bit 10 (0x0400 Insulation / Ground Fault), bit 11 (0x0800 Contactor Fault K1),
//   bit 14 (0x4000 DC Overvoltage >1000 Vdc)
const FIELD_INSPECTION_ALWAYS_MASK = 0x4C00;
const HARD_FAULT_ALARM_MASK = FIELD_INSPECTION_ALWAYS_MASK;
// Sustained / long-downtime hardware faults — only count as critical when causing
// >= 5 min continuous downtime (or still live un-cleared), excluding remotely-resettable
// or self-clearing transient blips (< 5 min):
//   bit 2 (0x0004), bit 3 (0x0008), bit 4 (0x0010), bit 5 (0x0020),
//   bit 6 (0x0040), bit 7 (0x0080), bit 8 (0x0100), bit 9 (0x0200)
const MIN_LONG_DOWNTIME_SEC = 300; // 5 minutes continuous downtime
// Bits susceptible to normal DSP sunrise/sunset wake-up, manual breaker opening,
// or external utility grid blackout: bit 3 (WD), bit 6 (ADC), bit 8 (AC Prot), bit 9 (DC Prot)
const ARTIFACT_SUSCEPTIBLE_MASK = 0x0348;
const WAKEUP_INIT_BITS_MASK = 0x0248; // bits 3, 6, 9 (Watchdog, ADC/Sync, DC bus init)
const MAX_PLAUSIBLE_ALARM_BITS = 8; // >8 bits simultaneously = comm reset glitch (0xFFFF)
const DEFAULT_ALARM_FLAP_SPACING_MS = 15 * 60 * 1000; // 15 min per-bit flap dedup
const PLANT_WIDE_GRID_MIN_INVERTERS = 5; // >=5 distinct inverters in +-60s = external grid event

const HEALTH_ALARM_CATALOG = Object.freeze([
  Object.freeze({
    bit: 2, mask: 0x0004, hex: "0004", severity: "fault",
    label: "Current Control Fault",
    pillars: Object.freeze(["igbt", "control_comms"]),
    weightPerEpisode: 18, singleFloor: 20, recurringFloor: 45,
    action: "Check current-control loop (DebugDesc via SCOPE); inspect J4/J5/J21 connectors & back inductors (TrinPM18/20).",
    spare: "Measuring board / Electronic block",
  }),
  Object.freeze({
    bit: 3, mask: 0x0008, hex: "0008", severity: "fault",
    label: "DSP Watchdog Reset",
    pillars: Object.freeze(["control_comms"]),
    weightPerEpisode: 20, singleFloor: 20, recurringFloor: 45,
    action: "Inspect DSP control board stability, commboard poll load (<=1 Hz), and auxiliary +15 V/+24 V rail.",
    spare: "DSP control board / Commboard",
  }),
  Object.freeze({
    bit: 4, mask: 0x0010, hex: "0010", severity: "fault",
    label: "RMS Overcurrent",
    pillars: Object.freeze(["igbt"]),
    weightPerEpisode: 22, singleFloor: 25, recurringFloor: 55,
    action: "Inspect IGBT bridge loading, AC current sensors, and check co-occurrence with DC fault (0x0210 precursor).",
    spare: "IGBT module / Current transducer",
  }),
  Object.freeze({
    bit: 5, mask: 0x0020, hex: "0020", severity: "fault",
    label: "Overtemperature (>80 °C)",
    pillars: Object.freeze(["cooling", "igbt"]),
    weightPerEpisode: 25, singleFloor: 28, recurringFloor: 60,
    action: "Clean cabinet filters & heatsinks, verify cooling fan RPM, and inspect IGBT thermal paste / airflow.",
    spare: "Cooling fan / Air filter / TIM",
  }),
  Object.freeze({
    bit: 6, mask: 0x0040, hex: "0040", severity: "fault",
    label: "ADC / Sync Error",
    pillars: Object.freeze(["control_comms"]),
    weightPerEpisode: 14, singleFloor: 15, recurringFloor: 38,
    action: "Check measuring board ADC chain, sync cabling, and verify no paired DC Protection Fault (0x0240).",
    spare: "Measuring board / Ribbon harness",
  }),
  Object.freeze({
    bit: 7, mask: 0x0080, hex: "0080", severity: "fault",
    label: "Instantaneous Overcurrent",
    pillars: Object.freeze(["igbt"]),
    weightPerEpisode: 35, singleFloor: 35, recurringFloor: 70,
    action: "High-stress peak current trip — inspect IGBT gate drive, output inductors, and AC bus insulation immediately.",
    spare: "IGBT power stage module",
  }),
  Object.freeze({
    bit: 8, mask: 0x0100, hex: "0100", severity: "critical",
    label: "AC Protection Fault",
    pillars: Object.freeze(["ac_switchgear"]),
    weightPerEpisode: 35, singleFloor: 35, recurringFloor: 65,
    action: "Inspect RVAC surge arresters (red flag), FAC phase fuses, and Q2/Q4/Qac breakers (TrinPM10).",
    spare: "RVAC SPD / FAC fuses / Q4 breaker",
  }),
  Object.freeze({
    bit: 9, mask: 0x0200, hex: "0200", severity: "critical",
    label: "DC Protection Fault",
    pillars: Object.freeze(["dc_insulation"]),
    weightPerEpisode: 35, singleFloor: 35, recurringFloor: 65,
    action: "Inspect DC fuses (XFDC), RVDC surge arresters, grounding-kit breaker, and DC-link capacitor bank.",
    spare: "XFDC fuses / RVDC SPD",
  }),
  Object.freeze({
    bit: 10, mask: 0x0400, hex: "0400", severity: "critical",
    label: "Insulation / Ground Fault",
    pillars: Object.freeze(["dc_insulation"]),
    weightPerEpisode: 40, singleFloor: 45, recurringFloor: 78,
    action: "Megger-test PV strings & DC combiner boxes for ground leakage / moisture ingress; check Zpos/Zneg trend.",
    spare: "DC cabling / String connectors / Isolation monitor",
  }),
  Object.freeze({
    bit: 11, mask: 0x0800, hex: "0800", severity: "fault",
    label: "Contactor Fault (K1)",
    pillars: Object.freeze(["ac_switchgear"]),
    weightPerEpisode: 25, singleFloor: 28, recurringFloor: 58,
    action: "Inspect AC contactor K1 contacts for pitting/welding, auxiliary feedback contact, and coil supply.",
    spare: "AC Contactor K1",
  }),
  Object.freeze({
    bit: 14, mask: 0x4000, hex: "4000", severity: "critical",
    label: "DC Overvoltage (>1000 Vdc)",
    pillars: Object.freeze(["dc_insulation", "igbt"]),
    weightPerEpisode: 35, singleFloor: 40, recurringFloor: 75,
    action: "Verify PV string Voc & cold-morning voltage margins; prolonged >1000 Vdc erodes IGBT blocking capability.",
    spare: "DC bus capacitors / IGBT stage",
  }),
]);

const HEALTH_ALARM_BY_BIT = Object.freeze(
  Object.fromEntries(HEALTH_ALARM_CATALOG.map((a) => [a.bit, a])),
);

// ─── Complete 31-Entry Stop-Reason Motive Classification (0..30) ─────────────
// Non-critical / normal operational / external-grid stop motives (EXCLUDED):
//   0 NONE, 2 FRED, 3 VRED, 9 CONFIGURACION, 10 PARO_MANUAL,
//   11 BAJA_VPV_MED, 12 HW_DESCX2 (deprecated), 15 CARGA_FIRMWARE, 19 CONSUMO_POTENCIA
const NON_CRITICAL_STOP_MOTIVES = Object.freeze([0, 2, 3, 9, 10, 11, 12, 15, 19]);

const CRITICAL_STOP_MOTIVES = Object.freeze({
  igbt:          Object.freeze([6, 13, 14, 26, 28, 29, 30]), // IAC_EFICAZ, FRAMA3, MAX_IAC_INST, PI_ANA_SAT, ERROR_FATAL, FRAMA1, FRAMA2
  cooling:       Object.freeze([7, 21]),                     // TEMPERATURA, TEMP_AUX
  ac_switchgear: Object.freeze([4, 22, 23, 24]),             // VARISTORES, PROT_AC, MAGNETO, CONTACTOR
  dc_insulation: Object.freeze([1, 5, 17, 20]),              // VIN, AISL_DC, PROTECCION_PIB, FUS_DC
  control_comms: Object.freeze([8, 16, 18, 25, 27]),         // LATENCIA_SPI, REDUNDANTE, ERROR_LEC_ADC, RESET_WD, LATENCIA_ADC
});

const ALL_CRITICAL_STOP_MOTIVES = Object.freeze([
  ...CRITICAL_STOP_MOTIVES.igbt,
  ...CRITICAL_STOP_MOTIVES.cooling,
  ...CRITICAL_STOP_MOTIVES.ac_switchgear,
  ...CRITICAL_STOP_MOTIVES.dc_insulation,
  ...CRITICAL_STOP_MOTIVES.control_comms,
]);

// Hardware commboard fleet map (ADSI plant inventory, per SCADA reference):
// Legacy 2014 Boa/RTOS commboards carry future-proofing obsolescence risk.
const LEGACY_BOA_COMMBOARD_INVERTERS = Object.freeze(
  new Set([1, 3, 4, 5, 6, 7, 12, 15, 20, 21, 22, 23, 27]),
);
const MODERN_LINUX_COMMBOARD_INVERTERS = Object.freeze(
  new Set([2, 8, 9, 10, 11, 13, 14, 16, 17, 18, 24, 25, 26]),
);

const TOTAL_STAGE_BAYS_PER_INVERTER = 4;
const DEFAULT_RATED_KW_PER_NODE = 249.41;

// Power-reduction status bits (Modbus input register 30117 / addr 116)
const PWR_RED_BIT_LIMITED    = 0x01; // bit 0: active power limited
const PWR_RED_BIT_MODBUS_APC = 0x02; // bit 1: Modbus/APC commanded curtailment
const PWR_RED_BIT_FREQ       = 0x04; // bit 2: over-frequency reduction
const PWR_RED_BIT_GRID_FAULT = 0x08; // bit 3: grid-fault reduction
const PWR_RED_BIT_HIGH_VDC   = 0x10; // bit 4: high-Vdc power reduction
const PWR_RED_BIT_HIGH_TEMP  = 0x20; // bit 5: high-temperature thermal derating

// Whole-inverter composite weights across all 6 physical pillars (sum = 1.00)
const PILLAR_WEIGHTS = Object.freeze({
  igbt:                0.26,
  ac_switchgear:       0.18,
  cooling:             0.18,
  dc_insulation:       0.16,
  control_comms:       0.10,
  capacity_redundancy: 0.12,
});

const TIER_LABELS = Object.freeze({
  healthy: "Healthy",
  watch:   "Watch",
  aging:   "Degraded",
  eol:     "Urgent",
  offline: "Offline",
});

// ─── Small Pure Math Helpers ─────────────────────────────────────────────────

function _clamp(v, lo = 0, hi = 100) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

function _round1(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function _round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function _remap(val, floor, ceil) {
  if (typeof val !== "number" || !Number.isFinite(val)) return 0;
  if (val <= floor) return 0;
  if (val >= ceil) return 100;
  return ((val - floor) / (ceil - floor)) * 100;
}

function _remapInverse(val, healthyCeil, criticalFloor) {
  // Higher value = healthier (e.g., insulation kOhm, availability %, peer yield %).
  if (typeof val !== "number" || !Number.isFinite(val)) return 0;
  if (val >= healthyCeil) return 0;
  if (val <= criticalFloor) return 100;
  return ((healthyCeil - val) / (healthyCeil - criticalFloor)) * 100;
}

function _median(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const nums = arr.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return null;
  nums.sort((a, b) => a - b);
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function _percentile(arr, p) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const nums = arr.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return null;
  nums.sort((a, b) => a - b);
  const idx = Math.min(nums.length - 1, Math.max(0, Math.ceil((p / 100) * nums.length) - 1));
  return nums[idx];
}

function _popcount16(v) {
  let x = (Number(v) | 0) & 0xFFFF;
  x = x - ((x >> 1) & 0x5555);
  x = (x & 0x3333) + ((x >> 2) & 0x3333);
  x = (x + (x >> 4)) & 0x0F0F;
  return ((x * 0x0101) >> 8) & 0xFF;
}

function tierForRisk(risk) {
  if (typeof risk !== "number" || !Number.isFinite(risk)) return "offline";
  if (risk < 25) return "healthy";
  if (risk < 50) return "watch";
  if (risk < 75) return "aging";
  return "eol";
}

function tierLabel(tier) {
  return TIER_LABELS[tier] || "Offline";
}

function commboardGenerationForInverter(inv) {
  const n = Number(inv);
  if (LEGACY_BOA_COMMBOARD_INVERTERS.has(n)) {
    return { gen: "legacy_boa_2014", label: "Legacy 2014 Boa/RTOS", is_legacy: true };
  }
  if (MODERN_LINUX_COMMBOARD_INVERTERS.has(n)) {
    return { gen: "modern_linux", label: "Modern Linux (AAX1031CN/AAX0057)", is_legacy: false };
  }
  return { gen: "unknown", label: "Unknown", is_legacy: false };
}

// ─── 1. Comprehensive Critical Alarm Classifier ──────────────────────────────

/**
 * buildPlantWideEventBuckets(allAlarmRows) → Set<number>
 *
 * Identifies 60-second time buckets where >= 5 distinct inverters alarmed
 * simultaneously (external utility grid disturbance / substation feeder trip),
 * so external grid blackouts do not penalize individual inverter hardware health.
 */
function buildPlantWideEventBuckets(allAlarmRows) {
  const wideBuckets = new Set();
  if (!Array.isArray(allAlarmRows) || allAlarmRows.length === 0) return wideBuckets;

  const invsByBucket = new Map();
  for (const row of allAlarmRows) {
    const ts = Number(row?.ts || 0);
    const inv = Number(row?.inverter || 0);
    if (!Number.isFinite(ts) || ts <= 0 || inv <= 0) continue;
    const b = Math.floor(ts / 60000);
    let set = invsByBucket.get(b);
    if (!set) {
      set = new Set();
      invsByBucket.set(b, set);
    }
    set.add(inv);
  }

  for (const [b, set] of invsByBucket) {
    if (set.size >= PLANT_WIDE_GRID_MIN_INVERTERS) {
      wideBuckets.add(b);
      continue;
    }
    // Check adjacent +-60s window for cascading feeder trips
    const combined = new Set(set);
    const prev = invsByBucket.get(b - 1);
    const next = invsByBucket.get(b + 1);
    if (prev) for (const inv of prev) combined.add(inv);
    if (next) for (const inv of next) combined.add(inv);
    if (combined.size >= PLANT_WIDE_GRID_MIN_INVERTERS) wideBuckets.add(b);
  }
  return wideBuckets;
}

/**
 * filterHardwareAlarmRow(row, opts) → { accepted, criticalBits, skipReason }
 *
 * Separates genuine inverter hardware-fault / critical alarm bits (0x4FFC)
 * from the 5 non-critical bits (0xB003), comm-glitch bitmasks (>8 bits),
 * and proven field operational artifacts (sunrise/sunset DSP wake-up 0x2240,
 * operator manual-stop breaker isolation 0x1100/0x1200, grid-coupled 0x0103,
 * and plant-wide >=5-inverter grid outages).
 *
 * Hard-fault bits (0x0004, 0x0010, 0x0020, 0x0080, 0x0400, 0x0800, 0x4000)
 * and live un-cleared alarms (cleared_ts == null) are NEVER filtered out by
 * wake-up, manual-stop, or plant-wide rules.
 */
function filterHardwareAlarmRow(row, opts = {}) {
  const rawVal = Number(row?.alarm_value);
  if (!Number.isFinite(rawVal) || rawVal === 0) {
    return { accepted: false, criticalBits: 0, skipReason: "zero" };
  }
  const low16 = rawVal & 0xFFFF;
  if (_popcount16(low16) > MAX_PLAUSIBLE_ALARM_BITS) {
    return { accepted: false, criticalBits: 0, skipReason: "glitch" };
  }

  let effBits = low16 & CRITICAL_HEALTH_ALARM_MASK;
  if (effBits === 0) {
    return {
      accepted: false,
      criticalBits: 0,
      skipReason: (low16 & NON_CRITICAL_ALARM_MASK) !== 0 ? "non_critical" : "zero",
    };
  }

  const ts = Number(row?.ts || 0);
  const isLive = row?.cleared_ts == null;
  const durSec = !isLive && Number.isFinite(Number(row.cleared_ts))
    ? Math.max(0, (Number(row.cleared_ts) - ts) / 1000)
    : Infinity;

  // Rule A: Strip grid-coupled AC Protection (bit 8 paired with bit 0 Freq or bit 1 Vac, e.g. 0x0103/0x1103)
  if ((effBits & 0x0100) !== 0 && (low16 & 0x0003) !== 0 && !isLive) {
    effBits &= ~0x0100;
    if (effBits === 0) {
      return { accepted: false, criticalBits: 0, skipReason: "grid_coupled_ac" };
    }
  }

  const hasAlwaysFieldFault = (effBits & FIELD_INSPECTION_ALWAYS_MASK) !== 0;

  if (!isLive && !hasAlwaysFieldFault) {
    // Rule B: Operator manual-shutdown breaker isolation (0x1000 set without always-field fault)
    if ((low16 & 0x1000) !== 0) {
      return { accepted: false, criticalBits: 0, skipReason: "manual_stop_isolation" };
    }

    // Rule C: Sunrise / Sunset / Midnight DSP wake-up & sleep initialization artifacts
    //   C1: 0x2000 (Config/Init) paired ONLY with {DC Prot, ADC/Sync, Watchdog} (e.g. 0x2240 daily wake-up)
    if ((low16 & 0x2000) !== 0 && (effBits & ~WAKEUP_INIT_BITS_MASK) === 0) {
      return { accepted: false, criticalBits: 0, skipReason: "wakeup_boot_transient" };
    }

    // Rule D: Fleet-wide simultaneous external grid event (>=5 distinct inverters within +-60s)
    const wideBuckets = opts.plantWideBuckets;
    if (wideBuckets && typeof wideBuckets.has === "function" && ts > 0) {
      const b = Math.floor(ts / 60000);
      if (wideBuckets.has(b)) {
        return { accepted: false, criticalBits: 0, skipReason: "plant_wide_grid" };
      }
    }
  }

  // Rule E: Long-downtime / field-inspection requirement.
  // Remotely-resettable or self-clearing transient alarms (< 5 min continuous downtime)
  // are excluded unless they carry an always-field-inspection bit (0x0400 Insulation,
  // 0x0800 Contactor K1, 0x4000 DC Overvoltage) or are currently live (un-cleared).
  const minDowntimeSec = opts.minDowntimeSec != null
    ? Number(opts.minDowntimeSec)
    : MIN_LONG_DOWNTIME_SEC;
  if (!isLive && durSec < minDowntimeSec) {
    const fieldOnlyBits = effBits & FIELD_INSPECTION_ALWAYS_MASK;
    if (fieldOnlyBits === 0) {
      return { accepted: false, criticalBits: 0, skipReason: "transient_remote_resettable" };
    }
    effBits = fieldOnlyBits;
  }

  return { accepted: true, criticalBits: effBits, skipReason: null };
}

/**
 * classifyCriticalAlarms(alarmRows, opts) → summary
 *
 * Processes all alarm rows for a node or inverter within a rolling window,
 * strictly EXCLUDING the 5 non-critical alarm bits (0xB003), comm-glitch
 * frames (>8 bits set), and verified operational artifacts (sunrise/sunset
 * DSP wake-up, manual breaker isolation, grid-coupled 0x0103, and plant-wide
 * grid trips), while counting ALL 11 genuine hardware-fault & critical alarm
 * bits (0x4FFC) with 15-min per-bit flap deduplication.
 *
 * @param {Array<{ts:number, cleared_ts?:number|null, alarm_value:number, unit?:number}>} alarmRows
 * @param {Object} [opts]
 * @param {number} [opts.flapSpacingMs=900000]   15-min per-bit flap dedup
 * @param {number} [opts.cutoffMs=0]             ignore rows with ts < cutoffMs unless still live
 * @param {Set<number>} [opts.plantWideBuckets]  60s buckets with >=5 simultaneous inverters
 */
function classifyCriticalAlarms(alarmRows, opts = {}) {
  const flapSpacingMs = opts.flapSpacingMs == null
    ? DEFAULT_ALARM_FLAP_SPACING_MS
    : Math.max(0, Number(opts.flapSpacingMs) || 0);
  const cutoffMs = Number(opts.cutoffMs) || 0;

  const byBit = {};
  for (const spec of HEALTH_ALARM_CATALOG) {
    byBit[spec.bit] = {
      bit: spec.bit,
      hex: spec.hex,
      label: spec.label,
      severity: spec.severity,
      pillars: spec.pillars,
      episodes: 0,
      raw_rows: 0,
      live_active: false,
      last_ts: null,
      _accepted_ts: [],
    };
  }

  let nonCriticalSkipped = 0;
  let glitchSkipped = 0;
  let artifactSkipped = 0;
  const skippedByReason = {
    non_critical: 0,
    glitch: 0,
    grid_coupled_ac: 0,
    manual_stop_isolation: 0,
    wakeup_boot_transient: 0,
    plant_wide_grid: 0,
    transient_remote_resettable: 0,
  };

  if (Array.isArray(alarmRows) && alarmRows.length > 0) {
    // Sort chronologically ascending so per-bit flap dedup is deterministic
    const sorted = [...alarmRows].sort((a, b) => Number(a?.ts || 0) - Number(b?.ts || 0));

    for (const row of sorted) {
      const ts = Number(row?.ts || 0);
      const isLive = row?.cleared_ts == null;
      if (!isLive && cutoffMs > 0 && ts < cutoffMs) continue;

      const verdict = filterHardwareAlarmRow(row, opts);
      if (!verdict.accepted) {
        if (verdict.skipReason === "glitch") {
          glitchSkipped++;
          skippedByReason.glitch++;
        } else if (verdict.skipReason === "non_critical") {
          nonCriticalSkipped++;
          skippedByReason.non_critical++;
        } else if (verdict.skipReason && skippedByReason[verdict.skipReason] != null) {
          artifactSkipped++;
          skippedByReason[verdict.skipReason]++;
        }
        continue;
      }

      const criticalBits = verdict.criticalBits;
      for (const spec of HEALTH_ALARM_CATALOG) {
        if ((criticalBits & spec.mask) === 0) continue;
        const entry = byBit[spec.bit];
        entry.raw_rows++;
        if (isLive) entry.live_active = true;
        if (entry.last_ts == null || ts > entry.last_ts) entry.last_ts = ts;

        const prevTs = entry._accepted_ts.length > 0
          ? entry._accepted_ts[entry._accepted_ts.length - 1]
          : null;
        if (prevTs == null || flapSpacingMs === 0 || (ts - prevTs) >= flapSpacingMs) {
          entry._accepted_ts.push(ts);
          entry.episodes++;
        }
      }
    }
  }

  let totalEpisodes = 0;
  let criticalSeverityEpisodes = 0;
  let faultSeverityEpisodes = 0;
  let liveMask = 0;
  const liveLabels = [];
  const activeSpecs = [];

  for (const spec of HEALTH_ALARM_CATALOG) {
    const e = byBit[spec.bit];
    delete e._accepted_ts;
    totalEpisodes += e.episodes;
    if (spec.severity === "critical") criticalSeverityEpisodes += e.episodes;
    else faultSeverityEpisodes += e.episodes;
    if (e.live_active) {
      liveMask |= spec.mask;
      liveLabels.push(`${spec.label} (0x${spec.hex})`);
    }
    if (e.episodes > 0 || e.live_active) {
      activeSpecs.push({ ...e, action: spec.action, spare: spec.spare });
    }
  }

  activeSpecs.sort((a, b) => {
    if (a.live_active !== b.live_active) return a.live_active ? -1 : 1;
    if (a.severity !== b.severity) return a.severity === "critical" ? -1 : 1;
    return b.episodes - a.episodes;
  });

  return {
    total_episodes: totalEpisodes,
    critical_severity_episodes: criticalSeverityEpisodes,
    fault_severity_episodes: faultSeverityEpisodes,
    live_critical_mask: liveMask,
    live_critical_labels: liveLabels,
    non_critical_skipped: nonCriticalSkipped,
    glitch_skipped: glitchSkipped,
    artifact_skipped: artifactSkipped,
    skipped_by_reason: skippedByReason,
    by_bit: byBit,
    active_alarms: activeSpecs,
  };
}

// ─── 2. Fleet Peer-Relative Telemetry Analytics (Day-1 Early Degradation) ────

/**
 * computeFleetPeerMetrics(paramRows, opts) → Map<"ip|slave", metrics>
 *
 * Computes Day-1 peer-relative thermal delta, cabinet TempINT, silent thermal
 * derating (bit 5), high-Vdc derating (bit 4), DC insulation (Zpos/Zneg) &
 * VpvP/VpvN symmetry, peer-normalized power yield, DC→AC conversion efficiency,
 * open-NTC sensor detection, and 7-day rolling under-load Iac/Vac imbalance
 * across the entire fleet from one bulk 5-minute parameter query.
 *
 * @param {Array<Object>} paramRows  rows from inverter_5min_param (last ~14d)
 * @param {Object} [opts]
 * @param {number} [opts.ratedKwPerNode=249.41]
 * @param {number} [opts.now=Date.now()]
 * @param {number} [opts.imbalanceWindowDays=7]
 */
function computeFleetPeerMetrics(paramRows, opts = {}) {
  const ratedKw = Number(opts.ratedKwPerNode) > 0
    ? Number(opts.ratedKwPerNode)
    : DEFAULT_RATED_KW_PER_NODE;
  const ratedW = ratedKw * 1000;
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const imbalCutoffMs = now - (Number(opts.imbalanceWindowDays) || 7) * 86_400_000;
  const loadFloorA = acContactor.VAC_LOAD_FLOOR_A; // 5 A

  const result = new Map();
  if (!Array.isArray(paramRows) || paramRows.length === 0) return result;

  // Pass 1: Build per-timestamp (date_local|slot_index) fleet medians for
  // midday/loaded non-curtailed nodes.
  const slotTempCi = new Map();
  const slotTempInt = new Map();
  const slotPac = new Map();
  const slotEff = new Map();

  for (const r of paramRows) {
    if (!r || !r.inverter_ip || r.slave == null) continue;
    const slotKey = `${r.date_local || ""}|${r.slot_index ?? ""}`;
    const pac = Number(r.pac_w);
    const pdc = Number(r.pdc_w);
    const pwrBits = Number(r.power_reduction_bits_last || 0) | 0;
    const isModbusCurtailed = (pwrBits & PWR_RED_BIT_MODBUS_APC) !== 0;
    const slotIdx = Number(r.slot_index);
    const isMidday = Number.isFinite(slotIdx) && slotIdx >= 120 && slotIdx <= 180; // 10:00–15:00 local

    if (Number.isFinite(pac) && pac >= ratedW * 0.45 && pac <= ratedW * 0.98 && isMidday) {
      const tc = Number(r.temp_c);
      if (Number.isFinite(tc) && tc > 5 && tc < 120) {
        if (!slotTempCi.has(slotKey)) slotTempCi.set(slotKey, []);
        slotTempCi.get(slotKey).push(tc);
      }
      const ti = Number(r.tempint_c_avg);
      if (Number.isFinite(ti) && ti > 5 && ti < 120) {
        if (!slotTempInt.has(slotKey)) slotTempInt.set(slotKey, []);
        slotTempInt.get(slotKey).push(ti);
      }
    }

    if (isMidday && !isModbusCurtailed && Number.isFinite(pac) && pac >= ratedW * 0.25) {
      if (!slotPac.has(slotKey)) slotPac.set(slotKey, []);
      slotPac.get(slotKey).push(pac);
    }

    if (Number.isFinite(pdc) && pdc >= ratedW * 0.25 && Number.isFinite(pac) && pac > 0) {
      const eff = (pac / pdc) * 100;
      if (eff >= 70 && eff <= 102) {
        if (!slotEff.has(slotKey)) slotEff.set(slotKey, []);
        slotEff.get(slotKey).push(eff);
      }
    }
  }

  const fleetMedTempCi = new Map();
  for (const [k, arr] of slotTempCi) {
    if (arr.length >= 3) fleetMedTempCi.set(k, _median(arr));
  }
  const fleetMedTempInt = new Map();
  for (const [k, arr] of slotTempInt) {
    if (arr.length >= 3) fleetMedTempInt.set(k, _median(arr));
  }
  const fleetMedPac = new Map();
  for (const [k, arr] of slotPac) {
    if (arr.length >= 3) fleetMedPac.set(k, _median(arr));
  }
  const fleetMedEff = new Map();
  for (const [k, arr] of slotEff) {
    if (arr.length >= 3) fleetMedEff.set(k, _median(arr));
  }

  // Pass 2: Accumulate per-node metrics against those fleet slot medians
  const accByNode = new Map();
  const ensureAcc = (key) => {
    let a = accByNode.get(key);
    if (!a) {
      a = {
        tempDeltas: [],
        tempIntDeltas: [],
        tempCiVals: [],
        tempIntVals: [],
        tempIntMax: null,
        tempCiMax: null,
        openNtcSlots: 0,
        poweredDaySlots: 0,
        thermalDerateSlots: 0,
        highVdcDerateSlots: 0,
        gridFaultDerateSlots: 0,
        zposVals: [],
        znegVals: [],
        vpvAsymVals: [],
        yieldRatios: [],
        effVals: [],
        effDeltas: [],
        iacImbalVals: [],
        vacImbalVals: [],
        lastTsMs: null,
        latestRow: null,
        sampleCount: 0,
      };
      accByNode.set(key, a);
    }
    return a;
  };

  for (const r of paramRows) {
    if (!r || !r.inverter_ip || r.slave == null) continue;
    const key = `${r.inverter_ip}|${Number(r.slave)}`;
    const a = ensureAcc(key);
    a.sampleCount++;

    const tsMs = Number(r.ts_ms);
    if (Number.isFinite(tsMs) && (a.lastTsMs == null || tsMs > a.lastTsMs)) {
      a.lastTsMs = tsMs;
      a.latestRow = r;
    }

    const slotKey = `${r.date_local || ""}|${r.slot_index ?? ""}`;
    const slotIdx = Number(r.slot_index);
    const isMidday = Number.isFinite(slotIdx) && slotIdx >= 120 && slotIdx <= 180;
    const pac = Number(r.pac_w);
    const pdc = Number(r.pdc_w);
    const pwrBits = Number(r.power_reduction_bits_last || 0) | 0;
    const isModbusCurtailed = (pwrBits & PWR_RED_BIT_MODBUS_APC) !== 0;

    // Power-reduction status bits (silent derating)
    if ((pwrBits & PWR_RED_BIT_HIGH_TEMP) !== 0) a.thermalDerateSlots++;
    if ((pwrBits & PWR_RED_BIT_HIGH_VDC) !== 0) a.highVdcDerateSlots++;
    if ((pwrBits & PWR_RED_BIT_GRID_FAULT) !== 0) a.gridFaultDerateSlots++;

    // Open NTC temperature sensor detection
    if (Number.isFinite(pac) && pac >= 10000) {
      a.poweredDaySlots++;
      if (r.temp_c == null) a.openNtcSlots++;
    }

    // Heatsink & Cabinet temps
    const tc = r.temp_c != null ? Number(r.temp_c) : NaN;
    if (Number.isFinite(tc) && tc > 5 && tc < 120) {
      a.tempCiVals.push(tc);
      if (a.tempCiMax == null || tc > a.tempCiMax) a.tempCiMax = tc;
      if (isMidday && Number.isFinite(pac) && pac >= ratedW * 0.45 && pac <= ratedW * 0.98) {
        const fMed = fleetMedTempCi.get(slotKey);
        if (fMed != null) a.tempDeltas.push(tc - fMed);
      }
    }

    const tiAvg = r.tempint_c_avg != null ? Number(r.tempint_c_avg) : NaN;
    const tiMax = r.tempint_c_max != null ? Number(r.tempint_c_max) : tiAvg;
    if (Number.isFinite(tiAvg) && tiAvg > 5 && tiAvg < 120) {
      a.tempIntVals.push(tiAvg);
      if (isMidday && Number.isFinite(pac) && pac >= ratedW * 0.45 && pac <= ratedW * 0.98) {
        const fMedInt = fleetMedTempInt.get(slotKey);
        if (fMedInt != null) a.tempIntDeltas.push(tiAvg - fMedInt);
      }
    }
    if (Number.isFinite(tiMax) && tiMax > 5 && tiMax < 120) {
      if (a.tempIntMax == null || tiMax > a.tempIntMax) a.tempIntMax = tiMax;
    }

    // DC Insulation (Zpos / Zneg — ignore 0/null offline readings)
    const zp = r.zpos_kohm_min != null ? Number(r.zpos_kohm_min) : Number(r.zpos_kohm_last);
    const zn = r.zneg_kohm_min != null ? Number(r.zneg_kohm_min) : Number(r.zneg_kohm_last);
    if (Number.isFinite(zp) && zp > 0 && Number.isFinite(pac) && pac >= 1000) a.zposVals.push(zp);
    if (Number.isFinite(zn) && zn > 0 && Number.isFinite(pac) && pac >= 1000) a.znegVals.push(zn);

    // DC Earth Voltage Symmetry (VpvP vs VpvN)
    const vp = r.vpv_p_v_avg != null ? Number(r.vpv_p_v_avg) : NaN;
    const vn = r.vpv_n_v_avg != null ? Number(r.vpv_n_v_avg) : NaN;
    if (Number.isFinite(vp) && Number.isFinite(vn) && (vp + vn) >= 200) {
      const asym = (Math.abs(vp - vn) / (vp + vn)) * 100;
      a.vpvAsymVals.push(asym);
    }

    // Peer-normalized Power Yield (exclude APC-curtailed slots)
    if (isMidday && !isModbusCurtailed && Number.isFinite(pac) && pac > 0) {
      const fPac = fleetMedPac.get(slotKey);
      if (fPac != null && fPac >= ratedW * 0.30) {
        const pct = (pac / fPac) * 100;
        if (pct >= 0 && pct <= 140) a.yieldRatios.push(pct);
      }
    }

    // DC → AC Conversion Efficiency
    if (Number.isFinite(pdc) && pdc >= ratedW * 0.25 && Number.isFinite(pac) && pac > 0) {
      const eff = (pac / pdc) * 100;
      if (eff >= 70 && eff <= 102) {
        a.effVals.push(eff);
        const fEff = fleetMedEff.get(slotKey);
        if (fEff != null) a.effDeltas.push(eff - fEff);
      }
    }

    // 7-day Rolling Under-Load Iac / Vac Imbalance
    if (Number.isFinite(tsMs) && tsMs >= imbalCutoffMs) {
      const i1 = Number(r.iac1_a), i2 = Number(r.iac2_a), i3 = Number(r.iac3_a);
      if ([i1, i2, i3].every(Number.isFinite)) {
        const iAvg = (i1 + i2 + i3) / 3;
        if (iAvg >= loadFloorA) {
          const maxDev = Math.max(Math.abs(i1 - iAvg), Math.abs(i2 - iAvg), Math.abs(i3 - iAvg));
          a.iacImbalVals.push((maxDev / iAvg) * 100);

          const v1 = Number(r.vac1_v), v2 = Number(r.vac2_v), v3 = Number(r.vac3_v);
          if ([v1, v2, v3].every(Number.isFinite) && v1 > 0 && v2 > 0 && v3 > 0) {
            const vAvg = (v1 + v2 + v3) / 3;
            if (vAvg > 0) {
              const vSpread = ((Math.max(v1, v2, v3) - Math.min(v1, v2, v3)) / vAvg) * 100;
              a.vacImbalVals.push(vSpread);
            }
          }
        }
      }
    }
  }

  for (const [key, a] of accByNode) {
    const zposMin = a.zposVals.length > 0 ? Math.min(...a.zposVals) : null;
    const znegMin = a.znegVals.length > 0 ? Math.min(...a.znegVals) : null;
    let zmin = null;
    if (zposMin != null && znegMin != null) zmin = Math.min(zposMin, znegMin);
    else if (zposMin != null) zmin = zposMin;
    else if (znegMin != null) zmin = znegMin;

    const latest = a.latestRow || {};
    const openNtcFault = a.poweredDaySlots >= 6 && (a.openNtcSlots / a.poweredDaySlots) >= 0.8;

    result.set(key, {
      sample_count: a.sampleCount,
      last_param_ts_ms: a.lastTsMs,
      is_online_now: a.lastTsMs != null && (now - a.lastTsMs) < 10 * 60 * 1000,
      // Cooling / Thermal
      peer_temp_delta_c: a.tempDeltas.length >= 6 ? _round2(_median(a.tempDeltas)) : null,
      peer_temp_samples: a.tempDeltas.length,
      peer_tempint_delta_c: a.tempIntDeltas.length >= 6 ? _round2(_median(a.tempIntDeltas)) : null,
      temp_ci_now_c: latest.temp_c != null ? Number(latest.temp_c) : null,
      temp_ci_max_c: a.tempCiMax != null ? _round1(a.tempCiMax) : null,
      tempint_now_c: latest.tempint_c_avg != null ? _round1(Number(latest.tempint_c_avg)) : null,
      tempint_p95_c: _round1(_percentile(a.tempIntVals, 95)),
      tempint_max_c: a.tempIntMax != null ? _round1(a.tempIntMax) : null,
      open_ntc_fault: openNtcFault,
      thermal_derate_slots: a.thermalDerateSlots,
      thermal_derate_min: a.thermalDerateSlots * 5,
      high_vdc_derate_slots: a.highVdcDerateSlots,
      high_vdc_derate_min: a.highVdcDerateSlots * 5,
      grid_fault_derate_slots: a.gridFaultDerateSlots,
      // DC Field & Insulation
      zpos_min_kohm: zposMin,
      zneg_min_kohm: znegMin,
      zmin_kohm: zmin,
      z_samples: a.zposVals.length + a.znegVals.length,
      vpv_asymmetry_pct: a.vpvAsymVals.length >= 6 ? _round1(_median(a.vpvAsymVals)) : null,
      peer_yield_pct: a.yieldRatios.length >= 6 ? _round1(_median(a.yieldRatios)) : null,
      peer_yield_samples: a.yieldRatios.length,
      efficiency_pct: a.effVals.length >= 6 ? _round2(_median(a.effVals)) : null,
      efficiency_delta_pct: a.effDeltas.length >= 6 ? _round2(_median(a.effDeltas)) : null,
      // 7-day Rolling Imbalance
      iac_imbalance_7d_pct: _round2(_median(a.iacImbalVals)),
      iac_imbalance_samples: a.iacImbalVals.length,
      vac_imbalance_7d_pct: _round2(_median(a.vacImbalVals)),
      vac_imbalance_samples: a.vacImbalVals.length,
      // Latest snapshot fields
      latest_pac_w: latest.pac_w != null ? Number(latest.pac_w) : null,
      latest_pdc_w: latest.pdc_w != null ? Number(latest.pdc_w) : null,
      latest_vdc_v: latest.vdc_v != null ? Number(latest.vdc_v) : null,
      latest_idc_a: latest.idc_a != null ? Number(latest.idc_a) : null,
    });
  }

  return result;
}

// ─── 3. Six-Pillar Whole-Inverter Scorers ────────────────────────────────────

function _aggregateNodeRisks(nodeRisks) {
  const valid = nodeRisks.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (valid.length === 0) return 0;
  const worst = Math.max(...valid);
  const mean = valid.reduce((s, v) => s + v, 0) / valid.length;
  // Worst-node dominant (70%) + fleet-breadth awareness (30%)
  return _clamp(0.70 * worst + 0.30 * mean);
}

function _finding(severity, pillar, node, text, action, spare = null) {
  return { severity, pillar, node: node || 0, text, action, spare };
}

/**
 * computeInverterHealth(inputs) → holistic whole-inverter health assessment
 *
 * @param {Object} inputs
 *   @param {number}  inputs.inverter
 *   @param {string}  [inputs.ip=""]
 *   @param {number[]} [inputs.configured_slaves=[]]       active configured units (e.g. [1,2,3,4])
 *   @param {Object[]} [inputs.nodes=[]]                   per-configured-node evidence objects
 *   @param {Object}  [inputs.control={}]                  inverter-level control/commboard/availability/FW/counter signals
 *   @param {Object}  [inputs.trend={}]                    optional 7-day prior snapshot { prev_risk_7d, prev_health_7d }
 *   @param {boolean} [inputs.plant_generating_now=false]  true during active daytime generation
 *   @param {number}  [inputs.rated_kw_per_node=249.41]
 *   @param {number}  [inputs.now=Date.now()]
 */
function computeInverterHealth(inputs = {}) {
  const inv = Number(inputs.inverter) || 0;
  const ip = String(inputs.ip || "");
  const configuredSlaves = Array.isArray(inputs.configured_slaves)
    ? [...new Set(inputs.configured_slaves.map(Number).filter((s) => s >= 1 && s <= 4))].sort((a, b) => a - b)
    : [];
  const nodeInputs = Array.isArray(inputs.nodes) ? inputs.nodes : [];
  const control = inputs.control || {};
  const trendIn = inputs.trend || {};
  const plantGeneratingNow = Boolean(inputs.plant_generating_now);
  const ratedKw = Number(inputs.rated_kw_per_node) > 0 ? Number(inputs.rated_kw_per_node) : DEFAULT_RATED_KW_PER_NODE;
  const now = Number.isFinite(Number(inputs.now)) ? Number(inputs.now) : Date.now();
  // Normalize long-horizon windows (>90d, e.g. 180d/365d/All History) to a
  // 90-day-equivalent fault rate so chronic vs occasional inverters stay cleanly
  // separated instead of saturating all inverters at 100.
  const effectiveWindowDays = Math.max(7, Number(inputs.effective_window_days) || 90);
  const rateScale = effectiveWindowDays > 90 ? (90 / effectiveWindowDays) : 1;
  const normRate = (n) => (Number(n) || 0) * rateScale;

  const nodeMap = new Map();
  for (const n of nodeInputs) {
    if (n && n.slave != null) nodeMap.set(Number(n.slave), n);
  }

  const findings = [];
  const igbtNodeRisks = [];
  const acNodeRisks = [];
  const coolNodeRisks = [];
  const dcNodeRisks = [];
  const stageSummaries = [];

  let anyOnlineStage = false;
  let onlineStageCount = 0;
  let lastParamTsMax = null;
  let totalCriticalAlarms = 0;
  let liveCriticalMask = 0;
  const liveCriticalLabels = new Set();
  const invCriticalAlarmBreakdown = {};
  let worstPeerTempDelta = null;
  let totalThermalDerateMin = 0;
  let minZOhm = null;
  let worstPeerYieldPct = null;
  let hotCabinetNodes = 0;
  let hotHeatsinkNodes = 0;
  let atRiskCapacityKw = 0;
  let hardVetoFloor = 0;

  // Evaluate each of the 4 physical bays (N1..N4)
  for (let slave = 1; slave <= TOTAL_STAGE_BAYS_PER_INVERTER; slave++) {
    const isConfigured = configuredSlaves.includes(slave);
    const n = nodeMap.get(slave) || null;

    if (!isConfigured || !n) {
      stageSummaries.push({
        slave,
        configured: false,
        online: false,
        tier: "offline",
        health_pct: null,
        risk_score: null,
        igbt_risk: null,
        ac_risk: null,
        cooling_risk: null,
        dc_risk: null,
        temp_ci_c: null,
        tempint_c: null,
        peer_temp_delta_c: null,
        thermal_derate_min: 0,
        zmin_kohm: null,
        peer_yield_pct: null,
        efficiency_pct: null,
        iac_imbalance_pct: null,
        vac_imbalance_pct: null,
        conex_lifetime: null,
        cycle_rate_per_day: null,
        critical_alarm_episodes: 0,
        live_critical_mask: 0,
        top_issue: "Stage disabled / bay empty",
      });
      continue;
    }

    const peer = n.peer || {};
    const alarms = n.critical_alarms || classifyCriticalAlarms(n.alarm_rows || []);
    const stops = n.stop_counts || {};
    const critPatterns = Array.isArray(n.critical_patterns) ? n.critical_patterns : [];

    const isOnline = Boolean(peer.is_online_now ?? n.is_online_now);
    if (isOnline) {
      anyOnlineStage = true;
      onlineStageCount++;
    }
    const ts = peer.last_param_ts_ms ?? n.last_param_ts_ms ?? null;
    if (ts != null && (lastParamTsMax == null || ts > lastParamTsMax)) lastParamTsMax = ts;

    // Aggregate inverter-level critical alarms
    totalCriticalAlarms += alarms.total_episodes;
    liveCriticalMask |= alarms.live_critical_mask;
    for (const lbl of alarms.live_critical_labels) liveCriticalLabels.add(`N${slave}: ${lbl}`);
    for (const a of alarms.active_alarms) {
      if (!invCriticalAlarmBreakdown[a.bit]) {
        invCriticalAlarmBreakdown[a.bit] = {
          bit: a.bit, hex: a.hex, label: a.label, severity: a.severity,
          pillars: a.pillars, episodes: 0, live_active: false, nodes: [],
          action: a.action, spare: a.spare,
        };
      }
      const dst = invCriticalAlarmBreakdown[a.bit];
      dst.episodes += a.episodes;
      if (a.live_active) dst.live_active = true;
      if (!dst.nodes.includes(slave)) dst.nodes.push(slave);
    }

    // ── Pillar 1: Power Stages / IGBT (node-level) ──
    const imbalPct = peer.iac_imbalance_7d_pct ?? n.imbalance_pct ?? null;
    const baseIgbt = igbtHealth.computeHealthScore({
      thermal_count: Number(stops.thermal || 0),
      frama_count:   Number(stops.frama || 0),
      pi_ana_count:  Number(stops.pi_ana || 0),
      imbalance_pct: imbalPct,
      yoy_drift_c:   n.yoy_drift_c ?? null,
    });

    let igbtRisk = baseIgbt.score;
    const extraOvercurrentStops = Number(stops.iac_rms || 0) + Number(stops.iac_inst || 0);
    const fatalStops = Number(stops.error_fatal || 0);
    const bit2 = alarms.by_bit[2]?.episodes || 0;
    const bit4 = alarms.by_bit[4]?.episodes || 0;
    const bit7 = alarms.by_bit[7]?.episodes || 0;
    const bit14 = alarms.by_bit[14]?.episodes || 0;

    // Include ALL IGBT hardware fault alarms & extra stop motives (rate-normalized for >90d windows)
    const igbtAlarmBoost =
      Math.min(45, normRate(bit7) * 20 + normRate(stops.iac_inst) * 22) +
      Math.min(35, normRate(bit4) * 12 + normRate(stops.iac_rms) * 14) +
      Math.min(25, normRate(bit2) * 8) +
      Math.min(30, normRate(bit14) * 16);
    igbtRisk = _clamp(Math.max(igbtRisk, igbtRisk + igbtAlarmBoost * 0.45));

    // Single-factor Watch/Urgent promotion rules (fixes the imbalance <=20 ceiling!)
    if (typeof imbalPct === "number" && imbalPct >= 5.0) {
      igbtRisk = Math.max(igbtRisk, imbalPct >= 10.0 ? 52 : 28);
      findings.push(_finding(
        imbalPct >= 10 ? "degraded" : "watch", "igbt", slave,
        `N${slave} phase-current imbalance ${imbalPct.toFixed(1)}% (7d median)`,
        "Inspect IGBT phase legs, AC current transducers, and K1 pole resistance.",
        "IGBT module / Current sensor",
      ));
    }
    if (fatalStops > 0) {
      igbtRisk = Math.max(igbtRisk, 78);
      hardVetoFloor = Math.max(hardVetoFloor, 78);
      findings.push(_finding(
        "urgent", "igbt", slave,
        `N${slave} Power Electronics Fatal Stop (MOTIVO_PARO_ERROR_FATAL ×${fatalStops})`,
        "Inspect electronic power block immediately before re-energizing (TrinPM03/04).",
        "Electronic power block / IGBT stage",
      ));
    }
    if (bit7 > 0 || Number(stops.iac_inst || 0) > 0) {
      const cnt = Math.max(bit7, Number(stops.iac_inst || 0));
      igbtRisk = Math.max(igbtRisk, cnt >= 2 ? 68 : 35);
      findings.push(_finding(
        cnt >= 2 ? "degraded" : "watch", "igbt", slave,
        `N${slave} Instantaneous Overcurrent (0x0080 / peak fault ×${cnt})`,
        "Inspect IGBT gate-drive, output inductors, and AC bus short-circuit margins.",
        "IGBT power stage module",
      ));
    }
    if (Number(stops.frama || 0) > 0) {
      const fc = Number(stops.frama);
      findings.push(_finding(
        fc >= 3 ? "urgent" : fc >= 2 ? "degraded" : "watch", "igbt", slave,
        `N${slave} FRAMA branch fault ×${fc}`,
        "Check IGBT branch driver & freewheel diodes; correlate with K1 chatter.",
        "IGBT module",
      ));
    }
    if (extraOvercurrentStops > 0 && Number(stops.iac_rms || 0) > 0) {
      findings.push(_finding(
        "watch", "igbt", slave,
        `N${slave} RMS Overcurrent stop ×${stops.iac_rms}`,
        "Verify AC phase load balance and check for paired DC disturbances (0x0210).",
        "IGBT module / Current sensor",
      ));
    }

    // Critical multi-bit precursors (0x0240 / 0x0210)
    for (const p of critPatterns) {
      if (p.severity === "critical") {
        igbtRisk = Math.max(igbtRisk, p.key === "DC_SUBSTRATE_BREACH" ? 90 : 80);
        hardVetoFloor = Math.max(hardVetoFloor, p.key === "DC_SUBSTRATE_BREACH" ? 88 : 78);
        findings.push(_finding(
          "urgent", "igbt", slave,
          `N${slave} CRITICAL PRECURSOR ${p.hex || p.key} (${p.label}${p.count_in_window ? ` ×${p.count_in_window} in 48h` : ""})`,
          p.recommended_action || "Isolate and perform inverter-engineer forensic inspection immediately.",
          "IGBT module + K1 contactor",
        ));
      } else if (p.severity === "watch") {
        igbtRisk = Math.max(igbtRisk, 35);
        findings.push(_finding(
          "watch", "igbt", slave,
          `N${slave} early precursor ${p.hex || p.key} (${p.label} ×${p.count_in_window || 1})`,
          p.recommended_action || "Monitor closely; inspect DC bus stability and bridge integrity.",
          "IGBT module",
        ));
      }
    }

    igbtNodeRisks.push(igbtRisk);

    // ── Pillar 2: AC Switchgear & Contactors (node-level) ──
    const vacImbalPct = peer.vac_imbalance_7d_pct ?? n.vac_imbalance_pct ?? null;
    const baseAc = acContactor.computeContactorScore({
      stop_count:          Number(stops.contactor || 0),
      alarm_episode_count: alarms.by_bit[11]?.episodes || Number(n.contactor_alarm_episodes || 0),
      chatter_count:       Number(n.chatter_count || 0),
      vac_imbalance_pct:   vacImbalPct,
      iac_imbalance_pct:   imbalPct,
      cycle_rate_per_day:  n.cycle_rate_per_day ?? null,
    });

    let acRisk = baseAc.score;
    const bit8 = alarms.by_bit[8]?.episodes || 0; // AC Protection Fault (critical)
    const varistorStops = Number(stops.varistors || 0);
    if (bit8 > 0) {
      const bit8Rate = normRate(bit8);
      const acProtScore = _clamp(bit8Rate * 14);
      acRisk = _clamp(Math.max(acRisk + Math.min(35, bit8Rate * 12), acProtScore, bit8Rate >= 3 ? 55 : bit8Rate >= 1 ? 26 : 15));
      findings.push(_finding(
        bit8Rate >= 5 ? "urgent" : bit8Rate >= 2 ? "degraded" : "watch", "ac_switchgear", slave,
        `N${slave} AC Protection Fault (0x0100 ×${bit8})`,
        "Inspect RVAC surge arresters (check red flag), FAC phase fuses, and Q2/Q4 breakers (TrinPM10).",
        "RVAC SPD / FAC fuses",
      ));
    }
    if (varistorStops > 0) {
      acRisk = Math.max(acRisk, varistorStops >= 2 ? 75 : 52);
      findings.push(_finding(
        varistorStops >= 2 ? "urgent" : "degraded", "ac_switchgear", slave,
        `N${slave} Protection Varistor Failure (MOTIVO_PARO_VARISTORES ×${varistorStops})`,
        "Replace triggered AC/DC surge protection varistors before re-energizing (TrinPM10).",
        "AC/DC Surge Varistors (RVAC/RVDC)",
      ));
    }
    if (Number(n.chatter_count || 0) > 0) {
      acRisk = Math.max(acRisk, Number(n.chatter_count) >= 2 ? 55 : 32);
      findings.push(_finding(
        Number(n.chatter_count) >= 2 ? "degraded" : "watch", "ac_switchgear", slave,
        `N${slave} K1 contactor chatter ×${n.chatter_count} (<60 s short cycles)`,
        "Inspect K1 main contacts & coil +15 V supply; chatter triggers IGBT FRAMA spikes.",
        "AC Contactor K1",
      ));
    }
    if (typeof vacImbalPct === "number" && vacImbalPct >= 3.0) {
      acRisk = Math.max(acRisk, vacImbalPct >= 5.0 ? 52 : 28);
      findings.push(_finding(
        vacImbalPct >= 5 ? "degraded" : "watch", "ac_switchgear", slave,
        `N${slave} AC voltage spread under load ${vacImbalPct.toFixed(1)}%`,
        "Measure contact drop across K1 poles and tighten AC output busbar lugs.",
        "AC Contactor K1 / Busbar lugs",
      ));
    }
    if (typeof n.cycle_rate_per_day === "number" && n.cycle_rate_per_day >= 5.0) {
      findings.push(_finding(
        n.cycle_rate_per_day >= 12 ? "degraded" : "watch", "ac_switchgear", slave,
        `N${slave} high K1 cycling (${n.cycle_rate_per_day.toFixed(1)} cycles/day)`,
        "Investigate repeated connect/disconnect cycling (weak grid, curtailment ping-pong, or K1 coil).",
        "AC Contactor K1",
      ));
    }
    acNodeRisks.push(acRisk);

    // ── Pillar 3: Cooling & Thermal System (node-level) ──
    const peerDt = peer.peer_temp_delta_c ?? null;
    const peerIntDt = peer.peer_tempint_delta_c ?? null;
    const tempIntP95 = peer.tempint_p95_c ?? null;
    const derateMin = Number(peer.thermal_derate_min || 0);
    const thermalStops = Number(stops.thermal || 0);
    const bit5 = alarms.by_bit[5]?.episodes || 0;

    if (peerDt != null && (worstPeerTempDelta == null || peerDt > worstPeerTempDelta)) {
      worstPeerTempDelta = peerDt;
    }
    totalThermalDerateMin += derateMin;

    const peerDtScore = _remap(peerDt, 2.0, 12.0);                 // +5°C → 30, +8°C → 60, +12°C → 100
    const tempIntAbsScore = _remap(tempIntP95, 58.0, 76.0);        // 80°C threshold
    const tempIntPeerScore = _remap(peerIntDt, 2.5, 10.0);
    const tempIntScore = Math.max(tempIntAbsScore, tempIntPeerScore);
    const derateScore = _remap(derateMin, 10, 180);                // 30m → 12, 60m → 29, 180m → 100
    const tripScore = _clamp(Math.max(normRate(thermalStops) * 24, normRate(bit5) * 20));

    let coolRisk = _clamp(
      Math.max(
        0.35 * peerDtScore + 0.20 * tempIntScore + 0.25 * derateScore + 0.20 * tripScore,
        peerDtScore * 0.85,
        derateScore * 0.90,
        tripScore * 0.85,
        tempIntScore * 0.80,
      ),
    );

    if (peerDt != null && peerDt >= 5.0) {
      hotHeatsinkNodes++;
      coolRisk = Math.max(coolRisk, peerDt >= 9.0 ? 60 : 30);
      findings.push(_finding(
        peerDt >= 9 ? "degraded" : "watch", "cooling", slave,
        `N${slave} running +${peerDt.toFixed(1)} °C hotter than fleet peers at matched load`,
        "Inspect N" + slave + " cooling fan, clean heatsink fins, and check thermal interface paste.",
        "IGBT cooling fan / Thermal paste",
      ));
    }
    if ((tempIntP95 != null && tempIntP95 >= 65) || (peerIntDt != null && peerIntDt >= 5.0)) {
      hotCabinetNodes++;
      coolRisk = Math.max(coolRisk, (tempIntP95 != null && tempIntP95 >= 73) ? 62 : 28);
    }
    if (derateMin >= 30) {
      coolRisk = Math.max(coolRisk, derateMin >= 120 ? 62 : 32);
      findings.push(_finding(
        derateMin >= 120 ? "degraded" : "watch", "cooling", slave,
        `N${slave} silent thermal power derating (${derateMin} min in last 14d, reg 30117 bit 5)`,
        "Power output is being thermally throttled before 78 °C trip — clean filters & verify fan airflow.",
        "Air filter mat / Cabinet fan",
      ));
    }
    if (peer.open_ntc_fault) {
      coolRisk = Math.max(coolRisk, 38);
      findings.push(_finding(
        "watch", "cooling", slave,
        `N${slave} heatsink temperature sensor fault (open NTC / -14 °C sentinel)`,
        "Check NTC probe wiring on N" + slave + " heatsink — overtemp protection visibility is impaired.",
        "NTC temperature sensor",
      ));
    }
    coolNodeRisks.push(coolRisk);

    // ── Pillar 4: DC Field, Insulation & Yield (node-level) ──
    const zmin = peer.zmin_kohm ?? null;
    if (zmin != null && (minZOhm == null || zmin < minZOhm)) minZOhm = zmin;
    const yieldPct = peer.peer_yield_pct ?? null;
    if (yieldPct != null && (worstPeerYieldPct == null || yieldPct < worstPeerYieldPct)) {
      worstPeerYieldPct = yieldPct;
    }
    const effDelta = peer.efficiency_delta_pct ?? null;
    const vpvAsym = peer.vpv_asymmetry_pct ?? null;
    const highVdcMin = Number(peer.high_vdc_derate_min || 0);

    const zScore = zmin != null ? _remapInverse(zmin, 600, 60) : 0; // <600 kOhm starts, <200=74, <60=100
    const asymScore = _remap(vpvAsym, 20, 60);
    const yieldScore = yieldPct != null ? _remapInverse(yieldPct, 92, 65) : 0; // <92% starts, 80%=44, 65%=100
    const effScore = (effDelta != null && effDelta < -1.5) ? _remap(-effDelta, 1.5, 6.0) : 0;
    const highVdcScore = _remap(highVdcMin, 15, 180);

    const bit9 = alarms.by_bit[9]?.episodes || 0;   // DC Protection Fault
    const bit10 = alarms.by_bit[10]?.episodes || 0; // Insulation / Ground Fault
    const bit9Rate = normRate(bit9);
    const bit10Rate = normRate(bit10);
    const bit14Rate = normRate(bit14);
    const dcAlarmScore = _clamp(
      bit10Rate * 38 + Math.min(82, bit9Rate * 8.5) + bit14Rate * 28 +
      normRate(stops.aisl_dc) * 38 + normRate(stops.fus_dc) * 45 + normRate(stops.vin) * 30,
    );

    let dcRisk = _clamp(
      Math.max(
        0.25 * zScore + 0.15 * asymScore + 0.25 * yieldScore + 0.10 * effScore + 0.25 * dcAlarmScore,
        zScore * 0.90,
        yieldScore * 0.80,
        dcAlarmScore * 0.95,
        highVdcScore * 0.75,
      ),
    );

    if (bit10 > 0 || Number(stops.aisl_dc || 0) > 0) {
      const cnt = Math.max(bit10, Number(stops.aisl_dc || 0));
      const cntRate = Math.max(bit10Rate, normRate(stops.aisl_dc));
      dcRisk = Math.max(dcRisk, cntRate >= 2 ? 78 : 52);
      if (cntRate >= 2) hardVetoFloor = Math.max(hardVetoFloor, 75);
      findings.push(_finding(
        cntRate >= 2 ? "urgent" : "degraded", "dc_insulation", slave,
        `N${slave} DC Insulation / Ground Fault (0x0400 ×${cnt})`,
        "Isolate DC strings and megger-test PV cabling/combiner boxes for ground leakage.",
        "DC string cabling / Connectors",
      ));
    } else if (zmin != null && zmin < 400) {
      dcRisk = Math.max(dcRisk, zmin < 150 ? 60 : 30);
      findings.push(_finding(
        zmin < 150 ? "degraded" : "watch", "dc_insulation", slave,
        `N${slave} low DC ground impedance (min Z = ${zmin} kΩ in last 14d)`,
        "Check morning-dew / rain moisture ingress in combiner boxes & MC4 connectors before ground-fault trip.",
        "DC connectors / Combiner seals",
      ));
    }
    if (Number(stops.fus_dc || 0) > 0) {
      dcRisk = Math.max(dcRisk, normRate(stops.fus_dc) >= 2 ? 72 : 55);
      findings.push(_finding(
        "degraded", "dc_insulation", slave,
        `N${slave} Blown DC Fuse (MOTIVO_PARO_FUS_DC ×${stops.fus_dc})`,
        "Inspect XFDC string/bus fuses and verify no shorted PV string before replacement.",
        "XFDC DC fuses",
      ));
    }
    if (bit9 > 0) {
      dcRisk = Math.max(dcRisk, bit9Rate >= 10 ? 78 : bit9Rate >= 4 ? 54 : bit9Rate >= 1 ? 26 : 16);
      findings.push(_finding(
        bit9Rate >= 10 ? "urgent" : bit9Rate >= 4 ? "degraded" : "watch", "dc_insulation", slave,
        `N${slave} DC Protection Fault (0x0200 ×${bit9})`,
        "Inspect XFDC fuses, RVDC surge arresters, and grounding-kit breaker.",
        "XFDC fuses / RVDC SPD",
      ));
    }
    if (bit14 > 0 || Number(stops.vin || 0) > 0) {
      const cnt = Math.max(bit14, Number(stops.vin || 0));
      dcRisk = Math.max(dcRisk, cnt >= 2 ? 75 : 42);
      findings.push(_finding(
        cnt >= 2 ? "urgent" : "watch", "dc_insulation", slave,
        `N${slave} DC Overvoltage >1000 Vdc (0x4000 ×${cnt})`,
        "Check string Voc sizing and cold-weather open-circuit voltage spikes.",
        "DC bus capacitors",
      ));
    }
    if (yieldPct != null && yieldPct < 88) {
      dcRisk = Math.max(dcRisk, yieldPct < 75 ? 55 : 28);
      findings.push(_finding(
        yieldPct < 75 ? "degraded" : "watch", "dc_insulation", slave,
        `N${slave} silent yield underperformance (${yieldPct.toFixed(0)}% of fleet peer median, non-curtailed)`,
        "Check for blown DC string fuses, tripped combiner breaker, shading/soiling, or MPPT clamping.",
        "DC string fuses",
      ));
    }
    if (effDelta != null && effDelta <= -3.0) {
      dcRisk = Math.max(dcRisk, 30);
      findings.push(_finding(
        "watch", "dc_insulation", slave,
        `N${slave} low conversion efficiency (${peer.efficiency_pct?.toFixed(1)}%, ${effDelta.toFixed(1)}% vs peers)`,
        "Check DC/AC sensor calibration (TrinPM20) and elevated bridge switching losses.",
        "Current/Voltage calibration",
      ));
    }
    dcNodeRisks.push(dcRisk);

    // Worst per-node risk across its 4 hardware dimensions
    const nodeRisk = _clamp(Math.max(igbtRisk, acRisk, coolRisk, dcRisk));
    const nodeTier = (peer.sample_count === 0 && alarms.total_episodes === 0 && nodeRisk === 0)
      ? "offline"
      : tierForRisk(nodeRisk);

    if (nodeTier === "watch" || nodeTier === "aging" || nodeTier === "eol") {
      atRiskCapacityKw += ratedKw;
    }

    // Pick single crisp top issue for the stage matrix
    const stageFindings = findings.filter((f) => f.node === slave);
    const sevOrder = { urgent: 3, degraded: 2, watch: 1, info: 0 };
    stageFindings.sort((a, b) => (sevOrder[b.severity] || 0) - (sevOrder[a.severity] || 0));

    stageSummaries.push({
      slave,
      configured: true,
      online: isOnline,
      tier: nodeTier,
      health_pct: nodeTier === "offline" ? null : _round1(100 - nodeRisk),
      risk_score: nodeTier === "offline" ? null : _round1(nodeRisk),
      igbt_risk: _round1(igbtRisk),
      ac_risk: _round1(acRisk),
      cooling_risk: _round1(coolRisk),
      dc_risk: _round1(dcRisk),
      temp_ci_c: peer.temp_ci_now_c ?? null,
      tempint_c: peer.tempint_now_c ?? null,
      peer_temp_delta_c: peerDt,
      thermal_derate_min: derateMin,
      zmin_kohm: zmin,
      peer_yield_pct: yieldPct,
      efficiency_pct: peer.efficiency_pct ?? null,
      iac_imbalance_pct: imbalPct,
      vac_imbalance_pct: vacImbalPct,
      conex_lifetime: n.conex_lifetime ?? null,
      cycle_rate_per_day: n.cycle_rate_per_day ?? null,
      critical_alarm_episodes: alarms.total_episodes,
      live_critical_mask: alarms.live_critical_mask,
      top_issue: stageFindings[0]?.text || (nodeTier === "offline" ? "No recent telemetry" : "Normal operation"),
    });
  }

  // Cabinet-wide cooling insight when >= 2 stages run hot inside the same cabinet
  if (hotCabinetNodes >= 2 || (hotHeatsinkNodes >= 2 && hotCabinetNodes >= 1)) {
    findings.push(_finding(
      hotCabinetNodes >= 3 ? "degraded" : "watch", "cooling", 0,
      `Cabinet-wide thermal elevation (${Math.max(hotCabinetNodes, hotHeatsinkNodes)} stages elevated — TempINT & TempCI)`,
      "Prioritize full cabinet air-filter replacement and exhaust fan inspection.",
      "Cabinet air filters / Exhaust fans",
    ));
  }

  // ── Aggregate Pillars 1–4 across configured nodes ──
  const igbtPillarRisk = _aggregateNodeRisks(igbtNodeRisks);
  const acPillarRisk = _aggregateNodeRisks(acNodeRisks);
  let coolPillarRisk = _aggregateNodeRisks(coolNodeRisks);
  if (hotCabinetNodes >= 2) coolPillarRisk = _clamp(Math.max(coolPillarRisk, coolPillarRisk + 10));
  const dcPillarRisk = _aggregateNodeRisks(dcNodeRisks);

  // ── Pillar 5: Control Board, Commboard & Telemetry Reliability ──
  const commMeta = commboardGenerationForInverter(inv);
  const wdAlarmEpisodes = invCriticalAlarmBreakdown[3]?.episodes || 0;
  const adcAlarmEpisodes = invCriticalAlarmBreakdown[6]?.episodes || 0;
  const dspStopCount = Number(control.dsp_stop_count || 0);
  const availPct = control.availability_14d_pct != null ? Number(control.availability_14d_pct) : null;
  const rtcInvalidNodes = Number(control.rtc_invalid_nodes || 0);
  const rtcDriftMaxS = control.rtc_drift_max_s != null ? Math.abs(Number(control.rtc_drift_max_s)) : null;
  const frozenCounterNodes = Number(control.frozen_counter_nodes || 0);
  const fwDriftCount = Number(control.firmware_drift_nodes || 0);
  const fwDistinctCount = Number(control.firmware_distinct_versions || 0);
  const cmdFailRatePct = control.command_fail_rate_pct != null ? Number(control.command_fail_rate_pct) : null;
  const cmdTotal = Number(control.command_total_count || 0);

  // Per Slice κ.7 field ruling: standalone 0x0040 (ADC/Sync without DC protection)
  // is a mild watch indicator capped at 28 so lone ADC blips don't falsely push
  // healthy inverters to Urgent; genuine Watchdog resets and DSP stops scale cleanly.
  const wdRate = normRate(wdAlarmEpisodes);
  const adcRate = normRate(adcAlarmEpisodes);
  const dspStopRate = normRate(dspStopCount);
  const dspFaultScore = _clamp(
    Math.min(85, wdRate * 6.5) +
    Math.min(28, adcRate * 1.4) +
    Math.min(85, dspStopRate * 20),
  );
  const availScore = availPct != null ? _remapInverse(availPct, 98, 55) : 0;
  const rtcScore = _clamp(
    rtcInvalidNodes * 25 +
    frozenCounterNodes * 30 +
    (rtcDriftMaxS != null ? _remap(rtcDriftMaxS, 120, 1800) * 0.5 : 0),
  );
  const cmdScore = (cmdTotal >= 3 && cmdFailRatePct != null) ? _remap(cmdFailRatePct, 5, 50) : 0;
  const fwObsolScore = _clamp(
    (commMeta.is_legacy ? 22 : 0) +
    (fwDriftCount > 0 || fwDistinctCount > 1 ? 25 : 0),
  );

  let controlPillarRisk = _clamp(
    Math.max(
      0.30 * dspFaultScore + 0.30 * availScore + 0.15 * rtcScore + 0.10 * cmdScore + 0.15 * fwObsolScore,
      dspFaultScore * 0.85,
      availScore * 0.85,
      rtcScore * 0.75,
      fwObsolScore * 0.90,
    ),
  );

  if (commMeta.is_legacy) {
    findings.push(_finding(
      "info", "control_comms", 0,
      "Legacy 2014 Boa/RTOS commboard (RS-485/.S flashing only — obsolescence risk)",
      "Include in future-proofing upgrade roadmap to modern Linux commboard (AAX1031CN/AAX0057).",
      "Modern Linux Commboard (AAX1031CN)",
    ));
  }
  if (fwDriftCount > 0 || fwDistinctCount > 1) {
    findings.push(_finding(
      "watch", "control_comms", 0,
      `Firmware version mismatch across inverter stages (${fwDistinctCount} versions / ${fwDriftCount} non-canonical)`,
      "Audit firmware parity across N1–N4 and align to canonical fleet firmware.",
      "Firmware standardization",
    ));
  }
  if (wdAlarmEpisodes > 0 || dspStopCount > 0) {
    const cnt = Math.max(wdAlarmEpisodes, dspStopCount);
    findings.push(_finding(
      cnt >= 3 ? "degraded" : "watch", "control_comms", 0,
      `DSP / Control board resets or SPI/ADC faults (×${cnt})`,
      "Check DSP control board power supply, measuring board ribbon cables, and poll rate (<=1 Hz).",
      "DSP control board / Measuring board",
    ));
  }
  if (availPct != null && availPct < 92 && configuredSlaves.length > 0) {
    findings.push(_finding(
      availPct < 75 ? "degraded" : "watch", "control_comms", 0,
      `Low 14-day daytime availability (${availPct.toFixed(1)}%)`,
      "Inspect commboard Ethernet/RS-485 stability, switch port, and unscheduled trip history.",
      "Commboard / Ethernet link",
    ));
  }
  if (rtcInvalidNodes > 0 || frozenCounterNodes > 0) {
    findings.push(_finding(
      "watch", "control_comms", 0,
      `Clock/Counter anomaly (${rtcInvalidNodes} invalid RTC, ${frozenCounterNodes} frozen counter)`,
      "Sync inverter RTC and inspect control-board backup battery / NVRAM.",
      "Control board RTC battery",
    ));
  }
  if (cmdTotal >= 3 && cmdFailRatePct != null && cmdFailRatePct >= 20) {
    findings.push(_finding(
      "watch", "control_comms", 0,
      `APC / Grid-control command failures (${cmdFailRatePct.toFixed(0)}% of ${cmdTotal} writes)`,
      "Verify Modbus holding-register response and commboard queue health before NGCP dispatch.",
      "Commboard",
    ));
  }

  // ── Pillar 6: Capacity & Stage Redundancy (4 physical bays) ──
  const configuredCount = configuredSlaves.length;
  const missingBays = Math.max(0, TOTAL_STAGE_BAYS_PER_INVERTER - configuredCount);
  const lostCapacityKw = _round1(missingBays * ratedKw);
  let capacityPillarRisk = 0;
  if (configuredCount === 0) capacityPillarRisk = 100;
  else if (configuredCount === 1) capacityPillarRisk = 80;
  else if (configuredCount === 2) capacityPillarRisk = 55;
  else if (configuredCount === 3) capacityPillarRisk = 30;
  else capacityPillarRisk = 0;

  // Live daytime outage of configured stages adds urgency
  const liveOfflineConfigured = Math.max(0, configuredCount - onlineStageCount);
  if (plantGeneratingNow && configuredCount > 0 && liveOfflineConfigured > 0) {
    const liveDropPenalty = (liveOfflineConfigured / configuredCount) * 45;
    capacityPillarRisk = _clamp(Math.max(capacityPillarRisk, capacityPillarRisk + liveDropPenalty * 0.6));
    findings.push(_finding(
      liveOfflineConfigured === configuredCount ? "urgent" : "degraded",
      "capacity_redundancy", 0,
      `${liveOfflineConfigured}/${configuredCount} configured stage${liveOfflineConfigured > 1 ? "s" : ""} offline during daytime generation`,
      "Verify inverter breaker/Q2/Q4 status, Modbus reachability, and active fault latches.",
      null,
    ));
  }
  if (missingBays > 0) {
    findings.push(_finding(
      missingBays >= 3 ? "urgent" : missingBays >= 2 ? "degraded" : "watch",
      "capacity_redundancy", 0,
      `${configuredCount}/${TOTAL_STAGE_BAYS_PER_INVERTER} power stages active (${missingBays} bay${missingBays > 1 ? "s" : ""} lost · -${Math.round(lostCapacityKw)} kW nameplate)`,
      missingBays >= 2
        ? "Zero redundancy remaining — prioritize spare power-stage module procurement for this inverter."
        : "Plan spare power-stage recovery to restore full 1 MW capacity and N+1 redundancy.",
      "250 kW Power Stage Module",
    ));
  }

  // ── Live Critical Alarm Immediate Promotion ──
  if (liveCriticalMask !== 0) {
    const hasSevereLive = (liveCriticalMask & (0x0100 | 0x0200 | 0x0400 | 0x4000)) !== 0;
    hardVetoFloor = Math.max(hardVetoFloor, hasSevereLive ? 65 : 35);
    findings.push(_finding(
      hasSevereLive ? "urgent" : "degraded", "igbt", 0,
      `LIVE CRITICAL ALARM: ${[...liveCriticalLabels].slice(0, 3).join(", ")}`,
      "Active un-cleared hardware fault right now — open Alarm Diagnostics immediately.",
      null,
    ));
  }

  // ── Whole-Inverter Composite Score (Worst-Pillar-Dominant + Breadth) ──
  const pillarValues = {
    igbt: _round1(igbtPillarRisk),
    ac_switchgear: _round1(acPillarRisk),
    cooling: _round1(coolPillarRisk),
    dc_insulation: _round1(dcPillarRisk),
    control_comms: _round1(controlPillarRisk),
    capacity_redundancy: _round1(capacityPillarRisk),
  };

  // Detect completely silent/unconfigured inverter (don't falsely mark Healthy!)
  const isSilent = configuredCount === 0 || (!anyOnlineStage && totalCriticalAlarms === 0 && lastParamTsMax == null);

  let compositeRisk;
  let overallTier;

  if (configuredCount === 0) {
    compositeRisk = 100;
    overallTier = "offline";
  } else {
    const weightedRisk =
      PILLAR_WEIGHTS.igbt                * igbtPillarRisk +
      PILLAR_WEIGHTS.ac_switchgear       * acPillarRisk +
      PILLAR_WEIGHTS.cooling             * coolPillarRisk +
      PILLAR_WEIGHTS.dc_insulation       * dcPillarRisk +
      PILLAR_WEIGHTS.control_comms       * controlPillarRisk +
      PILLAR_WEIGHTS.capacity_redundancy * capacityPillarRisk;

    const sortedPillars = Object.values(pillarValues).sort((a, b) => b - a);
    const worstPillar = sortedPillars[0] || 0;
    const secondWorst = sortedPillars[1] || 0;
    // Count how many pillars are elevated (>=25) to amplify multi-device degradation
    const elevatedCount = sortedPillars.filter((v) => v >= 25).length;
    const breadthBonus = elevatedCount >= 3 ? (elevatedCount - 2) * 4 : 0;

    // Worst-pillar dominance: never average away a single dying device,
    // while keeping pure Legacy-2014-only info (20 * 0.72 = 14.4) safely Healthy.
    const dominantRisk = 0.72 * worstPillar + 0.28 * secondWorst + breadthBonus;
    compositeRisk = _clamp(Math.max(weightedRisk, dominantRisk, hardVetoFloor));
    overallTier = isSilent && compositeRisk < 25 ? "offline" : tierForRisk(compositeRisk);
  }

  const healthPct = overallTier === "offline" && configuredCount === 0
    ? 0
    : _round1(100 - compositeRisk);

  // Trend velocity vs 7 days ago
  let delta7d = null;
  let trendDir = "new";
  const prevRisk7d = trendIn.prev_risk_7d != null ? Number(trendIn.prev_risk_7d) : null;
  if (prevRisk7d != null && Number.isFinite(prevRisk7d)) {
    delta7d = _round1(compositeRisk - prevRisk7d); // positive = worsening risk
    if (delta7d >= 5) trendDir = "worsening";
    else if (delta7d <= -5) trendDir = "improving";
    else trendDir = "stable";
  }

  // Sort findings by urgency
  const sevRank = { urgent: 3, degraded: 2, watch: 1, info: 0 };
  findings.sort((a, b) => (sevRank[b.severity] || 0) - (sevRank[a.severity] || 0));

  // Deduplicated recommended actions + spare parts list
  const actionSeen = new Set();
  const recommendedActions = [];
  const sparesSet = new Set();
  for (const f of findings) {
    if (f.action && !actionSeen.has(f.action)) {
      actionSeen.add(f.action);
      recommendedActions.push({ severity: f.severity, pillar: f.pillar, action: f.action });
    }
    if (f.spare) sparesSet.add(f.spare);
  }

  // Priority rank score (higher = needs urgent attention first)
  // Factors: composite risk + rapid worsening boost + live alarm boost + legacy/lost capacity tie-breaker
  const priorityScore = _round1(
    compositeRisk +
    (trendDir === "worsening" && delta7d > 0 ? Math.min(15, delta7d * 0.75) : 0) +
    (liveCriticalMask !== 0 ? 12 : 0) +
    (missingBays >= 2 && compositeRisk >= 25 ? 5 : 0),
  );

  const staleMin = lastParamTsMax != null && now >= lastParamTsMax
    ? Math.floor((now - lastParamTsMax) / 60000)
    : null;

  const mkPillar = (key, label, risk, metrics) => ({
    key,
    label,
    risk: _round1(risk),
    health_pct: _round1(100 - risk),
    tier: tierForRisk(risk),
    tier_label: tierLabel(tierForRisk(risk)),
    findings: findings.filter((f) => f.pillar === key).slice(0, 6),
    metrics,
  });

  return {
    inverter: inv,
    ip,
    health_pct: healthPct,
    risk_score: _round1(compositeRisk),
    tier: overallTier,
    tier_label: tierLabel(overallTier),
    priority_score: priorityScore,
    trend: {
      delta_7d: delta7d,
      direction: trendDir,
      prev_health_pct_7d: prevRisk7d != null ? _round1(100 - prevRisk7d) : null,
    },
    pillars: {
      igbt: mkPillar("igbt", "Power Stages (IGBT)", igbtPillarRisk, {
        worst_node_risk: igbtNodeRisks.length ? _round1(Math.max(...igbtNodeRisks)) : null,
        max_imbalance_pct: _round2(Math.max(0, ...stageSummaries.map((s) => s.iac_imbalance_pct || 0))) || null,
      }),
      ac_switchgear: mkPillar("ac_switchgear", "AC Switchgear (K1/Q4)", acPillarRisk, {
        worst_node_risk: acNodeRisks.length ? _round1(Math.max(...acNodeRisks)) : null,
        max_vac_spread_pct: _round2(Math.max(0, ...stageSummaries.map((s) => s.vac_imbalance_pct || 0))) || null,
      }),
      cooling: mkPillar("cooling", "Cooling & Thermal", coolPillarRisk, {
        worst_peer_temp_delta_c: worstPeerTempDelta,
        thermal_derate_min_14d: totalThermalDerateMin,
        hot_cabinet_nodes: hotCabinetNodes,
        hot_heatsink_nodes: hotHeatsinkNodes,
      }),
      dc_insulation: mkPillar("dc_insulation", "DC Field & Insulation", dcPillarRisk, {
        zmin_kohm: minZOhm,
        worst_peer_yield_pct: worstPeerYieldPct,
      }),
      control_comms: mkPillar("control_comms", "Control & Commboard", controlPillarRisk, {
        commboard_gen: commMeta.gen,
        commboard_label: commMeta.label,
        is_legacy_commboard: commMeta.is_legacy,
        availability_14d_pct: availPct != null ? _round1(availPct) : null,
        rtc_invalid_nodes: rtcInvalidNodes,
        frozen_counter_nodes: frozenCounterNodes,
        firmware_drift_nodes: fwDriftCount,
        command_fail_rate_pct: cmdFailRatePct != null ? _round1(cmdFailRatePct) : null,
      }),
      capacity_redundancy: mkPillar("capacity_redundancy", "Capacity & Redundancy", capacityPillarRisk, {
        configured_stages: configuredCount,
        total_bays: TOTAL_STAGE_BAYS_PER_INVERTER,
        online_stages: onlineStageCount,
        missing_bays: missingBays,
        lost_capacity_kw: lostCapacityKw,
      }),
    },
    nodes: stageSummaries,
    critical_alarms: {
      total_episodes: totalCriticalAlarms,
      live_mask: liveCriticalMask,
      live_labels: [...liveCriticalLabels],
      breakdown: Object.values(invCriticalAlarmBreakdown).sort((a, b) => b.episodes - a.episodes),
      excluded_non_critical_bits: NON_CRITICAL_ALARM_BITS,
    },
    top_findings: findings.slice(0, 8),
    recommended_actions: recommendedActions.slice(0, 8),
    future_proofing: {
      commboard_gen: commMeta.gen,
      commboard_label: commMeta.label,
      is_legacy_commboard: commMeta.is_legacy,
      configured_stages: configuredCount,
      total_bays: TOTAL_STAGE_BAYS_PER_INVERTER,
      online_stages: onlineStageCount,
      lost_capacity_kw: lostCapacityKw,
      at_risk_capacity_kw: _round1(atRiskCapacityKw),
      spares_suggested: [...sparesSet],
    },
    data_quality: {
      is_silent: isSilent,
      online_stages: onlineStageCount,
      configured_stages: configuredCount,
      last_param_ts_ms: lastParamTsMax,
      stale_param_min: staleMin,
    },
  };
}

module.exports = {
  // Constants
  NON_CRITICAL_ALARM_BITS,
  NON_CRITICAL_ALARM_MASK,
  CRITICAL_HEALTH_ALARM_MASK,
  FIELD_INSPECTION_ALWAYS_MASK,
  MIN_LONG_DOWNTIME_SEC,
  HARD_FAULT_ALARM_MASK,
  ARTIFACT_SUSCEPTIBLE_MASK,
  HEALTH_ALARM_CATALOG,
  HEALTH_ALARM_BY_BIT,
  NON_CRITICAL_STOP_MOTIVES,
  CRITICAL_STOP_MOTIVES,
  ALL_CRITICAL_STOP_MOTIVES,
  LEGACY_BOA_COMMBOARD_INVERTERS,
  MODERN_LINUX_COMMBOARD_INVERTERS,
  PILLAR_WEIGHTS,
  TIER_LABELS,
  TOTAL_STAGE_BAYS_PER_INVERTER,
  PWR_RED_BIT_HIGH_TEMP,
  PWR_RED_BIT_HIGH_VDC,
  PWR_RED_BIT_MODBUS_APC,
  // Pure functions
  buildPlantWideEventBuckets,
  filterHardwareAlarmRow,
  classifyCriticalAlarms,
  computeFleetPeerMetrics,
  computeInverterHealth,
  commboardGenerationForInverter,
  tierForRisk,
  tierLabel,
};
