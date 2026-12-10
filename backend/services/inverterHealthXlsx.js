"use strict";

/**
 * inverterHealthXlsx.js — Tidy, Purpose-Built ExcelJS Workbook Generators
 *
 *   1. buildFleetInverterHealthXlsx(fleetData) — 5-Sheet All-Time Fleet Workbook
 *      (Dates/Periods vertically in Col A × Inv. #1 .. Inv. #27 horizontally across Cols B..AB)
 *      - Sheet 1: Health Summary   (Legend, RANKING 1=healthiest..27, Latest Health %, Active Stages, daily tier matrix)
 *      - Sheet 2: PMS History      (YYYY-Q1..Q4, YYYY-AS, YYYY-US completion dates)
 *      - Sheet 3: CMS History      (Corrective Maintenance, Spare Parts & Power Block swaps by date)
 *      - Sheet 4: Alarms History   (>=5s alarms in chronological order, red bold for degrading hardware, shaded by count)
 *      - Sheet 5: Downtime         (Simultaneous all-stages solar-window alarm downtime in mins, Ranking 1=most)
 *   2. buildSingleInverterPassportXlsx(passportData)
 *   3. buildIgbtFleetXlsx(igbtData)
 *   4. buildContactorFleetXlsx(ctData)
 */

const ExcelJS = require("exceljs");

// Formula-injection neutralizer (mirrors server/exporter.js safety)
function _safeCell(v) {
  if (v == null) return "";
  if (typeof v === "number") return Number.isFinite(v) ? v : "";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  const s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) return `'${s}`;
  return s;
}

// Sanitize a bulleted multiline CMS/alarm block safely without prefixing ugly leading quotes
function _safeBulletBlock(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.replace(/^[\t\r]+/, "");
      if (!trimmed) return "";
      if (/^-\s+/.test(trimmed)) {
        const body = trimmed.slice(2).replace(/^[=+@\t\r]+/, "");
        return `- ${body}`;
      }
      return `- ${trimmed.replace(/^[=+\-@\t\r]+/, "")}`;
    })
    .filter(Boolean)
    .join("\n");
}

function _fmtManilaTs(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return "";
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

const THIN_BORDER = {
  top:    { style: "thin", color: { argb: "FFD9D9D9" } },
  left:   { style: "thin", color: { argb: "FFD9D9D9" } },
  bottom: { style: "thin", color: { argb: "FFD9D9D9" } },
  right:  { style: "thin", color: { argb: "FFD9D9D9" } },
};

const HEADER_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2F4F7" } };
const HEADER_FONT = { name: "Calibri", size: 10, bold: true, color: { argb: "FF111827" } };
const BODY_FONT   = { name: "Calibri", size: 10, color: { argb: "FF111827" } };

const MATRIX_HDR_FILL  = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E293B" } };
const MATRIX_HDR_FONT  = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
const RANK_ROW_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };
const TOTAL_ROW_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
const NOTE_ROW_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
const DATE_COL_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
const DATE_COL_FONT    = { name: "Calibri", size: 10, bold: true, color: { argb: "FF1E293B" } };
const MUTED_NONE_FONT  = { name: "Calibri", size: 9.5, color: { argb: "FF9CA3AF" } };

// 6-level Health Summary matrix fills matching the plant status convention
const HEALTH_CELL_STYLE = {
  very_healthy: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF00B050" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } } },
  healthy:      { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF92D050" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF111827" } } },
  watch:        { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFF00" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF111827" } } },
  degraded:     { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFC000" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF111827" } } },
  urgent:       { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFF0000" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } } },
  offline:      { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF595959" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } } },
};

function _healthCellStyleFor(tier, healthPct) {
  if (tier === "offline" || healthPct == null || !Number.isFinite(Number(healthPct))) {
    return HEALTH_CELL_STYLE.offline;
  }
  const pct = Number(healthPct);
  if (pct >= 85) return HEALTH_CELL_STYLE.very_healthy;
  if (pct >= 75) return HEALTH_CELL_STYLE.healthy;
  if (pct >= 50) return HEALTH_CELL_STYLE.watch;
  if (pct >= 25) return HEALTH_CELL_STYLE.degraded;
  return HEALTH_CELL_STYLE.urgent;
}

const ALARM_COUNT_FILL = {
  zero:   { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCFCE7" } }, // Green: 0 alarms
  low:    { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF9C3" } }, // Yellow: 1-3 alarms
  medium: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFED7AA" } }, // Orange: 4-5 alarms
  high:   { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } }, // Red: 6+ alarms
};

const DOWNTIME_FILL = {
  mild:   { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF9C3" } },
  medium: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFED7AA" } },
  severe: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } },
};

const PMS_DONE_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCFCE7" } };
const CMS_EVENT_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFBEB" } };
const CMS_NEWPB_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFECFDF5" } };

function _fmtManilaDate(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return "";
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

function _maintTypeLabel(t) {
  if (t === "spare_part") return "Spare Part";
  if (t === "pms") return "Quarterly PMS";
  return "Maintenance";
}

// Soft subtle status badge fills for summary/table sheets
const TABLE_TIER_STYLE = {
  healthy:  { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCFCE7" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF15803D" } } },
  watch:    { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF9C3" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFA16207" } } },
  aging:    { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFEDD5" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFC2410C" } } },
  degraded: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFEDD5" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFC2410C" } } },
  eol:      { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFB91C1C" } } },
  urgent:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFB91C1C" } } },
  offline:  { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } }, font: { name: "Calibri", size: 10, color: { argb: "FF64748B" } } },
  live:     { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFB91C1C" } } },
};

function _addCleanTableSheet(wb, { name, columns, rows, tierColKey = null }) {
  const ws = wb.addWorksheet(name.slice(0, 31));
  const colCount = Math.max(1, columns.length);

  // Row 1: Clean header (no dark banner clutter)
  const hdrRow = ws.getRow(1);
  hdrRow.height = 22;
  columns.forEach((col, i) => {
    const cell = hdrRow.getCell(i + 1);
    cell.value = col.label;
    cell.fill = HEADER_FILL;
    cell.font = HEADER_FONT;
    cell.border = THIN_BORDER;
    cell.alignment = { vertical: "middle", horizontal: col.align || "center" };
    ws.getColumn(i + 1).width = col.width || 14;
  });

  rows.forEach((rowObj, rIdx) => {
    const r = ws.getRow(2 + rIdx);
    r.height = 19;
    columns.forEach((col, cIdx) => {
      const cell = r.getCell(cIdx + 1);
      const raw = rowObj[col.key];
      cell.value = _safeCell(raw);
      cell.font = BODY_FONT;
      cell.border = THIN_BORDER;
      if (col.numFmt && typeof raw === "number" && Number.isFinite(raw)) {
        cell.numFmt = col.numFmt;
      }
      cell.alignment = {
        vertical: "middle",
        horizontal: col.align || (typeof raw === "number" ? "right" : "left"),
      };
      if (tierColKey && col.key === tierColKey && raw) {
        const st = TABLE_TIER_STYLE[String(raw).toLowerCase()];
        if (st) {
          cell.fill = st.fill;
          cell.font = st.font;
          cell.alignment = { vertical: "middle", horizontal: "center" };
        }
      }
    });
  });

  ws.views = [{ state: "frozen", xSplit: 1, ySplit: 1 }];
  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, rows.length + 1), column: colCount },
  };
  return ws;
}

