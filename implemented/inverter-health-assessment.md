# Inverter Health & Future-Proofing Assessment

Living implementation record for the inverter hardware health engine (**Model v4h**), Ingeteam DIGOS parameter calibration, fault recency decay (`<=15d` active / `16–30d` monitoring / `31–60d` stabilizing / `>60d` historical), glitch-free chatter & precursor filtering, decommissioned asset handling (**INV 19 — Fire Incident `2026-08-07`**), full hot + archive-shard history utilization, separated **PMS** & **CMS** workbenches, and cross-linked 6-sheet `.xlsx` reporting across the 27-inverter INGECON SUN PMax fleet.

## 1. Objective & Scope

Provide plant engineers and operators with an accurate **pure inverter hardware** health assessment (Capacity & Node Redundancy, Power Nodes / IGBT, AC Switchgear / K1, and Clipping-Adjusted Cooling) to identify degraded (`Watch` / `Degraded` / `Urgent`) inverters for future-proofing, alongside dedicated **PMS** (official 34-item plant checklist) and **CMS** workbenches and clean, cross-linked Excel workbooks.

## 2. Architecture & Modules

| Area | Canonical File | Mirror File | Purpose |
|---|---|---|---|
| Schema & Archive Queries | `server/db.js` | `backend/services/db.js` | `inverter_health_snapshot` & `inverter_maintenance_log` tables; archive-aware `listArchiveMonthKeys()`, `queryAllAlarmsArchiveAware()`, `queryStopReasonsRangeArchiveAware()`, and `queryDailyEnergyActivityArchiveAware()` across hot DB + all `db/archive/YYYY-MM.db` shards. |
| Pure 4-Pillar Hardware Scoring Core | `server/inverterHealth.js` | `backend/services/inverterHealth.js` | 4-pillar hardware scoring (`capacity_redundancy` 34%, `igbt` 33%, `ac_switchgear` 23%, `cooling` 10%), Ingeteam DIGOS calibration (`226.73 kW` nominal / `0.917 MW ÷ 4`, `249.41 kW` peak reached under clipping, `78 °C` Ambient Temp Reduction, `80 °C` Max Temp Trip, `45 °C` Fan Activation), 16-bit alarm partition (6 hardware `0x09B4`, 5 external/control info `0x4648`, 5 non-critical `0xB003`), clipping-aware reg `30117` bit-5 exclusion, 4-band fault recency decay (`computeFaultRecencyFactor`: `<=15d` 100%, `16–30d` 60%, `31–60d` 35%, `>60d` 18%/info), decommissioned asset registry (`DECOMMISSIONED_INVERTERS` / `getDecommissionedInfo` for INV 19 fire incident `2026-08-07`), missing-node replenishment prioritization, worst-pillar dominance, hard veto floors, 7-day trend velocity. |
| Archive-Aware Aggregator, Caching & Maintenance CRUD | `server/inverterHealthService.js`, `server/acContactorHealth.js`, `server/criticalAlarmPatterns.js` | `backend/services/...` | Full hot + archive-shard merging, 5-min `_telemetryCache` + 2-min per-window `_fleetResultCache`, idempotent 730-day startup backfill (`HEALTH_MODEL_VERSION = "4h"`, `reset_baseline = 1` support & pre-incident history retention for INV 19), `0x7FFF`/`0xFFFF` glitch rejection in K1 chatter detection, `0x2000` (`0x2240` pre-dawn wake-up init) exclusion on `0x0240`, per-category stop/chatter recency timestamps, maintenance CRUD (default `"Inverter Engineer"`), and idempotent 310-row seed. |
| Cross-Linked ExcelJS `.xlsx` Exporters | `server/inverterHealthXlsx.js` | `backend/services/inverterHealthXlsx.js` | Executive 6-sheet Fleet workbook (`Fleet Overview`, `Health Summary`, `PMS History`, `CMS History`, `Alarms History`, `Downtime`) with live cross-sheet Excel formulas (`fullCalcOnLoad = true`), newest-first chronological matrices, `DECOMM` active-fleet denominator handling (`COUNTIF(...,"20*")` & `MAX(1,N-COUNTIF(...,"DECOMM"))`), zero-clip dynamic `wrapText` + row-height calculation; plus Single-Inverter Passport (4 sheets), IGBT Fleet, and AC Contactor (K1) workbooks supporting both live flat API payloads and nested fallbacks, with formula-injection neutralization. |
| REST API, Proxy & Schedulers | `server/index.js` | `backend/services/index.js` | Fleet/passport/XLSX endpoints, fleet-wide `GET /api/inverter-health/maintenance`, `POST /api/inverter-health/maintenance/batch`, `PUT /api/inverter-health/maintenance/:id`, `POST /api/inverter-health/:inverter/maintenance`, `DELETE /api/inverter-health/maintenance/:id`, binary-safe `proxyToRemote`, gateway backfill & periodic snapshot capture. |
| Dashboard UI, Separated PMS & CMS Workbenches | `public/index.html`, `public/css/style.css`, `public/js/app.js` | `frontend/public/...` | Single-line Asset Health header (5 tabs on left: `Inverter Health`, `IGBT Modules`, `AC Contactor (K1)`, `PMS`, `CMS`; controls on right), flat 27-row **Inverter Health** table (`Nodes (N1–N4)`, `IGBT`, `AC/K1`, `Cool`, `Alarms`, `Primary Issue`), Health Passport with Decommissioned status banner, `Decomm.` card badge on main Inverters grid, dedicated **PMS** workbench (official 8-section / 34-item plant checklist, Stop Reasons, Remark Codes, official Observations & Recommendations, 27-inverter × `Q1..Q4/AS/US` matrix with post-incident `DECOMM` cells & active completion denominator `26/26`, default `"Inverter Engineer"`), and dedicated **CMS** workbench (spare-part presets, baseline reset, searchable fixed-layout history). Cache-busters at `style.css?v=2.2.9` and `app.js?v=2.1.43`. |
| Historical Spare Parts & PMS Seed | `scripts/extract-pms-and-spares.js`, `server/data/maintenanceHistorySeed.json` | `backend/services/data/maintenanceHistorySeed.json` | 310 records (`90` spare parts + `4` confirmed New Power Blocks `INV 10 N1`, `INV 9 N3`, `INV 14 N3/N4` with `reset_baseline = 1` + `215` quarterly PMS `2025-Q1`–`2026-Q4` + `1` INV 19 fire-incident decommissioning record `decomm:inv19:fire` dated `2026-08-07`). |

