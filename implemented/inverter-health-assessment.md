# Whole-Inverter Health & Future-Proofing Assessment

Living implementation record for the comprehensive whole-inverter health engine, archive-aware history utilization, maintenance baseline ledger, UI passport/badges, and multi-sheet `.xlsx` reporting across the 27-inverter INGECON SUN PMax fleet.

## 1. Objective & Scope

Provide plant engineers and operators with an immediate, whole-inverter health view (covering all 4 power stages `N1`–`N4` **plus** cabinet cooling, AC switchgear/K1, DC field/insulation, control/DSP/commboard reliability, and stage capacity/redundancy) to identify degraded ("Watch" / "Degraded" / "Urgent") inverters for future-proofing and spare-parts capital planning.

## 2. Architecture & Modules

| Area | Canonical File | Mirror File | Purpose |
|---|---|---|---|
| Schema & Archive Queries | `server/db.js` | `backend/services/db.js` | Added `inverter_health_snapshot` & `inverter_maintenance_log` tables; added `listArchiveMonthKeys()`, `queryAllAlarmsArchiveAware()`, `queryStopReasonsRangeArchiveAware()`. |
| Pure 6-Pillar Scoring Core | `server/inverterHealth.js` | `backend/services/inverterHealth.js` | Deterministic 6-pillar scoring, complete 16-bit alarm partition, 31-code stop-reason partition, Day-1 peer-relative telemetry analytics, worst-pillar dominance, hard veto floors, legacy 2014 Boa/RTOS commboard tracking, 7-day trend velocity. |
| Archive-Aware Aggregator & Backfill | `server/inverterHealthService.js` | `backend/services/inverterHealthService.js` | Date-indexed bulk loader (`idx_p5m_date`), hot + monthly archive shard merging, lifetime NVRAM `inverter_stop_histogram`, full `daily_report` availability/energy history, idempotent startup backfill (up to 180d), periodic snapshot writer/pruner, maintenance ledger & baseline reset, CSV exporter. |
| Styled ExcelJS `.xlsx` Exporters | `server/inverterHealthXlsx.js` | `backend/services/inverterHealthXlsx.js` | Multi-sheet styled `.xlsx` generators with formula-injection neutralization: Fleet (7 sheets), Single-Inverter Passport (5 sheets), IGBT Fleet, and AC Contactor (K1) Fleet. |
| REST API, Proxy & Schedulers | `server/index.js` | `backend/services/index.js` | Whole-inverter & `.xlsx` endpoints, binary-safe `proxyToRemote` (for Remote Client `.xlsx` downloads), 7-day rolling under-load imbalance fallback + offline-node quality flags on IGBT/Contactor endpoints, gateway-only backfill (45s post-boot), 30-min snapshot capture, 6-hour pruner. |
| Dashboard UI & Export Controls | `public/index.html`, `public/css/style.css`, `public/js/app.js` | `frontend/public/...` | Default **Whole Inverter** Asset Health tab (`Whole Inverter` \| `IGBT Modules` \| `AC Contactor (K1)`), window (`30d`/`90d`/`180d`/`365d`/`All History`) & sort controls, Plant KPI Strip, 27-inverter ranked grid, full Passport drilldown (Chart.js trend, 6-pillar bars, 4-stage matrix, critical alarms, recommended actions/spares, maintenance form with `.chk-inline` baseline reset, Passport `.xlsx`), Export page `.xlsx` controls, main `Inverters` page clickable degradation pills + `"Degraded / Watch Only"` filter, fixed tier-filter toggles. Cache-busters bumped to `style.css?v=2.2.2` and `app.js?v=2.1.31`. |

## 3. Comprehensive Alarm & Stop-Reason Policy

- **Included Critical & Hardware-Fault Alarm Bits (`0x4FFC` — 11 bits):**
  `0x0004` Current Control Fault, `0x0008` DSP Watchdog Reset, `0x0010` RMS Overcurrent, `0x0020` Overtemperature (`>80 °C`), `0x0040` ADC/Sync Error, `0x0080` Instantaneous Overcurrent, `0x0100` AC Protection Fault, `0x0200` DC Protection Fault, `0x0400` Insulation/Ground Fault, `0x0800` Contactor Fault (K1), `0x4000` DC Overvoltage (`>1000 Vdc`).
- **Explicitly Excluded Non-Critical Alarm Bits (`0xB003` — 5 bits):**
  `0x0001` Frequency Alarm (external grid), `0x0002` Voltage Alarm (external grid), `0x1000` Manual Shutdown (info/operator), `0x2000` Configuration Change (info), `0x8000` DC Undervoltage / Low Power (normal sunrise/sunset/cloud irradiance).
