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

// All 6 pure inverter hardware-fault alarm bits scored in Inverter Health
// (per official Inverter Manual AAV2013IQE01_ §19.2–§19.4):
//   0x09B4 = bits {2, 4, 5, 7, 8, 11}
//   - bit 2  (0x0004) Control Current Saturation (>=5s or live)
//   - bit 4  (0x0010) RMS Overcurrent            (>=5s or live)
//   - bit 5  (0x0020) Overtemperature (>80 °C)   (always field-inspection critical)
//   - bit 7  (0x0080) Instantaneous Overcurrent  (always field-inspection critical)
//   - bit 8  (0x0100) AC Protection Fault        (>=5s or live — covers QAC/QAUX/QM/Q4/Q2n, RVAC, FACn1-3, K1n)
//   - bit 11 (0x0800) Branch Fault               (always field-inspection critical — Power Block phase branch 1–3)
// Plus the dedicated Fatal Error lockout code (Manual §19.2 & §19.4.12):
//   - 0x7FFF (bit 16 synthetic) Fatal Error      (always field-inspection critical; NOT a comm glitch)
//
// Excluded from Inverter Health score (external DC field / comms / control noise):
//   - External DC field: bit 9 (0x0200 DC Protection), bit 10 (0x0400 Insulation/Ground),
//     bit 14 (0x4000 High DC Input Voltage >1000 Vdc) — note: multi-bit IGBT precursors
//     0x0240 and 0x0210 are still evaluated separately in criticalAlarmPatterns under IGBT.
//   - Control/comms noise: bit 3 (0x0008 Reset), bit 6 (0x0040 Hardware/ADC/Sync).
//   - Non-critical grid/ops: bit 0 (0x0001), bit 1 (0x0002), bit 12 (0x1000 Manual Shutdown),
//     bit 13 (0x2000 Configuration), bit 15 (0x8000 Panel Voltage / Low Power).
const EXTERNAL_DIAGNOSTIC_ALARM_BITS = Object.freeze([3, 6, 9, 10, 14]);
const EXTERNAL_DIAGNOSTIC_ALARM_MASK = 0x4648;
const CRITICAL_HEALTH_ALARM_MASK = 0x09B4;
const FATAL_ERROR_ALARM_VALUE = 0x7FFF;
const FATAL_ERROR_SYNTHETIC_BIT = 16;
const FATAL_ERROR_SYNTHETIC_MASK = 1 << FATAL_ERROR_SYNTHETIC_BIT; // 0x10000
// Always-counted inverter hardware trip bits (regardless of duration — INGECON fast
// hardware trips latch a stop motive and often clear the live alarm bit in <5s):
//   bit 11 (0x0800 Branch Fault), bit 7 (0x0080 Instantaneous Overcurrent),
//   bit 5 (0x0020 Overtemperature), plus 0x7FFF (Fatal Error lockout)
const FIELD_INSPECTION_ALWAYS_MASK = 0x08A0 | FATAL_ERROR_SYNTHETIC_MASK;
const HARD_FAULT_ALARM_MASK = FIELD_INSPECTION_ALWAYS_MASK;
// Sustained inverter hardware faults — require >= 5s duration (or still live un-cleared),
// excluding brief <5s control-loop blips (e.g. 1-2s 0x0004 glitches):
//   bit 2 (0x0004), bit 4 (0x0010), bit 8 (0x0100)
const MIN_LONG_DOWNTIME_SEC = 5; // 5 seconds minimum duration for non-fast-trip bits
const ARTIFACT_SUSCEPTIBLE_MASK = 0x0100; // bit 8 (AC Prot susceptible to grid/manual isolation)
const WAKEUP_INIT_BITS_MASK = 0x0000;
const MAX_PLAUSIBLE_ALARM_BITS = 8; // >8 bits simultaneously = comm reset glitch (0xFFFF)
const DEFAULT_ALARM_FLAP_SPACING_MS = 15 * 60 * 1000; // 15 min per-bit flap dedup
const PLANT_WIDE_GRID_MIN_INVERTERS = 5; // >=5 distinct inverters in +-60s = external grid event
const SOLAR_WINDOW_START_MIN = 6 * 60;       // 06:00 Asia/Manila (UTC+8)
const SOLAR_WINDOW_END_MIN   = 17 * 60 + 30; // 17:30 Asia/Manila (UTC+8)
const MANILA_OFFSET_MS       = 8 * 3600 * 1000;

/**
 * Returns true if the alarm interval [startMs, clearedMs] overlaps the plant's
 * daytime solar generation window (default 06:00–17:30 Asia/Manila), where an
 * alarm actually causes generation loss. Live alarms (clearedMs == null) always
 * return true so active faults are never hidden.
 */
function overlapsSolarWindow(startMs, clearedMs, opts = {}) {
  const s = Number(startMs);
  if (!Number.isFinite(s) || s <= 0) return true;
  if (clearedMs == null || !Number.isFinite(Number(clearedMs))) return true;
  const e = Math.max(s, Number(clearedMs));
  // Any alarm lasting >= 13h spans at least one daytime solar window
  if ((e - s) >= 13 * 3600 * 1000) return true;

  const startMin = opts.solarStartMin != null ? Number(opts.solarStartMin) : SOLAR_WINDOW_START_MIN;
  const endMin   = opts.solarEndMin   != null ? Number(opts.solarEndMin)   : SOLAR_WINDOW_END_MIN;

  const sManila = s + MANILA_OFFSET_MS;
  const eManila = e + MANILA_OFFSET_MS;
  const startDay0 = Math.floor(sManila / 86_400_000) * 86_400_000;
  const endDay0   = Math.floor(eManila / 86_400_000) * 86_400_000;
  for (let day0 = startDay0; day0 <= endDay0; day0 += 86_400_000) {
    const winStart = day0 + startMin * 60_000;
    const winEnd   = day0 + endMin   * 60_000;
    if (eManila >= winStart && sManila <= winEnd) return true;
  }
  return false;
}

const HEALTH_ALARM_CATALOG = Object.freeze([
  Object.freeze({
    bit: 2, mask: 0x0004, hex: "0004", severity: "fault",
    label: "Control Current Saturation",
    pillars: Object.freeze(["igbt"]),
    weightPerEpisode: 18, singleFloor: 20, recurringFloor: 45,
    action: "Check AC current sensor wiring, inspect back inductors, and check measuring-board connectors.",
    spare: "Measuring Board / Power Block",
  }),
  Object.freeze({
    bit: 4, mask: 0x0010, hex: "0010", severity: "fault",
    label: "RMS Overcurrent",
    pillars: Object.freeze(["igbt"]),
    weightPerEpisode: 22, singleFloor: 25, recurringFloor: 55,
    action: "Inspect AC output cabling and current sensors, calibrate inverter currents, or replace Power Block if recurring.",
    spare: "Power Block / Current Sensor",
  }),
  Object.freeze({
    bit: 5, mask: 0x0020, hex: "0020", severity: "fault",
    label: "Overtemperature (>80 °C)",
    pillars: Object.freeze(["cooling", "igbt"]),
    weightPerEpisode: 25, singleFloor: 28, recurringFloor: 60,
    action: "Check cooling fans, clean air inlets/filters and heatsinks, and verify the radiator thermal switches and NTC temperature sensor.",
    spare: "Cooling Fan / Air Filter",
  }),
  Object.freeze({
    bit: 7, mask: 0x0080, hex: "0080", severity: "fault",
    label: "Instantaneous Overcurrent",
    pillars: Object.freeze(["igbt"]),
    weightPerEpisode: 35, singleFloor: 35, recurringFloor: 70,
    action: "Isolate AC, inspect AC output cabling and Power Block current-sensor connectors, or replace Power Block if recurring.",
    spare: "Power Block",
  }),
  Object.freeze({
    bit: 8, mask: 0x0100, hex: "0100", severity: "critical",
    label: "AC Protection Fault",
    pillars: Object.freeze(["ac_switchgear"]),
    weightPerEpisode: 35, singleFloor: 35, recurringFloor: 65,
    action: "Check AC breakers (QAC/QAUX/QM/Q4/Q2n), AC surge arresters (RVAC), AC fuses (FACn1-3), and AC Contactor (K1n).",
    spare: "AC Surge Arrester / AC Phase Fuses / AC Breaker",
  }),
  Object.freeze({
    bit: 11, mask: 0x0800, hex: "0800", severity: "critical",
    label: "Branch Fault",
    pillars: Object.freeze(["igbt"]),
    weightPerEpisode: 35, singleFloor: 35, recurringFloor: 70,
    action: "Inspect the Power Block phase branches (1–3) and gate-drive connections; replace the Power Block if recurring.",
    spare: "Power Block",
  }),
]);

// Dedicated Fatal Error lockout sentinel (Manual AAV2013IQE01_ §19.2 & §19.4.12).
// 0x7FFF is a single combined lockout code (NOT a 15-bit sum of individual alarms).
const FATAL_ERROR_ALARM_SPEC = Object.freeze({
  bit: FATAL_ERROR_SYNTHETIC_BIT,
  mask: FATAL_ERROR_SYNTHETIC_MASK,
  hex: "7FFF",
  alarm_value: FATAL_ERROR_ALARM_VALUE,
  severity: "critical",
  label: "Fatal Error",
  pillars: Object.freeze(["igbt", "ac_switchgear", "cooling"]),
  weightPerEpisode: 40,
  singleFloor: 45,
  recurringFloor: 75,
  action: "Inspect Power Block phase branches, AC Contactor (K1n), cooling fans, and radiator thermal switches/NTC — Fatal Error (7FFFH) locks out until reset.",
  spare: "Power Block / AC Contactor (K1) / Cooling Fan",
});

const SCORED_ALARM_SPECS = Object.freeze([
  ...HEALTH_ALARM_CATALOG,
  FATAL_ERROR_ALARM_SPEC,
]);

const HEALTH_ALARM_BY_BIT = Object.freeze(
  Object.fromEntries(SCORED_ALARM_SPECS.map((a) => [a.bit, a])),
);

/**
 * stripManualStopMask(rawVal) → number (16-bit)
 *
 * Per Inverter Manual AAV2013IQE01_ §19.1.3 & §19.2, displayed/logged alarm codes
 * are the hexadecimal sum of active alarms. When an operator manually stops the
 * inverter (1000H, bit 12) after a prior alarm (e.g. 0200H -> 1200H, 0003H -> 1003H),
 * subtracting 1000H recovers the underlying fault code (pure 1000H -> 0).
 * Exception: 7FFFH is the dedicated Fatal Error lockout code and is preserved verbatim.
 */