function _writeInverterHeaderRow(ws, rowIdx, firstColLabel, invNumbers, colWidth) {
  const hdr = ws.getRow(rowIdx);
  hdr.height = 22;
  const c0 = hdr.getCell(1);
  c0.value = firstColLabel;
  c0.fill = MATRIX_HDR_FILL;
  c0.font = MATRIX_HDR_FONT;
  c0.border = THIN_BORDER;
  c0.alignment = { vertical: "middle", horizontal: "center" };

  invNumbers.forEach((invNum, idx) => {
    const colIdx = 2 + idx;
    const cell = hdr.getCell(colIdx);
    cell.value = `Inv. #${invNum}`;
    cell.fill = MATRIX_HDR_FILL;
    cell.font = MATRIX_HDR_FONT;
    cell.border = THIN_BORDER;
    cell.alignment = { vertical: "middle", horizontal: "center" };
    ws.getColumn(colIdx).width = colWidth;
  });
}

function _writeCompactLegendRow(ws, rowIdx, items, totalCols) {
  const row = ws.getRow(rowIdx);
  row.height = 20;
  const lbl = row.getCell(1);
  lbl.value = "Legend";
  lbl.fill = NOTE_ROW_FILL;
  lbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF334155" } };
  lbl.alignment = { vertical: "middle", horizontal: "center" };
  lbl.border = THIN_BORDER;

  let col = 2;
  for (const item of items) {
    const span = Math.max(1, Number(item.span || 1));
    const endCol = Math.min(totalCols, col + span - 1);
    if (col > totalCols) break;
    if (endCol > col) ws.mergeCells(rowIdx, col, rowIdx, endCol);
    const c = row.getCell(col);
    c.value = item.label;
    if (item.fill) c.fill = item.fill;
    c.font = item.font || { name: "Calibri", size: 9, bold: true, color: { argb: "FF1E293B" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
    col = endCol + 1;
  }
}

/**
 * 1. 6-Sheet All-Time Inverter Health Workbook (.xlsx)
 *    - Sheet 1: Fleet Overview  (UI-matched KPI strip + 27-row live table with N1–N4 stage squares & pillars)
 *    - Sheet 2: Health Summary  (Legend, RANKING 1=healthiest..27, Latest Health %, Active Stages, Date × Inv. #1..#27)
 *    - Sheet 3: PMS History     (Legend, Total PMS, Period YYYY-Q1..Q4/AS/US × Inv. #1..#27)
 *    - Sheet 4: CMS History     (Legend, Total CMS, Date × Inv. #1..#27 non-empty dates only)
 *    - Sheet 5: Alarms History  (Legend, Ranking 1=most, Total Critical & HW Degrading Alarms, non-empty alarm dates only)
 *    - Sheet 6: Downtime        (Legend, Ranking 1=most, Total DT in Mins., non-empty downtime dates only)
 */
async function buildFleetInverterHealthXlsx(fleetData) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date();

  const tierOrder = (t) => (t === "eol" ? 0 : t === "aging" ? 1 : t === "watch" ? 2 : t === "healthy" ? 3 : 4);
  const invertersByUrgency = [...(fleetData?.inverters || [])].sort((a, b) => {
    const ta = tierOrder(a.tier);
    const tb = tierOrder(b.tier);
    if (ta !== tb) return ta - tb;
    const ra = Number(a.risk_score ?? 0);
    const rb = Number(b.risk_score ?? 0);
    if (rb !== ra) return rb - ra;
    return a.inverter - b.inverter;
  });
  const inverters = [...(fleetData?.inverters || [])].sort((a, b) => a.inverter - b.inverter);
  const invNumbers = inverters.length > 0
    ? inverters.map((i) => Number(i.inverter))
    : Array.from({ length: 27 }, (_, idx) => idx + 1);
  const invByNum = new Map(inverters.map((i) => [Number(i.inverter), i]));
  const totalCols = 1 + invNumbers.length;

  const expEvents = fleetData?.export_events || {};
  const dailyMatrix = expEvents.daily_matrix || {};
  const pmsMatrix = expEvents.pms_matrix || {};
  const cmsMatrix = expEvents.cms_matrix || {};
  const alarmsDaily = expEvents.alarms_daily || {};
  const downtimeDaily = expEvents.downtime_daily || {};

  const todayIso = _fmtManilaDate(fleetData?.generated_at_ms || Date.now());
  const rawDailyDates = (Array.isArray(dailyMatrix.dates) && dailyMatrix.dates.length > 0)
    ? dailyMatrix.dates
    : [todayIso];

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 1: Fleet Overview (Exact UI-matched Executive Table Snapshot)
  // ═══════════════════════════════════════════════════════════════════════════
  const wsUi = wb.addWorksheet("Fleet Overview");
  const uiCols = [
    { key: "rank",    label: "#",             width: 5,  align: "center" },
    { key: "inv",     label: "Inverter",      width: 10, align: "left"   },
    { key: "comm",    label: "Comm",          width: 7,  align: "center" },
    { key: "ip",      label: "IP Address",    width: 14, align: "center" },
    { key: "status",  label: "Status",        width: 11, align: "center" },
    { key: "health",  label: "Health %",      width: 10, align: "center" },
    { key: "trend",   label: "7d Δ",          width: 6,  align: "center" },
    { key: "stages",  label: "Stages",        width: 8,  align: "center" },
    { key: "n1",      label: "N1",            width: 6.5, align: "center" },
    { key: "n2",      label: "N2",            width: 6.5, align: "center" },
    { key: "n3",      label: "N3",            width: 6.5, align: "center" },
    { key: "n4",      label: "N4",            width: 6.5, align: "center" },
    { key: "igbt",    label: "IGBT",          width: 8,  align: "center" },
    { key: "ac",      label: "AC/K1",         width: 8,  align: "center" },
    { key: "cool",    label: "Cool",          width: 8,  align: "center" },
    { key: "alarms",  label: "Alarms",        width: 8,  align: "center" },
    { key: "issue",   label: "Primary Issue", width: 52, align: "left"   },
  ];
  uiCols.forEach((col, i) => { wsUi.getColumn(i + 1).width = col.width; });

  // Row 1: Compact Fleet KPI Strip (matching the UI summary bar)
  const s = fleetData?.summary || {};
  const cov = fleetData?.history_coverage || {};
  const avgHealthStr = s.fleet_avg_health_pct != null ? `${Number(s.fleet_avg_health_pct).toFixed(1)}%` : "—";
  const lostMwStr = (Number(s.lost_capacity_kw || 0) / 1000).toFixed(2);
  const spanStr = cov.earliest_date
    ? `Since ${cov.earliest_date} · ${cov.archive_shard_count || 0} archive shard${cov.archive_shard_count === 1 ? "" : "s"}`
    : todayIso;

  const kpiRow = wsUi.getRow(1);
  kpiRow.height = 22;
  const kpiCells = [
    { c1: 1,  c2: 2,  val: `Urgent: ${s.urgent_count || 0}`,     style: TABLE_TIER_STYLE.urgent  },
    { c1: 3,  c2: 4,  val: `Degraded: ${s.degraded_count || 0}`, style: TABLE_TIER_STYLE.degraded },
    { c1: 5,  c2: 6,  val: `Watch: ${s.watch_count || 0}`,       style: TABLE_TIER_STYLE.watch   },
    { c1: 7,  c2: 8,  val: `Healthy: ${s.healthy_count || 0}`,   style: TABLE_TIER_STYLE.healthy },
    { c1: 9,  c2: 10, val: `Offline: ${s.offline_count || 0}`,   style: TABLE_TIER_STYLE.offline },
    { c1: 11, c2: 12, val: `Avg: ${avgHealthStr}`,               style: { fill: RANK_ROW_FILL, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } } } },
    { c1: 13, c2: 15, val: `Bays: ${s.total_active_stages || 0}/${s.total_bays || 108} (-${lostMwStr} MW)`, style: { fill: RANK_ROW_FILL, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } } } },
    { c1: 16, c2: 16, val: `2014: ${s.legacy_commboard_count || 0}`, style: { fill: TOTAL_ROW_FILL, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF475569" } } } },
    { c1: 17, c2: 17, val: spanStr,                              style: { fill: NOTE_ROW_FILL, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF475569" } } } },
  ];
  for (const k of kpiCells) {
    if (k.c2 > k.c1) wsUi.mergeCells(1, k.c1, 1, k.c2);
    const cell = kpiRow.getCell(k.c1);
    cell.value = k.val;
    cell.fill = k.style.fill;
    cell.font = k.style.font;
    cell.alignment = { vertical: "middle", horizontal: k.c1 === 17 ? "right" : "center" };
    cell.border = THIN_BORDER;
  }

  // Row 2: Column Headers
  const uiHdr = wsUi.getRow(2);
  uiHdr.height = 22;
  uiCols.forEach((col, i) => {
    const cell = uiHdr.getCell(i + 1);
    cell.value = col.label;
    cell.fill = MATRIX_HDR_FILL;
    cell.font = MATRIX_HDR_FONT;
    cell.alignment = { vertical: "middle", horizontal: col.align };
    cell.border = THIN_BORDER;
  });

  const STAGE_SQUARE_STYLE = {
    healthy: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF16A34A" } }, font: { name: "Calibri", size: 8.5, bold: true, color: { argb: "FFFFFFFF" } } },
    watch:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFEAB308" } }, font: { name: "Calibri", size: 8.5, bold: true, color: { argb: "FF111827" } } },
    aging:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFF97316" } }, font: { name: "Calibri", size: 8.5, bold: true, color: { argb: "FFFFFFFF" } } },
    eol:     { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFDC2626" } }, font: { name: "Calibri", size: 8.5, bold: true, color: { argb: "FFFFFFFF" } } },
    offline: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } }, font: { name: "Calibri", size: 8.5, color: { argb: "FF94A3B8" } } },
  };
  const PILLAR_FONT_COLOR = {
    eol: "FFB91C1C",
    aging: "FFC2410C",
    watch: "FFA16207",
    healthy: "FF475569",
  };

  invertersByUrgency.forEach((inv, idx) => {
    const r = wsUi.getRow(3 + idx);
    r.height = 20;
    const isOff = inv.tier === "offline" || (inv.future_proofing?.configured_stages ?? 0) === 0;
    const rowBg = idx % 2 === 1 ? { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } } : null;

    const setC = (colIdx, val, opts = {}) => {
      const c = r.getCell(colIdx);
      c.value = val;
      c.border = THIN_BORDER;
      c.alignment = { vertical: "middle", horizontal: opts.align || uiCols[colIdx - 1].align };
      c.font = opts.font || BODY_FONT;
      if (opts.fill) c.fill = opts.fill;
      else if (rowBg) c.fill = rowBg;
      if (opts.numFmt) c.numFmt = opts.numFmt;
      return c;
    };

    setC(1, idx + 1, { font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF64748B" } } });
    setC(2, `INV ${String(inv.inverter).padStart(2, "0")}`, { font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F172A" } } });
    setC(3, inv.future_proofing?.is_legacy_commboard ? "2014" : "", { font: { name: "Calibri", size: 8.5, color: { argb: "FF64748B" } } });
    setC(4, _safeCell(inv.ip || ""), { font: { name: "Calibri", size: 9.5, color: { argb: "FF475569" } } });

    const tierSt = TABLE_TIER_STYLE[String(inv.tier || "offline").toLowerCase()] || TABLE_TIER_STYLE.offline;
    setC(5, inv.tier_label || "Offline", { fill: tierSt.fill, font: tierSt.font });

    if (inv.health_pct != null && Number.isFinite(Number(inv.health_pct))) {
      const hp = Math.round(Number(inv.health_pct) * 10) / 10;
      setC(6, hp, {
        numFmt: '0.0"%"',
        font: { name: "Calibri", size: 10, bold: true, color: tierSt.font.color },
      });
    } else {
      setC(6, "—", { font: MUTED_NONE_FONT });
    }

    const tDir = inv.trend?.direction || "stable";
    const trendTxt = tDir === "worsening" ? "▲" : (tDir === "improving" ? "▼" : "—");
    const trendClr = tDir === "worsening" ? "FFB91C1C" : (tDir === "improving" ? "FF15803D" : "FF94A3B8");
    setC(7, trendTxt, { font: { name: "Calibri", size: 9.5, bold: tDir !== "stable", color: { argb: trendClr } } });

    const cfgStages = inv.future_proofing?.configured_stages ?? 0;
    const totBays = inv.future_proofing?.total_bays ?? 4;
    setC(8, `${cfgStages}/${totBays}`, {
      font: { name: "Calibri", size: 9.5, bold: cfgStages < totBays, color: { argb: cfgStages === 0 ? "FF64748B" : cfgStages < totBays ? "FFC2410C" : "FF334155" } },
    });

    // N1–N4 stage squares
    const nodeBySlave = new Map((inv.nodes || []).map((n) => [Number(n.slave), n]));
    for (let sl = 1; sl <= 4; sl++) {
      const st = nodeBySlave.get(sl);
      if (!st || !st.configured) {
        setC(8 + sl, "—", { fill: STAGE_SQUARE_STYLE.offline.fill, font: STAGE_SQUARE_STYLE.offline.font });
      } else {
        const sq = STAGE_SQUARE_STYLE[st.tier] || STAGE_SQUARE_STYLE.offline;
        const val = st.health_pct != null && Number.isFinite(Number(st.health_pct)) ? `${Math.round(Number(st.health_pct))}%` : "OFF";
        setC(8 + sl, val, { fill: sq.fill, font: sq.font });
      }
    }

    // IGBT / AC/K1 / Cool pillar health %
    [["igbt", 13], ["ac_switchgear", 14], ["cooling", 15]].forEach(([pk, cIdx]) => {
      const p = inv.pillars?.[pk];
      if (isOff || !p || p.health_pct == null) {
        setC(cIdx, "—", { font: MUTED_NONE_FONT });
      } else {
        const pct = Math.round(Number(p.health_pct));
        const clr = PILLAR_FONT_COLOR[p.tier] || "FF475569";
        setC(cIdx, pct, {
          numFmt: '0"%"',
          font: { name: "Calibri", size: 9.5, bold: p.tier !== "healthy", color: { argb: clr } },
        });
      }
    });

    const critCnt = inv.critical_alarms?.total_episodes || 0;
    setC(16, critCnt, {
      numFmt: "#,##0",
      font: { name: "Calibri", size: 9.5, bold: critCnt > 0, color: { argb: critCnt > 0 ? "FFB91C1C" : "FF94A3B8" } },
    });

    const primaryText = inv.top_findings?.[0]?.text || "Nominal across all 4 hardware pillars";
    const primarySev = inv.top_findings?.[0]?.severity || "ok";
    const issueClr = primarySev === "urgent" ? "FFB91C1C" : (primarySev === "degraded" ? "FFC2410C" : (primarySev === "watch" ? "FF92400E" : "FF475569"));
    setC(17, _safeCell(primaryText), {
      font: { name: "Calibri", size: 9.5, color: { argb: issueClr } },
    });
  });

  wsUi.views = [{ state: "frozen", xSplit: 2, ySplit: 2 }];
  wsUi.autoFilter = {
    from: { row: 2, column: 1 },
    to: { row: Math.max(2, 2 + invertersByUrgency.length), column: uiCols.length },
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 2: Health Summary (non-empty dates only)
  // ═══════════════════════════════════════════════════════════════════════════
  const wsHealth = wb.addWorksheet("Health Summary");
  wsHealth.getColumn(1).width = 16;

  // Row 1: Compact 6-level color legend across top
  _writeCompactLegendRow(
    wsHealth,
    1,
    [
      { label: "Very Healthy (85–100%)", span: 2, ...HEALTH_CELL_STYLE.very_healthy },
      { label: "Healthy (75–84%)",       span: 2, ...HEALTH_CELL_STYLE.healthy      },
      { label: "Watch (50–74%)",         span: 2, ...HEALTH_CELL_STYLE.watch        },
      { label: "Degraded (25–49%)",      span: 2, ...HEALTH_CELL_STYLE.degraded     },
      { label: "Urgent (0–24%)",         span: 2, ...HEALTH_CELL_STYLE.urgent       },
      { label: "Offline / 0 Stages",     span: 2, ...HEALTH_CELL_STYLE.offline      },
    ],
    totalCols,
  );

  // Row 2: RANKING (1 = Healthiest -> 27 = Needs Most Attention)
  const rankByInv = dailyMatrix.rank_by_inv || {};
  const fallbackRankMap = {};
  if (Object.keys(rankByInv).length === 0 && inverters.length > 0) {
    [...inverters]
      .sort((a, b) => {
        const ao = a.tier === "offline" ? 1 : 0;
        const bo = b.tier === "offline" ? 1 : 0;
        if (ao !== bo) return ao - bo;
        return (b.health_pct ?? -1) - (a.health_pct ?? -1) || a.inverter - b.inverter;
      })
      .forEach((inv, idx) => { fallbackRankMap[inv.inverter] = idx + 1; });
  }
  const rRank = wsHealth.getRow(2);
  rRank.height = 21;
  const rRankLbl = rRank.getCell(1);
  rRankLbl.value = "RANKING";
  rRankLbl.fill = RANK_ROW_FILL;
  rRankLbl.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F172A" } };
  rRankLbl.alignment = { vertical: "middle", horizontal: "center" };
  rRankLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const c = rRank.getCell(2 + idx);
    const rk = rankByInv[invNum] ?? fallbackRankMap[invNum] ?? "";
    c.value = rk;
    c.fill = RANK_ROW_FILL;
    c.border = THIN_BORDER;
    c.alignment = { vertical: "middle", horizontal: "center" };
    const isTop = typeof rk === "number" && rk <= 3;
    const isWorst = typeof rk === "number" && rk >= Math.max(4, invNumbers.length - 4);
    c.font = {
      name: "Calibri",
      size: 10,
      bold: true,
      color: { argb: isTop ? "FF15803D" : isWorst ? "FFB91C1C" : "FF0F172A" },
    };
  });

  // Row 3: Latest Health %
  const rLatest = wsHealth.getRow(3);
  rLatest.height = 20;
  const rLatestLbl = rLatest.getCell(1);
  rLatestLbl.value = "Latest Health";
  rLatestLbl.fill = TOTAL_ROW_FILL;
  rLatestLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF1E293B" } };
  rLatestLbl.alignment = { vertical: "middle", horizontal: "center" };
  rLatestLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const inv = invByNum.get(invNum);
    const c = rLatest.getCell(2 + idx);
    c.border = THIN_BORDER;
    c.alignment = { vertical: "middle", horizontal: "center" };
    if (!inv || inv.tier === "offline" || inv.health_pct == null) {
      c.value = "OFF";
      c.fill = HEALTH_CELL_STYLE.offline.fill;
      c.font = HEALTH_CELL_STYLE.offline.font;
    } else {
      const hp = Math.round(Number(inv.health_pct) * 10) / 10;
      const st = _healthCellStyleFor(inv.tier, hp);
      c.value = hp;
      c.numFmt = '0.0"%"';
      c.fill = st.fill;
      c.font = st.font;
    }
  });

  // Row 4: Active Stages (e.g. 4/4, 3/4, 0/4)
  const rStages = wsHealth.getRow(4);
  rStages.height = 19;
  const rStagesLbl = rStages.getCell(1);
  rStagesLbl.value = "Active Stages";
  rStagesLbl.fill = TOTAL_ROW_FILL;
  rStagesLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF334155" } };
  rStagesLbl.alignment = { vertical: "middle", horizontal: "center" };
  rStagesLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const inv = invByNum.get(invNum);
    const cfg = inv?.future_proofing?.configured_stages ?? 0;
    const tot = inv?.future_proofing?.total_bays ?? 4;
    const c = rStages.getCell(2 + idx);
    c.value = `${cfg}/${tot}`;
    c.fill = TOTAL_ROW_FILL;
    c.border = THIN_BORDER;
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.font = {
      name: "Calibri",
      size: 9.5,
      bold: cfg < tot,
      color: { argb: cfg === 0 ? "FF64748B" : cfg < tot ? "FFC2410C" : "FF334155" },
    };
  });

  // Row 5: Date | Inv. #1 .. Inv. #27
  _writeInverterHeaderRow(wsHealth, 5, "Date", invNumbers, 10.5);

  // Rows 6+: Daily Health matrix — omit completely blank dates
  const healthCellsByInv = dailyMatrix.cells || {};
  const dailyDates = rawDailyDates.filter((dStr) => (
    dStr === todayIso || invNumbers.some((invNum) => Boolean(healthCellsByInv[invNum]?.[dStr]))
  ));
  dailyDates.forEach((dStr, rIdx) => {
    const row = wsHealth.getRow(6 + rIdx);
    row.height = 19;
    const dc = row.getCell(1);
    dc.value = dStr;
    dc.fill = DATE_COL_FILL;
    dc.font = DATE_COL_FONT;
    dc.alignment = { vertical: "middle", horizontal: "center" };
    dc.border = THIN_BORDER;

    invNumbers.forEach((invNum, cIdx) => {
      const cell = row.getCell(2 + cIdx);
      cell.border = THIN_BORDER;
      cell.alignment = { vertical: "middle", horizontal: "center" };
      const invObj = invByNum.get(invNum);
      const entry = healthCellsByInv[invNum]?.[dStr]
        || (dStr === todayIso && invObj ? { tier: invObj.tier, health_pct: invObj.health_pct } : null);
      if (!entry) return;

      const tier = entry.tier || "offline";
      if (tier === "offline") {
        cell.value = "OFF";
        cell.fill = HEALTH_CELL_STYLE.offline.fill;
        cell.font = HEALTH_CELL_STYLE.offline.font;
      } else if (entry.health_pct != null && Number.isFinite(Number(entry.health_pct))) {
        const pct = Math.round(Number(entry.health_pct));
        const st = _healthCellStyleFor(tier, pct);
        cell.value = `${pct}%`;
        cell.fill = st.fill;
        cell.font = st.font;
      }
    });
  });

  wsHealth.views = [{ state: "frozen", xSplit: 1, ySplit: 5 }];

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 3: PMS History (YYYY-Q1..Q4 + populated AS/US × Inv. #1..#27)
  // ═══════════════════════════════════════════════════════════════════════════
  const wsPms = wb.addWorksheet("PMS History");
  wsPms.getColumn(1).width = 14;

  _writeCompactLegendRow(
    wsPms,
    1,
    [
      { label: "PMS Completed (YYYY-MM-DD)", span: 2, fill: PMS_DONE_FILL, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF166534" } } },
      { label: "Blank = Not Scheduled / Open", span: 2, fill: NOTE_ROW_FILL, font: { name: "Calibri", size: 9, color: { argb: "FF64748B" } } },
    ],
    totalCols,
  );

  // Keep Q1..Q4 for every year; drop empty AS/US shutdown rows so there are no blank rows
  const rawPmsRows = Array.isArray(pmsMatrix.rows) ? pmsMatrix.rows : [];
  const pmsRows = rawPmsRows.filter((pr) => {
    const hasAny = Object.values(pr?.datesByInv || {}).some(Boolean);
    if (hasAny) return true;
    return /Q[1-4]$/i.test(String(pr?.period || ""));
  });
  const pmsCountByInv = {};
  for (const invNum of invNumbers) pmsCountByInv[invNum] = 0;
  for (const pr of pmsRows) {
    const map = pr?.datesByInv || {};
    for (const invNum of invNumbers) {
      if (map[invNum]) pmsCountByInv[invNum]++;
    }
  }

  // Row 2: Total PMS Completed
  const rPmsTot = wsPms.getRow(2);
  rPmsTot.height = 20;
  const rPmsTotLbl = rPmsTot.getCell(1);
  rPmsTotLbl.value = "Total PMS";
  rPmsTotLbl.fill = RANK_ROW_FILL;
  rPmsTotLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
  rPmsTotLbl.alignment = { vertical: "middle", horizontal: "center" };
  rPmsTotLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const c = rPmsTot.getCell(2 + idx);
    c.value = pmsCountByInv[invNum] || 0;
    c.numFmt = "#,##0";
    c.fill = RANK_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });

  // Row 3: Period | Inv. #1 .. Inv. #27
  _writeInverterHeaderRow(wsPms, 3, "Period", invNumbers, 12.5);

  pmsRows.forEach((pr, rIdx) => {
    const row = wsPms.getRow(4 + rIdx);
    row.height = 20;
    const pc = row.getCell(1);
    pc.value = _safeCell(pr.period);
    pc.fill = DATE_COL_FILL;
    pc.font = DATE_COL_FONT;
    pc.alignment = { vertical: "middle", horizontal: "center" };
    pc.border = THIN_BORDER;

    const map = pr?.datesByInv || {};
    invNumbers.forEach((invNum, cIdx) => {
      const cell = row.getCell(2 + cIdx);
      cell.border = THIN_BORDER;
      cell.alignment = { vertical: "middle", horizontal: "center" };
      const dStr = map[invNum] || "";
      if (dStr) {
        cell.value = dStr;
        cell.fill = PMS_DONE_FILL;
        cell.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF166534" } };
      } else {
        cell.value = "";
        cell.font = BODY_FONT;
      }
    });
  });

  wsPms.views = [{ state: "frozen", xSplit: 1, ySplit: 3 }];

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 4: CMS History (non-empty CMS dates only)
  // ═══════════════════════════════════════════════════════════════════════════
  const wsCms = wb.addWorksheet("CMS History");
  wsCms.getColumn(1).width = 14;

  _writeCompactLegendRow(
    wsCms,
    1,
    [
      { label: "Spare Part / CMS", span: 1, fill: CMS_EVENT_FILL, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF1E293B" } } },
      { label: "New Power Block",  span: 1, fill: CMS_NEWPB_FILL, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF065F46" } } },
    ],
    totalCols,
  );

  const cmsCells = cmsMatrix.cells || {};
  const cmsDates = (Array.isArray(cmsMatrix.dates) ? cmsMatrix.dates : []).filter((dStr) => (
    invNumbers.some((invNum) => Boolean(cmsCells[dStr]?.[invNum]))
  ));
  const cmsCountByInv = {};
  for (const invNum of invNumbers) cmsCountByInv[invNum] = 0;
  for (const dStr of cmsDates) {
    const dayObj = cmsCells[dStr] || {};
    for (const invNum of invNumbers) {
      if (dayObj[invNum]) {
        cmsCountByInv[invNum] += String(dayObj[invNum]).split(/\r?\n/).filter(Boolean).length;
      }
    }
  }

  // Row 2: Total CMS Records
  const rCmsTot = wsCms.getRow(2);
  rCmsTot.height = 20;
  const rCmsTotLbl = rCmsTot.getCell(1);
  rCmsTotLbl.value = "Total CMS";
  rCmsTotLbl.fill = RANK_ROW_FILL;
  rCmsTotLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
  rCmsTotLbl.alignment = { vertical: "middle", horizontal: "center" };
  rCmsTotLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const c = rCmsTot.getCell(2 + idx);
    c.value = cmsCountByInv[invNum] || 0;
    c.numFmt = "#,##0";
    c.fill = RANK_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });

  // Row 3: Date | Inv. #1 .. Inv. #27
  _writeInverterHeaderRow(wsCms, 3, "Date", invNumbers, 28);

  cmsDates.forEach((dStr, rIdx) => {
    const row = wsCms.getRow(4 + rIdx);
    const dc = row.getCell(1);
    dc.value = dStr;
    dc.fill = DATE_COL_FILL;
    dc.font = DATE_COL_FONT;
    dc.alignment = { vertical: "top", horizontal: "center" };
    dc.border = THIN_BORDER;

    const dayObj = cmsCells[dStr] || {};
    let maxWrappedLines = 1;
    invNumbers.forEach((invNum, cIdx) => {
      const cell = row.getCell(2 + cIdx);
      cell.border = THIN_BORDER;
      const rawTxt = dayObj[invNum];
      if (rawTxt) {
        const cleanTxt = _safeBulletBlock(rawTxt);
        cell.value = cleanTxt;
        const isNewPb = /Power Block/i.test(cleanTxt);
        cell.fill = isNewPb ? CMS_NEWPB_FILL : CMS_EVENT_FILL;
        cell.font = { name: "Calibri", size: 9.5, color: { argb: isNewPb ? "FF065F46" : "FF1E293B" } };
        cell.alignment = { vertical: "top", horizontal: "left", wrapText: true };
        const estLines = cleanTxt.split("\n").reduce((acc, ln) => acc + Math.max(1, Math.ceil(ln.length / 30)), 0);
        if (estLines > maxWrappedLines) maxWrappedLines = estLines;
      } else {
        cell.value = "None";
        cell.font = MUTED_NONE_FONT;
        cell.alignment = { vertical: "middle", horizontal: "center" };
      }
    });
    row.height = Math.min(200, Math.max(20, maxWrappedLines * 14.5 + 6));
  });

  wsCms.views = [{ state: "frozen", xSplit: 1, ySplit: 3 }];

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 5: Alarms History (Solar-Window >=5s — non-empty alarm dates only)
  // ═══════════════════════════════════════════════════════════════════════════
  const wsAlarms = wb.addWorksheet("Alarms History");
  wsAlarms.getColumn(1).width = 21;

  _writeCompactLegendRow(
    wsAlarms,
    1,
    [
      { label: "0 Alarms",               span: 1, fill: ALARM_COUNT_FILL.zero,   font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF166534" } } },
      { label: "1–3 Alarms",             span: 1, fill: ALARM_COUNT_FILL.low,    font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF854D0E" } } },
      { label: "4–5 Alarms",             span: 1, fill: ALARM_COUNT_FILL.medium, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFC2410C" } } },
      { label: "6+ Alarms",              span: 1, fill: ALARM_COUNT_FILL.high,   font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFB91C1C" } } },
      { label: "Red Bold: HW Degrading", span: 2, fill: NOTE_ROW_FILL,           font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFB91C1C" } } },
      { label: "Gray: Gen-Loss Only",    span: 2, fill: NOTE_ROW_FILL,           font: { name: "Calibri", size: 9, color: { argb: "FF374151" } } },
    ],
    totalCols,
  );

  const alarmRankByInv = alarmsDaily.rank_by_inv || {};
  const alarmTotalByInv = alarmsDaily.total_by_inv || {};
  const alarmCriticalByInv = alarmsDaily.critical_by_inv || {};

  // Row 2: Ranking (1 = MOST alarms)
  const rAlRank = wsAlarms.getRow(2);
  rAlRank.height = 20;
  const rAlRankLbl = rAlRank.getCell(1);
  rAlRankLbl.value = "Ranking";
  rAlRankLbl.fill = RANK_ROW_FILL;
  rAlRankLbl.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F172A" } };
  rAlRankLbl.alignment = { vertical: "middle", horizontal: "center" };
  rAlRankLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const c = rAlRank.getCell(2 + idx);
    const rk = alarmRankByInv[invNum] ?? "";
    c.value = rk;
    c.fill = RANK_ROW_FILL;
    c.border = THIN_BORDER;
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.font = {
      name: "Calibri",
      size: 10,
      bold: true,
      color: { argb: typeof rk === "number" && rk <= 5 ? "FFB91C1C" : "FF0F172A" },
    };
  });

  // Row 3: Total Critical Alarms (solar-window generation-loss alarms >=5s)
  const rAlAll = wsAlarms.getRow(3);
  rAlAll.height = 19;
  const rAlAllLbl = rAlAll.getCell(1);
  rAlAllLbl.value = "Total Critical Alarms";
  rAlAllLbl.fill = TOTAL_ROW_FILL;
  rAlAllLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF334155" } };
  rAlAllLbl.alignment = { vertical: "middle", horizontal: "center" };
  rAlAllLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const c = rAlAll.getCell(2 + idx);
    c.value = alarmTotalByInv[invNum] || 0;
    c.numFmt = "#,##0";
    c.fill = TOTAL_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF334155" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });

  // Row 4: Hardware-Degrading Alarms (subset that degrades inverter health itself)
  const rAlCrit = wsAlarms.getRow(4);
  rAlCrit.height = 20;
  const rAlCritLbl = rAlCrit.getCell(1);
  rAlCritLbl.value = "HW Degrading Alarms";
  rAlCritLbl.fill = TOTAL_ROW_FILL;
  rAlCritLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFB91C1C" } };
  rAlCritLbl.alignment = { vertical: "middle", horizontal: "center" };
  rAlCritLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const cnt = alarmCriticalByInv[invNum] || 0;
    const c = rAlCrit.getCell(2 + idx);
    c.value = cnt;
    c.numFmt = "#,##0";
    c.fill = TOTAL_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: cnt > 0 ? "FFB91C1C" : "FF15803D" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });

  // Row 5: Date | Inv. #1 .. Inv. #27
  _writeInverterHeaderRow(wsAlarms, 5, "Date", invNumbers, 15);

  // Only include dates where at least 1 inverter had a solar-window alarm (no empty all-"None" rows!)
  const alarmsCells = alarmsDaily.cells || {};
  const rawAlarmDates = (Array.isArray(alarmsDaily.dates) && alarmsDaily.dates.length > 0)
    ? alarmsDaily.dates
    : dailyDates;
  const alarmDates = rawAlarmDates.filter((dStr) => (
    invNumbers.some((invNum) => Array.isArray(alarmsCells[dStr]?.[invNum]) && alarmsCells[dStr][invNum].length > 0)
  ));
  const MAX_ALARM_LINES = 30;
  const RED_ALARM_FONT = { name: "Calibri", size: 9, bold: true, color: { argb: "FFB91C1C" } };
  const STD_ALARM_FONT = { name: "Calibri", size: 9, color: { argb: "FF374151" } };
  const MORE_ALARM_FONT = { name: "Calibri", size: 8.5, italic: true, color: { argb: "FF6B7280" } };

  alarmDates.forEach((dStr, rIdx) => {
    const row = wsAlarms.getRow(6 + rIdx);
    const dc = row.getCell(1);
    dc.value = dStr;
    dc.fill = DATE_COL_FILL;
    dc.font = DATE_COL_FONT;
    dc.alignment = { vertical: "top", horizontal: "center" };
    dc.border = THIN_BORDER;

    const dayObj = alarmsCells[dStr] || {};
    let maxLines = 1;
    invNumbers.forEach((invNum, cIdx) => {
      const cell = row.getCell(2 + cIdx);
      cell.border = THIN_BORDER;
      const list = Array.isArray(dayObj[invNum]) ? dayObj[invNum] : [];
      const count = list.length;

      if (count === 0) {
        cell.value = "None";
        cell.fill = ALARM_COUNT_FILL.zero;
        cell.font = { name: "Calibri", size: 9, color: { argb: "FF166534" } };
        cell.alignment = { vertical: "middle", horizontal: "center" };
        return;
      }

      cell.fill = count <= 3 ? ALARM_COUNT_FILL.low : (count <= 5 ? ALARM_COUNT_FILL.medium : ALARM_COUNT_FILL.high);
      cell.alignment = { vertical: "top", horizontal: "left", wrapText: true };

      const slice = list.slice(0, MAX_ALARM_LINES);
      const runs = [];
      slice.forEach((item, i) => {
        const prefix = i === 0 ? "" : "\n";
        const stageSfx = item.unit ? ` (N${item.unit})` : "";
        runs.push({
          text: `${prefix}- ${item.hex}${stageSfx}`,
          font: item.degrading ? RED_ALARM_FONT : STD_ALARM_FONT,
        });
      });
      let lineCount = slice.length;
      if (count > MAX_ALARM_LINES) {
        runs.push({
          text: `\n... (+${count - MAX_ALARM_LINES} more)`,
          font: MORE_ALARM_FONT,
        });
        lineCount += 1;
      }
      cell.value = { richText: runs };
      if (lineCount > maxLines) maxLines = lineCount;
    });
    row.height = Math.min(260, Math.max(19, maxLines * 13 + 6));
  });

  wsAlarms.views = [{ state: "frozen", xSplit: 1, ySplit: 5 }];

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 6: Downtime (Simultaneous All-Stages Solar-Window — non-empty dates only)
  // ═══════════════════════════════════════════════════════════════════════════
  const wsDt = wb.addWorksheet("Downtime");
  wsDt.getColumn(1).width = 18;

  _writeCompactLegendRow(
    wsDt,
    1,
    [
      { label: "Mild (<30m)",       span: 2, fill: DOWNTIME_FILL.mild,   font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF854D0E" } } },
      { label: "Moderate (30–119m)", span: 2, fill: DOWNTIME_FILL.medium, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFC2410C" } } },
      { label: "Severe (>=120m)",   span: 2, fill: DOWNTIME_FILL.severe, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFB91C1C" } } },
    ],
    totalCols,
  );

  const dtRankByInv = downtimeDaily.rank_by_inv || {};
  const dtTotalByInv = downtimeDaily.total_min_by_inv || {};

  // Row 2: Ranking (1 = MOST downtime)
  const rDtRank = wsDt.getRow(2);
  rDtRank.height = 20;
  const rDtRankLbl = rDtRank.getCell(1);
  rDtRankLbl.value = "Ranking";
  rDtRankLbl.fill = RANK_ROW_FILL;
  rDtRankLbl.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F172A" } };
  rDtRankLbl.alignment = { vertical: "middle", horizontal: "center" };
  rDtRankLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const c = rDtRank.getCell(2 + idx);
    const rk = dtRankByInv[invNum] ?? "";
    c.value = rk;
    c.fill = RANK_ROW_FILL;
    c.border = THIN_BORDER;
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.font = {
      name: "Calibri",
      size: 10,
      bold: true,
      color: { argb: typeof rk === "number" && rk <= 5 && (dtTotalByInv[invNum] || 0) > 0 ? "FFB91C1C" : "FF0F172A" },
    };
  });

  // Row 3: Total DT in Mins.
  const rDtTot = wsDt.getRow(3);
  rDtTot.height = 20;
  const rDtTotLbl = rDtTot.getCell(1);
  rDtTotLbl.value = "Total DT in Mins.";
  rDtTotLbl.fill = TOTAL_ROW_FILL;
  rDtTotLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
  rDtTotLbl.alignment = { vertical: "middle", horizontal: "center" };
  rDtTotLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const mins = Number(dtTotalByInv[invNum] || 0);
    const c = rDtTot.getCell(2 + idx);
    c.value = Math.round(mins * 100) / 100;
    c.numFmt = '#,##0.00" mins."';
    c.fill = TOTAL_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: mins > 0 ? "FFB91C1C" : "FF15803D" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });

  // Row 4: Date | Inv. #1 .. Inv. #27
  _writeInverterHeaderRow(wsDt, 4, "Date", invNumbers, 13.5);

  // Only include dates where at least 1 inverter had downtime > 0 mins (no blank date rows!)
  const dtCells = downtimeDaily.cells || {};
  const rawDtDates = (Array.isArray(downtimeDaily.dates) && downtimeDaily.dates.length > 0)
    ? downtimeDaily.dates
    : dailyDates;
  const dtDates = rawDtDates.filter((dStr) => (
    invNumbers.some((invNum) => Number(dtCells[dStr]?.[invNum] || 0) > 0)
  ));

  dtDates.forEach((dStr, rIdx) => {
    const row = wsDt.getRow(5 + rIdx);
    row.height = 19;
    const dc = row.getCell(1);
    dc.value = dStr;
    dc.fill = DATE_COL_FILL;
    dc.font = DATE_COL_FONT;
    dc.alignment = { vertical: "middle", horizontal: "center" };
    dc.border = THIN_BORDER;

    const dayObj = dtCells[dStr] || {};
    invNumbers.forEach((invNum, cIdx) => {
      const cell = row.getCell(2 + cIdx);
      cell.border = THIN_BORDER;
      cell.alignment = { vertical: "middle", horizontal: "center" };
      const mins = Number(dayObj[invNum] || 0);
      if (mins > 0) {
        cell.value = Math.round(mins * 100) / 100;
        cell.numFmt = '0.00" mins."';
        cell.fill = mins >= 120 ? DOWNTIME_FILL.severe : (mins >= 30 ? DOWNTIME_FILL.medium : DOWNTIME_FILL.mild);
        cell.font = {
          name: "Calibri",
          size: 9.5,
          bold: mins >= 30,
          color: { argb: mins >= 120 ? "FFB91C1C" : (mins >= 30 ? "FFC2410C" : "FF854D0E") },
        };
      } else {
        cell.value = "";
      }
    });
  });

  wsDt.views = [{ state: "frozen", xSplit: 1, ySplit: 4 }];

  const arrBuf = await wb.xlsx.writeBuffer();
  return Buffer.from(arrBuf);
}

