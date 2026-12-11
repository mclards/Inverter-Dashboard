"use strict";

/**
 * inverterHealthXlsx.js — Executive, Cross-Linked ExcelJS Workbook Generators
 *
 *   1. buildFleetInverterHealthXlsx(fleetData) — 6-Sheet All-Time Fleet Workbook
 *      All cross-sheet metrics are synchronized via live Excel formulas (with cached results)
 *      so every number across all 6 tabs coincides 100%. All chronological matrices display
 *      NEWEST AT TOP -> OLDEST AT BOTTOM so current status is visible immediately.
 *      - Sheet 1: Fleet Overview   (KPI cards, grouped headers, 27-row urgency table, live links to all sheets, totals footer)
 *      - Sheet 2: Health Summary   (RANKING, Latest Health, Status Tier, Active Nodes, newest-first Date × Inv + Fleet Avg)
 *      - Sheet 3: PMS History      (Total PMS, Latest PMS, newest-first Period × Inv + Fleet Completion %)
 *      - Sheet 4: CMS History      (Total CMS, Latest CMS, newest-first non-empty Date × Inv)
 *      - Sheet 5: Alarms History   (Ranking, Total Critical, HW Degrading Raw, HW Scored, newest-first non-empty Date × Inv)
 *      - Sheet 6: Downtime         (Ranking, Total DT Mins & Hrs, newest-first non-empty Date × Inv + Daily Total)
 *   2. buildSingleInverterPassportXlsx(passportData)
 *   3. buildIgbtFleetXlsx(igbtData)
 *   4. buildContactorFleetXlsx(ctData)
 */

const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const inverterHealth = require("./inverterHealth");

// Map raw INGECON SUN PMax Spanish firmware stop-reason codes to clear English labels
const STOP_EVENT_LABELS = {
  MOTIVO_PARO_VIN:              "Low DC Input Voltage",
  MOTIVO_PARO_FRED:             "Grid Frequency Trip",
  MOTIVO_PARO_VRED:             "Grid Voltage Trip",
  MOTIVO_PARO_VARISTORES:       "Surge Varistor Fault",
  MOTIVO_PARO_AISL_DC:          "DC Insulation Fault",
  MOTIVO_PARO_AISLAMIENTO:      "DC Insulation Fault",
  MOTIVO_PARO_IAC_EFICAZ:       "RMS AC Overcurrent",
  MOTIVO_PARO_TEMPERATURA:      "Overtemperature Trip",
  MOTIVO_PARO_TEMP_CI:          "IGBT Overtemperature Trip",
  MOTIVO_PARO_TEMP_TR:          "Transformer Overtemperature",
  MOTIVO_PARO_TEMP_AUX:         "Auxiliary Overtemperature",
  MOTIVO_PARO_CONFIGURACION:    "Configuration Stop",
  MOTIVO_PARO_MANUAL:           "Manual Stop",
  MOTIVO_PARO_PARO_MANUAL:      "Manual Stop",
  MOTIVO_PARO_BAJA_VPV_MED:     "Low Average PV Voltage",
  MOTIVO_PARO_HW_DESCX2:        "Hardware Protection Trip",
  MOTIVO_PARO_FRAMA1:           "IGBT Phase Overcurrent (FRAMA1)",
  MOTIVO_PARO_FRAMA2:           "IGBT Phase Overcurrent (FRAMA2)",
  MOTIVO_PARO_FRAMA3:           "IGBT Phase Overcurrent (FRAMA3)",
  MOTIVO_PARO_MAX_IAC_INST:     "Instantaneous Overcurrent",
  MOTIVO_PARO_CARGA_FIRMWARE:   "Firmware Load Stop",
  MOTIVO_PARO_ERROR_LEC_ADC:    "ADC Read Error",
  MOTIVO_PARO_CONSUMO_POTENCIA: "Low Power / Standby Stop",
  MOTIVO_PARO_FUS_DC:           "Blown DC Fuse",
  MOTIVO_PARO_DES_AC:           "AC Unbalance / Disconnect",
  MOTIVO_PARO_MAGNETO:          "AC Breaker / Magneto Trip",
  MOTIVO_PARO_CONTACTOR:        "AC Contactor (K1) Trip",
  MOTIVO_PARO_RESET_WD:         "Watchdog Reset",
  MOTIVO_PARO_PI_ANA_SAT:       "PI Current Saturation Trip",
  MOTIVO_PARO_LATENCIA_ADC:     "ADC Latency Fault",
  MOTIVO_PARO_ERROR_FATAL:      "Fatal Inverter Fault",
  FRAMA1:                       "IGBT Phase Overcurrent (FRAMA1)",
  FRAMA2:                       "IGBT Phase Overcurrent (FRAMA2)",
  FRAMA3:                       "IGBT Phase Overcurrent (FRAMA3)",
};

function _humanizeStopEvent(raw) {
  const s = String(raw || "").trim();
  if (!s || s === "—" || s === "-") return "—";
  const key = s.toUpperCase();
  if (STOP_EVENT_LABELS[key]) return STOP_EVENT_LABELS[key];
  if (key.startsWith("MOTIVO_PARO_")) {
    return key
      .slice("MOTIVO_PARO_".length)
      .split("_")
      .filter(Boolean)
      .map((w) => w.charAt(0) + w.slice(1).toLowerCase())
      .join(" ");
  }
  return s;
}

function _sanitizeConexLifetime(raw) {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1_000_000) return null;
  return Math.round(n);
}

// Formula-injection neutralizer (mirrors server/exporter.js safety)
function _safeCell(v) {
  if (v == null) return "";
  if (typeof v === "number") return Number.isFinite(v) ? v : "";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  const s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) return `'${s}`;
  return s;
}

// Sanitize a bulleted multiline block safely without prefixing ugly leading quotes
function _safeBulletBlock(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.replace(/^[\t\r]+/, "").trim();
      if (!trimmed) return "";
      if (/^[-•]\s+/.test(trimmed)) {
        const body = trimmed.replace(/^[-•]\s+/, "").replace(/^[=+@\t\r]+/, "");
        return `- ${body}`;
      }
      return `- ${trimmed.replace(/^[=+\-@\t\r]+/, "")}`;
    })
    .filter(Boolean)
    .join("\n");
}

// Format an array of cell lines: plain single line, or '- ' bulleted when multiple lines
function _formatCellLines(lines) {
  const clean = (Array.isArray(lines) ? lines : [lines])
    .flatMap((v) => String(v == null ? "" : v).split(/\r?\n/))
    .map((s) => s.trim())
    .filter(Boolean);
  if (clean.length === 0) return "";
  if (clean.length === 1) return _safeCell(clean[0]);
  return _safeBulletBlock(clean.join("\n"));
}