## 3. Pure Hardware Scoring Policy (Model v4h)

- **Scored Hardware Alarm Bits (`0x09B4` — 6 bits):**
  `0x0004` Current Control Fault, `0x0010` RMS Overcurrent, `0x0020` Overtemperature (`>80 °C`), `0x0080` Instantaneous Overcurrent, `0x0100` AC Protection Fault, `0x0800` Contactor Fault (K1). Multi-bit `0x0240`/`0x0210` IGBT precursors remain scored under `igbt`.
- **External DC Field & Control/Comms Info Bits (`0x4648` — 5 bits, `0%` weight):**
  `0x0008`, `0x0040`, `0x0200`, `0x0400`, `0x4000` (surfaced in Passport `External DC Field & Comms Info` only).
- **Excluded Non-Critical Bits (`0xB003` — 5 bits):** `0x0001`, `0x0002`, `0x1000`, `0x2000`, `0x8000`.
- **4 Hardware Pillars & Weights:**
  1. **Capacity & Node Redundancy** (`0.34`): `4/4` = 0, `3/4` = 38, `2/4` = 68, `1/4` = 85, `0/4` = 100. Incomplete-node inverters automatically prioritize `Replenish/replace missing Power Block node(s)` at the top of `recommended_actions` (behind any `urgent` fault).
  2. **Power Nodes (IGBT)** (`0.33`): FRAMA / overcurrent alarms & stops, phase-current imbalance, YoY drift, `0x0240`/`0x0210` precursors.
  3. **AC Switchgear (K1/Q4)** (`0.23`): K1 stops/chatter, AC protection/contactor faults, Vac imbalance, Conex lifetime cycle rate.
  4. **Cooling & Thermal** (`0.10`): Calibrated to Ingeteam DIGOS (`Plantilla Parámetros_DIGOS`): normal Pmax clipping (`pac >= 226.73 kW × 0.96 = 217.66 kW` and `temp_c < 78 °C`) is excluded from harmful `thermal_derate_min` and tracked as `clipping_thermal_min` with zero penalty.
- **New Power Block Fresh Baseline:** `INV 10 N1`, `INV 9 N3`, `INV 14 N3`, and `INV 14 N4` receive `subsystem = "all", reset_baseline = 1`; both live scoring and `backfillInverterHealthHistory()` honor `reset_baseline = 1` cutoffs on/after `performed_at_ms`.
- **Fault Recency Decay & Glitch Filtering:**
  - `criticalAlarmPatterns.js` excludes bit 13 (`0x2000`) from `DC_SUBSTRATE_BREACH` (`0x0240`) so routine `0x2240` pre-dawn sunrise wake-up init never triggers false precursor warnings.
  - `acContactorHealth.js` and `inverterHealthService.js` reject `>8`-bit Modbus glitches (`0x7FFF`/`0xFFFF`) and non-solar-window blips from K1 chatter/episode counts.
  - Discrete past fault counts (alarms, stop reasons, K1 chatter) decay via `computeFaultRecencyFactor(lastEventTsMs, now)`: `0–15d` = `1.00×` (`active`), `16–30d` = `0.60×` (`monitoring`), `31–60d` = `0.35×` (`stabilizing`), `>60d` = `0.18×` (`historical`, downgraded to `info` severity so resolved old faults never override active capacity or live telemetry findings). Structural missing nodes, live telemetry (`Iac%`, `Vac%`, peer ΔT, true thermal derating, open NTC, cycle rate), and uncleared live alarms never decay (`1.00×`).