/**
 * 2. Tidy 3-Sheet Single-Inverter Passport Workbook (.xlsx)
 *    - Sheet 1: Summary
 *    - Sheet 2: Stages (N1-N4)
 *    - Sheet 3: Critical Alarms
 */
async function buildSingleInverterPassportXlsx(passportData) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date();

  const inv = passportData?.inverter || {};
  const pillars = Object.values(inv.pillars || {});

  // Sheet 1: Summary & Pillars
  const sumRows = [
    { item: `Inverter ${inv.inverter || ""}`, status: inv.tier_label || "Offline", health_pct: inv.health_pct, detail: inv.top_findings?.[0]?.text || "Normal" },
    ...pillars.map((p) => ({
      item: p.label,
      status: p.tier_label,
      health_pct: p.health_pct,
      detail: (p.findings || []).map((f) => f.text).join("; ") || "Normal",
    })),
  ];
  _addCleanTableSheet(wb, {
    name: "Summary",
    tierColKey: "status",
    columns: [
      { key: "item", label: "Subsystem", width: 26 },
      { key: "status", label: "Status", width: 12, align: "center" },
      { key: "health_pct", label: "Health %", width: 11, numFmt: "0.0" },
      { key: "detail", label: "Findings", width: 56 },
    ],
    rows: sumRows,
  });

  // Sheet 2: Stages (N1-N4)
  const stageRows = (inv.nodes || []).map((st) => ({
    stage: `N${st.slave}`,
    status: st.configured ? (st.tier === "eol" ? "Urgent" : st.tier === "aging" ? "Degraded" : st.tier === "watch" ? "Watch" : st.tier === "healthy" ? "Healthy" : "Offline") : "Disabled",
    health_pct: st.health_pct,
    temp_ci: st.temp_ci_c,
    peer_dt: st.peer_temp_delta_c,
    iac_imbal: st.iac_imbalance_pct,
    vac_imbal: st.vac_imbalance_pct,
    alarms: st.critical_alarm_episodes || 0,
    issue: st.top_issue || "",
  }));
  _addCleanTableSheet(wb, {
    name: "Stages (N1-N4)",
    tierColKey: "status",
    columns: [
      { key: "stage", label: "Stage", width: 8, align: "center" },
      { key: "status", label: "Status", width: 12, align: "center" },
      { key: "health_pct", label: "Health %", width: 11, numFmt: "0.0" },
      { key: "temp_ci", label: "TempCI °C", width: 11, numFmt: "0.0" },
      { key: "peer_dt", label: "Peer ΔT °C", width: 11, numFmt: "+0.0;-0.0;0.0" },
      { key: "iac_imbal", label: "Iac Imbal %", width: 12, numFmt: "0.00" },
      { key: "vac_imbal", label: "Vac Imbal %", width: 12, numFmt: "0.00" },
      { key: "alarms", label: "Critical Alarms", width: 14, numFmt: "#,##0" },
      { key: "issue", label: "Top Finding", width: 42 },
    ],
    rows: stageRows,
  });

  // Sheet 3: Critical Alarms
  const alRows = (passportData?.recent_critical_alarms || []).map((a) => ({
    ts: _fmtManilaTs(a.ts),
    stage: `N${a.unit}`,
    code: a.alarm_hex,
    alarm: (a.critical_labels || []).join(" + "),
    duration_min: a.live ? null : Math.round(((a.duration_s || 0) / 60) * 10) / 10,
    status: a.live ? "LIVE" : "Cleared",
  }));
  _addCleanTableSheet(wb, {
    name: "Critical Alarms",
    tierColKey: "status",
    columns: [
      { key: "ts", label: "Date / Time", width: 18, align: "center" },
      { key: "stage", label: "Stage", width: 8, align: "center" },
      { key: "code", label: "Code", width: 10, align: "center" },
      { key: "alarm", label: "Critical Alarm", width: 42 },
      { key: "duration_min", label: "Duration (min)", width: 15, numFmt: "0.0" },
      { key: "status", label: "Status", width: 10, align: "center" },
    ],
    rows: alRows,
  });

  // Sheet 4: PMS & Spare Parts
  const passMaintRows = (passportData?.maintenance_log || []).map((m) => ({
    date: _fmtManilaDate(m.performed_at_ms),
    type: _maintTypeLabel(m.record_type),
    stage: m.slave ? `N${m.slave}` : "All Stages",
    part_code: m.part_code || "",
    qty: m.qty != null && Number.isFinite(Number(m.qty)) ? Number(m.qty) : "",
    action: m.action_type || "",
    subsystem: m.subsystem || "all",
    performed_by: m.performed_by || "",
    notes: m.notes || "",
  }));
  _addCleanTableSheet(wb, {
    name: "PMS & Spare Parts",
    columns: [
      { key: "date", label: "Date", width: 13, align: "center" },
      { key: "type", label: "Type", width: 14, align: "center" },
      { key: "stage", label: "Stage", width: 11, align: "center" },
      { key: "part_code", label: "Part / Ref", width: 18, align: "center" },
      { key: "qty", label: "Qty", width: 7, numFmt: "#,##0.##" },
      { key: "action", label: "Action / Replacement", width: 34 },
      { key: "subsystem", label: "Subsystem", width: 14, align: "center" },
      { key: "performed_by", label: "Performed By", width: 26 },
      { key: "notes", label: "Details / Checklist", width: 58 },
    ],
    rows: passMaintRows,
  });

  const arrBuf = await wb.xlsx.writeBuffer();
  return Buffer.from(arrBuf);
}