function _colLetter(colIdx) {
  let n = Number(colIdx);
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function _fmtManilaTs(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return "";
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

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

function _pmsPeriodRank(period) {
  const m = /^(\d{4})-(Q[1-4]|AS|US)$/i.exec(String(period || "").trim());
  if (!m) return 0;
  const yr = Number(m[1]) || 0;
  const order = { Q1: 1, Q2: 2, Q3: 3, Q4: 4, AS: 5, US: 6 };
  return yr * 10 + (order[m[2].toUpperCase()] || 0);
}

function _isPeriodAfterDecomm(periodStr, sinceDate) {
  if (!sinceDate || !/^\d{4}-\d{2}-\d{2}$/.test(String(sinceDate))) return false;
  const pRank = _pmsPeriodRank(periodStr);
  if (!pRank) return false;
  const yr = Number(String(sinceDate).slice(0, 4));
  const mo = Number(String(sinceDate).slice(5, 7));
  const q = Math.min(4, Math.max(1, Math.ceil(mo / 3)));
  return pRank > (yr * 10 + q);
}

/**
 * Estimate wrapped line count and safe row height (points) for one or more text cells
 * so Excel never clips proportional Calibri text horizontally or vertically.
 */
function _estimateWrappedLines(text, colWidth, fontSize = 10, bold = false) {
  const s = String(text ?? "");
  if (!s) return 1;
  // Calibrated to real Microsoft Excel proportional Calibri metrics (width unit = 11pt digit)
  const scale = (Number(fontSize) / 10) * (bold ? 1.09 : 1.0) * 0.88;
  const usableChars = Math.max(6, Math.floor((Math.max(6, Number(colWidth || 12)) - 1.5) / scale));
  let totalLines = 0;
  for (const rawLine of s.split(/\r?\n/)) {
    if (!rawLine) {
      totalLines += 1;
      continue;
    }
    // Simulate word wrapping so long words near right edge count accurately
    const words = rawLine.split(/\s+/);
    let curLen = 0;
    let lines = 1;
    for (const w of words) {
      if (!w) continue;
      if (w.length > usableChars) {
        if (curLen > 0) { lines++; curLen = 0; }
        lines += Math.ceil(w.length / usableChars) - 1;
        curLen = w.length % usableChars || usableChars;
      } else if (curLen === 0) {
        curLen = w.length;
      } else if (curLen + 1 + w.length <= usableChars) {
        curLen += 1 + w.length;
      } else {
        lines++;
        curLen = w.length;
      }
    }
    totalLines += Math.max(1, lines);
  }
  return Math.max(1, totalLines);
}

function _maxSingleLineChars(text) {
  const s = String(text ?? "");
  if (!s) return 0;
  let maxLen = 0;
  for (const line of s.split(/\r?\n/)) {
    if (line.length > maxLen) maxLen = line.length;
  }
  return maxLen;
}

function _adaptedLineColWidth(maxChars, { minWidth = 24, maxWidth = 185, fontSize = 9.5 } = {}) {
  const charScale = (Number(fontSize) / 10) * 1.0; // Calibri ~0.95 Excel width units per char at 9.5pt
  return Math.max(minWidth, Math.min(maxWidth, Math.ceil(maxChars * charScale) + 5));
}

function _calcRowHeightFromCells(specs, { minHeight = 19, maxHeight = 390, lineHeight = 13.5, pad = 6 } = {}) {
  let maxLines = 1;
  for (const sp of specs) {
    if (!sp || sp.text == null || sp.text === "") continue;
    const lines = _estimateWrappedLines(sp.text, sp.colW, sp.fontSize || 10, Boolean(sp.bold));
    if (lines > maxLines) maxLines = lines;
  }
  return Math.min(maxHeight, Math.max(minHeight, Math.round((maxLines * lineHeight + pad) * 10) / 10));
}

// ─── Refined Vibrant Engineering Palette & Borders ──────────────────────────

const THIN_BORDER = {
  top:    { style: "thin", color: { argb: "FFCBD5E1" } },
  left:   { style: "thin", color: { argb: "FFCBD5E1" } },
  bottom: { style: "thin", color: { argb: "FFCBD5E1" } },
  right:  { style: "thin", color: { argb: "FFCBD5E1" } },
};

const SOFT_BORDER = {
  top:    { style: "thin", color: { argb: "FFE2E8F0" } },
  left:   { style: "thin", color: { argb: "FFE2E8F0" } },
  bottom: { style: "thin", color: { argb: "FFE2E8F0" } },
  right:  { style: "thin", color: { argb: "FFE2E8F0" } },
};

const FOOTER_BORDER = {
  top:    { style: "medium", color: { argb: "FF1D4ED8" } },
  bottom: { style: "thin",   color: { argb: "FF0F172A" } },
  left:   { style: "thin",   color: { argb: "FF334155" } },
  right:  { style: "thin",   color: { argb: "FF334155" } },
};

const BODY_FONT        = { name: "Calibri", size: 10, color: { argb: "FF1E293B" } };
const TITLE_BAR_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
const TITLE_BAR_FONT   = { name: "Calibri", size: 13.5, bold: true, color: { argb: "FFFFFFFF" } };
const SUBTITLE_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
const SUBTITLE_FONT    = { name: "Calibri", size: 9.5, color: { argb: "FF334155" } };
const SUBTITLE_BORDER  = {
  top:    { style: "thin",   color: { argb: "FFE2E8F0" } },
  left:   { style: "thin",   color: { argb: "FFE2E8F0" } },
  right:  { style: "thin",   color: { argb: "FFE2E8F0" } },
  bottom: { style: "medium", color: { argb: "FF1D4ED8" } },
};
const MATRIX_HDR_FILL  = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } };
const MATRIX_HDR_FONT  = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
const SECTION_HDR_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } };
const SECTION_HDR_FONT = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } };
const FOOTER_FILL      = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
const FOOTER_FONT      = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
const RANK_ROW_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };
const TOTAL_ROW_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
const NOTE_ROW_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
const ZEBRA_ROW_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
const DATE_COL_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
const DATE_COL_FONT    = { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F172A" } };
const MUTED_DASH_FONT  = { name: "Calibri", size: 9.5, color: { argb: "FF94A3B8" } };

// Refined vibrant 6-level heatmap palette (high contrast, crisp engineering hues)
const HEALTH_CELL_STYLE = {
  very_healthy:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF16A34A" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } } },
  healthy:        { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF65C466" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } } },
  watch:          { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFACC15" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF111827" } } },
  degraded:       { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFF97316" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } } },
  urgent:         { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFDC2626" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } } },
  offline:        { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF64748B" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } } },
  decommissioned: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF334155" } }, font: { name: "Calibri", size: 9,   bold: true, italic: true, color: { argb: "FFE2E8F0" } } },
};

function _healthCellStyleFor(tier, healthPct) {
  if (tier === "decommissioned") return HEALTH_CELL_STYLE.decommissioned;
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
  zero:   { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCFCE7" } },
  low:    { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF08A" } },
  medium: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDBA74" } },
  high:   { type: "pattern", pattern: "solid", fgColor: { argb: "FFFCA5A5" } },
};

const DOWNTIME_FILL = {
  mild:   { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF08A" } },
  medium: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDBA74" } },
  severe: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFCA5A5" } },
};

const PMS_DONE_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FFBBF7D0" } };
const PMS_DECOMM_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFCBD5E1" } };
const CMS_EVENT_FILL  = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF3C7" } };
const CMS_NEWPB_FILL  = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCFCE7" } };
const CMS_DECOMM_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } };

// Rich semantic status pills for summary & drilldown tables
const TABLE_TIER_STYLE = {
  healthy:          { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFBBF7D0" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF166534" } } },
  watch:            { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDE68A" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF92400E" } } },
  aging:            { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDBA74" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF9A3412" } } },
  degraded:         { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDBA74" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF9A3412" } } },
  eol:              { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF991B1B" } } },
  urgent:           { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF991B1B" } } },
  offline:          { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF475569" } } },
  "out of service": { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF991B1B" } } },
  decommissioned:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFCBD5E1" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF334155" } } },
  live:             { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF991B1B" } } },
};

function _applyPrintSetup(ws, printTitlesRow = null) {
  ws.pageSetup = {
    paperSize: 9, // A4
    orientation: "landscape",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    margins: { left: 0.35, right: 0.35, top: 0.45, bottom: 0.45, header: 0.2, footer: 0.2 },
    ...(printTitlesRow ? { printTitlesRow } : {}),
  };
}

function _writeSheetTitleBlock(ws, totalCols, title, subtitle) {
  const spanEnd = Math.max(2, totalCols);
  const r1 = ws.getRow(1);
  r1.height = 28;
  ws.mergeCells(1, 1, 1, spanEnd);
  const c1 = r1.getCell(1);
  c1.value = title;
  c1.fill = TITLE_BAR_FILL;
  c1.font = TITLE_BAR_FONT;
  c1.alignment = { vertical: "middle", horizontal: "left", indent: 1 };

  const r2 = ws.getRow(2);
  r2.height = 19;
  ws.mergeCells(2, 1, 2, spanEnd);
  const c2 = r2.getCell(1);
  c2.value = subtitle;
  c2.fill = SUBTITLE_FILL;
  c2.font = SUBTITLE_FONT;
  c2.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  for (let col = 1; col <= spanEnd; col++) {
    r2.getCell(col).border = SUBTITLE_BORDER;
    r2.getCell(col).fill = SUBTITLE_FILL;
  }

  ws.getRow(3).height = 8;
}

function _writeInverterHeaderRow(ws, rowIdx, firstColLabel, invNumbers, colWidth, extraRightCol = null) {
  const hdr = ws.getRow(rowIdx);
  hdr.height = 25;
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

  if (extraRightCol) {
    const rColIdx = 2 + invNumbers.length;
    const rc = hdr.getCell(rColIdx);
    rc.value = extraRightCol.label;
    rc.fill = TITLE_BAR_FILL;
    rc.font = MATRIX_HDR_FONT;
    rc.border = THIN_BORDER;
    rc.alignment = { vertical: "middle", horizontal: "center" };
    ws.getColumn(rColIdx).width = extraRightCol.width || 13;
  }
}

function _writeCompactLegendRow(ws, rowIdx, items, totalCols) {
  const row = ws.getRow(rowIdx);
  row.height = 24;
  const lbl = row.getCell(1);
  lbl.value = "LEGEND";
  lbl.fill = RANK_ROW_FILL;
  lbl.font = { name: "Calibri", size: 9, bold: true, color: { argb: "FF334155" } };
  lbl.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  lbl.border = THIN_BORDER;

  let col = 2;
  for (const item of items) {
    const span = Math.max(1, Number(item.span || 1));
    const endCol = Math.min(totalCols, col + span - 1);
    if (col > totalCols) break;
    if (endCol > col) ws.mergeCells(rowIdx, col, rowIdx, endCol);
    const bClr = item.borderColor || "FF94A3B8";
    const pillBorder = {
      top:    { style: "thin", color: { argb: bClr } },
      left:   { style: "thin", color: { argb: bClr } },
      bottom: { style: "thin", color: { argb: bClr } },
      right:  { style: "thin", color: { argb: bClr } },
    };
    for (let k = col; k <= endCol; k++) {
      const ck = row.getCell(k);
      if (item.fill) ck.fill = item.fill;
      ck.border = pillBorder;
    }
    const c = row.getCell(col);
    c.value = item.label;
    c.font = item.font || { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF1E293B" } };
    c.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    col = endCol + 1;
  }
}

function _addCleanTableSheet(wb, { name, title, subtitle, tabColor, columns, rows, tierColKey = null }) {
  const ws = wb.addWorksheet(name.slice(0, 31), tabColor ? { properties: { tabColor: { argb: tabColor } } } : undefined);
  const colCount = Math.max(1, columns.length);
  const hasBanner = Boolean(title);
  const hdrRowIdx = hasBanner ? 4 : 1;

  if (hasBanner) {
    _writeSheetTitleBlock(ws, colCount, title, subtitle || "");
  }

  const resolvedWidths = columns.map((col) => {
    const baseW = col.width || 14;
    if (!col.autoFitLine) return baseW;
    let maxCh = _maxSingleLineChars(col.label);
    for (const rowObj of rows) {
      const raw = rowObj[col.key];
      if (typeof raw === "string" && raw) {
        const safe = raw.includes("\n") ? _formatCellLines([raw]) : _safeCell(raw);
        const l = _maxSingleLineChars(safe);
        if (l > maxCh) maxCh = l;
      }
    }
    return _adaptedLineColWidth(maxCh, { minWidth: baseW, maxWidth: col.maxWidth || 115, fontSize: 10 });
  });

  const hdrRow = ws.getRow(hdrRowIdx);
  hdrRow.height = 26;
  columns.forEach((col, i) => {
    const cell = hdrRow.getCell(i + 1);
    cell.value = col.label;
    cell.fill = MATRIX_HDR_FILL;
    cell.font = MATRIX_HDR_FONT;
    cell.border = THIN_BORDER;
    cell.alignment = { vertical: "middle", horizontal: col.align || "center", wrapText: true };
    ws.getColumn(i + 1).width = resolvedWidths[i];
  });

  rows.forEach((rowObj, rIdx) => {
    const r = ws.getRow(hdrRowIdx + 1 + rIdx);
    const zebra = rIdx % 2 === 1 ? ZEBRA_ROW_FILL : null;
    const wrapSpecs = [];
    columns.forEach((col, cIdx) => {
      const cell = r.getCell(cIdx + 1);
      const raw = rowObj[col.key];
      const safeVal = (typeof raw === "string" && raw.includes("\n"))
        ? _formatCellLines([raw])
        : _safeCell(raw);
      cell.value = safeVal;
      cell.font = BODY_FONT;
      cell.border = SOFT_BORDER;
      if (zebra) cell.fill = zebra;
      if (col.numFmt && typeof raw === "number" && Number.isFinite(raw)) {
        cell.numFmt = col.numFmt;
      }
      const colW = resolvedWidths[cIdx];
      const isStr = typeof safeVal === "string" && safeVal.length > 0;
      const shouldWrap = Boolean(col.wrap) || (isStr && (safeVal.includes("\n") || safeVal.length > Math.max(10, colW - 3)));
      cell.alignment = {
        vertical: "middle",
        horizontal: col.align || (typeof raw === "number" ? "right" : "left"),
        ...(shouldWrap ? { wrapText: true } : {}),
      };
      if (shouldWrap && isStr) {
        wrapSpecs.push({ text: safeVal, colW, fontSize: 10, bold: false });
      }
      if (tierColKey && col.key === tierColKey && raw) {
        const st = TABLE_TIER_STYLE[String(raw).toLowerCase()];
        if (st) {
          cell.fill = st.fill;
          cell.font = st.font;
          cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
        }
      }
    });
    r.height = wrapSpecs.length > 0
      ? _calcRowHeightFromCells(wrapSpecs, { minHeight: 20, maxHeight: 380, lineHeight: 14.2, pad: 6 })
      : 20;
  });

  ws.views = [{ state: "frozen", xSplit: 1, ySplit: hdrRowIdx }];
  _applyPrintSetup(ws, `${hdrRowIdx}:${hdrRowIdx}`);
  return ws;
}

/**
 * 1. 6-Sheet Cross-Linked All-Time Inverter Health Workbook (.xlsx)
 */
async function buildFleetInverterHealthXlsx(fleetData, opts = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;

  const plantName = String(opts?.plantName || "ADSI Solar Plant").trim().toUpperCase();
  const urgencyOrder = (inv) => {
    if (inv?.future_proofing?.is_out_of_service) return -1;
    const t = inv?.tier;
    return t === "eol" ? 0 : t === "aging" ? 1 : t === "watch" ? 2 : t === "healthy" ? 3 : t === "offline" ? 4 : 5;
  };
  const invertersByUrgency = [...(fleetData?.inverters || [])].sort((a, b) => {
    const ta = urgencyOrder(a);
    const tb = urgencyOrder(b);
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
  const invCount = invNumbers.length;
  const invByNum = new Map(inverters.map((i) => [Number(i.inverter), i]));
  const invColByNum = new Map(invNumbers.map((n, idx) => [n, _colLetter(2 + idx)]));
  const uiRowByInv = new Map(invertersByUrgency.map((inv, idx) => [Number(inv.inverter), 11 + idx]));

  const expEvents = fleetData?.export_events || {};
  const dailyMatrix = expEvents.daily_matrix || {};
  const pmsMatrix = expEvents.pms_matrix || {};
  const cmsMatrix = expEvents.cms_matrix || {};
  const alarmsDaily = expEvents.alarms_daily || {};
  const downtimeDaily = expEvents.downtime_daily || {};

  const todayIso = _fmtManilaDate(fleetData?.generated_at_ms || Date.now());
  const generatedPht = _fmtManilaTs(fleetData?.generated_at_ms || Date.now());
  const s = fleetData?.summary || {};
  const cov = fleetData?.history_coverage || {};
  const lostMwStr = (Number(s.lost_capacity_kw || 0) / 1000).toFixed(2);
  const decommMwStr = (Number(s.decommissioned_capacity_kw || 0) / 1000).toFixed(2);
  const spanStr = cov.earliest_date
    ? `Since ${cov.earliest_date} (${cov.archive_shard_count || 0} archive shard${cov.archive_shard_count === 1 ? "" : "s"})`
    : todayIso;

  // ── Pre-compute unified authoritative datasets so ALL 6 sheets coincide 100% ──

  // PMS rows: keep populated rows + all Q1..Q4, sorted NEWEST PERIOD AT TOP -> OLDEST AT BOTTOM
  const rawPmsRows = Array.isArray(pmsMatrix.rows) ? pmsMatrix.rows : [];
  const pmsRows = rawPmsRows
    .filter((pr) => {
      const hasAny = Object.values(pr?.datesByInv || {}).some(Boolean);
      if (hasAny) return true;
      return /Q[1-4]$/i.test(String(pr?.period || ""));
    })
    .sort((a, b) => _pmsPeriodRank(b.period) - _pmsPeriodRank(a.period));

  const pmsCountByInv = {};
  const latestPmsByInv = {};
  for (const invNum of invNumbers) {
    pmsCountByInv[invNum] = 0;
    latestPmsByInv[invNum] = "";
  }
  for (const pr of pmsRows) {
    const map = pr?.datesByInv || {};
    for (const invNum of invNumbers) {
      const d = map[invNum];
      if (d) {
        pmsCountByInv[invNum]++;
        if (!latestPmsByInv[invNum] || d > latestPmsByInv[invNum]) latestPmsByInv[invNum] = d;
      }
    }
  }
  const totalPmsFleet = Object.values(pmsCountByInv).reduce((a, b) => a + b, 0);

  // CMS rows: non-empty dates only, sorted NEWEST DATE AT TOP -> OLDEST AT BOTTOM
  const cmsCells = cmsMatrix.cells || {};
  const cmsDates = (Array.isArray(cmsMatrix.dates) ? cmsMatrix.dates : [])
    .filter((dStr) => invNumbers.some((invNum) => Boolean(cmsCells[dStr]?.[invNum])))
    .sort()
    .reverse();

  const cmsCountByInv = {};
  const latestCmsByInv = {};
  for (const invNum of invNumbers) {
    cmsCountByInv[invNum] = 0;
    latestCmsByInv[invNum] = "";
  }
  for (const dStr of cmsDates) {
    const dayObj = cmsCells[dStr] || {};
    for (const invNum of invNumbers) {
      if (dayObj[invNum]) {
        cmsCountByInv[invNum] += String(dayObj[invNum]).split(/\r?\n/).filter(Boolean).length;
        if (!latestCmsByInv[invNum] || dStr > latestCmsByInv[invNum]) latestCmsByInv[invNum] = dStr;
      }
    }
  }
  const totalCmsFleet = Object.values(cmsCountByInv).reduce((a, b) => a + b, 0);

  // Alarms rows: non-empty solar-window >=5s dates only, NEWEST DATE AT TOP -> OLDEST AT BOTTOM
  const alarmsCells = alarmsDaily.cells || {};
  const rawDailyDates = (Array.isArray(dailyMatrix.dates) && dailyMatrix.dates.length > 0)
    ? dailyMatrix.dates
    : [todayIso];
  const rawAlarmDates = (Array.isArray(alarmsDaily.dates) && alarmsDaily.dates.length > 0)
    ? alarmsDaily.dates
    : rawDailyDates;
  const alarmDates = rawAlarmDates
    .filter((dStr) => invNumbers.some((invNum) => Array.isArray(alarmsCells[dStr]?.[invNum]) && alarmsCells[dStr][invNum].length > 0))
    .sort()
    .reverse();
  const alarmRankByInv = alarmsDaily.rank_by_inv || {};
  const alarmTotalByInv = alarmsDaily.total_by_inv || {};
  const alarmCriticalRawByInv = alarmsDaily.critical_by_inv || {};
  const hwScoredByInv = {};
  for (const invNum of invNumbers) {
    hwScoredByInv[invNum] = invByNum.get(invNum)?.critical_alarms?.total_episodes || 0;
  }
  const totalHwScoredFleet = Object.values(hwScoredByInv).reduce((a, b) => a + b, 0);

  // Downtime rows: non-empty solar-window downtime dates only, NEWEST DATE AT TOP -> OLDEST AT BOTTOM
  const dtCells = downtimeDaily.cells || {};
  const rawDtDates = (Array.isArray(downtimeDaily.dates) && downtimeDaily.dates.length > 0)
    ? downtimeDaily.dates
    : rawDailyDates;
  const dtDates = rawDtDates
    .filter((dStr) => invNumbers.some((invNum) => Number(dtCells[dStr]?.[invNum] || 0) > 0))
    .sort()
    .reverse();
  const dtRankByInv = downtimeDaily.rank_by_inv || {};
  // Sum directly from displayed dtDates so sheet total ALWAYS coincides 100% with daily rows
  const dtTotalByInv = {};
  for (const invNum of invNumbers) dtTotalByInv[invNum] = 0;
  for (const dStr of dtDates) {
    const dayObj = dtCells[dStr] || {};
    for (const invNum of invNumbers) {
      const m = Math.round(Number(dayObj[invNum] || 0) * 100) / 100;
      if (m > 0) dtTotalByInv[invNum] = Math.round((dtTotalByInv[invNum] + m) * 100) / 100;
    }
  }
  const totalDtMinFleet = Math.round(Object.values(dtTotalByInv).reduce((a, b) => a + b, 0) * 100) / 100;

  // Daily Health dates: non-empty dates only, NEWEST DATE AT TOP -> OLDEST AT BOTTOM
  const healthCellsByInv = dailyMatrix.cells || {};
  const dailyDates = rawDailyDates
    .filter((dStr) => dStr === todayIso || invNumbers.some((invNum) => Boolean(healthCellsByInv[invNum]?.[dStr])))
    .sort()
    .reverse();

  // Compute active-only fleet average health (matches Dashboard KPI & =AVERAGE(F11:F37) when Offline="OFF" / Decommissioned="DECOMM")
  const activeHealthVals = invertersByUrgency
    .filter((inv) => inv.tier !== "offline" && inv.tier !== "decommissioned" && (inv.future_proofing?.configured_stages ?? 0) > 0 && inv.health_pct != null && Number.isFinite(Number(inv.health_pct)))
    .map((inv) => Math.round(Number(inv.health_pct) * 10) / 10);
  const fleetAvgHealthNum = activeHealthVals.length > 0
    ? Math.round((activeHealthVals.reduce((a, b) => a + b, 0) / activeHealthVals.length) * 10) / 10
    : null;

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 1: Fleet Overview (Executive Scorecard + Cross-Linked Priority Table)
  // ═══════════════════════════════════════════════════════════════════════════
  const wsUi = wb.addWorksheet("Fleet Overview", { properties: { tabColor: { argb: "FF0F172A" } } });
  const uiCols = [
    { key: "rank",    label: "#",                  width: 8,    align: "center" },
    { key: "inv",     label: "Inverter",           width: 12.5, align: "left"   },
    { key: "ip",      label: "IP Address",         width: 15,   align: "center" },
    { key: "status",  label: "Status",             width: 16,   align: "center" },
    { key: "health",  label: "Health %",           width: 11,   align: "center" },
    { key: "trend",   label: "7d Change",          width: 10.5, align: "center" },
    { key: "nodes",   label: "Nodes",              width: 10.5, align: "center" },
    { key: "n1",      label: "N1",                 width: 8.5,  align: "center" },
    { key: "n2",      label: "N2",                 width: 8.5,  align: "center" },
    { key: "n3",      label: "N3",                 width: 8.5,  align: "center" },
    { key: "n4",      label: "N4",                 width: 8.5,  align: "center" },
    { key: "igbt",    label: "IGBT",               width: 9.5,  align: "center" },
    { key: "ac",      label: "AC / K1",            width: 10,   align: "center" },
    { key: "cool",    label: "Cooling",            width: 10,   align: "center" },
    { key: "alarms",  label: "HW Alarms",          width: 13,   align: "center" },
    { key: "dt",      label: "Downtime",           width: 12.5, align: "center" },
    { key: "pms",     label: "Last PMS",           width: 12.5, align: "center" },
    { key: "cms",     label: "CMS",                width: 8.5,  align: "center" },
    { key: "issue",   label: "Primary Issue",      width: 58,   align: "left"   },
    { key: "action",  label: "Recommended Action", width: 62,   align: "left"   },
  ];
  uiCols.forEach((col, i) => { wsUi.getColumn(i + 1).width = col.width; });

  _writeSheetTitleBlock(
    wsUi,
    uiCols.length,
    `${plantName} - INVERTER FLEET HEALTH OVERVIEW`,
    `Window: ${fleetData?.window_label || "All History"} (${spanStr}) | Weights: Capacity 34%, IGBT 33%, AC/K1 23%, Cooling 10% | Generated: ${generatedPht} PHT`,
  );

  // Rows 4–5: Executive 2-Row KPI Metric Cards (live Excel formulas!)
  const dataStartRow = 11;
  const dataEndRow = dataStartRow + Math.max(0, invertersByUrgency.length - 1);
  const kpiLabelRow = wsUi.getRow(4);
  const kpiValRow = wsUi.getRow(5);
  kpiLabelRow.height = 18;
  kpiValRow.height = 28;

  const urgentCnt   = invertersByUrgency.filter((i) => i.tier === "eol").length;
  const degradedCnt = invertersByUrgency.filter((i) => i.tier === "aging").length;
  const watchCnt    = invertersByUrgency.filter((i) => i.tier === "watch").length;
  const healthyCnt  = invertersByUrgency.filter((i) => i.tier === "healthy").length;
  const offlineCnt  = invertersByUrgency.filter((i) => i.tier === "offline").length;
  const decommCnt   = invertersByUrgency.filter((i) => i.tier === "decommissioned").length;

  const kpiCards = [
    {
      c1: 1, c2: 2, label: "URGENT",
      val: invertersByUrgency.length > 0 ? { formula: `COUNTIF(D${dataStartRow}:D${dataEndRow},"Urgent")`, result: urgentCnt } : 0,
      numFmt: "#,##0", fill: "FFFEE2E2", lblClr: "FF991B1B", valClr: "FFDC2626", bClr: "FFFCA5A5",
    },
    {
      c1: 3, c2: 3, label: "DEGRADED",
      val: invertersByUrgency.length > 0 ? { formula: `COUNTIF(D${dataStartRow}:D${dataEndRow},"Degraded")`, result: degradedCnt } : 0,
      numFmt: "#,##0", fill: "FFFFEDD5", lblClr: "FF9A3412", valClr: "FFEA580C", bClr: "FFFDBA74",
    },
    {
      c1: 4, c2: 4, label: "WATCH",
      val: invertersByUrgency.length > 0 ? { formula: `COUNTIF(D${dataStartRow}:D${dataEndRow},"Watch")`, result: watchCnt } : 0,
      numFmt: "#,##0", fill: "FFFEF3C7", lblClr: "FF92400E", valClr: "FFD97706", bClr: "FFFCD34D",
    },
    {
      c1: 5, c2: 6, label: "HEALTHY",
      val: invertersByUrgency.length > 0 ? { formula: `COUNTIF(D${dataStartRow}:D${dataEndRow},"Healthy")`, result: healthyCnt } : 0,
      numFmt: "#,##0", fill: "FFDCFCE7", lblClr: "FF166534", valClr: "FF16A34A", bClr: "FF86EFAC",
    },
    {
      c1: 7, c2: 8, label: decommCnt > 0 ? "OFFLINE / DECOMM" : "OFFLINE",
      val: invertersByUrgency.length > 0
        ? {
            formula: decommCnt > 0
              ? `COUNTIF(D${dataStartRow}:D${dataEndRow},"Offline")+COUNTIF(D${dataStartRow}:D${dataEndRow},"Out of Service")+COUNTIF(D${dataStartRow}:D${dataEndRow},"Decommissioned")`
              : `COUNTIF(D${dataStartRow}:D${dataEndRow},"Offline")+COUNTIF(D${dataStartRow}:D${dataEndRow},"Out of Service")`,
            result: offlineCnt + decommCnt,
          }
        : 0,
      numFmt: "#,##0", fill: "FFF1F5F9", lblClr: "FF475569", valClr: "FF334155", bClr: "FFCBD5E1",
    },
    {
      c1: 9, c2: 10, label: "FLEET AVG",
      val: activeHealthVals.length > 0 ? { formula: `AVERAGE(E${dataStartRow}:E${dataEndRow})`, result: fleetAvgHealthNum } : "-",
      numFmt: '0.0"%"', fill: "FFDBEAFE", lblClr: "FF1E40AF", valClr: "FF1D4ED8", bClr: "FF93C5FD",
    },
    {
      c1: 11, c2: 14, label: "ACTIVE NODES",
      val: `${s.total_active_stages || 0} / ${s.total_bays || invCount * 4} (-${lostMwStr} MW max)`,
      fill: "FFEFF6FF", lblClr: "FF1E3A8A", valClr: "FF1E3A5F", bClr: "FFBFDBFE", valSize: 10.5,
    },
    {
      c1: 15, c2: 16, label: "HARDWARE ALARMS",
      val: invertersByUrgency.length > 0 ? { formula: `SUM(O${dataStartRow}:O${dataEndRow})`, result: totalHwScoredFleet } : 0,
      numFmt: "#,##0", fill: "FFFEE2E2", lblClr: "FF991B1B", valClr: "FFDC2626", bClr: "FFFCA5A5",
    },
    {
      c1: 17, c2: 18, label: "TOTAL DOWNTIME",
      val: invertersByUrgency.length > 0 ? { formula: `SUM(P${dataStartRow}:P${dataEndRow})/60`, result: Math.round((totalDtMinFleet / 60) * 10) / 10 } : 0,
      numFmt: '#,##0.0" hrs"', fill: "FFFEF3C7", lblClr: "FF92400E", valClr: "FFB45309", bClr: "FFFCD34D",
    },
    {
      c1: 19, c2: 19, label: "MAINTENANCE HISTORY",
      val: `${totalPmsFleet} PMS, ${totalCmsFleet} CMS${decommCnt > 0 ? `, ${decommCnt} Decomm.` : ""}`,
      fill: "FFECFDF5", lblClr: "FF065F46", valClr: "FF047857", bClr: "FF6EE7B7", valSize: 10,
    },
    {
      c1: 20, c2: 20, label: "DATA COVERAGE",
      val: `${fleetData?.window_label || "All History"} (${spanStr})`,
      fill: "FFF8FAFC", lblClr: "FF334155", valClr: "FF0F172A", bClr: "FFCBD5E1", valSize: 10,
    },
  ];

  for (const card of kpiCards) {
    if (card.c2 > card.c1) {
      wsUi.mergeCells(4, card.c1, 4, card.c2);
      wsUi.mergeCells(5, card.c1, 5, card.c2);
    }
    const cardFill = { type: "pattern", pattern: "solid", fgColor: { argb: card.fill } };
    for (let col = card.c1; col <= card.c2; col++) {
      const topC = kpiLabelRow.getCell(col);
      const botC = kpiValRow.getCell(col);
      topC.fill = cardFill;
      botC.fill = cardFill;
      topC.border = {
        top:   { style: "thin", color: { argb: card.bClr } },
        left:  col === card.c1 ? { style: "thin", color: { argb: card.bClr } } : undefined,
        right: col === card.c2 ? { style: "thin", color: { argb: card.bClr } } : undefined,
      };
      botC.border = {
        bottom: { style: "medium", color: { argb: card.bClr } },
        left:   col === card.c1 ? { style: "thin", color: { argb: card.bClr } } : undefined,
        right:  col === card.c2 ? { style: "thin", color: { argb: card.bClr } } : undefined,
      };
    }
    const lc = kpiLabelRow.getCell(card.c1);
    lc.value = card.label;
    lc.font = { name: "Calibri", size: 8.5, bold: true, color: { argb: card.lblClr } };
    lc.alignment = { vertical: "middle", horizontal: "center", wrapText: true };

    const vc = kpiValRow.getCell(card.c1);
    vc.value = card.val;
    vc.font = { name: "Calibri", size: card.valSize || 13, bold: true, color: { argb: card.valClr } };
    vc.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    if (card.numFmt) vc.numFmt = card.numFmt;
  }

  wsUi.getRow(6).height = 8;

  // Row 7: Vibrant Status Legend (matching N1-N4 node badge colors)
  const NODE_SQUARE_STYLE = {
    healthy: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF16A34A" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } } },
    watch:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFF59E0B" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF111827" } } },
    aging:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFEA580C" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } } },
    eol:     { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFDC2626" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } } },
    offline: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } }, font: { name: "Calibri", size: 9, color: { argb: "FF64748B" } } },
  };
  _writeCompactLegendRow(
    wsUi,
    7,
    [
      { label: "Healthy (75-100%)", span: 2, ...NODE_SQUARE_STYLE.healthy, borderColor: "FF15803D" },
      { label: "Watch (50-74%)",    span: 2, ...NODE_SQUARE_STYLE.watch,   borderColor: "FFD97706" },
      { label: "Degraded (25-49%)", span: 2, ...NODE_SQUARE_STYLE.aging,   borderColor: "FFC2410C" },
      { label: "Urgent (0-24%)",    span: 2, ...NODE_SQUARE_STYLE.eol,     borderColor: "FFB91C1C" },
      { label: "Empty / Inactive",  span: 2, ...NODE_SQUARE_STYLE.offline, borderColor: "FFCBD5E1" },
      { label: "+% Improving (7d)", span: 3, fill: NOTE_ROW_FILL, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF15803D" } }, borderColor: "FFCBD5E1" },
      { label: "-% Worsening (7d)", span: 3, fill: NOTE_ROW_FILL, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFDC2626" } }, borderColor: "FFCBD5E1" },
      { label: "Alarm, Downtime, PMS, and CMS columns reference their detail sheets", span: 3, fill: NOTE_ROW_FILL, font: { name: "Calibri", size: 8.5, italic: true, color: { argb: "FF475569" } }, borderColor: "FFCBD5E1" },
    ],
    uiCols.length,
  );

  wsUi.getRow(8).height = 8;

  // Row 9: Distinct Engineering Super-Headers
  const superRow = wsUi.getRow(9);
  superRow.height = 20;
  const superGroups = [
    { c1: 1,  c2: 3,  label: "ASSET",                     fill: "FF334155" },
    { c1: 4,  c2: 6,  label: "OVERALL HEALTH",            fill: "FF1E3A5F" },
    { c1: 7,  c2: 11, label: "POWER NODES (N1–N4)",       fill: "FF0F766E" },
    { c1: 12, c2: 14, label: "SUBSYSTEM HEALTH",          fill: "FF1D4ED8" },
    { c1: 15, c2: 18, label: "RELIABILITY & MAINTENANCE", fill: "FF3730A3" },
    { c1: 19, c2: 20, label: "ENGINEERING ASSESSMENT",    fill: "FF0F172A" },
  ];
  for (const g of superGroups) {
    if (g.c2 > g.c1) wsUi.mergeCells(9, g.c1, 9, g.c2);
    const fill = { type: "pattern", pattern: "solid", fgColor: { argb: g.fill } };
    for (let col = g.c1; col <= g.c2; col++) {
      const c = superRow.getCell(col);
      c.fill = fill;
      c.border = {
        top:    { style: "thin", color: { argb: "FF0F172A" } },
        bottom: { style: "thin", color: { argb: "FFFFFFFF" } },
        left:   col === g.c1 ? { style: "thin", color: { argb: "FFFFFFFF" } } : undefined,
        right:  col === g.c2 ? { style: "thin", color: { argb: "FFFFFFFF" } } : undefined,
      };
    }
    const hc = superRow.getCell(g.c1);
    hc.value = g.label;
    hc.font = { name: "Calibri", size: 8.5, bold: true, color: { argb: "FFFFFFFF" } };
    hc.alignment = { vertical: "middle", horizontal: "center" };
  }

  // Row 10: Crisp Navy Column Headers (Zero AutoFilter Arrows Clipping Text)
  const uiHdr = wsUi.getRow(10);
  uiHdr.height = 26;
  uiCols.forEach((col, i) => {
    const cell = uiHdr.getCell(i + 1);
    cell.value = col.label;
    cell.fill = MATRIX_HDR_FILL;
    cell.font = MATRIX_HDR_FONT;
    cell.alignment = { vertical: "middle", horizontal: col.align, wrapText: true };
    cell.border = THIN_BORDER;
  });

  const PILLAR_FONT_COLOR = {
    eol: "FFB91C1C",
    aging: "FFC2410C",
    watch: "FFA16207",
    healthy: "FF64748B",
  };

  const uiRowHeightJobs = [];
  let maxIssueLineChars = 0;
  let maxActionLineChars = 0;

  invertersByUrgency.forEach((inv, idx) => {
    const r = wsUi.getRow(dataStartRow + idx);
    const invNum = Number(inv.inverter);
    const invCol = invColByNum.get(invNum) || _colLetter(1 + invNum);
    const isDecomm = inv.tier === "decommissioned";
    const isOff = isDecomm || inv.tier === "offline" || (inv.future_proofing?.configured_stages ?? 0) === 0;
    const rowBg = idx % 2 === 1 ? ZEBRA_ROW_FILL : null;

    const setC = (colIdx, val, cellOpts = {}) => {
      const c = r.getCell(colIdx);
      c.value = val;
      c.border = SOFT_BORDER;
      c.alignment = {
        vertical: "middle",
        horizontal: cellOpts.align || uiCols[colIdx - 1].align,
        ...(cellOpts.wrapText ? { wrapText: true } : {}),
      };
      c.font = cellOpts.font || BODY_FONT;
      if (cellOpts.fill) c.fill = cellOpts.fill;
      else if (rowBg) c.fill = rowBg;
      if (cellOpts.numFmt) c.numFmt = cellOpts.numFmt;
      return c;
    };

    setC(1, idx + 1, { font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF64748B" } } });
    setC(2, `INV ${String(invNum).padStart(2, "0")}`, { font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F172A" } } });
    setC(3, _safeCell(inv.ip || ""), { font: { name: "Calibri", size: 9.5, color: { argb: "FF475569" } } });

    const tierLblKey = String(inv.tier_label || inv.tier || "offline").toLowerCase();
    const tierSt = TABLE_TIER_STYLE[tierLblKey] || TABLE_TIER_STYLE[String(inv.tier || "offline").toLowerCase()] || TABLE_TIER_STYLE.offline;
    setC(4, inv.tier_label || "Offline", { fill: tierSt.fill, font: tierSt.font });

    if (!isOff && inv.health_pct != null && Number.isFinite(Number(inv.health_pct))) {
      const hp = Math.round(Number(inv.health_pct) * 10) / 10;
      setC(5, hp, {
        numFmt: '0.0"%"',
        font: { name: "Calibri", size: 10, bold: true, color: tierSt.font.color },
      });
    } else if (isDecomm) {
      setC(5, "DECOMM", { font: { name: "Calibri", size: 9, bold: true, italic: true, color: { argb: "FF475569" } } });
    } else {
      setC(5, "OFF", { font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF64748B" } } });
    }

    const tDir = inv.trend?.direction || "stable";
    const d7Risk = inv.trend?.delta_7d;
    if (!isOff && !isDecomm && d7Risk != null && Number.isFinite(Number(d7Risk)) && tDir !== "stable") {
      // Health % change is the inverse of risk change (+ = health improved, - = health worsened)
      const healthDelta = Math.round(-Number(d7Risk) * 10) / 10;
      const trendClr = healthDelta > 0 ? "FF15803D" : "FFDC2626";
      setC(6, healthDelta, {
        numFmt: '+0.0"%";-0.0"%";"-"',
        font: { name: "Calibri", size: 9.5, bold: true, color: { argb: trendClr } },
      });
    } else {
      setC(6, "-", { font: MUTED_DASH_FONT });
    }

    const cfgStages = inv.future_proofing?.configured_stages ?? 0;
    const totBays = inv.future_proofing?.total_bays ?? 4;
    if (isDecomm) {
      setC(7, "DECOMM", { font: { name: "Calibri", size: 9, bold: true, italic: true, color: { argb: "FF64748B" } } });
    } else {
      setC(7, `${cfgStages}/${totBays}`, {
        font: { name: "Calibri", size: 9.5, bold: cfgStages < totBays, color: { argb: cfgStages === 0 ? "FF64748B" : cfgStages < totBays ? "FFC2410C" : "FF334155" } },
      });
    }

    // N1–N4 node health squares
    const nodeBySlave = new Map((inv.nodes || []).map((n) => [Number(n.slave), n]));
    for (let sl = 1; sl <= 4; sl++) {
      const st = nodeBySlave.get(sl);
      if (!st || !st.configured) {
        setC(7 + sl, "—", { fill: NODE_SQUARE_STYLE.offline.fill, font: NODE_SQUARE_STYLE.offline.font });
      } else {
        const sq = NODE_SQUARE_STYLE[st.tier] || NODE_SQUARE_STYLE.offline;
        const val = st.health_pct != null && Number.isFinite(Number(st.health_pct)) ? `${Math.round(Number(st.health_pct))}%` : "OFF";
        setC(7 + sl, val, { fill: sq.fill, font: sq.font });
      }
    }

    // Hardware subsystems (IGBT, AC / K1, Cooling)
    [["igbt", 12], ["ac_switchgear", 13], ["cooling", 14]].forEach(([pk, cIdx]) => {
      const p = inv.pillars?.[pk];
      if (isOff || !p || p.health_pct == null) {
        setC(cIdx, "—", { font: MUTED_DASH_FONT });
      } else {
        const pct = Math.round(Number(p.health_pct));
        const clr = PILLAR_FONT_COLOR[p.tier] || "FF64748B";
        setC(cIdx, pct, {
          numFmt: '0"%"',
          font: { name: "Calibri", size: 9.5, bold: p.tier !== "healthy", color: { argb: clr } },
        });
      }
    });

    // Cross-linked Reliability & Maintenance columns (live Excel formulas -> exact coincidence!)
    const hwCnt = hwScoredByInv[invNum] || 0;
    setC(15, { formula: `'Alarms History'!${invCol}9`, result: hwCnt }, {
      numFmt: "#,##0",
      font: { name: "Calibri", size: 9.5, bold: hwCnt > 0, color: { argb: hwCnt > 0 ? "FFB91C1C" : "FF94A3B8" } },
    });

    const dtMin = dtTotalByInv[invNum] || 0;
    setC(16, { formula: `Downtime!${invCol}7`, result: dtMin }, {
      numFmt: '#,##0.0" m"',
      font: { name: "Calibri", size: 9.5, bold: dtMin >= 120, color: { argb: dtMin >= 120 ? "FFB91C1C" : (dtMin > 0 ? "FFC2410C" : "FF94A3B8") } },
    });

    const lpms = latestPmsByInv[invNum] || "—";
    setC(17, { formula: `'PMS History'!${invCol}7`, result: lpms }, {
      font: { name: "Calibri", size: 9.5, color: { argb: lpms !== "—" ? "FF15803D" : "FF94A3B8" } },
    });

    const cmsCnt = cmsCountByInv[invNum] || 0;
    setC(18, { formula: `'CMS History'!${invCol}6`, result: cmsCnt }, {
      numFmt: "#,##0",
      font: { name: "Calibri", size: 9.5, bold: cmsCnt >= 5, color: { argb: cmsCnt > 0 ? "FF334155" : "FF94A3B8" } },
    });

    const primaryBase = String(inv.top_findings?.[0]?.text || "Healthy — no active hardware faults");
    const primarySev = inv.top_findings?.[0]?.severity || "ok";
    const issueLines = [primaryBase];
    if (!isOff && !isDecomm) {
      // Surface secondary active non-capacity finding if present (e.g., high K1 cycling alongside missing nodes)
      const secondActive = (inv.top_findings || [])
        .slice(1)
        .find((f) => f && f.severity && f.severity !== "info" && f.text && f.text !== primaryBase);
      if (secondActive) {
        issueLines.push(secondActive.text);
      }
      // Explicitly explain HW Alarms column whenever hwCnt > 0 so alarm counts are never unexplained
      const breakdown = Array.isArray(inv.critical_alarms?.breakdown) ? inv.critical_alarms.breakdown : [];
      if (hwCnt > 0 && breakdown.length > 0) {
        const parts = breakdown.slice(0, 3).map((b) => {
          const nodesTag = Array.isArray(b.nodes) && b.nodes.length ? ` (${b.nodes.map((n) => `N${n}`).join(",")})` : "";
          return `${b.label} ×${b.episodes}${nodesTag}`;
        });
        if (breakdown.length > 3) parts.push(`+${breakdown.length - 3} more`);
        const latestDays = breakdown
          .map((b) => (b.live_active ? 0 : (b.days_since != null ? Number(b.days_since) : null)))
          .filter((d) => d != null && Number.isFinite(d))
          .sort((a, b) => a - b)[0];
        const recNote = latestDays === 0
          ? " — LIVE"
          : (latestDays != null && latestDays <= 15
              ? ` — active (${latestDays}d ago)`
              : (latestDays != null && latestDays <= 30
                  ? ` — monitoring (${latestDays}d ago)`
                  : (latestDays != null ? ` — last ${latestDays}d ago` : "")));
        issueLines.push(`HW Alarms (${hwCnt}): ${parts.join("; ")}${recNote}`);
      }
    }
    const primaryText = _formatCellLines(issueLines);
    const issueClr = primarySev === "urgent" ? "FFB91C1C" : (primarySev === "degraded" ? "FFC2410C" : (primarySev === "watch" ? "FF92400E" : "FF475569"));
    setC(19, primaryText, {
      wrapText: true,
      font: { name: "Calibri", size: 9.5, italic: primarySev === "info" && issueLines.length === 1, color: { argb: issueClr } },
    });

    const recBase =
      inv.recommended_actions?.[0]?.action ||
      (isDecomm
        ? "Decommissioned — electrically isolated; no restoration or PMS required."
        : (isOff ? "Inspect offline inverter / restore spare Power Blocks." : "Continue routine quarterly PMS."));
    const recLines = [recBase];
    if (!isOff && !isDecomm) {
      const secondRec = (inv.recommended_actions || [])
        .slice(1)
        .find((a) => a && a.action && a.action !== recBase);
      if (secondRec) {
        recLines.push(secondRec.action);
      } else if (hwCnt > 0 && Array.isArray(inv.critical_alarms?.breakdown) && inv.critical_alarms.breakdown.length > 0) {
        // Only append an Alarm check action for recent/unresolved alarms (<=60d or live);
        // older resolved alarms (>60d) stay documented in Primary Issue without cluttering Recommended Action.
        const recentAl = inv.critical_alarms.breakdown.find(
          (b) => b && (b.live_active || (b.days_since != null && Number(b.days_since) <= 60)),
        );
        const cleanLbl = String(recentAl?.label || "").replace(/[()]/g, "").trim();
        if (
          recentAl?.action &&
          recentAl.action.trim() !== recBase.trim() &&
          !recBase.toLowerCase().includes(cleanLbl.toLowerCase().slice(0, 12))
        ) {
          recLines.push(`Alarm check (${cleanLbl}): ${recentAl.action}`);
        }
      }
    }
    const recAction = _formatCellLines(recLines);
    setC(20, recAction, {
      wrapText: true,
      font: { name: "Calibri", size: 9.5, color: { argb: "FF334155" } },
    });

    maxIssueLineChars = Math.max(maxIssueLineChars, _maxSingleLineChars(primaryText));
    maxActionLineChars = Math.max(maxActionLineChars, _maxSingleLineChars(recAction));
    uiRowHeightJobs.push({ row: r, primaryText, recAction });
  });

  // Adapt Primary Issue & Recommended Action column widths to the longest single line
  // so individual bullets sit cleanly on one line and row heights stay minimal.
  const footerSummaryTxt = `${urgentCnt} Urgent, ${degradedCnt} Degraded, ${watchCnt} Watch, ${healthyCnt} Healthy, ${offlineCnt} Offline${decommCnt > 0 ? `, ${decommCnt} Decomm.` : ""}`;
  const footerCapTxt = `Lost Capacity: -${lostMwStr} MW max${decommCnt > 0 ? ` | Decomm.: -${decommMwStr} MW` : ""} | Total Downtime: ${(totalDtMinFleet / 60).toFixed(1)} hrs`;
  maxIssueLineChars = Math.max(maxIssueLineChars, _maxSingleLineChars(footerSummaryTxt));
  maxActionLineChars = Math.max(maxActionLineChars, _maxSingleLineChars(footerCapTxt));

  const issueColW = _adaptedLineColWidth(maxIssueLineChars, { minWidth: 58, maxWidth: 185, fontSize: 9.5 });
  const actionColW = _adaptedLineColWidth(maxActionLineChars, { minWidth: 62, maxWidth: 185, fontSize: 9.5 });
  uiCols[18].width = issueColW;
  uiCols[19].width = actionColW;
  wsUi.getColumn(19).width = issueColW;
  wsUi.getColumn(20).width = actionColW;

  const _fittedLineCount = (txt, colW) => {
    const usable = Math.max(12, Math.floor((colW - 3) / 0.95));
    let total = 0;
    for (const line of String(txt || "").split(/\r?\n/)) {
      total += Math.max(1, Math.ceil((line.length || 1) / usable));
    }
    return Math.max(1, total);
  };
  for (const job of uiRowHeightJobs) {
    const lines = Math.max(
      _fittedLineCount(job.primaryText, issueColW),
      _fittedLineCount(job.recAction, actionColW),
    );
    job.row.height = Math.min(160, Math.max(20, Math.round((lines * 13.8 + 6) * 10) / 10));
  }

  // Fleet Totals / Averages Footer Row
  const footerRowIdx = dataStartRow + invertersByUrgency.length;
  const fRow = wsUi.getRow(footerRowIdx);
  for (let col = 1; col <= uiCols.length; col++) {
    const fc = fRow.getCell(col);
    fc.fill = FOOTER_FILL;
    fc.font = FOOTER_FONT;
    fc.border = FOOTER_BORDER;
    fc.alignment = { vertical: "middle", horizontal: uiCols[col - 1].align, wrapText: col >= 19 };
  }
  fRow.getCell(1).value = "Total";
  fRow.getCell(2).value = `Fleet (${invCount})`;
  fRow.getCell(4).value = "Average";
  if (activeHealthVals.length > 0) {
    fRow.getCell(5).value = { formula: `AVERAGE(E${dataStartRow}:E${dataEndRow})`, result: fleetAvgHealthNum };
    fRow.getCell(5).numFmt = '0.0"%"';
  } else {
    fRow.getCell(5).value = "—";
  }
  fRow.getCell(7).value = `${s.total_active_stages || 0}/${s.total_bays || invCount * 4}`;

  const _avgPillar = (pk) => {
    const vals = invertersByUrgency
      .filter((i) => i.tier !== "offline" && i.tier !== "decommissioned" && (i.future_proofing?.configured_stages ?? 0) > 0 && i.pillars?.[pk]?.health_pct != null)
      .map((i) => Math.round(Number(i.pillars[pk].health_pct)));
    return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : null;
  };
  [["L", "igbt", 12], ["M", "ac_switchgear", 13], ["N", "cooling", 14]].forEach(([colL, pk, cIdx]) => {
    const avg = _avgPillar(pk);
    if (avg != null && invertersByUrgency.length > 0) {
      fRow.getCell(cIdx).value = { formula: `AVERAGE(${colL}${dataStartRow}:${colL}${dataEndRow})`, result: avg };
      fRow.getCell(cIdx).numFmt = '0"%"';
    } else {
      fRow.getCell(cIdx).value = "—";
    }
  });
  if (invertersByUrgency.length > 0) {
    fRow.getCell(15).value = { formula: `SUM(O${dataStartRow}:O${dataEndRow})`, result: totalHwScoredFleet };
    fRow.getCell(15).numFmt = "#,##0";
    fRow.getCell(16).value = { formula: `SUM(P${dataStartRow}:P${dataEndRow})`, result: totalDtMinFleet };
    fRow.getCell(16).numFmt = '#,##0.0" m"';
    fRow.getCell(17).value = `${totalPmsFleet} PMS`;
    fRow.getCell(18).value = { formula: `SUM(R${dataStartRow}:R${dataEndRow})`, result: totalCmsFleet };
    fRow.getCell(18).numFmt = "#,##0";
  }
  fRow.getCell(19).value = footerSummaryTxt;
  fRow.getCell(20).value = footerCapTxt;
  fRow.height = _calcRowHeightFromCells(
    [
      { text: footerSummaryTxt, colW: issueColW,  fontSize: 10, bold: true },
      { text: footerCapTxt,     colW: actionColW, fontSize: 10, bold: true },
    ],
    { minHeight: 24, maxHeight: 60, lineHeight: 14.5, pad: 8 },
  );

  wsUi.views = [{ state: "frozen", xSplit: 2, ySplit: 10 }];
  _applyPrintSetup(wsUi, "9:10");

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 2: Health Summary (NEWEST AT TOP -> OLDEST AT BOTTOM + Fleet Avg)
  // ═══════════════════════════════════════════════════════════════════════════
  const hsTotalCols = 2 + invCount; // Col A (Date) + Inv #1..#N + Fleet Avg
  const lastInvColL = _colLetter(1 + invCount);
  const hsAvgColIdx = 2 + invCount;
  const wsHealth = wb.addWorksheet("Health Summary", { properties: { tabColor: { argb: "FF16A34A" } } });
  wsHealth.getColumn(1).width = 16;

  _writeSheetTitleBlock(
    wsHealth,
    hsTotalCols,
    `${plantName} - DAILY INVERTER HEALTH MATRIX`,
    `Newest date at top | Ranking: 1 = highest health to ${invCount} = lowest | Latest row linked to Fleet Overview`,
  );

  _writeCompactLegendRow(
    wsHealth,
    4,
    [
      { label: "Very Healthy (85–100%)", span: 3, ...HEALTH_CELL_STYLE.very_healthy },
      { label: "Healthy (75–84%)",       span: 2, ...HEALTH_CELL_STYLE.healthy      },
      { label: "Watch (50–74%)",         span: 2, ...HEALTH_CELL_STYLE.watch        },
      { label: "Degraded (25–49%)",      span: 2, ...HEALTH_CELL_STYLE.degraded     },
      { label: "Urgent (0–24%)",         span: 2, ...HEALTH_CELL_STYLE.urgent       },
      { label: "Offline / 0 Nodes",      span: 2, ...HEALTH_CELL_STYLE.offline      },
      { label: "Decommissioned (DECOMM)", span: 3, ...HEALTH_CELL_STYLE.decommissioned },
    ],
    hsTotalCols,
  );
  wsHealth.getRow(5).height = 7;

  // Row 6: RANKING (1 = Healthiest -> active inverters ranked cleanly, decommissioned = "—")
  const rankByInv = dailyMatrix.rank_by_inv || {};
  const fallbackRankMap = {};
  if (Object.keys(rankByInv).length === 0 && inverters.length > 0) {
    let fbIdx = 1;
    [...inverters]
      .sort((a, b) => {
        const ao = a.tier === "decommissioned" ? 2 : (a.tier === "offline" ? 1 : 0);
        const bo = b.tier === "decommissioned" ? 2 : (b.tier === "offline" ? 1 : 0);
        if (ao !== bo) return ao - bo;
        return (b.health_pct ?? -1) - (a.health_pct ?? -1) || a.inverter - b.inverter;
      })
      .forEach((inv) => { fallbackRankMap[inv.inverter] = inv.tier === "decommissioned" ? null : fbIdx++; });
  }
  const activeInvTotal = Math.max(1, invCount - decommCnt);
  const rRank = wsHealth.getRow(6);
  rRank.height = 21;
  const rRankLbl = rRank.getCell(1);
  rRankLbl.value = "RANKING";
  rRankLbl.fill = RANK_ROW_FILL;
  rRankLbl.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F172A" } };
  rRankLbl.alignment = { vertical: "middle", horizontal: "center" };
  rRankLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const inv = invByNum.get(invNum);
    const c = rRank.getCell(2 + idx);
    const isDecomm = inv?.tier === "decommissioned";
    const rk = isDecomm ? "—" : (rankByInv[invNum] ?? fallbackRankMap[invNum] ?? "");
    c.value = rk;
    c.fill = RANK_ROW_FILL;
    c.border = THIN_BORDER;
    c.alignment = { vertical: "middle", horizontal: "center" };
    const isTop = typeof rk === "number" && rk <= 3;
    const isWorst = typeof rk === "number" && rk >= Math.max(4, activeInvTotal - 4);
    c.font = {
      name: "Calibri",
      size: 10,
      bold: !isDecomm,
      color: { argb: isDecomm ? "FF64748B" : (isTop ? "FF15803D" : isWorst ? "FFB91C1C" : "FF0F172A") },
    };
  });
  const rRankAvg = rRank.getCell(hsAvgColIdx);
  rRankAvg.value = "FLEET";
  rRankAvg.fill = TITLE_BAR_FILL;
  rRankAvg.font = { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } };
  rRankAvg.alignment = { vertical: "middle", horizontal: "center" };
  rRankAvg.border = THIN_BORDER;

  // Row 7: Latest Health % (live-linked to Fleet Overview Col E!)
  const rLatest = wsHealth.getRow(7);
  rLatest.height = 20;
  const rLatestLbl = rLatest.getCell(1);
  rLatestLbl.value = "Latest Health";
  rLatestLbl.fill = TOTAL_ROW_FILL;
  rLatestLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF1E293B" } };
  rLatestLbl.alignment = { vertical: "middle", horizontal: "center" };
  rLatestLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const inv = invByNum.get(invNum);
    const uiR = uiRowByInv.get(invNum);
    const c = rLatest.getCell(2 + idx);
    c.border = THIN_BORDER;
    c.alignment = { vertical: "middle", horizontal: "center" };
    const isDecomm = inv?.tier === "decommissioned";
    const isOff = !inv || isDecomm || inv.tier === "offline" || (inv.future_proofing?.configured_stages ?? 0) === 0 || inv.health_pct == null;
    if (isDecomm) {
      c.value = uiR ? { formula: `'Fleet Overview'!E${uiR}`, result: "DECOMM" } : "DECOMM";
      c.fill = HEALTH_CELL_STYLE.decommissioned.fill;
      c.font = HEALTH_CELL_STYLE.decommissioned.font;
    } else if (isOff) {
      c.value = uiR ? { formula: `'Fleet Overview'!E${uiR}`, result: "OFF" } : "OFF";
      c.fill = HEALTH_CELL_STYLE.offline.fill;
      c.font = HEALTH_CELL_STYLE.offline.font;
    } else {
      const hp = Math.round(Number(inv.health_pct) * 10) / 10;
      const st = _healthCellStyleFor(inv.tier, hp);
      c.value = uiR ? { formula: `'Fleet Overview'!E${uiR}`, result: hp } : hp;
      c.numFmt = '0.0"%"';
      c.fill = st.fill;
      c.font = st.font;
    }
  });
  const rLatestAvg = rLatest.getCell(hsAvgColIdx);
  rLatestAvg.value = activeHealthVals.length > 0
    ? { formula: `AVERAGE(B7:${lastInvColL}7)`, result: fleetAvgHealthNum }
    : "—";
  rLatestAvg.numFmt = '0.0"%"';
  rLatestAvg.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFF6FF" } };
  rLatestAvg.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF1D4ED8" } };
  rLatestAvg.alignment = { vertical: "middle", horizontal: "center" };
  rLatestAvg.border = THIN_BORDER;

  // Row 8: Status Tier (live-linked to Fleet Overview Col D!)
  const rTier = wsHealth.getRow(8);
  rTier.height = 19;
  const rTierLbl = rTier.getCell(1);
  rTierLbl.value = "Status Tier";
  rTierLbl.fill = TOTAL_ROW_FILL;
  rTierLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF334155" } };
  rTierLbl.alignment = { vertical: "middle", horizontal: "center" };
  rTierLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const inv = invByNum.get(invNum);
    const uiR = uiRowByInv.get(invNum);
    const lbl = inv?.tier_label || "Offline";
    const st = TABLE_TIER_STYLE[String(lbl).toLowerCase()] || TABLE_TIER_STYLE[String(inv?.tier || "offline").toLowerCase()] || TABLE_TIER_STYLE.offline;
    const c = rTier.getCell(2 + idx);
    c.value = uiR ? { formula: `'Fleet Overview'!D${uiR}`, result: lbl } : lbl;
    c.fill = st.fill;
    c.font = { ...st.font, size: 9 };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });
  const rTierAvg = rTier.getCell(hsAvgColIdx);
  rTierAvg.value = `${healthyCnt}H / ${watchCnt}W / ${degradedCnt}D`;
  rTierAvg.fill = TOTAL_ROW_FILL;
  rTierAvg.font = { name: "Calibri", size: 8.5, bold: true, color: { argb: "FF334155" } };
  rTierAvg.alignment = { vertical: "middle", horizontal: "center" };
  rTierAvg.border = THIN_BORDER;

  // Row 9: Active Nodes (live-linked to Fleet Overview Col G!)
  const rNodes = wsHealth.getRow(9);
  rNodes.height = 19;
  const rNodesLbl = rNodes.getCell(1);
  rNodesLbl.value = "Active Nodes";
  rNodesLbl.fill = TOTAL_ROW_FILL;
  rNodesLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF334155" } };
  rNodesLbl.alignment = { vertical: "middle", horizontal: "center" };
  rNodesLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const inv = invByNum.get(invNum);
    const uiR = uiRowByInv.get(invNum);
    const isDecomm = inv?.tier === "decommissioned";
    const cfg = inv?.future_proofing?.configured_stages ?? 0;
    const tot = inv?.future_proofing?.total_bays ?? 4;
    const nodeTxt = isDecomm ? "DECOMM" : `${cfg}/${tot}`;
    const c = rNodes.getCell(2 + idx);
    c.value = uiR ? { formula: `'Fleet Overview'!G${uiR}`, result: nodeTxt } : nodeTxt;
    c.fill = TOTAL_ROW_FILL;
    c.border = THIN_BORDER;
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.font = {
      name: "Calibri",
      size: isDecomm ? 9 : 9.5,
      bold: isDecomm || cfg < tot,
      italic: isDecomm,
      color: { argb: isDecomm || cfg === 0 ? "FF64748B" : cfg < tot ? "FFC2410C" : "FF334155" },
    };
  });
  const rNodesAvg = rNodes.getCell(hsAvgColIdx);
  rNodesAvg.value = `${s.total_active_stages || 0}/${s.total_bays || invCount * 4}`;
  rNodesAvg.fill = TOTAL_ROW_FILL;
  rNodesAvg.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
  rNodesAvg.alignment = { vertical: "middle", horizontal: "center" };
  rNodesAvg.border = THIN_BORDER;

  // Row 10: Date | Inv. #1 .. Inv. #N | Fleet Avg
  _writeInverterHeaderRow(wsHealth, 10, "Date", invNumbers, 13.5, { label: "Fleet Avg", width: 16 });

  // Rows 11+: Daily Health matrix — NEWEST AT TOP -> OLDEST AT BOTTOM
  dailyDates.forEach((dStr, rIdx) => {
    const rowNum = 11 + rIdx;
    const row = wsHealth.getRow(rowNum);
    row.height = 19;
    const dc = row.getCell(1);
    dc.value = dStr;
    dc.fill = DATE_COL_FILL;
    dc.font = DATE_COL_FONT;
    dc.alignment = { vertical: "middle", horizontal: "center" };
    dc.border = THIN_BORDER;

    const dayActiveNums = [];
    invNumbers.forEach((invNum, cIdx) => {
      const cell = row.getCell(2 + cIdx);
      cell.border = SOFT_BORDER;
      cell.alignment = { vertical: "middle", horizontal: "center" };
      const invObj = invByNum.get(invNum);
      const entry = (dStr === todayIso && invObj)
        ? { tier: invObj.tier, health_pct: invObj.health_pct, isToday: true }
        : (healthCellsByInv[invNum]?.[dStr] || null);
      if (!entry) return;

      const isDecommCell = entry.tier === "decommissioned";
      const isOff = isDecommCell || entry.tier === "offline" || entry.health_pct == null || !Number.isFinite(Number(entry.health_pct));
      if (isDecommCell) {
        cell.value = "DECOMM";
        cell.fill = HEALTH_CELL_STYLE.decommissioned.fill;
        cell.font = HEALTH_CELL_STYLE.decommissioned.font;
      } else if (isOff) {
        cell.value = "OFF";
        cell.fill = HEALTH_CELL_STYLE.offline.fill;
        cell.font = HEALTH_CELL_STYLE.offline.font;
      } else {
        const pct = entry.isToday
          ? Math.round(Number(entry.health_pct) * 10) / 10
          : Math.round(Number(entry.health_pct));
        const st = _healthCellStyleFor(entry.tier, pct);
        cell.value = pct;
        cell.numFmt = entry.isToday ? '0.0"%"' : '0"%"';
        cell.fill = st.fill;
        cell.font = st.font;
        dayActiveNums.push(pct);
      }
    });

    const avgCell = row.getCell(hsAvgColIdx);
    avgCell.border = THIN_BORDER;
    avgCell.alignment = { vertical: "middle", horizontal: "center" };
    if (dayActiveNums.length > 0) {
      const dayAvg = Math.round((dayActiveNums.reduce((a, b) => a + b, 0) / dayActiveNums.length) * 10) / 10;
      avgCell.value = { formula: `AVERAGE(B${rowNum}:${lastInvColL}${rowNum})`, result: dayAvg };
      avgCell.numFmt = '0.0"%"';
      avgCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
      avgCell.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF1E3A5F" } };
    } else {
      avgCell.value = "—";
      avgCell.fill = DATE_COL_FILL;
      avgCell.font = MUTED_DASH_FONT;
    }
  });

  wsHealth.views = [{ state: "frozen", xSplit: 1, ySplit: 10 }];
  _applyPrintSetup(wsHealth, "6:10");

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 3: PMS History (NEWEST PERIOD AT TOP -> OLDEST AT BOTTOM + Fleet %)
  // ═══════════════════════════════════════════════════════════════════════════
  const pmsTotalCols = 2 + invCount;
  const pmsPctColIdx = 2 + invCount;
  const wsPms = wb.addWorksheet("PMS History", { properties: { tabColor: { argb: "FF0D9488" } } });
  wsPms.getColumn(1).width = 14;

  _writeSheetTitleBlock(
    wsPms,
    pmsTotalCols,
    `${plantName} - PREVENTIVE MAINTENANCE SERVICE (PMS) HISTORY`,
    "Newest period at top | Quarterly (Q1-Q4), Annual Shutdown (AS), and Unscheduled Shutdown (US)",
  );

  _writeCompactLegendRow(
    wsPms,
    4,
    [
      { label: "PMS Completed (YYYY-MM-DD)", span: 3, fill: PMS_DONE_FILL, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF166534" } }, borderColor: "FF86EFAC" },
      { label: "N/A = Out of Service / Decomm.", span: 3, fill: PMS_DECOMM_FILL, font: { name: "Calibri", size: 9.5, bold: true, italic: true, color: { argb: "FF475569" } }, borderColor: "FF94A3B8" },
      { label: "Blank = Open / Not Scheduled", span: 3, fill: NOTE_ROW_FILL, font: { name: "Calibri", size: 9.5, color: { argb: "FF64748B" } } },
      { label: "Fleet % = Completed / Operating Fleet", span: 3, fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFF6FF" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF1E40AF" } }, borderColor: "FF93C5FD" },
    ],
    pmsTotalCols,
  );
  wsPms.getRow(5).height = 7;

  const pmsDataStart = 9;
  const pmsDataEnd = pmsDataStart + pmsRows.length - 1;

  // Row 6: Total PMS Completed (live Excel formula — matches YYYY-MM-DD dates only, excludes DECOMM!)
  const rPmsTot = wsPms.getRow(6);
  rPmsTot.height = 20;
  const rPmsTotLbl = rPmsTot.getCell(1);
  rPmsTotLbl.value = "Total PMS";
  rPmsTotLbl.fill = RANK_ROW_FILL;
  rPmsTotLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
  rPmsTotLbl.alignment = { vertical: "middle", horizontal: "center" };
  rPmsTotLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const colL = _colLetter(2 + idx);
    const c = rPmsTot.getCell(2 + idx);
    const cnt = pmsCountByInv[invNum] || 0;
    c.value = pmsRows.length > 0
      ? { formula: `COUNTIF(${colL}${pmsDataStart}:${colL}${pmsDataEnd},"20*")`, result: cnt }
      : 0;
    c.numFmt = "#,##0";
    c.fill = RANK_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });
  const rPmsFleetTot = rPmsTot.getCell(pmsPctColIdx);
  rPmsFleetTot.value = { formula: `SUM(B6:${lastInvColL}6)`, result: totalPmsFleet };
  rPmsFleetTot.numFmt = "#,##0";
  rPmsFleetTot.fill = TITLE_BAR_FILL;
  rPmsFleetTot.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } };
  rPmsFleetTot.alignment = { vertical: "middle", horizontal: "center" };
  rPmsFleetTot.border = THIN_BORDER;

  // Row 7: Latest PMS Date (referenced by Fleet Overview Col R!)
  const rPmsLast = wsPms.getRow(7);
  rPmsLast.height = 20;
  const rPmsLastLbl = rPmsLast.getCell(1);
  rPmsLastLbl.value = "Latest PMS";
  rPmsLastLbl.fill = TOTAL_ROW_FILL;
  rPmsLastLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF166534" } };
  rPmsLastLbl.alignment = { vertical: "middle", horizontal: "center" };
  rPmsLastLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const c = rPmsLast.getCell(2 + idx);
    const dStr = latestPmsByInv[invNum] || "—";
    c.value = dStr;
    c.fill = TOTAL_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: dStr !== "—", color: { argb: dStr !== "—" ? "FF15803D" : "FF94A3B8" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });
  const latestFleetPms = Object.values(latestPmsByInv).filter(Boolean).sort().pop() || "—";
  const rPmsLastTot = rPmsLast.getCell(pmsPctColIdx);
  rPmsLastTot.value = latestFleetPms;
  rPmsLastTot.fill = TOTAL_ROW_FILL;
  rPmsLastTot.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF15803D" } };
  rPmsLastTot.alignment = { vertical: "middle", horizontal: "center" };
  rPmsLastTot.border = THIN_BORDER;

  // Row 8: Period | Inv. #1 .. Inv. #N | Fleet %
  _writeInverterHeaderRow(wsPms, 8, "Period", invNumbers, 12.5, { label: "Fleet %", width: 11.5 });

  // Rows 9+: Periods NEWEST AT TOP -> OLDEST AT BOTTOM
  pmsRows.forEach((pr, rIdx) => {
    const rowNum = pmsDataStart + rIdx;
    const row = wsPms.getRow(rowNum);
    row.height = 21;
    const pc = row.getCell(1);
    pc.value = _safeCell(pr.period);
    pc.fill = DATE_COL_FILL;
    pc.font = DATE_COL_FONT;
    pc.alignment = { vertical: "middle", horizontal: "center" };
    pc.border = THIN_BORDER;

    const map = pr?.datesByInv || {};
    let doneCount = 0;
    let decommRowCount = 0;
    invNumbers.forEach((invNum, cIdx) => {
      const cell = row.getCell(2 + cIdx);
      cell.border = SOFT_BORDER;
      cell.alignment = { vertical: "middle", horizontal: "center" };
      const dStr = map[invNum] || "";
      const invObj = invByNum.get(invNum);
      const inactiveSince = invObj?.future_proofing?.is_decommissioned
        ? invObj.future_proofing.decommissioned_since
        : (invObj?.future_proofing?.is_out_of_service ? invObj.future_proofing.out_of_service_since : null);
      const inactiveLabel = invObj?.future_proofing?.is_decommissioned ? "DECOMM" : "N/A (OOS)";
      if (dStr) {
        doneCount++;
        cell.value = dStr;
        cell.fill = PMS_DONE_FILL;
        cell.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF166534" } };
      } else if (inactiveSince && _isPeriodAfterDecomm(pr.period, inactiveSince)) {
        decommRowCount++;
        cell.value = inactiveLabel;
        cell.fill = PMS_DECOMM_FILL;
        cell.font = { name: "Calibri", size: 9, bold: true, italic: true, color: { argb: "FF64748B" } };
      } else {
        cell.value = "";
        cell.font = BODY_FONT;
      }
    });

    const activeDenom = Math.max(1, invCount - decommRowCount);
    const pct = invCount > 0 ? Math.round((doneCount / activeDenom) * 1000) / 1000 : 0;
    const pctCell = row.getCell(pmsPctColIdx);
    pctCell.value = {
      formula: `COUNTIF(B${rowNum}:${lastInvColL}${rowNum},"20*")/MAX(1,${invCount}-COUNTIF(B${rowNum}:${lastInvColL}${rowNum},"DECOMM")-COUNTIF(B${rowNum}:${lastInvColL}${rowNum},"N/A*"))`,
      result: pct,
    };
    pctCell.numFmt = "0%";
    pctCell.fill = doneCount === activeDenom ? PMS_DONE_FILL : (doneCount > 0 ? NOTE_ROW_FILL : DATE_COL_FILL);
    pctCell.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: doneCount === activeDenom ? "FF15803D" : "FF475569" } };
    pctCell.alignment = { vertical: "middle", horizontal: "center" };
    pctCell.border = THIN_BORDER;
  });

  wsPms.views = [{ state: "frozen", xSplit: 1, ySplit: 8 }];
  _applyPrintSetup(wsPms, "6:8");

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 4: CMS History (NEWEST DATE AT TOP -> OLDEST AT BOTTOM)
  // ═══════════════════════════════════════════════════════════════════════════
  const cmsTotalCols = 1 + invCount;
  const wsCms = wb.addWorksheet("CMS History", { properties: { tabColor: { argb: "FFD97706" } } });
  wsCms.getColumn(1).width = 14;

  _writeSheetTitleBlock(
    wsCms,
    cmsTotalCols,
    `${plantName} - CORRECTIVE MAINTENANCE & SPARE PARTS (CMS) HISTORY`,
    "Newest activity date at top | Corrective repairs, spare part replacements, and Power Block swaps",
  );

  _writeCompactLegendRow(
    wsCms,
    4,
    [
      { label: "Spare Part / CMS Activity",  span: 1, fill: CMS_EVENT_FILL, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF92400E" } }, borderColor: "FFFCD34D" },
      { label: "New Power Block Install",    span: 1, fill: CMS_NEWPB_FILL, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF065F46" } }, borderColor: "FF6EE7B7" },
      { label: "— = No Activity on Date",    span: 1, fill: NOTE_ROW_FILL,  font: { name: "Calibri", size: 9.5, color: { argb: "FF64748B" } } },
    ],
    cmsTotalCols,
  );
  wsCms.getRow(5).height = 7;

  // Row 6: Total CMS Records (referenced by Fleet Overview Col S!)
  const rCmsTot = wsCms.getRow(6);
  rCmsTot.height = 20;
  const rCmsTotLbl = rCmsTot.getCell(1);
  rCmsTotLbl.value = "Total CMS";
  rCmsTotLbl.fill = RANK_ROW_FILL;
  rCmsTotLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
  rCmsTotLbl.alignment = { vertical: "middle", horizontal: "center" };
  rCmsTotLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const cnt = cmsCountByInv[invNum] || 0;
    const c = rCmsTot.getCell(2 + idx);
    c.value = cnt;
    c.numFmt = "#,##0";
    c.fill = RANK_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: cnt >= 5 ? "FFB45309" : "FF0F172A" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });

  // Row 7: Latest CMS Date
  const rCmsLast = wsCms.getRow(7);
  rCmsLast.height = 19;
  const rCmsLastLbl = rCmsLast.getCell(1);
  rCmsLastLbl.value = "Latest CMS";
  rCmsLastLbl.fill = TOTAL_ROW_FILL;
  rCmsLastLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF334155" } };
  rCmsLastLbl.alignment = { vertical: "middle", horizontal: "center" };
  rCmsLastLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const dStr = latestCmsByInv[invNum] || "—";
    const c = rCmsLast.getCell(2 + idx);
    c.value = dStr;
    c.fill = TOTAL_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, color: { argb: dStr !== "—" ? "FF334155" : "FF94A3B8" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });

  // Row 8: Date | Inv. #1 .. Inv. #N
  const CMS_COL_W = 42;
  _writeInverterHeaderRow(wsCms, 8, "Date", invNumbers, CMS_COL_W);

  // Rows 9+: Non-empty CMS Dates NEWEST AT TOP -> OLDEST AT BOTTOM
  cmsDates.forEach((dStr, rIdx) => {
    const row = wsCms.getRow(9 + rIdx);
    const dc = row.getCell(1);
    dc.value = dStr;
    dc.fill = DATE_COL_FILL;
    dc.font = DATE_COL_FONT;
    dc.alignment = { vertical: "top", horizontal: "center" };
    dc.border = THIN_BORDER;

    const dayObj = cmsCells[dStr] || {};
    const rowWrapSpecs = [];
    invNumbers.forEach((invNum, cIdx) => {
      const cell = row.getCell(2 + cIdx);
      cell.border = SOFT_BORDER;
      const rawTxt = dayObj[invNum];
      if (rawTxt) {
        const cleanTxt = _safeBulletBlock(rawTxt);
        cell.value = cleanTxt;
        const isIncidentEvt = /Fire Incident|Out of Service|Decommissioned/i.test(cleanTxt);
        const isNewPb = /Power Block/i.test(cleanTxt);
        cell.fill = isIncidentEvt ? CMS_DECOMM_FILL : (isNewPb ? CMS_NEWPB_FILL : CMS_EVENT_FILL);
        cell.font = {
          name: "Calibri",
          size: 9.5,
          bold: isIncidentEvt,
          color: { argb: isIncidentEvt ? "FF991B1B" : (isNewPb ? "FF065F46" : "FF1E293B") },
        };
        cell.alignment = { vertical: "top", horizontal: "left", wrapText: true };
        rowWrapSpecs.push({ text: cleanTxt, colW: CMS_COL_W, fontSize: 9.5, bold: isIncidentEvt });
      } else {
        cell.value = "—";
        cell.font = MUTED_DASH_FONT;
        cell.alignment = { vertical: "middle", horizontal: "center" };
      }
    });
    row.height = _calcRowHeightFromCells(rowWrapSpecs, { minHeight: 19, maxHeight: 360, lineHeight: 12.8, pad: 6 });
  });

  wsCms.views = [{ state: "frozen", xSplit: 1, ySplit: 8 }];
  _applyPrintSetup(wsCms, "6:8");

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 5: Alarms History (NEWEST DATE AT TOP -> OLDEST AT BOTTOM)
  // ═══════════════════════════════════════════════════════════════════════════
  const alTotalCols = 1 + invCount;
  const wsAlarms = wb.addWorksheet("Alarms History", { properties: { tabColor: { argb: "FFDC2626" } } });
  wsAlarms.getColumn(1).width = 24;

  _writeSheetTitleBlock(
    wsAlarms,
    alTotalCols,
    `${plantName} - DAYTIME ALARMS HISTORY (>= 5s)`,
    `Newest date at top | Daytime (06:00-17:30 PHT) alarms >= 5s (Manual Stop 1000H subtracted; excludes Low Voltage 8000H & Config 2000H) | Ranking: 1 = most alarms to ${invCount} = least`,
  );

  _writeCompactLegendRow(
    wsAlarms,
    4,
    [
      { label: "0 Alarms (—)",               span: 1, fill: ALARM_COUNT_FILL.zero,   font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF166534" } }, borderColor: "FF86EFAC" },
      { label: "1–3 Alarms",                 span: 1, fill: ALARM_COUNT_FILL.low,    font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF854D0E" } }, borderColor: "FFFDE047" },
      { label: "4–5 Alarms",                 span: 1, fill: ALARM_COUNT_FILL.medium, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFC2410C" } }, borderColor: "FFFDBA74" },
      { label: "6+ Alarms",                  span: 1, fill: ALARM_COUNT_FILL.high,   font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFB91C1C" } }, borderColor: "FFFCA5A5" },
      { label: "Red Bold = Hardware Fault",  span: 2, fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFB91C1C" } }, borderColor: "FFEF4444" },
      { label: "Gray = Operational / Grid",  span: 2, fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } }, font: { name: "Calibri", size: 9.5, color: { argb: "FF374151" } }, borderColor: "FF94A3B8" },
    ],
    alTotalCols,
  );
  wsAlarms.getRow(5).height = 7;

  // Row 6: Ranking (1 = MOST alarms)
  const rAlRank = wsAlarms.getRow(6);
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

  // Row 7: Total Daytime Alarms (all solar-window >=5s alarms)
  const rAlAll = wsAlarms.getRow(7);
  rAlAll.height = 19;
  const rAlAllLbl = rAlAll.getCell(1);
  rAlAllLbl.value = "Total Daytime Alarms";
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

  // Row 8: Hardware Faults (Raw occurrences in table below)
  const rAlRaw = wsAlarms.getRow(8);
  rAlRaw.height = 19;
  const rAlRawLbl = rAlRaw.getCell(1);
  rAlRawLbl.value = "Hardware Faults (Raw)";
  rAlRawLbl.fill = TOTAL_ROW_FILL;
  rAlRawLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF991B1B" } };
  rAlRawLbl.alignment = { vertical: "middle", horizontal: "center" };
  rAlRawLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const cnt = alarmCriticalRawByInv[invNum] || 0;
    const c = rAlRaw.getCell(2 + idx);
    c.value = cnt;
    c.numFmt = "#,##0";
    c.fill = TOTAL_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: cnt > 0, color: { argb: cnt > 0 ? "FF991B1B" : "FF15803D" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });

  // Row 9: Hardware Faults (Scored — 15-min deduped & post-reset, exact match & source for Fleet Overview Col O!)
  const rAlScored = wsAlarms.getRow(9);
  rAlScored.height = 20;
  const rAlScoredLbl = rAlScored.getCell(1);
  rAlScoredLbl.value = "Hardware Faults (Scored)";
  rAlScoredLbl.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF2F2" } };
  rAlScoredLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFB91C1C" } };
  rAlScoredLbl.alignment = { vertical: "middle", horizontal: "center" };
  rAlScoredLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const cnt = hwScoredByInv[invNum] || 0;
    const c = rAlScored.getCell(2 + idx);
    c.value = cnt;
    c.numFmt = "#,##0";
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF2F2" } };
    c.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: cnt > 0 ? "FFB91C1C" : "FF15803D" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });

  // Row 10: Date | Inv. #1 .. Inv. #N
  const ALARM_COL_W = 19;
  _writeInverterHeaderRow(wsAlarms, 10, "Date", invNumbers, ALARM_COL_W);

  const MAX_ALARM_LINES = 24;
  const RED_ALARM_FONT  = { name: "Calibri", size: 9, bold: true, color: { argb: "FFB91C1C" } };
  const STD_ALARM_FONT  = { name: "Calibri", size: 9, color: { argb: "FF374151" } };
  const MORE_ALARM_FONT = { name: "Calibri", size: 8.5, italic: true, color: { argb: "FF6B7280" } };

  // Rows 11+: Non-empty Alarm Dates NEWEST AT TOP -> OLDEST AT BOTTOM
  alarmDates.forEach((dStr, rIdx) => {
    const row = wsAlarms.getRow(11 + rIdx);
    const dc = row.getCell(1);
    dc.value = dStr;
    dc.fill = DATE_COL_FILL;
    dc.font = DATE_COL_FONT;
    dc.alignment = { vertical: "top", horizontal: "center" };
    dc.border = THIN_BORDER;

    const dayObj = alarmsCells[dStr] || {};
    const rowWrapSpecs = [];
    invNumbers.forEach((invNum, cIdx) => {
      const cell = row.getCell(2 + cIdx);
      cell.border = SOFT_BORDER;
      const list = Array.isArray(dayObj[invNum]) ? dayObj[invNum] : [];
      const count = list.length;

      if (count === 0) {
        cell.value = "—";
        cell.fill = ALARM_COUNT_FILL.zero;
        cell.font = { name: "Calibri", size: 9, color: { argb: "FF86EFAC" } };
        cell.alignment = { vertical: "middle", horizontal: "center" };
        return;
      }

      cell.fill = count <= 3 ? ALARM_COUNT_FILL.low : (count <= 5 ? ALARM_COUNT_FILL.medium : ALARM_COUNT_FILL.high);
      cell.alignment = { vertical: "top", horizontal: "left", wrapText: true };

      const slice = list.slice(0, MAX_ALARM_LINES);
      const runs = [];
      const plainLines = [];
      slice.forEach((item, i) => {
        const prefix = i === 0 ? "" : "\n";
        const nodeSfx = item.unit ? ` (N${item.unit})` : "";
        const lineTxt = `- ${item.hex}${nodeSfx}`;
        plainLines.push(lineTxt);
        runs.push({
          text: `${prefix}${lineTxt}`,
          font: item.degrading ? RED_ALARM_FONT : STD_ALARM_FONT,
        });
      });
      if (count > MAX_ALARM_LINES) {
        const moreTxt = `... (+${count - MAX_ALARM_LINES} more)`;
        plainLines.push(moreTxt);
        runs.push({
          text: `\n${moreTxt}`,
          font: MORE_ALARM_FONT,
        });
      }
      cell.value = { richText: runs };
      rowWrapSpecs.push({ text: plainLines.join("\n"), colW: ALARM_COL_W, fontSize: 9, bold: false });
    });
    row.height = _calcRowHeightFromCells(rowWrapSpecs, { minHeight: 18, maxHeight: 330, lineHeight: 12.2, pad: 5 });
  });

  wsAlarms.views = [{ state: "frozen", xSplit: 1, ySplit: 10 }];
  _applyPrintSetup(wsAlarms, "6:10");

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 6: Downtime (NEWEST DATE AT TOP -> OLDEST AT BOTTOM + Daily Total)
  // ═══════════════════════════════════════════════════════════════════════════
  const dtTotalCols = 2 + invCount;
  const dtSumColIdx = 2 + invCount;
  const dtSumColL = _colLetter(dtSumColIdx);
  const wsDt = wb.addWorksheet("Downtime", { properties: { tabColor: { argb: "FF475569" } } });
  wsDt.getColumn(1).width = 18;

  _writeSheetTitleBlock(
    wsDt,
    dtTotalCols,
    `${plantName} - FULL-INVERTER DAYTIME DOWNTIME`,
    "Newest date at top | Daytime (06:00-17:30 PHT) minutes with all active nodes stopped | Ranking: 1 = most downtime",
  );

  _writeCompactLegendRow(
    wsDt,
    4,
    [
      { label: "Mild: < 30 mins",       span: 2, fill: DOWNTIME_FILL.mild,   font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF854D0E" } }, borderColor: "FFFDE047" },
      { label: "Moderate: 30–119 mins", span: 2, fill: DOWNTIME_FILL.medium, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFC2410C" } }, borderColor: "FFFDBA74" },
      { label: "Severe: >= 120 mins",   span: 2, fill: DOWNTIME_FILL.severe, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFB91C1C" } }, borderColor: "FFFCA5A5" },
    ],
    dtTotalCols,
  );
  wsDt.getRow(5).height = 7;

  const dtDataStart = 10;
  const dtDataEnd = dtDataStart + dtDates.length - 1;

  // Row 6: Ranking (1 = MOST downtime)
  const rDtRank = wsDt.getRow(6);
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
  const rDtRankTot = rDtRank.getCell(dtSumColIdx);
  rDtRankTot.value = "FLEET TOTAL";
  rDtRankTot.fill = TITLE_BAR_FILL;
  rDtRankTot.font = { name: "Calibri", size: 8.5, bold: true, color: { argb: "FFFFFFFF" } };
  rDtRankTot.alignment = { vertical: "middle", horizontal: "center" };
  rDtRankTot.border = THIN_BORDER;

  // Row 7: Total DT (Mins) — live =SUM(...) formulas! Referenced by Fleet Overview Col Q!
  const rDtTot = wsDt.getRow(7);
  rDtTot.height = 20;
  const rDtTotLbl = rDtTot.getCell(1);
  rDtTotLbl.value = "Total DT (Mins)";
  rDtTotLbl.fill = TOTAL_ROW_FILL;
  rDtTotLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
  rDtTotLbl.alignment = { vertical: "middle", horizontal: "center" };
  rDtTotLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const colL = _colLetter(2 + idx);
    const mins = dtTotalByInv[invNum] || 0;
    const c = rDtTot.getCell(2 + idx);
    c.value = dtDates.length > 0
      ? { formula: `SUM(${colL}${dtDataStart}:${colL}${dtDataEnd})`, result: mins }
      : 0;
    c.numFmt = '#,##0.00" m"';
    c.fill = TOTAL_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: mins > 0 ? "FFB91C1C" : "FF15803D" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });
  const rDtFleetMin = rDtTot.getCell(dtSumColIdx);
  rDtFleetMin.value = { formula: `SUM(B7:${lastInvColL}7)`, result: totalDtMinFleet };
  rDtFleetMin.numFmt = '#,##0.0" m"';
  rDtFleetMin.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF2F2" } };
  rDtFleetMin.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: totalDtMinFleet > 0 ? "FFB91C1C" : "FF15803D" } };
  rDtFleetMin.alignment = { vertical: "middle", horizontal: "center" };
  rDtFleetMin.border = THIN_BORDER;

  // Row 8: Total DT (Hrs) — live =<col>7/60 formulas!
  const rDtHrs = wsDt.getRow(8);
  rDtHrs.height = 19;
  const rDtHrsLbl = rDtHrs.getCell(1);
  rDtHrsLbl.value = "Total DT (Hrs)";
  rDtHrsLbl.fill = TOTAL_ROW_FILL;
  rDtHrsLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF475569" } };
  rDtHrsLbl.alignment = { vertical: "middle", horizontal: "center" };
  rDtHrsLbl.border = THIN_BORDER;
  invNumbers.forEach((invNum, idx) => {
    const colL = _colLetter(2 + idx);
    const hrs = Math.round(((dtTotalByInv[invNum] || 0) / 60) * 100) / 100;
    const c = rDtHrs.getCell(2 + idx);
    c.value = { formula: `${colL}7/60`, result: hrs };
    c.numFmt = '#,##0.0" hrs"';
    c.fill = TOTAL_ROW_FILL;
    c.font = { name: "Calibri", size: 9, color: { argb: hrs > 0 ? "FF9A3412" : "FF64748B" } };
    c.alignment = { vertical: "middle", horizontal: "center" };
    c.border = THIN_BORDER;
  });
  const rDtFleetHrs = rDtHrs.getCell(dtSumColIdx);
  rDtFleetHrs.value = { formula: `${dtSumColL}7/60`, result: Math.round((totalDtMinFleet / 60) * 100) / 100 };
  rDtFleetHrs.numFmt = '#,##0.0" hrs"';
  rDtFleetHrs.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFBEB" } };
  rDtFleetHrs.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFB45309" } };
  rDtFleetHrs.alignment = { vertical: "middle", horizontal: "center" };
  rDtFleetHrs.border = THIN_BORDER;

  // Row 9: Date | Inv. #1 .. Inv. #N | Daily Total
  _writeInverterHeaderRow(wsDt, 9, "Date", invNumbers, 13.5, { label: "Daily Total", width: 13.5 });

  // Rows 10+: Non-empty Downtime Dates NEWEST AT TOP -> OLDEST AT BOTTOM
  dtDates.forEach((dStr, rIdx) => {
    const rowNum = dtDataStart + rIdx;
    const row = wsDt.getRow(rowNum);
    row.height = 19;
    const dc = row.getCell(1);
    dc.value = dStr;
    dc.fill = DATE_COL_FILL;
    dc.font = DATE_COL_FONT;
    dc.alignment = { vertical: "middle", horizontal: "center" };
    dc.border = THIN_BORDER;

    const dayObj = dtCells[dStr] || {};
    let daySum = 0;
    invNumbers.forEach((invNum, cIdx) => {
      const cell = row.getCell(2 + cIdx);
      cell.border = SOFT_BORDER;
      cell.alignment = { vertical: "middle", horizontal: "center" };
      const mins = Math.round(Number(dayObj[invNum] || 0) * 100) / 100;
      if (mins > 0) {
        daySum = Math.round((daySum + mins) * 100) / 100;
        cell.value = mins;
        cell.numFmt = '0.00" m"';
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

    const sumCell = row.getCell(dtSumColIdx);
    sumCell.value = { formula: `SUM(B${rowNum}:${lastInvColL}${rowNum})`, result: daySum };
    sumCell.numFmt = '#,##0.0" m"';
    sumCell.fill = DATE_COL_FILL;
    sumCell.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: daySum >= 120 ? "FFB91C1C" : "FF334155" } };
    sumCell.alignment = { vertical: "middle", horizontal: "center" };
    sumCell.border = THIN_BORDER;
  });

  wsDt.views = [{ state: "frozen", xSplit: 1, ySplit: 9 }];
  _applyPrintSetup(wsDt, "6:9");

  const arrBuf = await wb.xlsx.writeBuffer();
  return Buffer.from(arrBuf);
}

