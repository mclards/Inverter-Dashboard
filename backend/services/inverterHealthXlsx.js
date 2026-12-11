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

// Formula-injection neutralizer (mirrors server/exporter.js safety)
function _safeCell(v) {
  if (v == null) return "";
  if (typeof v === "number") return Number.isFinite(v) ? v : "";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  const s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) return `'${s}`;
  return s;
}

// Sanitize a bulleted multiline CMS block safely without prefixing ugly leading quotes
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
  // Conservative usable characters per line in Excel Calibri (accounts for cell padding + word boundaries)
  const scale = (Number(fontSize) / 10) * (bold ? 1.1 : 1.0) * 1.12;
  const usableChars = Math.max(6, Math.floor((Math.max(6, Number(colWidth || 12)) - 2.2) / scale));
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

function _calcRowHeightFromCells(specs, { minHeight = 22, maxHeight = 390, lineHeight = 14.5, pad = 8 } = {}) {
  let maxLines = 1;
  for (const sp of specs) {
    if (!sp || sp.text == null || sp.text === "") continue;
    const lines = _estimateWrappedLines(sp.text, sp.colW, sp.fontSize || 10, Boolean(sp.bold));
    if (lines > maxLines) maxLines = lines;
  }
  return Math.min(maxHeight, Math.max(minHeight, Math.round((maxLines * lineHeight + pad) * 10) / 10));
}

// ─── Shared Executive Palette & Borders ──────────────────────────────────────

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

const BODY_FONT        = { name: "Calibri", size: 10, color: { argb: "FF1E293B" } };
const TITLE_BAR_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
const TITLE_BAR_FONT   = { name: "Calibri", size: 13.5, bold: true, color: { argb: "FFFFFFFF" } };
const SUBTITLE_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
const SUBTITLE_FONT    = { name: "Calibri", size: 9.5, italic: true, color: { argb: "FF475569" } };
const SUBTITLE_BORDER  = {
  top:    { style: "thin",   color: { argb: "FFE2E8F0" } },
  left:   { style: "thin",   color: { argb: "FFE2E8F0" } },
  right:  { style: "thin",   color: { argb: "FFE2E8F0" } },
  bottom: { style: "medium", color: { argb: "FF2563EB" } },
};
const MATRIX_HDR_FILL  = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } };
const MATRIX_HDR_FONT  = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
const FOOTER_FILL      = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
const FOOTER_FONT      = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
const RANK_ROW_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };
const TOTAL_ROW_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
const NOTE_ROW_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
const ZEBRA_ROW_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
const DATE_COL_FILL    = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
const DATE_COL_FONT    = { name: "Calibri", size: 10, bold: true, color: { argb: "FF1E293B" } };
const MUTED_DASH_FONT  = { name: "Calibri", size: 9.5, color: { argb: "FFCBD5E1" } };

// 6-level Health Summary heatmap fills matching plant status convention
const HEALTH_CELL_STYLE = {
  very_healthy: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF00B050" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } } },
  healthy:      { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF92D050" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF111827" } } },
  watch:        { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFF00" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF111827" } } },
  degraded:     { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFC000" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF111827" } } },
  urgent:         { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFF0000" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } } },
  offline:        { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF595959" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFFFFFFF" } } },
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
  zero:   { type: "pattern", pattern: "solid", fgColor: { argb: "FFF0FDF4" } }, // Very soft green: 0 alarms
  low:    { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF9C3" } }, // Yellow: 1-3 alarms
  medium: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFED7AA" } }, // Orange: 4-5 alarms
  high:   { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } }, // Red: 6+ alarms
};

const DOWNTIME_FILL = {
  mild:   { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF9C3" } },
  medium: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFED7AA" } },
  severe: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFECACA" } },
};

const PMS_DONE_FILL   = { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCFCE7" } };
const PMS_DECOMM_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };
const CMS_EVENT_FILL  = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFBEB" } };
const CMS_NEWPB_FILL  = { type: "pattern", pattern: "solid", fgColor: { argb: "FFECFDF5" } };
const CMS_DECOMM_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } };

