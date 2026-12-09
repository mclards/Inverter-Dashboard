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
| Dashboard UI & Export Controls | `public/index.html`, `public/css/style.css`, `public/js/app.js` | `frontend/public/...` | Flat single-row summary bar + 27-row executive **Inverter Health** table (`Inverter Health` \| `IGBT Modules` \| `AC Contactor (K1)`), default **All History** window (`All History`/`30d`/`90d`/`180d`/`365d`) & sort controls, full Passport drilldown (Chart.js trend, 6-pillar bars, 4-stage matrix with `NEW PB` tags, critical alarms, recommended actions/spares, Last PMS & Spare Parts summary, filterable `All` \| `Spare Parts` \| `PMS` scrollable maintenance log, Passport `.xlsx`), Export page all-time `.xlsx`/`.csv` controls (`Inverter Health`, `IGBT Modules`, `AC Contactor (K1)` all honoring `days=all`), main `Inverters` page clickable degradation pills. Cache-busters bumped to `style.css?v=2.2.4` and `app.js?v=2.1.36`. |
| Historical Spare Parts & PMS Seed | `scripts/extract-pms-and-spares.js`, `server/data/maintenanceHistorySeed.json` | `backend/services/data/maintenanceHistorySeed.json` | Extracts 90 spare-part replacements (`Usage` sheet of `12-2026 Inverter Spare Parts.xlsx`), 4 operator-confirmed New Power Blocks (`INV 10 N1`, `INV 9 N3`, `INV 14 N3/N4`), and 215 quarterly PMS records (`2025-Q1`–`2026-Q4`, including date-populated unscheduled quarters `2025-Q1`, `2025-Q2`, `2026-Q2` and the uniform 8-section PMS checklist) into a compact 309-row JSON seed auto-imported via `source_key` uniqueness. |

## 3. Comprehensive Alarm & Stop-Reason Policy

- **Included Critical & Hardware-Fault Alarm Bits (`0x4FFC` — 11 bits):**
  `0x0004` Current Control Fault, `0x0008` DSP Watchdog Reset, `0x0010` RMS Overcurrent, `0x0020` Overtemperature (`>80 °C`), `0x0040` ADC/Sync Error, `0x0080` Instantaneous Overcurrent, `0x0100` AC Protection Fault, `0x0200` DC Protection Fault, `0x0400` Insulation/Ground Fault, `0x0800` Contactor Fault (K1), `0x4000` DC Overvoltage (`>1000 Vdc`).
- **Explicitly Excluded Non-Critical Alarm Bits (`0xB003` — 5 bits):**
  `0x0001` Frequency Alarm (external grid), `0x0002` Voltage Alarm (external grid), `0x1000` Manual Shutdown (info/operator), `0x2000` Configuration Change (info), `0x8000` DC Undervoltage / Low Power (normal sunrise/sunset/cloud irradiance).
- **Field-Inspection & Long-Downtime Critical Alarm Policy (Model v3):**
  - Only alarms requiring **immediate field inspection** or causing **long continuous downtime (`>= 5 min`, or live un-cleared)** count as Critical Alarms — remotely-resettable / self-clearing transient blips (`< 5 min`, such as brief Watchdog `0x0008`, ADC/Sync `0x0040`, or Current Control `0x0004` blips) are strictly excluded.
  - **Always field-inspection critical (`0x4C00`):** `0x0400` Insulation / Ground Fault, `0x0800` Contactor Fault (K1), `0x4000` DC Overvoltage (`> 1000 Vdc`).
  - **Long-downtime hardware faults (`>= 5 min` continuous downtime or live):** `0x0100` AC Protection, `0x0200` DC Protection, `0x0010` RMS Overcurrent, `0x0020` Overtemperature, `0x0080` Instantaneous Overcurrent (and `0x0004`/`0x0008`/`0x0040` only if latched `>= 5 min` or live).
  - **Excluded:** Non-critical bits (`0x0001`/`0x0002`/`0x1000`/`0x2000`/`0x8000`), glitches (`> 8` bits), grid-coupled `0x0103`, manual-stop isolation `0x1100`/`0x1200`, sunrise `0x2240` wake-up init, plant-wide `>= 5`-inverter grid outages, and `< 5 min` remotely-resettable transients.
  - **Long-window rate normalization (`> 90` days)** keeps `All History` cleanly separated; `HEALTH_MODEL_VERSION = "3"` automatically rebuilds historical snapshots on startup.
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
- **Maintenance Log, Spare Parts & Quarterly PMS Seeding:**
  - Extended `inverter_maintenance_log` with `record_type` (`maintenance` | `spare_part` | `pms`), `part_code`, `qty`, and unique partial index on `source_key` (`WHERE source_key IS NOT NULL`).
  - `seedHistoricalMaintenanceData(db)` runs idempotently on gateway startup (`INSERT OR IGNORE`, `reset_baseline = 0` on all imported rows so historical scores are unaffected and user-logged rows are untouched), populating **309 records** (`94` spare parts + `215` quarterly PMS across `2025-Q1`–`2026-Q4`).
  - **New Power Block Tracking & Serial Verification (`old -> newer`):** Records the 4 confirmed very new Power Blocks (`INV 10 N1`, `INV 9 N3`, `INV 14 N3`, `INV 14 N4`) and adds `parseIngeconSerialYear()` + `classifyNodePowerBlock()` comparing live cached serials (`serialNumber.getCachedSerial`) and `serial_change_log` against the original factory map (`FIXED_SERIAL_MAP`) so any newer foreign factory serial (`old -> newer`) is automatically verified while cannibalized/relocated boards from another inverter are distinguished as `relocated`.
  - Operators/engineers can log future Maintenance, Spare Parts, or PMS entries with optional `reset_baseline = 1`, which shifts the scoring window cutoff forward without deleting raw historical alarm/stop records.