// ─── Native OOXML Chart Injection Helpers (ECMA-376 Compliant) ──────────────

function _xmlAttrEsc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function _xmlEsc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function _chartQuoteSheet(name) {
  const s = String(name || "Sheet1").replace(/'/g, "''");
  return `'${s}'`;
}

function _pillarBarHexColor(tier, healthPct) {
  const t = String(tier || "").toLowerCase();
  if (t === "decommissioned" || t === "offline" || t === "out of service") return "94A3B8";
  if (t === "healthy") return "16A34A";
  if (t === "watch") return "F59E0B";
  if (t === "aging" || t === "degraded") return "EA580C";
  if (t === "eol" || t === "urgent") return "DC2626";
  const pct = Number(healthPct);
  if (!Number.isFinite(pct)) return "94A3B8";
  if (pct >= 75) return "16A34A";
  if (pct >= 50) return "F59E0B";
  if (pct >= 25) return "EA580C";
  return "DC2626";
}

function _buildStrCacheXml(values) {
  const pts = values
    .map((v, i) => `<c:pt idx="${i}"><c:v>${_xmlEsc(v)}</c:v></c:pt>`)
    .join("");
  return `<c:strCache><c:ptCount val="${values.length}"/>${pts}</c:strCache>`;
}

function _buildNumCacheXml(values, fmtCode = "0.0") {
  const pts = [];
  for (let i = 0; i < values.length; i++) {
    const n = Number(values[i]);
    if (values[i] != null && values[i] !== "" && Number.isFinite(n)) {
      pts.push(`<c:pt idx="${i}"><c:v>${n}</c:v></c:pt>`);
    }
  }
  return `<c:numCache><c:formatCode>${_xmlEsc(fmtCode)}</c:formatCode><c:ptCount val="${pts.length === 0 ? 0 : values.length}"/>${pts.join("")}</c:numCache>`;
}

/**
 * Build a native OOXML Line Chart matching the Dashboard's Historical Health Trend graph:
 *   - Series 0: Health %     (solid green #16A34A, 2.25pt smooth line)
 *   - Series 1: IGBT Risk    (dashed red #EF4444, 1.5pt smooth line)
 *   - Series 2: Cooling Risk (dashed amber #F59E0B, 1.5pt smooth line)
 */
function _buildTrendLineChartXml({ title, sheetName, startRow, endRow, labels, seriesList }) {
  const sq = _chartQuoteSheet(sheetName);
  const catFormula = `${sq}!$A$${startRow}:$A$${endRow}`;
  const catCache = _buildStrCacheXml(labels);
  const singlePoint = labels.length <= 1;

  const serXml = seriesList.map((s, idx) => {
    const nameFormula = `${sq}!$${s.col}$${startRow - 1}`;
    const valFormula = `${sq}!$${s.col}$${startRow}:$${s.col}$${endRow}`;
    const dashXml = s.dash ? `<a:prstDash val="${s.dash}"/>` : `<a:prstDash val="solid"/>`;
    const widthEmu = s.widthEmu || 22225;
    const markerXml = singlePoint
      ? `<c:marker><c:symbol val="circle"/><c:size val="6"/><c:spPr><a:solidFill><a:srgbClr val="${s.color}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:marker>`
      : `<c:marker><c:symbol val="none"/></c:marker>`;
    return [
      `<c:ser>`,
      `<c:idx val="${idx}"/>`,
      `<c:order val="${idx}"/>`,
      `<c:tx><c:strRef><c:f>${_xmlEsc(nameFormula)}</c:f>${_buildStrCacheXml([s.name])}</c:strRef></c:tx>`,
      `<c:spPr><a:ln w="${widthEmu}" cap="rnd"><a:solidFill><a:srgbClr val="${s.color}"/></a:solidFill>${dashXml}<a:round/></a:ln></c:spPr>`,
      markerXml,
      `<c:cat><c:strRef><c:f>${_xmlEsc(catFormula)}</c:f>${catCache}</c:strRef></c:cat>`,
      `<c:val><c:numRef><c:f>${_xmlEsc(valFormula)}</c:f>${_buildNumCacheXml(s.values, "0.0")}</c:numRef></c:val>`,
      `<c:smooth val="1"/>`,
      `</c:ser>`,
    ].join("");
  }).join("");

  const titleXml = title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1050" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill><a:latin typeface="Calibri"/></a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="1050" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill><a:latin typeface="Calibri"/></a:rPr><a:t>${_xmlEsc(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
    : `<c:autoTitleDeleted val="1"/>`;

  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`,
    `<c:date1904 val="0"/>`,
    `<c:lang val="en-US"/>`,
    `<c:roundedCorners val="0"/>`,
    `<c:chart>`,
    titleXml,
    `<c:plotArea>`,
    `<c:layout/>`,
    `<c:lineChart>`,
    `<c:grouping val="standard"/>`,
    `<c:varyColors val="0"/>`,
    serXml,
    `<c:marker val="${singlePoint ? "1" : "0"}"/>`,
    `<c:smooth val="1"/>`,
    `<c:axId val="100001"/>`,
    `<c:axId val="100002"/>`,
    `</c:lineChart>`,
    `<c:catAx>`,
    `<c:axId val="100001"/>`,
    `<c:scaling><c:orientation val="minMax"/></c:scaling>`,
    `<c:delete val="0"/>`,
    `<c:axPos val="b"/>`,
    `<c:majorTickMark val="none"/>`,
    `<c:minorTickMark val="none"/>`,
    `<c:tickLblPos val="nextTo"/>`,
    `<c:spPr><a:noFill/><a:ln w="9525"><a:solidFill><a:srgbClr val="CBD5E1"/></a:solidFill></a:ln></c:spPr>`,
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="850"><a:solidFill><a:srgbClr val="475569"/></a:solidFill><a:latin typeface="Calibri"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
    `<c:crossAx val="100002"/>`,
    `<c:crosses val="autoZero"/>`,
    `<c:auto val="1"/>`,
    `<c:lblAlgn val="ctr"/>`,
    `<c:lblOffset val="100"/>`,
    labels.length > 10 ? `<c:tickLblSkip val="${Math.max(1, Math.ceil(labels.length / 8))}"/>` : ``,
    `<c:noMultiLvlLbl val="0"/>`,
    `</c:catAx>`,
    `<c:valAx>`,
    `<c:axId val="100002"/>`,
    `<c:scaling><c:orientation val="minMax"/><c:max val="100"/><c:min val="0"/></c:scaling>`,
    `<c:delete val="0"/>`,
    `<c:axPos val="l"/>`,
    `<c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill></a:ln></c:spPr></c:majorGridlines>`,
    `<c:numFmt formatCode="0" sourceLinked="0"/>`,
    `<c:majorTickMark val="none"/>`,
    `<c:minorTickMark val="none"/>`,
    `<c:tickLblPos val="nextTo"/>`,
    `<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>`,
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="850"><a:solidFill><a:srgbClr val="475569"/></a:solidFill><a:latin typeface="Calibri"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
    `<c:crossAx val="100001"/>`,
    `<c:crosses val="autoZero"/>`,
    `<c:crossBetween val="between"/>`,
    `<c:majorUnit val="20"/>`,
    `</c:valAx>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr>`,
    `</c:plotArea>`,
    `<c:legend>`,
    `<c:legendPos val="t"/>`,
    `<c:overlay val="0"/>`,
    `<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>`,
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="333333"/></a:solidFill><a:latin typeface="Calibri"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
    `</c:legend>`,
    `<c:plotVisOnly val="1"/>`,
    `<c:dispBlanksAs val="gap"/>`,
    `</c:chart>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="D9D9D9"/></a:solidFill></a:ln></c:spPr>`,
    `</c:chartSpace>`,
  ].join("");
}

/**
 * Build a native OOXML Horizontal Bar Chart matching the Dashboard's
 * Hardware Subsystem Breakdown progress bars (top-to-bottom order, per-bar tier colors).
 */
function _buildSubsystemBarChartXml({ title, sheetName, startRow, endRow, labels, values, colors }) {
  const sq = _chartQuoteSheet(sheetName);
  const catFormula = `${sq}!$A$${startRow}:$A$${endRow}`;
  const valFormula = `${sq}!$C$${startRow}:$C$${endRow}`;
  const titleFormula = `${sq}!$C$${startRow - 1}`;

  const dPtsXml = colors
    .map((hex, i) => `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="${hex}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:dPt>`)
    .join("");

  const titleXml = title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1000" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill><a:latin typeface="Calibri"/></a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="1000" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill><a:latin typeface="Calibri"/></a:rPr><a:t>${_xmlEsc(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
    : `<c:autoTitleDeleted val="1"/>`;

  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`,
    `<c:date1904 val="0"/>`,
    `<c:lang val="en-US"/>`,
    `<c:roundedCorners val="0"/>`,
    `<c:chart>`,
    titleXml,
    `<c:plotArea>`,
    `<c:layout/>`,
    `<c:barChart>`,
    `<c:barDir val="bar"/>`,
    `<c:grouping val="clustered"/>`,
    `<c:varyColors val="1"/>`,
    `<c:ser>`,
    `<c:idx val="0"/>`,
    `<c:order val="0"/>`,
    `<c:tx><c:strRef><c:f>${_xmlEsc(titleFormula)}</c:f>${_buildStrCacheXml(["Health %"])}</c:strRef></c:tx>`,
    `<c:invertIfNegative val="0"/>`,
    dPtsXml,
    `<c:dLbls>`,
    `<c:numFmt formatCode="0.0&quot;%&quot;" sourceLinked="0"/>`,
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill><a:latin typeface="Calibri"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
    `<c:dLblPos val="outEnd"/>`,
    `<c:showLegendKey val="0"/>`,
    `<c:showVal val="1"/>`,
    `<c:showCatName val="0"/>`,
    `<c:showSerName val="0"/>`,
    `<c:showPercent val="0"/>`,
    `<c:showBubbleSize val="0"/>`,
    `</c:dLbls>`,
    `<c:cat><c:strRef><c:f>${_xmlEsc(catFormula)}</c:f>${_buildStrCacheXml(labels)}</c:strRef></c:cat>`,
    `<c:val><c:numRef><c:f>${_xmlEsc(valFormula)}</c:f>${_buildNumCacheXml(values, '0.0"%"')}</c:numRef></c:val>`,
    `</c:ser>`,
    `<c:gapWidth val="75"/>`,
    `<c:axId val="200001"/>`,
    `<c:axId val="200002"/>`,
    `</c:barChart>`,
    `<c:catAx>`,
    `<c:axId val="200001"/>`,
    `<c:scaling><c:orientation val="maxMin"/></c:scaling>`,
    `<c:delete val="0"/>`,
    `<c:axPos val="l"/>`,
    `<c:majorTickMark val="none"/>`,
    `<c:minorTickMark val="none"/>`,
    `<c:tickLblPos val="nextTo"/>`,
    `<c:spPr><a:noFill/><a:ln w="9525"><a:solidFill><a:srgbClr val="CBD5E1"/></a:solidFill></a:ln></c:spPr>`,
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="1E293B"/></a:solidFill><a:latin typeface="Calibri"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
    `<c:crossAx val="200002"/>`,
    `<c:crosses val="autoZero"/>`,
    `<c:auto val="1"/>`,
    `<c:lblAlgn val="ctr"/>`,
    `<c:lblOffset val="100"/>`,
    `<c:noMultiLvlLbl val="0"/>`,
    `</c:catAx>`,
    `<c:valAx>`,
    `<c:axId val="200002"/>`,
    `<c:scaling><c:orientation val="minMax"/><c:max val="115"/><c:min val="0"/></c:scaling>`,
    `<c:delete val="0"/>`,
    `<c:axPos val="b"/>`,
    `<c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill></a:ln></c:spPr></c:majorGridlines>`,
    `<c:numFmt formatCode="0&quot;%&quot;" sourceLinked="0"/>`,
    `<c:majorTickMark val="none"/>`,
    `<c:minorTickMark val="none"/>`,
    `<c:tickLblPos val="nextTo"/>`,
    `<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>`,
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="850"><a:solidFill><a:srgbClr val="64748B"/></a:solidFill><a:latin typeface="Calibri"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
    `<c:crossAx val="200001"/>`,
    `<c:crosses val="max"/>`,
    `<c:crossBetween val="between"/>`,
    `<c:majorUnit val="25"/>`,
    `</c:valAx>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr>`,
    `</c:plotArea>`,
    `<c:plotVisOnly val="1"/>`,
    `<c:dispBlanksAs val="gap"/>`,
    `</c:chart>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="D9D9D9"/></a:solidFill></a:ln></c:spPr>`,
    `</c:chartSpace>`,
  ].join("");
}

function _buildDrawingXml(chartEntries) {
  const anchors = chartEntries.map((entry, idx) => {
    const relId = `rId${idx + 1}`;
    const cNvId = idx + 2;
    const pad = 38100; // ~3pt margin inside anchor range
    return [
      `<xdr:twoCellAnchor>`,
      `<xdr:from><xdr:col>${entry.fromCol}</xdr:col><xdr:colOff>${pad}</xdr:colOff><xdr:row>${entry.fromRow}</xdr:row><xdr:rowOff>${pad}</xdr:rowOff></xdr:from>`,
      `<xdr:to><xdr:col>${entry.toCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${entry.toRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>`,
      `<xdr:graphicFrame macro="">`,
      `<xdr:nvGraphicFramePr><xdr:cNvPr id="${cNvId}" name="${_xmlAttrEsc(entry.name)}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>`,
      `<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>`,
      `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${relId}"/></a:graphicData></a:graphic>`,
      `</xdr:graphicFrame>`,
      `<xdr:clientData/>`,
      `</xdr:twoCellAnchor>`,
    ].join("");
  }).join("");

  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">`,
    anchors,
    `</xdr:wsDr>`,
  ].join("");
}