// Soft status badge fills for Fleet Overview & clean tables
const TABLE_TIER_STYLE = {
  healthy:        { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCFCE7" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF15803D" } } },
  watch:          { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF9C3" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFA16207" } } },
  aging:          { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFEDD5" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFC2410C" } } },
  degraded:       { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFEDD5" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFC2410C" } } },
  eol:            { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFB91C1C" } } },
  urgent:         { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFB91C1C" } } },
  offline:          { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF64748B" } } },
  "out of service": { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF991B1B" } } },
  decommissioned:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF475569" } } },
  live:           { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFB91C1C" } } },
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
  r1.height = 29;
  ws.mergeCells(1, 1, 1, spanEnd);
  const c1 = r1.getCell(1);
  c1.value = title;
  c1.fill = TITLE_BAR_FILL;
  c1.font = TITLE_BAR_FONT;
  c1.alignment = { vertical: "middle", horizontal: "left", indent: 1 };

  const r2 = ws.getRow(2);
  r2.height = 20;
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

  ws.getRow(3).height = 7;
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

  const hdrRow = ws.getRow(hdrRowIdx);
  hdrRow.height = 26;
  columns.forEach((col, i) => {
    const cell = hdrRow.getCell(i + 1);
    cell.value = col.label;
    cell.fill = MATRIX_HDR_FILL;
    cell.font = MATRIX_HDR_FONT;
    cell.border = THIN_BORDER;
    cell.alignment = { vertical: "middle", horizontal: col.align || "center", wrapText: true };
    ws.getColumn(i + 1).width = col.width || 14;
  });

  rows.forEach((rowObj, rIdx) => {
    const r = ws.getRow(hdrRowIdx + 1 + rIdx);
    const zebra = rIdx % 2 === 1 ? ZEBRA_ROW_FILL : null;
    const wrapSpecs = [];
    columns.forEach((col, cIdx) => {
      const cell = r.getCell(cIdx + 1);
      const raw = rowObj[col.key];
      const safeVal = _safeCell(raw);
      cell.value = safeVal;
      cell.font = BODY_FONT;
      cell.border = SOFT_BORDER;
      if (zebra) cell.fill = zebra;
      if (col.numFmt && typeof raw === "number" && Number.isFinite(raw)) {
        cell.numFmt = col.numFmt;
      }
      const colW = col.width || 14;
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
      ? _calcRowHeightFromCells(wrapSpecs, { minHeight: 21, maxHeight: 380, lineHeight: 14.8, pad: 7 })
      : 21;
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
    { key: "rank",    label: "#",                  width: 8.5,  align: "center" },
    { key: "inv",     label: "Inverter",           width: 13,   align: "left"   },
    { key: "comm",    label: "Comm",               width: 8.5,  align: "center" },
    { key: "ip",      label: "IP Address",         width: 15,   align: "center" },
    { key: "status",  label: "Status",             width: 16,   align: "center" },
    { key: "health",  label: "Health %",           width: 11,   align: "center" },
    { key: "trend",   label: "7d Δ",               width: 8,    align: "center" },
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
    { key: "issue",   label: "Primary Issue",      width: 56,   align: "left"   },
    { key: "action",  label: "Recommended Action", width: 62,   align: "left"   },
  ];
  uiCols.forEach((col, i) => { wsUi.getColumn(i + 1).width = col.width; });

  _writeSheetTitleBlock(
    wsUi,
    uiCols.length,
    `${plantName} — INVERTER FLEET HEALTH OVERVIEW`,
    `4-pillar hardware model (Capacity 34%, IGBT 33%, AC/K1 23%, Clipping-Adjusted Cooling 10% · <=15d active / >15d recency decay) · Live-linked · ${spanStr} · Generated ${generatedPht} PHT`,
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
      val: invertersByUrgency.length > 0 ? { formula: `COUNTIF(E${dataStartRow}:E${dataEndRow},"Urgent")`, result: urgentCnt } : 0,
      numFmt: "#,##0", fill: "FFFEE2E2", lblClr: "FF991B1B", valClr: "FFB91C1C", bClr: "FFFCA5A5",
    },
    {
      c1: 3, c2: 4, label: "DEGRADED",
      val: invertersByUrgency.length > 0 ? { formula: `COUNTIF(E${dataStartRow}:E${dataEndRow},"Degraded")`, result: degradedCnt } : 0,
      numFmt: "#,##0", fill: "FFFFEDD5", lblClr: "FF9A3412", valClr: "FFC2410C", bClr: "FFFDBA74",
    },
    {
      c1: 5, c2: 6, label: "WATCH",
      val: invertersByUrgency.length > 0 ? { formula: `COUNTIF(E${dataStartRow}:E${dataEndRow},"Watch")`, result: watchCnt } : 0,
      numFmt: "#,##0", fill: "FFFEF9C3", lblClr: "FF854D0E", valClr: "FFA16207", bClr: "FFFDE047",
    },
    {
      c1: 7, c2: 8, label: "HEALTHY",
      val: invertersByUrgency.length > 0 ? { formula: `COUNTIF(E${dataStartRow}:E${dataEndRow},"Healthy")`, result: healthyCnt } : 0,
      numFmt: "#,##0", fill: "FFDCFCE7", lblClr: "FF166534", valClr: "FF15803D", bClr: "FF86EFAC",
    },
    {
      c1: 9, c2: 10, label: decommCnt > 0 ? "OFFLINE / DECOMM" : "OFFLINE",
      val: invertersByUrgency.length > 0
        ? {
            formula: decommCnt > 0
              ? `COUNTIF(E${dataStartRow}:E${dataEndRow},"Offline")+COUNTIF(E${dataStartRow}:E${dataEndRow},"Out of Service")+COUNTIF(E${dataStartRow}:E${dataEndRow},"Decommissioned")`
              : `COUNTIF(E${dataStartRow}:E${dataEndRow},"Offline")+COUNTIF(E${dataStartRow}:E${dataEndRow},"Out of Service")`,
            result: offlineCnt + decommCnt,
          }
        : 0,
      numFmt: "#,##0", fill: "FFF1F5F9", lblClr: "FF475569", valClr: "FF334155", bClr: "FFCBD5E1",
    },
    {
      c1: 11, c2: 12, label: "FLEET AVG",
      val: activeHealthVals.length > 0 ? { formula: `AVERAGE(F${dataStartRow}:F${dataEndRow})`, result: fleetAvgHealthNum } : "—",
      numFmt: '0.0"%"', fill: "FFEFF6FF", lblClr: "FF1E40AF", valClr: "FF1D4ED8", bClr: "FF93C5FD",
    },
    {
      c1: 13, c2: 15, label: "ACTIVE NODES",
      val: `${s.total_active_stages || 0} / ${s.total_bays || invCount * 4} (-${lostMwStr} MW)`,
      fill: "FFE2E8F0", lblClr: "FF334155", valClr: "FF0F172A", bClr: "FF94A3B8", valSize: 11,
    },
    {
      c1: 16, c2: 17, label: "HW ALARMS (SOLAR)",
      val: invertersByUrgency.length > 0 ? { formula: `SUM(P${dataStartRow}:P${dataEndRow})`, result: totalHwScoredFleet } : 0,
      numFmt: "#,##0", fill: "FFFEF2F2", lblClr: "FF991B1B", valClr: "FFB91C1C", bClr: "FFFECACA",
    },
    {
      c1: 18, c2: 19, label: "TOTAL DOWNTIME",
      val: invertersByUrgency.length > 0 ? { formula: `SUM(Q${dataStartRow}:Q${dataEndRow})/60`, result: Math.round((totalDtMinFleet / 60) * 10) / 10 } : 0,
      numFmt: '#,##0.0" hrs"', fill: "FFFFFBEB", lblClr: "FF92400E", valClr: "FFB45309", bClr: "FFFDE68A",
    },
    {
      c1: 20, c2: 20, label: "MAINTENANCE & FLEET LEGACY",
      val: `${totalPmsFleet} PMS  ·  ${totalCmsFleet} CMS  ·  ${s.legacy_commboard_count || 0} Legacy 2014${decommCnt > 0 ? `  ·  ${decommCnt} Decomm.` : " Commboards"}`,
      fill: "FFF8FAFC", lblClr: "FF475569", valClr: "FF1E293B", bClr: "FFCBD5E1", valSize: 10.5,
    },
    {
      c1: 21, c2: 21, label: "WINDOW & ARCHIVE COVERAGE",
      val: `${fleetData?.window_label || "All History"}  ·  ${spanStr}`,
      fill: "FFF8FAFC", lblClr: "FF475569", valClr: "FF1E293B", bClr: "FFCBD5E1", valSize: 10.5,
    },
  ];

  for (const card of kpiCards) {
    if (card.c2 > card.c1) {
      wsUi.mergeCells(4, card.c1, 4, card.c2);
      wsUi.mergeCells(5, card.c1, 5, card.c2);
    }
    const fill = { type: "pattern", pattern: "solid", fgColor: { argb: card.fill } };
    for (let col = card.c1; col <= card.c2; col++) {
      const topC = kpiLabelRow.getCell(col);
      const botC = kpiValRow.getCell(col);
      topC.fill = fill;
      botC.fill = fill;
      topC.border = {
        top: { style: "thin", color: { argb: card.bClr } },
        left: col === card.c1 ? { style: "thin", color: { argb: card.bClr } } : undefined,
        right: col === card.c2 ? { style: "thin", color: { argb: card.bClr } } : undefined,
      };
      botC.border = {
        bottom: { style: "medium", color: { argb: card.bClr } },
        left: col === card.c1 ? { style: "thin", color: { argb: card.bClr } } : undefined,
        right: col === card.c2 ? { style: "thin", color: { argb: card.bClr } } : undefined,
      };
    }
    const lc = kpiLabelRow.getCell(card.c1);
    lc.value = card.label;
    lc.font = { name: "Calibri", size: 8.5, bold: true, color: { argb: card.lblClr } };
    lc.alignment = { vertical: "bottom", horizontal: "center", wrapText: true };

    const vc = kpiValRow.getCell(card.c1);
    vc.value = card.val;
    vc.font = { name: "Calibri", size: card.valSize || 13, bold: true, color: { argb: card.valClr } };
    vc.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    if (card.numFmt) vc.numFmt = card.numFmt;
  }

  wsUi.getRow(6).height = 7;

  // Row 7: Node Color & Trend Legend
  const NODE_SQUARE_STYLE = {
    healthy: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FF16A34A" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } } },
    watch:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFEAB308" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF111827" } } },
    aging:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFF97316" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } } },
    eol:     { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFDC2626" } }, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFFFFFFF" } } },
    offline: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } }, font: { name: "Calibri", size: 9, color: { argb: "FF64748B" } } },
  };
  _writeCompactLegendRow(
    wsUi,
    7,
    [
      { label: "Healthy (75–100%)", span: 2, ...NODE_SQUARE_STYLE.healthy },
      { label: "Watch (50–74%)",    span: 2, ...NODE_SQUARE_STYLE.watch   },
      { label: "Degraded (25–49%)", span: 2, ...NODE_SQUARE_STYLE.aging   },
      { label: "Urgent (0–24%)",    span: 2, ...NODE_SQUARE_STYLE.eol     },
      { label: "Empty Node (—)",    span: 2, ...NODE_SQUARE_STYLE.offline },
      { label: "▲ Worsening (7d)",  span: 3, fill: NOTE_ROW_FILL, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FFB91C1C" } } },
      { label: "▼ Improving (7d)",  span: 3, fill: NOTE_ROW_FILL, font: { name: "Calibri", size: 9, bold: true, color: { argb: "FF15803D" } } },
      { label: "HW Alarms, Downtime, Last PMS & CMS cells link directly to their respective history sheets", span: 4, fill: NOTE_ROW_FILL, font: { name: "Calibri", size: 8.5, italic: true, color: { argb: "FF475569" } } },
    ],
    uiCols.length,
  );

  wsUi.getRow(8).height = 7;

  // Row 9: Grouped Super-Headers
  const superRow = wsUi.getRow(9);
  superRow.height = 19;
  const superGroups = [
    { c1: 1,  c2: 4,  label: "ASSET",                     fill: "FF334155" },
    { c1: 5,  c2: 7,  label: "OVERALL HEALTH",            fill: "FF1E3A5F" },
    { c1: 8,  c2: 12, label: "POWER NODES (N1–N4)",       fill: "FF0F766E" },
    { c1: 13, c2: 15, label: "HARDWARE PILLARS",          fill: "FF1D4ED8" },
    { c1: 16, c2: 19, label: "RELIABILITY & MAINTENANCE", fill: "FF4338CA" },
    { c1: 20, c2: 21, label: "ENGINEERING ASSESSMENT",    fill: "FF0F172A" },
  ];
  for (const g of superGroups) {
    if (g.c2 > g.c1) wsUi.mergeCells(9, g.c1, 9, g.c2);
    const fill = { type: "pattern", pattern: "solid", fgColor: { argb: g.fill } };
    for (let col = g.c1; col <= g.c2; col++) {
      const c = superRow.getCell(col);
      c.fill = fill;
      c.border = {
        top: { style: "thin", color: { argb: "FF0F172A" } },
        bottom: { style: "thin", color: { argb: "FFFFFFFF" } },
        left: col === g.c1 ? { style: "thin", color: { argb: "FFFFFFFF" } } : undefined,
        right: col === g.c2 ? { style: "thin", color: { argb: "FFFFFFFF" } } : undefined,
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
    setC(3, inv.future_proofing?.is_legacy_commboard ? "2014" : "", { font: { name: "Calibri", size: 8.5, color: { argb: "FF64748B" } } });
    setC(4, _safeCell(inv.ip || ""), { font: { name: "Calibri", size: 9.5, color: { argb: "FF475569" } } });

    const tierLblKey = String(inv.tier_label || inv.tier || "offline").toLowerCase();
    const tierSt = TABLE_TIER_STYLE[tierLblKey] || TABLE_TIER_STYLE[String(inv.tier || "offline").toLowerCase()] || TABLE_TIER_STYLE.offline;
    setC(5, inv.tier_label || "Offline", { fill: tierSt.fill, font: tierSt.font });

    if (!isOff && inv.health_pct != null && Number.isFinite(Number(inv.health_pct))) {
      const hp = Math.round(Number(inv.health_pct) * 10) / 10;
      setC(6, hp, {
        numFmt: '0.0"%"',
        font: { name: "Calibri", size: 10, bold: true, color: tierSt.font.color },
      });
    } else if (isDecomm) {
      setC(6, "DECOMM", { font: { name: "Calibri", size: 9, bold: true, italic: true, color: { argb: "FF475569" } } });
    } else {
      setC(6, "OFF", { font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF64748B" } } });
    }

    const tDir = inv.trend?.direction || "stable";
    const trendTxt = isDecomm ? "—" : (tDir === "worsening" ? "▲" : (tDir === "improving" ? "▼" : "—"));
    const trendClr = isDecomm ? "FF94A3B8" : (tDir === "worsening" ? "FFB91C1C" : (tDir === "improving" ? "FF15803D" : "FF94A3B8"));
    setC(7, trendTxt, { font: { name: "Calibri", size: 9.5, bold: !isDecomm && tDir !== "stable", color: { argb: trendClr } } });

    const cfgStages = inv.future_proofing?.configured_stages ?? 0;
    const totBays = inv.future_proofing?.total_bays ?? 4;
    if (isDecomm) {
      setC(8, "DECOMM", { font: { name: "Calibri", size: 9, bold: true, italic: true, color: { argb: "FF64748B" } } });
    } else {
      setC(8, `${cfgStages}/${totBays}`, {
        font: { name: "Calibri", size: 9.5, bold: cfgStages < totBays, color: { argb: cfgStages === 0 ? "FF64748B" : cfgStages < totBays ? "FFC2410C" : "FF334155" } },
      });
    }

    // N1–N4 node health squares
    const nodeBySlave = new Map((inv.nodes || []).map((n) => [Number(n.slave), n]));
    for (let sl = 1; sl <= 4; sl++) {
      const st = nodeBySlave.get(sl);
      if (!st || !st.configured) {
        setC(8 + sl, "—", { fill: NODE_SQUARE_STYLE.offline.fill, font: NODE_SQUARE_STYLE.offline.font });
      } else {
        const sq = NODE_SQUARE_STYLE[st.tier] || NODE_SQUARE_STYLE.offline;
        const val = st.health_pct != null && Number.isFinite(Number(st.health_pct)) ? `${Math.round(Number(st.health_pct))}%` : "OFF";
        setC(8 + sl, val, { fill: sq.fill, font: sq.font });
      }
    }

    // Hardware pillars (IGBT, AC / K1, Cooling)
    [["igbt", 13], ["ac_switchgear", 14], ["cooling", 15]].forEach(([pk, cIdx]) => {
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
    setC(16, { formula: `'Alarms History'!${invCol}9`, result: hwCnt }, {
      numFmt: "#,##0",
      font: { name: "Calibri", size: 9.5, bold: hwCnt > 0, color: { argb: hwCnt > 0 ? "FFB91C1C" : "FF94A3B8" } },
    });

    const dtMin = dtTotalByInv[invNum] || 0;
    setC(17, { formula: `Downtime!${invCol}7`, result: dtMin }, {
      numFmt: '#,##0.0" m"',
      font: { name: "Calibri", size: 9.5, bold: dtMin >= 120, color: { argb: dtMin >= 120 ? "FFB91C1C" : (dtMin > 0 ? "FFC2410C" : "FF94A3B8") } },
    });

    const lpms = latestPmsByInv[invNum] || "—";
    setC(18, { formula: `'PMS History'!${invCol}7`, result: lpms }, {
      font: { name: "Calibri", size: 9.5, color: { argb: lpms !== "—" ? "FF15803D" : "FF94A3B8" } },
    });

    const cmsCnt = cmsCountByInv[invNum] || 0;
    setC(19, { formula: `'CMS History'!${invCol}6`, result: cmsCnt }, {
      numFmt: "#,##0",
      font: { name: "Calibri", size: 9.5, bold: cmsCnt >= 5, color: { argb: cmsCnt > 0 ? "FF334155" : "FF94A3B8" } },
    });

    const primaryText = _safeCell(inv.top_findings?.[0]?.text || "Nominal across all 4 hardware pillars");
    const primarySev = inv.top_findings?.[0]?.severity || "ok";
    const issueClr = primarySev === "urgent" ? "FFB91C1C" : (primarySev === "degraded" ? "FFC2410C" : (primarySev === "watch" ? "FF92400E" : "FF64748B"));
    setC(20, primaryText, {
      wrapText: true,
      font: { name: "Calibri", size: 9.5, italic: primarySev === "info", color: { argb: issueClr } },
    });

    const recAction = _safeCell(
      inv.recommended_actions?.[0]?.action ||
      (isDecomm
        ? "Decommissioned — electrically isolated; no restoration or PMS required."
        : (isOff ? "Inspect offline inverter / restore spare Power Blocks" : "Continue routine quarterly PMS")),
    );
    setC(21, recAction, {
      wrapText: true,
      font: { name: "Calibri", size: 9.5, color: { argb: "FF334155" } },
    });

    // Dynamic height so Primary Issue & Recommended Action never clip mid-sentence
    r.height = _calcRowHeightFromCells(
      [
        { text: primaryText, colW: uiCols[19].width, fontSize: 9.5 },
        { text: recAction,   colW: uiCols[20].width, fontSize: 9.5 },
      ],
      { minHeight: 22, maxHeight: 160, lineHeight: 14.2, pad: 8 },
    );
  });

  // Fleet Totals / Averages Footer Row
  const footerRowIdx = dataStartRow + invertersByUrgency.length;
  const fRow = wsUi.getRow(footerRowIdx);
  for (let col = 1; col <= uiCols.length; col++) {
    const fc = fRow.getCell(col);
    fc.fill = FOOTER_FILL;
    fc.font = FOOTER_FONT;
    fc.border = THIN_BORDER;
    fc.alignment = { vertical: "middle", horizontal: uiCols[col - 1].align, wrapText: col >= 20 };
  }
  fRow.getCell(1).value = "Σ";
  fRow.getCell(2).value = `FLEET (${invCount})`;
  fRow.getCell(5).value = "AVERAGE";
  if (activeHealthVals.length > 0) {
    fRow.getCell(6).value = { formula: `AVERAGE(F${dataStartRow}:F${dataEndRow})`, result: fleetAvgHealthNum };
    fRow.getCell(6).numFmt = '0.0"%"';
  } else {
    fRow.getCell(6).value = "—";
  }
  fRow.getCell(8).value = `${s.total_active_stages || 0}/${s.total_bays || invCount * 4}`;

  const _avgPillar = (pk) => {
    const vals = invertersByUrgency
      .filter((i) => i.tier !== "offline" && i.tier !== "decommissioned" && (i.future_proofing?.configured_stages ?? 0) > 0 && i.pillars?.[pk]?.health_pct != null)
      .map((i) => Math.round(Number(i.pillars[pk].health_pct)));
    return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : null;
  };
  [["M", "igbt", 13], ["N", "ac_switchgear", 14], ["O", "cooling", 15]].forEach(([colL, pk, cIdx]) => {
    const avg = _avgPillar(pk);
    if (avg != null && invertersByUrgency.length > 0) {
      fRow.getCell(cIdx).value = { formula: `AVERAGE(${colL}${dataStartRow}:${colL}${dataEndRow})`, result: avg };
      fRow.getCell(cIdx).numFmt = '0"%"';
    } else {
      fRow.getCell(cIdx).value = "—";
    }
  });
  if (invertersByUrgency.length > 0) {
    fRow.getCell(16).value = { formula: `SUM(P${dataStartRow}:P${dataEndRow})`, result: totalHwScoredFleet };
    fRow.getCell(16).numFmt = "#,##0";
    fRow.getCell(17).value = { formula: `SUM(Q${dataStartRow}:Q${dataEndRow})`, result: totalDtMinFleet };
    fRow.getCell(17).numFmt = '#,##0.0" m"';
    fRow.getCell(18).value = `${totalPmsFleet} PMS`;
    fRow.getCell(19).value = { formula: `SUM(S${dataStartRow}:S${dataEndRow})`, result: totalCmsFleet };
    fRow.getCell(19).numFmt = "#,##0";
  }
  const footerSummaryTxt = `${urgentCnt} Urgent · ${degradedCnt} Degraded · ${watchCnt} Watch · ${healthyCnt} Healthy · ${offlineCnt} Offline${decommCnt > 0 ? ` · ${decommCnt} Decomm.` : ""}`;
  const footerCapTxt = `Active Lost: -${lostMwStr} MW${decommCnt > 0 ? `  ·  Decomm.: -${decommMwStr} MW` : ""}  ·  Total Downtime: ${(totalDtMinFleet / 60).toFixed(1)} hrs`;
  fRow.getCell(20).value = footerSummaryTxt;
  fRow.getCell(21).value = footerCapTxt;
  fRow.height = _calcRowHeightFromCells(
    [
      { text: footerSummaryTxt, colW: uiCols[19].width, fontSize: 10, bold: true },
      { text: footerCapTxt,     colW: uiCols[20].width, fontSize: 10, bold: true },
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
    `${plantName} — ALL-TIME DAILY INVERTER HEALTH MATRIX`,
    `Newest date at top → Oldest at bottom · Hot DB & archive shards · RANKING: 1 = Healthiest → ${invCount} = Needs Most Attention · Latest row linked to Fleet Overview`,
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

  // Row 7: Latest Health % (live-linked to Fleet Overview Col F!)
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
      c.value = uiR ? { formula: `'Fleet Overview'!F${uiR}`, result: "DECOMM" } : "DECOMM";
      c.fill = HEALTH_CELL_STYLE.decommissioned.fill;
      c.font = HEALTH_CELL_STYLE.decommissioned.font;
    } else if (isOff) {
      c.value = uiR ? { formula: `'Fleet Overview'!F${uiR}`, result: "OFF" } : "OFF";
      c.fill = HEALTH_CELL_STYLE.offline.fill;
      c.font = HEALTH_CELL_STYLE.offline.font;
    } else {
      const hp = Math.round(Number(inv.health_pct) * 10) / 10;
      const st = _healthCellStyleFor(inv.tier, hp);
      c.value = uiR ? { formula: `'Fleet Overview'!F${uiR}`, result: hp } : hp;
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

  // Row 8: Status Tier (live-linked to Fleet Overview Col E!)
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
    c.value = uiR ? { formula: `'Fleet Overview'!E${uiR}`, result: lbl } : lbl;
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

  // Row 9: Active Nodes (live-linked to Fleet Overview Col H!)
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
    c.value = uiR ? { formula: `'Fleet Overview'!H${uiR}`, result: nodeTxt } : nodeTxt;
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
    `${plantName} — PREVENTIVE MAINTENANCE SERVICE (PMS) HISTORY`,
    "Newest period at top → Oldest at bottom · Quarterly (Q1–Q4), Annual Shutdown (AS) & Unscheduled Shutdown (US) · Uniform official plant PMS checklist",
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
    `${plantName} — CORRECTIVE MAINTENANCE & SPARE PARTS (CMS) HISTORY`,
    "Newest activity date at top → Oldest at bottom · Corrective repairs, spare part replacements & Power Block swaps · Blank dates omitted",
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
  const CMS_COL_W = 34;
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
    row.height = _calcRowHeightFromCells(rowWrapSpecs, { minHeight: 22, maxHeight: 380, lineHeight: 14.5, pad: 8 });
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
    `${plantName} — SOLAR-WINDOW ALARMS HISTORY (>= 5s)`,
    `Newest date at top → Oldest at bottom · Daytime (06:00–17:30 PHT) alarms >= 5s · Ranking: 1 = Most alarms → ${invCount} = Least · HW Alarms (Scored) links to Fleet Overview`,
  );

  _writeCompactLegendRow(
    wsAlarms,
    4,
    [
      { label: "0 Alarms (—)",              span: 1, fill: ALARM_COUNT_FILL.zero,   font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF166534" } }, borderColor: "FF86EFAC" },
      { label: "1–3 Alarms",                span: 1, fill: ALARM_COUNT_FILL.low,    font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FF854D0E" } }, borderColor: "FFFDE047" },
      { label: "4–5 Alarms",                span: 1, fill: ALARM_COUNT_FILL.medium, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFC2410C" } }, borderColor: "FFFDBA74" },
      { label: "6+ Alarms",                 span: 1, fill: ALARM_COUNT_FILL.high,   font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFB91C1C" } }, borderColor: "FFFCA5A5" },
      { label: "Red Bold = HW Degrading",   span: 2, fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } }, font: { name: "Calibri", size: 9.5, bold: true, color: { argb: "FFB91C1C" } }, borderColor: "FFEF4444" },
      { label: "Gray = Gen-Loss Only",      span: 2, fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFFF" } }, font: { name: "Calibri", size: 9.5, color: { argb: "FF374151" } }, borderColor: "FF94A3B8" },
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

  // Row 7: Total Critical Alarms (all solar-window >=5s generation-loss alarms)
  const rAlAll = wsAlarms.getRow(7);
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

  // Row 8: HW Degrading (Raw occurrences in table below)
  const rAlRaw = wsAlarms.getRow(8);
  rAlRaw.height = 19;
  const rAlRawLbl = rAlRaw.getCell(1);
  rAlRawLbl.value = "HW Degrading (Raw)";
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

  // Row 9: HW Alarms (Scored — 15-min deduped & post-reset, exact match & source for Fleet Overview Col P!)
  const rAlScored = wsAlarms.getRow(9);
  rAlScored.height = 20;
  const rAlScoredLbl = rAlScored.getCell(1);
  rAlScoredLbl.value = "HW Alarms (Scored)";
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
      rowWrapSpecs.push({ text: plainLines.join("\n"), colW: ALARM_COL_W, fontSize: 9, bold: true });
    });
    row.height = _calcRowHeightFromCells(rowWrapSpecs, { minHeight: 20, maxHeight: 395, lineHeight: 14.5, pad: 8 });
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
    `${plantName} — SOLAR-WINDOW FULL-INVERTER DOWNTIME`,
    `Newest date at top → Oldest at bottom · Daytime (06:00–17:30 PHT) minutes when all active nodes are simultaneously stopped by alarms · Ranking: 1 = Most downtime`,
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

/**
 * 2. Tidy 4-Sheet Single-Inverter Passport Workbook (.xlsx)
 *    - Sheet 1: Summary
 *    - Sheet 2: Nodes (N1-N4)
 *    - Sheet 3: Critical Alarms
 *    - Sheet 4: PMS & Spare Parts
 */
async function buildSingleInverterPassportXlsx(passportData, opts = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date();
  wb.calcProperties.fullCalcOnLoad = true;

  const plantName = String(opts?.plantName || "ADSI Solar Plant").trim().toUpperCase();
  const inv = passportData?.inverter || {};
  const invTag = `INV ${String(inv.inverter || "").padStart(2, "0")}`;
  const generatedPht = _fmtManilaTs(passportData?.generated_at_ms || Date.now());
  const pillars = Object.values(inv.pillars || {});

  // Sheet 1: Summary & Pillars
  const isPassDecomm = inv.tier === "decommissioned" || Boolean(inv.future_proofing?.is_decommissioned);
  const isPassOos = Boolean(inv.future_proofing?.is_out_of_service);
  const sumRows = [
    { item: `Inverter ${inv.inverter || ""}`, status: inv.tier_label || "Offline", health_pct: isPassDecomm ? "DECOMM" : (isPassOos ? "OFF" : inv.health_pct), detail: inv.top_findings?.[0]?.text || "Normal" },
    ...pillars.map((p) => ({
      item: p.label,
      status: p.tier_label,
      health_pct: isPassDecomm ? "—" : p.health_pct,
      detail: (p.findings || []).map((f) => f.text).join("; ") || (isPassDecomm ? "Decommissioned" : "Normal"),
    })),
  ];
  const passStatusSub = isPassDecomm
    ? `Decommissioned (${inv.future_proofing?.decommissioned_reason || "Retired"} · ${inv.future_proofing?.decommissioned_since || "—"})`
    : (isPassOos
        ? `Out of Service (${inv.future_proofing?.out_of_service_reason || "Incident"} · ${inv.future_proofing?.out_of_service_since || "—"} — Pending Replacement / Decommissioning)`
        : `Active Nodes: ${inv.future_proofing?.configured_stages ?? 0}/4`);
  _addCleanTableSheet(wb, {
    name: "Summary",
    title: `${plantName} — ${invTag} INVERTER HEALTH PASSPORT SUMMARY`,
    subtitle: `IP: ${inv.ip || "—"} · ${passStatusSub} · Window: ${passportData?.window_label || "All History"} · Generated ${generatedPht} PHT`,
    tabColor: "FF0F172A",
    tierColKey: "status",
    columns: [
      { key: "item", label: "Subsystem", width: 28 },
      { key: "status", label: "Status", width: 16, align: "center" },
      { key: "health_pct", label: "Health %", width: 12, numFmt: "0.0" },
      { key: "detail", label: "Findings", width: 68, wrap: true },
    ],
    rows: sumRows,
  });

  // Sheet 2: Nodes (N1-N4)
  const stageRows = (inv.nodes || []).map((st) => ({
    stage: `N${st.slave}`,
    status: st.tier === "decommissioned"
      ? "Decommissioned"
      : (st.configured ? (st.tier === "eol" ? "Urgent" : st.tier === "aging" ? "Degraded" : st.tier === "watch" ? "Watch" : st.tier === "healthy" ? "Healthy" : "Offline") : "Disabled"),
    health_pct: st.health_pct,
    temp_ci: st.temp_ci_c,
    peer_dt: st.peer_temp_delta_c,
    iac_imbal: st.iac_imbalance_pct,
    vac_imbal: st.vac_imbalance_pct,
    alarms: st.critical_alarm_episodes || 0,
    issue: st.top_issue || "",
  }));
  _addCleanTableSheet(wb, {
    name: "Nodes (N1-N4)",
    title: `${plantName} — ${invTag} POWER NODES BREAKDOWN (N1–N4)`,
    subtitle: "Per-node thermal delta, current/voltage imbalance, scored hardware alarms & top finding",
    tabColor: "FF16A34A",
    tierColKey: "status",
    columns: [
      { key: "stage", label: "Node", width: 9.5, align: "center" },
      { key: "status", label: "Status", width: 16, align: "center" },
      { key: "health_pct", label: "Health %", width: 12, numFmt: "0.0" },
      { key: "temp_ci", label: "TempCI °C", width: 13.5, numFmt: "0.0" },
      { key: "peer_dt", label: "Peer ΔT °C", width: 13.5, numFmt: "+0.0;-0.0;0.0" },
      { key: "iac_imbal", label: "Iac Imbal %", width: 14, numFmt: "0.00" },
      { key: "vac_imbal", label: "Vac Imbal %", width: 14, numFmt: "0.00" },
      { key: "alarms", label: "HW Alarms", width: 13, numFmt: "#,##0" },
      { key: "issue", label: "Top Finding", width: 56, wrap: true },
    ],
    rows: stageRows,
  });

  // Sheet 3: Critical Alarms (newest first)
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
    title: `${plantName} — ${invTag} SOLAR-WINDOW HARDWARE CRITICAL ALARMS`,
    subtitle: "Newest event at top · Genuine inverter hardware fault episodes (>= 5s, excluding external grid & night noise)",
    tabColor: "FFDC2626",
    tierColKey: "status",
    columns: [
      { key: "ts", label: "Date / Time", width: 19, align: "center" },
      { key: "stage", label: "Node", width: 9.5, align: "center" },
      { key: "code", label: "Code", width: 11, align: "center" },
      { key: "alarm", label: "Critical Alarm", width: 54, wrap: true },
      { key: "duration_min", label: "Duration (min)", width: 18, numFmt: "0.0" },
      { key: "status", label: "Status", width: 12, align: "center" },
    ],
    rows: alRows,
  });

  // Sheet 4: PMS & Spare Parts (newest first)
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
    title: `${plantName} — ${invTag} PMS & CORRECTIVE MAINTENANCE (CMS) LOG`,
    subtitle: "Newest activity at top · Preventive maintenance services, spare parts used & Power Block replacements",
    tabColor: "FF0D9488",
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

  const arrBuf = await wb.xlsx.writeBuffer();
  return Buffer.from(arrBuf);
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
  const rows = (igbtData?.nodes || []).map((n) => ({
    inverter: `Inverter ${n.inverter}`,
    stage: `N${n.slave}`,
    status: n.tier ? (n.tier === "eol" ? "Urgent" : n.tier === "aging" ? "Degraded" : n.tier === "watch" ? "Watch" : "Healthy") : "Offline",
    health_pct: n.health_score != null ? Math.round((100 - Number(n.health_score)) * 10) / 10 : null,
    frama: Number(n.frama_total ?? n.counts?.frama ?? 0),
    thermal: Number(n.thermal_trips ?? n.counts?.thermal ?? 0),
    pi_sat: Number(n.pi_ana_trips ?? n.counts?.pi_sat ?? 0),
    temp_c: n.temp_pe_now_c ?? n.current_state?.temp_c ?? null,
    iac_imbal: (() => {
      const v = n.imbalance_pct ?? n.current_state?.iac_imbalance_pct;
      return v != null && Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null;
    })(),
    yoy_drift: (() => {
      const v = n.yoy_drift_c ?? n.current_state?.temp_delta_yoy_c;
      return v != null && Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null;
    })(),
    last_event: n.last_event_motive_name || n.last_event?.motive_label || "—",
  }));

  _addCleanTableSheet(wb, {
    name: "IGBT Modules",
    title: `${plantName} — IGBT MODULE AGING & THERMAL DRIFT REPORT`,
    subtitle: `Window: ${winLbl} · Generated ${generatedPht} PHT`,
    tabColor: "FF1D4ED8",
    tierColKey: "status",
    columns: [
      { key: "inverter", label: "Inverter", width: 13.5 },
      { key: "stage", label: "Node", width: 9.5, align: "center" },
      { key: "status", label: "Status", width: 13, align: "center" },
      { key: "health_pct", label: "Health %", width: 12, numFmt: "0.0" },
      { key: "frama", label: "FRAMA", width: 10.5, numFmt: "#,##0" },
      { key: "thermal", label: "Thermal", width: 11, numFmt: "#,##0" },
      { key: "pi_sat", label: "PI Sat", width: 10, numFmt: "#,##0" },
      { key: "temp_c", label: "TempCI °C", width: 13.5, numFmt: "0.0" },
      { key: "iac_imbal", label: "Iac Imbal %", width: 14, numFmt: "0.00" },
      { key: "yoy_drift", label: "YoY Drift °C", width: 14.5, numFmt: "+0.00;-0.00;0.00" },
      { key: "last_event", label: "Last Event", width: 28, wrap: true },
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
  const rows = (ctData?.nodes || []).map((n) => ({
    inverter: `Inverter ${n.inverter}`,
    stage: `N${n.slave}`,
    status: n.tier ? (n.tier === "eol" ? "Urgent" : n.tier === "aging" ? "Degraded" : n.tier === "watch" ? "Watch" : "Healthy") : "Offline",
    health_pct: n.health_score != null ? Math.round((100 - Number(n.health_score)) * 10) / 10 : null,
    stops: Number(n.stop_count ?? n.counts?.contactor ?? 0),
    chatter: Number(n.chatter_count ?? n.counts?.chatter ?? 0),
    vac_imbal: (() => {
      const v = n.vac_imbalance_pct ?? n.current_state?.vac_imbalance_pct;
      return v != null && Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null;
    })(),
    conex_total: n.conex_lifetime ?? n.current_state?.conexiones_total ?? null,
    last_event: n.last_event_motive_name || n.last_event?.motive_label || "—",
  }));

  _addCleanTableSheet(wb, {
    name: "AC Contactor (K1)",
    title: `${plantName} — AC CONTACTOR (K1) WEAR & CHATTER REPORT`,
    subtitle: `Window: ${winLbl} · Generated ${generatedPht} PHT`,
    tabColor: "FF4338CA",
    tierColKey: "status",
    columns: [
      { key: "inverter", label: "Inverter", width: 13.5 },
      { key: "stage", label: "Node", width: 9.5, align: "center" },
      { key: "status", label: "Status", width: 13, align: "center" },
      { key: "health_pct", label: "Health %", width: 12, numFmt: "0.0" },
      { key: "stops", label: "K1 Stops", width: 12, numFmt: "#,##0" },
      { key: "chatter", label: "Chatter", width: 11, numFmt: "#,##0" },
      { key: "vac_imbal", label: "Vac Imbal %", width: 14, numFmt: "0.00" },
      { key: "conex_total", label: "Conex Lifetime", width: 18, numFmt: "#,##0" },
      { key: "last_event", label: "Last Event", width: 28, wrap: true },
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