## 6. REST Endpoints & `.xlsx` Workbooks

- `GET /api/inverter-health/fleet?days=90|all` — Ranked 27-inverter assessment + plant KPIs + history coverage + alarm policy.
- `GET /api/inverter-health/fleet.xlsx?days=all` — Tidy 4-sheet all-time Excel workbook (`Daily Health` matrix starting `2/15/2025` → today with 2025–2026 PMS/Spare/New PB dates & smooth snapshot carry-forward across intra-week days, `Summary` with PMS/Spares/New PB columns, `Critical Alarms`, and `PMS & Spare Parts` all-time ledger).
- `GET /api/inverter-health/fleet.csv?days=all` — Flat CSV export.
- `GET /api/inverter-health/:inverter?days=90|all` — Single-inverter Health Passport (6 pillars, 4 stages, trend history, maintenance log, field-inspection critical alarms & stops).
- `GET /api/inverter-health/:inverter/passport.xlsx?days=all` — Tidy 4-sheet single-inverter Passport workbook (`Summary`, `Stages (N1-N4)`, `Critical Alarms`, `PMS & Spare Parts`).
- `GET /api/inverter-health/:inverter/maintenance`, `POST /api/inverter-health/:inverter/maintenance` (audit-logged), `DELETE /api/inverter-health/maintenance/:id` (dev/control auth).
- `GET /api/igbt/fleet.xlsx?days=all`, `GET /api/contactor/fleet.xlsx?days=all` — Archive-aware all-time styled `.xlsx` workbooks for IGBT and AC Contactor (K1) fleets.

## 7. Verification Evidence

- **Syntax checks:** `node --check` passed on all 14 new/modified JS files (`server/`, `backend/services/`, `public/js/`, `frontend/public/js/`, `server/tests/`).
- **Mirror parity:** Byte-for-byte match verified for `inverterHealth.js`, `inverterHealthService.js`, `inverterHealthXlsx.js` (`server/` ↔ `backend/services/`) and `index.html`, `style.css`, `app.js` (`public/` ↔ `frontend/public/`).
- **HTML tag balance:** Tag diff verified balanced (`+2/-2` `<label>` delta vs `HEAD`; all structural tags matched).
- **Runtime config validation:** `C:\ProgramData\Inverter-Dashboard\db\ipconfig.json` validated as valid JSON with all 4 required scalar maps (`inverters`, `poll_interval`, `units`, `losses`) and 27 inverters.
- **Automated Tests:**
  - `server/tests/inverterHealthCore.test.js`: **15/15 passed** (alarm/stop partitions, non-critical exclusion, glitch rejection, field operational artifact filters for sunrise `0x2240` / manual isolation / `0x0103` / plant-wide grid events, `>90d` rate normalization, 15-min flap dedup, live alarm retention, Day-1 peer analytics, worst-pillar dominance, veto floors, legacy Boa commboard info, missing bays, offline/silent handling, 7-day trend velocity).
  - `server/tests/inverterHealthService.test.js`: **8/8 passed** (hot + monthly archive shard merging, idempotent backfill, maintenance baseline reset & rollback, CSV export, round-trip ExcelJS verification of all 4 `.xlsx` workbooks including formula-injection neutralization, idempotent 309-row spare-parts & PMS seeding without altering scores, and `old -> newer` serial number Power Block verification).
  - Local Windows DB (`C:\ProgramData\Inverter-Dashboard\db\adsi.db`): injected `309` rows (`94` `spare_part`, `215` `pms`).
  - Full Node smoke suite (`node scripts/smoke-all.js --skip-python --no-rebuild`): **123/123 passed** (0 failures, 0 regressions).
- **Deployment / Activation Note:** A gateway/desktop restart (and Linux appliance production update via `LINUX-INSTALL-UPDATE-GUIDE.md` when ready to push) is required for live running servers to pick up the new routes, startup backfill, and updated frontend assets.