/**
 * Post-process an ExcelJS .xlsx Buffer via JSZip to inject native editable
 * OOXML charts onto Sheet 1 (Summary) with full ECMA-376 compliance.
 */
async function _injectNativeChartsIntoXlsx(xlsxBuffer, chartEntries) {
  if (!Array.isArray(chartEntries) || chartEntries.length === 0) {
    return Buffer.from(xlsxBuffer);
  }
  const zip = await JSZip.loadAsync(xlsxBuffer);

  // 1. Write xl/charts/chart{1..N}.xml and drawing relationships
  const drawingRels = [];
  const ctOverrides = [
    `<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`,
  ];
  chartEntries.forEach((entry, idx) => {
    const n = idx + 1;
    zip.file(`xl/charts/chart${n}.xml`, entry.chartXml);
    drawingRels.push(
      `<Relationship Id="rId${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${n}.xml"/>`,
    );
    ctOverrides.push(
      `<Override PartName="/xl/charts/chart${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
    );
  });

  // 2. Write xl/drawings/drawing1.xml + xl/drawings/_rels/drawing1.xml.rels
  zip.file("xl/drawings/drawing1.xml", _buildDrawingXml(chartEntries));
  zip.file(
    "xl/drawings/_rels/drawing1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${drawingRels.join("")}</Relationships>`,
  );

  // 3. Attach drawing1.xml to xl/worksheets/_rels/sheet1.xml.rels
  const sheetRelsPath = "xl/worksheets/_rels/sheet1.xml.rels";
  let drawingRelId = "rId1";
  if (zip.file(sheetRelsPath)) {
    const existingRels = await zip.file(sheetRelsPath).async("string");
    const ids = [...existingRels.matchAll(/Id="rId(\d+)"/g)].map((m) => Number(m[1]));
    const nextId = (ids.length ? Math.max(...ids) : 0) + 1;
    drawingRelId = `rId${nextId}`;
    const newRel = `<Relationship Id="${drawingRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>`;
    zip.file(sheetRelsPath, existingRels.replace("</Relationships>", `${newRel}</Relationships>`));
  } else {
    zip.file(
      sheetRelsPath,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="${drawingRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>`,
    );
  }

  // 4. Insert <drawing r:id="..."/> in exact ECMA-376 CT_Worksheet sequence in sheet1.xml
  const sheetXmlPath = "xl/worksheets/sheet1.xml";
  let sheetXml = await zip.file(sheetXmlPath).async("string");
  if (!sheetXml.includes("xmlns:r=")) {
    sheetXml = sheetXml.replace("<worksheet ", '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ');
  }
  const drawingTag = `<drawing r:id="${drawingRelId}"/>`;
  const insertAnchor = /(<legacyDrawing\b|<legacyDrawingHF\b|<picture\b|<oleObjects\b|<controls\b|<webPublishItems\b|<tableParts\b|<extLst\b|<\/worksheet>)/;
  sheetXml = sheetXml.replace(insertAnchor, `${drawingTag}$1`);
  zip.file(sheetXmlPath, sheetXml);

  // 5. Register Content Types in [Content_Types].xml
  let ctXml = await zip.file("[Content_Types].xml").async("string");
  ctXml = ctXml.replace("</Types>", `${ctOverrides.join("")}</Types>`);
  zip.file("[Content_Types].xml", ctXml);

  const outBuf = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return Buffer.from(outBuf);
}

/**
 * 2. Executive 5-Sheet Single-Inverter Health Passport Workbook (.xlsx)
 *    Closely mirrors the Dashboard Health Passport UI with live native Excel charts:
 *    - Sheet 1: Summary          (Hero KPI strip, native Historical Health Trend line chart,
 *                                 Hardware Subsystem table + native Horizontal Bar chart,
 *                                 Maintenance/PMS/Power Block context, 4-Node Matrix N1-N4,
 *                                 Findings, Recommended Actions & Spares, External DC Diagnostics)
 *    - Sheet 2: Trend History    (Chronological ascending data feeding Chart 1)
 *    - Sheet 3: Nodes (N1-N4)
 *    - Sheet 4: Critical Alarms
 *    - Sheet 5: PMS & Spare Parts
 */
async function buildSingleInverterPassportXlsx(passportData, opts = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;

  const plantName = String(opts?.plantName || "ADSI Solar Plant").trim().toUpperCase();
  const inv = passportData?.inverter || {};
  const invTag = `INV ${String(inv.inverter || "").padStart(2, "0")}`;
  const generatedMs = passportData?.generated_at_ms || Date.now();
  const generatedPht = _fmtManilaTs(generatedMs);
  const todayPht = _fmtManilaDate(generatedMs);
  const pillars = Object.values(inv.pillars || {});
  const hc = inv.historical_context || {};
  const fp = inv.future_proofing || {};
  const isPassDecomm = inv.tier === "decommissioned" || Boolean(fp.is_decommissioned);
  const isPassOos = Boolean(fp.is_out_of_service);
  const winLabel = passportData?.window_label || "All History";

  // ── Prepare deduplicated chronological Trend History points ──────────────
  const trendByDate = new Map();
  const rawHist = Array.isArray(passportData?.history) ? passportData.history : [];
  for (const h of rawHist) {
    const dStr = _fmtManilaDate(h.timestamp_ms);
    if (!dStr) continue;
    const prev = trendByDate.get(dStr);
    if (!prev || Number(h.timestamp_ms || 0) >= Number(prev.timestamp_ms || 0)) {
      const hTier = String(h.tier || "offline");
      trendByDate.set(dStr, {
        timestamp_ms: Number(h.timestamp_ms || 0),
        date: dStr,
        health_pct: h.health_pct != null && Number.isFinite(Number(h.health_pct)) ? Math.round(Number(h.health_pct) * 10) / 10 : null,
        igbt_risk: h.igbt_risk != null && Number.isFinite(Number(h.igbt_risk)) ? Math.round(Number(h.igbt_risk) * 10) / 10 : null,
        ac_risk: h.ac_risk != null && Number.isFinite(Number(h.ac_risk)) ? Math.round(Number(h.ac_risk) * 10) / 10 : null,
        cooling_risk: h.cooling_risk != null && Number.isFinite(Number(h.cooling_risk)) ? Math.round(Number(h.cooling_risk) * 10) / 10 : null,
        capacity_risk: h.capacity_risk != null && Number.isFinite(Number(h.capacity_risk)) ? Math.round(Number(h.capacity_risk) * 10) / 10 : null,
        active_stages: h.active_stages != null && Number.isFinite(Number(h.active_stages)) ? Number(h.active_stages) : null,
        status: hTier === "eol" ? "Urgent" : hTier === "aging" ? "Degraded" : hTier === "watch" ? "Watch" : hTier === "healthy" ? "Healthy" : hTier === "decommissioned" ? "Decommissioned" : "Offline",
      });
    }
  }
  // Ensure live snapshot is reflected on today's point if active & finite
  if (todayPht && !isPassDecomm && !isPassOos && inv.health_pct != null && Number.isFinite(Number(inv.health_pct))) {
    trendByDate.set(todayPht, {
      timestamp_ms: generatedMs,
      date: todayPht,
      health_pct: Math.round(Number(inv.health_pct) * 10) / 10,
      igbt_risk: inv.pillars?.igbt?.risk != null ? Math.round(Number(inv.pillars.igbt.risk) * 10) / 10 : 0,
      ac_risk: inv.pillars?.ac_switchgear?.risk != null ? Math.round(Number(inv.pillars.ac_switchgear.risk) * 10) / 10 : 0,
      cooling_risk: inv.pillars?.cooling?.risk != null ? Math.round(Number(inv.pillars.cooling.risk) * 10) / 10 : 0,
      capacity_risk: inv.pillars?.capacity?.risk != null ? Math.round(Number(inv.pillars.capacity.risk) * 10) / 10 : 0,
      active_stages: fp.configured_stages ?? null,
      status: inv.tier_label || "Healthy",
    });
  }
  const trendRows = [...trendByDate.values()].sort((a, b) => a.date.localeCompare(b.date));

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 1: Summary (Executive Visual Dashboard matching UI Passport)
  // ═══════════════════════════════════════════════════════════════════════════
  const wsSum = wb.addWorksheet("Summary", {
    properties: { tabColor: { argb: "FF0F172A" } },
    views: [{ showGridLines: true }],
  });

  // 8 crisp columns (A..H) totaling 142 width units — fits A4 cleanly
  const sumColWidths = [27, 15, 12, 12, 14, 14, 14, 34];
  sumColWidths.forEach((w, idx) => { wsSum.getColumn(idx + 1).width = w; });
  const totalCols = sumColWidths.length;

  const passStatusSub = isPassDecomm
    ? `Decommissioned (${fp.decommissioned_reason || "Retired"}, ${fp.decommissioned_since || "-"})`
    : (isPassOos
        ? `Out of Service (${fp.out_of_service_reason || "Incident"}, ${fp.out_of_service_since || "-"})`
        : `Active Nodes: ${fp.configured_stages ?? 0}/4 | Lost Capacity: ${fp.lost_capacity_kw ?? 0} kW max`);

  _writeSheetTitleBlock(
    wsSum,
    totalCols,
    `${plantName} - ${invTag} INVERTER HEALTH PASSPORT`,
    `IP: ${inv.ip || "-"} | ${passStatusSub} | Window: ${winLabel} | Generated: ${generatedPht} PHT`,
  );

  // ── Hero KPI Strip (Rows 4-6) ────────────────────────────────────────────
  const heroTierKey = String(inv.tier_label || inv.tier || "offline").toLowerCase();
  const heroTierStyle = TABLE_TIER_STYLE[heroTierKey] || TABLE_TIER_STYLE[String(inv.tier || "offline").toLowerCase()] || TABLE_TIER_STYLE.offline;
  const heroFillArgb = heroTierStyle.fill.fgColor.argb;
  const heroTextArgb = heroTierStyle.font.color.argb;
  const heroScoreVal = isPassDecomm
    ? "DECOMM"
    : (isPassOos ? "OFF" : (inv.health_pct != null && Number.isFinite(Number(inv.health_pct)) ? Math.round(Number(inv.health_pct) * 10) / 10 : "—"));
  const heroScoreFmt = typeof heroScoreVal === "number" ? '0.0"%"' : null;
  const riskScoreVal = (!isPassDecomm && inv.risk_score != null && Number.isFinite(Number(inv.risk_score)))
    ? Math.round(Number(inv.risk_score) * 10) / 10
    : "—";
  const cmsLogsCount = Array.isArray(passportData?.maintenance_log)
    ? passportData.maintenance_log.filter((m) => (m.record_type || "maintenance") !== "pms").length
    : Number(hc.spare_parts_count || 0);
  const cmsCnt = Math.max(cmsLogsCount, Number(hc.spare_parts_count || 0));
  const alarmCnt = Number(inv.critical_alarms?.total_episodes || 0);
  const totalBays = Number(fp.total_bays || 4);
  const activeNodesCnt = Number(fp.configured_stages ?? 0);
  const missingNodesCnt = Number.isFinite(Number(fp.missing_stages))
    ? Number(fp.missing_stages)
    : Math.max(0, totalBays - activeNodesCnt);
  const hasLostCap = missingNodesCnt > 0 || Number(fp.lost_capacity_kw || 0) > 0;

  const heroCards = [
    {
      c1: 1, c2: 2,
      label: "OVERALL HEALTH",
      value: heroScoreVal,
      numFmt: heroScoreFmt,
      sub: String(inv.tier_label || inv.tier || "Offline").toUpperCase(),
      bg: heroFillArgb, fg: heroTextArgb, bClr: "FFCBD5E1", big: true,
    },
    {
      c1: 3, c2: 3,
      label: "RISK SCORE",
      value: riskScoreVal,
      numFmt: typeof riskScoreVal === "number" ? "0.0" : null,
      sub: "out of 100",
      bg: Number(inv.risk_score || 0) >= 50 ? "FFFEE2E2" : (Number(inv.risk_score || 0) >= 25 ? "FFFFEDD5" : "FFF8FAFC"),
      fg: Number(inv.risk_score || 0) >= 50 ? "FFDC2626" : (Number(inv.risk_score || 0) >= 25 ? "FFEA580C" : "FF0F172A"),
      bClr: Number(inv.risk_score || 0) >= 50 ? "FFFCA5A5" : (Number(inv.risk_score || 0) >= 25 ? "FFFDBA74" : "FFCBD5E1"),
    },
    {
      c1: 4, c2: 4,
      label: "ACTIVE NODES",
      value: isPassDecomm ? "DECOMM" : `${fp.configured_stages ?? 0}/4`,
      sub: "Power Blocks",
      bg: (fp.configured_stages ?? 0) < 4 ? "FFFFEDD5" : "FFECFDF5",
      fg: (fp.configured_stages ?? 0) < 4 ? "FFEA580C" : "FF15803D",
      bClr: (fp.configured_stages ?? 0) < 4 ? "FFFDBA74" : "FF86EFAC",
    },
    {
      c1: 5, c2: 6,
      label: isPassDecomm ? "RETIRED CAPACITY" : "LOST CAPACITY",
      value: isPassDecomm ? `${fp.decommissioned_capacity_kw || 997.6} kW max` : `${fp.lost_capacity_kw ?? 0} kW max`,
      sub: isPassDecomm
        ? `Since ${fp.decommissioned_since || "2026-08-07"}`
        : (missingNodesCnt > 0 ? `${missingNodesCnt} missing ${missingNodesCnt === 1 ? "node" : "nodes"}` : "Full 4-node capacity"),
      bg: hasLostCap ? "FFFFEDD5" : "FFECFDF5",
      fg: hasLostCap ? "FFEA580C" : "FF15803D",
      bClr: hasLostCap ? "FFFDBA74" : "FF86EFAC",
    },
    {
      c1: 7, c2: 7,
      label: "LAST PMS",
      value: hc.last_pms_date || "-",
      sub: `${hc.pms_count || 0} PMS logged`,
      bg: hc.last_pms_date ? "FFECFDF5" : "FFF8FAFC",
      fg: hc.last_pms_date ? "FF15803D" : "FF64748B",
      bClr: hc.last_pms_date ? "FF86EFAC" : "FFCBD5E1",
    },
    {
      c1: 8, c2: 8,
      label: "CMS & HW ALARMS",
      value: `${cmsCnt} CMS | ${alarmCnt} ${alarmCnt === 1 ? "Alarm" : "Alarms"}`,
      sub: `${hc.report_days || 0}d history (${hc.report_first_date || "-"} to ${hc.report_last_date || "-"})`,
      bg: alarmCnt > 0 ? "FFFEE2E2" : "FFEFF6FF",
      fg: alarmCnt > 0 ? "FFDC2626" : "FF1D4ED8",
      bClr: alarmCnt > 0 ? "FFFCA5A5" : "FF93C5FD",
    },
  ];

  wsSum.getRow(4).height = 18;
  wsSum.getRow(5).height = 30;
  wsSum.getRow(6).height = 17;
  for (const card of heroCards) {
    for (const rIdx of [4, 5, 6]) {
      if (card.c2 > card.c1) wsSum.mergeCells(rIdx, card.c1, rIdx, card.c2);
      for (let col = card.c1; col <= card.c2; col++) {
        const c = wsSum.getRow(rIdx).getCell(col);
        c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: card.bg } };
        c.border = {
          top:    rIdx === 4 ? { style: "thin", color: { argb: card.bClr } } : undefined,
          bottom: rIdx === 6 ? { style: "medium", color: { argb: card.bClr } } : undefined,
          left:   col === card.c1 ? { style: "thin", color: { argb: card.bClr } } : undefined,
          right:  col === card.c2 ? { style: "thin", color: { argb: card.bClr } } : undefined,
        };
      }
    }
    const cTop = wsSum.getRow(4).getCell(card.c1);
    cTop.value = card.label;
    cTop.font = { name: "Calibri", size: 8.5, bold: true, color: { argb: card.big ? card.fg : "FF475569" } };
    cTop.alignment = { vertical: "middle", horizontal: "center" };

    const cMid = wsSum.getRow(5).getCell(card.c1);
    cMid.value = typeof card.value === "number" ? card.value : _safeCell(card.value);
    if (card.numFmt && typeof card.value === "number") cMid.numFmt = card.numFmt;
    cMid.font = { name: "Calibri", size: card.big ? 19 : 12.5, bold: true, color: { argb: card.fg } };
    cMid.alignment = { vertical: "middle", horizontal: "center" };

    const cBot = wsSum.getRow(6).getCell(card.c1);
    cBot.value = _safeCell(card.sub);
    cBot.font = { name: "Calibri", size: 8.5, bold: Boolean(card.big), color: { argb: card.big ? card.fg : "FF475569" } };
    cBot.alignment = { vertical: "middle", horizontal: "center" };
  }

  let curRow = 7;

  // Optional Incident / Out-of-Service Banner
  if (isPassOos || isPassDecomm) {
    const bannerTxt = isPassDecomm
      ? `DECOMMISSIONED SINCE ${fp.decommissioned_since || "2026-08-07"} (${fp.decommissioned_reason || "Fire incident"}) — Electrically isolated and excluded from active fleet capacity & ongoing PMS.`
      : `OUT OF SERVICE SINCE ${fp.out_of_service_since || "2026-08-07"} (${fp.out_of_service_reason || "Fire incident"}) — Not yet decommissioned. Last log: ${fp.out_of_service_last_log || "2026-08-07 12:10 PHT"}. Non-operating & isolated — recommended for full inverter unit replacement or formal decommissioning.`;
    wsSum.mergeCells(curRow, 1, curRow, totalCols);
    const bRow = wsSum.getRow(curRow);
    const bCell = bRow.getCell(1);
    bCell.value = _safeCell(bannerTxt);
    bCell.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF991B1B" } };
    bCell.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    for (let c = 1; c <= totalCols; c++) {
      const ck = bRow.getCell(c);
      ck.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } };
      ck.border = {
        top: { style: "thin", color: { argb: "FFFCA5A5" } },
        bottom: { style: "thin", color: { argb: "FFFCA5A5" } },
        left: c === 1 ? { style: "medium", color: { argb: "FFDC2626" } } : undefined,
        right: c === totalCols ? { style: "thin", color: { argb: "FFFCA5A5" } } : undefined,
      };
    }
    bRow.height = _calcRowHeightFromCells(
      [{ text: bannerTxt, colW: sumColWidths.reduce((a, b) => a + b, 0), fontSize: 9.5, bold: true }],
      { minHeight: 24, maxHeight: 64, lineHeight: 14.5, pad: 8 },
    );
    curRow++;
  }

  const _writeSectionHeader = (titleTxt, cStart = 1, cEnd = totalCols) => {
    if (cEnd > cStart) wsSum.mergeCells(curRow, cStart, curRow, cEnd);
    const r = wsSum.getRow(curRow);
    r.height = 22;
    for (let c = cStart; c <= cEnd; c++) {
      const ck = r.getCell(c);
      ck.fill = SECTION_HDR_FILL;
      ck.border = {
        top:    { style: "thin", color: { argb: "FF0F172A" } },
        bottom: { style: "medium", color: { argb: "FF1D4ED8" } },
        left:   c === cStart ? { style: "thin", color: { argb: "FF0F172A" } } : undefined,
        right:  c === cEnd ? { style: "thin", color: { argb: "FF0F172A" } } : undefined,
      };
    }
    const cell = r.getCell(cStart);
    cell.value = titleTxt;
    cell.font = SECTION_HDR_FONT;
    cell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
    curRow++;
  };

  wsSum.getRow(curRow).height = 8;
  curRow++;

  // ── Section 1: Historical Health Trend Chart Band (Native Chart 1) ───────
  const hasTrendChartData = trendRows.some((r) => r.health_pct != null);
  let trendChartAnchor = null;
  if (hasTrendChartData) {
    _writeSectionHeader(`Health Trend (${winLabel})`);
    const chartStartRow1Based = curRow;
    const chartRowCount = 15;
    for (let i = 0; i < chartRowCount; i++) {
      wsSum.getRow(curRow).height = 18;
      curRow++;
    }
    trendChartAnchor = {
      fromCol: 0,
      fromRow: chartStartRow1Based - 1, // 0-based for OOXML twoCellAnchor
      toCol: totalCols,
      toRow: curRow - 1,
    };
    wsSum.getRow(curRow).height = 8;
    curRow++;
  }

  // ── Section 2: Hardware Subsystem Breakdown + Maintenance Context (Left A-D)
  //              & Native Horizontal Subsystem Bar Chart (Right E-H) ────────
  _writeSectionHeader("Subsystem Breakdown & Maintenance Summary");

  const subBlockTopRow1Based = curRow;

  // Sub-table header (Cols A-D)
  const subHdr = wsSum.getRow(curRow);
  subHdr.height = 22;
  const subHdrLabels = ["Subsystem", "Status", "Health %", "Risk"];
  subHdrLabels.forEach((lbl, idx) => {
    const c = subHdr.getCell(idx + 1);
    c.value = lbl;
    c.fill = RANK_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
    c.alignment = { vertical: "middle", horizontal: idx === 0 ? "left" : "center", indent: idx === 0 ? 1 : 0 };
    c.border = THIN_BORDER;
  });
  curRow++;

  const pillarStartRow1Based = curRow;
  const barChartLabels = [];
  const barChartValues = [];
  const barChartColors = [];

  pillars.forEach((p, idx) => {
    const r = wsSum.getRow(curRow);
    r.height = 23;
    const pFill = idx % 2 === 1 ? ZEBRA_ROW_FILL : { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } };
    const pNum = (!isPassDecomm && p.health_pct != null && Number.isFinite(Number(p.health_pct)))
      ? Math.round(Number(p.health_pct) * 10) / 10
      : null;
    const rNum = (!isPassDecomm && p.risk != null && Number.isFinite(Number(p.risk)))
      ? Math.round(Number(p.risk) * 10) / 10
      : null;
    const tStyle = TABLE_TIER_STYLE[String(p.tier_label || p.tier || "offline").toLowerCase()]
      || TABLE_TIER_STYLE[String(p.tier || "offline").toLowerCase()]
      || TABLE_TIER_STYLE.offline;

    const c0 = r.getCell(1);
    c0.value = _safeCell(p.label || "");
    c0.fill = pFill;
    c0.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF0F172A" } };
    c0.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
    c0.border = THIN_BORDER;

    const c1 = r.getCell(2);
    c1.value = _safeCell(isPassDecomm ? "Decomm." : (p.tier_label || "Offline"));
    c1.fill = tStyle.fill;
    c1.font = { ...tStyle.font, size: 9.5 };
    c1.alignment = { vertical: "middle", horizontal: "center" };
    c1.border = THIN_BORDER;

    const c2 = r.getCell(3);
    if (pNum != null) {
      c2.value = pNum;
      c2.numFmt = '0.0"%"';
      const hcStyle = _healthCellStyleFor(p.tier, pNum);
      c2.fill = hcStyle.fill;
      c2.font = hcStyle.font;
    } else {
      c2.value = null;
      c2.fill = pFill;
      c2.font = MUTED_DASH_FONT;
    }
    c2.alignment = { vertical: "middle", horizontal: "center" };
    c2.border = THIN_BORDER;

    const c3 = r.getCell(4);
    if (rNum != null) {
      c3.value = rNum;
      c3.numFmt = "0.0";
      c3.font = { name: "Calibri", size: 9.5, bold: rNum >= 25, color: { argb: rNum >= 50 ? "FFB91C1C" : (rNum >= 25 ? "FFC2410C" : "FF475569") } };
    } else {
      c3.value = "—";
      c3.font = MUTED_DASH_FONT;
    }
    c3.fill = pFill;
    c3.alignment = { vertical: "middle", horizontal: "center" };
    c3.border = THIN_BORDER;

    barChartLabels.push(String(p.label || ""));
    barChartValues.push(pNum != null ? pNum : null);
    barChartColors.push(_pillarBarHexColor(p.tier, pNum));
    curRow++;
  });
  const pillarEndRow1Based = curRow - 1;

  // Compact spacer row on left before Maintenance / PMS / Power Block Context
  wsSum.getRow(curRow).height = 7;
  curRow++;

  // Maintenance, PMS & Power Block Context block (Cols A-D, sits neatly beside the lower half of Chart 2!)
  const newPbList = (!isPassOos && !isPassDecomm && Array.isArray(hc.new_power_blocks)) ? hc.new_power_blocks : [];
  const newPbSummary = newPbList.length > 0
    ? newPbList.map((pb) => {
        const sfx = pb.verified_by_serial
          ? `S/N ${pb.observed_serial || "newer"}`
          : (pb.installed_date || `orig ${pb.original_serial || "—"}`);
        return `N${pb.slave} (${sfx})`;
      }).join(", ")
    : "None logged";

  const maintContextRows = [
    ["Last PMS Completed", `${hc.last_pms_date || "—"} (${hc.pms_count || 0} logged)`],
    ["CMS / Spare Parts", `${cmsCnt} logged (${hc.spare_parts_count || 0} spare parts)`],
    ["New Power Blocks", newPbSummary],
    ["Report History Used", `${hc.report_days || 0} days (${hc.report_first_date || "—"} → ${hc.report_last_date || "—"})`],
    ["Critical Alarm Policy", "Solar-window hardware faults (>= 5s)"],
  ];

  // Header bar for Maintenance Context (Cols A-D)
  wsSum.mergeCells(curRow, 1, curRow, 4);
  const mcHdr = wsSum.getRow(curRow);
  mcHdr.height = 20;
  for (let c = 1; c <= 4; c++) {
    mcHdr.getCell(c).fill = RANK_ROW_FILL;
    mcHdr.getCell(c).border = THIN_BORDER;
  }
  const mcHdrCell = mcHdr.getCell(1);
  mcHdrCell.value = "Maintenance, PMS & Power Block Context";
  mcHdrCell.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
  mcHdrCell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  curRow++;

  maintContextRows.forEach(([k, v], idx) => {
    wsSum.mergeCells(curRow, 2, curRow, 4);
    const r = wsSum.getRow(curRow);
    const fill = idx % 2 === 1 ? ZEBRA_ROW_FILL : { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } };
    const ck = r.getCell(1);
    ck.value = k;
    ck.fill = TOTAL_ROW_FILL;
    ck.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF334155" } };
    ck.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
    ck.border = THIN_BORDER;

    const cv = r.getCell(2);
    cv.value = _safeCell(v);
    cv.font = {
      name: "Calibri",
      size: 9.5,
      bold: k === "New Power Blocks" && newPbList.length > 0,
      color: { argb: k === "New Power Blocks" && newPbList.length > 0 ? "FF15803D" : "FF1E293B" },
    };
    cv.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    for (let c = 2; c <= 4; c++) {
      r.getCell(c).fill = fill;
      r.getCell(c).border = THIN_BORDER;
    }
    r.height = _calcRowHeightFromCells(
      [{ text: v, colW: sumColWidths[1] + sumColWidths[2] + sumColWidths[3], fontSize: 9.5 }],
      { minHeight: 20, maxHeight: 44, lineHeight: 13.5, pad: 6 },
    );
    curRow++;
  });

  const hasSubBarChart = pillars.length > 0 && !isPassDecomm && pillars.some((p) => p.health_pct != null && Number.isFinite(Number(p.health_pct)));
  const subBarChartAnchor = hasSubBarChart
    ? {
        fromCol: 4, // Col E (0-based)
        fromRow: subBlockTopRow1Based - 1,
        toCol: totalCols, // Col H right edge
        toRow: curRow - 1,
      }
    : null;

  wsSum.getRow(curRow).height = 8;
  curRow++;

  // ── Section 3: 4-Node Matrix (N1-N4) ─────────────────────────────────────
  _writeSectionHeader("Power Nodes (N1-N4)");
  const nmHdr = wsSum.getRow(curRow);
  nmHdr.height = 22;
  const nmCols = [
    { lbl: "Node", align: "left" },
    { lbl: "Status", align: "center" },
    { lbl: "Health %", align: "center" },
    { lbl: "TempCI °C", align: "center" },
    { lbl: "Peer ΔT °C", align: "center" },
    { lbl: "Derate (m)", align: "center" },
    { lbl: "Iac / Vac %", align: "center" },
    { lbl: "Top Finding", align: "left" },
  ];
  nmCols.forEach((col, idx) => {
    const c = nmHdr.getCell(idx + 1);
    c.value = col.lbl;
    c.fill = RANK_ROW_FILL;
    c.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
    c.alignment = { vertical: "middle", horizontal: col.align, indent: col.align === "left" ? 1 : 0 };
    c.border = THIN_BORDER;
  });
  curRow++;

  (inv.nodes || []).forEach((st, idx) => {
    const r = wsSum.getRow(curRow);
    const fill = idx % 2 === 1 ? ZEBRA_ROW_FILL : { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } };
    const pb = (!isPassOos && !isPassDecomm) ? (st.power_block || null) : null;
    const nodeLbl = pb?.is_new_power_block ? `N${st.slave} [NEW PB]` : `N${st.slave}`;
    const nodeStatus = (isPassDecomm || st.tier === "decommissioned")
      ? "Decommissioned"
      : (isPassOos
          ? "Out of Service"
          : (st.configured
              ? (st.tier === "eol" ? "Urgent" : st.tier === "aging" ? "Degraded" : st.tier === "watch" ? "Watch" : st.tier === "healthy" ? "Healthy" : "Offline")
              : "Disabled"));
    const tStyle = TABLE_TIER_STYLE[nodeStatus.toLowerCase()] || TABLE_TIER_STYLE.offline;
    const f1 = (v, sfx = "") => (v != null && Number.isFinite(Number(v))) ? `${Number(v).toFixed(1)}${sfx}` : "—";
    const imbalTxt = (st.iac_imbalance_pct != null || st.vac_imbalance_pct != null)
      ? `${f1(st.iac_imbalance_pct, "%")} / ${f1(st.vac_imbalance_pct, "%")}`
      : "—";
    const issueTxt = (isPassDecomm || st.tier === "decommissioned")
      ? `Decommissioned (${fp.decommissioned_reason || "Retired"})`
      : (isPassOos
          ? `Out of Service (${fp.out_of_service_reason || "Incident"} — Pending Replacement)`
          : (!st.configured ? "Disabled / Empty Node" : (st.top_issue || "Healthy — no active hardware faults")));

    for (let c = 1; c <= totalCols; c++) {
      r.getCell(c).fill = fill;
      r.getCell(c).border = SOFT_BORDER;
    }

    const cNode = r.getCell(1);
    cNode.value = _safeCell(nodeLbl);
    cNode.font = { name: "Calibri", size: 10, bold: true, color: { argb: pb?.is_new_power_block ? "FF15803D" : "FF0F172A" } };
    cNode.alignment = { vertical: "middle", horizontal: "left", indent: 1 };

    const cStat = r.getCell(2);
    cStat.value = nodeStatus;
    cStat.fill = tStyle.fill;
    cStat.font = { ...tStyle.font, size: 9.5 };
    cStat.alignment = { vertical: "middle", horizontal: "center" };

    const cHlth = r.getCell(3);
    if (!isPassDecomm && !isPassOos && st.configured && st.health_pct != null && Number.isFinite(Number(st.health_pct))) {
      const hp = Math.round(Number(st.health_pct) * 10) / 10;
      const hs = _healthCellStyleFor(st.tier, hp);
      cHlth.value = hp;
      cHlth.numFmt = '0.0"%"';
      cHlth.fill = hs.fill;
      cHlth.font = hs.font;
    } else {
      cHlth.value = "—";
      cHlth.font = MUTED_DASH_FONT;
    }
    cHlth.alignment = { vertical: "middle", horizontal: "center" };

    const cTemp = r.getCell(4);
    cTemp.value = st.configured && st.temp_ci_c != null ? Math.round(Number(st.temp_ci_c) * 10) / 10 : "—";
    if (typeof cTemp.value === "number") cTemp.numFmt = '0.0" °C"';
    cTemp.font = typeof cTemp.value === "number" ? BODY_FONT : MUTED_DASH_FONT;
    cTemp.alignment = { vertical: "middle", horizontal: "center" };

    const cDt = r.getCell(5);
    const hasDt = st.configured && st.peer_temp_delta_c != null && Number.isFinite(Number(st.peer_temp_delta_c));
    cDt.value = hasDt ? Math.round(Number(st.peer_temp_delta_c) * 10) / 10 : "—";
    if (hasDt) cDt.numFmt = '+0.0" °C";-0.0" °C";0.0" °C"';
    cDt.font = hasDt ? BODY_FONT : MUTED_DASH_FONT;
    cDt.alignment = { vertical: "middle", horizontal: "center" };

    const cDer = r.getCell(6);
    cDer.value = st.configured ? (st.thermal_derate_min ? `${st.thermal_derate_min}m` : "0") : "—";
    cDer.font = st.configured && st.thermal_derate_min > 0
      ? { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFC2410C" } }
      : (st.configured ? BODY_FONT : MUTED_DASH_FONT);
    cDer.alignment = { vertical: "middle", horizontal: "center" };

    const cImb = r.getCell(7);
    cImb.value = st.configured ? imbalTxt : "—";
    cImb.font = st.configured && imbalTxt !== "—" ? BODY_FONT : MUTED_DASH_FONT;
    cImb.alignment = { vertical: "middle", horizontal: "center" };

    const cIss = r.getCell(8);
    cIss.value = _safeCell(issueTxt);
    cIss.font = { name: "Calibri", size: 9.5, color: { argb: st.configured ? "FF1E293B" : "FF64748B" } };
    cIss.alignment = { vertical: "middle", horizontal: "left", wrapText: true };

    r.height = _calcRowHeightFromCells(
      [{ text: issueTxt, colW: sumColWidths[7], fontSize: 9.5 }],
      { minHeight: 22, maxHeight: 72, lineHeight: 14, pad: 7 },
    );
    curRow++;
  });

  wsSum.getRow(curRow).height = 8;
  curRow++;

  // ── Section 4: Primary Degradation Findings ──────────────────────────────
  const mergedDetailColW = sumColWidths.slice(1).reduce((a, b) => a + b, 0);
  _writeSectionHeader("Key Findings");
  const findings = Array.isArray(inv.top_findings) ? inv.top_findings : [];
  if (findings.length === 0) {
    wsSum.mergeCells(curRow, 1, curRow, totalCols);
    const r = wsSum.getRow(curRow);
    r.height = 22;
    const c = r.getCell(1);
    c.value = "No active degradation findings in this window.";
    c.font = { name: "Calibri", size: 9.5, italic: true, color: { argb: "FF15803D" } };
    c.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
    for (let col = 1; col <= totalCols; col++) {
      r.getCell(col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF0FDF4" } };
      r.getCell(col).border = SOFT_BORDER;
    }
    curRow++;
  } else {
    findings.forEach((f, idx) => {
      wsSum.mergeCells(curRow, 2, curRow, totalCols);
      const r = wsSum.getRow(curRow);
      const sev = String(f.severity || "info").toLowerCase();
      const sevMap = {
        eol:      { lbl: "URGENT",   bg: "FFFEE2E2", fg: "FFB91C1C" },
        urgent:   { lbl: "URGENT",   bg: "FFFEE2E2", fg: "FFB91C1C" },
        aging:    { lbl: "DEGRADED", bg: "FFFFEDD5", fg: "FFC2410C" },
        degraded: { lbl: "DEGRADED", bg: "FFFFEDD5", fg: "FFC2410C" },
        watch:    { lbl: "WATCH",    bg: "FFFEF9C3", fg: "FFA16207" },
        info:     { lbl: "INFO",     bg: "FFF1F5F9", fg: "FF475569" },
      };
      const st = sevMap[sev] || sevMap.info;
      const fill = idx % 2 === 1 ? ZEBRA_ROW_FILL : { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } };
      const cSev = r.getCell(1);
      cSev.value = st.lbl;
      cSev.fill = { type: "pattern", pattern: "solid", fgColor: { argb: st.bg } };
      cSev.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: st.fg } };
      cSev.alignment = { vertical: "middle", horizontal: "center" };
      cSev.border = THIN_BORDER;

      const cTxt = r.getCell(2);
      cTxt.value = _safeCell(f.text || "");
      cTxt.font = { name: "Calibri", size: 9.5, color: { argb: "FF1E293B" } };
      cTxt.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
      for (let col = 2; col <= totalCols; col++) {
        r.getCell(col).fill = fill;
        r.getCell(col).border = SOFT_BORDER;
      }
      r.height = _calcRowHeightFromCells(
        [{ text: f.text || "", colW: mergedDetailColW, fontSize: 9.5 }],
        { minHeight: 22, maxHeight: 72, lineHeight: 14, pad: 7 },
      );
      curRow++;
    });
  }

  wsSum.getRow(curRow).height = 8;
  curRow++;

  // ── Section 5: Future-Proofing Actions & Suggested Spares ────────────────
  _writeSectionHeader("Recommended Actions & Spare Parts");
  const actions = Array.isArray(inv.recommended_actions) ? inv.recommended_actions : [];
  if (actions.length === 0) {
    wsSum.mergeCells(curRow, 1, curRow, totalCols);
    const r = wsSum.getRow(curRow);
    r.height = 22;
    const c = r.getCell(1);
    c.value = "Continue standard preventive maintenance schedule.";
    c.font = { name: "Calibri", size: 9.5, italic: true, color: { argb: "FF475569" } };
    c.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
    for (let col = 1; col <= totalCols; col++) {
      r.getCell(col).fill = NOTE_ROW_FILL;
      r.getCell(col).border = SOFT_BORDER;
    }
    curRow++;
  } else {
    actions.forEach((a, idx) => {
      wsSum.mergeCells(curRow, 2, curRow, totalCols);
      const r = wsSum.getRow(curRow);
      const sev = String(a.severity || "watch").toLowerCase();
      const actSevMap = {
        eol:      { lbl: "URGENT",   bg: "FFFEE2E2", fg: "FFB91C1C" },
        urgent:   { lbl: "URGENT",   bg: "FFFEE2E2", fg: "FFB91C1C" },
        aging:    { lbl: "DEGRADED", bg: "FFFFEDD5", fg: "FFC2410C" },
        degraded: { lbl: "DEGRADED", bg: "FFFFEDD5", fg: "FFC2410C" },
        watch:    { lbl: "WATCH",    bg: "FFFEF9C3", fg: "FFA16207" },
        info:     { lbl: "INFO",     bg: "FFF1F5F9", fg: "FF475569" },
      };
      const ast = actSevMap[sev] || actSevMap.watch;
      const fill = idx % 2 === 1 ? ZEBRA_ROW_FILL : { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } };
      const cSev = r.getCell(1);
      cSev.value = ast.lbl;
      cSev.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ast.bg } };
      cSev.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: ast.fg } };
      cSev.alignment = { vertical: "middle", horizontal: "center" };
      cSev.border = THIN_BORDER;

      const cTxt = r.getCell(2);
      cTxt.value = _safeCell(a.action || "");
      cTxt.font = { name: "Calibri", size: 9.5, color: { argb: "FF1E293B" } };
      cTxt.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
      for (let col = 2; col <= totalCols; col++) {
        r.getCell(col).fill = fill;
        r.getCell(col).border = SOFT_BORDER;
      }
      r.height = _calcRowHeightFromCells(
        [{ text: a.action || "", colW: mergedDetailColW, fontSize: 9.5 }],
        { minHeight: 22, maxHeight: 72, lineHeight: 14, pad: 7 },
      );
      curRow++;
    });
  }

  const sparesList = Array.isArray(fp.spares_suggested) ? fp.spares_suggested : [];
  if (sparesList.length > 0) {
    wsSum.mergeCells(curRow, 2, curRow, totalCols);
    const r = wsSum.getRow(curRow);
    const spTxt = sparesList.join(" · ");
    const cLbl = r.getCell(1);
    cLbl.value = "Suggested Spares";
    cLbl.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFF6FF" } };
    cLbl.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF1D4ED8" } };
    cLbl.alignment = { vertical: "middle", horizontal: "center" };
    cLbl.border = THIN_BORDER;

    const cVal = r.getCell(2);
    cVal.value = _safeCell(spTxt);
    cVal.font = { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF1E3A5F" } };
    cVal.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    for (let col = 2; col <= totalCols; col++) {
      r.getCell(col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
      r.getCell(col).border = THIN_BORDER;
    }
    r.height = _calcRowHeightFromCells(
      [{ text: spTxt, colW: mergedDetailColW, fontSize: 9.5, bold: true }],
      { minHeight: 22, maxHeight: 56, lineHeight: 14, pad: 7 },
    );
    curRow++;
  }

  wsSum.getRow(curRow).height = 8;
  curRow++;

  // ── Section 6: External DC Field & Diagnostics (Not Scored · 0% Weight) ──
  _writeSectionHeader("External DC & Diagnostics (Non-Scored)");
  const extPairs = [
    [
      "DC Ground Impedance (14d Min)",
      inv.external_diagnostics?.dc_field?.zmin_kohm != null ? `${inv.external_diagnostics.dc_field.zmin_kohm} kΩ` : "—",
      "Array Peer Yield (14d)",
      inv.external_diagnostics?.dc_field?.worst_peer_yield_pct != null ? `${inv.external_diagnostics.dc_field.worst_peer_yield_pct}%` : "—",
    ],
    [
      "Firmware",
      (hc.firmware_versions || []).join(", ") || "Not scanned",
      "Data Availability (14d / Window)",
      `${inv.external_diagnostics?.control_comms?.availability_14d_pct ?? "—"}% / ${hc.availability_window_pct ?? "—"}%`,
    ],
  ];
  extPairs.forEach(([k1, v1, k2, v2]) => {
    wsSum.mergeCells(curRow, 2, curRow, 4);
    wsSum.mergeCells(curRow, 5, curRow, 6);
    wsSum.mergeCells(curRow, 7, curRow, 8);
    const r = wsSum.getRow(curRow);
    r.height = 21;
    const setKv = (colStart, colEnd, txt, isKey) => {
      for (let c = colStart; c <= colEnd; c++) {
        r.getCell(c).fill = isKey ? TOTAL_ROW_FILL : { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } };
        r.getCell(c).border = THIN_BORDER;
      }
      const cell = r.getCell(colStart);
      cell.value = _safeCell(txt);
      cell.font = isKey ? { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF334155" } } : BODY_FONT;
      cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    };
    setKv(1, 1, k1, true);
    setKv(2, 4, v1, false);
    setKv(5, 6, k2, true);
    setKv(7, 8, v2, false);
    r.height = _calcRowHeightFromCells(
      [
        { text: k1, colW: sumColWidths[0], fontSize: 9.5, bold: true },
        { text: v1, colW: sumColWidths[1] + sumColWidths[2] + sumColWidths[3], fontSize: 10 },
        { text: k2, colW: sumColWidths[4] + sumColWidths[5], fontSize: 9.5, bold: true },
        { text: v2, colW: sumColWidths[6] + sumColWidths[7], fontSize: 10 },
      ],
      { minHeight: 22, maxHeight: 54, lineHeight: 14, pad: 7 },
    );
    curRow++;
  });

  const extNotes = [
    ...(inv.external_diagnostics?.dc_field?.notes || []),
    ...(inv.external_diagnostics?.control_comms?.notes || []),
  ];
  if (extNotes.length > 0) {
    wsSum.mergeCells(curRow, 1, curRow, totalCols);
    const r = wsSum.getRow(curRow);
    const noteStr = _formatCellLines(extNotes.map((n) => n.text));
    const c = r.getCell(1);
    c.value = noteStr;
    c.font = { name: "Calibri", size: 9, color: { argb: "FF475569" } };
    c.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    for (let col = 1; col <= totalCols; col++) {
      r.getCell(col).fill = NOTE_ROW_FILL;
      r.getCell(col).border = SOFT_BORDER;
    }
    r.height = _calcRowHeightFromCells(
      [{ text: noteStr, colW: sumColWidths.reduce((a, b) => a + b, 0), fontSize: 9 }],
      { minHeight: 20, maxHeight: 96, lineHeight: 13.5, pad: 7 },
    );
    curRow++;
  }

  wsSum.pageSetup = {
    paperSize: 9, // A4
    orientation: "portrait",
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 1,
    margins: { left: 0.3, right: 0.3, top: 0.35, bottom: 0.35, header: 0.15, footer: 0.15 },
  };

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 2: Trend History (Chronological Ascending — Live Data for Chart 1)
  // ═══════════════════════════════════════════════════════════════════════════
  _addCleanTableSheet(wb, {
    name: "Trend History",
    title: `${plantName} - ${invTag} Health Trend Data`,
    subtitle: `Window: ${winLabel} | Chronological snapshots`,
    tabColor: "FF2563EB",
    tierColKey: "status",
    columns: [
      { key: "date", label: "Date", width: 14, align: "center" },
      { key: "health_pct", label: "Health %", width: 12, numFmt: "0.0" },
      { key: "igbt_risk", label: "IGBT Risk", width: 12, numFmt: "0.0" },
      { key: "ac_risk", label: "AC/K1 Risk", width: 12, numFmt: "0.0" },
      { key: "cooling_risk", label: "Cooling Risk", width: 13.5, numFmt: "0.0" },
      { key: "capacity_risk", label: "Capacity Risk", width: 14, numFmt: "0.0" },
      { key: "active_stages", label: "Active Nodes", width: 13.5, numFmt: "#,##0" },
      { key: "status", label: "Status", width: 16, align: "center" },
    ],
    rows: trendRows,
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 3: Nodes (N1-N4)
  // ═══════════════════════════════════════════════════════════════════════════
  const stageRows = (inv.nodes || []).map((st) => ({
    stage: (!isPassOos && !isPassDecomm && st.power_block?.is_new_power_block) ? `N${st.slave} [NEW PB]` : `N${st.slave}`,
    status: (isPassDecomm || st.tier === "decommissioned")
      ? "Decommissioned"
      : (isPassOos
          ? "Out of Service"
          : (st.configured ? (st.tier === "eol" ? "Urgent" : st.tier === "aging" ? "Degraded" : st.tier === "watch" ? "Watch" : st.tier === "healthy" ? "Healthy" : "Offline") : "Disabled")),
    health_pct: isPassDecomm || isPassOos ? null : st.health_pct,
    temp_ci: st.temp_ci_c,
    peer_dt: st.peer_temp_delta_c,
    iac_imbal: st.iac_imbalance_pct,
    vac_imbal: st.vac_imbalance_pct,
    alarms: st.critical_alarm_episodes || 0,
    issue: st.top_issue || "",
  }));
  _addCleanTableSheet(wb, {
    name: "Nodes (N1-N4)",
    title: `${plantName} - ${invTag} Power Nodes (N1-N4)`,
    subtitle: "Per-node temperature delta, current/voltage imbalance, hardware alarms, and status",
    tabColor: "FF0F766E",
    tierColKey: "status",
    columns: [
      { key: "stage", label: "Node", width: 15, align: "center" },
      { key: "status", label: "Status", width: 16, align: "center" },
      { key: "health_pct", label: "Health %", width: 12, numFmt: "0.0" },
      { key: "temp_ci", label: "TempCI °C", width: 13.5, numFmt: "0.0" },
      { key: "peer_dt", label: "Peer ΔT °C", width: 13.5, numFmt: "+0.0;-0.0;0.0" },
      { key: "iac_imbal", label: "Iac Imbal %", width: 14, numFmt: "0.00" },
      { key: "vac_imbal", label: "Vac Imbal %", width: 14, numFmt: "0.00" },
      { key: "alarms", label: "HW Alarms", width: 13, numFmt: "#,##0" },
      { key: "issue", label: "Top Finding", width: 56, wrap: true, autoFitLine: true, maxWidth: 120 },
    ],
    rows: stageRows,
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 4: Critical Alarms (newest first)
  // ═══════════════════════════════════════════════════════════════════════════
  const alRows = (passportData?.recent_critical_alarms || []).map((a) => ({
    ts: _fmtManilaTs(a.ts),
    stage: `N${a.unit}`,
    code: a.alarm_hex,
    alarm: (a.critical_labels || []).join(" + "),
    duration_min: a.live ? null : Math.round(((a.duration_s || 0) / 60) * 10) / 10,
    status: a.live ? "LIVE" : "Cleared",
  }));
  const wsAl = _addCleanTableSheet(wb, {
    name: "Critical Alarms",
    title: `${plantName} - ${invTag} Critical Alarms`,
    subtitle: "Daytime hardware fault episodes (>= 5s), newest first",
    tabColor: "FFDC2626",
    tierColKey: "status",
    columns: [
      { key: "ts", label: "Date / Time", width: 19, align: "center" },
      { key: "stage", label: "Node", width: 9.5, align: "center" },
      { key: "code", label: "Code", width: 11, align: "center" },
      { key: "alarm", label: "Critical Alarm", width: 54, wrap: true, autoFitLine: true, maxWidth: 115 },
      { key: "duration_min", label: "Duration (min)", width: 18, numFmt: "0.0" },
      { key: "status", label: "Status", width: 12, align: "center" },
    ],
    rows: alRows,
  });
  if (alRows.length === 0) {
    wsAl.mergeCells(5, 1, 5, 6);
    const emptyR = wsAl.getRow(5);
    emptyR.height = 24;
    const ec = emptyR.getCell(1);
    ec.value = "No solar-window hardware critical alarms recorded in this window.";
    ec.font = { name: "Calibri", size: 9.5, italic: true, color: { argb: "FF15803D" } };
    ec.alignment = { vertical: "middle", horizontal: "center" };
    for (let c = 1; c <= 6; c++) {
      emptyR.getCell(c).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF0FDF4" } };
      emptyR.getCell(c).border = SOFT_BORDER;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Sheet 5: PMS & Spare Parts (newest first)
  // ═══════════════════════════════════════════════════════════════════════════
  const passMaintRows = (passportData?.maintenance_log || []).map((m) => ({
    date: _fmtManilaDate(m.performed_at_ms),
    type: _maintTypeLabel(m.record_type),
    stage: m.slave ? `N${m.slave}` : "All Nodes",
    part_code: m.part_code || "",
    qty: m.qty != null && Number.isFinite(Number(m.qty)) ? Number(m.qty) : "",
    action: m.action_type || "",
    subsystem: m.subsystem || "all",
    performed_by: m.performed_by || "",
    notes: m.notes || "",
  }));
  _addCleanTableSheet(wb, {
    name: "PMS & Spare Parts",
    title: `${plantName} - ${invTag} PMS & Maintenance Log`,
    subtitle: "Preventive maintenance (PMS), corrective repairs (CMS), and spare parts replaced, newest first",
    tabColor: "FFD97706",
    columns: [
      { key: "date", label: "Date", width: 13.5, align: "center" },
      { key: "type", label: "Type", width: 16, align: "center" },
      { key: "stage", label: "Node", width: 12, align: "center" },
      { key: "part_code", label: "Part / Ref", width: 18, align: "center" },
      { key: "qty", label: "Qty", width: 8, numFmt: "#,##0.##" },
      { key: "action", label: "Action / Replacement", width: 42, wrap: true },
      { key: "subsystem", label: "Subsystem", width: 16, align: "center" },
      { key: "performed_by", label: "Performed By", width: 32, wrap: true },
      { key: "notes", label: "Details / Checklist", width: 68, wrap: true },
    ],
    rows: passMaintRows,
  });

  // ── Serialize ExcelJS workbook & inject native editable OOXML charts ─────
  const rawBuf = Buffer.from(await wb.xlsx.writeBuffer());
  const chartEntries = [];

  if (trendChartAnchor && trendRows.length > 0) {
    // _addCleanTableSheet writes header at Row 4 and data starting at Row 5
    const trendStartRow = 5;
    const trendEndRow = 4 + trendRows.length;
    chartEntries.push({
      name: `${invTag} Health Trend`,
      ...trendChartAnchor,
      chartXml: _buildTrendLineChartXml({
        title: `${invTag} Health Trend (${winLabel})`,
        sheetName: "Trend History",
        startRow: trendStartRow,
        endRow: trendEndRow,
        labels: trendRows.map((r) => r.date),
        seriesList: [
          { name: "Health %",     col: "B", color: "16A34A", widthEmu: 28575, dash: null,   values: trendRows.map((r) => r.health_pct) },
          { name: "IGBT Risk",    col: "C", color: "DC2626", widthEmu: 19050, dash: "dash", values: trendRows.map((r) => r.igbt_risk) },
          { name: "Cooling Risk", col: "E", color: "F59E0B", widthEmu: 19050, dash: "dash", values: trendRows.map((r) => r.cooling_risk) },
        ],
      }),
    });
  }

  if (subBarChartAnchor && barChartLabels.length > 0) {
    chartEntries.push({
      name: `${invTag} Subsystem Health`,
      ...subBarChartAnchor,
      chartXml: _buildSubsystemBarChartXml({
        title: "Subsystem Health (%)",
        sheetName: "Summary",
        startRow: pillarStartRow1Based,
        endRow: pillarEndRow1Based,
        labels: barChartLabels,
        values: barChartValues,
        colors: barChartColors,
      }),
    });
  }

  return _injectNativeChartsIntoXlsx(rawBuf, chartEntries);
}

/**
 * 3. Tidy IGBT Modules Fleet Workbook (.xlsx)
 */
async function buildIgbtFleetXlsx(igbtData, opts = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;

  const plantName = String(opts?.plantName || "ADSI Solar Plant").trim().toUpperCase();
  const generatedPht = _fmtManilaTs(igbtData?.generated_at_ms || Date.now());
  const winLbl = igbtData?.rolling_window_days === 0
    ? "All History"
    : `${igbtData?.rolling_window_days || 90} days`;
  const rows = (igbtData?.nodes || []).map((n) => {
    const oosInfo = inverterHealth.getDecommissionedInfo(n.inverter);
    const isOosNode = Boolean(oosInfo) && (n.tier === "offline" || n.health_score == null || n.is_online_now === false);
    const statusLbl = isOosNode
      ? (oosInfo.status === "decommissioned" ? "Decommissioned" : "Out of Service")
      : (n.tier ? (n.tier === "eol" ? "Urgent" : n.tier === "aging" ? "Degraded" : n.tier === "watch" ? "Watch" : n.tier === "healthy" ? "Healthy" : "Offline") : "Offline");
    return {
      inverter: `INV ${String(n.inverter).padStart(2, "0")}`,
      stage: `N${n.slave}`,
      status: statusLbl,
      health_pct: isOosNode ? null : (n.health_score != null ? Math.round((100 - Number(n.health_score)) * 10) / 10 : null),
      frama: Number(n.frama_total ?? n.counts?.frama ?? 0),
      thermal: Number(n.thermal_trips ?? n.counts?.thermal ?? 0),
      pi_sat: Number(n.pi_ana_trips ?? n.counts?.pi_sat ?? 0),
      temp_c: isOosNode ? null : (n.temp_pe_now_c ?? n.current_state?.temp_c ?? null),
      iac_imbal: isOosNode ? null : (() => {
        const v = n.imbalance_pct ?? n.current_state?.iac_imbalance_pct;
        return v != null && Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null;
      })(),
      yoy_drift: isOosNode ? null : (() => {
        const v = n.yoy_drift_c ?? n.current_state?.temp_delta_yoy_c;
        return v != null && Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null;
      })(),
      last_event: _humanizeStopEvent(n.last_event_motive_name || n.last_event?.motive_label || "—"),
    };
  });

  _addCleanTableSheet(wb, {
    name: "IGBT Modules",
    title: `${plantName} - IGBT Module Health Report`,
    subtitle: `Window: ${winLbl} | Generated: ${generatedPht} PHT`,
    tabColor: "FF0F766E",
    tierColKey: "status",
    columns: [
      { key: "inverter", label: "Inverter", width: 12, align: "center" },
      { key: "stage", label: "Node", width: 9, align: "center" },
      { key: "status", label: "Status", width: 16, align: "center" },
      { key: "health_pct", label: "Health %", width: 12, numFmt: '0.0"%"' },
      { key: "frama", label: "FRAMA", width: 10, numFmt: "#,##0" },
      { key: "thermal", label: "Thermal", width: 10.5, numFmt: "#,##0" },
      { key: "pi_sat", label: "PI Sat", width: 10, numFmt: "#,##0" },
      { key: "temp_c", label: "TempCI °C", width: 13.5, numFmt: '0.0" °C"' },
      { key: "iac_imbal", label: "Iac Imbal %", width: 14, numFmt: '0.00"%"' },
      { key: "yoy_drift", label: "YoY Drift °C", width: 14.5, numFmt: '+0.00" °C";-0.00" °C";0.00" °C"' },
      { key: "last_event", label: "Last Event", width: 34, wrap: true, autoFitLine: true, maxWidth: 80 },
    ],
    rows,
  });

  const arrBuf = await wb.xlsx.writeBuffer();
  return Buffer.from(arrBuf);
}

/**
 * 4. Tidy AC Contactor (K1) Fleet Workbook (.xlsx)
 */
async function buildContactorFleetXlsx(ctData, opts = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;

  const plantName = String(opts?.plantName || "ADSI Solar Plant").trim().toUpperCase();
  const generatedPht = _fmtManilaTs(ctData?.generated_at_ms || Date.now());
  const winLbl = ctData?.rolling_window_days === 0
    ? "All History"
    : `${ctData?.rolling_window_days || 90} days`;
  const rows = (ctData?.nodes || []).map((n) => {
    const oosInfo = inverterHealth.getDecommissionedInfo(n.inverter);
    const hasNoLiveSignal = n.vac_imbalance_pct == null && n.conex_lifetime == null && n.current_state?.vac_imbalance_pct == null && n.is_online_now === false;
    const isOosNode = Boolean(oosInfo) && (n.tier === "offline" || n.health_score == null || hasNoLiveSignal);
    const statusLbl = isOosNode
      ? (oosInfo.status === "decommissioned" ? "Decommissioned" : "Out of Service")
      : (n.tier ? (n.tier === "eol" ? "Urgent" : n.tier === "aging" ? "Degraded" : n.tier === "watch" ? "Watch" : n.tier === "healthy" ? "Healthy" : "Offline") : "Offline");
    const safeConex = isOosNode ? null : _sanitizeConexLifetime(n.conex_lifetime ?? n.current_state?.conexiones_total);
    return {
      inverter: `INV ${String(n.inverter).padStart(2, "0")}`,
      stage: `N${n.slave}`,
      status: statusLbl,
      health_pct: isOosNode ? null : (n.health_score != null ? Math.round((100 - Number(n.health_score)) * 10) / 10 : null),
      stops: Number(n.stop_count ?? n.counts?.contactor ?? 0),
      chatter: Number(n.chatter_count ?? n.counts?.chatter ?? 0),
      vac_imbal: isOosNode ? null : (() => {
        const v = n.vac_imbalance_pct ?? n.current_state?.vac_imbalance_pct;
        return v != null && Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null;
      })(),
      conex_total: safeConex,
      last_event: _humanizeStopEvent(n.last_event_motive_name || n.last_event?.motive_label || "—"),
    };
  });

  _addCleanTableSheet(wb, {
    name: "AC Contactor (K1)",
    title: `${plantName} - AC Contactor (K1) Health Report`,
    subtitle: `Window: ${winLbl} | Generated: ${generatedPht} PHT`,
    tabColor: "FF1D4ED8",
    tierColKey: "status",
    columns: [
      { key: "inverter", label: "Inverter", width: 12, align: "center" },
      { key: "stage", label: "Node", width: 9, align: "center" },
      { key: "status", label: "Status", width: 16, align: "center" },
      { key: "health_pct", label: "Health %", width: 12, numFmt: '0.0"%"' },
      { key: "stops", label: "K1 Stops", width: 11.5, numFmt: "#,##0" },
      { key: "chatter", label: "Chatter", width: 10.5, numFmt: "#,##0" },
      { key: "vac_imbal", label: "Vac Imbal %", width: 14, numFmt: '0.00"%"' },
      { key: "conex_total", label: "Conex Lifetime", width: 17, numFmt: "#,##0" },
      { key: "last_event", label: "Last Event", width: 34, wrap: true, autoFitLine: true, maxWidth: 80 },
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