- **Noise, Glitch & Field Operational Artifact Protection (Model v2):**
  - Frames with `popcount16(alarm_value) > 8` (e.g., `0xFFFF` comm reset glitch) are discarded; per-bit 15-minute flap deduplication collapses burst repeats into distinct episodes; live un-cleared critical alarms (`cleared_ts IS NULL`) bypass cutoffs and artifact filters.
  - **External grid-coupled AC Protection (`0x0101`/`0x0102`/`0x0103`/`0x1103`)**: bit 8 paired with grid Freq/Vac (`0x0001`/`0x0002`) is stripped as an external grid follow-on (per `server/alarms.js`).
  - **Operator manual-shutdown breaker isolation (`0x1100`/`0x1200`/`0x1008`/`0x1040`)**: `0x1000` paired only with isolation/boot bits (and zero hard-fault bits) is excluded as intentional maintenance/E-stop opening.
  - **Sunrise/sunset/midnight DSP wake-up & sleep transients (`0x2240`, off-sun `< 06:30` / `>= 17:00` Manila `< 30s` cleared boot blips, off-sun standalone `0x0040`)**: excluded so daily solar startup/shutdown never masks real daytime hardware faults.
  - **Plant-wide simultaneous grid trips**: `buildPlantWideEventBuckets` flags 60-second buckets where `>= 5` distinct inverters simultaneously trigger non-hard-fault bits so utility/feeder trips do not penalize individual inverters.
  - **Hard-fault guarantee**: `0x0004`, `0x0010`, `0x0020`, `0x0080`, `0x0400`, `0x0800`, `0x4000` and live un-cleared alarms are **never** excluded by wake-up, manual-stop, or plant-wide rules.
  - **Long-window rate normalization (`> 90` days)**: `180d`, `365d`, and `All History` normalize scoring rates to a 90-day equivalent so chronic vs. occasional inverters stay clearly separated while full raw historical episode counts are preserved in the UI and `.xlsx` reports.
  - **Automatic one-time snapshot calibration rebuild**: `backfillInverterHealthHistory` tracks `inverter_health_model_version` (`"2"`) in `settings` and rebuilds historical snapshots once when calibration advances.
- **Stop-Reason Motives (`0..30`):** All 22 hardware-fault motives are mapped across pillars; all 9 normal/grid/informational motives (`0, 2, 3, 9, 10, 11, 12, 15, 19`) are excluded.

## 4. Six Physical Pillars & Scoring Rules

1. **Power Stages (IGBT)** (`0.26`): FRAMA / thermal / PI-sat / overcurrent / fatal stops, IGBT critical alarms, 7-day rolling under-load `Iac` imbalance, YoY thermal drift, and `0x0240`/`0x0210` forensic precursors.
2. **AC Switchgear (K1/Q4)** (`0.18`): Contactor stops, bit-11 episodes & chatter, AC Protection (`0x0100`) & varistor stops, 7-day rolling under-load `Vac` spread, and 30-day K1 mechanical cycle rate (`Conex`).
3. **Cooling & Thermal** (`0.18`): Day-1 peer-relative heatsink $\Delta T$ (`TempCI` vs fleet slot median, cancelling ambient without a weather sensor), cabinet `TempINT` p95/max & peer $\Delta T$, silent thermal derating (`reg 30117` bit 5), open-NTC (`-14 °C` sentinel) detection, and cabinet-wide multi-stage heat elevation.
4. **DC Field & Insulation** (`0.16`): `Zpos`/`Zneg` minimum ground impedance, `VpvP`/`VpvN` symmetry, Insulation/DC Protection/DC Overvoltage alarms & stops, non-curtailed peer-normalized power yield % (APC-curtailed `bit 1` slots excluded), and DC→AC conversion efficiency.
5. **Control & Commboard** (`0.10`): DSP watchdog/ADC/SPI faults, 14-day & window `daily_report` availability, RTC drift/validity, frozen counters, firmware version parity, APC/grid-control verification failure rate, and Legacy 2014 Boa/RTOS commboard obsolescence tracking (`INV 1,3,4,5,6,7,12,15,20,21,22,23,27` — flagged as `info` future-proofing without false Watch/Urgent promotion).
6. **Capacity & Redundancy** (`0.12`): Active stages out of 4 physical bays, lost nameplate kW (`249.41 kW`/stage), and live daytime outages.

