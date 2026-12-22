"use strict";

/**
 * inverterHealthXlsx.js — Executive, Cross-Linked ExcelJS Workbook Generators
 *
 *   1. buildFleetInverterHealthXlsx(fleetData) — 7-Sheet Executive All-Time Fleet Workbook
 *      All cross-sheet metrics are synchronized via live Excel formulas (with cached results)
 *      so every number across all 7 tabs coincides 100%. Chronological matrices display
 *      NEWEST AT TOP -> OLDEST AT BOTTOM so current status is visible immediately.
 *      - Sheet 1: Executive Summary    (Viewport-calibrated 254-width boardroom view, 7 equal KPI cards incl. Pnominal MWac,
 *                                       2 live native OOXML vector charts, Priority Action Register, Governance Strip, Subsystem Health Basis)
 *      - Sheet 2: Fleet Scorecard      (27-unit priority-ranked engineering register + Fleet Totals + Subsystem Summary & Basis)
 *      - Sheet 3: Health Trend Matrix  (Ranking, Latest Health, Status Tier, Active Nodes, newest-first Date × Inv + Fleet Avg)
 *      - Sheet 4: PMS Compliance       (Total PMS, Latest PMS, newest-first Period × Inv + Fleet %)
 *      - Sheet 5: CMS & Spare Parts    (Total CMS, Latest CMS, newest-first non-empty Date × Inv)
 *      - Sheet 6: Alarms History       (Ranking, Total Daytime, HW Raw, HW Confirmed, newest-first non-empty Date × Inv)
 *      - Sheet 7: Downtime Analysis    (Ranking, Total DT Mins & Hrs, newest-first non-empty Date × Inv + Daily Total)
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

const BODY_FONT        = { name: "Aptos", size: 10, color: { argb: "FF1E293B" } };
const TITLE_BAR_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
const TITLE_BAR_FONT   = { name: "Aptos", size: 16, bold: true, color: { argb: "FFFFFFFF" } };
const SUBTITLE_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
const SUBTITLE_FONT    = { name: "Aptos", size: 9, color: { argb: "FF334155" } };
const SUBTITLE_BORDER  = {
  top:    { style: "thin",   color: { argb: "FFE2E8F0" } },
  left:   { style: "thin",   color: { argb: "FFE2E8F0" } },
  right:  { style: "thin",   color: { argb: "FFE2E8F0" } },
  bottom: { style: "medium", color: { argb: "FF1D4ED8" } },
};
const MATRIX_HDR_FILL  = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } };
const MATRIX_HDR_FONT  = { name: "Aptos", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
const SECTION_HDR_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } };
const SECTION_HDR_FONT = { name: "Aptos", size: 9, bold: true, color: { argb: "FFFFFFFF" } };
const FOOTER_FILL      = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
const FOOTER_FONT      = { name: "Aptos", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
const RANK_ROW_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };
const TOTAL_ROW_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
const NOTE_ROW_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
const ZEBRA_ROW_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
const DATE_COL_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
const DATE_COL_FONT    = { name: "Aptos", size: 10, bold: true, color: { argb: "FF0F172A" } };
const MUTED_DASH_FONT  = { name: "Aptos", size: 9, color: { argb: "FF94A3B8" } };

// Refined vibrant 6-level heatmap palette (high contrast, crisp engineering hues)
const HEALTH_CELL_STYLE = {
  very_healthy:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF16A34A" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FFFFFFFF" } } },
  healthy:        { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF65C466" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF0F172A" } } },
  watch:          { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFACC15" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF111827" } } },
  degraded:       { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFF97316" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FFFFFFFF" } } },
  urgent:         { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFDC2626" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FFFFFFFF" } } },
  offline:        { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF64748B" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FFFFFFFF" } } },
  decommissioned: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF334155" } }, font: { name: "Aptos", size: 9,   bold: true, italic: true, color: { argb: "FFE2E8F0" } } },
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
  healthy:          { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFBBF7D0" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF166534" } } },
  watch:            { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDE68A" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF92400E" } } },
  aging:            { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDBA74" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF9A3412" } } },
  degraded:         { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDBA74" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF9A3412" } } },
  eol:              { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF991B1B" } } },
  urgent:           { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF991B1B" } } },
  offline:          { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF475569" } } },
  "out of service": { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF991B1B" } } },
  decommissioned:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFCBD5E1" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF334155" } } },
  live:             { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } }, font: { name: "Aptos", size: 10, bold: true, color: { argb: "FF991B1B" } } },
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
  lbl.font = { name: "Aptos", size: 9, bold: true, color: { argb: "FF334155" } };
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
    c.font = item.font || { name: "Aptos", size: 10, bold: true, color: { argb: "FF1E293B" } };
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

// ─── Executive Institutional Palette & Helpers (8-Sheet Fleet Report) ────────

const EXEC_FONT = "Aptos";
const EXEC_PEAK_KW_PER_NODE = 249.41;
const EXEC_NOMINAL_MW_PER_INV = 0.917;
const EXEC_NOMINAL_MW_PER_NODE = EXEC_NOMINAL_MW_PER_INV / 4;

const EC = {
  navyDeep:    "FF0B1F3A",
  navyMid:     "FF1B365D",
  goldRule:    "FFB8860B",
  goldText:    "FFF3D078",
  white:       "FFFFFFFF",
  canvasSoft:  "FFF8FAFC",
  slateLight:  "FFF1F5F9",
  slateGroup:  "FFE2E8F0",
  borderSoft:  "FFE2E8F0",
  borderMed:   "FFCBD5E1",
  borderDark:  "FF94A3B8",
  inkPrimary:  "FF0F172A",
  inkSecond:   "FF1E293B",
  inkMuted:    "FF475569",
  inkFaint:    "FF94A3B8",
  tealDeep:    "FF0F766E",

  greenDeep:   "FF14532D",
  greenBadge:  "FF15803D",
  greenRich:   "FFBBF7D0",
  greenTint:   "FFDCFCE7",
  greenSoft:   "FFECFDF5",
  greenBdr:    "FF16A34A",

  amberDeep:   "FF78350F",
  amberBadge:  "FFD97706",
  amberRich:   "FFFDE68A",
  amberTint:   "FFFEF3C7",
  amberSoft:   "FFFFFBEB",
  amberBdr:    "FFF59E0B",

  orangeDeep:  "FF7C2D12",
  orangeBadge: "FFEA580C",
  orangeRich:  "FFFDBA74",
  orangeTint:  "FFFFEDD5",
  orangeBdr:   "FFEA580C",

  redDeep:     "FF7F1D1D",
  redBadge:    "FFDC2626",
  redRich:     "FFFCA5A5",
  redMed:      "FFFECACA",
  redTint:     "FFFEE2E2",
  redSoft:     "FFFEF2F2",
  redBdr:      "FFDC2626",

  oosFill:     "FFE2E8F0",
  oosText:     "FF1E293B",
};

const _eFill = (argb) => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
const _eFont = (size, opts = {}) => ({
  name: EXEC_FONT,
  size: Math.round(Number(size) || 10),
  bold: Boolean(opts.bold),
  italic: Boolean(opts.italic),
  color: { argb: opts.color || EC.inkPrimary },
});
function _enforceWorkbookFont(wb, fontName = EXEC_FONT, defaultSize = 10) {
  for (const ws of wb.worksheets || []) {
    ws.eachRow((row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const f = cell.font && typeof cell.font === "object" ? cell.font : {};
        const nextSize = Math.round(Number(f.size) || defaultSize);
        if (f.name !== fontName || f.size !== nextSize) {
          cell.font = { ...f, name: fontName, size: nextSize };
        }
        if (cell.value && typeof cell.value === "object" && Array.isArray(cell.value.richText)) {
          for (const run of cell.value.richText) {
            const rf = run.font && typeof run.font === "object" ? run.font : {};
            const nextRtSize = Math.round(Number(rf.size) || defaultSize);
            if (rf.name !== fontName || rf.size !== nextRtSize) {
              run.font = { ...rf, name: fontName, size: nextRtSize };
            }
          }
        }
      });
    });
  }
}
const _eBox = (argb) => ({
  top: { style: "thin", color: { argb } },
  bottom: { style: "thin", color: { argb } },
  left: { style: "thin", color: { argb } },
  right: { style: "thin", color: { argb } },
});

const E_BDR_SOFT = _eBox(EC.borderSoft);
const E_BDR_THIN = _eBox(EC.borderMed);
const E_BDR_HDR = {
  top: { style: "thin", color: { argb: EC.navyDeep } },
  bottom: { style: "medium", color: { argb: EC.goldRule } },
  left: { style: "thin", color: { argb: "FF1E3A5F" } },
  right: { style: "thin", color: { argb: "FF1E3A5F" } },
};

const E_TIER_STYLE = {
  healthy:          { fill: _eFill(EC.greenTint),  font: _eFont(10, { bold: true, color: EC.greenDeep }),  barHex: "15803D" },
  watch:            { fill: _eFill(EC.amberTint),  font: _eFont(10, { bold: true, color: EC.amberDeep }),  barHex: "D97706" },
  aging:            { fill: _eFill(EC.orangeTint), font: _eFont(10, { bold: true, color: EC.orangeDeep }), barHex: "EA580C" },
  degraded:         { fill: _eFill(EC.orangeTint), font: _eFont(10, { bold: true, color: EC.orangeDeep }), barHex: "EA580C" },
  eol:              { fill: _eFill(EC.redTint),    font: _eFont(10, { bold: true, color: EC.redDeep }),    barHex: "DC2626" },
  urgent:           { fill: _eFill(EC.redTint),    font: _eFont(10, { bold: true, color: EC.redDeep }),    barHex: "DC2626" },
  "out of service": { fill: _eFill(EC.oosFill),    font: _eFont(10, { bold: true, color: EC.oosText }),    barHex: "64748B" },
  offline:          { fill: _eFill(EC.oosFill),    font: _eFont(10, { bold: true, color: EC.oosText }),    barHex: "64748B" },
  decommissioned:   { fill: _eFill(EC.oosFill),    font: _eFont(10, { bold: true, color: EC.inkMuted }),   barHex: "94A3B8" },
};

const E_ALERT_STYLE = {
  "RED FLAG":     { fill: _eFill(EC.redBadge),   font: _eFont(10, { bold: true, color: EC.white }) },
  "YELLOW ALERT": { fill: _eFill(EC.amberBadge), font: _eFont(10, { bold: true, color: EC.white }) },
  "GREEN":        { fill: _eFill(EC.greenBadge), font: _eFont(10, { bold: true, color: EC.white }) },
};

const E_NODE_BADGE = {
  healthy: { fill: _eFill(EC.greenBadge),  font: _eFont(10, { bold: true, color: EC.white }) },
  watch:   { fill: _eFill(EC.amberBadge),  font: _eFont(10, { bold: true, color: EC.white }) },
  aging:   { fill: _eFill(EC.orangeBadge), font: _eFont(10, { bold: true, color: EC.white }) },
  eol:     { fill: _eFill(EC.redBadge),    font: _eFont(10, { bold: true, color: EC.white }) },
  offline: { fill: _eFill(EC.slateGroup),  font: _eFont(10, { color: EC.inkMuted }) },
};

const E_HEAT_STYLE = {
  optimal:  { fill: _eFill("FF15803D"), font: _eFont(10, { bold: true, color: EC.white }) },
  healthy:  { fill: _eFill("FFBBF7D0"), font: _eFont(10, { bold: true, color: EC.greenDeep }) },
  watch:    { fill: _eFill("FFFDE68A"), font: _eFont(10, { bold: true, color: EC.amberDeep }) },
  degraded: { fill: _eFill("FFFDBA74"), font: _eFont(10, { bold: true, color: EC.orangeDeep }) },
  urgent:   { fill: _eFill("FFFCA5A5"), font: _eFont(10, { bold: true, color: EC.redDeep }) },
  offline:        { fill: _eFill("FFE2E8F0"), font: _eFont(10, { bold: true, color: EC.inkMuted }) },
  decommissioned: { fill: _eFill("FFCBD5E1"), font: _eFont(10, { bold: true, color: EC.inkMuted }) },
};

const E_HEAT_STYLE_DATA = {
  optimal:  { fill: _eFill("FF15803D"), font: _eFont(10, { bold: false, color: EC.white }) },
  healthy:  { fill: _eFill("FFBBF7D0"), font: _eFont(10, { bold: false, color: EC.greenDeep }) },
  watch:    { fill: _eFill("FFFDE68A"), font: _eFont(10, { bold: false, color: EC.amberDeep }) },
  degraded: { fill: _eFill("FFFDBA74"), font: _eFont(10, { bold: false, color: EC.orangeDeep }) },
  urgent:   { fill: _eFill("FFFCA5A5"), font: _eFont(10, { bold: false, color: EC.redDeep }) },
  offline:        { fill: _eFill("FFE2E8F0"), font: _eFont(10, { bold: false, color: EC.inkMuted }) },
  decommissioned: { fill: _eFill("FFCBD5E1"), font: _eFont(10, { bold: false, color: EC.inkMuted }) },
};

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
function _eFmtMonthYear(dateStr) {
  const m = /^(\d{4})-(\d{2})/.exec(String(dateStr || ""));
  if (!m) return String(dateStr || "");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[Math.max(0, Math.min(11, Number(m[2]) - 1))]} ${m[1]}`;
}
function _eIsPeriodAfterDate(period, sinceDate) {
  if (!period || !sinceDate) return false;
  const m = /^(\d{4})-Q([1-4])$/.exec(String(period));
  if (!m) return false;
  const qStartMonth = String((Number(m[2]) - 1) * 3 + 1).padStart(2, "0");
  return `${m[1]}-${qStartMonth}-01` > sinceDate;
}
function formatExecutiveReportFilename(ms = Date.now()) {
  const iso = _fmtManilaDate(Number(ms) || Date.now());
  return `${iso} ADSI Inverter Asset Health Index (AHI) Report.xlsx`;
}
function formatUnitAssessmentFilename(inverterNum, ms = Date.now()) {
  const iso = _fmtManilaDate(Number(ms) || Date.now());
  const invTag = `INV${String(Number(inverterNum) || 0).padStart(2, "0")}`;
  return `${iso} ADSI ${invTag} Asset Health Index (AHI) Assessment.xlsx`;
}
function _eSafeText(v) {
  if (v == null) return "";
  const s = String(v);
  if (/^[=+@\t\r]/.test(s) || /^-(?=[0-9=(])/.test(s)) return `'${s}`;
  return s;
}
function _eFormatBullets(lines) {
  const clean = (Array.isArray(lines) ? lines : [lines])
    .flatMap((x) => String(x ?? "").split(/\r?\n/))
    .map((s) => s.replace(/^[\t\r]+/, "").trim())
    .filter(Boolean);
  if (clean.length === 0) return "";
  return clean.map((s) => {
    const body = /^[-•]\s+/.test(s) ? s.replace(/^[-•]\s+/, "") : s;
    const safeBody = /^[=+@\t\r]/.test(body) ? `'${body}` : body;
    return `- ${safeBody}`;
  }).join("\n");
}
function _eEstimateLines(text, colW, fontSize = 10, bold = false) {
  const s = String(text || "");
  if (!s) return 1;
  const scale = (fontSize / 10) * (bold ? 1.07 : 1.0) * 0.86;
  const maxChars = Math.max(8, Math.floor((Math.max(colW, 6) - 2.0) / scale));
  let total = 0;
  for (const para of s.split(/\r?\n/)) {
    if (!para) { total += 1; continue; }
    let lines = 1;
    let cur = 0;
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      if (cur === 0) {
        lines += Math.floor(Math.max(0, word.length - 1) / maxChars);
        cur = word.length % maxChars || maxChars;
      } else if (cur + 1 + word.length <= maxChars) {
        cur += 1 + word.length;
      } else {
        lines++;
        lines += Math.floor(Math.max(0, word.length - 1) / maxChars);
        cur = word.length % maxChars || maxChars;
      }
    }
    total += lines;
  }
  return Math.max(1, total);
}
function _eCalcRowHeight(specs, { minHeight = 20, maxHeight = 320, lineHeight = 14.0, pad = 6 } = {}) {
  let maxL = 1;
  for (const sp of specs) {
    if (!sp || !sp.text) continue;
    const n = _eEstimateLines(sp.text, sp.colW, sp.fontSize ?? 10, Boolean(sp.bold));
    if (n > maxL) maxL = n;
  }
  return Math.min(maxHeight, Math.max(minHeight, Math.round((maxL * lineHeight + pad) * 10) / 10));
}
function _eHeatStyleFor(tier, pct, heatMap = E_HEAT_STYLE) {
  if (tier === "offline" || tier === "decommissioned" || pct == null || !Number.isFinite(Number(pct))) {
    return heatMap.offline;
  }
  const p = Number(pct);
  if (p >= 85) return heatMap.optimal;
  if (p >= 75) return heatMap.healthy;
  if (p >= 50) return heatMap.watch;
  if (p >= 25) return heatMap.degraded;
  return heatMap.urgent;
}
function _eWriteSheetBanner(ws, totalCols, title, subtitle) {
  ws.mergeCells(1, 1, 1, totalCols);
  const r1 = ws.getRow(1); r1.height = 34;
  for (let c = 1; c <= totalCols; c++) r1.getCell(c).fill = _eFill(EC.navyDeep);
  r1.getCell(1).value = title; r1.getCell(1).font = _eFont(16, { bold: true, color: EC.white }); r1.getCell(1).alignment = { vertical: "middle", horizontal: "left", indent: 1 };

  ws.mergeCells(2, 1, 2, totalCols);
  const r2 = ws.getRow(2); r2.height = 21;
  for (let c = 1; c <= totalCols; c++) { r2.getCell(c).fill = _eFill(EC.canvasSoft); r2.getCell(c).border = { bottom: { style: "medium", color: { argb: EC.goldRule } } }; }
  r2.getCell(1).value = subtitle; r2.getCell(1).font = _eFont(10, { color: EC.inkSecond }); r2.getCell(1).alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  ws.getRow(3).height = 7;
}
function _eWriteLegendBar(ws, rowNum, items, totalCols) {
  const row = ws.getRow(rowNum); row.height = 22;
  const lbl = row.getCell(1); lbl.value = "LEGEND"; lbl.fill = _eFill(EC.slateGroup); lbl.font = _eFont(10, { bold: true, color: EC.navyDeep }); lbl.alignment = { vertical: "middle", horizontal: "center" }; lbl.border = _eBox(EC.borderDark);
  let cur = 2;
  for (const it of items) {
    const span = Math.max(1, it.span || 1);
    const end = Math.min(totalCols, cur + span - 1);
    if (cur > totalCols) break;
    if (end > cur) ws.mergeCells(rowNum, cur, rowNum, end);
    const bClr = it.borderColor || EC.borderMed;
    for (let c = cur; c <= end; c++) { row.getCell(c).fill = it.fill; row.getCell(c).border = _eBox(bClr); }
    row.getCell(cur).value = it.label; row.getCell(cur).font = it.font; row.getCell(cur).alignment = { vertical: "middle", horizontal: "center" };
    cur = end + 1;
  }
}
function _eWriteInvHeaders(ws, rowNum, firstLabel, invNumbers, colW, extraCol = null) {
  const row = ws.getRow(rowNum); row.height = 25;
  row.getCell(1).value = firstLabel; row.getCell(1).fill = _eFill(EC.navyDeep); row.getCell(1).font = _eFont(10, { bold: true, color: EC.white }); row.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; row.getCell(1).border = E_BDR_HDR;
  invNumbers.forEach((n, idx) => {
    const colIdx = 2 + idx; ws.getColumn(colIdx).width = colW;
    const c = row.getCell(colIdx); c.value = `INV ${String(n).padStart(2, "0")}`; c.fill = _eFill(EC.navyDeep); c.font = _eFont(10, { bold: true, color: EC.white }); c.alignment = { vertical: "middle", horizontal: "center" }; c.border = E_BDR_HDR;
  });
  if (extraCol) {
    const colIdx = 2 + invNumbers.length; ws.getColumn(colIdx).width = extraCol.width || 12;
    const c = row.getCell(colIdx); c.value = extraCol.label; c.fill = _eFill(EC.navyMid); c.font = _eFont(10, { bold: true, color: EC.white }); c.alignment = { vertical: "middle", horizontal: "center" }; c.border = E_BDR_HDR;
  }
}
function _eApplyPrint(ws, repeatRows = null, fitHeight = 0) {
  ws.pageSetup = {
    paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: fitHeight, horizontalCentered: true,
    margins: { left: 0.25, right: 0.25, top: 0.3, bottom: 0.3, header: 0.12, footer: 0.12 },
    ...(repeatRows ? { printTitlesRow: repeatRows } : {}),
  };
}

// ─── Strictly Factual Telemetry-Derived Classifications ──────────────────────
function _classifyAlertTier(inv) {
  const isOos = Boolean(inv.future_proofing?.is_out_of_service) || inv.tier === "offline" || inv.tier === "decommissioned";
  if (isOos || inv.tier === "eol" || inv.tier === "aging") return "RED FLAG";
  if (inv.tier === "watch") return "YELLOW ALERT";
  return "GREEN";
}

function _deriveFiveYearOutlook(inv) {
  const isOos = Boolean(inv.future_proofing?.is_out_of_service) || inv.tier === "offline";
  const cfg = inv.future_proofing?.configured_stages ?? 0;
  const miss = Math.max(0, (inv.future_proofing?.total_bays ?? 4) - cfg);
  if (isOos) return "Replace Unit";
  if (inv.tier === "eol" || inv.tier === "aging") {
    return miss > 0 ? `Priority Upgrade (${miss} Node${miss > 1 ? "s" : ""} Missing)` : "Priority Intervention";
  }
  if (inv.tier === "watch") {
    return miss > 0 ? `Watch (${miss} Node${miss > 1 ? "s" : ""} Missing)` : "Watch (Fault Monitoring)";
  }
  return "5-Yr Reliable";
}

function _deriveFactualSpares(inv) {
  const isOos = Boolean(inv.future_proofing?.is_out_of_service) || inv.tier === "offline";
  if (isOos) return "Complete Inverter Unit";

  const cfg = inv.future_proofing?.configured_stages ?? 0;
  const miss = Math.max(0, (inv.future_proofing?.total_bays ?? 4) - cfg);
  const parts = [];
  if (miss > 0) parts.push(`Power Block (×${miss})`);

  // ONLY include spares directly tied to structural or active (<=15d) non-info findings
  const activeFindings = (inv.top_findings || []).filter(
    (f) => f && f.severity !== "info" && f.pillar !== "capacity_redundancy" && (!f.recency_band || f.recency_band === "active"),
  );
  const seen = new Set(miss > 0 ? ["Power Block"] : []);
  for (const f of activeFindings) {
    const sp = String(f.spare || "").trim();
    if (!sp) continue;
    for (const piece of sp.split("/").map((s) => s.trim()).filter(Boolean)) {
      if (!seen.has(piece)) {
        seen.add(piece);
        parts.push(piece);
      }
    }
  }
  return parts.length > 0 ? parts.slice(0, 3).join(", ") : "—";
}

function _eFmtNodeList(nodes) {
  const nums = [...new Set((Array.isArray(nodes) ? nodes : []).map(Number).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
  if (nums.length === 0) return "";
  if (nums.length === 1) return `Node ${nums[0]}`;
  if (nums.length === 2) return `Nodes ${nums[0]} and ${nums[1]}`;
  let contiguous = true;
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] !== nums[i - 1] + 1) { contiguous = false; break; }
  }
  if (contiguous && nums.length >= 3) return `Nodes ${nums[0]}–${nums[nums.length - 1]}`;
  return `Nodes ${nums.slice(0, -1).join(", ")}, and ${nums[nums.length - 1]}`;
}

function _eSentence(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

function _ePluralDays(days) {
  const d = Number(days);
  if (!Number.isFinite(d) || d <= 0) return "today";
  return `${d} ${d === 1 ? "day" : "days"}`;
}

function _eFaultPhrase(label, count) {
  const lbl = String(label || "").replace(/\s*\(0x[0-9A-Fa-f]+\)/g, "").trim();
  const n = Number(count) || 1;
  const s = n === 1 ? "" : "s";
  if (/^Overtemperature/i.test(lbl)) return `${n} Overtemperature (>80 °C) trip${s}`;
  if (/^AC Contactor \(K1\) Trip$/i.test(lbl)) return `${n} AC Contactor (K1) trip${s}`;
  if (/^AC Contactor \(K1\) Chatter$/i.test(lbl)) return `${n} AC Contactor (K1) chatter event${s}`;
  if (/^Surge Varistor Failure$/i.test(lbl)) return `${n} Surge Varistor failure${s}`;
  if (/(Fault|Error)$/i.test(lbl)) return `${n} ${lbl}${s}`;
  return `${n} ${lbl} fault${s}`;
}

function _eFormatExecutiveFinding(f, inv) {
  const raw = String(f?.text || "").trim();
  if (!raw) return "";

  let m = /^Out of service since (\d{4}-\d{2}-\d{2})/i.exec(raw);
  if (m) {
    return `Out of service since ${m[1]} following a fire incident; unit awaits full replacement.`;
  }
  m = /^(\d+)\/(\d+)\s+active nodes\s+\((\d+)\s+Power Block[s]?\s+missing\s*[·-]\s*-?([\d,]+)\s*kW/i.exec(raw);
  if (m) {
    const [, cfg, tot, miss, kw] = m;
    return `Operating on ${cfg} of ${tot} Power Nodes (${miss} Power Block${Number(miss) === 1 ? "" : "s"} missing, reducing capacity by ${kw} kW).`;
  }
  m = /^All (\d+) configured node[s]? offline during daytime generation/i.exec(raw);
  if (m) return `All ${m[1]} configured Power Nodes are offline during daytime generation.`;
  m = /^N(\d+)\s+High AC Contactor \(K1\) Cycling\s+\(([\d.]+)\s*cycles\/day\)/i.exec(raw);
  if (m) return `Node ${m[1]} shows elevated AC Contactor (K1) switching at ${m[2]} cycles per day.`;
  m = /^N(\d+)\s+Phase-Current Imbalance\s+([\d.]+)%/i.exec(raw);
  if (m) return `Node ${m[1]} shows ${m[2]}% three-phase current imbalance over the past 7 days.`;
  m = /^N(\d+)\s+Phase-Voltage Imbalance\s+([\d.]+)%/i.exec(raw);
  if (m) return `Node ${m[1]} shows ${m[2]}% three-phase voltage imbalance under load.`;
  m = /^N(\d+)\s+Thermal Power Derating\s+\((\d+)\s*min/i.exec(raw);
  if (m) return `Node ${m[1]} experienced ${m[2]} minutes of thermal power derating over the past 14 days.`;
  m = /^N(\d+)\s+running\s+\+?([\d.]+)\s*°C hotter than peers/i.exec(raw);
  if (m) return `Node ${m[1]} is running ${m[2]} °C hotter than peer nodes under load.`;
  m = /^N(\d+)\s+Heatsink Temperature Sensor Fault/i.exec(raw);
  if (m) return `Node ${m[1]} has a heatsink temperature sensor fault.`;
  m = /^Cabinet-wide thermal elevation\s+\((\d+)\s+nodes elevated/i.exec(raw);
  if (m) return `Cabinet-wide thermal elevation detected across ${m[1]} nodes.`;
  m = /^LIVE CRITICAL ALARM:\s*(.+)$/i.exec(raw);
  if (m) return _eSentence(`Active critical hardware alarm requires immediate inspection: ${m[1].replace(/\s*\(0x[0-9A-Fa-f]+\)/g, "")}`);

  // Discrete fault / stop-log findings with node & recency
  m = /^(?:(?:Resolved|Stabilizing):\s*)?N(\d+)\s+(.+?)\s+\((?:0x[0-9A-Fa-f]+\s*)?×(\d+)\)(?:\s*\((.+)\))?$/i.exec(raw);
  if (m) {
    const nodeNum = m[1];
    const cleanLbl = m[2].replace(/\s+Stop-Log$/i, "").trim();
    const cnt = Number(m[3]) || 1;
    const phrase = _eFaultPhrase(cleanLbl, cnt);
    const days = f?.days_since != null && Number.isFinite(Number(f.days_since)) ? Number(f.days_since) : null;
    const band = f?.recency_band || "";
    if (band === "active") {
      return days === 0
        ? `Node ${nodeNum} recorded ${phrase} earlier today.`
        : `Node ${nodeNum} recorded ${phrase} (latest ${_ePluralDays(days)} ago).`;
    }
    if (band === "monitoring" && days != null) {
      return `Node ${nodeNum} recorded ${phrase}, with no recurrence for ${_ePluralDays(days)}.`;
    }
    if (days != null) {
      return `Node ${nodeNum} had ${cnt} prior ${phrase.replace(/^\d+\s+/, "")}, remaining fault-free for ${_ePluralDays(days)}.`;
    }
    return `Node ${nodeNum} recorded ${phrase}.`;
  }

  if (/^Healthy\b/i.test(raw)) return "Operating normally with no critical inverter faults recorded.";
  if (inv?.future_proofing?.is_out_of_service && inv.future_proofing.out_of_service_since) {
    return `Out of service since ${inv.future_proofing.out_of_service_since} following a fire incident; unit awaits full replacement.`;
  }
  return _eSentence(raw.replace(/\s*·\s*/g, ", "));
}

