# Inverter Health & Future-Proofing Assessment

Living implementation record for the inverter hardware health engine (Model v4b), full hot + archive-shard history utilization, PMS & CMS management workbench, and 5-sheet `.xlsx` reporting across the 27-inverter INGECON SUN PMax fleet.

## 1. Objective & Scope

Provide plant engineers and operators with an accurate **pure inverter hardware** health assessment (IGBT stages, AC switchgear/K1, clipping-adjusted cooling, and stage capacity/redundancy) to identify degraded ("Watch" / "Degraded" / "Urgent") inverters for future-proofing, alongside interactive PMS & CMS logging and a tidy 5-sheet Excel export.

## 2. Architecture & Modules

| Area | Canonical File | Mirror File | Purpose |
|---|---|---|---|
| Schema & Archive Queries | `server/db.js` | `backend/services/db.js` | `inverter_health_snapshot` & `inverter_maintenance_log` tables; archive-aware `listArchiveMonthKeys()`, `queryAllAlarmsArchiveAware()`, `queryStopReasonsRangeArchiveAware()`, and `queryDailyEnergyActivityArchiveAware()` across hot DB + all `db/archive/YYYY-MM.db` shards. |
| Pure 4-Pillar Hardware Scoring Core | `server/inverterHealth.js` | `backend/services/inverterHealth.js` | 4-pillar hardware scoring (`igbt`, `ac_switchgear`, `cooling`, `capacity_redundancy`), 16-bit alarm partition (6 hardware `0x09B4`, 5 external/control info `0x4648`, 5 non-critical `0xB003`), clipping-adjusted cooling headroom for `<4`-node inverters, `0%`-weight `external_diagnostics` (DC field & comms info), worst-pillar dominance, hard veto floors, 7-day trend velocity. |
| Archive-Aware Aggregator & Maintenance CRUD | `server/inverterHealthService.js` | `backend/services/inverterHealthService.js` | Full hot + archive-shard merging (`alarms`, `inverter_stop_reasons`, `energy_5min`, `readings`, `daily_report`, `inverter_5min_param`, lifetime `inverter_stop_histogram`), 730-day startup backfill (`HEALTH_MODEL_VERSION = "4b"`), 5-sheet export data matrices, maintenance CRUD (`addMaintenanceLog`, `addMaintenanceBatch`, `updateMaintenanceLog`, `deleteMaintenanceLog`) with `performed_date` support, and idempotent 309-row seed with `reset_baseline = 1` on the 4 confirmed new Power Blocks. |
| 5-Sheet ExcelJS `.xlsx` Exporters | `server/inverterHealthXlsx.js` | `backend/services/inverterHealthXlsx.js` | Clean 5-sheet all-time Fleet workbook (`Health Summary`, `PMS History`, `CMS History`, `Alarms History`, `Downtime`) with dates/periods down Column A × `Inv. #1`..`Inv. #27` across Columns B..AB; Single-Inverter Passport, IGBT Fleet, and AC Contactor (K1) workbooks with formula-injection neutralization. |
| REST API, Proxy & Schedulers | `server/index.js` | `backend/services/index.js` | Fleet/passport/XLSX endpoints, fleet-wide `GET /api/inverter-health/maintenance`, `POST /api/inverter-health/maintenance/batch`, `PUT /api/inverter-health/maintenance/:id`, `POST /api/inverter-health/:inverter/maintenance`, `DELETE /api/inverter-health/maintenance/:id`, binary-safe `proxyToRemote`, gateway backfill & periodic snapshot capture. |
| Dashboard UI & PMS/CMS Workbench | `public/index.html`, `public/css/style.css`, `public/js/app.js` | `frontend/public/...` | Flat 27-row **Inverter Health** table (`IGBT`, `AC/K1`, `Cool`, `Alarms`, `Primary Issue`), Health Passport (4 hardware pillars + separate `0%`-weight External DC Field & Comms Info + upgraded inline PMS/CMS form with date picker & delete), and dedicated **`PMS & CMS`** tab (multi-inverter batch PMS logger, CMS/spare-part preset logger, inline Edit/Delete, searchable History table, and clickable 27-inverter × `Q1..Q4/AS/US` PMS Matrix). Cache-busters bumped to `style.css?v=2.2.5` and `app.js?v=2.1.38`. |
| Historical Spare Parts & PMS Seed | `scripts/extract-pms-and-spares.js`, `server/data/maintenanceHistorySeed.json` | `backend/services/data/maintenanceHistorySeed.json` | 309 records (`90` spare parts + `4` confirmed New Power Blocks `INV 10 N1`, `INV 9 N3`, `INV 14 N3/N4` with `reset_baseline = 1` + `215` quarterly PMS `2025-Q1`–`2026-Q4`). |

