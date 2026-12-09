"use strict";

/**
 * inverterHealthXlsx.js — Tidy, Minimal ExcelJS Workbook Generators
 *
 * Clean, zero-bloat spreadsheets with no oversized banners or redundant add-ons:
 *   1. buildFleetInverterHealthXlsx(fleetData)
 *      - Sheet 1: Daily Health   (Inverter 1..27 rows × Date columns M/D/YYYY, color-coded)
 *      - Sheet 2: Summary        (27-row concise health summary)
 *      - Sheet 3: Critical Alarms (field-inspection & >=5 min downtime alarms only)
 *   2. buildSingleInverterPassportXlsx(passportData)
 *      - Sheet 1: Summary
 *      - Sheet 2: Stages (N1-N4)
 *      - Sheet 3: Critical Alarms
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

function _fmtManilaTs(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return "";
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function _fmtShortDate(isoYmd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoYmd || ""));
  if (!m) return String(isoYmd || "");
  return `${Number(m[2])}/${Number(m[3])}/${Number(m[1])}`;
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

// Clean solid matrix fills matching the requested spreadsheet style
const MATRIX_TIER_STYLE = {
  healthy: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF00B050" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } } },
  watch:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFC000" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF111827" } } },
  aging:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFED7D31" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } } },
  eol:     { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFE11D48" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } } },
  offline: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFD9D9D9" } }, font: { name: "Calibri", size: 9, color: { argb: "FF595959" } } },
  pms:     { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF0EA5E9" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } } },
  spare:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF6366F1" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } } },
};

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

/**
 * 1. Tidy 3-Sheet Inverter Health Workbook (.xlsx)
 *    - Sheet 1: Daily Health    (Inverter 1..27 × Date columns, solid status color fill)
 *    - Sheet 2: Summary         (27-row fleet health summary)
 *    - Sheet 3: Critical Alarms (field-inspection & >=5 min downtime alarms only)
 */