function _eFormatFaultSummarySentence(totalEp, alBreakdown, isHealthyOnly) {
  const top = alBreakdown[0];
  const nodesStr = top ? _eFmtNodeList(top.nodes) : "";
  const cleanLabel = top ? String(top.label || "").replace(/\s*\(0x[0-9A-Fa-f]+\)/g, "").trim() : "";
  const topDesc = nodesStr ? `${cleanLabel} on ${nodesStr}` : cleanLabel;
  const minDays = alBreakdown.reduce((acc, b) => {
    const d = b?.days_since != null && Number.isFinite(Number(b.days_since)) ? Number(b.days_since) : null;
    if (d == null) return acc;
    return acc == null || d < acc ? d : acc;
  }, null);
  const anyLive = alBreakdown.some((b) => b?.live_active);
  const s = totalEp === 1 ? "" : "s";
  const prefix = alBreakdown.length > 1 ? "mainly " : "";

  if (anyLive) {
    return _eSentence(`Active critical fault right now (${totalEp} recorded in total), led by ${topDesc}`);
  }
  if (minDays != null && minDays <= 15) {
    const latestStr = minDays === 0 ? "today" : `${_ePluralDays(minDays)} ago`;
    return _eSentence(`${totalEp} critical fault${s} recorded (latest ${latestStr}), ${prefix}${topDesc}`);
  }
  if (isHealthyOnly) {
    const quietClause = minDays != null ? ` (fault-free for ${_ePluralDays(minDays)})` : "";
    return _eSentence(`Operating normally with ${totalEp} historical critical fault${s}${quietClause}, ${prefix}${topDesc}`);
  }
  const latestClause = minDays != null ? ` (none in the last 15 days; latest ${_ePluralDays(minDays)} ago)` : "";
  return _eSentence(`${totalEp} historical critical fault${s}${latestClause}, ${prefix}${topDesc}`);
}

function _eFormatExecutiveAction(rawAction, totalEp) {
  const act = String(rawAction || "").replace(/\s+/g, " ").trim();
  if (!act) return "Continue routine quarterly PMS.";
  if (/^Replace inverter unit/i.test(act)) {
    return "Replace the fire-damaged inverter unit; keep de-energized until replaced.";
  }
  let m = /^Install (\d+) replacement Power Block/i.exec(act);
  if (m) {
    const n = Number(m[1]);
    return `Install ${n} replacement Power Block${n === 1 ? "" : "s"} to restore full 4-node capacity and modular load-sharing.`;
  }
  if (/^Check cause of frequent start\/stop cycling/i.test(act)) {
    return "Investigate frequent K1 contactor cycling (grid voltage swings, curtailment, or contactor coil).";
  }
  m = /^0 faults in last 15 days(?:\s*\([^)]*?last event (\d+)d ago\))?/i.exec(act);
  if (m) {
    const ctxParts = [];
    if (totalEp > 0) ctxParts.push(`${totalEp} historical`);
    if (m[1]) ctxParts.push(`latest event ${_ePluralDays(Number(m[1]))} ago`);
    const ctx = ctxParts.length ? ` (${ctxParts.join("; ")})` : "";
    return `No critical faults occurred in the last 15 days${ctx}; continue monitoring and inspect affected nodes during the next PMS.`;
  }
  return _eSentence(act);
}

function _eBuildIssueAndAction(inv) {
  const isDecomm = inv.tier === "decommissioned";
  const isOff = isDecomm || inv.tier === "offline" || (inv.future_proofing?.configured_stages ?? 0) === 0;
  const primarySev = inv.top_findings?.[0]?.severity || "ok";
  const alBreakdown = Array.isArray(inv.critical_alarms?.breakdown) ? inv.critical_alarms.breakdown : [];
  const totalEp = Number(inv.critical_alarms?.total_episodes || 0);

  const issueLines = [];
  if (isOff || isDecomm) {
    const firstText = _eFormatExecutiveFinding(inv.top_findings?.[0], inv)
      || "Operating normally with no critical inverter faults recorded.";
    issueLines.push(firstText);
  } else {
    const activeFindings = (inv.top_findings || []).filter(
      (f) => f && f.text && f.severity !== "info" && f.recency_band !== "stabilizing" && f.recency_band !== "historical",
    );
    const hasMissingNodes = (inv.future_proofing?.missing_bays ?? (4 - (inv.future_proofing?.configured_stages ?? 4))) > 0;
    const hasNonHistoricalContent = activeFindings.length > 0 || hasMissingNodes;

    if (!hasNonHistoricalContent) {
      issueLines.push(
        totalEp > 0 && alBreakdown.length > 0
          ? _eFormatFaultSummarySentence(totalEp, alBreakdown, true)
          : "Operating normally with no critical inverter faults recorded.",
      );
    } else {
      for (const f of activeFindings.slice(0, 2)) {
        const line = _eFormatExecutiveFinding(f, inv);
        if (line && !issueLines.includes(line)) issueLines.push(line);
      }
      if (issueLines.length === 0) {
        issueLines.push("Operating normally with no critical inverter faults recorded.");
      }
      if (totalEp > 0 && alBreakdown.length > 0) {
        const sumLine = _eFormatFaultSummarySentence(totalEp, alBreakdown, false);
        if (sumLine && !issueLines.includes(sumLine)) issueLines.push(sumLine);
      }
    }
  }

  const rawActions = Array.isArray(inv.recommended_actions) && inv.recommended_actions.length > 0
    ? inv.recommended_actions
    : [{ severity: "info", action: "Continue routine quarterly PMS." }];
  const actionLines = [];
  for (const a of rawActions.slice(0, 3)) {
    if (!a || !a.action) continue;
    if (actionLines.length > 0 && a.priority === "info") continue;
    const formatted = _eFormatExecutiveAction(a.action, totalEp);
    if (formatted && !actionLines.includes(formatted)) actionLines.push(formatted);
  }
  if (!isOff && !isDecomm && alBreakdown.length > 0) {
    const recentAl = alBreakdown.find((b) => b && b.action && (b.live_active || (b.days_since != null && Number(b.days_since) <= 15)));
    if (recentAl && actionLines.length < 3) {
      const act = _eSentence(recentAl.action);
      if (act && !actionLines.some((l) => l === act || l.toLowerCase().includes(act.toLowerCase().slice(0, 28)))) {
        actionLines.push(act);
      }
    }
  }
  if (actionLines.length === 0) actionLines.push("Continue routine quarterly PMS.");

  return {
    issueText: _eFormatBullets(issueLines),
    actionText: _eFormatBullets(actionLines),
    primarySev,
  };
}

// ─── Native OOXML Chart Injection Helpers ────────────────────────────────────
const CHART_APTOS_FONTS = `<a:latin typeface="Aptos" panose="020B0004020202020204" pitchFamily="34" charset="0"/><a:ea typeface="Aptos"/><a:cs typeface="Aptos"/>`;
const CHART_ROOT_TXPR = `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900">${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`;

function _buildExecFleetColumnChartXml({ title, sheetName, startRow, endRow, catCol, valCol, labels, values, colors }) {
  const sq = _chartQuoteSheet(sheetName);
  const catF = `${sq}!$${catCol}$${startRow}:$${catCol}$${endRow}`;
  const valF = `${sq}!$${valCol}$${startRow}:$${valCol}$${endRow}`;
  const txF  = `${sq}!$${valCol}$${startRow - 1}`;
  const dPts = colors.map((hex, i) => `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="${hex}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:dPt>`).join("");
  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`,
    `<c:date1904 val="0"/><c:lang val="en-US"/><c:roundedCorners val="0"/>`,
    `<c:chart>`,
    `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1100" b="1"><a:solidFill><a:srgbClr val="0B1F3A"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="1100" b="1"><a:solidFill><a:srgbClr val="0B1F3A"/></a:solidFill>${CHART_APTOS_FONTS}</a:rPr><a:t>${_xmlEsc(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`,
    `<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>`,
    `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="1"/>`,
    `<c:ser><c:idx val="0"/><c:order val="0"/>`,
    `<c:tx><c:strRef><c:f>${_xmlEsc(txF)}</c:f>${_buildStrCacheXml(["Health %"])}</c:strRef></c:tx>`,
    `<c:invertIfNegative val="0"/>${dPts}`,
    `<c:dLbls><c:numFmt formatCode="0.0" sourceLinked="0"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:dLblPos val="outEnd"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>`,
    `<c:cat><c:strRef><c:f>${_xmlEsc(catF)}</c:f>${_buildStrCacheXml(labels)}</c:strRef></c:cat>`,
    `<c:val><c:numRef><c:f>${_xmlEsc(valF)}</c:f>${_buildNumCacheXml(values, "0.0")}</c:numRef></c:val>`,
    `</c:ser><c:gapWidth val="48"/><c:axId val="300001"/><c:axId val="300002"/></c:barChart>`,
    `<c:catAx><c:axId val="300001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:noFill/><a:ln w="9525"><a:solidFill><a:srgbClr val="94A3B8"/></a:solidFill></a:ln></c:spPr><c:txPr><a:bodyPr rot="-2700000" vert="horz"/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="1E293B"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:crossAx val="300002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>`,
    `<c:valAx><c:axId val="300002"/><c:scaling><c:orientation val="minMax"/><c:max val="110"/><c:min val="0"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="0&quot;%&quot;" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"><a:solidFill><a:srgbClr val="334155"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:crossAx val="300001"/><c:crosses val="autoZero"/><c:crossBetween val="between"/><c:majorUnit val="25"/></c:valAx>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:plotArea>`,
    `<c:plotVisOnly val="1"/><c:dispBlanksAs val="zero"/></c:chart>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="CBD5E1"/></a:solidFill></a:ln></c:spPr>${CHART_ROOT_TXPR}</c:chartSpace>`,
  ].join("");
}
function _buildExecSubsystemBarChartXml({ title, sheetName, startRow, endRow, catCol, valCol, labels, values, colors }) {
  const sq = _chartQuoteSheet(sheetName);
  const catF = `${sq}!$${catCol}$${startRow}:$${catCol}$${endRow}`;
  const valF = `${sq}!$${valCol}$${startRow}:$${valCol}$${endRow}`;
  const txF  = `${sq}!$${valCol}$${startRow - 1}`;
  const dPts = colors.map((hex, i) => `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="${hex}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:dPt>`).join("");
  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`,
    `<c:date1904 val="0"/><c:lang val="en-US"/><c:roundedCorners val="0"/>`,
    `<c:chart>`,
    `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1100" b="1"><a:solidFill><a:srgbClr val="0B1F3A"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="1100" b="1"><a:solidFill><a:srgbClr val="0B1F3A"/></a:solidFill>${CHART_APTOS_FONTS}</a:rPr><a:t>${_xmlEsc(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`,
    `<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>`,
    `<c:barChart><c:barDir val="bar"/><c:grouping val="clustered"/><c:varyColors val="1"/>`,
    `<c:ser><c:idx val="0"/><c:order val="0"/>`,
    `<c:tx><c:strRef><c:f>${_xmlEsc(txF)}</c:f>${_buildStrCacheXml(["Fleet Avg %"])}</c:strRef></c:tx>`,
    `<c:invertIfNegative val="0"/>${dPts}`,
    `<c:dLbls><c:numFmt formatCode="0.0&quot;%&quot;" sourceLinked="0"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:dLblPos val="outEnd"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>`,
    `<c:cat><c:strRef><c:f>${_xmlEsc(catF)}</c:f>${_buildStrCacheXml(labels)}</c:strRef></c:cat>`,
    `<c:val><c:numRef><c:f>${_xmlEsc(valF)}</c:f>${_buildNumCacheXml(values, '0.0"%"')}</c:numRef></c:val>`,
    `</c:ser><c:gapWidth val="60"/><c:axId val="400001"/><c:axId val="400002"/></c:barChart>`,
    `<c:catAx><c:axId val="400001"/><c:scaling><c:orientation val="maxMin"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:noFill/><a:ln w="9525"><a:solidFill><a:srgbClr val="94A3B8"/></a:solidFill></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:crossAx val="400002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>`,
    `<c:valAx><c:axId val="400002"/><c:scaling><c:orientation val="minMax"/><c:max val="115"/><c:min val="0"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="0&quot;%&quot;" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"><a:solidFill><a:srgbClr val="334155"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:crossAx val="400001"/><c:crosses val="max"/><c:crossBetween val="between"/><c:majorUnit val="25"/></c:valAx>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:plotArea>`,
    `<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="CBD5E1"/></a:solidFill></a:ln></c:spPr>${CHART_ROOT_TXPR}</c:chartSpace>`,
  ].join("");
}
function _buildMonthlyCriticalColumnChartXml({ title, sheetName, headerRow, totalRow, startCol, endCol, labels, values, colors }) {
  const sq = _chartQuoteSheet(sheetName);
  const catF = `${sq}!$${startCol}$${headerRow}:$${endCol}$${headerRow}`;
  const valF = `${sq}!$${startCol}$${totalRow}:$${endCol}$${totalRow}`;
  const maxVal = Math.max(10, ...values.map((v) => Number(v) || 0));
  const yMax = Math.ceil((maxVal + 5) / 5) * 5;
  const yUnit = yMax <= 20 ? 5 : (yMax <= 50 ? 10 : Math.ceil(yMax / 5 / 5) * 5);
  const dPts = colors.map((hex, i) => `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="${hex}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:dPt>`).join("");
  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`,
    `<c:date1904 val="0"/><c:lang val="en-US"/><c:roundedCorners val="0"/>`,
    `<c:chart>`,
    `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1100" b="1"><a:solidFill><a:srgbClr val="0B1F3A"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="1100" b="1"><a:solidFill><a:srgbClr val="0B1F3A"/></a:solidFill>${CHART_APTOS_FONTS}</a:rPr><a:t>${_xmlEsc(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`,
    `<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>`,
    `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="1"/>`,
    `<c:ser><c:idx val="0"/><c:order val="0"/>`,
    `<c:tx><c:v>Critical Faults</c:v></c:tx>`,
    `<c:invertIfNegative val="0"/>${dPts}`,
    `<c:dLbls><c:numFmt formatCode="0" sourceLinked="0"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:dLblPos val="outEnd"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>`,
    `<c:cat><c:strRef><c:f>${_xmlEsc(catF)}</c:f>${_buildStrCacheXml(labels)}</c:strRef></c:cat>`,
    `<c:val><c:numRef><c:f>${_xmlEsc(valF)}</c:f>${_buildNumCacheXml(values, "0")}</c:numRef></c:val>`,
    `</c:ser><c:gapWidth val="65"/><c:axId val="500001"/><c:axId val="500002"/></c:barChart>`,
    `<c:catAx><c:axId val="500001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:noFill/><a:ln w="9525"><a:solidFill><a:srgbClr val="94A3B8"/></a:solidFill></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="1E293B"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:crossAx val="500002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>`,
    `<c:valAx><c:axId val="500002"/><c:scaling><c:orientation val="minMax"/><c:max val="${yMax}"/><c:min val="0"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="0" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"><a:solidFill><a:srgbClr val="334155"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:crossAx val="500001"/><c:crosses val="autoZero"/><c:crossBetween val="between"/><c:majorUnit val="${yUnit}"/></c:valAx>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:plotArea>`,
    `<c:plotVisOnly val="1"/><c:dispBlanksAs val="zero"/></c:chart>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="CBD5E1"/></a:solidFill></a:ln></c:spPr>${CHART_ROOT_TXPR}</c:chartSpace>`,
  ].join("");
}

function _buildPriorVsLastClusteredChartXml({ title, sheetName, headerRow, startRow, endRow, catCol, priorCol, lastCol, labels, priorValues, lastValues, priorLabel = "Prior 75d", lastLabel = "Last 15d" }) {
  const sq = _chartQuoteSheet(sheetName);
  const catF = `${sq}!$${catCol}$${startRow}:$${catCol}$${endRow}`;
  const priorF = `${sq}!$${priorCol}$${startRow}:$${priorCol}$${endRow}`;
  const lastF = `${sq}!$${lastCol}$${startRow}:$${lastCol}$${endRow}`;
  const priorTxF = `${sq}!$${priorCol}$${headerRow}`;
  const lastTxF = `${sq}!$${lastCol}$${headerRow}`;
  const maxVal = Math.max(1, ...priorValues.map(Number), ...lastValues.map(Number));
  const yMax = maxVal <= 3 ? 4 : Math.ceil((maxVal + 2) / 2) * 2;
  const yUnit = yMax <= 5 ? 1 : (yMax <= 10 ? 2 : (yMax <= 20 ? 4 : 5));
  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`,
    `<c:date1904 val="0"/><c:lang val="en-US"/><c:roundedCorners val="0"/>`,
    `<c:chart>`,
    `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1100" b="1"><a:solidFill><a:srgbClr val="0B1F3A"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="1100" b="1"><a:solidFill><a:srgbClr val="0B1F3A"/></a:solidFill>${CHART_APTOS_FONTS}</a:rPr><a:t>${_xmlEsc(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`,
    `<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>`,
    `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>`,
    `<c:ser><c:idx val="0"/><c:order val="0"/>`,
    `<c:tx><c:strRef><c:f>${_xmlEsc(priorTxF)}</c:f>${_buildStrCacheXml([priorLabel])}</c:strRef></c:tx>`,
    `<c:spPr><a:solidFill><a:srgbClr val="64748B"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr><c:invertIfNegative val="0"/>`,
    `<c:dLbls><c:numFmt formatCode="0" sourceLinked="0"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="800" b="1"><a:solidFill><a:srgbClr val="475569"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:dLblPos val="outEnd"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>`,
    `<c:cat><c:strRef><c:f>${_xmlEsc(catF)}</c:f>${_buildStrCacheXml(labels)}</c:strRef></c:cat>`,
    `<c:val><c:numRef><c:f>${_xmlEsc(priorF)}</c:f>${_buildNumCacheXml(priorValues, "0")}</c:numRef></c:val>`,
    `</c:ser>`,
    `<c:ser><c:idx val="1"/><c:order val="1"/>`,
    `<c:tx><c:strRef><c:f>${_xmlEsc(lastTxF)}</c:f>${_buildStrCacheXml([lastLabel])}</c:strRef></c:tx>`,
    `<c:spPr><a:solidFill><a:srgbClr val="DC2626"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr><c:invertIfNegative val="0"/>`,
    `<c:dLbls><c:numFmt formatCode="0" sourceLinked="0"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="800" b="1"><a:solidFill><a:srgbClr val="991B1B"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:dLblPos val="outEnd"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>`,
    `<c:cat><c:strRef><c:f>${_xmlEsc(catF)}</c:f>${_buildStrCacheXml(labels)}</c:strRef></c:cat>`,
    `<c:val><c:numRef><c:f>${_xmlEsc(lastF)}</c:f>${_buildNumCacheXml(lastValues, "0")}</c:numRef></c:val>`,
    `</c:ser><c:gapWidth val="80"/><c:overlap val="-15"/><c:axId val="600001"/><c:axId val="600002"/></c:barChart>`,
    `<c:catAx><c:axId val="600001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:noFill/><a:ln w="9525"><a:solidFill><a:srgbClr val="94A3B8"/></a:solidFill></a:ln></c:spPr><c:txPr><a:bodyPr rot="-1800000" vert="horz"/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="1E293B"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:crossAx val="600002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>`,
    `<c:valAx><c:axId val="600002"/><c:scaling><c:orientation val="minMax"/><c:max val="${yMax}"/><c:min val="0"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="0" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"><a:solidFill><a:srgbClr val="334155"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr><c:crossAx val="600001"/><c:crosses val="autoZero"/><c:crossBetween val="between"/><c:majorUnit val="${yUnit}"/></c:valAx>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:plotArea>`,
    `<c:legend><c:legendPos val="t"/><c:overlay val="0"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="1E293B"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr></c:legend>`,
    `<c:plotVisOnly val="1"/><c:dispBlanksAs val="zero"/></c:chart>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="CBD5E1"/></a:solidFill></a:ln></c:spPr>${CHART_ROOT_TXPR}</c:chartSpace>`,
  ].join("");
}