function stripManualStopMask(rawVal) {
  const v = Number(rawVal) & 0xFFFF;
  if (v === FATAL_ERROR_ALARM_VALUE) return FATAL_ERROR_ALARM_VALUE;
  return v & ~0x1000;
}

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

// Non-operating / incident-isolated plant assets (preserved in 27-inverter inventory
// with empty `units: []` per topology contract). Inverter 19 is NOT yet formally
// decommissioned — it suffered a fire incident on 2026-08-07 (last log 12:10 PHT) and is
// out of service pending full inverter replacement. Only verified facts are recorded here;
// no inferred fault detail is stored.
const OUT_OF_SERVICE_INVERTERS = Object.freeze({
  19: Object.freeze({
    since_date: "2026-08-07",
    last_log_time: "2026-08-07 12:10 PHT",
    last_log_summary: null,
    reason: "Fire incident",
    status_label: "Out of Service",
    pending_decommission: true,
    recommended_action: "Replace inverter unit — fire-damaged and non-operating since 2026-08-07; do not re-energize.",
  }),
});
const DECOMMISSIONED_INVERTERS = OUT_OF_SERVICE_INVERTERS;

const TOTAL_STAGE_BAYS_PER_INVERTER = 4;
const DEFAULT_RATED_KW_PER_NODE = 249.41; // Ingeteam DIGOS Maximum Power (249,410 W Pmax clipping ceiling)
const NOMINAL_POWER_W_PER_NODE  = 226730; // Ingeteam DIGOS Nominal Power (226,730 W — AAY 01 IBB 01)
const AMBIENT_DERATE_TEMP_C     = 78;     // Ingeteam DIGOS Ambient Temperature Reduction setpoint (78 °C)
const MAX_TRIP_TEMP_C           = 80;     // Ingeteam DIGOS Max Temperature Tripping (80 °C)

// Power-reduction status bits (Modbus input register 30117 / addr 116)
const PWR_RED_BIT_LIMITED         = 0x01; // bit 0: active power limited / Pmax clipping
const PWR_RED_BIT_MODBUS_APC      = 0x02; // bit 1: Modbus/APC commanded curtailment
const PWR_RED_BIT_FREQ            = 0x04; // bit 2: over-frequency reduction
const PWR_RED_BIT_GRID_FAULT      = 0x08; // bit 3: grid-fault reduction
const PWR_RED_BIT_HIGH_VDC        = 0x10; // bit 4: high-Vdc power reduction
const PWR_RED_BIT_HIGH_TEMP       = 0x20; // bit 5: high-temperature heatsink thermal derating
const PWR_RED_BIT_PVSV            = 0x40; // bit 6: P-vs-V reduction
const PWR_RED_BIT_HIGH_TEMP_BOARD = 0x80; // bit 7: high-temp electronic/control board derating
const PWR_RED_BIT_FANS            = 0x0400; // bit 10: cooling-fan power limitation

// Whole-inverter composite weights across the 3 pure physical Hardware Subsystems (sum = 1.00).
// Node Capacity Factor (Active Nodes / 4) is applied multiplicatively:
//   Overall Health % = (Active Nodes / 4) × Hardware Subsystem Health %
// DC Field & Insulation and Control/Commboard are 0% weight (diagnostic info only in Passport).
const HARDWARE_SUBSYSTEM_KEYS = Object.freeze([
  "igbt",
  "ac_switchgear",
  "cooling",
]);

const HARDWARE_PILLAR_KEYS = Object.freeze([
  "igbt",
  "ac_switchgear",
  "cooling",
  "capacity_redundancy",
]);

const SUBSYSTEM_WEIGHTS = Object.freeze({
  igbt:          0.40,
  ac_switchgear: 0.32,
  cooling:       0.28,
});

const PILLAR_WEIGHTS = Object.freeze({
  igbt:                0.40,
  ac_switchgear:       0.32,
  cooling:             0.28,
  capacity_redundancy: 0.00, // applied multiplicatively as Node Capacity Factor (Active Nodes / 4)
  dc_insulation:       0.00,
  control_comms:       0.00,
});

const TIER_LABELS = Object.freeze({
  healthy:        "Healthy",
  watch:          "Watch",
  aging:          "Degraded",
  eol:            "Urgent",
  offline:        "Offline",
  decommissioned: "Decommissioned",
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

function getOutOfServiceInfo(inv, configuredSlaves = [], asOfMs = null) {
  const rec = OUT_OF_SERVICE_INVERTERS[Number(inv)];
  if (!rec) return null;
  // Only classify as out-of-service when zero active nodes are configured
  // (re-enabling/replacing nodes in ipconfig.json or synthetic tests resumes normal scoring).
  if (Array.isArray(configuredSlaves) && configuredSlaves.length > 0) return null;
  if (asOfMs != null && Number.isFinite(Number(asOfMs))) {
    const d = new Date(Number(asOfMs) + MANILA_OFFSET_MS);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    if (`${y}-${m}-${day}` < rec.since_date) return null;
  }
  return rec;
}
const getDecommissionedInfo = getOutOfServiceInfo;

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
  const isFatalError = low16 === FATAL_ERROR_ALARM_VALUE;
  if (!isFatalError && _popcount16(low16) > MAX_PLAUSIBLE_ALARM_BITS) {
    return { accepted: false, criticalBits: 0, skipReason: "glitch" };
  }

  const ts = Number(row?.ts || 0);
  const isLive = row?.cleared_ts == null;

  // Dedicated 0x7FFF Fatal Error lockout (Manual §19.2 & §19.4.12):
  // Never expand into bits 0..14 and never discard as a comm glitch.
  if (isFatalError) {
    if (!isLive && ts > 0 && opts.requireSolarWindow !== false) {
      if (!overlapsSolarWindow(ts, row?.cleared_ts, opts)) {
        return { accepted: false, criticalBits: 0, skipReason: "outside_solar_window" };
      }
    }
    return { accepted: true, criticalBits: FATAL_ERROR_SYNTHETIC_MASK, skipReason: null };
  }

  let effBits = low16 & CRITICAL_HEALTH_ALARM_MASK;
  if (effBits === 0) {
    return {
      accepted: false,
      criticalBits: 0,
      skipReason: (low16 & EXTERNAL_DIAGNOSTIC_ALARM_MASK) !== 0
        ? "external_dc_or_control"
        : ((low16 & NON_CRITICAL_ALARM_MASK) !== 0 ? "non_critical" : "zero"),
    };
  }

  const durSec = !isLive && Number.isFinite(Number(row.cleared_ts))
    ? Math.max(0, (Number(row.cleared_ts) - ts) / 1000)
    : Infinity;

  // Rule 0: Solar-window gate — alarms occurring strictly at night / outside solar
  // generation hours (default 06:00–17:30 Manila) cause zero generation loss and are excluded.
  if (!isLive && ts > 0 && opts.requireSolarWindow !== false) {
    if (!overlapsSolarWindow(ts, row?.cleared_ts, opts)) {
      return { accepted: false, criticalBits: 0, skipReason: "outside_solar_window" };
    }
  }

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
 * @param {boolean} [opts.collectEpisodes=false]  also return `episode_log` (one entry per counted episode)
 */
function classifyCriticalAlarms(alarmRows, opts = {}) {
  const flapSpacingMs = opts.flapSpacingMs == null
    ? DEFAULT_ALARM_FLAP_SPACING_MS
    : Math.max(0, Number(opts.flapSpacingMs) || 0);
  const cutoffMs = Number(opts.cutoffMs) || 0;
  const cutoffBySub = (opts.cutoffBySubsystem && typeof opts.cutoffBySubsystem === "object")
    ? opts.cutoffBySubsystem
    : null;
  const allSubCutoff = cutoffBySub ? (Number(cutoffBySub.all) || 0) : 0;
  const hasExplicitNow = opts.now != null && Number.isFinite(Number(opts.now));
  const nowMs = hasExplicitNow ? Number(opts.now) : null;
  const activeCutoff15d = hasExplicitNow ? (nowMs - FAULT_RECENCY_ACTIVE_DAYS * 86_400_000) : null;

  const byBit = {};
  for (const spec of SCORED_ALARM_SPECS) {
    byBit[spec.bit] = {
      bit: spec.bit,
      hex: spec.hex,
      label: spec.label,
      severity: spec.severity,
      pillars: spec.pillars,
      episodes: 0,
      episodes_15d: hasExplicitNow ? 0 : null,
      episodes_wear: hasExplicitNow ? 0 : null,
      raw_rows: 0,
      live_active: false,
      last_ts: null,
      _accepted_ts: [],
    };
  }

  let nonCriticalSkipped = 0;
  let glitchSkipped = 0;
  let artifactSkipped = 0;
  const episodeLog = opts.collectEpisodes ? [] : null;
  const skippedByReason = {
    non_critical: 0,
    external_dc_or_control: 0,
    outside_solar_window: 0,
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
        } else if (verdict.skipReason === "external_dc_or_control") {
          nonCriticalSkipped++;
          skippedByReason.external_dc_or_control++;
        } else if (verdict.skipReason && skippedByReason[verdict.skipReason] != null) {
          artifactSkipped++;
          skippedByReason[verdict.skipReason]++;
        }
        continue;
      }

      const criticalBits = verdict.criticalBits;
      for (const spec of SCORED_ALARM_SPECS) {
        if ((criticalBits & spec.mask) === 0) continue;
        if (!isLive && cutoffBySub) {
          let bitCutoff = Math.max(cutoffMs, allSubCutoff);
          if (Array.isArray(spec.pillars)) {
            for (const p of spec.pillars) {
              const pc = Number(cutoffBySub[p]) || 0;
              if (pc > bitCutoff) bitCutoff = pc;
            }
          }
          if (bitCutoff > 0 && ts < bitCutoff) continue;
        }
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
          if (hasExplicitNow) {
            if (isLive || ts >= activeCutoff15d) {
              entry.episodes_15d++;
            } else {
              entry.episodes_wear += computeFaultRecencyFactor(ts, nowMs).factor;
            }
          }
          if (episodeLog) {
            episodeLog.push({
              ts,
              node: Number(row?.unit) || 0,
              bit: spec.bit,
              hex: `${spec.hex}H`,
              label: spec.label,
              severity: spec.severity,
            });
          }
        }
      }
    }
  }

  let totalEpisodes = 0;
  let totalEpisodes15d = hasExplicitNow ? 0 : null;
  let criticalSeverityEpisodes = 0;
  let faultSeverityEpisodes = 0;
  let liveMask = 0;
  const liveLabels = [];
  const activeSpecs = [];

  for (const spec of SCORED_ALARM_SPECS) {
    const e = byBit[spec.bit];
    delete e._accepted_ts;
    if (hasExplicitNow) {
      e.episodes_wear = Math.round((e.episodes_wear || 0) * 1000) / 1000;
      totalEpisodes15d += e.episodes_15d;
    }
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
    total_episodes_15d: totalEpisodes15d,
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
    ...(episodeLog ? { episode_log: episodeLog } : {}),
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
        clippingThermalSlots: 0,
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

    // Power-reduction status bits (silent derating vs normal Pmax clipping).
    // Per Ingeteam DIGOS spec (Nominal = 226,730 W, Max/Clipping = 249,410 W, Ambient Temp Reduction = 78 °C, Trip = 80 °C):
    // When bit 5 fires while output is STILL at/above Nominal Power (>= 96% of 226.73 kW) and heatsink < 78 °C,
    // the node is merely clipping near Pmax (expected on <4-node inverters) — NOT suffering harmful derating!
    const hasBoardOrFanDerate = (pwrBits & (PWR_RED_BIT_HIGH_TEMP_BOARD | PWR_RED_BIT_FANS)) !== 0;
    let countedThermalSlot = false;
    if ((pwrBits & PWR_RED_BIT_HIGH_TEMP) !== 0) {
      const tcCheck = r.temp_c != null ? Number(r.temp_c) : NaN;
      const isClippingAboveNominal =
        Number.isFinite(pac) &&
        pac >= NOMINAL_POWER_W_PER_NODE * 0.96 &&
        (!Number.isFinite(tcCheck) || tcCheck < AMBIENT_DERATE_TEMP_C);
      if (isClippingAboveNominal) {
        a.clippingThermalSlots++;
      } else {
        a.thermalDerateSlots++;
        countedThermalSlot = true;
      }
    }
    if (hasBoardOrFanDerate && !countedThermalSlot) {
      a.thermalDerateSlots++;
    }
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
      clipping_thermal_slots: a.clippingThermalSlots,
      clipping_thermal_min: a.clippingThermalSlots * 5,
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

function _finding(severity, pillar, node, text, action, spare = null, meta = null) {
  return {
    severity,
    pillar,
    node: node || 0,
    text,
    action,
    spare,
    recency_band: meta?.recency_band || null,
    days_since: meta?.days_since ?? null,
  };
}

/**
 * computeFaultRecencyFactor(lastEventTsMs, nowMs) → { factor, band, ageDays, label }
 *
 * Time-weighted fault scoring with unreplaced-hardware wear memory:
 *   •  t <= 15 days (or live) → w(t) = 1.00 ("active") — scored at 100% weight + safety floors
 *   •  t > 15 days            → w(t) = 0.04 + 0.31 · exp(-(t - 15) / 30)
 *        (smooth exponential decay toward a 0.04 asymptotic wear floor; no harsh stale floors)
 *        - 16–30 days clean  ("monitoring"):  w(16)=0.340, w(22)=0.285, w(30)=0.228
 *        - 31–60 days clean  ("stabilizing"): w(36)=0.194, w(45)=0.154, w(60)=0.109
 *        -  >60 days clean   ("historical"):  w(90)=0.065, w(120)=0.049, w(365+)=0.040
 *
 * Unreplaced IGBTs, AC Contactors (K1), and Cooling hardware retain gentle capped wear
 * memory (≤12 pts IGBT/K1, ≤5 pts Cooling) until reset via CMS replacement (`reset_baseline=1`).
 * Structural/live metrics (missing Power Blocks, 7d Iac/Vac imbalance, 14d thermal
 * derating/peer ΔT, open NTC, live alarms) NEVER decay because they reflect right now.
 * Returns factor 1.0 ("active") when no timestamp is supplied (unit-test compatibility).
 */
const FAULT_RECENCY_ACTIVE_DAYS = 15;
const FAULT_RECENCY_MONITOR_DAYS = 30;
const FAULT_RECENCY_STABILIZE_DAYS = 60;

function computeFaultRecencyFactor(lastEventTsMs, nowMs = Date.now()) {
  const ts = Number(lastEventTsMs);
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (!Number.isFinite(ts) || ts <= 0) {
    return { factor: 1.0, band: "active", ageDays: null, label: "" };
  }
  const ageDays = Math.max(0, Math.round((now - ts) / 86_400_000));
  if (ageDays <= FAULT_RECENCY_ACTIVE_DAYS) {
    return {
      factor: 1.0,
      band: "active",
      ageDays,
      label: ageDays <= 1 ? "last 24h" : `last ${ageDays}d ago`,
    };
  }
  const decay = 0.04 + 0.31 * Math.exp(-(ageDays - FAULT_RECENCY_ACTIVE_DAYS) / 30);
  const factor = Math.round(decay * 1000) / 1000;
  if (ageDays <= FAULT_RECENCY_MONITOR_DAYS) {
    return {
      factor,
      band: "monitoring",
      ageDays,
      label: `last ${ageDays}d ago · monitoring`,
    };
  }
  if (ageDays <= FAULT_RECENCY_STABILIZE_DAYS) {
    return {
      factor,
      band: "stabilizing",
      ageDays,
      label: `${ageDays}d fault-free — stabilizing`,
    };
  }
  return {
    factor,
    band: "historical",
    ageDays,
    label: `${ageDays}d fault-free — resolved`,
  };
}

function _maxTs(...vals) {
  let mx = null;
  for (const v of vals) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0 && (mx == null || n > mx)) mx = n;
  }
  return mx;
}