async function buildFleetInverterHealthXlsx(fleetData) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date();

  const inverters = [...(fleetData?.inverters || [])].sort((a, b) => a.inverter - b.inverter);
  const expEvents = fleetData?.export_events || {};
  const matrix = expEvents.daily_matrix || null;

  // ── Sheet 1: Daily Health Matrix (Inverter 1..27 × Dates) ──
  const wsMatrix = wb.addWorksheet("Daily Health");
  const todayIso = new Date((fleetData?.generated_at_ms || Date.now()) + 8 * 3600 * 1000)
    .toISOString()
    .slice(0, 10);
  const dates = (Array.isArray(matrix?.dates) && matrix.dates.length > 0)
    ? matrix.dates
    : [todayIso];
  const cellsByInv = matrix?.cells || {};

  wsMatrix.getColumn(1).width = 13;
  const hdr = wsMatrix.getRow(1);
  hdr.height = 20;
  hdr.getCell(1).value = "";
  dates.forEach((dStr, idx) => {
    const colIdx = 2 + idx;
    const cell = hdr.getCell(colIdx);
    cell.value = _fmtShortDate(dStr);
    cell.font = { name: "Calibri", size: 10, color: { argb: "FF111827" } };
    cell.alignment = { vertical: "middle", horizontal: "center" };
    wsMatrix.getColumn(colIdx).width = 11;
  });

  inverters.forEach((inv, rIdx) => {
    const row = wsMatrix.getRow(2 + rIdx);
    row.height = 19;
    const nameCell = row.getCell(1);
    nameCell.value = `Inverter ${inv.inverter}`;
    nameCell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF111827" } };
    nameCell.alignment = { vertical: "middle", horizontal: "left" };

    const invDayMap = cellsByInv[inv.inverter] || {};
    dates.forEach((dStr, dIdx) => {
      const cell = row.getCell(2 + dIdx);
      const entry = invDayMap[dStr] || (dStr === todayIso ? { tier: inv.tier, health_pct: inv.health_pct } : null);
      cell.border = THIN_BORDER;
      if (!entry) return;

      const tier = entry.tier || "offline";
      const st = MATRIX_TIER_STYLE[tier] || MATRIX_TIER_STYLE.offline;
      cell.fill = st.fill;
      cell.font = st.font;
      cell.alignment = { vertical: "middle", horizontal: "center" };
      if (tier === "pms" || tier === "spare") {
        cell.value = entry.maint_tag || (tier === "pms" ? "PMS" : "PART");
      } else if (tier === "offline") {
        cell.value = entry.maint_tag ? `OFF·${entry.maint_tag}` : "OFF";
      } else if (entry.health_pct != null && Number.isFinite(Number(entry.health_pct))) {
        const pct = `${Math.round(Number(entry.health_pct))}%`;
        cell.value = entry.maint_tag ? `${pct}·${entry.maint_tag}` : pct;
      }
    });
  });

  // Compact single-row legend two rows below Inverter 27
  const legendRow = wsMatrix.getRow(inverters.length + 4);
  legendRow.height = 18;
  legendRow.getCell(1).value = "Legend";
  legendRow.getCell(1).font = { name: "Calibri", size: 9, bold: true, color: { argb: "FF595959" } };
  const legendItems = [
    ["Healthy (75–100%)", MATRIX_TIER_STYLE.healthy],
    ["Watch (50–74%)", MATRIX_TIER_STYLE.watch],
    ["Degraded (25–49%)", MATRIX_TIER_STYLE.aging],
    ["Urgent (0–24%)", MATRIX_TIER_STYLE.eol],
    ["Offline", MATRIX_TIER_STYLE.offline],
    ["PMS", MATRIX_TIER_STYLE.pms],
    ["Spare / PB", MATRIX_TIER_STYLE.spare],
  ];
  legendItems.forEach(([txt, st], idx) => {
    const c = legendRow.getCell(2 + idx);
    c.value = txt;
    c.fill = st.fill;
    c.font = st.font;
    c.alignment = { vertical: "middle", horizontal: "center" };
  });

  wsMatrix.views = [{ state: "frozen", xSplit: 1, ySplit: 1 }];

  // ── Sheet 2: Summary (27 inverters, concise all-time columns) ──
  const summaryRows = inverters.map((inv) => {
    const isOff = inv.tier === "offline" || (inv.future_proofing?.configured_stages ?? 0) === 0;
    const pVal = (k) => (isOff ? "" : inv.pillars?.[k]?.health_pct ?? "");
    const hc = inv.historical_context || {};
    const newPbs = (hc.new_power_blocks || []).map((pb) => `N${pb.slave}`).join(", ");
    return {
      inverter: `Inverter ${inv.inverter}`,
      status: inv.tier_label,
      health_pct: inv.health_pct,
      stages: `${inv.future_proofing?.configured_stages ?? 0}/4`,
      igbt_pct: pVal("igbt"),
      ac_pct: pVal("ac_switchgear"),
      cool_pct: pVal("cooling"),
      dc_pct: pVal("dc_insulation"),
      ctrl_pct: pVal("control_comms"),
      crit_alarms: inv.critical_alarms?.total_episodes || 0,
      pms_count: hc.pms_count || 0,
      last_pms: hc.last_pms_date || "",
      spares_count: hc.spare_parts_count || 0,
      new_pbs: newPbs,
      primary_issue: inv.top_findings?.[0]?.text || "Normal",
    };
  });

  _addCleanTableSheet(wb, {
    name: "Summary",
    tierColKey: "status",
    columns: [
      { key: "inverter", label: "Inverter", width: 13, align: "left" },
      { key: "status", label: "Status", width: 12, align: "center" },
      { key: "health_pct", label: "Health %", width: 11, numFmt: "0.0" },
      { key: "stages", label: "Stages", width: 9, align: "center" },
      { key: "igbt_pct", label: "IGBT %", width: 10, numFmt: "0.0" },
      { key: "ac_pct", label: "AC/K1 %", width: 10, numFmt: "0.0" },
      { key: "cool_pct", label: "Cooling %", width: 11, numFmt: "0.0" },
      { key: "dc_pct", label: "DC %", width: 10, numFmt: "0.0" },
      { key: "ctrl_pct", label: "Control %", width: 11, numFmt: "0.0" },
      { key: "crit_alarms", label: "Critical Alarms", width: 14, numFmt: "#,##0" },
      { key: "pms_count", label: "PMS Done", width: 10, numFmt: "#,##0" },
      { key: "last_pms", label: "Last PMS", width: 13, align: "center" },
      { key: "spares_count", label: "Spare Parts", width: 12, numFmt: "#,##0" },
      { key: "new_pbs", label: "New PB", width: 12, align: "center" },
      { key: "primary_issue", label: "Primary Issue", width: 48 },
    ],
    rows: summaryRows,
  });

  // ── Sheet 3: Critical Alarms (Field-Inspection & >=5 min Downtime Only) ──
  const alarmRows = (expEvents.critical_alarms || []).map((a) => ({
    ts: _fmtManilaTs(a.ts),
    inverter: `Inverter ${a.inverter}`,
    stage: `N${a.unit}`,
    code: a.alarm_hex,
    alarm: a.critical_labels,
    duration_min: a.live ? null : Math.round(((a.duration_s || 0) / 60) * 10) / 10,
    status: a.live ? "LIVE" : "Cleared",
  }));

  _addCleanTableSheet(wb, {
    name: "Critical Alarms",
    tierColKey: "status",
    columns: [
      { key: "ts", label: "Date / Time", width: 18, align: "center" },
      { key: "inverter", label: "Inverter", width: 13, align: "left" },
      { key: "stage", label: "Stage", width: 8, align: "center" },
      { key: "code", label: "Code", width: 10, align: "center" },
      { key: "alarm", label: "Critical Alarm", width: 42 },
      { key: "duration_min", label: "Duration (min)", width: 15, numFmt: "0.0" },
      { key: "status", label: "Status", width: 10, align: "center" },
    ],
    rows: alarmRows,
  });

  // ── Sheet 4: PMS & Spare Parts (All-Time History 2025 -> Present) ──
  const maintRows = (expEvents.maintenance_log || []).map((m) => ({
    date: _fmtManilaDate(m.performed_at_ms),
    type: _maintTypeLabel(m.record_type),
    inverter: `Inverter ${m.inverter}`,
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
      { key: "inverter", label: "Inverter", width: 13, align: "left" },
      { key: "stage", label: "Stage", width: 11, align: "center" },
      { key: "part_code", label: "Part / Ref", width: 18, align: "center" },
      { key: "qty", label: "Qty", width: 7, numFmt: "#,##0.##" },
      { key: "action", label: "Action / Replacement", width: 34 },
      { key: "subsystem", label: "Subsystem", width: 14, align: "center" },
      { key: "performed_by", label: "Performed By", width: 26 },
      { key: "notes", label: "Details / Checklist", width: 58 },
    ],
    rows: maintRows,
  });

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
    zmin: st.zmin_kohm,
    yield_pct: st.peer_yield_pct,
    iac_imbal: st.iac_imbalance_pct,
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
      { key: "zmin", label: "Zmin (kΩ)", width: 11, numFmt: "#,##0" },
      { key: "yield_pct", label: "Yield %", width: 10, numFmt: "0.0" },
      { key: "iac_imbal", label: "Iac Imbal %", width: 12, numFmt: "0.00" },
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