async function _injectNativeChartsMultiSheet(xlsxBuffer, sheetGroups) {
  if (!Array.isArray(sheetGroups) || sheetGroups.length === 0) return xlsxBuffer;
  const zip = await JSZip.loadAsync(xlsxBuffer);
  const contentTypesPath = "[Content_Types].xml";
  let ctXml = await zip.file(contentTypesPath)?.async("string");
  if (!ctXml) return xlsxBuffer;

  let nextChartNum = 1;
  let nextDrawingNum = 1;
  const ctOverrides = [];

  for (const grp of sheetGroups) {
    const sheetIdx = Number(grp.sheetIndex || 1);
    const chartEntries = Array.isArray(grp.charts) ? grp.charts : [];
    if (chartEntries.length === 0) continue;

    const sheetXmlPath = `xl/worksheets/sheet${sheetIdx}.xml`;
    const sheetRelsPath = `xl/worksheets/_rels/sheet${sheetIdx}.xml.rels`;
    let sheetXml = await zip.file(sheetXmlPath)?.async("string");
    if (!sheetXml) continue;

    const drawingNum = nextDrawingNum++;
    const drawingRels = [];
    const anchors = [];

    chartEntries.forEach((ch, idx) => {
      const cNum = nextChartNum++;
      const rId = `rId${idx + 1}`;
      zip.file(`xl/charts/chart${cNum}.xml`, ch.chartXml);
      ctOverrides.push(`<Override PartName="/xl/charts/chart${cNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`);
      drawingRels.push(`<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${cNum}.xml"/>`);
      anchors.push([
        `<xdr:twoCellAnchor>`,
        `<xdr:from><xdr:col>${ch.fromCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${ch.fromRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>`,
        `<xdr:to><xdr:col>${ch.toCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${ch.toRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>`,
        `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${idx + 2}" name="${_xmlAttrEsc(ch.name || `Chart ${cNum}`)}"/>`,
        `<xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>`,
        `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">`,
        `<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${rId}"/>`,
        `</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`,
      ].join(""));
    });

    zip.file(`xl/drawings/drawing${drawingNum}.xml`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${anchors.join("")}</xdr:wsDr>`);
    zip.file(`xl/drawings/_rels/drawing${drawingNum}.xml.rels`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${drawingRels.join("")}</Relationships>`);
    ctOverrides.push(`<Override PartName="/xl/drawings/drawing${drawingNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`);

    let sheetRelsXml = await zip.file(sheetRelsPath)?.async("string");
    let nextRelId = 1;
    if (sheetRelsXml) {
      for (const m of sheetRelsXml.matchAll(/Id="rId(\d+)"/g)) {
        const id = Number(m[1]);
        if (id >= nextRelId) nextRelId = id + 1;
      }
      sheetRelsXml = sheetRelsXml.replace("</Relationships>", `<Relationship Id="rId${nextRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${drawingNum}.xml"/></Relationships>`);
    } else {
      sheetRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${drawingNum}.xml"/></Relationships>`;
    }
    zip.file(sheetRelsPath, sheetRelsXml);

    const drawingTag = `<drawing r:id="rId${nextRelId}"/>`;
    if (!sheetXml.includes("<drawing ")) {
      const insertMatch = sheetXml.match(/<(?:tableParts|extLst)\b/);
      sheetXml = insertMatch && insertMatch.index != null
        ? sheetXml.slice(0, insertMatch.index) + drawingTag + sheetXml.slice(insertMatch.index)
        : sheetXml.replace("</worksheet>", `${drawingTag}</worksheet>`);
    }
    zip.file(sheetXmlPath, sheetXml);
  }

  ctXml = ctXml.replace("</Types>", `${ctOverrides.join("")}</Types>`);
  zip.file(contentTypesPath, ctXml);

  // Set Excel Normal/default workbook font in xl/styles.xml to Aptos 10
  const stylesPath = "xl/styles.xml";
  let stylesXml = await zip.file(stylesPath)?.async("string");
  if (stylesXml) {
    stylesXml = stylesXml.replace(/(<fonts\b[^>]*>\s*<font>)([\s\S]*?)(<\/font>)/, (_m, open, body, close) => {
      let nextBody = body.replace(/<sz\s+val="[^"]*"\s*\/>/, '<sz val="10"/>');
      nextBody = nextBody.replace(/<name\s+val="[^"]*"\s*\/>/, `<name val="${_xmlAttrEsc(EXEC_FONT)}"/>`);
      nextBody = nextBody.replace(/<scheme\s+val="[^"]*"\s*\/>/g, "");
      if (!/<sz\b/.test(nextBody)) nextBody = `<sz val="10"/>${nextBody}`;
      if (!/<name\b/.test(nextBody)) nextBody = `${nextBody}<name val="${_xmlAttrEsc(EXEC_FONT)}"/>`;
      return `${open}${nextBody}${close}`;
    });
    zip.file(stylesPath, stylesXml);
  }

  return Buffer.from(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
}

// ─── Main 7-Sheet Executive Workbook Builder ─────────────────────────────────
/**
 * 1. 8-Sheet Executive Cross-Linked Inverter Health Workbook (.xlsx)
 *    - Sheet 1: Executive Summary       (KPI cards, 2 live charts, 5-year traffic-light strip, Priority Action Register)
 *    - Sheet 2: Fleet Scorecard         (Complete unit-by-unit register + Subsystem Summary & Basis)
 *    - Sheet 3: Health Trend Matrix     (Newest-first daily health heatmap + Fleet Avg)
 *    - Sheet 4: PMS Compliance          (Newest-first Period x Inverter compliance matrix + Fleet %)
 *    - Sheet 5: CMS & Spare Parts       (Recorded CMS & Spare Parts Usage only, newest first)
 *    - Sheet 6: Critical Alarms Trend   (Monthly + 90-day Prior 75d vs Last 15d trend, 2 live charts)
 *    - Sheet 7: Alarms History          (Newest-first daytime alarms >= 5s, 1000H subtracted)
 *    - Sheet 8: Downtime Analysis       (Newest-first full-inverter daytime outage minutes + Fleet Totals)
 *    Every value derives from telemetry, confirmed alarms, or recorded PMS/CMS entries.
 */
async function buildFleetInverterHealthXlsx(fleetData, opts = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Solar Plant — Asset Health Management";
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;

  const plantName = String(opts?.plantName || "ADSI Solar Plant").trim().toUpperCase();
  const inverters = Array.isArray(fleetData?.inverters) ? fleetData.inverters : [];
  const invByNum = new Map(inverters.map((i) => [Number(i.inverter), i]));
  const invNumbers = invByNum.size > 0
    ? [...invByNum.keys()].sort((a, b) => a - b)
    : Array.from({ length: 27 }, (_, idx) => idx + 1);
  const invCount = invNumbers.length;
  const invColByNum = new Map(invNumbers.map((n, idx) => [n, _colLetter(2 + idx)]));
  const lastInvColL = _colLetter(1 + invCount);

  const ee = fleetData?.export_events || {};
  const genMs = Number(fleetData?.generated_at_ms) || Date.now();
  const generatedPht = `${_fmtManilaTs(genMs)} PHT`;
  const reportDate = _fmtManilaDate(genMs);
  const dataCutoffMs = Number(fleetData?.data_cutoff_ms) || genMs;
  const dataAsOfDate = fleetData?.as_of_date || _fmtManilaDate(dataCutoffMs);
  const earliestDate = fleetData?.history_coverage?.earliest_date || dataAsOfDate;
  const periodLabel = `${_eFmtMonthYear(earliestDate)} – ${_eFmtMonthYear(dataAsOfDate)}`;

  const invertersByUrgency = [...inverters].sort((a, b) => {
    const aOos = a?.future_proofing?.is_out_of_service ? 1 : 0;
    const bOos = b?.future_proofing?.is_out_of_service ? 1 : 0;
    if (aOos !== bOos) return bOos - aOos;
    const aDe = a?.tier === "decommissioned" ? 1 : 0;
    const bDe = b?.tier === "decommissioned" ? 1 : 0;
    if (aDe !== bDe) return aDe - bDe;
    const ah = a?.health_pct ?? -1;
    const bh = b?.health_pct ?? -1;
    if (ah !== bh) return ah - bh;
    return Number(a?.inverter || 0) - Number(b?.inverter || 0);
  });

  const pmsRows = [...(ee.pms_matrix?.rows || [])].reverse();
  const cmsCells = ee.cms_matrix?.cells || {};
  const cmsDates = [...(ee.cms_matrix?.dates || [])].filter((d) => {
    const o = cmsCells[d];
    return o && Object.values(o).some((v) => String(v || "").trim().length > 0);
  }).reverse();
  const alarmsCells = ee.alarms_daily?.cells || {};
  const alarmDates = [...(ee.alarms_daily?.dates || [])].filter((d) => {
    const o = alarmsCells[d];
    return o && Object.values(o).some((l) => Array.isArray(l) && l.length > 0);
  }).reverse();
  const dtCells = ee.downtime_daily?.cells || {};
  const dtDates = [...(ee.downtime_daily?.dates || [])].filter((d) => {
    const o = dtCells[d];
    return o && Object.values(o).some((m) => Number(m || 0) > 0);
  }).reverse();
  const healthDates = [...(ee.daily_matrix?.dates || [])].reverse();
  const healthCellsByInv = ee.daily_matrix?.cells || {};

  const pmsCountByInv = {};
  const latestPmsByInv = {};
  const cmsCountByInv = {};
  const latestCmsByInv = {};
  const hwScoredByInv = {};
  const dtTotalByInv = ee.downtime_daily?.total_min_by_inv || {};
  const alarmTotalByInv = ee.alarms_daily?.total_by_inv || {};
  const alarmCriticalRawByInv = ee.alarms_daily?.critical_by_inv || {};
  const alarmRankByInv = ee.alarms_daily?.rank_by_inv || {};
  const dtRankByInv = ee.downtime_daily?.rank_by_inv || {};
  const healthRankByInv = ee.daily_matrix?.rank_by_inv || {};

  for (const n of invNumbers) {
    pmsCountByInv[n] = 0; latestPmsByInv[n] = "";
    cmsCountByInv[n] = 0; latestCmsByInv[n] = "";
    hwScoredByInv[n] = Number(invByNum.get(n)?.critical_alarms?.total_episodes || 0);
  }
  for (const pr of pmsRows) {
    for (const [k, dStr] of Object.entries(pr?.datesByInv || {})) {
      const n = Number(k);
      if (dStr && pmsCountByInv[n] != null) {
        pmsCountByInv[n]++;
        if (!latestPmsByInv[n] || dStr > latestPmsByInv[n]) latestPmsByInv[n] = dStr;
      }
    }
  }
  for (const dStr of cmsDates) {
    for (const [k, txt] of Object.entries(cmsCells[dStr] || {})) {
      const n = Number(k);
      if (String(txt || "").trim() && cmsCountByInv[n] != null) {
        cmsCountByInv[n] += String(txt).split(/\n+/).filter(Boolean).length;
        if (!latestCmsByInv[n] || dStr > latestCmsByInv[n]) latestCmsByInv[n] = dStr;
      }
    }
  }
  const maintLog = Array.isArray(ee.maintenance_log) ? ee.maintenance_log : [];
  const cmsFromLog = {};
  for (const m of maintLog) {
    if (m.record_type !== "pms") {
      const n = Number(m.inverter);
      cmsFromLog[n] = (cmsFromLog[n] || 0) + 1;
    }
  }
  if (Object.keys(cmsFromLog).length > 0) {
    for (const n of invNumbers) cmsCountByInv[n] = cmsFromLog[n] || 0;
  }

  const totalPmsFleet = Object.values(pmsCountByInv).reduce((a, b) => a + b, 0);
  const totalCmsFleet = Object.values(cmsCountByInv).reduce((a, b) => a + b, 0);
  const totalHwFleet  = Object.values(hwScoredByInv).reduce((a, b) => a + b, 0);
  const totalDtMin    = Math.round(Object.values(dtTotalByInv).reduce((a, b) => a + Number(b || 0), 0) * 10) / 10;
  const totalDtHrs    = Math.round((totalDtMin / 60) * 10) / 10;

  const activeStages = inverters.reduce((a, i) => a + (i.future_proofing?.configured_stages || 0), 0);
  const totalBays = inverters.reduce((a, i) => a + (i.future_proofing?.total_bays || 4), 0);
  const missingBaysTotal = Math.max(0, totalBays - activeStages);
  const oosBays = inverters
    .filter((i) => i.future_proofing?.is_out_of_service || i.tier === "offline" || i.tier === "decommissioned")
    .reduce((a, i) => a + Math.max(0, (i.future_proofing?.total_bays || 4) - (i.future_proofing?.configured_stages || 0)), 0);
  const missingPBsOperating = Math.max(0, missingBaysTotal - oosBays);
  const lostPeakMw = ((missingBaysTotal * EXEC_PEAK_KW_PER_NODE) / 1000).toFixed(2);
  const activeNomMw = (activeStages * EXEC_NOMINAL_MW_PER_NODE).toFixed(2);
  const installedNomMw = (totalBays * EXEC_NOMINAL_MW_PER_NODE).toFixed(2);
  const lostNomMw = (missingBaysTotal * EXEC_NOMINAL_MW_PER_NODE).toFixed(2);

  const oosInvs = inverters.filter((i) => i.future_proofing?.is_out_of_service || i.tier === "offline").map((i) => `INV ${String(i.inverter).padStart(2, "0")}`);
  const oosCount = oosInvs.length;
  const oosLabel = oosInvs.length ? ` (${oosInvs.join(", ")})` : "";
  const opCount = Math.max(0, invCount - oosCount);
  const degradedCount = inverters.filter((i) => i.tier === "aging").length;
  const watchCount = inverters.filter((i) => i.tier === "watch").length;
  const urgentCount = inverters.filter((i) => i.tier === "eol").length;
  const healthyCount = inverters.filter((i) => i.tier === "healthy").length;
  const actionCount = oosCount + urgentCount + degradedCount + watchCount;

  // Dynamic sorted unit lists for concise Traffic-Light strip (Note 2)
  const fmtUnitNums = (list) => list.map((n) => String(n).padStart(2, "0")).join(", ");
  const greenUnits = inverters.filter((i) => _classifyAlertTier(i) === "GREEN").map((i) => Number(i.inverter)).sort((a, b) => a - b);
  const yellowUnits = inverters.filter((i) => _classifyAlertTier(i) === "YELLOW ALERT").map((i) => Number(i.inverter)).sort((a, b) => a - b);
  const redUnits = inverters.filter((i) => _classifyAlertTier(i) === "RED FLAG").map((i) => Number(i.inverter)).sort((a, b) => a - b);
  const greenPct = invCount > 0 ? Math.round((greenUnits.length / invCount) * 100) : 0;
  const yellowPct = invCount > 0 ? Math.round((yellowUnits.length / invCount) * 100) : 0;
  const redPct = invCount > 0 ? Math.round((redUnits.length / invCount) * 100) : 0;

  const newPbByInv = new Map();
  let newPbTotal = 0;
  for (const m of maintLog) {
    if (m.record_type !== "pms" && /installed new power block/i.test(String(m.action_type || ""))) {
      const invN = Number(m.inverter);
      const sl = Number(m.slave || 0);
      if (!newPbByInv.has(invN)) newPbByInv.set(invN, []);
      if (sl > 0 && !newPbByInv.get(invN).includes(sl)) newPbByInv.get(invN).push(sl);
      newPbTotal += Math.max(1, Number(m.qty || 1));
    }
  }
  const newPbList = [...newPbByInv.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([invN, sls]) => `INV ${String(invN).padStart(2, "0")} ${sls.sort((a, b) => a - b).map((s) => `N${s}`).join("/")}`);
  const newPbSummary = newPbTotal > 0 ? `  ·  ${newPbTotal} New Power Blocks Installed (${newPbList.join(", ")})` : "";

  const avgOf = (fn) => {
    const vals = inverters.map(fn).filter((v) => v != null && Number.isFinite(Number(v))).map(Number);
    return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : 0;
  };
  const isActiveAsset = (i) => i && i.tier !== "decommissioned";
  const pillarVal = (i, key) => {
    if (!isActiveAsset(i)) return null;
    const raw = key === "overall" ? i.health_pct : i.pillars?.[key]?.health_pct;
    if (raw != null && Number.isFinite(Number(raw))) return Number(raw);
    return (i.tier === "offline" || i.future_proofing?.is_out_of_service) ? 0 : null;
  };
  const avgHealth = avgOf((i) => pillarVal(i, "overall"));
  const avgCap    = avgOf((i) => pillarVal(i, "capacity_redundancy"));
  const avgSubsys = avgOf((i) => {
    if (!isActiveAsset(i)) return null;
    if (i.subsystem_health_pct != null && Number.isFinite(Number(i.subsystem_health_pct))) return Number(i.subsystem_health_pct);
    return (i.tier === "offline" || i.future_proofing?.is_out_of_service) ? 0 : null;
  });
  const avgIgbt   = avgOf((i) => pillarVal(i, "igbt"));
  const avgAc     = avgOf((i) => pillarVal(i, "ac_switchgear"));
  const avgCool   = avgOf((i) => pillarVal(i, "cooling"));

  const latestActivePmsRow = pmsRows.find((r) => Object.values(r?.datesByInv || {}).some(Boolean)) || pmsRows[0] || null;
  const latestPmsPeriod = latestActivePmsRow?.period || "Current";
  const latestPmsDone = Object.values(latestActivePmsRow?.datesByInv || {}).filter(Boolean).length;
  const latestPmsPct = opCount > 0 ? Math.round((latestPmsDone / opCount) * 100) : 0;

  const SC_DATA_START = 9;
  const SC_DATA_END = SC_DATA_START + Math.max(1, invertersByUrgency.length) - 1;
  const SC_TOTAL_ROW = SC_DATA_END + 1;
  const SC_SUB_START = SC_TOTAL_ROW + 4;
  const scRowByInv = new Map();
  invertersByUrgency.forEach((inv, idx) => scRowByInv.set(Number(inv.inverter), SC_DATA_START + idx));

  const sw = inverterHealth.SUBSYSTEM_WEIGHTS || { igbt: 0.40, ac_switchgear: 0.32, cooling: 0.28 };
  const wPct = (k, fallback) => `${Math.round(Number(sw[k] ?? fallback) * 100)}%`;
  const fleetCapPct = totalBays > 0 ? Math.round((activeStages / totalBays) * 1000) / 10 : avgCap;
  const subEntries = [
    {
      lbl: "Power Module IGBTs", val: avgIgbt, formula: `ROUND(N${SC_TOTAL_ROW},1)`, weight: wPct("igbt", 0.40),
      basis: "15d active faults + time-decayed unreplaced wear + live 7d Iac1–3 imbalance (0800H/FRAMA, 0080H, 0010H, 0004H, 7FFFH); resets on Power Block replacement.",
    },
    {
      lbl: "AC Contactors (K1)", val: avgAc, formula: `ROUND(O${SC_TOTAL_ROW},1)`, weight: wPct("ac_switchgear", 0.32),
      basis: "15d active faults + time-decayed unreplaced wear + live Vac1–3/Iac1–3 imbalance & Conex cycling (0100H, K1n/breakers/fuses/varistors, chatter <60 s); resets on K1 replacement.",
    },
    {
      lbl: "Cooling & Thermal", val: avgCool, formula: `ROUND(P${SC_TOTAL_ROW},1)`, weight: wPct("cooling", 0.28),
      basis: "15d active overtemperature trips (0020H >80 °C) + light wear decay + live 14d TempCI/TempInt (clipping-adjusted), thermal derating & open NTC.",
    },
    {
      lbl: "Node Capacity Factor", val: fleetCapPct, formula: `ROUND(${activeStages}/${totalBays}*100,1)`, weight: "× (Active/4)",
      basis: "Multiplicative capacity factor applied to Hardware Subsystem AHI: Overall AHI % = (Active Nodes / 4) × Hardware Subsystem AHI % (4/4 = ×1.00, 3/4 = ×0.75 Watch, 2/4 = ×0.50 Red Flag, 0/4 = ×0.00). Excluded from the Hardware Subsystem chart above.",
    },
  ];
  const HARDWARE_SUB_COUNT = 3; // First 3 rows are physical hardware subsystems; row 4 is the multiplicative factor.

  // ═══════════════════════════════════════════════════════════════════════════
  // SHEET 1: EXECUTIVE SUMMARY (Viewport-Calibrated 254-Width Boardroom View)
  // ═══════════════════════════════════════════════════════════════════════════
  const wsExec = wb.addWorksheet("Executive Summary", {
    properties: { tabColor: { argb: EC.navyDeep } },
    views: [{ showGridLines: false }],
  });

  const execColWidths = [
    2.0,
    8.5,  11.0, 16.5, // Card 1 (B:D) = 36.0
    13.7, 9.5,  13.0, // Card 2 (E:G) = 36.2
    14.5, 10.5, 11.0, // Card 3 (H:J) = 36.0
    18.0, 18.0,       // Card 4 (K:L) = 36.0
    28.0, 8.0,        // Card 5 (M:N) = 36.0
    18.0, 18.0,       // Card 6 (O:P) = 36.0
    18.0, 18.0,       // Card 7 (Q:R) = 36.0
  ];
  execColWidths.forEach((w, i) => { wsExec.getColumn(i + 1).width = w; });
  wsExec.getRow(1).height = 7;

  wsExec.mergeCells("B2:O2"); wsExec.mergeCells("P2:R2");
  const er2 = wsExec.getRow(2); er2.height = 35;
  for (let c = 2; c <= 18; c++) er2.getCell(c).fill = _eFill(EC.navyDeep);
  er2.getCell(2).value = `${plantName} — INVERTER ASSET HEALTH INDEX (AHI) REPORT`;
  er2.getCell(2).font = _eFont(16, { bold: true, color: EC.white }); er2.getCell(2).alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  er2.getCell(16).value = "EXECUTIVE SUMMARY";
  er2.getCell(16).font = _eFont(16, { bold: true, color: EC.goldText }); er2.getCell(16).alignment = { vertical: "middle", horizontal: "right", indent: 1 };

  wsExec.mergeCells("B3:O3"); wsExec.mergeCells("P3:R3");
  const er3 = wsExec.getRow(3); er3.height = 22;
  for (let c = 2; c <= 18; c++) { er3.getCell(c).fill = _eFill(EC.canvasSoft); er3.getCell(c).border = { bottom: { style: "medium", color: { argb: EC.goldRule } } }; }
  er3.getCell(2).value = `Fleet Scope: ${invCount} × INGECON SUN PMax   |   Report Period: ${periodLabel}   |   Through: ${dataAsOfDate}`;
  er3.getCell(2).font = _eFont(10, { color: EC.inkSecond }); er3.getCell(2).alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  er3.getCell(16).value = `Report Date: ${reportDate}`;
  er3.getCell(16).font = _eFont(10, { bold: true, color: EC.navyMid }); er3.getCell(16).alignment = { vertical: "middle", horizontal: "right", indent: 1 };
  wsExec.getRow(4).height = 8;

  const _trEpsKpi = Array.isArray(ee.critical_alarms_trend?.episodes) ? ee.critical_alarms_trend.episodes : [];
  const trFleetLast15Kpi = ee.critical_alarms_trend?.summary?.fleet_last_15d != null
    ? Number(ee.critical_alarms_trend.summary.fleet_last_15d)
    : _trEpsKpi.filter((e) => (dataCutoffMs - Number(e.ts || 0)) <= 15 * 86_400_000).length;

  // 7 Equal-Width Executive KPI Cards
  const kpiCards = [
    {
      c1: 2, c2: 4, accent: EC.greenBadge, label: "FLEET ASSET HEALTH INDEX (AHI)",
      val: { formula: `'Fleet Scorecard'!F${SC_TOTAL_ROW}`, result: avgHealth },
      numFmt: '0.0"%"', valColor: EC.navyDeep, sub: `${invCount} Fleet Units (${opCount} Operating · ${healthyCount} Healthy)`,
    },
    {
      c1: 5, c2: 7, accent: EC.navyMid, label: "OPERATING UNITS",
      val: `${opCount} / ${invCount}`, valColor: EC.navyDeep,
      sub: oosCount > 0 ? `${oosCount} Out of Service${oosLabel}` : "All Units Operating",
    },
    {
      c1: 8, c2: 10, accent: EC.amberBadge, label: "ACTIVE POWER NODES",
      val: `${activeStages} / ${totalBays}`, valColor: EC.amberDeep,
      sub: `${missingBaysTotal} Offline Nodes  ·  -${lostPeakMw} MW Peak`,
    },
    {
      c1: 11, c2: 12, accent: EC.tealDeep, label: "PNOMINAL (MWac)",
      val: `${activeNomMw} / ${installedNomMw} MWac`, valColor: EC.tealDeep,
      sub: `-${lostNomMw} MWac Gap  ·  0.917 MWac / 4 Nodes`, valSize: 15,
    },
    {
      c1: 13, c2: 14, accent: EC.orangeBadge, label: "UNITS NEEDING ACTION",
      val: {
        formula: `COUNTIF('Fleet Scorecard'!E${SC_DATA_START}:E${SC_DATA_END},"RED FLAG")+COUNTIF('Fleet Scorecard'!E${SC_DATA_START}:E${SC_DATA_END},"YELLOW ALERT")`,
        result: redUnits.length + yellowUnits.length,
      },
      numFmt: "#,##0", valColor: EC.orangeDeep, sub: `${redUnits.length} Red Flag  ·  ${yellowUnits.length} Yellow Alert`,
    },
    {
      c1: 15, c2: 16, accent: EC.redBadge, label: "CRITICAL INVERTER FAULTS",
      val: { formula: `SUM('Alarms History'!B9:${lastInvColL}9)`, result: totalHwFleet },
      numFmt: "#,##0", valColor: EC.redDeep, sub: `${trFleetLast15Kpi} in Last 15d  ·  All-Time Confirmed`,
    },
    {
      c1: 17, c2: 18, accent: EC.inkSecond, label: "TOTAL DOWNTIME",
      val: { formula: `ROUND(SUM('Downtime Analysis'!B7:${lastInvColL}7)/60,1)`, result: totalDtHrs },
      numFmt: '#,##0.0" hrs"', valColor: EC.navyDeep, sub: "Full-Inverter Daytime Outage",
    },
  ];

  wsExec.getRow(5).height = 19; wsExec.getRow(6).height = 28; wsExec.getRow(7).height = 19;
  for (const card of kpiCards) {
    if (card.c2 > card.c1) {
      wsExec.mergeCells(5, card.c1, 5, card.c2);
      wsExec.mergeCells(6, card.c1, 6, card.c2);
      wsExec.mergeCells(7, card.c1, 7, card.c2);
    }
    for (let r = 5; r <= 7; r++) {
      for (let col = card.c1; col <= card.c2; col++) {
        const cell = wsExec.getRow(r).getCell(col);
        cell.fill = _eFill(EC.white);
        cell.border = {
          top:    r === 5 ? { style: "thick", color: { argb: card.accent } } : undefined,
          bottom: r === 7 ? { style: "thin", color: { argb: EC.borderMed } } : undefined,
          left:   col === card.c1 ? { style: "thin", color: { argb: EC.borderMed } } : undefined,
          right:  col === card.c2 ? { style: "thin", color: { argb: EC.borderMed } } : undefined,
        };
      }
    }
    wsExec.getRow(5).getCell(card.c1).value = card.label; wsExec.getRow(5).getCell(card.c1).font = _eFont(9, { bold: true, color: EC.inkSecond }); wsExec.getRow(5).getCell(card.c1).alignment = { vertical: "bottom", horizontal: "center" };
    wsExec.getRow(6).getCell(card.c1).value = card.val; wsExec.getRow(6).getCell(card.c1).font = _eFont(card.valSize || 16, { bold: true, color: card.valColor }); wsExec.getRow(6).getCell(card.c1).alignment = { vertical: "middle", horizontal: "center" };
    if (card.numFmt) wsExec.getRow(6).getCell(card.c1).numFmt = card.numFmt;
    wsExec.getRow(7).getCell(card.c1).value = card.sub; wsExec.getRow(7).getCell(card.c1).font = _eFont(9, { color: EC.inkMuted }); wsExec.getRow(7).getCell(card.c1).alignment = { vertical: "top", horizontal: "center" };
  }

  wsExec.getRow(8).height = 8;
  for (let r = 9; r <= 23; r++) wsExec.getRow(r).height = 15.0;
  wsExec.getRow(24).height = 8;

  // Rows 25-27: Direct & Concise Fleet 5-Year Reliability Outlook (ONLY % + exact Inverter Units)
  wsExec.mergeCells("B25:M25"); wsExec.mergeCells("N25:R25");
  const rOutSec = wsExec.getRow(25); rOutSec.height = 20;
  for (let c = 2; c <= 18; c++) rOutSec.getCell(c).border = { bottom: { style: "medium", color: { argb: EC.navyDeep } } };
  rOutSec.getCell(2).value = "FLEET 5-YEAR RELIABILITY OUTLOOK — TRAFFIC-LIGHT CLASSIFICATION";
  rOutSec.getCell(2).font = _eFont(10, { bold: true, color: EC.navyDeep }); rOutSec.getCell(2).alignment = { vertical: "middle", horizontal: "left" };
  rOutSec.getCell(14).value = "Per-Unit Verdicts on Fleet Scorecard";
  rOutSec.getCell(14).font = _eFont(9, { color: EC.inkMuted }); rOutSec.getCell(14).alignment = { vertical: "middle", horizontal: "right" };

  wsExec.getRow(26).height = 22;
  wsExec.getRow(27).height = 25;
  const tlCards = [
    {
      c1: 2, c2: 8, bg: EC.greenSoft, bdr: EC.greenBdr, badgeFill: EC.greenBadge, badgeTxt: "GREEN — 5-YEAR RELIABLE",
      formula: `COUNTIF('Fleet Scorecard'!E${SC_DATA_START}:E${SC_DATA_END},"GREEN")`, res: greenUnits.length,
      detail: `${greenPct}%  ·  INV ${fmtUnitNums(greenUnits)}`,
      clr: EC.greenDeep,
    },
    {
      c1: 9, c2: 13, bg: EC.amberSoft, bdr: EC.amberBdr, badgeFill: EC.amberBadge, badgeTxt: "YELLOW ALERT — WATCH / PREVENTIVE",
      formula: `COUNTIF('Fleet Scorecard'!E${SC_DATA_START}:E${SC_DATA_END},"YELLOW ALERT")`, res: yellowUnits.length,
      detail: `${yellowPct}%  ·  INV ${fmtUnitNums(yellowUnits)}`,
      clr: EC.amberDeep,
    },
    {
      c1: 14, c2: 18, bg: EC.redSoft, bdr: EC.redBdr, badgeFill: EC.redBadge, badgeTxt: "RED FLAG — PRIORITY INTERVENTION",
      formula: `COUNTIF('Fleet Scorecard'!E${SC_DATA_START}:E${SC_DATA_END},"RED FLAG")`, res: redUnits.length,
      detail: `${redPct}%  ·  INV ${fmtUnitNums(redUnits)}`,
      clr: EC.redDeep,
    },
  ];
  for (const tc of tlCards) {
    wsExec.mergeCells(26, tc.c1, 26, tc.c2 - 1);
    wsExec.mergeCells(27, tc.c1, 27, tc.c2);
    for (let r = 26; r <= 27; r++) {
      for (let col = tc.c1; col <= tc.c2; col++) {
        const cell = wsExec.getRow(r).getCell(col);
        cell.fill = _eFill(r === 26 ? tc.badgeFill : tc.bg);
        cell.border = {
          top: r === 26 ? { style: "thin", color: { argb: tc.bdr } } : undefined,
          bottom: r === 27 ? { style: "thin", color: { argb: tc.bdr } } : undefined,
          left: col === tc.c1 ? { style: "thin", color: { argb: tc.bdr } } : undefined,
          right: col === tc.c2 ? { style: "thin", color: { argb: tc.bdr } } : undefined,
        };
      }
    }
    wsExec.getRow(26).getCell(tc.c1).value = tc.badgeTxt;
    wsExec.getRow(26).getCell(tc.c1).font = _eFont(10, { bold: true, color: EC.white });
    wsExec.getRow(26).getCell(tc.c1).alignment = { vertical: "middle", horizontal: "left", indent: 1 };

    wsExec.getRow(26).getCell(tc.c2).value = { formula: tc.formula, result: tc.res };
    wsExec.getRow(26).getCell(tc.c2).numFmt = '0" Units"';
    wsExec.getRow(26).getCell(tc.c2).font = _eFont(10, { bold: true, color: EC.white });
    wsExec.getRow(26).getCell(tc.c2).alignment = { vertical: "middle", horizontal: "center" };

    wsExec.getRow(27).getCell(tc.c1).value = tc.detail;
    wsExec.getRow(27).getCell(tc.c1).font = _eFont(10, { bold: true, color: tc.clr });
    wsExec.getRow(27).getCell(tc.c1).alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  }

  wsExec.getRow(28).height = 8;

  // Row 29: Priority Action Register Section Header
  wsExec.mergeCells("B29:N29"); wsExec.mergeCells("O29:R29");
  const rSec = wsExec.getRow(29); rSec.height = 22;
  for (let c = 2; c <= 18; c++) rSec.getCell(c).border = { bottom: { style: "medium", color: { argb: EC.navyDeep } } };
  rSec.getCell(2).value = "PRIORITY ACTION REGISTER — RED FLAG & YELLOW ALERT UNITS";
  rSec.getCell(2).font = _eFont(10, { bold: true, color: EC.navyDeep }); rSec.getCell(2).alignment = { vertical: "middle", horizontal: "left" };
  rSec.getCell(15).value = `Top ${Math.min(10, actionCount)} Priority Units  ·  Complete ${invCount}-Unit Scorecard on Next Tab`;
  rSec.getCell(15).font = _eFont(9, { color: EC.inkMuted }); rSec.getCell(15).alignment = { vertical: "middle", horizontal: "right" };

  // Row 30: Priority Table Column Headers
  const pHdr = wsExec.getRow(30); pHdr.height = 32;
  wsExec.mergeCells("J30:M30"); wsExec.mergeCells("N30:R30");
  const pHeaders = [
    { c: 2,  lbl: "Priority",                      align: "center" },
    { c: 3,  lbl: "Inverter",                      align: "center" },
    { c: 4,  lbl: "Status",                        align: "center" },
    { c: 5,  lbl: "Health %",                      align: "center" },
    { c: 6,  lbl: "Nodes",                         align: "center" },
    { c: 7,  lbl: "Capacity Gap",                  align: "center" },
    { c: 8,  lbl: "Critical Faults\n(All-Time)",   align: "center" },
    { c: 9,  lbl: "Downtime",                      align: "center" },
    { c: 10, lbl: "Key Engineering Finding",       align: "left" },
    { c: 14, lbl: "Recommended Management Action", align: "left" },
  ];
  for (let c = 2; c <= 18; c++) { pHdr.getCell(c).fill = _eFill(EC.navyDeep); pHdr.getCell(c).border = E_BDR_HDR; }
  for (const h of pHeaders) {
    pHdr.getCell(h.c).value = h.lbl; pHdr.getCell(h.c).font = _eFont(10, { bold: true, color: EC.white });
    pHdr.getCell(h.c).alignment = { vertical: "middle", horizontal: h.align, wrapText: true, ...(h.align === "left" ? { indent: 1 } : {}) };
  }

  const priorityUnits = invertersByUrgency.filter((i) => i.tier !== "healthy").slice(0, 10);
  let curExecRow = 31;
  priorityUnits.forEach((inv, idx) => {
    const rNum = curExecRow++; const r = wsExec.getRow(rNum);
    wsExec.mergeCells(rNum, 10, rNum, 13); wsExec.mergeCells(rNum, 14, rNum, 18);
    const invNum = Number(inv.inverter); const scRow = scRowByInv.get(invNum);
    const isOos = Boolean(inv.future_proofing?.is_out_of_service) || inv.tier === "offline";
    const cfg = inv.future_proofing?.configured_stages ?? 0; const tot = inv.future_proofing?.total_bays ?? 4;
    const miss = Math.max(0, tot - cfg); const gapKw = Math.round(miss * EXEC_PEAK_KW_PER_NODE);
    const rowBg = idx % 2 === 1 ? _eFill(EC.canvasSoft) : _eFill(EC.white);
    for (let c = 2; c <= 18; c++) { r.getCell(c).fill = rowBg; r.getCell(c).border = E_BDR_SOFT; }

    const tierKey = String(inv.tier_label || inv.tier || "offline").toLowerCase();
    const tSt = E_TIER_STYLE[tierKey] || E_TIER_STYLE[String(inv.tier || "offline").toLowerCase()] || E_TIER_STYLE.offline;
    const setE = (cIdx, val, optsCell = {}) => {
      const hAlign = optsCell.align || "center";
      const cell = r.getCell(cIdx); cell.value = val; cell.font = optsCell.font || _eFont(10, { color: EC.inkPrimary });
      cell.alignment = { vertical: "middle", horizontal: hAlign, ...(optsCell.wrap ? { wrapText: true } : {}), ...(hAlign === "left" ? { indent: 1 } : {}) };
      if (optsCell.fill) cell.fill = optsCell.fill; if (optsCell.numFmt) cell.numFmt = optsCell.numFmt;
    };

    const prioLabel = isOos ? "P0" : (inv.tier === "eol" || inv.tier === "aging" ? "P1" : "P2");
    const prioColor = isOos ? EC.redDeep : (prioLabel === "P1" ? EC.orangeDeep : EC.amberDeep);
    setE(2, prioLabel, { font: _eFont(10, { bold: true, color: prioColor }) });
    setE(3, `INV ${String(invNum).padStart(2, "0")}`, { font: _eFont(10, { bold: true, color: EC.navyDeep }) });
    setE(4, inv.tier_label || "Offline", { fill: tSt.fill, font: tSt.font });

    if (isOos || inv.health_pct == null) setE(5, "OFF", { font: _eFont(10, { bold: true, color: EC.inkMuted }) });
    else {
      const hp = Math.round(Number(inv.health_pct) * 10) / 10;
      setE(5, { formula: `'Fleet Scorecard'!F${scRow}`, result: hp }, { numFmt: '0.0"%"', font: _eFont(10, { bold: true, color: tSt.font.color.argb }) });
    }
    setE(6, `${cfg}/${tot}`, { font: _eFont(10, { bold: cfg < tot, color: cfg === 0 ? EC.redDeep : (cfg < tot ? EC.orangeDeep : EC.inkSecond) }) });
    setE(7, miss > 0 ? `-${gapKw} kW` : "Full", { font: _eFont(10, { bold: miss > 0, color: miss > 0 ? EC.orangeDeep : EC.greenDeep }) });

    const hwCnt = hwScoredByInv[invNum] || 0;
    setE(8, { formula: `'Fleet Scorecard'!R${scRow}`, result: hwCnt }, { numFmt: "#,##0", font: _eFont(10, { bold: hwCnt > 0, color: hwCnt > 0 ? EC.redDeep : EC.inkFaint }) });

    const dtH = Math.round(((dtTotalByInv[invNum] || 0) / 60) * 10) / 10;
    setE(9, { formula: `ROUND('Fleet Scorecard'!S${scRow}/60,1)`, result: dtH }, { numFmt: '0.0" h"', font: _eFont(10, { bold: dtH >= 5, color: dtH >= 5 ? EC.redDeep : (dtH > 0 ? EC.inkSecond : EC.inkFaint) }) });

    const { issueText, actionText, primarySev } = _eBuildIssueAndAction(inv);
    const trimExec = (txt, maxLines = 2) => _eFormatBullets(String(txt || "").split("\n").filter(Boolean).slice(0, maxLines));
    const execIssue = trimExec(issueText, 2);
    const execAction = trimExec(actionText, 2);
    const issueClr = isOos || primarySev === "urgent" ? EC.redDeep : (primarySev === "degraded" ? EC.orangeDeep : (primarySev === "watch" ? EC.amberDeep : EC.inkPrimary));
    setE(10, _eSafeText(execIssue), { align: "left", wrap: true, font: _eFont(10, { bold: isOos || primarySev === "urgent", color: issueClr }) });
    setE(14, _eSafeText(execAction), { align: "left", wrap: true, font: _eFont(10, { color: EC.inkSecond }) });

    r.height = _eCalcRowHeight([
      { text: execIssue,  colW: 76, fontSize: 10, bold: isOos || primarySev === "urgent" },
      { text: execAction, colW: 78, fontSize: 10, bold: false },
    ], { minHeight: 22, maxHeight: 92, lineHeight: 14.0, pad: 7 });
  });

  // Governance & Maintenance Compliance Summary Strip (Purely Factual — No Budget Speculation)
  wsExec.getRow(curExecRow++).height = 8;
  const govRow1 = curExecRow++;
  const govRow2 = curExecRow++;
  wsExec.getRow(govRow1).height = 19;
  wsExec.getRow(govRow2).height = 34;

  const govBlocks = [
    {
      c1: 2, c2: 7,
      title: `PREVENTIVE MAINTENANCE (${latestPmsPeriod})`,
      val: `${latestPmsDone} of ${opCount} operating units (${latestPmsPct}%) completed ${latestPmsPeriod} PMS, with ${totalPmsFleet} total PMS records logged.`,
      valClr: EC.greenDeep,
    },
    {
      c1: 8, c2: 13,
      title: "CMS & SPARE PARTS USAGE",
      val: `${totalCmsFleet} CMS and spare part records have been logged${newPbTotal > 0 ? `, including ${newPbTotal} newly installed Power Block${newPbTotal !== 1 ? "s" : ""} (${newPbList.join(", ")})` : ""}.`,
      valClr: EC.navyMid,
    },
    {
      c1: 14, c2: 18,
      title: "CAPITAL REPLENISHMENT SCOPE",
      val: oosCount > 0 && missingPBsOperating > 0
        ? `Requires ${oosCount} Inverter Unit${oosCount > 1 ? "s" : ""}${oosLabel} and ${missingPBsOperating} Replacement Power Block${missingPBsOperating !== 1 ? "s" : ""} to recover +${lostNomMw} MWac (+${lostPeakMw} MW peak).`
        : oosCount > 0
          ? `Requires ${oosCount} Inverter Unit${oosCount > 1 ? "s" : ""}${oosLabel} to recover +${lostNomMw} MWac (+${lostPeakMw} MW peak).`
          : missingPBsOperating > 0
            ? `Requires ${missingPBsOperating} Replacement Power Block${missingPBsOperating !== 1 ? "s" : ""} to recover +${lostNomMw} MWac (+${lostPeakMw} MW peak).`
            : "Full fleet capacity is active with zero missing Power Blocks.",
      valClr: (oosCount > 0 || missingPBsOperating > 0) ? EC.orangeDeep : EC.greenDeep,
    },
  ];
  for (const gb of govBlocks) {
    wsExec.mergeCells(govRow1, gb.c1, govRow1, gb.c2);
    wsExec.mergeCells(govRow2, gb.c1, govRow2, gb.c2);
    for (let r = govRow1; r <= govRow2; r++) {
      for (let col = gb.c1; col <= gb.c2; col++) {
        const cell = wsExec.getRow(r).getCell(col); cell.fill = _eFill(EC.canvasSoft);
        cell.border = {
          top:    r === govRow1 ? { style: "thin", color: { argb: EC.borderMed } } : undefined,
          bottom: r === govRow2 ? { style: "thin", color: { argb: EC.borderMed } } : undefined,
          left:   col === gb.c1 ? { style: "thin", color: { argb: EC.borderMed } } : undefined,
          right:  col === gb.c2 ? { style: "thin", color: { argb: EC.borderMed } } : undefined,
        };
      }
    }
    wsExec.getRow(govRow1).getCell(gb.c1).value = gb.title; wsExec.getRow(govRow1).getCell(gb.c1).font = _eFont(9, { bold: true, color: EC.inkMuted }); wsExec.getRow(govRow1).getCell(gb.c1).alignment = { vertical: "bottom", horizontal: "left", indent: 1 };
    wsExec.getRow(govRow2).getCell(gb.c1).value = gb.val; wsExec.getRow(govRow2).getCell(gb.c1).font = _eFont(10, { bold: true, color: gb.valClr }); wsExec.getRow(govRow2).getCell(gb.c1).alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
  }

  // Compact Subsystem Health Basis Reference Block
  wsExec.getRow(curExecRow++).height = 8;
  const basSecRow = curExecRow++;
  wsExec.mergeCells(basSecRow, 2, basSecRow, 18); wsExec.getRow(basSecRow).height = 19;
  for (let c = 2; c <= 18; c++) wsExec.getRow(basSecRow).getCell(c).border = { bottom: { style: "medium", color: { argb: EC.navyDeep } } };
  wsExec.getRow(basSecRow).getCell(2).value = "ASSET HEALTH INDEX (AHI) FORMULA & SUBSYSTEM BASIS";
  wsExec.getRow(basSecRow).getCell(2).font = _eFont(10, { bold: true, color: EC.navyDeep });

  const basColRow = curExecRow++; wsExec.getRow(basColRow).height = 20;
  wsExec.mergeCells(basColRow, 2, basColRow, 4); wsExec.mergeCells(basColRow, 6, basColRow, 7); wsExec.mergeCells(basColRow, 8, basColRow, 18);
  for (let c = 2; c <= 18; c++) { wsExec.getRow(basColRow).getCell(c).fill = _eFill(EC.slateGroup); wsExec.getRow(basColRow).getCell(c).border = E_BDR_THIN; }
  [{ c: 2, lbl: "Component", align: "left", indent: 1 }, { c: 5, lbl: "Weight / Role", align: "center" }, { c: 6, lbl: "Fleet Avg", align: "center" }, { c: 8, lbl: "Monitored Signals & Calculation Basis", align: "left", indent: 1 }].forEach((bc) => {
    wsExec.getRow(basColRow).getCell(bc.c).value = bc.lbl; wsExec.getRow(basColRow).getCell(bc.c).font = _eFont(10, { bold: true, color: EC.navyDeep }); wsExec.getRow(basColRow).getCell(bc.c).alignment = { vertical: "middle", horizontal: bc.align, ...(bc.indent ? { indent: bc.indent } : {}) };
  });

  subEntries.forEach((se, idx) => {
    const rNum = curExecRow++; const row = wsExec.getRow(rNum);
    wsExec.mergeCells(rNum, 2, rNum, 4); wsExec.mergeCells(rNum, 6, rNum, 7); wsExec.mergeCells(rNum, 8, rNum, 18);
    const bg = idx % 2 === 1 ? _eFill(EC.canvasSoft) : _eFill(EC.white);
    for (let c = 2; c <= 18; c++) { row.getCell(c).fill = bg; row.getCell(c).border = E_BDR_SOFT; }
    row.getCell(2).value = se.lbl; row.getCell(2).font = _eFont(10, { bold: true, color: EC.navyDeep }); row.getCell(2).alignment = { vertical: "middle", horizontal: "left", indent: 1 };
    row.getCell(5).value = se.weight; row.getCell(5).font = _eFont(10, { bold: true, color: EC.inkMuted }); row.getCell(5).alignment = { vertical: "middle", horizontal: "center" };
    row.getCell(6).value = { formula: `'Fleet Scorecard'!F${SC_SUB_START + idx}`, result: se.val }; row.getCell(6).numFmt = '0.0"%"';
    row.getCell(6).font = _eFont(10, { bold: true, color: se.val >= 75 ? EC.greenDeep : (se.val >= 50 ? EC.amberDeep : EC.orangeDeep) }); row.getCell(6).alignment = { vertical: "middle", horizontal: "center" };
    row.getCell(8).value = se.basis; row.getCell(8).font = _eFont(10, { color: EC.inkSecond }); row.getCell(8).alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    row.height = _eCalcRowHeight([{ text: se.basis, colW: 172, fontSize: 10, bold: false }], { minHeight: 20, maxHeight: 44, lineHeight: 13.8, pad: 7 });
  });

  _eApplyPrint(wsExec, null, 1);

  // ═══════════════════════════════════════════════════════════════════════════
  // SHEET 2: FLEET SCORECARD (27 Units — Pure Telemetry & Recorded Maintenance)
  // ═══════════════════════════════════════════════════════════════════════════
  const wsSc = wb.addWorksheet("Fleet Scorecard", {
    properties: { tabColor: { argb: EC.navyMid } },
  });

  const scCols = [
    { key: "rank",    label: "#",                  width: 6.5,  align: "center" },
    { key: "inv",     label: "Inverter",           width: 11.0, align: "center" },
    { key: "ip",      label: "IP Address",         width: 15.0, align: "center" },
    { key: "status",  label: "Status",             width: 14.5, align: "center" },
    { key: "alert",   label: "Alert Tier",         width: 14.5, align: "center" },
    { key: "health",    label: "AHI %",              width: 10.5, align: "center" },
    { key: "trend",     label: "7d Change",          width: 10.5, align: "center" },
    { key: "nodes",     label: "Nodes",              width: 8.5,  align: "center" },
    { key: "n1",        label: "N1",                 width: 7.5,  align: "center" },
    { key: "n2",        label: "N2",                 width: 7.5,  align: "center" },
    { key: "n3",        label: "N3",                 width: 7.5,  align: "center" },
    { key: "n4",        label: "N4",                 width: 7.5,  align: "center" },
    { key: "nodesPct",  label: "Total %",            width: 9.5,  align: "center" },
    { key: "igbt",      label: "IGBTs",              width: 9.2,  align: "center" },
    { key: "ac",        label: "AC (K1)",            width: 9.2,  align: "center" },
    { key: "cool",      label: "Cooling",            width: 9.2,  align: "center" },
    { key: "subsysPct", label: "Total %",            width: 10.0, align: "center" },
    { key: "hw",      label: "Critical Faults\n(All-Time)", width: 14.5, align: "center" },
    { key: "dt",      label: "Downtime",           width: 12.0, align: "center" },
    { key: "pms",     label: "Last PMS",           width: 12.0, align: "center" },
    { key: "cms",     label: "CMS",                width: 7.0,  align: "center" },
    { key: "outlook", label: "5-Yr Outlook",       width: 28.0, align: "left" },
    { key: "spares",  label: "Recommended Spares", width: 34.0, align: "left" },
    { key: "issue",   label: "Primary Issue",      width: 64.0, align: "left" },
    { key: "action",  label: "Recommended Action", width: 62.0, align: "left" },
  ];
  scCols.forEach((c, i) => { wsSc.getColumn(i + 1).width = c.width; });

  _eWriteSheetBanner(
    wsSc, scCols.length,
    `${plantName} — COMPLETE FLEET ASSET HEALTH INDEX (AHI) SCORECARD (${invCount} UNITS)`,
    `Ranked highest priority (lowest health) first  |  Data Through: ${dataAsOfDate} (Last Full Day)  |  Generated: ${generatedPht}`,
  );

  _eWriteLegendBar(wsSc, 4, [
    { label: "GREEN = 5-Yr Reliable (>75%)",     span: 3, fill: _eFill(EC.greenBadge),  font: _eFont(9, { bold: true, color: EC.white }), borderColor: EC.greenDeep },
    { label: "YELLOW ALERT = Watch (50.1–75%)", span: 4, fill: _eFill(EC.amberBadge),  font: _eFont(9, { bold: true, color: EC.white }), borderColor: EC.amberDeep },
    { label: "RED FLAG = Priority / OOS (≤50%)",span: 5, fill: _eFill(EC.redBadge),    font: _eFont(9, { bold: true, color: EC.white }), borderColor: EC.redDeep },
    { label: "Out of Service / Missing Node",   span: 4, fill: _eFill(EC.oosFill),     font: _eFont(9, { bold: true, color: EC.oosText }), borderColor: EC.borderDark },
    { label: "+% Improving / -% Worsening (7d)",span: 4, fill: _eFill(EC.canvasSoft),  font: _eFont(9, { bold: true, color: EC.navyMid }), borderColor: EC.borderMed },
    { label: "Live-linked to detail tabs",      span: 4, fill: _eFill(EC.canvasSoft),  font: _eFont(9, { color: EC.inkMuted }), borderColor: EC.borderMed },
  ], scCols.length);

  wsSc.getRow(5).height = 6;
  wsSc.getRow(6).height = 4;

  const grpRow = wsSc.getRow(7); grpRow.height = 20;
  const groups = [
    { c1: 1,  c2: 3,  lbl: "ASSET IDENTIFICATION",                    grpFill: "FF334155", hdrFill: "FF1E293B", grpText: EC.white },
    { c1: 4,  c2: 7,  lbl: "OVERALL AHI & ALERT TIER",                grpFill: "FF0B1F3A", hdrFill: "FF152E52", grpText: EC.goldText },
    { c1: 8,  c2: 13, lbl: "POWER MODULE NODES (N1–N4)",              grpFill: "FF0F5C56", hdrFill: "FF134E4A", grpText: EC.white },
    { c1: 14, c2: 17, lbl: "SUBSYSTEM HEALTH",                        grpFill: "FF312E81", hdrFill: "FF1E1B4B", grpText: EC.white },
    { c1: 18, c2: 21, lbl: "RELIABILITY & MAINTENANCE",               grpFill: "FF5C3D2E", hdrFill: "FF422A1F", grpText: EC.white },
    { c1: 22, c2: 25, lbl: "5-YEAR OUTLOOK & ENGINEERING ASSESSMENT", grpFill: "FF1B4332", hdrFill: "FF143326", grpText: EC.white },
  ];
  const SC_GROUP_STARTS = new Set([4, 8, 14, 18, 22]);
  const SC_SUMMARY_COLS = new Set([13, 17]);
  const SC_GROUP_HDR_FILL = new Map();
  for (const g of groups) {
    if (g.c2 > g.c1) wsSc.mergeCells(7, g.c1, 7, g.c2);
    for (let col = g.c1; col <= g.c2; col++) {
      SC_GROUP_HDR_FILL.set(col, g.hdrFill);
      const cell = grpRow.getCell(col); cell.fill = _eFill(g.grpFill);
      cell.border = {
        top: { style: "thin", color: { argb: EC.borderDark } }, bottom: { style: "thin", color: { argb: EC.white } },
        left: col === g.c1 ? { style: "medium", color: { argb: EC.white } } : undefined,
        right: col === g.c2 ? { style: "medium", color: { argb: EC.white } } : undefined,
      };
    }
    grpRow.getCell(g.c1).value = g.lbl; grpRow.getCell(g.c1).font = _eFont(10, { bold: true, color: g.grpText }); grpRow.getCell(g.c1).alignment = { vertical: "middle", horizontal: "center" };
  }

  const scHdr = wsSc.getRow(8); scHdr.height = 28;
  scCols.forEach((col, i) => {
    const colNum = i + 1;
    const hdrBg = colNum === 13 ? "FF0B3B37" : (colNum === 17 ? "FF16133B" : (SC_GROUP_HDR_FILL.get(colNum) || EC.navyDeep));
    const cell = scHdr.getCell(colNum); cell.value = col.label; cell.fill = _eFill(hdrBg); cell.font = _eFont(10, { bold: true, color: EC.white });
    cell.alignment = { vertical: "middle", horizontal: col.align, wrapText: true, ...(col.align === "left" ? { indent: 1 } : {}) };
    cell.border = {
      ...E_BDR_HDR,
      ...(SC_GROUP_STARTS.has(colNum)
        ? { left: { style: "medium", color: { argb: EC.white } } }
        : (SC_SUMMARY_COLS.has(colNum) ? { left: { style: "thin", color: { argb: EC.white } } } : {})),
    };
  });

  const PILLAR_CLR = { eol: EC.redDeep, aging: EC.orangeDeep, watch: EC.amberDeep, healthy: EC.inkSecond };
  const chart1Labels = []; const chart1Values = []; const chart1Colors = [];

  invertersByUrgency.forEach((inv, idx) => {
    const rNum = SC_DATA_START + idx; const r = wsSc.getRow(rNum);
    const invNum = Number(inv.inverter); const invCol = invColByNum.get(invNum);
    const isDecomm = inv.tier === "decommissioned";
    const isOff = isDecomm || inv.tier === "offline" || (inv.future_proofing?.configured_stages ?? 0) === 0;
    const rowBg = idx % 2 === 1 ? _eFill(EC.canvasSoft) : _eFill(EC.white);

    const setC = (colIdx, val, optsCell = {}) => {
      const hAlign = optsCell.align || scCols[colIdx - 1].align;
      const cell = r.getCell(colIdx); cell.value = val;
      cell.border = {
        ...E_BDR_SOFT,
        ...(SC_GROUP_STARTS.has(colIdx)
          ? { left: { style: "medium", color: { argb: EC.navyMid } } }
          : (SC_SUMMARY_COLS.has(colIdx) ? { left: { style: "thin", color: { argb: EC.borderDark } } } : {})),
      };
      cell.font = optsCell.font || _eFont(10, { color: EC.inkPrimary });
      cell.alignment = { vertical: "middle", horizontal: hAlign, ...(optsCell.wrap ? { wrapText: true } : {}), ...(hAlign === "left" ? { indent: 1 } : {}) };
      cell.fill = optsCell.fill || rowBg;
      if (optsCell.numFmt) cell.numFmt = optsCell.numFmt;
      return cell;
    };

    const invTag = `INV ${String(invNum).padStart(2, "0")}`;
    setC(1, idx + 1, { font: _eFont(10, { bold: true, color: EC.inkMuted }) });
    setC(2, invTag, { font: _eFont(10, { bold: true, color: EC.navyDeep }) });
    setC(3, _eSafeText(inv.ip || ""), { font: _eFont(10, { color: EC.inkSecond }) });

    const tKey = String(inv.tier_label || inv.tier || "offline").toLowerCase();
    const tSt = E_TIER_STYLE[tKey] || E_TIER_STYLE[String(inv.tier || "offline").toLowerCase()] || E_TIER_STYLE.offline;
    setC(4, inv.tier_label || "Offline", { fill: tSt.fill, font: { ...tSt.font, size: 10, bold: false } });

    const alertLbl = _classifyAlertTier(inv);
    const aSt = E_ALERT_STYLE[alertLbl];
    setC(5, {
      formula: `IF(OR(D${rNum}="Out of Service",D${rNum}="Offline",D${rNum}="Decommissioned",D${rNum}="Urgent",D${rNum}="Degraded"),"RED FLAG",IF(D${rNum}="Watch","YELLOW ALERT","GREEN"))`,
      result: alertLbl,
    }, { fill: aSt.fill, font: { ...aSt.font, size: 10, bold: false } });

    chart1Labels.push(invTag); chart1Colors.push(tSt.barHex);
    const _cfgNodes = inv.future_proofing?.configured_stages ?? 0;
    const _totNodes = inv.future_proofing?.total_bays ?? 4;
    const _mVal = inv.pillars?.igbt?.health_pct;
    const _nVal = inv.pillars?.ac_switchgear?.health_pct;
    const _oVal = inv.pillars?.cooling?.health_pct;
    const _allSubNum = [_mVal, _nVal, _oVal].every((v) => v != null && Number.isFinite(Number(v)));
    const nodesPct = Math.round((_cfgNodes / 4) * 1000) / 10;
    let subHp = null;
    if (isOff && !isDecomm) {
      subHp = 0;
    } else if (!isDecomm) {
      if (inv.subsystem_health_pct != null && Number.isFinite(Number(inv.subsystem_health_pct))) {
        subHp = Math.round(Number(inv.subsystem_health_pct) * 10) / 10;
      } else if (_allSubNum) {
        const mR = Math.round(Number(_mVal) * 10) / 10;
        const nR = Math.round(Number(_nVal) * 10) / 10;
        const oR = Math.round(Number(_oVal) * 10) / 10;
        const sortedSub = [mR, nR, oR].sort((a, b) => a - b);
        const wSub = 0.4 * mR + 0.32 * nR + 0.28 * oR;
        const dSub = 0.72 * sortedSub[0] + 0.28 * sortedSub[1];
        subHp = Math.round((sortedSub[0] <= 75 ? Math.min(wSub, dSub) : wSub) * 10) / 10;
      }
    }

    if (!isOff && inv.health_pct != null && Number.isFinite(Number(inv.health_pct))) {
      const hp = Math.round(Number(inv.health_pct) * 10) / 10;
      let cellVal = hp;
      if (subHp != null && _cfgNodes > 0 && Math.abs(Math.round(((nodesPct / 100) * subHp) * 10) / 10 - hp) <= 0.15) {
        cellVal = { formula: `ROUND((M${rNum}/100)*Q${rNum},1)`, result: hp };
      }
      setC(6, cellVal, { numFmt: '0.0"%"', font: _eFont(10, { color: tSt.font.color.argb }) });
      chart1Values.push(hp);
    } else if (!isDecomm) {
      setC(6, 0, { numFmt: '0.0"%"', font: _eFont(10, { color: EC.redDeep }) });
      chart1Values.push(0);
    } else {
      setC(6, "DECOMM", { font: _eFont(10, { color: EC.inkMuted }) });
      chart1Values.push(0);
    }

    const tDir = inv.trend?.direction || "stable"; const d7Risk = inv.trend?.delta_7d;
    if (!isOff && d7Risk != null && Number.isFinite(Number(d7Risk)) && tDir !== "stable") {
      const hDelta = Math.round(-Number(d7Risk) * 10) / 10;
      setC(7, hDelta, { numFmt: '+0.0"%";-0.0"%";"-"', font: _eFont(10, { color: hDelta > 0 ? EC.greenDeep : EC.redDeep }) });
    } else setC(7, "—", { font: _eFont(10, { color: EC.inkFaint }) });

    setC(8, `${_cfgNodes}/${_totNodes}`, { font: _eFont(10, { color: _cfgNodes === 0 ? EC.redDeep : (_cfgNodes < _totNodes ? EC.orangeDeep : EC.inkSecond) }) });

    const nodeBySlave = new Map((inv.nodes || []).map((n) => [Number(n.slave), n]));
    for (let sl = 1; sl <= 4; sl++) {
      const st = nodeBySlave.get(sl);
      if (!st || !st.configured) setC(8 + sl, "—", { fill: E_NODE_BADGE.offline.fill, font: _eFont(10, { color: EC.inkMuted }) });
      else {
        const nb = E_NODE_BADGE[st.tier] || E_NODE_BADGE.offline;
        if (st.health_pct != null && Number.isFinite(Number(st.health_pct))) {
          const valNum = Math.round(Number(st.health_pct) * 10) / 10;
          setC(8 + sl, valNum, { numFmt: '0.0"%"', fill: nb.fill, font: { ...nb.font, size: 10, bold: false } });
        } else {
          setC(8 + sl, "OFF", { fill: nb.fill, font: { ...nb.font, size: 10, bold: false } });
        }
      }
    }

    // Col 13 (M): Nodes % (summary column at end of POWER MODULE NODES group)
    const nodesTint = _eFill("FFF0FDFA");
    if (isDecomm) {
      setC(13, "DECOMM", { fill: nodesTint, font: _eFont(10, { bold: true, color: EC.inkMuted }) });
    } else {
      const nodesClr = _cfgNodes === 0 ? EC.redDeep : (_cfgNodes <= 2 ? EC.orangeDeep : (_cfgNodes === 3 ? EC.amberDeep : "FF0F5C56"));
      setC(13, { formula: `ROUND(VALUE(LEFT(H${rNum},FIND("/",H${rNum})-1))/4*100,1)`, result: nodesPct }, { numFmt: '0.0"%"', fill: nodesTint, font: _eFont(10, { bold: true, color: nodesClr }) });
    }

    [["igbt", 14], ["ac_switchgear", 15], ["cooling", 16]].forEach(([pk, cIdx]) => {
      const p = inv.pillars?.[pk];
      if (isDecomm) {
        setC(cIdx, "—", { font: _eFont(10, { color: EC.inkFaint }) });
      } else if (isOff) {
        const valOff = p?.health_pct != null && Number.isFinite(Number(p.health_pct)) ? Math.round(Number(p.health_pct) * 10) / 10 : 0;
        setC(cIdx, valOff, { numFmt: '0.0"%"', font: _eFont(10, { color: EC.inkMuted }) });
      } else if (!p || p.health_pct == null) {
        setC(cIdx, "—", { font: _eFont(10, { color: EC.inkFaint }) });
      } else {
        const pct = Math.round(Number(p.health_pct) * 10) / 10;
        setC(cIdx, pct, { numFmt: '0.0"%"', font: _eFont(10, { color: PILLAR_CLR[p.tier] || EC.inkSecond }) });
      }
    });

    // Col 17 (Q): Subsys % (summary column at end of SUBSYSTEM HEALTH group)
    const subsysTint = _eFill("FFEEF2FF");
    if (isDecomm) {
      setC(17, "DECOMM", { fill: subsysTint, font: _eFont(10, { bold: true, color: EC.inkMuted }) });
    } else if (isOff) {
      setC(17, 0, { numFmt: '0.0"%"', fill: subsysTint, font: _eFont(10, { bold: true, color: EC.redDeep }) });
    } else if (subHp != null) {
      let subCellVal = subHp;
      if (_allSubNum && _cfgNodes > 0 && !inv.live_veto_active) {
        const mR = Math.round(Number(_mVal) * 10) / 10;
        const nR = Math.round(Number(_nVal) * 10) / 10;
        const oR = Math.round(Number(_oVal) * 10) / 10;
        const sortedSub = [mR, nR, oR].sort((a, b) => a - b);
        const wSub = 0.4 * mR + 0.32 * nR + 0.28 * oR;
        const dSub = 0.72 * sortedSub[0] + 0.28 * sortedSub[1];
        const estSub = Math.round((sortedSub[0] <= 75 ? Math.min(wSub, dSub) : wSub) * 10) / 10;
        if (Math.abs(estSub - subHp) <= 0.15) {
          subCellVal = {
            formula: `ROUND(IF(MIN(N${rNum}:P${rNum})<=75,MIN(0.4*N${rNum}+0.32*O${rNum}+0.28*P${rNum},0.72*MIN(N${rNum}:P${rNum})+0.28*MEDIAN(N${rNum}:P${rNum})),0.4*N${rNum}+0.32*O${rNum}+0.28*P${rNum}),1)`,
            result: subHp,
          };
        }
      }
      const subClr = subHp >= 75 ? EC.greenDeep : (subHp >= 50 ? EC.amberDeep : EC.redDeep);
      setC(17, subCellVal, { numFmt: '0.0"%"', fill: subsysTint, font: _eFont(10, { bold: true, color: subClr }) });
    } else {
      setC(17, "—", { fill: subsysTint, font: _eFont(10, { color: EC.inkFaint }) });
    }

    const hwCnt = hwScoredByInv[invNum] || 0;
    setC(18, { formula: `'Alarms History'!${invCol}9`, result: hwCnt }, { numFmt: "#,##0", font: _eFont(10, { color: hwCnt > 0 ? EC.redDeep : EC.inkFaint }) });
    const dtM = dtTotalByInv[invNum] || 0;
    setC(19, { formula: `'Downtime Analysis'!${invCol}7`, result: dtM }, { numFmt: '#,##0.0" m"', font: _eFont(10, { color: dtM >= 120 ? EC.redDeep : (dtM > 0 ? EC.orangeDeep : EC.inkFaint) }) });
    const lpms = latestPmsByInv[invNum] || "—";
    setC(20, { formula: `'PMS Compliance'!${invCol}7`, result: lpms }, { font: _eFont(10, { color: lpms !== "—" ? EC.greenDeep : EC.inkFaint }) });
    const cmsCnt = cmsCountByInv[invNum] || 0;
    setC(21, { formula: `'CMS & Spare Parts'!${invCol}6`, result: cmsCnt }, { numFmt: "#,##0", font: _eFont(10, { color: cmsCnt > 0 ? EC.inkSecond : EC.inkFaint }) });

    const outlookTxt = _deriveFiveYearOutlook(inv);
    const outClr = alertLbl === "RED FLAG" ? EC.redDeep : (alertLbl === "YELLOW ALERT" ? EC.amberDeep : EC.greenDeep);
    setC(22, outlookTxt, { align: "left", wrap: true, font: _eFont(10, { color: outClr }) });

    const sparesTxt = _deriveFactualSpares(inv);
    setC(23, sparesTxt, { align: "left", wrap: true, font: _eFont(10, { color: sparesTxt === "—" ? EC.inkFaint : EC.inkSecond }) });

    const { issueText, actionText, primarySev } = _eBuildIssueAndAction(inv);
    const issueClr = isOff || primarySev === "urgent" ? EC.redDeep : (primarySev === "degraded" ? EC.orangeDeep : (primarySev === "watch" ? EC.amberDeep : EC.inkPrimary));
    setC(24, _eSafeText(issueText), { align: "left", wrap: true, font: _eFont(10, { color: issueClr }) });
    setC(25, _eSafeText(actionText), { align: "left", wrap: true, font: _eFont(10, { color: EC.inkSecond }) });

    r.height = _eCalcRowHeight([
      { text: outlookTxt, colW: 26, fontSize: 10, bold: false },
      { text: sparesTxt,  colW: 32, fontSize: 10, bold: false },
      { text: issueText,  colW: 62, fontSize: 10, bold: false },
      { text: actionText, colW: 60, fontSize: 10, bold: false },
    ], { minHeight: 22, maxHeight: 135, lineHeight: 14.2, pad: 8 });
  });

  // Fleet Totals Row
  const scTot = wsSc.getRow(SC_TOTAL_ROW); scTot.height = 28;
  for (let c = 1; c <= scCols.length; c++) {
    const cell = scTot.getCell(c); cell.fill = _eFill(EC.navyDeep); cell.font = _eFont(10, { bold: true, color: EC.white });
    cell.alignment = { vertical: "middle", horizontal: scCols[c - 1].align, wrapText: c >= 22, ...(scCols[c - 1].align === "left" ? { indent: 1 } : {}) };
    cell.border = {
      top: { style: "medium", color: { argb: EC.goldRule } },
      bottom: { style: "medium", color: { argb: EC.navyDeep } },
      ...(SC_GROUP_STARTS.has(c)
        ? { left: { style: "medium", color: { argb: EC.white } } }
        : (SC_SUMMARY_COLS.has(c) ? { left: { style: "thin", color: { argb: EC.borderDark } } } : {})),
    };
  }
  scTot.getCell(1).value = "Total";
  scTot.getCell(2).value = `Fleet (${invCount})`;
  scTot.getCell(4).value = "Average";
  scTot.getCell(5).value = `${redUnits.length}R / ${yellowUnits.length}Y / ${greenUnits.length}G`;
  scTot.getCell(6).value = { formula: `IFERROR(AVERAGE(F${SC_DATA_START}:F${SC_DATA_END}),0)`, result: avgHealth }; scTot.getCell(6).numFmt = '0.0"%"';
  scTot.getCell(8).value = `${activeStages}/${totalBays}`;
  scTot.getCell(13).value = { formula: `IFERROR(AVERAGE(M${SC_DATA_START}:M${SC_DATA_END}),0)`, result: fleetCapPct }; scTot.getCell(13).numFmt = '0.0"%"';
  scTot.getCell(14).value = { formula: `IFERROR(AVERAGE(N${SC_DATA_START}:N${SC_DATA_END}),0)`, result: avgIgbt }; scTot.getCell(14).numFmt = '0.0"%"';
  scTot.getCell(15).value = { formula: `IFERROR(AVERAGE(O${SC_DATA_START}:O${SC_DATA_END}),0)`, result: avgAc }; scTot.getCell(15).numFmt = '0.0"%"';
  scTot.getCell(16).value = { formula: `IFERROR(AVERAGE(P${SC_DATA_START}:P${SC_DATA_END}),0)`, result: avgCool }; scTot.getCell(16).numFmt = '0.0"%"';
  scTot.getCell(17).value = { formula: `IFERROR(AVERAGE(Q${SC_DATA_START}:Q${SC_DATA_END}),0)`, result: avgSubsys }; scTot.getCell(17).numFmt = '0.0"%"';
  scTot.getCell(18).value = { formula: `SUM(R${SC_DATA_START}:R${SC_DATA_END})`, result: totalHwFleet }; scTot.getCell(18).numFmt = "#,##0";
  scTot.getCell(19).value = { formula: `SUM(S${SC_DATA_START}:S${SC_DATA_END})`, result: totalDtMin }; scTot.getCell(19).numFmt = '#,##0.0" m"';
  scTot.getCell(20).value = `${totalPmsFleet} PMS`;
  scTot.getCell(21).value = { formula: `SUM(U${SC_DATA_START}:U${SC_DATA_END})`, result: totalCmsFleet }; scTot.getCell(21).numFmt = "#,##0";
  scTot.getCell(22).value = `${greenUnits.length} Green · ${yellowUnits.length} Yellow · ${redUnits.length} Red`;
  scTot.getCell(23).value = `${oosCount} Unit (${oosInvs.join(",")}) + ${missingPBsOperating} Power Blocks`;
  scTot.getCell(24).value = `Pnominal: ${activeNomMw}/${installedNomMw} MWac (-${lostNomMw} MWac / -${lostPeakMw} MW Peak Gap)`;
  scTot.getCell(25).value = `Total Full-Inverter Daytime Downtime: ${totalDtHrs} hrs  |  Total CMS Usage: ${totalCmsFleet}`;

  // Fleet Subsystem Health Summary + Data Basis (Rows 38..43)
  const subHdrRow = SC_SUB_START - 1;
  wsSc.getRow(SC_TOTAL_ROW + 1).height = 10;
  wsSc.getRow(SC_TOTAL_ROW + 2).height = 20;
  wsSc.mergeCells(SC_TOTAL_ROW + 2, 2, SC_TOTAL_ROW + 2, 25);
  wsSc.getRow(SC_TOTAL_ROW + 2).getCell(2).value = "OVERALL HEALTH FORMULA & FLEET SUBSYSTEM SUMMARY";
  wsSc.getRow(SC_TOTAL_ROW + 2).getCell(2).font = _eFont(10, { bold: true, color: EC.navyDeep });

  wsSc.getRow(subHdrRow).height = 22;
  wsSc.mergeCells(subHdrRow, 2, subHdrRow, 5); wsSc.mergeCells(subHdrRow, 8, subHdrRow, 25);
  wsSc.getRow(subHdrRow).getCell(2).value = "Component";
  wsSc.getRow(subHdrRow).getCell(6).value = "Fleet Avg %";
  wsSc.getRow(subHdrRow).getCell(7).value = "Weight / Role";
  wsSc.getRow(subHdrRow).getCell(8).value = "Monitored Signals & Calculation Basis";
  for (let c = 2; c <= 25; c++) {
    const cell = wsSc.getRow(subHdrRow).getCell(c); cell.fill = _eFill(EC.navyDeep); cell.font = _eFont(10, { bold: true, color: EC.white });
    cell.alignment = { vertical: "middle", horizontal: (c <= 5 || c >= 8) ? "left" : "center", ...((c <= 5 || c >= 8) ? { indent: 1 } : {}) }; cell.border = E_BDR_HDR;
  }

  const chart2Labels = []; const chart2Values = []; const chart2Colors = [];
  subEntries.forEach((se, idx) => {
    const rNum = SC_SUB_START + idx; const row = wsSc.getRow(rNum);
    wsSc.mergeCells(rNum, 2, rNum, 5); wsSc.mergeCells(rNum, 8, rNum, 25);
    const bg = idx % 2 === 1 ? _eFill(EC.canvasSoft) : _eFill(EC.white);
    for (let c = 2; c <= 25; c++) { row.getCell(c).fill = bg; row.getCell(c).border = E_BDR_SOFT; }
    row.getCell(2).value = se.lbl; row.getCell(2).font = _eFont(10, { bold: true, color: EC.inkPrimary }); row.getCell(2).alignment = { vertical: "middle", horizontal: "left", indent: 1 };
    row.getCell(6).value = se.formula ? { formula: se.formula, result: se.val } : se.val; row.getCell(6).numFmt = '0.0"%"';
    row.getCell(6).font = _eFont(10, { bold: true, color: se.val >= 75 ? EC.greenDeep : (se.val >= 50 ? EC.amberDeep : EC.orangeDeep) }); row.getCell(6).alignment = { vertical: "middle", horizontal: "center" };
    row.getCell(7).value = se.weight; row.getCell(7).font = _eFont(10, { color: EC.inkMuted }); row.getCell(7).alignment = { vertical: "middle", horizontal: "center" };
    row.getCell(8).value = se.basis; row.getCell(8).font = _eFont(10, { color: EC.inkSecond }); row.getCell(8).alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    row.height = _eCalcRowHeight([{ text: se.basis, colW: 210, fontSize: 10, bold: false }], { minHeight: 22, maxHeight: 44, lineHeight: 14.0, pad: 6 });

    chart2Labels.push(se.lbl); chart2Values.push(se.val);
    chart2Colors.push(se.val > 75 ? "15803D" : (se.val > 50 ? "D97706" : "EA580C"));
  });

  wsSc.views = [{ state: "frozen", xSplit: 2, ySplit: 8 }];
  _eApplyPrint(wsSc, "7:8", 1);

  // ═══════════════════════════════════════════════════════════════════════════
  // SHEET 3: HEALTH TREND MATRIX
  // ═══════════════════════════════════════════════════════════════════════════
  const hsCols = 2 + invCount; const hsAvgCol = hsCols;
  const wsHs = wb.addWorksheet("Health Trend Matrix", { properties: { tabColor: { argb: EC.tealDeep } } });
  wsHs.getColumn(1).width = 14.5;
  _eWriteSheetBanner(wsHs, hsCols, `${plantName} — DAILY INVERTER HEALTH TREND MATRIX`, `Newest date at top  |  Ranking: 1 = healthiest to ${invCount} = lowest  |  Period: ${periodLabel}`);
  _eWriteLegendBar(wsHs, 4, [
    { label: "Optimal (85–100%)",    span: 4, ...E_HEAT_STYLE.optimal,  borderColor: EC.greenDeep },
    { label: "Healthy (75–84%)",     span: 4, ...E_HEAT_STYLE.healthy,  borderColor: EC.greenBdr },
    { label: "Watch (50–74%)",       span: 4, ...E_HEAT_STYLE.watch,    borderColor: EC.amberBdr },
    { label: "Degraded (25–49%)",    span: 4, ...E_HEAT_STYLE.degraded, borderColor: EC.orangeBdr },
    { label: "Urgent (0–24%)",       span: 4, ...E_HEAT_STYLE.urgent,   borderColor: EC.redBdr },
    { label: "Out of Service (0%)",  span: 4, ...E_HEAT_STYLE.offline,  borderColor: EC.borderDark },
  ], hsCols);
  wsHs.getRow(5).height = 7;

  const _writeMetaRow = (rowNum, label, bgArgb, fn) => {
    const r = wsHs.getRow(rowNum); r.height = 20;
    r.getCell(1).value = label; r.getCell(1).fill = _eFill(bgArgb); r.getCell(1).font = _eFont(10, { bold: true, color: EC.navyDeep }); r.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; r.getCell(1).border = E_BDR_THIN;
    invNumbers.forEach((n, idx) => fn(r.getCell(2 + idx), n, idx));
    const ac = r.getCell(hsAvgCol); ac.fill = _eFill(bgArgb); ac.border = E_BDR_THIN; ac.alignment = { vertical: "middle", horizontal: "center" };
    return ac;
  };
  const rHsRkAvg = _writeMetaRow(6, "Ranking", EC.slateGroup, (c, n) => {
    const rk = healthRankByInv[n]; c.value = rk ?? "—"; c.fill = _eFill(EC.slateGroup);
    c.font = _eFont(10, { bold: true, color: rk === 1 ? EC.greenDeep : (typeof rk === "number" && rk >= 20 ? EC.redDeep : EC.navyDeep) });
    c.alignment = { vertical: "middle", horizontal: "center" }; c.border = E_BDR_THIN;
  });
  rHsRkAvg.value = "FLEET AVG"; rHsRkAvg.fill = _eFill(EC.navyMid); rHsRkAvg.font = _eFont(9, { bold: true, color: EC.white });

  const rHsLatAvg = _writeMetaRow(7, "Latest Health", EC.white, (c, n) => {
    const invObj = invByNum.get(n); const scR = scRowByInv.get(n);
    const isDecommInv = invObj?.tier === "decommissioned";
    const isOff = !invObj || invObj.tier === "offline" || isDecommInv;
    if (isDecommInv) { c.value = "DECOMM"; c.fill = E_HEAT_STYLE.decommissioned.fill; c.font = E_HEAT_STYLE.decommissioned.font; }
    else if (isOff) {
      c.value = scR ? { formula: `'Fleet Scorecard'!F${scR}`, result: 0 } : 0;
      c.numFmt = '0.0"%"'; c.fill = E_HEAT_STYLE.offline.fill; c.font = E_HEAT_STYLE.offline.font;
    } else {
      const hp = Math.round(Number(invObj.health_pct) * 10) / 10; const st = _eHeatStyleFor(invObj.tier, hp);
      c.value = scR ? { formula: `'Fleet Scorecard'!F${scR}`, result: hp } : hp; c.numFmt = '0.0"%"'; c.fill = st.fill; c.font = st.font;
    }
    c.alignment = { vertical: "middle", horizontal: "center" }; c.border = E_BDR_THIN;
  });
  rHsLatAvg.value = { formula: `AVERAGE(B7:${lastInvColL}7)`, result: avgHealth }; rHsLatAvg.numFmt = '0.0"%"'; rHsLatAvg.font = _eFont(10, { bold: true, color: EC.navyDeep });

  const rHsTierAvg = _writeMetaRow(8, "Status Tier", EC.canvasSoft, (c, n) => {
    const invObj = invByNum.get(n); const scR = scRowByInv.get(n);
    const tKey = String(invObj?.tier_label || invObj?.tier || "offline").toLowerCase(); const tSt = E_TIER_STYLE[tKey] || E_TIER_STYLE.offline;
    c.value = scR ? { formula: `'Fleet Scorecard'!D${scR}`, result: invObj?.tier_label || "Offline" } : (invObj?.tier_label || "Offline");
    c.fill = tSt.fill; c.font = _eFont(9, { bold: true, color: tSt.font.color.argb }); c.alignment = { vertical: "middle", horizontal: "center" }; c.border = E_BDR_THIN;
  });
  rHsTierAvg.value = `${healthyCount} Healthy`; rHsTierAvg.font = _eFont(10, { bold: true, color: EC.greenDeep });

  const rHsNodAvg = _writeMetaRow(9, "Active Nodes", EC.white, (c, n) => {
    const invObj = invByNum.get(n); const cfg = invObj?.future_proofing?.configured_stages ?? 0; const tot = invObj?.future_proofing?.total_bays ?? 4;
    c.value = `${cfg}/${tot}`; c.fill = _eFill(EC.white); c.font = _eFont(10, { bold: cfg < tot, color: cfg === 0 ? EC.redDeep : (cfg < tot ? EC.orangeDeep : EC.inkSecond) });
    c.alignment = { vertical: "middle", horizontal: "center" }; c.border = E_BDR_THIN;
  });
  rHsNodAvg.value = `${activeStages}/${totalBays}`; rHsNodAvg.font = _eFont(10, { bold: true, color: EC.navyMid });

  _eWriteInvHeaders(wsHs, 10, "Date", invNumbers, 10.2, { label: "Fleet Avg", width: 11.5 });
  healthDates.forEach((dStr, rIdx) => {
    const rNum = 11 + rIdx; const row = wsHs.getRow(rNum); row.height = 20;
    row.getCell(1).value = dStr; row.getCell(1).fill = _eFill(EC.slateLight); row.getCell(1).font = _eFont(10, { bold: true, color: EC.navyMid }); row.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; row.getCell(1).border = E_BDR_THIN;
    const nums = [];
    invNumbers.forEach((n, cIdx) => {
      const cell = row.getCell(2 + cIdx); cell.border = E_BDR_SOFT; cell.alignment = { vertical: "middle", horizontal: "center" };
      const invObj = invByNum.get(n);
      const entry = (dStr === dataAsOfDate && invObj) ? { tier: invObj.tier, health_pct: invObj.health_pct, isToday: true } : (healthCellsByInv[n]?.[dStr] || null);
      if (!entry) return;
      if (entry.tier === "decommissioned") { cell.value = "DECOMM"; cell.fill = E_HEAT_STYLE_DATA.decommissioned.fill; cell.font = E_HEAT_STYLE_DATA.decommissioned.font; }
      else if (entry.tier === "offline" || entry.health_pct == null) {
        cell.value = 0; cell.numFmt = '0.0"%"'; cell.fill = E_HEAT_STYLE_DATA.offline.fill; cell.font = E_HEAT_STYLE_DATA.offline.font; nums.push(0);
      } else {
        const pct = Math.round(Number(entry.health_pct) * 10) / 10;
        const st = _eHeatStyleFor(entry.tier, pct, E_HEAT_STYLE_DATA);
        cell.value = pct; cell.numFmt = '0.0"%"'; cell.fill = st.fill; cell.font = st.font; nums.push(pct);
      }
    });
    const ac = row.getCell(hsAvgCol); ac.border = E_BDR_THIN; ac.alignment = { vertical: "middle", horizontal: "center" };
    if (nums.length > 0) {
      const avg = Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10;
      ac.value = { formula: `AVERAGE(B${rNum}:${lastInvColL}${rNum})`, result: avg }; ac.numFmt = '0.0"%"'; ac.fill = _eFill(EC.canvasSoft); ac.font = _eFont(10, { bold: true, color: EC.navyDeep });
    } else { ac.value = "—"; ac.fill = _eFill(EC.slateLight); ac.font = _eFont(10, { color: EC.inkFaint }); }
  });
  wsHs.views = [{ state: "frozen", xSplit: 1, ySplit: 10 }];
  _eApplyPrint(wsHs, "6:10");

  // ═══════════════════════════════════════════════════════════════════════════
  // SHEET 4: PMS COMPLIANCE
  // ═══════════════════════════════════════════════════════════════════════════
  const pmsCols = 2 + invCount; const pmsPctCol = pmsCols;
  const wsPms = wb.addWorksheet("PMS Compliance", { properties: { tabColor: { argb: "FF1E6050" } } });
  wsPms.getColumn(1).width = 14.5;
  _eWriteSheetBanner(wsPms, pmsCols, `${plantName} — PREVENTIVE MAINTENANCE SERVICE (PMS) COMPLIANCE`, "Newest period at top  |  Quarterly (Q1–Q4), Annual Shutdown (AS), and Unscheduled Shutdown (US)");
  _eWriteLegendBar(wsPms, 4, [
    { label: "PMS Completed (YYYY-MM-DD)", span: 4, fill: _eFill(EC.greenRich), font: _eFont(9, { bold: true, color: EC.greenDeep }), borderColor: EC.greenBdr },
    { label: "N/A (OOS) = Out of Service", span: 4, fill: _eFill(EC.oosFill),   font: _eFont(9, { bold: true, color: EC.inkSecond }), borderColor: EC.borderDark },
    { label: "Blank = Open / Not Scheduled", span: 4, fill: _eFill(EC.white),   font: _eFont(9, { color: EC.inkMuted }), borderColor: EC.borderMed },
    { label: "Fleet % = Completed / Operating Fleet", span: 5, fill: _eFill(EC.slateLight), font: _eFont(9, { bold: true, color: EC.navyMid }), borderColor: EC.borderDark },
  ], pmsCols);
  wsPms.getRow(5).height = 7;

  const pmsStart = 9; const pmsEnd = pmsStart + pmsRows.length - 1;
  const rPmsTot = wsPms.getRow(6); rPmsTot.height = 21;
  rPmsTot.getCell(1).value = "Total PMS"; rPmsTot.getCell(1).fill = _eFill(EC.slateGroup); rPmsTot.getCell(1).font = _eFont(10, { bold: true, color: EC.navyDeep }); rPmsTot.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; rPmsTot.getCell(1).border = E_BDR_THIN;
  invNumbers.forEach((n, idx) => {
    const colL = _colLetter(2 + idx); const c = rPmsTot.getCell(2 + idx);
    c.value = pmsRows.length > 0 ? { formula: `COUNTIF(${colL}${pmsStart}:${colL}${pmsEnd},"20*")`, result: pmsCountByInv[n] || 0 } : 0;
    c.numFmt = "#,##0"; c.fill = _eFill(EC.slateLight); c.font = _eFont(10, { bold: true, color: EC.navyDeep }); c.alignment = { vertical: "middle", horizontal: "center" }; c.border = E_BDR_THIN;
  });
  const cPmsSum = rPmsTot.getCell(pmsPctCol); cPmsSum.value = { formula: `SUM(B6:${lastInvColL}6)`, result: totalPmsFleet }; cPmsSum.numFmt = "#,##0"; cPmsSum.fill = _eFill(EC.navyDeep); cPmsSum.font = _eFont(10, { bold: true, color: EC.white }); cPmsSum.alignment = { vertical: "middle", horizontal: "center" }; cPmsSum.border = E_BDR_THIN;

  const rPmsLast = wsPms.getRow(7); rPmsLast.height = 21;
  rPmsLast.getCell(1).value = "Latest PMS"; rPmsLast.getCell(1).fill = _eFill(EC.slateLight); rPmsLast.getCell(1).font = _eFont(10, { bold: true, color: EC.greenDeep }); rPmsLast.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; rPmsLast.getCell(1).border = E_BDR_THIN;
  invNumbers.forEach((n, idx) => {
    const dStr = latestPmsByInv[n] || "—"; const c = rPmsLast.getCell(2 + idx);
    c.value = dStr; c.fill = _eFill(EC.canvasSoft); c.font = _eFont(10, { bold: dStr !== "—", color: dStr !== "—" ? EC.greenDeep : EC.inkFaint }); c.alignment = { vertical: "middle", horizontal: "center" }; c.border = E_BDR_THIN;
  });
  const latestFleetPms = Object.values(latestPmsByInv).filter(Boolean).sort().pop() || "—";
  rPmsLast.getCell(pmsPctCol).value = latestFleetPms; rPmsLast.getCell(pmsPctCol).fill = _eFill(EC.greenTint); rPmsLast.getCell(pmsPctCol).font = _eFont(10, { bold: true, color: EC.greenDeep }); rPmsLast.getCell(pmsPctCol).alignment = { vertical: "middle", horizontal: "center" }; rPmsLast.getCell(pmsPctCol).border = E_BDR_THIN;

  _eWriteInvHeaders(wsPms, 8, "Period", invNumbers, 12.8, { label: "Fleet %", width: 12.0 });
  pmsRows.forEach((pr, rIdx) => {
    const rNum = pmsStart + rIdx; const row = wsPms.getRow(rNum); row.height = 22;
    row.getCell(1).value = _eSafeText(pr.period); row.getCell(1).fill = _eFill(EC.slateGroup); row.getCell(1).font = _eFont(10, { bold: true, color: EC.navyDeep }); row.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; row.getCell(1).border = E_BDR_THIN;
    let done = 0; let oosRow = 0;
    invNumbers.forEach((n, cIdx) => {
      const cell = row.getCell(2 + cIdx); cell.border = E_BDR_SOFT; cell.alignment = { vertical: "middle", horizontal: "center" };
      const dStr = pr?.datesByInv?.[n] || ""; const invObj = invByNum.get(n);
      const oosSince = invObj?.future_proofing?.is_out_of_service ? invObj.future_proofing.out_of_service_since : null;
      if (dStr) { done++; cell.value = dStr; cell.fill = _eFill(EC.greenTint); cell.font = _eFont(10, { bold: false, color: EC.greenDeep }); cell.border = _eBox("FF86EFAC"); }
      else if (oosSince && _eIsPeriodAfterDate(pr.period, oosSince)) { oosRow++; cell.value = "N/A (OOS)"; cell.fill = _eFill(EC.oosFill); cell.font = _eFont(10, { bold: false, color: EC.inkSecond }); cell.border = E_BDR_THIN; }
      else { cell.value = ""; cell.fill = rIdx % 2 === 1 ? _eFill(EC.canvasSoft) : _eFill(EC.white); cell.font = _eFont(10, { color: EC.inkMuted }); }
    });
    const denom = Math.max(1, invCount - oosRow); const pct = Math.round((done / denom) * 1000) / 1000;
    const fc = row.getCell(pmsPctCol);
    fc.value = { formula: `COUNTIF(B${rNum}:${lastInvColL}${rNum},"20*")/MAX(1,${invCount}-COUNTIF(B${rNum}:${lastInvColL}${rNum},"DECOMM")-COUNTIF(B${rNum}:${lastInvColL}${rNum},"N/A*"))`, result: pct };
    fc.numFmt = "0%"; fc.fill = done === denom ? _eFill(EC.greenBadge) : _eFill(EC.slateLight); fc.font = _eFont(10, { bold: true, color: done === denom ? EC.white : EC.inkSecond }); fc.alignment = { vertical: "middle", horizontal: "center" }; fc.border = E_BDR_THIN;
  });
  wsPms.views = [{ state: "frozen", xSplit: 1, ySplit: 8 }];
  _eApplyPrint(wsPms, "6:8");

  // ═══════════════════════════════════════════════════════════════════════════
  // SHEET 5: CMS & SPARE PARTS (Usage Only — No Synthetic Incident Rows)
  // ═══════════════════════════════════════════════════════════════════════════
  const cmsCols = 1 + invCount;
  const wsCms = wb.addWorksheet("CMS & Spare Parts", { properties: { tabColor: { argb: "FFB45309" } } });
  wsCms.getColumn(1).width = 14.5;
  _eWriteSheetBanner(wsCms, cmsCols, `${plantName} — CMS & SPARE PARTS USAGE`, "Newest activity date at top  |  Recorded spare part replacements and Power Block installations only");
  _eWriteLegendBar(wsCms, 4, [
    { label: "Spare Part / CMS Replacement", span: 3, fill: _eFill(EC.amberTint), font: _eFont(9, { bold: true, color: EC.amberDeep }), borderColor: EC.amberBdr },
    { label: "New Power Block Install",      span: 3, fill: _eFill(EC.greenRich), font: _eFont(9, { bold: true, color: EC.greenDeep }), borderColor: EC.greenBdr },
    { label: "— = No Activity on Date",      span: 3, fill: _eFill(EC.canvasSoft),font: _eFont(9, { color: EC.inkMuted }), borderColor: EC.borderMed },
  ], cmsCols);
  wsCms.getRow(5).height = 7;

  const rCmsTot = wsCms.getRow(6); rCmsTot.height = 22;
  rCmsTot.getCell(1).value = "Total CMS"; rCmsTot.getCell(1).fill = _eFill(EC.slateGroup); rCmsTot.getCell(1).font = _eFont(10, { bold: true, color: EC.navyDeep }); rCmsTot.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; rCmsTot.getCell(1).border = _eBox(EC.borderDark);
  invNumbers.forEach((n, idx) => {
    const cnt = cmsCountByInv[n] || 0; const c = rCmsTot.getCell(2 + idx);
    c.value = cnt; c.numFmt = "#,##0"; c.fill = cnt >= 6 ? _eFill(EC.amberRich) : (cnt >= 3 ? _eFill(EC.amberTint) : _eFill(EC.slateLight));
    c.font = _eFont(10, { bold: true, color: cnt >= 6 ? EC.amberDeep : (cnt > 0 ? EC.navyDeep : EC.inkMuted) }); c.alignment = { vertical: "middle", horizontal: "center" }; c.border = E_BDR_THIN;
  });

  const rCmsLast = wsCms.getRow(7); rCmsLast.height = 21;
  rCmsLast.getCell(1).value = "Latest CMS"; rCmsLast.getCell(1).fill = _eFill(EC.slateLight); rCmsLast.getCell(1).font = _eFont(10, { bold: true, color: EC.amberDeep }); rCmsLast.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; rCmsLast.getCell(1).border = E_BDR_THIN;
  invNumbers.forEach((n, idx) => {
    const dStr = latestCmsByInv[n] || "—"; const c = rCmsLast.getCell(2 + idx);
    c.value = dStr; c.fill = _eFill(EC.canvasSoft); c.font = _eFont(10, { bold: dStr !== "—", color: dStr !== "—" ? EC.amberDeep : EC.inkFaint }); c.alignment = { vertical: "middle", horizontal: "center" }; c.border = E_BDR_THIN;
  });

  const CMS_W = 46;
  _eWriteInvHeaders(wsCms, 8, "Date", invNumbers, CMS_W);
  cmsDates.forEach((dStr, rIdx) => {
    const row = wsCms.getRow(9 + rIdx); const zebraFill = rIdx % 2 === 1 ? _eFill(EC.slateLight) : _eFill(EC.white);
    row.getCell(1).value = dStr; row.getCell(1).fill = _eFill(EC.slateGroup); row.getCell(1).font = _eFont(10, { bold: true, color: EC.navyDeep }); row.getCell(1).alignment = { vertical: "top", horizontal: "center" }; row.getCell(1).border = E_BDR_THIN;
    const specs = [];
    invNumbers.forEach((n, cIdx) => {
      const cell = row.getCell(2 + cIdx); const raw = String(cmsCells[dStr]?.[n] || "").trim();
      if (!raw) { cell.value = "—"; cell.fill = zebraFill; cell.font = _eFont(10, { color: EC.borderDark }); cell.alignment = { vertical: "middle", horizontal: "center" }; cell.border = E_BDR_SOFT; return; }
      const txt = _eFormatBullets(raw);
      const isNewPb = /new power block|power block.*new/i.test(txt);
      cell.value = _eSafeText(txt);
      cell.fill = isNewPb ? _eFill(EC.greenRich) : _eFill(EC.amberTint);
      cell.border = isNewPb ? _eBox(EC.greenBdr) : _eBox(EC.amberBdr);
      cell.font = _eFont(10, { bold: isNewPb, color: isNewPb ? EC.greenDeep : EC.inkPrimary });
      cell.alignment = { vertical: "top", horizontal: "left", wrapText: true };
      specs.push({ text: txt, colW: CMS_W - 1, fontSize: 10, bold: isNewPb });
    });
    row.height = _eCalcRowHeight(specs, { minHeight: 22, maxHeight: 280, lineHeight: 14.2, pad: 7 });
  });
  wsCms.views = [{ state: "frozen", xSplit: 1, ySplit: 8 }];
  _eApplyPrint(wsCms, "6:8");

  // ═══════════════════════════════════════════════════════════════════════════
  // SHEET 6: CRITICAL ALARMS TREND (90-Day Range: Prior 75d vs. Last 15d)
  // ═══════════════════════════════════════════════════════════════════════════
  const critTrendData = ee.critical_alarms_trend || {};
  const critEpisodes = Array.isArray(critTrendData.episodes) ? critTrendData.episodes : [];
  const critResets = Array.isArray(critTrendData.resets) ? critTrendData.resets : [];

  // Build continuous month list from earliest confirmed episode month through report month
  const _ymRange = (startYm, endYm) => {
    const out = [];
    if (!startYm || !endYm || startYm > endYm) return [endYm || dataAsOfDate.slice(0, 7)];
    let [y, m] = startYm.split("-").map(Number);
    const [ey, em] = endYm.split("-").map(Number);
    while (y < ey || (y === ey && m <= em)) {
      out.push(`${y}-${String(m).padStart(2, "0")}`);
      m++;
      if (m > 12) { m = 1; y++; }
    }
    return out;
  };
  const _fmtShortMonth = (ym, isCurrentMtd) => {
    const [y, m] = String(ym).split("-").map(Number);
    const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const lbl = `${names[(m || 1) - 1]} ${String(y || "").slice(-2)}`;
    return isCurrentMtd ? `${lbl}*` : lbl;
  };

  const reportMonth = dataAsOfDate.slice(0, 7);
  const firstEpMonth = critEpisodes.length > 0 ? critEpisodes[0].month : reportMonth;
  const trendMonths = _ymRange(firstEpMonth, reportMonth);
  const M_CNT = trendMonths.length;
  const DAY_MS = 86_400_000;

  // Map reset notes (e.g. INV 27 air filter baseline reset) strictly from recorded resets
  const fullResetByInv = new Map();
  for (const r of critResets) {
    if (String(r.subsystem || "") === "all" && Number(r.slave || 0) === 0) {
      const n = Number(r.inverter);
      const d = _fmtManilaDate(Number(r.performed_at_ms || 0));
      fullResetByInv.set(n, { date: d, action: String(r.action_type || "Baseline Reset") });
    }
  }

  // Per-inverter confirmed critical fault aggregation
  const invTrendRows = invNumbers.map((n) => {
    const invObj = invByNum.get(n);
    const isOos = Boolean(invObj?.future_proofing?.is_out_of_service) || invObj?.tier === "offline" || invObj?.tier === "decommissioned";
    const eps = critEpisodes.filter((e) => Number(e.inverter) === n);
    const byMonth = {};
    for (const ym of trendMonths) byMonth[ym] = 0;
    const byCode = {};
    let prior75 = 0; let last15 = 0; let prior30 = 0; let last30 = 0;
    let lastTs = null; let lastDate = "—";
    for (const e of eps) {
      if (byMonth[e.month] != null) byMonth[e.month]++;
      const age = dataCutoffMs - Number(e.ts || 0);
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
    const prior15Rate = prior75 / 5; // 75d = 5 × 15d baseline pace
    const daysQuiet = lastTs != null ? Math.max(0, Math.round((dataCutoffMs - lastTs) / DAY_MS)) : null;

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
      tierKey: String(invObj?.tier_label || invObj?.tier || "healthy").toLowerCase(),
      isOos,
      byMonth,
      total,
      prior75,
      last15,
      total90,
      prior15Rate,
      prior30,
      last30,
      lastDate,
      daysQuiet,
      verdict,
      sortRank,
      faultSummary,
    };
  });

  // Sort by Trend Priority: Worsening ↑ -> Recurring -> Isolated -> Improving ↓ (highest Prior 75d drop first) -> Resolved (highest total first) -> Clean -> OOS
  invTrendRows.sort((a, b) => {
    if (a.sortRank !== b.sortRank) return a.sortRank - b.sortRank;
    if (a.sortRank === 1 || a.sortRank === 2 || a.sortRank === 3) return (b.last15 - a.last15) || (b.prior75 - a.prior75) || (b.total - a.total);
    if (a.sortRank === 4) return (b.prior75 - a.prior75) || (b.total - a.total) || (a.inverter - b.inverter);
    if (a.sortRank === 5) return (b.total - a.total) || (a.inverter - b.inverter);
    return a.inverter - b.inverter;
  });

  const trFleetTotal = invTrendRows.reduce((a, r) => a + r.total, 0);
  const trFleetPrior75 = invTrendRows.reduce((a, r) => a + r.prior75, 0);
  const trFleetLast15 = invTrendRows.reduce((a, r) => a + r.last15, 0);
  const trFleetTotal90 = trFleetPrior75 + trFleetLast15;
  const trFleetPrior15Pace = Math.round((trFleetPrior75 / 5) * 10) / 10;
  const trFleetPacePct = trFleetPrior15Pace > 0
    ? Math.round(((trFleetLast15 - trFleetPrior15Pace) / trFleetPrior15Pace) * 100)
    : (trFleetLast15 > 0 ? 100 : 0);
  const trFleetPrior30 = invTrendRows.reduce((a, r) => a + r.prior30, 0);
  const trFleetLast30 = invTrendRows.reduce((a, r) => a + r.last30, 0);
  const trFleetPct30 = trFleetPrior30 > 0 ? Math.round(((trFleetLast30 - trFleetPrior30) / trFleetPrior30) * 100) : 0;
  const trFleetByMonth = {};
  for (const ym of trendMonths) trFleetByMonth[ym] = invTrendRows.reduce((a, r) => a + (r.byMonth[ym] || 0), 0);

  const trWorseningCnt = invTrendRows.filter((r) => r.sortRank === 1).length;
  const trRecurringCnt = invTrendRows.filter((r) => r.sortRank === 2).length;
  const trImprovingCnt = invTrendRows.filter((r) => r.sortRank === 4).length;
  const trResolvedCnt = invTrendRows.filter((r) => r.sortRank === 5).length;
  const trCleanCnt = invTrendRows.filter((r) => r.sortRank === 6).length;

  // Section 2: Per-Fault-Mode monthly trend (all confirmed fault types present)
  const faultSpecsMap = new Map();
  for (const e of critEpisodes) {
    const key = `${e.hex}|${e.label}`;
    if (!faultSpecsMap.has(key)) {
      const mObj = {};
      for (const ym of trendMonths) mObj[ym] = 0;
      faultSpecsMap.set(key, { hex: e.hex, label: e.label, byMonth: mObj, total: 0, prior75: 0, last15: 0, lastTs: null, lastDate: "—", byInv: {} });
    }
    const st = faultSpecsMap.get(key);
    if (st.byMonth[e.month] != null) st.byMonth[e.month]++;
    st.total++;
    const age = dataCutoffMs - Number(e.ts || 0);
    if (age <= 15 * DAY_MS) st.last15++;
    else if (age <= 90 * DAY_MS) st.prior75++;
    if (st.lastTs == null || e.ts > st.lastTs) { st.lastTs = e.ts; st.lastDate = e.date; }
    st.byInv[e.inverter] = (st.byInv[e.inverter] || 0) + 1;
  }
  const faultModeRows = [...faultSpecsMap.values()].map((ft) => {
    const total90 = ft.prior75 + ft.last15;
    const prior15Rate = ft.prior75 / 5;
    const daysQuiet = ft.lastTs != null ? Math.max(0, Math.round((dataCutoffMs - ft.lastTs) / DAY_MS)) : null;
    let verdict = "Quiet / Resolved";
    if (ft.last15 >= 2 && ft.last15 > prior15Rate) verdict = "Worsening ↑";
    else if (ft.last15 >= 2) verdict = "Recurring →";
    else if (ft.last15 === 1 && ft.prior75 === 0) verdict = "Isolated";
    else if (ft.prior75 > 0 && ft.last15 < prior15Rate) verdict = "Improving ↓";
    const topUnits = Object.entries(ft.byInv)
      .sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]))
      .slice(0, 5)
      .map(([invK, cnt]) => `INV ${String(invK).padStart(2, "0")} (×${cnt})`)
      .join(", ");
    const moreUnits = Object.keys(ft.byInv).length > 5 ? ` +${Object.keys(ft.byInv).length - 5} more` : "";
    return { ...ft, total90, prior15Rate, daysQuiet, verdict, unitsText: `${topUnits}${moreUnits}` };
  }).sort((a, b) => (b.last15 - a.last15) || (b.prior75 - a.prior75) || (b.total - a.total));

  const trCols = 12 + M_CNT; // 19 cols for 7 months (A..S)
  const colMonStart = 4;                  // D
  const colMonEnd = 3 + M_CNT;            // J
  const colTot = 4 + M_CNT;               // K
  const colPrior75 = 5 + M_CNT;           // L
  const colLast15 = 6 + M_CNT;            // M
  const colTot90 = 7 + M_CNT;             // N
  const colLast30 = 8 + M_CNT;            // O
  const colLastDate = 9 + M_CNT;          // P
  const colDaysQ = 10 + M_CNT;            // Q
  const colVerdict = 11 + M_CNT;          // R
  const colFaultSum = 12 + M_CNT;         // S

  const wsTr = wb.addWorksheet("Critical Alarms Trend", {
    properties: { tabColor: { argb: "FFC2410C" } },
    views: [{ showGridLines: false }],
  });

  // Column widths aligned cleanly for BOTH Section 1 (per-inverter) & Section 2 (per-fault-mode)
  const trWidths = [7.5, 11.0, 17.5];
  for (let i = 0; i < M_CNT; i++) trWidths.push(i === M_CNT - 1 ? 10.2 : 9.8);
  trWidths.push(9.5, 10.5, 10.5, 10.5, 10.0, 12.5, 11.5, 20.5, 62.0);
  trWidths.forEach((w, idx) => { wsTr.getColumn(idx + 1).width = w; });

  // Banner
  _eWriteSheetBanner(
    wsTr, trCols,
    `${plantName} — INVERTER CRITICAL ALARMS TREND ANALYSIS`,
    `Confirmed Critical Inverter Faults (${trFleetTotal} Total)  |  Period: ${_eFmtMonthYear(`${trendMonths[0]}-01`)} – ${_eFmtMonthYear(`${trendMonths[M_CNT - 1]}-01`)}  |  90-Day Trend Split: Prior 75d vs. Last 15d`
  );
  wsTr.getRow(3).height = 7;

  const TR_HEADER_ROW = 26;
  const TR_DATA_START = 27;
  const TR_DATA_END = TR_DATA_START + invTrendRows.length - 1;
  const TR_TOTAL_ROW = TR_DATA_END + 1;
  const colMonStartL = _colLetter(colMonStart);
  const colMonEndL = _colLetter(colMonEnd);
  const colTotL = _colLetter(colTot);
  const colPrior75L = _colLetter(colPrior75);
  const colLast15L = _colLetter(colLast15);
  const colTot90L = _colLetter(colTot90);
  const colLast30L = _colLetter(colLast30);
  const colVerdictL = _colLetter(colVerdict);

  // 6 Formula-Linked KPI Cards (Rows 4–6) — balanced 3-way split across cols 4..colLast30 so no card clips
  const midSpan = colLast30 - 4 + 1;
  const c2End = 4 + Math.max(1, Math.floor(midSpan / 3)) - 1;
  const c3Start = c2End + 1;
  const c3End = c3Start + Math.max(1, Math.floor((colLast30 - c3Start + 1) / 2)) - 1;
  const c4Start = c3End + 1;
  const trCards = [
    {
      c1: 1, c2: 3, accent: EC.redBadge, label: "CONFIRMED CRITICAL FAULTS",
      val: { formula: `${colTotL}${TR_TOTAL_ROW}`, result: trFleetTotal },
      numFmt: "#,##0", valColor: EC.redDeep, sub: "Matches Fleet Scorecard & Alarms Tab",
    },
    {
      c1: 4, c2: c2End, accent: trFleetPacePct <= 0 ? EC.greenBadge : EC.redBadge, label: "LAST 15 DAYS",
      val: { formula: `${colLast15L}${TR_TOTAL_ROW}`, result: trFleetLast15 },
      numFmt: "#,##0", valColor: trFleetPacePct <= 0 ? EC.greenDeep : EC.redDeep,
      sub: `vs. ${trFleetPrior75} Prior 75d (${trFleetPrior15Pace}/15d avg) · ${trFleetPacePct > 0 ? "+" : ""}${trFleetPacePct}%`,
    },
    {
      c1: c3Start, c2: c3End, accent: trFleetLast30 <= trFleetPrior30 ? EC.greenBadge : EC.orangeBadge, label: "LAST 30 DAYS",
      val: { formula: `${colLast30L}${TR_TOTAL_ROW}`, result: trFleetLast30 },
      numFmt: "#,##0", valColor: trFleetLast30 <= 3 ? EC.greenDeep : EC.orangeDeep,
      sub: `vs. ${trFleetPrior30} Prior 30d  ·  ${trFleetPct30 > 0 ? "+" : ""}${trFleetPct30}% Trend`,
    },
    {
      c1: c4Start, c2: colLast30, accent: EC.orangeBadge, label: "WORSENING / RECURRING",
      val: {
        formula: `COUNTIF(${colVerdictL}${TR_DATA_START}:${colVerdictL}${TR_DATA_END},"Worsening*")+COUNTIF(${colVerdictL}${TR_DATA_START}:${colVerdictL}${TR_DATA_END},"Recurring*")`,
        result: trWorseningCnt + trRecurringCnt,
      },
      numFmt: '#,##0" Units"', valColor: (trWorseningCnt + trRecurringCnt) > 0 ? EC.redDeep : EC.greenDeep,
      sub: `${trWorseningCnt} Worsening ↑  ·  ${trRecurringCnt} Recurring →`,
    },
    {
      c1: colLastDate, c2: colVerdict, accent: EC.greenBadge, label: "IMPROVING / RESOLVED",
      val: {
        formula: `COUNTIF(${colVerdictL}${TR_DATA_START}:${colVerdictL}${TR_DATA_END},"Improving*")+COUNTIF(${colVerdictL}${TR_DATA_START}:${colVerdictL}${TR_DATA_END},"Resolved*")`,
        result: trImprovingCnt + trResolvedCnt,
      },
      numFmt: '#,##0" Units"', valColor: EC.greenDeep,
      sub: `${trImprovingCnt} Improving ↓ (15d)  ·  ${trResolvedCnt} Quiet >90d`,
    },
    {
      c1: colFaultSum, c2: colFaultSum, accent: EC.tealDeep, label: "CLEAN (0 CRITICAL FAULTS)",
      val: {
        formula: `COUNTIF(${colVerdictL}${TR_DATA_START}:${colVerdictL}${TR_DATA_END},"Clean*")`,
        result: trCleanCnt,
      },
      numFmt: '#,##0" Units"', valColor: EC.tealDeep,
      sub: `Zero Confirmed Faults${oosCount > 0 ? `  ·  ${oosCount} OOS${oosLabel}` : ""}`,
    },
  ];
  wsTr.getRow(4).height = 20; wsTr.getRow(5).height = 27; wsTr.getRow(6).height = 24;
  for (const card of trCards) {
    if (card.c2 > card.c1) {
      wsTr.mergeCells(4, card.c1, 4, card.c2);
      wsTr.mergeCells(5, card.c1, 5, card.c2);
      wsTr.mergeCells(6, card.c1, 6, card.c2);
    }
    for (let r = 4; r <= 6; r++) {
      for (let col = card.c1; col <= card.c2; col++) {
        const cell = wsTr.getRow(r).getCell(col);
        cell.fill = _eFill(EC.white);
        cell.border = {
          top:    r === 4 ? { style: "thick", color: { argb: card.accent } } : undefined,
          bottom: r === 6 ? { style: "thin", color: { argb: EC.borderMed } } : undefined,
          left:   col === card.c1 ? { style: "thin", color: { argb: EC.borderMed } } : undefined,
          right:  col === card.c2 ? { style: "thin", color: { argb: EC.borderMed } } : undefined,
        };
      }
    }
    wsTr.getRow(4).getCell(card.c1).value = card.label; wsTr.getRow(4).getCell(card.c1).font = _eFont(9, { bold: true, color: EC.inkSecond }); wsTr.getRow(4).getCell(card.c1).alignment = { vertical: "bottom", horizontal: "center", wrapText: true };
    wsTr.getRow(5).getCell(card.c1).value = card.val; wsTr.getRow(5).getCell(card.c1).font = _eFont(16, { bold: true, color: card.valColor }); wsTr.getRow(5).getCell(card.c1).alignment = { vertical: "middle", horizontal: "center" };
    if (card.numFmt) wsTr.getRow(5).getCell(card.c1).numFmt = card.numFmt;
    wsTr.getRow(6).getCell(card.c1).value = card.sub; wsTr.getRow(6).getCell(card.c1).font = _eFont(9, { color: EC.inkMuted }); wsTr.getRow(6).getCell(card.c1).alignment = { vertical: "top", horizontal: "center", wrapText: true };
  }

  // Chart canvas rows (Rows 8..22)
  wsTr.getRow(7).height = 7;
  for (let r = 8; r <= 22; r++) wsTr.getRow(r).height = 15.5;
  wsTr.getRow(23).height = 8;

  // Section 1 Title Bar (Row 24)
  wsTr.mergeCells(24, 1, 24, colLast30);
  wsTr.mergeCells(24, colLastDate, 24, trCols);
  const trS1 = wsTr.getRow(24); trS1.height = 22;
  for (let c = 1; c <= trCols; c++) trS1.getCell(c).border = { bottom: { style: "medium", color: { argb: EC.navyDeep } } };
  trS1.getCell(1).value = `1. PER-INVERTER MONTHLY CRITICAL ALARMS & 90-DAY TREND (PRIOR 75d vs. LAST 15d)`;
  trS1.getCell(1).font = _eFont(10, { bold: true, color: EC.navyDeep }); trS1.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
  trS1.getCell(colLastDate).value = "Sorted by Trend Priority: Worsening ↑ First, then Improving ↓ & Clean";
  trS1.getCell(colLastDate).font = _eFont(9, { italic: true, color: EC.inkMuted }); trS1.getCell(colLastDate).alignment = { vertical: "middle", horizontal: "right" };

  // Legend Strip (Row 25)
  _eWriteLegendBar(wsTr, 25, [
    { label: "Worsening ↑ (More Recent)",       span: 3, fill: _eFill(EC.redRich),    font: _eFont(9, { bold: true, color: EC.redDeep }),    borderColor: EC.redBdr },
    { label: "Recurring → (Unchanged)",         span: 3, fill: _eFill(EC.orangeRich), font: _eFont(9, { bold: true, color: EC.orangeDeep }), borderColor: EC.orangeBdr },
    { label: "Isolated (1 Recent)",             span: 3, fill: _eFill(EC.amberRich),  font: _eFont(9, { bold: true, color: EC.amberDeep }),  borderColor: EC.amberBdr },
    { label: "Improving ↓ (Fewer Recent)",      span: 3, fill: _eFill(EC.greenRich),  font: _eFont(9, { bold: true, color: EC.greenDeep }),  borderColor: EC.greenBdr },
    { label: "Resolved / Clean (0 Recent)",     span: 3, fill: _eFill(EC.greenSoft),  font: _eFont(9, { bold: true, color: EC.greenDeep }),  borderColor: EC.greenBdr },
    { label: "Monthly Heat: 1–2 Amber · 3–5 Orange · 6+ Red", span: 3, fill: _eFill(EC.slateLight), font: _eFont(9, { color: EC.inkSecond }), borderColor: EC.borderMed },
  ], trCols);

  // Column Headers (Row 26)
  const trHeaders = [
    "#", "Inverter", "Status",
    ...trendMonths.map((ym, i) => _fmtShortMonth(ym, i === M_CNT - 1)),
    "Total", "Prior 75d", "Last 15d", "90d Total", "Last 30d", "Last Fault", "Days Quiet", "Trend Direction", "Confirmed Fault Breakdown (Post-Reset)",
  ];
  const rTrH = wsTr.getRow(TR_HEADER_ROW); rTrH.height = 26;
  trHeaders.forEach((h, idx) => {
    const c = rTrH.getCell(idx + 1);
    c.value = h;
    c.fill = _eFill(EC.navyDeep);
    c.font = _eFont(10, { bold: true, color: EC.white });
    c.alignment = { vertical: "middle", horizontal: idx === trHeaders.length - 1 ? "left" : "center", wrapText: true, ...(idx === trHeaders.length - 1 ? { indent: 1 } : {}) };
    c.border = E_BDR_THIN;
  });

  const _heatFaultStyle = (v) => {
    if (v >= 6) return { fill: _eFill(EC.redRich), font: _eFont(10, { bold: false, color: EC.redDeep }), border: _eBox(EC.redBdr) };
    if (v >= 3) return { fill: _eFill(EC.orangeRich), font: _eFont(10, { bold: false, color: EC.orangeDeep }), border: _eBox(EC.orangeBdr) };
    if (v >= 1) return { fill: _eFill(EC.amberRich), font: _eFont(10, { bold: false, color: EC.amberDeep }), border: _eBox(EC.amberBdr) };
    return null;
  };
  const _verdictStyle = (v) => {
    if (/^Worsening/i.test(v)) return { fill: _eFill(EC.redBadge), font: _eFont(10, { bold: true, color: EC.white }) };
    if (/^Recurring/i.test(v)) return { fill: _eFill(EC.orangeRich), font: _eFont(10, { bold: true, color: EC.orangeDeep }) };
    if (/^Isolated/i.test(v)) return { fill: _eFill(EC.amberRich), font: _eFont(10, { bold: true, color: EC.amberDeep }) };
    if (/^Improving/i.test(v)) return { fill: _eFill(EC.greenBadge), font: _eFont(10, { bold: true, color: EC.white }) };
    if (/^Resolved/i.test(v)) return { fill: _eFill(EC.greenTint), font: _eFont(10, { bold: true, color: EC.greenDeep }) };
    if (/^Clean/i.test(v)) return { fill: _eFill(EC.greenSoft), font: _eFont(10, { color: EC.greenDeep }) };
    return { fill: _eFill(EC.oosFill), font: _eFont(10, { bold: true, color: EC.inkSecond }) };
  };

  // Section 1 Data Rows (All 27 Inverters)
  invTrendRows.forEach((rec, idx) => {
    const rNum = TR_DATA_START + idx;
    const row = wsTr.getRow(rNum);
    const baseFill = rec.isOos ? _eFill(EC.oosFill) : (idx % 2 === 1 ? _eFill(EC.canvasSoft) : _eFill(EC.white));
    for (let c = 1; c <= trCols; c++) {
      row.getCell(c).fill = baseFill;
      row.getCell(c).border = E_BDR_SOFT;
      row.getCell(c).alignment = { vertical: "middle", horizontal: "center" };
    }
    row.getCell(1).value = idx + 1; row.getCell(1).font = _eFont(10, { bold: true, color: EC.inkMuted });
    row.getCell(2).value = rec.label; row.getCell(2).font = _eFont(10, { bold: true, color: EC.navyDeep });

    const tSt = E_TIER_STYLE[rec.tierKey] || E_TIER_STYLE.offline;
    row.getCell(3).value = rec.status; row.getCell(3).fill = tSt.fill; row.getCell(3).font = _eFont(10, { bold: true, color: tSt.font.color.argb });

    trendMonths.forEach((ym, mIdx) => {
      const cnt = rec.byMonth[ym] || 0;
      const c = row.getCell(colMonStart + mIdx);
      if (rec.isOos) { c.value = "OFF"; c.font = _eFont(10, { color: EC.inkFaint }); }
      else if (cnt > 0) {
        const hs = _heatFaultStyle(cnt);
        c.value = cnt; c.numFmt = "#,##0"; c.fill = hs.fill; c.font = hs.font; c.border = hs.border;
      } else {
        c.value = 0; c.numFmt = '0;0;"—"'; c.font = _eFont(10, { color: EC.borderDark });
      }
    });

    const cTot = row.getCell(colTot);
    cTot.value = rec.isOos ? 0 : { formula: `SUM(${colMonStartL}${rNum}:${colMonEndL}${rNum})`, result: rec.total };
    cTot.numFmt = "#,##0";
    cTot.fill = rec.total >= 10 ? _eFill(EC.redTint) : (rec.total > 0 ? _eFill(EC.slateLight) : baseFill);
    cTot.font = _eFont(10, { bold: false, color: rec.total >= 10 ? EC.redDeep : (rec.total > 0 ? EC.navyDeep : EC.inkMuted) });
    cTot.border = E_BDR_THIN;

    const cP75 = row.getCell(colPrior75);
    cP75.value = rec.prior75; cP75.numFmt = '0;0;"—"';
    cP75.font = _eFont(10, { bold: false, color: rec.prior75 >= 5 ? EC.orangeDeep : (rec.prior75 > 0 ? EC.inkPrimary : EC.borderDark) });

    const cL15 = row.getCell(colLast15);
    cL15.value = rec.last15; cL15.numFmt = '0;0;"—"';
    if (rec.last15 >= 3) { cL15.fill = _eFill(EC.redTint); cL15.font = _eFont(10, { bold: false, color: EC.redDeep }); }
    else if (rec.last15 >= 1) { cL15.fill = _eFill(EC.amberTint); cL15.font = _eFont(10, { bold: false, color: EC.amberDeep }); }
    else { cL15.font = _eFont(10, { color: EC.borderDark }); }

    const cT90 = row.getCell(colTot90);
    cT90.value = { formula: `${colPrior75L}${rNum}+${colLast15L}${rNum}`, result: rec.total90 };
    cT90.numFmt = '0;0;"—"';
    if (rec.total90 >= 10) { cT90.fill = _eFill(EC.redSoft); cT90.font = _eFont(10, { bold: false, color: EC.redDeep }); }
    else if (rec.total90 > 0) { cT90.fill = _eFill(EC.slateLight); cT90.font = _eFont(10, { bold: false, color: EC.navyDeep }); }
    else { cT90.font = _eFont(10, { color: EC.inkFaint }); }
    cT90.border = E_BDR_THIN;

    const cL30 = row.getCell(colLast30);
    cL30.value = rec.last30; cL30.numFmt = '0;0;"—"';
    cL30.font = _eFont(10, { bold: false, color: rec.last30 > 0 ? EC.redDeep : EC.borderDark });

    row.getCell(colLastDate).value = rec.lastDate;
    row.getCell(colLastDate).font = _eFont(10, { color: rec.lastDate !== "—" ? EC.inkSecond : EC.inkFaint });

    const cDq = row.getCell(colDaysQ);
    if (rec.daysQuiet != null) {
      cDq.value = rec.daysQuiet; cDq.numFmt = '#,##0" d"';
      cDq.font = _eFont(10, { bold: false, color: rec.daysQuiet <= 30 ? EC.redDeep : (rec.daysQuiet >= 60 ? EC.greenDeep : EC.amberDeep) });
    } else {
      cDq.value = "—"; cDq.font = _eFont(10, { color: EC.inkFaint });
    }

    const vSt = _verdictStyle(rec.verdict);
    row.getCell(colVerdict).value = rec.verdict;
    row.getCell(colVerdict).fill = vSt.fill;
    row.getCell(colVerdict).font = vSt.font;
    row.getCell(colVerdict).border = E_BDR_THIN;

    const cFs = row.getCell(colFaultSum);
    cFs.value = _eSafeText(rec.faultSummary);
    cFs.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    cFs.font = _eFont(10, { color: rec.total > 0 ? EC.inkPrimary : EC.inkMuted });
    row.height = _eCalcRowHeight([{ text: rec.faultSummary, colW: 60, fontSize: 10 }], { minHeight: 21, maxHeight: 56, lineHeight: 14.0, pad: 5 });
  });

  // Section 1 Fleet Total Row (Row 54)
  const rTrTot = wsTr.getRow(TR_TOTAL_ROW); rTrTot.height = 25;
  for (let c = 1; c <= trCols; c++) {
    rTrTot.getCell(c).fill = _eFill(EC.navyDeep);
    rTrTot.getCell(c).font = _eFont(10, { bold: true, color: EC.white });
    rTrTot.getCell(c).alignment = { vertical: "middle", horizontal: "center" };
    rTrTot.getCell(c).border = { top: { style: "medium", color: { argb: EC.goldRule } }, bottom: { style: "medium", color: { argb: EC.navyDeep } }, left: { style: "thin", color: { argb: EC.navyMid } }, right: { style: "thin", color: { argb: EC.navyMid } } };
  }
  rTrTot.getCell(1).value = "Total";
  rTrTot.getCell(2).value = `Fleet (${invCount})`;
  rTrTot.getCell(3).value = "Monthly Sum";
  trendMonths.forEach((ym, mIdx) => {
    const colL = _colLetter(colMonStart + mIdx);
    const c = rTrTot.getCell(colMonStart + mIdx);
    c.value = { formula: `SUM(${colL}${TR_DATA_START}:${colL}${TR_DATA_END})`, result: trFleetByMonth[ym] || 0 };
    c.numFmt = "#,##0";
  });
  rTrTot.getCell(colTot).value = { formula: `SUM(${colTotL}${TR_DATA_START}:${colTotL}${TR_DATA_END})`, result: trFleetTotal }; rTrTot.getCell(colTot).numFmt = "#,##0"; rTrTot.getCell(colTot).font = _eFont(10, { bold: true, color: EC.goldText });
  rTrTot.getCell(colPrior75).value = { formula: `SUM(${colPrior75L}${TR_DATA_START}:${colPrior75L}${TR_DATA_END})`, result: trFleetPrior75 }; rTrTot.getCell(colPrior75).numFmt = "#,##0";
  rTrTot.getCell(colLast15).value = { formula: `SUM(${colLast15L}${TR_DATA_START}:${colLast15L}${TR_DATA_END})`, result: trFleetLast15 }; rTrTot.getCell(colLast15).numFmt = "#,##0";
  rTrTot.getCell(colTot90).value = { formula: `${colPrior75L}${TR_TOTAL_ROW}+${colLast15L}${TR_TOTAL_ROW}`, result: trFleetTotal90 }; rTrTot.getCell(colTot90).numFmt = "#,##0"; rTrTot.getCell(colTot90).font = _eFont(10, { bold: true, color: EC.goldText });
  rTrTot.getCell(colLast30).value = { formula: `SUM(${colLast30L}${TR_DATA_START}:${colLast30L}${TR_DATA_END})`, result: trFleetLast30 }; rTrTot.getCell(colLast30).numFmt = "#,##0";
  rTrTot.getCell(colLastDate).value = critEpisodes.length > 0 ? critEpisodes[critEpisodes.length - 1].date : "—";
  const fleetQuietDays = critEpisodes.length > 0 ? Math.max(0, Math.round((dataCutoffMs - critEpisodes[critEpisodes.length - 1].ts) / DAY_MS)) : null;
  rTrTot.getCell(colDaysQ).value = fleetQuietDays != null ? fleetQuietDays : "—";
  if (fleetQuietDays != null) rTrTot.getCell(colDaysQ).numFmt = '#,##0" d"';
  rTrTot.getCell(colVerdict).value = trFleetPacePct < 0 ? `Fleet Improving (${trFleetPacePct}%)` : (trFleetPacePct > 0 ? `Fleet Rising (+${trFleetPacePct}%)` : "Stable (0 / 90d)");
  rTrTot.getCell(colVerdict).font = _eFont(10, { bold: true, color: trFleetPacePct <= 0 ? "FF86EFAC" : "FFFCA5A5" });
  rTrTot.getCell(colFaultSum).value = `Worsening: ${trWorseningCnt} · Recurring: ${trRecurringCnt} · Improving: ${trImprovingCnt} · Quiet/Clean: ${trResolvedCnt + trCleanCnt}`;
  rTrTot.getCell(colFaultSum).alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };

  // Section 2: Critical Fault Mode Monthly Trend
  const FT_TITLE_ROW = TR_TOTAL_ROW + 2;
  const FT_HEADER_ROW = FT_TITLE_ROW + 1;
  const FT_DATA_START = FT_HEADER_ROW + 1;
  const FT_DATA_END = FT_DATA_START + Math.max(1, faultModeRows.length) - 1;
  const FT_TOTAL_ROW = FT_DATA_END + 1;

  wsTr.getRow(TR_TOTAL_ROW + 1).height = 10;
  wsTr.mergeCells(FT_TITLE_ROW, 1, FT_TITLE_ROW, colLast30);
  wsTr.mergeCells(FT_TITLE_ROW, colLastDate, FT_TITLE_ROW, trCols);
  const rFtTitle = wsTr.getRow(FT_TITLE_ROW); rFtTitle.height = 22;
  for (let c = 1; c <= trCols; c++) rFtTitle.getCell(c).border = { bottom: { style: "medium", color: { argb: EC.navyDeep } } };
  rFtTitle.getCell(1).value = `2. CRITICAL FAULT MODE MONTHLY TREND (${faultModeRows.length} CONFIRMED INGETEAM FAULT CODES)`;
  rFtTitle.getCell(1).font = _eFont(10, { bold: true, color: EC.navyDeep }); rFtTitle.getCell(1).alignment = { vertical: "middle", horizontal: "left" };
  rFtTitle.getCell(colLastDate).value = "Shows which specific hardware fault modes are rising vs. fading";
  rFtTitle.getCell(colLastDate).font = _eFont(9, { italic: true, color: EC.inkMuted }); rFtTitle.getCell(colLastDate).alignment = { vertical: "middle", horizontal: "right" };

  const rFtH = wsTr.getRow(FT_HEADER_ROW); rFtH.height = 24;
  wsTr.mergeCells(FT_HEADER_ROW, 2, FT_HEADER_ROW, 3);
  const ftHdrPairs = [
    [1, "Code"], [2, "Fault Mode"],
    ...trendMonths.map((ym, i) => [colMonStart + i, _fmtShortMonth(ym, i === M_CNT - 1)]),
    [colTot, "Total"], [colPrior75, "Prior 75d"], [colLast15, "Last 15d"], [colTot90, "90d Total"],
    [colLast30, "Share %"], [colLastDate, "Last Seen"], [colDaysQ, "Days Quiet"], [colVerdict, "Trend Direction"], [colFaultSum, "Primary Affected Inverters"],
  ];
  for (let c = 1; c <= trCols; c++) { rFtH.getCell(c).fill = _eFill(EC.navyMid); rFtH.getCell(c).border = E_BDR_THIN; }
  for (const [colIdx, lbl] of ftHdrPairs) {
    const c = rFtH.getCell(colIdx);
    c.value = lbl;
    c.font = _eFont(10, { bold: true, color: EC.white });
    c.alignment = { vertical: "middle", horizontal: (colIdx === 2 || colIdx === colFaultSum) ? "left" : "center", ...(colIdx === colFaultSum ? { indent: 1 } : {}) };
  }

  faultModeRows.forEach((ft, idx) => {
    const rNum = FT_DATA_START + idx;
    const row = wsTr.getRow(rNum); row.height = 22;
    wsTr.mergeCells(rNum, 2, rNum, 3);
    const zFill = idx % 2 === 1 ? _eFill(EC.canvasSoft) : _eFill(EC.white);
    for (let c = 1; c <= trCols; c++) { row.getCell(c).fill = zFill; row.getCell(c).border = E_BDR_SOFT; row.getCell(c).alignment = { vertical: "middle", horizontal: "center" }; }

    row.getCell(1).value = ft.hex; row.getCell(1).font = _eFont(10, { bold: true, color: EC.redDeep });
    row.getCell(2).value = ft.label; row.getCell(2).font = _eFont(10, { bold: true, color: EC.navyDeep }); row.getCell(2).alignment = { vertical: "middle", horizontal: "left" };

    trendMonths.forEach((ym, mIdx) => {
      const cnt = ft.byMonth[ym] || 0;
      const c = row.getCell(colMonStart + mIdx);
      if (cnt > 0) {
        const hs = _heatFaultStyle(cnt);
        c.value = cnt; c.numFmt = "#,##0"; c.fill = hs.fill; c.font = hs.font; c.border = hs.border;
      } else {
        c.value = 0; c.numFmt = '0;0;"—"'; c.font = _eFont(10, { color: EC.borderDark });
      }
    });

    const cTot = row.getCell(colTot);
    cTot.value = { formula: `SUM(${colMonStartL}${rNum}:${colMonEndL}${rNum})`, result: ft.total };
    cTot.numFmt = "#,##0"; cTot.fill = _eFill(EC.slateLight); cTot.font = _eFont(10, { bold: false, color: EC.navyDeep }); cTot.border = E_BDR_THIN;

    row.getCell(colPrior75).value = ft.prior75; row.getCell(colPrior75).numFmt = '0;0;"—"'; row.getCell(colPrior75).font = _eFont(10, { bold: false, color: ft.prior75 >= 5 ? EC.orangeDeep : (ft.prior75 > 0 ? EC.inkPrimary : EC.borderDark) });
    row.getCell(colLast15).value = ft.last15; row.getCell(colLast15).numFmt = '0;0;"—"'; row.getCell(colLast15).font = _eFont(10, { bold: false, color: ft.last15 >= 3 ? EC.redDeep : (ft.last15 > 0 ? EC.amberDeep : EC.borderDark) });
    if (ft.last15 >= 3) row.getCell(colLast15).fill = _eFill(EC.redTint);

    const cT90 = row.getCell(colTot90);
    cT90.value = { formula: `${colPrior75L}${rNum}+${colLast15L}${rNum}`, result: ft.total90 };
    cT90.numFmt = '0;0;"—"';
    if (ft.total90 >= 10) { cT90.fill = _eFill(EC.redSoft); cT90.font = _eFont(10, { bold: false, color: EC.redDeep }); }
    else if (ft.total90 > 0) { cT90.fill = _eFill(EC.slateLight); cT90.font = _eFont(10, { bold: false, color: EC.navyDeep }); }
    else { cT90.font = _eFont(10, { color: EC.inkFaint }); }
    cT90.border = E_BDR_THIN;

    const shareVal = trFleetTotal > 0 ? Math.round((ft.total / trFleetTotal) * 1000) / 1000 : 0;
    const cSh = row.getCell(colLast30);
    cSh.value = { formula: `IF(${colTotL}${FT_TOTAL_ROW}>0,${colTotL}${rNum}/${colTotL}${FT_TOTAL_ROW},0)`, result: shareVal };
    cSh.numFmt = "0.0%"; cSh.font = _eFont(10, { bold: false, color: EC.inkSecond });

    row.getCell(colLastDate).value = ft.lastDate; row.getCell(colLastDate).font = _eFont(10, { color: EC.inkSecond });
    row.getCell(colDaysQ).value = ft.daysQuiet != null ? ft.daysQuiet : "—";
    if (ft.daysQuiet != null) row.getCell(colDaysQ).numFmt = '#,##0" d"';
    row.getCell(colDaysQ).font = _eFont(10, { bold: false, color: ft.daysQuiet != null && ft.daysQuiet <= 30 ? EC.redDeep : (ft.daysQuiet >= 60 ? EC.greenDeep : EC.amberDeep) });

    const fvSt = _verdictStyle(ft.verdict);
    row.getCell(colVerdict).value = ft.verdict; row.getCell(colVerdict).fill = fvSt.fill; row.getCell(colVerdict).font = fvSt.font; row.getCell(colVerdict).border = E_BDR_THIN;

    row.getCell(colFaultSum).value = ft.unitsText; row.getCell(colFaultSum).alignment = { vertical: "middle", horizontal: "left", indent: 1 }; row.getCell(colFaultSum).font = _eFont(10, { color: EC.inkPrimary });
  });

  // Section 2 Total Row
  const rFtTot = wsTr.getRow(FT_TOTAL_ROW); rFtTot.height = 23;
  wsTr.mergeCells(FT_TOTAL_ROW, 2, FT_TOTAL_ROW, 3);
  for (let c = 1; c <= trCols; c++) {
    rFtTot.getCell(c).fill = _eFill(EC.slateGroup);
    rFtTot.getCell(c).font = _eFont(10, { bold: true, color: EC.navyDeep });
    rFtTot.getCell(c).alignment = { vertical: "middle", horizontal: "center" };
    rFtTot.getCell(c).border = { top: { style: "thin", color: { argb: EC.navyDeep } }, bottom: { style: "medium", color: { argb: EC.navyDeep } }, left: { style: "thin", color: { argb: EC.borderMed } }, right: { style: "thin", color: { argb: EC.borderMed } } };
  }
  rFtTot.getCell(1).value = "ALL";
  rFtTot.getCell(2).value = "Total Confirmed Critical Faults"; rFtTot.getCell(2).alignment = { vertical: "middle", horizontal: "left" };
  trendMonths.forEach((ym, mIdx) => {
    const colL = _colLetter(colMonStart + mIdx);
    rFtTot.getCell(colMonStart + mIdx).value = { formula: `SUM(${colL}${FT_DATA_START}:${colL}${FT_DATA_END})`, result: trFleetByMonth[ym] || 0 };
    rFtTot.getCell(colMonStart + mIdx).numFmt = "#,##0";
  });
  rFtTot.getCell(colTot).value = { formula: `SUM(${colTotL}${FT_DATA_START}:${colTotL}${FT_DATA_END})`, result: trFleetTotal }; rFtTot.getCell(colTot).numFmt = "#,##0";
  rFtTot.getCell(colPrior75).value = { formula: `SUM(${colPrior75L}${FT_DATA_START}:${colPrior75L}${FT_DATA_END})`, result: trFleetPrior75 }; rFtTot.getCell(colPrior75).numFmt = "#,##0";
  rFtTot.getCell(colLast15).value = { formula: `SUM(${colLast15L}${FT_DATA_START}:${colLast15L}${FT_DATA_END})`, result: trFleetLast15 }; rFtTot.getCell(colLast15).numFmt = "#,##0";
  rFtTot.getCell(colTot90).value = { formula: `${colPrior75L}${FT_TOTAL_ROW}+${colLast15L}${FT_TOTAL_ROW}`, result: trFleetTotal90 }; rFtTot.getCell(colTot90).numFmt = "#,##0";
  rFtTot.getCell(colLast30).value = { formula: `SUM(${colLast30L}${FT_DATA_START}:${colLast30L}${FT_DATA_END})`, result: 1 }; rFtTot.getCell(colLast30).numFmt = "0.0%";
  rFtTot.getCell(colLastDate).value = critEpisodes.length > 0 ? critEpisodes[critEpisodes.length - 1].date : "—";
  rFtTot.getCell(colDaysQ).value = fleetQuietDays != null ? fleetQuietDays : "—";
  if (fleetQuietDays != null) rFtTot.getCell(colDaysQ).numFmt = '#,##0" d"';
  rFtTot.getCell(colVerdict).value = trFleetPacePct < 0 ? `Down ${Math.abs(trFleetPacePct)}% vs Pace` : (trFleetPacePct > 0 ? `Up ${trFleetPacePct}% vs Pace` : "Stable (0 / 90d)");
  rFtTot.getCell(colFaultSum).value = "100% reconciled with Fleet Scorecard & Alarms History Row 9";
  rFtTot.getCell(colFaultSum).alignment = { vertical: "middle", horizontal: "left", indent: 1 };

  // Concise Factual Footnote
  const ftNoteRow = FT_TOTAL_ROW + 1;
  wsTr.mergeCells(ftNoteRow, 1, ftNoteRow, trCols);
  wsTr.getRow(ftNoteRow).height = 18;
  wsTr.getRow(ftNoteRow).getCell(1).value = `*${_fmtShortMonth(trendMonths[M_CNT - 1], false)} is Month-to-Date through ${dataAsOfDate}. Counts reflect confirmed daytime Critical Inverter Fault episodes (15-min flap deduplicated; excludes external grid trips, manual stops, and pre-replacement baselines).`;
  wsTr.getRow(ftNoteRow).getCell(1).font = _eFont(9, { italic: true, color: EC.inkMuted });
  wsTr.getRow(ftNoteRow).getCell(1).alignment = { vertical: "middle", horizontal: "left" };

  wsTr.views = [{ showGridLines: false }];
  _eApplyPrint(wsTr, null, 1, 1);

  // Prepare chart series data for Sheet 6 (Critical Alarms Trend)
  const trChartMonthLabels = trendMonths.map((ym, i) => _fmtShortMonth(ym, i === M_CNT - 1));
  const trChartMonthVals = trendMonths.map((ym) => trFleetByMonth[ym] || 0);
  const trChartMonthColors = trChartMonthVals.map((v) => v >= 25 ? "B91C1C" : (v >= 10 ? "D97706" : (v >= 1 ? "0369A1" : "15803D")));

  const topTrendN = Math.min(12, Math.max(6, invTrendRows.filter((r) => r.total90 > 0).length));
  const topTrendSlice = invTrendRows.slice(0, topTrendN);
  const trChartInvLabels = topTrendSlice.map((r) => r.label);
  const trChartInvPrior = topTrendSlice.map((r) => r.prior75);
  const trChartInvLast = topTrendSlice.map((r) => r.last15);

  // ═══════════════════════════════════════════════════════════════════════════
  // SHEET 7: ALARMS HISTORY
  // ═══════════════════════════════════════════════════════════════════════════
  const alCols = 1 + invCount;
  const wsAl = wb.addWorksheet("Alarms History", { properties: { tabColor: { argb: EC.redBadge } } });
  wsAl.getColumn(1).width = 27;
  _eWriteSheetBanner(wsAl, alCols, `${plantName} — DAYTIME ALARMS HISTORY (>= 5s)`, "Newest date at top  |  Daytime (06:00–17:30 PHT) alarms >= 5s (Manual Stop 1000H subtracted)  |  Ranking: 1 = most alarms");
  _eWriteLegendBar(wsAl, 4, [
    { label: "0 Alarms (—)",                       span: 2, fill: _eFill(EC.greenTint),  font: _eFont(9, { bold: true, color: EC.greenDeep }), borderColor: EC.greenBdr },
    { label: "1–3 Alarms",                         span: 2, fill: _eFill(EC.amberRich),  font: _eFont(9, { bold: true, color: EC.amberDeep }), borderColor: EC.amberBdr },
    { label: "4–5 Alarms",                         span: 2, fill: _eFill(EC.orangeRich), font: _eFont(9, { bold: true, color: EC.orangeDeep }), borderColor: EC.orangeBdr },
    { label: "6+ Alarms",                          span: 2, fill: _eFill(EC.redRich),    font: _eFont(9, { bold: true, color: EC.redDeep }), borderColor: EC.redBdr },
    { label: "Red Bold = Critical Inverter Fault", span: 5, fill: _eFill(EC.white),      font: _eFont(9, { bold: true, color: EC.redDeep }), borderColor: EC.redBdr },
    { label: "Black = External / Non-Critical",    span: 4, fill: _eFill(EC.white),      font: _eFont(9, { color: EC.inkPrimary }), borderColor: EC.borderMed },
  ], alCols);
  wsAl.getRow(5).height = 7;

  const _writeAlSummary = (rowNum, label, fillArgb, fontArgb, fn) => {
    const r = wsAl.getRow(rowNum); r.height = 21;
    r.getCell(1).value = label; r.getCell(1).fill = _eFill(fillArgb); r.getCell(1).font = _eFont(10, { bold: true, color: fontArgb }); r.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; r.getCell(1).border = E_BDR_THIN;
    invNumbers.forEach((n, idx) => { const c = r.getCell(2 + idx); c.fill = _eFill(fillArgb); c.alignment = { vertical: "middle", horizontal: "center" }; c.border = E_BDR_THIN; fn(c, n); });
  };
  _writeAlSummary(6, "Ranking", EC.slateGroup, EC.navyDeep, (c, n) => {
    const rk = alarmRankByInv[n] ?? ""; c.value = rk; const isTop = typeof rk === "number" && rk <= 5;
    if (isTop) c.fill = _eFill(EC.redTint); c.font = _eFont(10, { bold: true, color: isTop ? EC.redDeep : EC.navyDeep });
  });
  _writeAlSummary(7, "Total Daytime Alarms", EC.slateLight, EC.inkPrimary, (c, n) => {
    const v = alarmTotalByInv[n] || 0; c.value = v; c.numFmt = "#,##0"; c.font = _eFont(10, { bold: true, color: v >= 200 ? EC.orangeDeep : EC.inkPrimary });
  });
  _writeAlSummary(8, "Critical Faults (Raw)", EC.canvasSoft, EC.redDeep, (c, n) => {
    const v = alarmCriticalRawByInv[n] || 0; c.value = v; c.numFmt = "#,##0"; c.fill = v > 0 ? _eFill(EC.redSoft) : _eFill(EC.greenSoft); c.font = _eFont(10, { bold: v > 0, color: v > 0 ? EC.redDeep : EC.greenDeep });
  });
  _writeAlSummary(9, "Critical Faults (Confirmed)", EC.redTint, EC.redDeep, (c, n) => {
    const v = hwScoredByInv[n] || 0; c.value = v; c.numFmt = "#,##0"; c.fill = v >= 10 ? _eFill(EC.redRich) : (v > 0 ? _eFill(EC.redTint) : _eFill(EC.greenTint)); c.font = _eFont(10, { bold: true, color: v > 0 ? EC.redDeep : EC.greenDeep });
  });

  const AL_W = 16.5; _eWriteInvHeaders(wsAl, 10, "Date", invNumbers, AL_W);
  const MAX_AL = 24;
  const F_RED = _eFont(10, { bold: true, color: EC.redDeep }); const F_STD = _eFont(10, { color: EC.inkPrimary }); const F_MORE = _eFont(9, { italic: true, color: EC.inkSecond });

  alarmDates.forEach((dStr, rIdx) => {
    const row = wsAl.getRow(11 + rIdx);
    row.getCell(1).value = dStr; row.getCell(1).fill = _eFill(EC.slateGroup); row.getCell(1).font = _eFont(10, { bold: true, color: EC.navyDeep }); row.getCell(1).alignment = { vertical: "top", horizontal: "center" }; row.getCell(1).border = E_BDR_THIN;
    const specs = [];
    invNumbers.forEach((n, cIdx) => {
      const cell = row.getCell(2 + cIdx); const list = Array.isArray(alarmsCells[dStr]?.[n]) ? alarmsCells[dStr][n] : [];
      if (list.length === 0) { cell.value = "—"; cell.fill = _eFill(EC.greenTint); cell.border = _eBox("FFBBF7D0"); cell.font = _eFont(10, { bold: false, color: EC.greenBdr }); cell.alignment = { vertical: "middle", horizontal: "center" }; return; }
      if (list.length <= 3) { cell.fill = _eFill(EC.amberRich); cell.border = _eBox(EC.amberBdr); }
      else if (list.length <= 5) { cell.fill = _eFill(EC.orangeRich); cell.border = _eBox(EC.orangeBdr); }
      else { cell.fill = _eFill(EC.redRich); cell.border = _eBox(EC.redBdr); }
      cell.font = F_STD;
      cell.alignment = { vertical: "top", horizontal: "left", wrapText: true };
      const slice = list.slice(0, MAX_AL); const runs = []; const plain = [];
      slice.forEach((it, i) => { const ln = `- ${it.hex}${it.unit ? ` (N${it.unit})` : ""}`; plain.push(ln); runs.push({ text: `${i === 0 ? "" : "\n"}${ln}`, font: it.degrading ? F_RED : F_STD }); });
      if (list.length > MAX_AL) { const more = `... (+${list.length - MAX_AL} more)`; plain.push(more); runs.push({ text: `\n${more}`, font: F_MORE }); }
      cell.value = { richText: runs }; specs.push({ text: plain.join("\n"), colW: AL_W, fontSize: 10, bold: false });
    });
    row.height = _eCalcRowHeight(specs, { minHeight: 20, maxHeight: 360, lineHeight: 14.0, pad: 6 });
  });
  wsAl.views = [{ state: "frozen", xSplit: 1, ySplit: 10 }];
  _eApplyPrint(wsAl, "6:10");

  // ═══════════════════════════════════════════════════════════════════════════
  // SHEET 8: DOWNTIME ANALYSIS
  // ═══════════════════════════════════════════════════════════════════════════
  const dtCols = 2 + invCount; const dtSumCol = dtCols;
  const wsDt = wb.addWorksheet("Downtime Analysis", { properties: { tabColor: { argb: "FF334155" } } });
  wsDt.getColumn(1).width = 18.5;
  _eWriteSheetBanner(wsDt, dtCols, `${plantName} — FULL-INVERTER DAYTIME DOWNTIME ANALYSIS`, "Newest date at top  |  Daytime (06:00–17:30 PHT) minutes with all active nodes offline  |  Ranking: 1 = most downtime");
  _eWriteLegendBar(wsDt, 4, [
    { label: "Mild: < 30 mins",               span: 4, fill: _eFill(EC.amberRich),  font: _eFont(9, { bold: true, color: EC.amberDeep }),  borderColor: EC.amberBdr },
    { label: "Moderate: 30–119 mins",         span: 4, fill: _eFill(EC.orangeRich), font: _eFont(9, { bold: true, color: EC.orangeDeep }), borderColor: EC.orangeBdr },
    { label: "Severe: >= 120 mins",           span: 4, fill: _eFill(EC.redBadge),   font: _eFont(9, { bold: true, color: EC.white }),      borderColor: EC.redDeep },
    { label: "— = 0 mins (Normal Operation)", span: 4, fill: _eFill(EC.slateLight), font: _eFont(9, { bold: true, color: EC.inkMuted }),   borderColor: EC.borderMed },
  ], dtCols);
  wsDt.getRow(5).height = 7;

  const dtStart = 10; const dtEnd = dtStart + dtDates.length - 1;
  const rDtRk = wsDt.getRow(6); rDtRk.height = 21;
  rDtRk.getCell(1).value = "Ranking"; rDtRk.getCell(1).fill = _eFill(EC.slateGroup); rDtRk.getCell(1).font = _eFont(10, { bold: true, color: EC.navyDeep }); rDtRk.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; rDtRk.getCell(1).border = E_BDR_THIN;
  invNumbers.forEach((n, idx) => {
    const c = rDtRk.getCell(2 + idx); const rk = dtRankByInv[n] ?? ""; const isTop = typeof rk === "number" && rk <= 5 && (dtTotalByInv[n] || 0) > 0;
    c.value = rk; c.fill = isTop ? _eFill(EC.redTint) : _eFill(EC.slateGroup); c.border = E_BDR_THIN; c.alignment = { vertical: "middle", horizontal: "center" }; c.font = _eFont(10, { bold: true, color: isTop ? EC.redDeep : EC.navyDeep });
  });
  rDtRk.getCell(dtSumCol).value = "FLEET TOTAL"; rDtRk.getCell(dtSumCol).fill = _eFill(EC.navyDeep); rDtRk.getCell(dtSumCol).font = _eFont(10, { bold: true, color: EC.white }); rDtRk.getCell(dtSumCol).alignment = { vertical: "middle", horizontal: "center" }; rDtRk.getCell(dtSumCol).border = E_BDR_THIN;

  const rDtMin = wsDt.getRow(7); rDtMin.height = 21;
  rDtMin.getCell(1).value = "Total DT (Mins)"; rDtMin.getCell(1).fill = _eFill(EC.slateLight); rDtMin.getCell(1).font = _eFont(10, { bold: true, color: EC.navyDeep }); rDtMin.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; rDtMin.getCell(1).border = E_BDR_THIN;
  invNumbers.forEach((n, idx) => {
    const colL = _colLetter(2 + idx); const v = Math.round(Number(dtTotalByInv[n] || 0) * 100) / 100; const c = rDtMin.getCell(2 + idx);
    c.value = dtDates.length > 0 ? { formula: `SUM(${colL}${dtStart}:${colL}${dtEnd})`, result: v } : 0; c.numFmt = '#,##0.0" m"';
    c.fill = v >= 120 ? _eFill(EC.redTint) : (v >= 30 ? _eFill(EC.orangeTint) : (v > 0 ? _eFill(EC.amberTint) : _eFill(EC.greenSoft)));
    c.border = E_BDR_THIN; c.alignment = { vertical: "middle", horizontal: "center" };
    c.font = _eFont(10, { bold: true, color: v >= 120 ? EC.redDeep : (v >= 30 ? EC.orangeDeep : (v > 0 ? EC.amberDeep : EC.greenDeep)) });
  });
  rDtMin.getCell(dtSumCol).value = { formula: `SUM(B7:${lastInvColL}7)`, result: totalDtMin }; rDtMin.getCell(dtSumCol).numFmt = '#,##0.0" m"'; rDtMin.getCell(dtSumCol).fill = _eFill(EC.redTint); rDtMin.getCell(dtSumCol).font = _eFont(10, { bold: true, color: EC.redDeep }); rDtMin.getCell(dtSumCol).alignment = { vertical: "middle", horizontal: "center" }; rDtMin.getCell(dtSumCol).border = E_BDR_THIN;

  const rDtHr = wsDt.getRow(8); rDtHr.height = 21;
  rDtHr.getCell(1).value = "Total DT (Hrs)"; rDtHr.getCell(1).fill = _eFill(EC.canvasSoft); rDtHr.getCell(1).font = _eFont(10, { bold: true, color: EC.inkPrimary }); rDtHr.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; rDtHr.getCell(1).border = E_BDR_THIN;
  invNumbers.forEach((n, idx) => {
    const colL = _colLetter(2 + idx); const h = Math.round(((dtTotalByInv[n] || 0) / 60) * 100) / 100; const c = rDtHr.getCell(2 + idx);
    c.value = { formula: `ROUND(${colL}7/60,2)`, result: h }; c.numFmt = '0.00" h"'; c.fill = _eFill(EC.canvasSoft); c.border = E_BDR_THIN; c.alignment = { vertical: "middle", horizontal: "center" };
    c.font = _eFont(10, { bold: h >= 2, color: h >= 2 ? EC.redDeep : (h > 0 ? EC.inkSecond : EC.inkFaint) });
  });
  rDtHr.getCell(dtSumCol).value = { formula: `ROUND(${_colLetter(dtSumCol)}7/60,1)`, result: totalDtHrs }; rDtHr.getCell(dtSumCol).numFmt = '0.0" h"'; rDtHr.getCell(dtSumCol).fill = _eFill(EC.navyMid); rDtHr.getCell(dtSumCol).font = _eFont(10, { bold: true, color: EC.white }); rDtHr.getCell(dtSumCol).alignment = { vertical: "middle", horizontal: "center" }; rDtHr.getCell(dtSumCol).border = E_BDR_THIN;

  _eWriteInvHeaders(wsDt, 9, "Date", invNumbers, 11.5, { label: "Daily Total", width: 13.5 });
  dtDates.forEach((dStr, rIdx) => {
    const rNum = dtStart + rIdx; const row = wsDt.getRow(rNum); row.height = 20.5;
    const zebraFill = rIdx % 2 === 1 ? _eFill(EC.slateLight) : _eFill(EC.white);
    row.getCell(1).value = dStr; row.getCell(1).fill = _eFill(EC.slateGroup); row.getCell(1).font = _eFont(10, { bold: true, color: EC.navyDeep }); row.getCell(1).alignment = { vertical: "middle", horizontal: "center" }; row.getCell(1).border = E_BDR_THIN;
    let daySum = 0;
    invNumbers.forEach((n, cIdx) => {
      const cell = row.getCell(2 + cIdx); cell.alignment = { vertical: "middle", horizontal: "center" };
      const m = Math.round(Number(dtCells[dStr]?.[n] || 0) * 100) / 100;
      if (m > 0) {
        daySum = Math.round((daySum + m) * 100) / 100; cell.value = m; cell.numFmt = '0.00" m"';
        if (m >= 120) { cell.fill = _eFill(EC.redBadge); cell.font = _eFont(10, { bold: false, color: EC.white }); cell.border = _eBox(EC.redDeep); }
        else if (m >= 30) { cell.fill = _eFill(EC.orangeRich); cell.font = _eFont(10, { bold: false, color: EC.orangeDeep }); cell.border = _eBox(EC.orangeBdr); }
        else { cell.fill = _eFill(EC.amberRich); cell.font = _eFont(10, { bold: false, color: EC.amberDeep }); cell.border = _eBox(EC.amberBdr); }
      } else { cell.value = "—"; cell.fill = zebraFill; cell.font = _eFont(10, { bold: false, color: EC.borderMed }); cell.border = E_BDR_SOFT; }
    });
    const sc = row.getCell(dtSumCol);
    sc.value = { formula: `SUM(B${rNum}:${lastInvColL}${rNum})`, result: daySum }; sc.numFmt = '#,##0.0" m"';
    sc.fill = daySum >= 120 ? _eFill(EC.redTint) : (daySum >= 30 ? _eFill(EC.orangeTint) : _eFill(EC.amberTint));
    sc.font = _eFont(10, { bold: true, color: daySum >= 120 ? EC.redDeep : (daySum >= 30 ? EC.orangeDeep : EC.amberDeep) }); sc.alignment = { vertical: "middle", horizontal: "center" }; sc.border = E_BDR_THIN;
  });
  wsDt.views = [{ state: "frozen", xSplit: 1, ySplit: 9 }];
  _eApplyPrint(wsDt, "6:9");

  // Enforce Aptos across every populated cell on all 8 sheets before serialization
  _enforceWorkbookFont(wb, EXEC_FONT);

  // ─── Inject Live Native Vector Charts onto Executive Summary (Sheet 1) & Critical Alarms Trend (Sheet 6) ──
  const rawBuf = Buffer.from(await wb.xlsx.writeBuffer());
  const sheetChartGroups = [
    {
      sheetIndex: 1,
      charts: [
        {
          name: "FleetHealthRankingChart", fromCol: 1, fromRow: 8, toCol: 13, toRow: 23,
          chartXml: _buildExecFleetColumnChartXml({
            title: "Fleet Asset Health Index (AHI) by Inverter (Lowest to Highest)",
            sheetName: "Fleet Scorecard",
            startRow: SC_DATA_START, endRow: SC_DATA_END,
            catCol: "B", valCol: "F",
            labels: chart1Labels, values: chart1Values, colors: chart1Colors,
          }),
        },
        {
          name: "SubsystemHealthChart", fromCol: 13, fromRow: 8, toCol: 18, toRow: 23,
          chartXml: _buildExecSubsystemBarChartXml({
            title: "Fleet Average Hardware Subsystem AHI",
            sheetName: "Fleet Scorecard",
            startRow: SC_SUB_START, endRow: SC_SUB_START + HARDWARE_SUB_COUNT - 1,
            catCol: "B", valCol: "F",
            labels: chart2Labels.slice(0, HARDWARE_SUB_COUNT),
            values: chart2Values.slice(0, HARDWARE_SUB_COUNT),
            colors: chart2Colors.slice(0, HARDWARE_SUB_COUNT),
          }),
        },
      ],
    },
    {
      sheetIndex: 6,
      charts: [
        {
          name: "MonthlyCriticalAlarmsChart", fromCol: 0, fromRow: 7, toCol: colMonEnd, toRow: 22,
          chartXml: _buildMonthlyCriticalColumnChartXml({
            title: `Fleet Monthly Confirmed Critical Faults (${_eFmtMonthYear(`${trendMonths[0]}-01`)} – ${_eFmtMonthYear(`${trendMonths[M_CNT - 1]}-01`)})`,
            sheetName: "Critical Alarms Trend",
            headerRow: TR_HEADER_ROW, totalRow: TR_TOTAL_ROW,
            startCol: colMonStartL, endCol: colMonEndL,
            labels: trChartMonthLabels, values: trChartMonthVals, colors: trChartMonthColors,
          }),
        },
        {
          name: "Prior75VsLast15Chart", fromCol: colMonEnd, fromRow: 7, toCol: trCols, toRow: 22,
          chartXml: _buildPriorVsLastClusteredChartXml({
            title: `Inverter Fault Trend — Prior 75d vs. Last 15d (90-Day Range · Top ${topTrendN} Units)`,
            sheetName: "Critical Alarms Trend",
            headerRow: TR_HEADER_ROW, startRow: TR_DATA_START, endRow: TR_DATA_START + topTrendN - 1,
            catCol: "B", priorCol: colPrior75L, lastCol: colLast15L,
            labels: trChartInvLabels, priorValues: trChartInvPrior, lastValues: trChartInvLast,
            priorLabel: "Prior 75d", lastLabel: "Last 15d",
          }),
        },
      ],
    },
  ];
  return _injectNativeChartsMultiSheet(rawBuf, sheetChartGroups);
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
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1100" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="1100" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill>${CHART_APTOS_FONTS}</a:rPr><a:t>${_xmlEsc(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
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
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"><a:solidFill><a:srgbClr val="475569"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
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
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"><a:solidFill><a:srgbClr val="475569"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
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
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="333333"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
    `</c:legend>`,
    `<c:plotVisOnly val="1"/>`,
    `<c:dispBlanksAs val="gap"/>`,
    `</c:chart>`,
    `<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="D9D9D9"/></a:solidFill></a:ln></c:spPr>`,
    `${CHART_ROOT_TXPR}</c:chartSpace>`,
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
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1100" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="1100" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill>${CHART_APTOS_FONTS}</a:rPr><a:t>${_xmlEsc(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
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
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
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
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" b="1"><a:solidFill><a:srgbClr val="1E293B"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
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
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"><a:solidFill><a:srgbClr val="64748B"/></a:solidFill>${CHART_APTOS_FONTS}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`,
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
    `${CHART_ROOT_TXPR}</c:chartSpace>`,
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
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n`,
    `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">`,
    anchors,
    `</xdr:wsDr>`,
  ].join("");
}