/**
 * 3. Tidy IGBT Modules Fleet Workbook (.xlsx)
 */
async function buildIgbtFleetXlsx(igbtData) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date();

  const rows = (igbtData?.nodes || []).map((n) => ({
    inverter: `Inverter ${n.inverter}`,
    stage: `N${n.slave}`,
    status: n.tier ? (n.tier === "eol" ? "Urgent" : n.tier === "aging" ? "Degraded" : n.tier === "watch" ? "Watch" : "Healthy") : "Offline",
    health_pct: n.health_score != null ? Math.round((100 - n.health_score) * 10) / 10 : null,
    frama: n.counts?.frama || 0,
    thermal: n.counts?.thermal || 0,
    pi_sat: n.counts?.pi_sat || 0,
    temp_c: n.current_state?.temp_c ?? null,
    iac_imbal: n.current_state?.iac_imbalance_pct ?? null,
    yoy_drift: n.current_state?.temp_delta_yoy_c ?? null,
    last_event: n.last_event?.motive_label || "—",
  }));

  _addCleanTableSheet(wb, {
    name: "IGBT Modules",
    tierColKey: "status",
    columns: [
      { key: "inverter", label: "Inverter", width: 13 },
      { key: "stage", label: "Stage", width: 8, align: "center" },
      { key: "status", label: "Status", width: 12, align: "center" },
      { key: "health_pct", label: "Health %", width: 11, numFmt: "0.0" },
      { key: "frama", label: "FRAMA", width: 9, numFmt: "#,##0" },
      { key: "thermal", label: "Thermal", width: 9, numFmt: "#,##0" },
      { key: "pi_sat", label: "PI Sat", width: 9, numFmt: "#,##0" },
      { key: "temp_c", label: "TempCI °C", width: 11, numFmt: "0.0" },
      { key: "iac_imbal", label: "Iac Imbal %", width: 12, numFmt: "0.00" },
      { key: "yoy_drift", label: "YoY Drift °C", width: 12, numFmt: "+0.00;-0.00;0.00" },
      { key: "last_event", label: "Last Event", width: 22 },
    ],
    rows,
  });

  const arrBuf = await wb.xlsx.writeBuffer();
  return Buffer.from(arrBuf);
}