## 3. Pure Hardware Alarm & Pillar Policy (Model v4b)

- **Scored Hardware Alarm Bits (`0x09B4` — 6 bits):**
  `0x0004` Current Control Fault, `0x0010` RMS Overcurrent, `0x0020` Overtemperature (`>80 °C`), `0x0080` Instantaneous Overcurrent, `0x0100` AC Protection Fault, `0x0800` Contactor Fault (K1 — always field-inspection critical). Multi-bit `0x0240`/`0x0210` IGBT precursors remain scored under `igbt`.
- **External DC Field & Control/Comms Info Bits (`0x4648` — 5 bits, `0%` weight):**
  `0x0008` DSP Watchdog Reset, `0x0040` ADC/Sync Error, `0x0200` DC Protection Fault, `0x0400` Insulation/Ground Fault, `0x4000` DC Overvoltage (`>1000 Vdc`). Surfaced in Passport `External DC Field & Comms Info` only.
- **Excluded Non-Critical Bits (`0xB003` — 5 bits):** `0x0001`, `0x0002`, `0x1000`, `0x2000`, `0x8000`.
- **4 Hardware Pillars:**
  1. **Power Stages (IGBT)** (`0.35`)
  2. **Capacity & Redundancy** (`0.28`)
  3. **AC Switchgear (K1/Q4)** (`0.25`)
  4. **Cooling & Thermal** (`0.12`, clipping-adjusted: grants up to `4.0–9.0 °C` headroom for `<4`-node clipping inverters and caps passive temperature without Overtemp trips/heavy derating at Healthy `<= 22` unless extreme).
- **New Power Block Fresh Baseline:** `INV 10 N1`, `INV 9 N3`, `INV 14 N3`, and `INV 14 N4` automatically receive `subsystem = "all", reset_baseline = 1` on startup seeding so pre-replacement faults are excluded from their post-install score while preserving raw archive history.

## 4. 5-Sheet All-Time Fleet `.xlsx` Structure

All 5 sheets orient Dates/Periods vertically down Column A and `Inv. #1`..`Inv. #27` horizontally across Columns B..AB:
1. **`Health Summary`**: 6-level color legend, `RANKING` (`1` = healthiest → `27` = needs most attention), `Latest Health`, `Active Stages`, and chronological daily tier/health matrix covering all hot + archived dates.
2. **`PMS History`**: `Total PMS` row + `YYYY-Q1..Q4`, `YYYY-AS`, `YYYY-US` rows listing exact completion dates (`YYYY-MM-DD`).
3. **`CMS History`**: `Total CMS` row + chronological corrective maintenance / spare-part / Power Block swap dates with bulleted descriptions (or `"None"`).
4. **`Alarms History`**: `Ranking` (`1` = most alarms), `Total Alarms (>=5s)`, `Total Critical Alarms`, and chronological daily rows listing `>= 5s` alarm hex codes in occurrence order (red bold font for inverter-degrading hardware alarms; green/yellow/orange/red count fill).
5. **`Downtime`**: `Ranking` (`1` = most downtime), `Total DT in Mins.`, and chronological daily rows populated only on days with simultaneous all-configured-stages solar-window (`06:00–17:30` PHT) alarm downtime (including `1000H` manual stop, excluding pure `8000H` night sleep).

## 5. Verification Evidence

- **Syntax & Mirror Parity:** `node --check` passed on all modified JS files (`server/`, `backend/services/`, `public/js/`, `frontend/public/js/`); byte-for-byte mirror parity verified for `db.js`, `inverterHealth.js`, `inverterHealthService.js`, `inverterHealthXlsx.js`, `index.html`, `style.css`, and `app.js`.
- **Automated Tests:**
  - `server/tests/inverterHealthCore.test.js`: **16/16 passed** (6/5/5 16-bit partition, external DC/comms 0%-weight isolation, clipping headroom on `<4`-node inverters, hard veto floors, rate normalization, trend velocity).
  - `server/tests/inverterHealthService.test.js`: **9/9 passed** (archive shard merging without date clipping, 730d backfill, 5-sheet Fleet XLSX round-trip & formula neutralization, simultaneous downtime sweep-line, batch PMS + update/delete CRUD, idempotent 309-row seed with `reset_baseline = 1` on the 4 new Power Blocks, `old -> newer` serial verification).
  - Full Node smoke suite (`node scripts/smoke-all.js --skip-python --no-rebuild`): **123/123 passed**.