- **Decommissioned Asset Policy (Inverter 19 — Fire Incident `2026-08-07`):**
  - Preserves all 27 inverter records in `ipconfig.json` (`units: []` for INV 19) and retains all pre-incident (`< 2026-08-07`) telemetry, alarms, PMS (`2025-Q1`–`2026-Q3`), and CMS records.
  - When `configured_slaves` is empty on/after `2026-08-07`, INV 19 is classified as `decommissioned` (`health_pct: null`, `total_bays: 0`, `lost_capacity_kw: 0`, `decommissioned_capacity_kw: 997.6 kW`), excluded from active fleet averages, recoverable missing-node capacity (`94/104` active bays = `-2.49 MW`), and post-incident PMS completion denominators (`2026-Q4` = `26/26 = 100%`), with zero Power Block replenishment suggestions.
  - Safety guard: if nodes are ever re-enabled in `ipconfig.json`, normal scoring resumes automatically.

## 4. Cross-Linked 6-Sheet All-Time Fleet `.xlsx` Structure

All 5 historical sheets display **Newest at Top → Oldest at Bottom** with Dates/Periods down Column A and `Inv. #1`..`Inv. #27` across Columns B..AB, live-linked via Excel formulas (`wb.calcProperties.fullCalcOnLoad = true`) and dynamic wrapped row heights so zero cells clip:
1. **`Fleet Overview`**: 2-row live KPI cards (`COUNTIF`, `AVERAGE`, `SUM`), color/trend legend, grouped super-headers, 27-row urgency-ranked scorecard (`N1`–`N4`, `IGBT`, `AC/K1`, `Cooling`, live-linked `HW Alarms`, `Downtime`, `Last PMS`, `CMS`, wrapped `Primary Issue` & `Recommended Action`), and Fleet Totals footer.
2. **`Health Summary`**: 6-level color legend, `RANKING` (`1` = healthiest → `27` = needs most attention), live-linked `Latest Health`, `Status Tier`, `Active Nodes`, and newest-first daily matrix + `Fleet Avg`.
3. **`PMS History`**: `Total PMS` (`COUNTIF`), `Latest PMS`, and newest-first `YYYY-Q1..Q4/AS/US` matrix + `Fleet %`.
4. **`CMS History`**: `Total CMS`, `Latest CMS`, and newest-first non-empty CMS/spare-part dates with dynamic wrapped heights.
5. **`Alarms History`**: `Ranking`, `Total Critical Alarms`, `HW Degrading (Raw)`, `HW Alarms (Scored)` (referenced by `Fleet Overview`), and newest-first non-empty `>= 5s` solar-window alarm dates (red bold = HW degrading, gray = gen-loss only).
6. **`Downtime`**: `Ranking`, `Total DT (Mins)` (`SUM`), `Total DT (Hrs)`, and newest-first non-empty simultaneous all-configured-nodes solar-window downtime dates + `Daily Total`.

## 5. Verification Evidence

- **Syntax & Mirror Parity:** `node --check` passed on all modified JS files (`server/`, `backend/services/`, `public/js/`, `frontend/public/js/`); byte-for-byte mirror parity verified for `db.js`, `inverterHealth.js`, `inverterHealthService.js`, `inverterHealthXlsx.js`, `index.html`, `style.css`, and `app.js`.
- **Automated Tests:**
  - `server/tests/inverterHealthCore.test.js`: **19/19 passed** (6/5/5 alarm partition, Ingeteam DIGOS clipping exclusion, 4-band recency decay, decommissioned INV 19 guard, capacity weighting & missing-node action priority, hard veto floors, trend velocity).
  - `server/tests/inverterHealthService.test.js`: **11/11 passed** (archive merging, reset-baseline-aware 730d backfill, 6-sheet Fleet XLSX cross-sheet coincidence + wrapText/height validation + INV 19 DECOMM PMS/Health Summary assertions, flat & nested IGBT/Contactor XLSX validation, simultaneous downtime sweep-line, PMS/CMS CRUD, idempotent 310-row seed, serial verification).
  - Full Node smoke suite (`node scripts/smoke-all.js --skip-python --no-rebuild`): **123/123 passed**.
- **Live `adsi-server` Verification:** Verified all 4 systemd services (`inverter-server`, `inverter-engine`, `inverter-forecast`, `inverter-go2rtc`) active, zero startup stalls / zero PAC gap clips, cached `/api/inverter-health/fleet` in `~9 ms`, and all 4 live `.xlsx` endpoints (`fleet.xlsx`, `passport.xlsx`, `igbt/fleet.xlsx`, `contactor/fleet.xlsx`) with **0 clipped cells, 0 formula errors, and 190/190 cross-sheet formula matches**.