/**
 * 4. Tidy AC Contactor (K1) Fleet Workbook (.xlsx)
 */
async function buildContactorFleetXlsx(ctData) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date();

  const rows = (ctData?.nodes || []).map((n) => ({
    inverter: `Inverter ${n.inverter}`,
    stage: `N${n.slave}`,
    status: n.tier ? (n.tier === "eol" ? "Urgent" : n.tier === "aging" ? "Degraded" : n.tier === "watch" ? "Watch" : "Healthy") : "Offline",
    health_pct: n.health_score != null ? Math.round((100 - n.health_score) * 10) / 10 : null,
    stops: n.counts?.contactor || 0,
    chatter: n.counts?.chatter || 0,
    vac_imbal: n.current_state?.vac_imbalance_pct ?? null,
    conex_total: n.current_state?.conexiones_total ?? null,
    last_event: n.last_event?.motive_label || "—",
  }));

  _addCleanTableSheet(wb, {
    name: "AC Contactor (K1)",
    tierColKey: "status",
    columns: [
      { key: "inverter", label: "Inverter", width: 13 },
      { key: "stage", label: "Stage", width: 8, align: "center" },
      { key: "status", label: "Status", width: 12, align: "center" },
      { key: "health_pct", label: "Health %", width: 11, numFmt: "0.0" },
      { key: "stops", label: "K1 Stops", width: 10, numFmt: "#,##0" },
      { key: "chatter", label: "Chatter", width: 10, numFmt: "#,##0" },
      { key: "vac_imbal", label: "Vac Imbal %", width: 12, numFmt: "0.00" },
      { key: "conex_total", label: "Conex Lifetime", width: 15, numFmt: "#,##0" },
      { key: "last_event", label: "Last Event", width: 22 },
    ],
    rows,
  });

  const arrBuf = await wb.xlsx.writeBuffer();
  return Buffer.from(arrBuf);
}

module.exports = {
  buildFleetInverterHealthXlsx,
  buildSingleInverterPassportXlsx,
  buildIgbtFleetXlsx,
  buildContactorFleetXlsx,
};