/**
 * Post-process an ExcelJS .xlsx Buffer via JSZip to inject native editable
 * OOXML charts onto Sheet 1 with full ECMA-376 compliance (zero Excel repair warnings).
 */
async function _injectNativeChartsIntoXlsx(xlsxBuffer, chartEntries) {
  if (!Array.isArray(chartEntries) || chartEntries.length === 0) {
    return Buffer.from(xlsxBuffer);
  }
  const zip = await JSZip.loadAsync(xlsxBuffer);

  // 1. Write xl/charts/chart{1..N}.xml and drawing relationships (createFolders: false avoids empty dir entries!)
  const drawingRels = [];
  const ctOverrides = [
    `<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`,
  ];
  chartEntries.forEach((entry, idx) => {
    const n = idx + 1;
    zip.file(`xl/charts/chart${n}.xml`, entry.chartXml, { createFolders: false });
    drawingRels.push(
      `<Relationship Id="rId${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${n}.xml"/>`,
    );
    ctOverrides.push(
      `<Override PartName="/xl/charts/chart${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
    );
  });

  // 2. Write xl/drawings/drawing1.xml + xl/drawings/_rels/drawing1.xml.rels
  zip.file("xl/drawings/drawing1.xml", _buildDrawingXml(chartEntries), { createFolders: false });
  zip.file(
    "xl/drawings/_rels/drawing1.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${drawingRels.join("")}</Relationships>`,
    { createFolders: false },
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
    zip.file(sheetRelsPath, existingRels.replace("</Relationships>", `${newRel}</Relationships>`), { createFolders: false });
  } else {
    zip.file(
      sheetRelsPath,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="${drawingRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>`,
      { createFolders: false },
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
  zip.file(sheetXmlPath, sheetXml, { createFolders: false });

  // 5. Register Content Types in [Content_Types].xml
  let ctXml = await zip.file("[Content_Types].xml").async("string");
  ctXml = ctXml.replace("</Types>", `${ctOverrides.join("")}</Types>`);
  zip.file("[Content_Types].xml", ctXml, { createFolders: false });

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
  const _hwSubKeys = new Set(["igbt", "ac_switchgear", "cooling"]);
  const pillars = Object.entries(inv.pillars || {})
    .filter(([k]) => _hwSubKeys.has(k))
    .map(([, p]) => p);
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
      capacity_risk: inv.pillars?.capacity_redundancy?.risk != null ? Math.round(Number(inv.pillars.capacity_redundancy.risk) * 10) / 10 : 0,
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

  const _passCfg = fp.configured_stages ?? 0;
  const _passCapPct = Math.round((_passCfg / 4) * 100);
  const _passSubHp = inv.subsystem_health_pct != null && Number.isFinite(Number(inv.subsystem_health_pct))
    ? Math.round(Number(inv.subsystem_health_pct) * 10) / 10
    : null;
  const passStatusSub = isPassDecomm
    ? `Decommissioned (${fp.decommissioned_reason || "Retired"}, ${fp.decommissioned_since || "-"})`
    : (isPassOos
        ? `Out of Service (${fp.out_of_service_reason || "Incident"}, ${fp.out_of_service_since || "-"})`
        : `Active Nodes: ${_passCfg}/4 (${_passCapPct}% Capacity)${_passSubHp != null ? ` | Subsystems: ${_passSubHp.toFixed(1)}%` : ""} | Lost Capacity: ${fp.lost_capacity_kw ?? 0} kW max`);

  _writeSheetTitleBlock(
    wsSum,
    totalCols,
    `${plantName} - ${invTag} INVERTER ASSET HEALTH INDEX (AHI) ASSESSMENT`,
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
      label: "OVERALL AHI",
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
    cTop.font = { name: "Aptos", size: 9, bold: true, color: { argb: card.big ? card.fg : "FF475569" } };
    cTop.alignment = { vertical: "middle", horizontal: "center" };

    const cMid = wsSum.getRow(5).getCell(card.c1);
    cMid.value = typeof card.value === "number" ? card.value : _safeCell(card.value);
    if (card.numFmt && typeof card.value === "number") cMid.numFmt = card.numFmt;
    cMid.font = { name: "Aptos", size: card.big ? 19 : 12.5, bold: true, color: { argb: card.fg } };
    cMid.alignment = { vertical: "middle", horizontal: "center" };

    const cBot = wsSum.getRow(6).getCell(card.c1);
    cBot.value = _safeCell(card.sub);
    cBot.font = { name: "Aptos", size: 9, bold: Boolean(card.big), color: { argb: card.big ? card.fg : "FF475569" } };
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
    bCell.font = { name: "Aptos", size: 10, bold: true, color: { argb: "FF991B1B" } };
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
      [{ text: bannerTxt, colW: sumColWidths.reduce((a, b) => a + b, 0), fontSize: 10, bold: true }],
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
    c.font = { name: "Aptos", size: 10, bold: true, color: { argb: "FF0F172A" } };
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
    c0.font = { name: "Aptos", size: 10, bold: true, color: { argb: "FF0F172A" } };
    c0.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
    c0.border = THIN_BORDER;

    const c1 = r.getCell(2);
    c1.value = _safeCell(isPassDecomm ? "Decomm." : (p.tier_label || "Offline"));
    c1.fill = tStyle.fill;
    c1.font = { ...tStyle.font, size: 10 };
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
      c3.font = { name: "Aptos", size: 10, bold: rNum >= 25, color: { argb: rNum >= 50 ? "FFB91C1C" : (rNum >= 25 ? "FFC2410C" : "FF475569") } };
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
    ["Critical Alarm Policy", "Solar-window critical inverter faults (>= 5s)"],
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
  mcHdrCell.font = { name: "Aptos", size: 10, bold: true, color: { argb: "FF0F172A" } };
  mcHdrCell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  curRow++;

  maintContextRows.forEach(([k, v], idx) => {
    wsSum.mergeCells(curRow, 2, curRow, 4);
    const r = wsSum.getRow(curRow);
    const fill = idx % 2 === 1 ? ZEBRA_ROW_FILL : { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } };
    const ck = r.getCell(1);
    ck.value = k;
    ck.fill = TOTAL_ROW_FILL;
    ck.font = { name: "Aptos", size: 10, bold: true, color: { argb: "FF334155" } };
    ck.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
    ck.border = THIN_BORDER;

    const cv = r.getCell(2);
    cv.value = _safeCell(v);
    cv.font = {
      name: "Aptos",
      size: 10,
      bold: k === "New Power Blocks" && newPbList.length > 0,
      color: { argb: k === "New Power Blocks" && newPbList.length > 0 ? "FF15803D" : "FF1E293B" },
    };
    cv.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    for (let c = 2; c <= 4; c++) {
      r.getCell(c).fill = fill;
      r.getCell(c).border = THIN_BORDER;
    }
    r.height = _calcRowHeightFromCells(
      [{ text: v, colW: sumColWidths[1] + sumColWidths[2] + sumColWidths[3], fontSize: 10 }],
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
    c.font = { name: "Aptos", size: 10, bold: true, color: { argb: "FF0F172A" } };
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
          : (!st.configured ? "Disabled / Empty Node" : (st.top_issue || "Healthy — no active critical inverter faults")));

    for (let c = 1; c <= totalCols; c++) {
      r.getCell(c).fill = fill;
      r.getCell(c).border = SOFT_BORDER;
    }

    const cNode = r.getCell(1);
    cNode.value = _safeCell(nodeLbl);
    cNode.font = { name: "Aptos", size: 10, bold: true, color: { argb: pb?.is_new_power_block ? "FF15803D" : "FF0F172A" } };
    cNode.alignment = { vertical: "middle", horizontal: "left", indent: 1 };

    const cStat = r.getCell(2);
    cStat.value = nodeStatus;
    cStat.fill = tStyle.fill;
    cStat.font = { ...tStyle.font, size: 10 };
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
      ? { name: "Aptos", size: 10, bold: true, color: { argb: "FFC2410C" } }
      : (st.configured ? BODY_FONT : MUTED_DASH_FONT);
    cDer.alignment = { vertical: "middle", horizontal: "center" };

    const cImb = r.getCell(7);
    cImb.value = st.configured ? imbalTxt : "—";
    cImb.font = st.configured && imbalTxt !== "—" ? BODY_FONT : MUTED_DASH_FONT;
    cImb.alignment = { vertical: "middle", horizontal: "center" };

    const cIss = r.getCell(8);
    cIss.value = _safeCell(issueTxt);
    cIss.font = { name: "Aptos", size: 10, color: { argb: st.configured ? "FF1E293B" : "FF64748B" } };
    cIss.alignment = { vertical: "middle", horizontal: "left", wrapText: true };

    r.height = _calcRowHeightFromCells(
      [{ text: issueTxt, colW: sumColWidths[7], fontSize: 10 }],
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
    c.font = { name: "Aptos", size: 10, italic: true, color: { argb: "FF15803D" } };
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
      cSev.font = { name: "Aptos", size: 10, bold: true, color: { argb: st.fg } };
      cSev.alignment = { vertical: "middle", horizontal: "center" };
      cSev.border = THIN_BORDER;

      const cTxt = r.getCell(2);
      cTxt.value = _safeCell(f.text || "");
      cTxt.font = { name: "Aptos", size: 10, color: { argb: "FF1E293B" } };
      cTxt.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
      for (let col = 2; col <= totalCols; col++) {
        r.getCell(col).fill = fill;
        r.getCell(col).border = SOFT_BORDER;
      }
      r.height = _calcRowHeightFromCells(
        [{ text: f.text || "", colW: mergedDetailColW, fontSize: 10 }],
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
    c.font = { name: "Aptos", size: 10, italic: true, color: { argb: "FF475569" } };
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
      cSev.font = { name: "Aptos", size: 10, bold: true, color: { argb: ast.fg } };
      cSev.alignment = { vertical: "middle", horizontal: "center" };
      cSev.border = THIN_BORDER;

      const cTxt = r.getCell(2);
      cTxt.value = _safeCell(a.action || "");
      cTxt.font = { name: "Aptos", size: 10, color: { argb: "FF1E293B" } };
      cTxt.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
      for (let col = 2; col <= totalCols; col++) {
        r.getCell(col).fill = fill;
        r.getCell(col).border = SOFT_BORDER;
      }
      r.height = _calcRowHeightFromCells(
        [{ text: a.action || "", colW: mergedDetailColW, fontSize: 10 }],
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
    cLbl.font = { name: "Aptos", size: 10, bold: true, color: { argb: "FF1D4ED8" } };
    cLbl.alignment = { vertical: "middle", horizontal: "center" };
    cLbl.border = THIN_BORDER;

    const cVal = r.getCell(2);
    cVal.value = _safeCell(spTxt);
    cVal.font = { name: "Aptos", size: 10, bold: true, color: { argb: "FF1E3A5F" } };
    cVal.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    for (let col = 2; col <= totalCols; col++) {
      r.getCell(col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
      r.getCell(col).border = THIN_BORDER;
    }
    r.height = _calcRowHeightFromCells(
      [{ text: spTxt, colW: mergedDetailColW, fontSize: 10, bold: true }],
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
      cell.font = isKey ? { name: "Aptos", size: 10, bold: true, color: { argb: "FF334155" } } : BODY_FONT;
      cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true, indent: 1 };
    };
    setKv(1, 1, k1, true);
    setKv(2, 4, v1, false);
    setKv(5, 6, k2, true);
    setKv(7, 8, v2, false);
    r.height = _calcRowHeightFromCells(
      [
        { text: k1, colW: sumColWidths[0], fontSize: 10, bold: true },
        { text: v1, colW: sumColWidths[1] + sumColWidths[2] + sumColWidths[3], fontSize: 10 },
        { text: k2, colW: sumColWidths[4] + sumColWidths[5], fontSize: 10, bold: true },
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
    c.font = { name: "Aptos", size: 9, color: { argb: "FF475569" } };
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
    subtitle: "Daytime critical inverter fault episodes (>= 5s), newest first",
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
    ec.font = { name: "Aptos", size: 10, italic: true, color: { argb: "FF15803D" } };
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
  formatExecutiveReportFilename,
  formatUnitAssessmentFilename,
};