function _decaySeverity(baseSev, band) {
  if (band === "active") return baseSev;
  return "info";
}

function _formatRecencyText(baseText, rec) {
  if (!rec || !rec.label) return baseText;
  if (rec.band === "historical") {
    return `Resolved: ${baseText} (${rec.ageDays}d fault-free)`;
  }
  if (rec.band === "stabilizing") {
    return `Stabilizing: ${baseText} (${rec.ageDays}d fault-free)`;
  }
  if (rec.band === "monitoring") {
    return `${baseText} (${rec.ageDays}d fault-free · monitoring)`;
  }
  return `${baseText} (${rec.label})`;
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
  const oosInfo = getOutOfServiceInfo(inv, configuredSlaves, now);
  const isOutOfService = Boolean(oosInfo);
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
  const diagnosticNotes = [];
  const igbtNodeRisks = [];
  const acNodeRisks = [];
  const coolNodeRisks = [];
  const stageSummaries = [];

  let anyOnlineStage = false;
  let onlineStageCount = 0;
  let lastParamTsMax = null;
  let totalCriticalAlarms = 0;
  let totalCriticalAlarms15d = 0;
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
        top_issue: isOutOfService
          ? `Out of service (${oosInfo.reason.toLowerCase()} — pending replacement)`
          : "Node disabled / empty",
      });
      continue;
    }

    const peer = n.peer || {};
    const alarms = n.critical_alarms || classifyCriticalAlarms(n.alarm_rows || []);
    const stops = n.stop_counts || {};
    const stopLastTs = n.stop_last_ts || stops.last_ts || {};
    const critPatterns = Array.isArray(n.critical_patterns) ? n.critical_patterns : [];

    // Compute per-fault-category recency factors (active <=15d, monitoring 16–30d, stabilizing 31–60d, historical >60d)
    const recThermal = computeFaultRecencyFactor(_maxTs(stopLastTs.thermal, alarms.by_bit[5]?.last_ts), now);
    const recFrama   = computeFaultRecencyFactor(_maxTs(stopLastTs.frama, alarms.by_bit[11]?.last_ts), now);
    const recPiAna   = computeFaultRecencyFactor(stopLastTs.pi_ana, now);
    const recIacInst = computeFaultRecencyFactor(_maxTs(alarms.by_bit[7]?.last_ts, stopLastTs.iac_inst), now);
    const recIacRms  = computeFaultRecencyFactor(_maxTs(alarms.by_bit[4]?.last_ts, stopLastTs.iac_rms), now);
    const recBit2    = computeFaultRecencyFactor(alarms.by_bit[2]?.last_ts, now);
    const recFatal   = computeFaultRecencyFactor(_maxTs(stopLastTs.error_fatal, alarms.by_bit[FATAL_ERROR_SYNTHETIC_BIT]?.last_ts), now);
    const recK1Stop  = computeFaultRecencyFactor(stopLastTs.contactor, now);
    const recK1Al    = computeFaultRecencyFactor(null, now);
    const recChatter = computeFaultRecencyFactor(n.chatter_last_ts ?? null, now);
    const recBit8    = computeFaultRecencyFactor(alarms.by_bit[8]?.last_ts, now);
    const recVar     = computeFaultRecencyFactor(stopLastTs.varistors, now);

    // Exact 15-day active counts + time-decayed >15d unreplaced-hardware wear memory
    const alarm15d = (bit, rec) => {
      const e = alarms.by_bit[bit];
      if (!e) return 0;
      if (e.episodes_15d != null) return Number(e.episodes_15d) || 0;
      return rec.band === "active" ? (Number(e.episodes) || 0) : 0;
    };
    const alarmWear = (bit, rec) => {
      const e = alarms.by_bit[bit];
      if (!e) return 0;
      if (e.episodes_wear != null) return Number(e.episodes_wear) || 0;
      return rec.band !== "active" ? (Number(e.episodes) || 0) * rec.factor : 0;
    };
    const stop15d = (key, rec) => {
      if (stops.recent_15d && stops.recent_15d[key] != null) return Number(stops.recent_15d[key]) || 0;
      return rec.band === "active" ? (Number(stops[key]) || 0) : 0;
    };
    const stopWear = (key, rec) => {
      if (stops.wear_gt15d && stops.wear_gt15d[key] != null) return Number(stops.wear_gt15d[key]) || 0;
      return rec.band !== "active" ? (Number(stops[key]) || 0) * rec.factor : 0;
    };

    const isOnline = Boolean(peer.is_online_now ?? n.is_online_now);
    if (isOnline) {
      anyOnlineStage = true;
      onlineStageCount++;
    }
    const ts = peer.last_param_ts_ms ?? n.last_param_ts_ms ?? null;
    if (ts != null && (lastParamTsMax == null || ts > lastParamTsMax)) lastParamTsMax = ts;

    // Aggregate inverter-level critical alarms (true All-Time + strict 15-day active)
    const nodeAlarms15d = alarms.total_episodes_15d != null
      ? (Number(alarms.total_episodes_15d) || 0)
      : (alarms.active_alarms || []).reduce((sum, a) => {
          const aRec = computeFaultRecencyFactor(a.last_ts, now);
          return sum + (a.live_active || aRec.band === "active" ? a.episodes : 0);
        }, 0);
    totalCriticalAlarms += alarms.total_episodes;
    totalCriticalAlarms15d += nodeAlarms15d;
    liveCriticalMask |= alarms.live_critical_mask;
    for (const lbl of alarms.live_critical_labels) liveCriticalLabels.add(`N${slave}: ${lbl}`);
    for (const a of alarms.active_alarms) {
      if (!invCriticalAlarmBreakdown[a.bit]) {
        invCriticalAlarmBreakdown[a.bit] = {
          bit: a.bit, hex: a.hex, label: a.label, severity: a.severity,
          pillars: a.pillars, episodes: 0, episodes_15d: 0, live_active: false, nodes: [],
          last_ts: null,
          action: a.action, spare: a.spare,
        };
      }
      const dst = invCriticalAlarmBreakdown[a.bit];
      const aRec = computeFaultRecencyFactor(a.last_ts, now);
      const aEp15d = a.episodes_15d != null
        ? (Number(a.episodes_15d) || 0)
        : (a.live_active || aRec.band === "active" ? a.episodes : 0);
      dst.episodes += a.episodes;
      dst.episodes_15d += aEp15d;
      if (a.live_active) dst.live_active = true;
      if (!dst.nodes.includes(slave)) dst.nodes.push(slave);
      dst.last_ts = _maxTs(dst.last_ts, a.last_ts);
    }

    // ── Pillar 1: Power Stages / IGBT (node-level) ──
    // Strict 15-day fault scoring: only faults <=15d (or live) penalize Health %; live 7d Iac imbalance & YoY drift NEVER decay.
    const imbalPct = peer.iac_imbalance_7d_pct ?? n.imbalance_pct ?? null;
    // Calibration deadband (2.5% Iac) for Whole-Inverter AHI only; igbtHealth.js keeps its standalone 1.0% floor.
    const imbalForIgbt = (typeof imbalPct === "number" && imbalPct > 2.5) ? (imbalPct - 1.5) : null;
    const bit11 = alarms.by_bit[11]?.episodes || 0; // Branch Fault (Manual §19.2: branch 1–3 of power electronics)
    const branchFaults = Math.max(Number(stops.frama || 0), bit11);
    const thermalStops15d = stop15d("thermal", recThermal);
    const bit11_15d = alarm15d(11, recFrama);
    const branchFaults15d = Math.max(stop15d("frama", recFrama), bit11_15d);
    const piAnaStops15d = stop15d("pi_ana", recPiAna);
    const baseIgbt = igbtHealth.computeHealthScore({
      thermal_count: thermalStops15d,
      frama_count:   branchFaults15d,
      pi_ana_count:  piAnaStops15d,
      imbalance_pct: imbalForIgbt,
      yoy_drift_c:   n.yoy_drift_c ?? null,
    });

    let igbtRisk = baseIgbt.score;
    const extraOvercurrentStops = Number(stops.iac_rms || 0) + Number(stops.iac_inst || 0);
    const fatalStops = Number(stops.error_fatal || 0);
    const bit16Fatal = alarms.by_bit[FATAL_ERROR_SYNTHETIC_BIT]?.episodes || 0;
    const totalFatal = Math.max(fatalStops, bit16Fatal);
    const bit2 = alarms.by_bit[2]?.episodes || 0;
    const bit4 = alarms.by_bit[4]?.episodes || 0;
    const bit7 = alarms.by_bit[7]?.episodes || 0;

    const iacInstStops15d = stop15d("iac_inst", recIacInst);
    const iacRmsStops15d = stop15d("iac_rms", recIacRms);
    const fatalStops15d = stop15d("error_fatal", recFatal);
    const bit16Fatal15d = alarm15d(FATAL_ERROR_SYNTHETIC_BIT, recFatal);
    const totalFatal15d = Math.max(fatalStops15d, bit16Fatal15d);
    const bit2_15d = alarm15d(2, recBit2);
    const bit4_15d = alarm15d(4, recIacRms);
    const bit7_15d = alarm15d(7, recIacInst);

    // Include Inverter Hardware IGBT fault alarms & stop motives (strict 15-day active counts, no All-History rate dilution)
    const igbtAlarmBoost =
      Math.min(45, bit7_15d * 20 + iacInstStops15d * 22) +
      Math.min(40, bit11_15d * 18) +
      Math.min(35, bit4_15d * 12 + iacRmsStops15d * 14) +
      Math.min(25, bit2_15d * 8);
    igbtRisk = _clamp(Math.max(igbtRisk, igbtRisk + igbtAlarmBoost * 0.45));

    // Single-factor Watch/Urgent promotion rules (live imbalance stays at 100% weight!)
    if (typeof imbalPct === "number" && imbalPct >= 5.0) {
      igbtRisk = Math.max(igbtRisk, imbalPct >= 10.0 ? 52 : 28);
      findings.push(_finding(
        imbalPct >= 10 ? "degraded" : "watch", "igbt", slave,
        `N${slave} Phase-Current Imbalance ${imbalPct.toFixed(1)}% (7d median)`,
        "Check AC phase currents for imbalance, verify current sensors, and check AC Contactor (K1) contacts.",
        "IGBT Module / Current Sensor",
      ));
    }
    if (totalFatal > 0) {
      if (totalFatal15d > 0) {
        igbtRisk = Math.max(igbtRisk, 78);
        hardVetoFloor = Math.max(hardVetoFloor, 78);
      }
      const dispCnt = bit16Fatal > 0 ? bit16Fatal : fatalStops;
      const dispRec = bit16Fatal > 0 ? computeFaultRecencyFactor(alarms.by_bit[FATAL_ERROR_SYNTHETIC_BIT]?.last_ts, now) : recFatal;
      if (bit16Fatal > 0 || dispRec.band !== "historical" || dispCnt >= 2) {
        findings.push(_finding(
          _decaySeverity("urgent", dispRec.band), "igbt", slave,
          _formatRecencyText(
            bit16Fatal > 0 ? `N${slave} Fatal Error (0x7FFF ×${dispCnt})` : `N${slave} Fatal Error Stop-Log (×${dispCnt})`,
            dispRec,
          ),
          "Inspect Power Block phase branches, AC Contactor (K1n), cooling fans, and radiator thermal switches/NTC — Fatal Error (7FFFH) locks out until reset.",
          "Power Block / AC Contactor (K1) / Cooling Fan",
          { recency_band: dispRec.band, days_since: dispRec.ageDays },
        ));
      }
    }
    if (bit7 > 0 || Number(stops.iac_inst || 0) > 0) {
      if (bit7_15d > 0 || iacInstStops15d > 0) {
        const c15 = Math.max(bit7_15d, iacInstStops15d);
        igbtRisk = Math.max(igbtRisk, c15 >= 2 ? 68 : 35);
      }
      const dispCnt = bit7 > 0 ? bit7 : Number(stops.iac_inst || 0);
      const dispRec = bit7 > 0 ? computeFaultRecencyFactor(alarms.by_bit[7]?.last_ts, now) : recIacInst;
      if (bit7 > 0 || dispRec.band !== "historical" || dispCnt >= 2) {
        findings.push(_finding(
          _decaySeverity(dispCnt >= 2 ? "degraded" : "watch", dispRec.band), "igbt", slave,
          _formatRecencyText(
            bit7 > 0 ? `N${slave} Instantaneous Overcurrent (0x0080 ×${dispCnt})` : `N${slave} Instantaneous Overcurrent Stop-Log (×${dispCnt})`,
            dispRec,
          ),
          "Isolate AC, inspect AC output cabling and Power Block current-sensor connectors, or replace Power Block if recurring.",
          "Power Block",
          { recency_band: dispRec.band, days_since: dispRec.ageDays },
        ));
      }
    }
    if (branchFaults > 0) {
      if (bit11_15d > 0) {
        igbtRisk = Math.max(igbtRisk, branchFaults15d >= 2 ? 70 : 38);
      }
      const dispCnt = bit11 > 0 ? bit11 : branchFaults;
      const dispRec = bit11 > 0 ? computeFaultRecencyFactor(alarms.by_bit[11]?.last_ts, now) : recFrama;
      if (bit11 > 0 || dispRec.band !== "historical" || dispCnt >= 2) {
        findings.push(_finding(
          _decaySeverity(dispCnt >= 3 ? "urgent" : dispCnt >= 2 ? "degraded" : "watch", dispRec.band), "igbt", slave,
          _formatRecencyText(
            bit11 > 0 ? `N${slave} Power Block Branch Fault (0x0800 ×${dispCnt})` : `N${slave} Power Block Branch Stop-Log (×${dispCnt})`,
            dispRec,
          ),
          "Inspect the Power Block phase branches (1–3) and gate-drive connections; replace the Power Block if recurring.",
          "Power Block",
          { recency_band: dispRec.band, days_since: dispRec.ageDays },
        ));
      }
    }
    if (bit4 > 0 || Number(stops.iac_rms || 0) > 0) {
      const dispCnt = bit4 > 0 ? bit4 : Number(stops.iac_rms || 0);
      const dispRec = bit4 > 0 ? computeFaultRecencyFactor(alarms.by_bit[4]?.last_ts, now) : recIacRms;
      if (bit4 > 0 || dispRec.band !== "historical" || dispCnt >= 2) {
        findings.push(_finding(
          _decaySeverity(dispCnt >= 3 ? "degraded" : "watch", dispRec.band), "igbt", slave,
          _formatRecencyText(
            bit4 > 0 ? `N${slave} RMS Overcurrent (0x0010 ×${dispCnt})` : `N${slave} RMS Overcurrent Stop-Log (×${dispCnt})`,
            dispRec,
          ),
          "Inspect AC output cabling and current sensors, calibrate inverter currents, or replace Power Block if recurring.",
          "Power Block / Current Sensor",
          { recency_band: dispRec.band, days_since: dispRec.ageDays },
        ));
      }
    }
    if (bit2 > 0) {
      findings.push(_finding(
        _decaySeverity(bit2 >= 3 ? "degraded" : "watch", recBit2.band), "igbt", slave,
        _formatRecencyText(`N${slave} Control Current Saturation (0x0004 ×${bit2})`, recBit2),
        "Check AC current sensor wiring, inspect back inductors, and check measuring-board connectors.",
        "Measuring Board / Power Block",
        { recency_band: recBit2.band, days_since: recBit2.ageDays },
      ));
    }

    // Critical multi-bit precursors (0x0240 / 0x0210 — 48h window, always active when matched)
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

    // Time-decayed unreplaced-hardware wear memory (<=12 pts; never triggers stale Watch/Degraded floors).
    // Prefer confirmed daytime alarms over raw stop logs, and exclude un-gated sub-5s PI_ANA_SAT(26) stop floods.
    const fatalWear   = bit16Fatal > 0 ? alarmWear(FATAL_ERROR_SYNTHETIC_BIT, recFatal) : stopWear("error_fatal", recFatal);
    const iacInstWear = bit7 > 0 ? alarmWear(7, recIacInst) : stopWear("iac_inst", recIacInst);
    const branchWear  = bit11 > 0 ? alarmWear(11, recFrama) : stopWear("frama", recFrama);
    const iacRmsWear  = bit4 > 0 ? alarmWear(4, recIacRms) : stopWear("iac_rms", recIacRms);
    const bit2Wear    = alarmWear(2, recBit2);
    const igbtWearRisk = Math.min(
      12,
      fatalWear * 16 + (iacInstWear + branchWear) * 11 + (iacRmsWear + bit2Wear) * 7,
    );
    igbtRisk = _clamp(igbtRisk + igbtWearRisk);

    igbtNodeRisks.push(igbtRisk);

    // ── Pillar 2: AC Switchgear & Contactors (node-level) ──
    // Strict 15-day fault scoring: K1 stops/alarms/chatter >15d score 0%; live 7d Vac/Iac imbalance & 30d Conex cycle rate stay 100%.
    // Per Manual AAV2013IQE01_ §19.2 & §19.4.4, K1n contactor faults are under 0x0100 (bit 8) & stop motive 24
    // (0x0800 bit 11 is Power Block Branch Fault, scored in Pillar 1 IGBT above).
    const vacImbalPct = peer.vac_imbalance_7d_pct ?? n.vac_imbalance_pct ?? null;
    // Calibration deadband (1.5% Vac) & avoid double-counting mild Iac (<5.0%) inside AC/K1.
    const vacForAc = (typeof vacImbalPct === "number" && vacImbalPct > 1.5) ? (vacImbalPct - 0.5) : null;
    const iacForAc = (typeof imbalPct === "number" && imbalPct >= 5.0) ? imbalPct : null;
    const rawK1Alarms = Number(n.contactor_alarm_episodes || 0);
    const rawChatter = Number(n.chatter_count || 0);
    const contactorStops15d = stop15d("contactor", recK1Stop);
    const varistorStops15d = stop15d("varistors", recVar);
    const k1Alarms15d = recK1Al.band === "active" ? rawK1Alarms : 0;
    const chatter15d = recChatter.band === "active" ? rawChatter : 0;
    const baseAc = acContactor.computeContactorScore({
      stop_count:          contactorStops15d,
      alarm_episode_count: k1Alarms15d,
      chatter_count:       chatter15d,
      vac_imbalance_pct:   vacForAc,
      iac_imbalance_pct:   iacForAc,
      cycle_rate_per_day:  n.cycle_rate_per_day ?? null,
    });

    let acRisk = baseAc.score;
    const bit8 = alarms.by_bit[8]?.episodes || 0; // AC Protection Fault (critical)
    const bit8_15d = alarm15d(8, recBit8);
    const varistorStops = Number(stops.varistors || 0);
    if (bit8 > 0) {
      if (bit8_15d > 0) {
        const acProtScore = _clamp(bit8_15d * 14);
        const bit8Floor = bit8_15d >= 3 ? 55 : 26;
        acRisk = _clamp(Math.max(acRisk + Math.min(35, bit8_15d * 12), acProtScore, bit8Floor));
      }
      findings.push(_finding(
        _decaySeverity(normRate(bit8) >= 5 ? "urgent" : normRate(bit8) >= 2 ? "degraded" : "watch", recBit8.band),
        "ac_switchgear", slave,
        _formatRecencyText(`N${slave} AC Protection Fault (0x0100 ×${bit8})`, recBit8),
        "Check AC breakers (QAC/QAUX/QM/Q4/Q2n), AC surge arresters (RVAC), AC fuses (FACn1-3), and AC Contactor (K1n).",
        "AC Surge Arrester / AC Phase Fuses / AC Breaker",
        { recency_band: recBit8.band, days_since: recBit8.ageDays },
      ));
    }
    if (varistorStops > 0) {
      if (varistorStops15d > 0) {
        acRisk = Math.max(acRisk, varistorStops15d >= 2 ? 75 : 52);
      }
      findings.push(_finding(
        _decaySeverity(varistorStops >= 2 ? "urgent" : "degraded", recVar.band), "ac_switchgear", slave,
        _formatRecencyText(`N${slave} Surge Varistor Failure (×${varistorStops})`, recVar),
        "Replace damaged AC/DC surge arresters (varistors) before turning the unit back on.",
        "AC/DC Surge Arresters (Varistors)",
        { recency_band: recVar.band, days_since: recVar.ageDays },
      ));
    }
    if (rawChatter > 0) {
      if (chatter15d > 0) {
        acRisk = Math.max(acRisk, chatter15d >= 2 ? 55 : 32);
      }
      findings.push(_finding(
        _decaySeverity(rawChatter >= 2 ? "degraded" : "watch", recChatter.band), "ac_switchgear", slave,
        _formatRecencyText(`N${slave} AC Contactor (K1) Chatter (×${rawChatter} short cycles <60 s)`, recChatter),
        "Check AC Contactor (K1) contacts and control coil power to stop rapid on/off chattering.",
        "AC Contactor (K1)",
        { recency_band: recChatter.band, days_since: recChatter.ageDays },
      ));
    }
    if (Number(stops.contactor || 0) > 0 && rawChatter === 0) {
      const k1c = Number(stops.contactor);
      findings.push(_finding(
        _decaySeverity(k1c >= 3 ? "degraded" : "watch", recK1Stop.band), "ac_switchgear", slave,
        _formatRecencyText(`N${slave} AC Contactor (K1) Trip (×${k1c})`, recK1Stop),
        "Check AC Contactor (K1) main contacts, auxiliary switch, and AC breaker mechanism.",
        "AC Contactor (K1)",
        { recency_band: recK1Stop.band, days_since: recK1Stop.ageDays },
      ));
    } else if (rawK1Alarms > 0 && rawChatter === 0) {
      findings.push(_finding(
        _decaySeverity(rawK1Alarms >= 3 ? "degraded" : "watch", recK1Al.band), "ac_switchgear", slave,
        _formatRecencyText(`N${slave} AC Contactor (K1) Fault (0x0800 ×${rawK1Alarms})`, recK1Al),
        "Isolate AC and check AC Contactor (K1) contacts, coil resistance, and auxiliary feedback switch.",
        "AC Contactor (K1)",
        { recency_band: recK1Al.band, days_since: recK1Al.ageDays },
      ));
    }
    if (typeof vacImbalPct === "number" && vacImbalPct >= 3.0) {
      acRisk = Math.max(acRisk, vacImbalPct >= 5.0 ? 52 : 28);
      findings.push(_finding(
        vacImbalPct >= 5 ? "degraded" : "watch", "ac_switchgear", slave,
        `N${slave} Phase-Voltage Imbalance ${vacImbalPct.toFixed(1)}% (under load)`,
        "Check AC Contactor (K1) contact resistance and tighten AC output terminal connections.",
        "AC Contactor (K1) / Terminal Lugs",
      ));
    }
    if (typeof n.cycle_rate_per_day === "number" && n.cycle_rate_per_day >= 5.0) {
      findings.push(_finding(
        n.cycle_rate_per_day >= 12 ? "degraded" : "watch", "ac_switchgear", slave,
        `N${slave} High AC Contactor (K1) Cycling (${n.cycle_rate_per_day.toFixed(1)} cycles/day)`,
        "Check cause of frequent start/stop cycling (grid voltage swings, curtailment, or K1 contactor coil).",
        "AC Contactor (K1)",
      ));
    }
    // Time-decayed contact/switchgear wear memory for unreplaced K1s (<=12 pts; no stale Watch/Degraded floors)
    const acWearRisk = Math.min(
      12,
      alarmWear(8, recBit8) * 11 +
      stopWear("contactor", recK1Stop) * 10 +
      stopWear("varistors", recVar) * 14 +
      (recChatter.band !== "active" ? rawChatter * recChatter.factor * 10 : 0) +
      (recK1Al.band !== "active" ? rawK1Alarms * recK1Al.factor * 10 : 0),
    );
    acRisk = _clamp(acRisk + acWearRisk);

    acNodeRisks.push(acRisk);

    // ── Pillar 3: Cooling & Thermal System (node-level, clipping-adjusted) ──
    // Fewer active stages (<4) naturally run hotter under clipping/higher DC:AC ratio,
    // so grant clipping headroom and avoid over-weighting passive temperature alone;
    // real Overtemp trips (0x0020 / stops 7,21) and sustained derating still score strongly.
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

    const clippingHeadroomC = configuredSlaves.length > 0 && configuredSlaves.length < TOTAL_STAGE_BAYS_PER_INVERTER
      ? Math.min(9.0, (TOTAL_STAGE_BAYS_PER_INVERTER - configuredSlaves.length) * 3.5 + 0.5)
      : 0;
    const adjPeerDt = peerDt != null ? Math.max(0, peerDt - clippingHeadroomC) : null;
    const adjPeerIntDt = peerIntDt != null ? Math.max(0, peerIntDt - clippingHeadroomC * 0.6) : null;

    const peerDtScore = _remap(adjPeerDt, 5.0, 20.0);              // gentle curve after clipping adjustment
    const tempIntAbsScore = _remap(tempIntP95, 64.0, 79.0);        // 80°C cabinet trip threshold
    const tempIntPeerScore = _remap(adjPeerIntDt, 5.0, 15.0);
    const tempIntScore = Math.max(tempIntAbsScore, tempIntPeerScore);
    const derateScore = _remap(derateMin, 30, 240);                // sustained derating only
    const bit5_15d = alarm15d(5, recThermal);
    const tripScore = _clamp(Math.max(thermalStops15d * 24, bit5_15d * 22));

    const hasThermalFault = (
      (thermalStops15d > 0 || bit5_15d > 0) ||
      derateMin >= 90 ||
      Boolean(peer.open_ntc_fault) ||
      (tempIntP95 != null && tempIntP95 >= 74)
    );
    let coolRisk = _clamp(
      Math.max(
        0.20 * peerDtScore + 0.15 * tempIntScore + 0.30 * derateScore + 0.35 * tripScore,
        peerDtScore * 0.42,
        derateScore * 0.75,
        tripScore * 0.85,
        tempIntScore * 0.50,
      ),
    );
    // Passive temperature readings alone (without overtemp trips / heavy derating / open NTC / >=74°C cabinet)
    // must NOT over-penalize clipping nodes with fewer stages: stay Healthy (<=22) unless extreme (>+11°C above clipping margin, capped <=32).
    if (!hasThermalFault) {
      const passiveCap = (adjPeerDt != null && adjPeerDt >= 11.0) ? 32 : 22;
      coolRisk = Math.min(coolRisk, passiveCap);
    }

    if (adjPeerDt != null && adjPeerDt >= 11.0) {
      hotHeatsinkNodes++;
      coolRisk = Math.max(coolRisk, 30);
      findings.push(_finding(
        "watch", "cooling", slave,
        `N${slave} running +${peerDt.toFixed(1)} °C hotter than peers${clippingHeadroomC > 0 ? " (well above clipping margin)" : ""}`,
        `Check N${slave} cooling fan operation and clean heatsink fins to improve cooling.`,
        "Cooling Fan / Thermal Paste",
      ));
    }
    if ((tempIntP95 != null && tempIntP95 >= 74) || (adjPeerIntDt != null && adjPeerIntDt >= 9.0)) {
      hotCabinetNodes++;
      coolRisk = Math.max(coolRisk, (tempIntP95 != null && tempIntP95 >= 75) ? 45 : 28);
    }
    if (derateMin >= 60) {
      coolRisk = Math.max(coolRisk, derateMin >= 180 ? 55 : 30);
      findings.push(_finding(
        derateMin >= 180 ? "degraded" : "watch", "cooling", slave,
        `N${slave} Thermal Power Derating (${derateMin} min in last 14d)`,
        "Clean cabinet air filters and check cooling fan airflow.",
        "Cabinet Air Filter / Cooling Fan",
      ));
    }
    if (bit5 > 0 || thermalStops > 0) {
      const dispCnt = bit5 > 0 ? bit5 : thermalStops;
      const dispRec = bit5 > 0 ? computeFaultRecencyFactor(alarms.by_bit[5]?.last_ts, now) : recThermal;
      if (bit5 > 0 || dispRec.band !== "historical" || dispCnt >= 2) {
        findings.push(_finding(
          _decaySeverity(dispCnt >= 5 ? "degraded" : "watch", dispRec.band), "cooling", slave,
          _formatRecencyText(
            bit5 > 0 ? `N${slave} Overtemperature >80 °C (0x0020 ×${dispCnt})` : `N${slave} Overtemperature Stop-Log (×${dispCnt})`,
            dispRec,
          ),
          "Check cooling fans, clean air inlets/filters and heatsinks, and verify the radiator thermal switches and NTC temperature sensor.",
          "Cooling Fan / Air Filter",
          { recency_band: dispRec.band, days_since: dispRec.ageDays },
        ));
      }
    }
    if (peer.open_ntc_fault) {
      coolRisk = Math.max(coolRisk, 35);
      findings.push(_finding(
        "watch", "cooling", slave,
        `N${slave} Heatsink Temperature Sensor Fault (open sensor)`,
        `Check N${slave} heatsink temperature sensor wiring so overheating protection stays active.`,
        "Temperature Sensor (NTC)",
      ));
    }
    // Light time-decayed thermal wear memory (<=5 pts); prefer confirmed daytime alarms over raw stop logs.
    const coolWear = bit5 > 0 ? alarmWear(5, recThermal) : stopWear("thermal", recThermal);
    const coolWearRisk = Math.min(5, coolWear * 7);
    coolRisk = _clamp(coolRisk + coolWearRisk);

    coolNodeRisks.push(coolRisk);

    // ── External DC Field & Insulation (0% scoring weight — diagnostic info only for Passport) ──
    const zmin = peer.zmin_kohm ?? null;
    if (zmin != null && (minZOhm == null || zmin < minZOhm)) minZOhm = zmin;
    const yieldPct = peer.peer_yield_pct ?? null;
    if (yieldPct != null && (worstPeerYieldPct == null || yieldPct < worstPeerYieldPct)) {
      worstPeerYieldPct = yieldPct;
    }
    const effDelta = peer.efficiency_delta_pct ?? null;

    if (Number(stops.aisl_dc || 0) > 0) {
      diagnosticNotes.push(_finding(
        "info", "dc_field", slave,
        `N${slave} External DC Insulation / Ground Fault stop (×${stops.aisl_dc}) — check PV strings/combiners`,
        "Isolate DC strings and megger-test PV cabling/combiner boxes for ground leakage.",
        null,
      ));
    } else if (zmin != null && zmin < 400) {
      diagnosticNotes.push(_finding(
        "info", "dc_field", slave,
        `N${slave} Low DC ground impedance (min Z = ${zmin} kΩ in last 14d) — external PV field moisture/leakage`,
        "Check combiner boxes & MC4 connectors for moisture ingress.",
        null,
      ));
    }
    if (Number(stops.fus_dc || 0) > 0) {
      diagnosticNotes.push(_finding(
        "info", "dc_field", slave,
        `N${slave} Blown DC Fuse (×${stops.fus_dc})`,
        "Inspect DC string fuses and combiner boxes before replacement.",
        null,
      ));
    }
    if (Number(stops.vin || 0) > 0) {
      diagnosticNotes.push(_finding(
        "info", "dc_field", slave,
        `N${slave} DC Overvoltage (×${stops.vin}) — PV string open-circuit voltage`,
        "Verify PV string Voc sizing.",
        null,
      ));
    }
    if (yieldPct != null && yieldPct < 88) {
      diagnosticNotes.push(_finding(
        "info", "dc_field", slave,
        `N${slave} Array Yield ${yieldPct.toFixed(0)}% vs peers (non-curtailed) — check shading, soiling, or string fuses`,
        "Inspect PV strings, combiner fuses, and array shading/soiling.",
        null,
      ));
    }
    if (effDelta != null && effDelta <= -3.0) {
      diagnosticNotes.push(_finding(
        "info", "dc_field", slave,
        `N${slave} Conversion Efficiency ${peer.efficiency_pct?.toFixed(1)}% (${effDelta.toFixed(1)}% vs peers)`,
        "Inspect DC/AC measurement sensor calibration.",
        null,
      ));
    }

    // Worst per-node risk across its 3 pure Inverter Hardware dimensions (IGBT, AC/K1, Cooling)
    const nodeRisk = _clamp(Math.max(igbtRisk, acRisk, coolRisk));
    const nodeTier = (peer.sample_count === 0 && alarms.total_episodes === 0 && nodeRisk === 0)
      ? "offline"
      : tierForRisk(nodeRisk);

    if (nodeTier === "watch" || nodeTier === "aging" || nodeTier === "eol") {
      atRiskCapacityKw += ratedKw;
    }

    // Pick single crisp top hardware issue for the stage matrix (preferring live/structural & <=15d active findings)
    const stageFindings = findings.filter((f) => f.node === slave);
    const sevOrder = { urgent: 3, degraded: 2, watch: 1, info: 0 };
    stageFindings.sort((a, b) => {
      const aa = a && a.severity !== "info" && (!a.recency_band || a.recency_band === "active") ? 1 : 0;
      const ba = b && b.severity !== "info" && (!b.recency_band || b.recency_band === "active") ? 1 : 0;
      if (ba !== aa) return ba - aa;
      return (sevOrder[b.severity] || 0) - (sevOrder[a.severity] || 0);
    });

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
      dc_risk: 0,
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
      critical_alarm_episodes_15d: nodeAlarms15d,
      live_critical_mask: alarms.live_critical_mask,
      top_issue: stageFindings[0]?.text || (nodeTier === "offline" ? "No recent telemetry" : "Normal operation"),
    });
  }

  // Cabinet-wide cooling insight when >= 2 stages run hot inside the same cabinet
  if (hotCabinetNodes >= 2 || (hotHeatsinkNodes >= 2 && hotCabinetNodes >= 1)) {
    findings.push(_finding(
      hotCabinetNodes >= 3 ? "degraded" : "watch", "cooling", 0,
      `Cabinet-wide thermal elevation (${Math.max(hotCabinetNodes, hotHeatsinkNodes)} nodes elevated — TempINT & TempCI)`,
      "Prioritize full cabinet air-filter replacement and exhaust fan inspection.",
      "Cabinet air filters / Exhaust fans",
    ));
  }

  // ── Aggregate Hardware Pillars 1–3 across configured nodes ──
  const igbtPillarRisk = _aggregateNodeRisks(igbtNodeRisks);
  const acPillarRisk = _aggregateNodeRisks(acNodeRisks);
  let coolPillarRisk = _aggregateNodeRisks(coolNodeRisks);
  if (hotCabinetNodes >= 2) coolPillarRisk = _clamp(Math.max(coolPillarRisk, coolPillarRisk + 10));

  // ── Control & Diagnostics Info (0% scoring weight — Passport info only) ──
  const dspStopCount = Number(control.dsp_stop_count || 0);
  const availPct = control.availability_14d_pct != null ? Number(control.availability_14d_pct) : null;
  const rtcInvalidNodes = Number(control.rtc_invalid_nodes || 0);
  const rtcDriftMaxS = control.rtc_drift_max_s != null ? Math.abs(Number(control.rtc_drift_max_s)) : null;
  const frozenCounterNodes = Number(control.frozen_counter_nodes || 0);
  const fwDriftCount = Number(control.firmware_drift_nodes || 0);
  const fwDistinctCount = Number(control.firmware_distinct_versions || 0);
  const cmdFailRatePct = control.command_fail_rate_pct != null ? Number(control.command_fail_rate_pct) : null;
  const cmdTotal = Number(control.command_total_count || 0);

  if (fwDriftCount > 0 || fwDistinctCount > 1) {
    diagnosticNotes.push(_finding(
      "info", "control_comms", 0,
      `Firmware version mismatch across nodes (${fwDistinctCount} versions / ${fwDriftCount} non-standard)`,
      "Audit firmware parity across N1–N4.",
      null,
    ));
  }
  if (dspStopCount > 0) {
    diagnosticNotes.push(_finding(
      "info", "control_comms", 0,
      `Control / DSP fault events (×${dspStopCount})`,
      "Inspect measuring-board ribbon cables and control connections.",
      null,
    ));
  }
  if (availPct != null && availPct < 92 && configuredSlaves.length > 0) {
    diagnosticNotes.push(_finding(
      "info", "control_comms", 0,
      `14-day daytime data availability: ${availPct.toFixed(1)}%`,
      "Check network link stability or unscheduled outage log.",
      null,
    ));
  }
  if (rtcInvalidNodes > 0 || frozenCounterNodes > 0) {
    diagnosticNotes.push(_finding(
      "info", "control_comms", 0,
      `Clock/Counter note (${rtcInvalidNodes} invalid RTC, ${frozenCounterNodes} frozen counter)`,
      "Sync inverter RTC if needed.",
      null,
    ));
  }
  if (cmdTotal >= 3 && cmdFailRatePct != null && cmdFailRatePct >= 20) {
    diagnosticNotes.push(_finding(
      "info", "control_comms", 0,
      `APC / Grid-control write failures (${cmdFailRatePct.toFixed(0)}% of ${cmdTotal} writes)`,
      "Verify Modbus queue health.",
      null,
    ));
  }

  // ── Node Capacity Factor (4 physical nodes — applied multiplicatively to Subsystem Health) ──
  const configuredCount = configuredSlaves.length;
  const totalBaysForAsset = TOTAL_STAGE_BAYS_PER_INVERTER;
  const missingBays = Math.max(0, TOTAL_STAGE_BAYS_PER_INVERTER - configuredCount);
  const lostCapacityKw = _round1(missingBays * ratedKw);
  const capacityFactor = configuredCount / TOTAL_STAGE_BAYS_PER_INVERTER;
  const capacityFactorPct = _round1(capacityFactor * 100);
  const capacityPillarRisk = _clamp(Math.round((missingBays / TOTAL_STAGE_BAYS_PER_INVERTER) * 100));

  // Live daytime full-inverter outage finding only when ALL configured nodes are offline while peers generate.
  // Physical Inverter Capacity (capacityPillarRisk) stays strictly linear configured_nodes / 4 at all hours,
  // preventing normal morning low-irradiance staged Power Block wake-up from causing fake capacity drops.
  if (!isOutOfService && plantGeneratingNow && configuredCount > 0 && onlineStageCount === 0) {
    findings.push(_finding(
      "urgent",
      "capacity_redundancy", 0,
      `All ${configuredCount} configured node${configuredCount > 1 ? "s" : ""} offline during daytime generation`,
      "Check AC/DC breakers, network connection, and any tripped alarms on the inverter.",
      null,
    ));
  }
  if (isOutOfService) {
    findings.push(_finding(
      "urgent",
      "capacity_redundancy", 0,
      `Out of service since ${oosInfo.since_date} — ${oosInfo.reason.toLowerCase()}; pending replacement`,
      oosInfo.recommended_action,
      "Complete Inverter Unit (Replacement)",
    ));
  } else if (missingBays > 0) {
    const pbLabel = `${missingBays} replacement Power Block${missingBays > 1 ? "s" : ""}`;
    findings.push(_finding(
      missingBays >= 3 ? "urgent" : missingBays >= 2 ? "degraded" : "watch",
      "capacity_redundancy", 0,
      `${configuredCount}/${TOTAL_STAGE_BAYS_PER_INVERTER} active nodes (${missingBays} Power Block${missingBays > 1 ? "s" : ""} missing · -${Math.round(lostCapacityKw)} kW max)`,
      `Install ${pbLabel} to restore full 4-node capacity and modular load-sharing.`,
      "Power Block (249 kW max)",
    ));
  }

  // ── Live Hardware Critical Alarm Immediate Promotion ──
  if (!isOutOfService && liveCriticalMask !== 0) {
    const hasSevereLive = (liveCriticalMask & (0x0100 | 0x0080 | 0x0020 | 0x0800 | FATAL_ERROR_SYNTHETIC_MASK)) !== 0;
    hardVetoFloor = Math.max(hardVetoFloor, hasSevereLive ? 65 : 35);
    findings.push(_finding(
      hasSevereLive ? "urgent" : "degraded", "igbt", 0,
      `LIVE CRITICAL ALARM: ${[...liveCriticalLabels].slice(0, 3).join(", ")}`,
      "Active un-cleared hardware fault right now — open Alarm Diagnostics immediately.",
      null,
    ));
  }

  // ── Option A Composite: Overall Health % = (Active Nodes / 4) × Hardware Subsystem Health % ──
  // Hardware Subsystem Health combines ONLY the 3 physical subsystems (IGBT 40%, AC K1 32%, Cooling 28%),
  // guarded by worst-subsystem dominance (72% worst + 28% 2nd worst) and live/fatal hardware fault veto floors.
  const subsysValues = isOutOfService
    ? [100, 100, 100]
    : [_round1(igbtPillarRisk), _round1(acPillarRisk), _round1(coolPillarRisk)];
  const subsysWeightedRisk =
    SUBSYSTEM_WEIGHTS.igbt          * subsysValues[0] +
    SUBSYSTEM_WEIGHTS.ac_switchgear * subsysValues[1] +
    SUBSYSTEM_WEIGHTS.cooling       * subsysValues[2];
  const sortedSubsys = [...subsysValues].sort((a, b) => b - a);
  const worstSubsysRisk = sortedSubsys[0] || 0;
  const subsysDominantRisk = worstSubsysRisk >= 25
    ? (0.72 * worstSubsysRisk + 0.28 * (sortedSubsys[1] || 0))
    : 0;
  const subsysBaseRisk = Math.max(subsysWeightedRisk, subsysDominantRisk);
  const liveVetoActive = !isOutOfService && hardVetoFloor > subsysBaseRisk;
  const subsysRisk = _clamp(Math.max(subsysBaseRisk, hardVetoFloor));
  const subsystemHealthPct = (isOutOfService || configuredCount === 0)
    ? 0
    : _round1(100 - subsysRisk);

  // Detect completely silent/unconfigured inverter (don't falsely mark Healthy!)
  const isSilent = isOutOfService || configuredCount === 0 || (!anyOnlineStage && totalCriticalAlarms === 0 && lastParamTsMax == null);

  let compositeRisk;
  let overallTier;
  let healthPct;

  if (configuredCount === 0 || isOutOfService) {
    healthPct = 0;
    compositeRisk = 100;
    overallTier = "offline";
  } else {
    healthPct = _round1(_clamp(capacityFactor * subsystemHealthPct, 0, 100));
    compositeRisk = _round1(_clamp(100 - healthPct, 0, 100));
    overallTier = isSilent && compositeRisk < 25 ? "offline" : tierForRisk(compositeRisk);
  }

  // Trend velocity vs 7 days ago
  let delta7d = null;
  let trendDir = isOutOfService ? "stable" : "new";
  const prevRisk7d = (!isOutOfService && trendIn.prev_risk_7d != null) ? Number(trendIn.prev_risk_7d) : null;
  if (!isOutOfService && prevRisk7d != null && Number.isFinite(prevRisk7d)) {
    delta7d = _round1(compositeRisk - prevRisk7d); // positive = worsening risk
    if (delta7d >= 5) trendDir = "worsening";
    else if (delta7d <= -5) trendDir = "improving";
    else trendDir = "stable";
  }

  // Sort findings by 15-day recency/structural priority first, then recency band & newest event, then severity
  const sevRank = { urgent: 3, degraded: 2, watch: 1, info: 0 };
  const bandRank = { active: 4, monitoring: 3, stabilizing: 2, historical: 1 };
  const isLiveOrActiveFinding = (f) => Boolean(f && f.severity !== "info" && (!f.recency_band || f.recency_band === "active"));
  findings.sort((a, b) => {
    const aa = isLiveOrActiveFinding(a) ? 1 : 0;
    const ba = isLiveOrActiveFinding(b) ? 1 : 0;
    if (ba !== aa) return ba - aa;
    const aBand = bandRank[a.recency_band] || (isLiveOrActiveFinding(a) ? 4 : 0);
    const bBand = bandRank[b.recency_band] || (isLiveOrActiveFinding(b) ? 4 : 0);
    if (bBand !== aBand) return bBand - aBand;
    if (a.days_since != null && b.days_since != null && aBand === bBand && aBand <= 3 && a.days_since !== b.days_since) {
      return a.days_since - b.days_since;
    }
    return (sevRank[b.severity] || 0) - (sevRank[a.severity] || 0);
  });

  // Deduplicated recommended actions + spare parts list.
  // Always surface missing-node replenishment at the top of recommendations (right after any
  // live/urgent hardware fault <=15d) and suppress stale >15d fault-free repair commands.
  const actionSeen = new Set();
  const recommendedActions = [];
  const sparesSet = new Set();
  if (isOutOfService) {
    recommendedActions.push({
      severity: "urgent",
      pillar: "capacity_redundancy",
      action: oosInfo.recommended_action,
    });
    sparesSet.add("Complete Inverter Unit (Replacement)");
  } else {
    const actionsSorted = [...findings].sort((a, b) => {
      const aa = isLiveOrActiveFinding(a) ? 1 : 0;
      const ba = isLiveOrActiveFinding(b) ? 1 : 0;
      if (ba !== aa) return ba - aa;
      const aUrg = a.severity === "urgent" ? 1 : 0;
      const bUrg = b.severity === "urgent" ? 1 : 0;
      if (aUrg !== bUrg) return bUrg - aUrg;
      const aCap = (a.pillar === "capacity_redundancy" && /Install .*Power Block|Replenish\/replace/i.test(a.action || "")) ? 1 : 0;
      const bCap = (b.pillar === "capacity_redundancy" && /Install .*Power Block|Replenish\/replace/i.test(b.action || "")) ? 1 : 0;
      if (aCap !== bCap) return bCap - aCap;
      return (sevRank[b.severity] || 0) - (sevRank[a.severity] || 0);
    });
    for (const f of actionsSorted) {
      // Only structural/live findings or active <=15d faults emit reactive troubleshooting actions & spares.
      if (!isLiveOrActiveFinding(f)) continue;
      if (f.action && !actionSeen.has(f.action)) {
        actionSeen.add(f.action);
        recommendedActions.push({ severity: f.severity, pillar: f.pillar, action: f.action });
      }
      if (f.spare) sparesSet.add(f.spare);
    }
    if (recommendedActions.length === 0) {
      const monitoringFindings = findings.filter((f) => f && f.recency_band === "monitoring");
      if (monitoringFindings.length > 0) {
        const minMonDays = monitoringFindings.reduce((acc, f) => {
          const d = f.days_since != null && Number.isFinite(Number(f.days_since)) ? Number(f.days_since) : null;
          if (d == null) return acc;
          return acc == null || d < acc ? d : acc;
        }, null);
        const parts = [];
        if (totalCriticalAlarms > 0) parts.push(`${totalCriticalAlarms} all-time`);
        if (minMonDays != null) parts.push(`last event ${minMonDays}d ago`);
        const dayHint = parts.length > 0 ? ` (${parts.join("; ")})` : "";
        recommendedActions.push({
          severity: "watch",
          pillar: monitoringFindings[0].pillar || "igbt",
          action: `0 faults in last 15 days${dayHint} — continue monitoring and verify affected nodes during next scheduled PMS.`,
        });
      }
    }
  }

  // Priority rank score strictly tracks compositeRisk (with tiny live-alarm tie-breaker
  // so tiers and Health % order are NEVER scrambled by 7d trend noise).
  const priorityScore = _round1(compositeRisk + (liveCriticalMask !== 0 ? 0.4 : 0));

  const staleMin = lastParamTsMax != null && now >= lastParamTsMax
    ? Math.floor((now - lastParamTsMax) / 60000)
    : null;

  const mkPillar = (key, label, risk, metrics, forceOffline = false) => {
    if (risk == null) {
      return {
        key,
        label,
        risk: null,
        health_pct: null,
        tier: "offline",
        tier_label: "Offline",
        findings: findings.filter((f) => f.pillar === key).slice(0, 6),
        metrics,
      };
    }
    const tierKey = forceOffline ? "offline" : tierForRisk(risk);
    return {
      key,
      label,
      risk: _round1(risk),
      health_pct: _round1(100 - risk),
      tier: tierKey,
      tier_label: forceOffline ? "Offline" : tierLabel(tierKey),
      findings: findings.filter((f) => f.pillar === key).slice(0, 6),
      metrics,
    };
  };

  return {
    inverter: inv,
    ip,
    health_pct: healthPct,
    subsystem_health_pct: subsystemHealthPct,
    capacity_factor_pct: capacityFactorPct,
    live_veto_active: liveVetoActive,
    risk_score: _round1(compositeRisk),
    tier: overallTier,
    tier_label: isOutOfService ? oosInfo.status_label : tierLabel(overallTier),
    priority_score: priorityScore,
    trend: {
      delta_7d: delta7d,
      direction: trendDir,
      prev_health_pct_7d: prevRisk7d != null ? _round1(100 - prevRisk7d) : null,
    },
    pillars: {
      igbt: mkPillar("igbt", "Power Module IGBTs", isOutOfService ? 100 : igbtPillarRisk, {
        worst_node_risk: igbtNodeRisks.length ? _round1(Math.max(...igbtNodeRisks)) : null,
        max_imbalance_pct: _round2(Math.max(0, ...stageSummaries.map((s) => s.iac_imbalance_pct || 0))) || null,
      }, isOutOfService),
      ac_switchgear: mkPillar("ac_switchgear", "AC Contactors (K1)", isOutOfService ? 100 : acPillarRisk, {
        worst_node_risk: acNodeRisks.length ? _round1(Math.max(...acNodeRisks)) : null,
        max_vac_spread_pct: _round2(Math.max(0, ...stageSummaries.map((s) => s.vac_imbalance_pct || 0))) || null,
      }, isOutOfService),
      cooling: mkPillar("cooling", "Cooling & Thermal", isOutOfService ? 100 : coolPillarRisk, {
        worst_peer_temp_delta_c: worstPeerTempDelta,
        thermal_derate_min_14d: totalThermalDerateMin,
        hot_cabinet_nodes: hotCabinetNodes,
        hot_heatsink_nodes: hotHeatsinkNodes,
      }, isOutOfService),
      capacity_redundancy: mkPillar("capacity_redundancy", "Node Capacity Factor", capacityPillarRisk, {
        configured_stages: configuredCount,
        total_bays: totalBaysForAsset,
        online_stages: onlineStageCount,
        missing_bays: missingBays,
        lost_capacity_kw: lostCapacityKw,
      }),
    },
    external_diagnostics: {
      dc_field: {
        zmin_kohm: minZOhm,
        worst_peer_yield_pct: worstPeerYieldPct,
        notes: diagnosticNotes.filter((n) => n.pillar === "dc_field").slice(0, 6),
      },
      control_comms: {
        availability_14d_pct: availPct != null ? _round1(availPct) : null,
        rtc_invalid_nodes: rtcInvalidNodes,
        frozen_counter_nodes: frozenCounterNodes,
        firmware_drift_nodes: fwDriftCount,
        command_fail_rate_pct: cmdFailRatePct != null ? _round1(cmdFailRatePct) : null,
        notes: diagnosticNotes.filter((n) => n.pillar === "control_comms").slice(0, 6),
      },
    },
    nodes: stageSummaries,
    critical_alarms: {
      total_episodes: totalCriticalAlarms,
      episodes_15d: totalCriticalAlarms15d,
      live_mask: liveCriticalMask,
      live_labels: [...liveCriticalLabels],
      breakdown: Object.values(invCriticalAlarmBreakdown)
        .map((item) => {
          const rec = computeFaultRecencyFactor(item.last_ts, now);
          return {
            ...item,
            nodes: [...item.nodes].sort((a, b) => a - b),
            days_since: rec.ageDays,
            recency_band: item.live_active ? "active" : rec.band,
          };
        })
        .sort((a, b) => b.episodes - a.episodes),
      excluded_non_critical_bits: [...NON_CRITICAL_ALARM_BITS, ...EXTERNAL_DIAGNOSTIC_ALARM_BITS].sort((a, b) => a - b),
    },
    top_findings: findings.slice(0, 10),
    recommended_actions: recommendedActions.slice(0, 8),
    future_proofing: {
      is_out_of_service: isOutOfService,
      out_of_service_since: oosInfo?.since_date || null,
      out_of_service_reason: oosInfo?.reason || null,
      out_of_service_last_log: oosInfo
        ? (oosInfo.last_log_summary ? `${oosInfo.last_log_time}: ${oosInfo.last_log_summary}` : String(oosInfo.last_log_time || ""))
        : null,
      pending_decommission: Boolean(oosInfo?.pending_decommission),
      is_decommissioned: false,
      configured_stages: configuredCount,
      total_bays: totalBaysForAsset,
      online_stages: onlineStageCount,
      lost_capacity_kw: lostCapacityKw,
      at_risk_capacity_kw: isOutOfService ? 0 : _round1(atRiskCapacityKw),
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

const HEALTH_MODEL_VERSION_CORE = "5c";
const AHI_METHODOLOGY_REFERENCE = Object.freeze({
  model_version: HEALTH_MODEL_VERSION_CORE,
  name: "Asset Health Index (AHI)",
  short_citation: "ISO 55000/55001 · CIGRE TB 761 · EPRI / UK DNO CNAIM · IEC 61724-1 · INGETEAM AAV2013IQE01_",
  standards: Object.freeze([
    Object.freeze({ code: "ISO 55000 / ISO 55001", scope: "Asset management lifecycle & risk-informed condition-based maintenance prioritization" }),
    Object.freeze({ code: "CIGRE TB 761", scope: "Condition assessment of power equipment — composite Asset Health Index, worst-component dominance guard, and irreversible cumulative wear memory for semiconductors & switching contacts" }),
    Object.freeze({ code: "EPRI / UK DNO CNAIM", scope: "Common Network Asset Indices Methodology — 0–100% AHI scale and traffic-light intervention tiers (Green >=75% 5-Yr Reliable, Yellow 50–74% Watch/Preventive, Red <50% Priority Intervention)" }),
    Object.freeze({ code: "IEC 61724-1", scope: "PV system monitoring — daytime solar-window gating (06:00–17:30 PHT), peer-relative normalization, and exclusion of external utility grid & manual-isolation events" }),
    Object.freeze({ code: "INGETEAM AAV2013IQE01_", scope: "INGECON SUN PMax OEM Manual §19.1–§19.4 — hardware alarm bitmask 0x09B4 + 0x7FFF Fatal Error, 0x1000 manual-stop subtraction, 226.73 kW nominal / 249.41 kW Pmax clipping ceiling, 78 °C derating / 80 °C trip thresholds" }),
  ]),
  formulas: Object.freeze({
    overall: "Overall AHI % = (Active Nodes / 4) × Hardware Subsystem AHI %",
    subsystem: "Hardware Subsystem AHI % = 100 − max(0.40·R_IGBT + 0.32·R_K1 + 0.28·R_Cool, [if worst ≥ 25: 0.72·R_worst + 0.28·R_2nd], R_veto)",
    time_weighting: "w(t) = 1.00 for t <= 15d (or live); w(t) = 0.04 + 0.31·exp(-(t − 15)/30) for t > 15d (unreplaced wear capped <=12 pts IGBT/K1, <=5 pts Cooling; resets automatically on logged K1 Contactor or Power Block replacement, or reset_baseline=1)",
    history_scope: "True All-Time history (hot DB + monthly archive shards; solar window 06:00–17:30 PHT)",
  }),
});

module.exports = {
  // Constants
  AHI_METHODOLOGY_REFERENCE,
  NON_CRITICAL_ALARM_BITS,
  NON_CRITICAL_ALARM_MASK,
  EXTERNAL_DIAGNOSTIC_ALARM_BITS,
  EXTERNAL_DIAGNOSTIC_ALARM_MASK,
  CRITICAL_HEALTH_ALARM_MASK,
  FATAL_ERROR_ALARM_VALUE,
  FATAL_ERROR_SYNTHETIC_BIT,
  FATAL_ERROR_SYNTHETIC_MASK,
  FIELD_INSPECTION_ALWAYS_MASK,
  MIN_LONG_DOWNTIME_SEC,
  HARD_FAULT_ALARM_MASK,
  ARTIFACT_SUSCEPTIBLE_MASK,
  HEALTH_ALARM_CATALOG,
  FATAL_ERROR_ALARM_SPEC,
  SCORED_ALARM_SPECS,
  HEALTH_ALARM_BY_BIT,
  NON_CRITICAL_STOP_MOTIVES,
  CRITICAL_STOP_MOTIVES,
  ALL_CRITICAL_STOP_MOTIVES,
  LEGACY_BOA_COMMBOARD_INVERTERS,
  MODERN_LINUX_COMMBOARD_INVERTERS,
  OUT_OF_SERVICE_INVERTERS,
  DECOMMISSIONED_INVERTERS,
  HARDWARE_SUBSYSTEM_KEYS,
  HARDWARE_PILLAR_KEYS,
  SUBSYSTEM_WEIGHTS,
  PILLAR_WEIGHTS,
  TIER_LABELS,
  TOTAL_STAGE_BAYS_PER_INVERTER,
  NOMINAL_POWER_W_PER_NODE,
  AMBIENT_DERATE_TEMP_C,
  MAX_TRIP_TEMP_C,
  PWR_RED_BIT_LIMITED,
  PWR_RED_BIT_HIGH_TEMP,
  PWR_RED_BIT_HIGH_VDC,
  PWR_RED_BIT_MODBUS_APC,
  PWR_RED_BIT_PVSV,
  PWR_RED_BIT_HIGH_TEMP_BOARD,
  PWR_RED_BIT_FANS,
  SOLAR_WINDOW_START_MIN,
  SOLAR_WINDOW_END_MIN,
  FAULT_RECENCY_ACTIVE_DAYS,
  // Pure functions
  stripManualStopMask,
  computeFaultRecencyFactor,
  overlapsSolarWindow,
  buildPlantWideEventBuckets,
  filterHardwareAlarmRow,
  classifyCriticalAlarms,
  computeFleetPeerMetrics,
  computeInverterHealth,
  commboardGenerationForInverter,
  getOutOfServiceInfo,
  getDecommissionedInfo,
  tierForRisk,
  tierLabel,
};