- **Worst-Pillar-Dominant Aggregation:** Composite risk uses `max(weightedRisk, 0.72 * worstPillar + 0.28 * secondWorst + breadthBonus, hardVetoFloor)` so a single dying stage or live critical fault is never averaged away. Displays both intuitive `health_pct` (`100%` = Healthy → `0%` = Critical) and `risk_score` (`0` → `100`).
- **Tiers:** `Healthy` (`risk < 25`), `Watch` (`25–49.9`), `Degraded` (`50–74.9`), `Urgent` (`>= 75`), `Offline` (unconfigured or completely silent without telemetry/alarms — never falsely shown as Healthy).

## 5. History Utilization & Maintenance Ledger

- **Archive-Aware History:** `queryAllAlarmsArchiveAware` and `queryStopReasonsRangeArchiveAware` seamlessly merge hot `adsi.db` with every monthly archive shard in `db/archive/YYYY-MM.db`. Window selector supports `30`, `90`, `180`, `365` days, and **`All History`** (`days=all`).
- **Startup Backfill:** Gateway runs idempotent `backfillInverterHealthHistory` 45s after boot (daily resolution for recent 30d, weekly back to 180d) from existing `daily_report`, `inverter_5min_param`, archive-aware `alarms`, and stop reasons.
- **Maintenance Log & Baseline Reset:** Operators/engineers can log interventions (e.g., IGBT swap, filter cleaning, K1 replacement) with optional `reset_baseline = 1`, which shifts the scoring window cutoff forward without deleting any raw historical alarm/stop records.

## 6. REST Endpoints & `.xlsx` Workbooks

- `GET /api/inverter-health/fleet?days=90|all` — Ranked 27-inverter assessment + plant KPIs + history coverage + alarm policy.
- `GET /api/inverter-health/fleet.xlsx?days=all` — 7-sheet Excel workbook (`Executive Summary`, `All Stages (N1-N4)`, `Critical Alarms`, `Critical Stop Reasons`, `Thermal & DC Analytics`, `Control, FW & Capacity`, `Maintenance & Action Plan` + spares tally).
- `GET /api/inverter-health/fleet.csv?days=all` — Flat CSV capital-planning export.
- `GET /api/inverter-health/:inverter?days=90|all` — Full single-inverter Health Passport (6 pillars, 4 stages, trend history, maintenance log, critical alarms & stops).
- `GET /api/inverter-health/:inverter/passport.xlsx?days=all` — 5-sheet single-inverter Passport Excel workbook.
- `GET /api/inverter-health/:inverter/maintenance`, `POST /api/inverter-health/:inverter/maintenance` (audit-logged), `DELETE /api/inverter-health/maintenance/:id` (dev/control auth).
- `GET /api/igbt/fleet.xlsx?days=90`, `GET /api/contactor/fleet.xlsx?days=90` — Styled `.xlsx` workbooks for IGBT and AC Contactor (K1) fleets.

## 7. Verification Evidence

- **Syntax checks:** `node --check` passed on all 14 new/modified JS files (`server/`, `backend/services/`, `public/js/`, `frontend/public/js/`, `server/tests/`).
- **Mirror parity:** Byte-for-byte match verified for `inverterHealth.js`, `inverterHealthService.js`, `inverterHealthXlsx.js` (`server/` ↔ `backend/services/`) and `index.html`, `style.css`, `app.js` (`public/` ↔ `frontend/public/`).
- **HTML tag balance:** Tag diff verified balanced (`+2/-2` `<label>` delta vs `HEAD`; all structural tags matched).
- **Runtime config validation:** `C:\ProgramData\Inverter-Dashboard\db\ipconfig.json` validated as valid JSON with all 4 required scalar maps (`inverters`, `poll_interval`, `units`, `losses`) and 27 inverters.
- **Automated Tests:**
  - `server/tests/inverterHealthCore.test.js`: **15/15 passed** (alarm/stop partitions, non-critical exclusion, glitch rejection, field operational artifact filters for sunrise `0x2240` / manual isolation / `0x0103` / plant-wide grid events, `>90d` rate normalization, 15-min flap dedup, live alarm retention, Day-1 peer analytics, worst-pillar dominance, veto floors, legacy Boa commboard info, missing bays, offline/silent handling, 7-day trend velocity).
  - `server/tests/inverterHealthService.test.js`: **6/6 passed** (hot + monthly archive shard merging, idempotent backfill, maintenance baseline reset & rollback, CSV export, round-trip ExcelJS verification of all 4 `.xlsx` workbooks including formula-injection neutralization).
  - Full Node smoke suite (`node scripts/smoke-all.js --skip-python --no-rebuild`): **123/123 passed** (0 failures, 0 regressions).
- **Deployment / Activation Note:** A gateway/desktop restart (and Linux appliance production update via `LINUX-INSTALL-UPDATE-GUIDE.md` when ready to push) is required for live running servers to pick up the new routes, startup backfill, and updated frontend assets.
