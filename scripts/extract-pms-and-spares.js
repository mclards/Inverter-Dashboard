"use strict";

/**
 * scripts/extract-pms-and-spares.js
 *
 * Extracts:
 *   1. Spare parts usage records from `docs/12-2026 Inverter Spare Parts.xlsx` ("Usage" sheet)
 *   2. Quarterly PMS schedule & checklist records from `docs/PMS/*.xlsx`
 *      (including populating no-schedule quarters 2025-Q1, 2025-Q2, and 2026-Q2 with dates
 *       and uniform PMS checklist procedures from `docs/PMS/Checklist/*.xlsx`)
 *
 * Writes compact, deterministic seed JSON to:
 *   - `server/data/maintenanceHistorySeed.json`
 *   - `backend/services/data/maintenanceHistorySeed.json`
 */

const fs = require("fs");
const path = require("path");
const ExcelJS = require("exceljs");

const REPO_ROOT = path.resolve(__dirname, "..");
const SPARES_XLSX = path.join(REPO_ROOT, "docs", "12-2026 Inverter Spare Parts.xlsx");
const PMS_DIR = path.join(REPO_ROOT, "docs", "PMS");
const OUT_SERVER = path.join(REPO_ROOT, "server", "data", "maintenanceHistorySeed.json");
const OUT_BACKEND = path.join(REPO_ROOT, "backend", "services", "data", "maintenanceHistorySeed.json");

const UNIFORM_PMS_CHECKLIST_SUMMARY =
  "Uniform Quarterly PMS Checklist: " +
  "(1) LOTO Shutdown & Zero-Voltage Check; " +
  "(2) Air Filter Replacement, Grille Cleaning & Vent Fan / XDFVM-L Voltage Test; " +
  "(3) Interior Dust & Dampness Cleaning; " +
  "(4) Noise & Vibration Check; " +
  "(5) DC/AC/LVRT/Varistor Voltage Readings; " +
  "(6) IR Thermal Scan & Terminal Torque Verification; " +
  "(7) Cabinet, Door & Cable Seal Inspection; " +
  "(8) Stop-Motive Review & Re-energization.";

function cellText(v) {
  if (v == null) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    if (v.richText) return v.richText.map((t) => t.text).join("");
    if (v.result !== undefined) {
      return v.result instanceof Date ? v.result.toISOString().slice(0, 10) : String(v.result);
    }
    if (v.text) return String(v.text);
    return "";
  }
  return String(v).replace(/\s+/g, " ").trim();
}

function manilaDateToMs(ymd, hour = 10) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ""));
  if (!m) return null;
  // Convert Manila local (UTC+8) to UTC ms
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hour - 8, 0, 0, 0);
}

function mapPartToSubsystem(partCode, desc) {
  const c = String(partCode || "").toUpperCase();
  const d = String(desc || "").toUpperCase();
  if (c === "INV-PB" || d.includes("POWER BLOCK")) return "igbt";
  if (
    c.includes("CTR") || c.includes("GFCI") || c.includes("RES-CAP") ||
    c.includes("TMR") || c.includes("RLY") || d.includes("CONTACTOR")
  ) return "ac_switchgear";
  if (c.includes("FAN") || d.includes("FAN") || d.includes("VENTILATOR")) return "cooling";
  if (
    c.includes("FUSE-DC") || c.includes("SRG-1000") ||
    d.includes("SCB FUSE") || d.includes("SURGE DC") || d.includes("FSAC") || d.includes("FCMC")
  ) return "dc_insulation";
  return "control_comms";
}

function parseSingleNodeFromRemarks(remarks) {
  const s = String(remarks || "");
  if (!s) return 0;
  // Multi-node mentions ("Nodes 1 and 2", "Node 1, 2, and 3") stay at inverter level (0) with notes intact
  if (/nodes?\s+\d+\s*(?:,|&|and)/i.test(s)) return 0;
  const m1 = /node\s*([1-4])\b/i.exec(s);
  if (m1) return Number(m1[1]);
  const m2 = /replacement\s+for\s+([1-4])\b/i.exec(s);
  if (m2) return Number(m2[1]);
  return 0;
}

function parseInverterListText(txt) {
  const nums = [];
  const matches = String(txt || "").match(/\d+/g) || [];
  for (const raw of matches) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1 && n <= 27 && !nums.includes(n)) nums.push(n);
  }
  return nums;
}

async function extractSpareParts() {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(SPARES_XLSX);
  const ws = wb.getWorksheet("Usage");
  if (!ws) throw new Error('Missing "Usage" sheet in Spare Parts workbook');

  const records = [];
  for (let r = 3; r <= ws.rowCount; r++) {
    const dateInst = cellText(ws.getRow(r).getCell(3).value);
    const partCode = cellText(ws.getRow(r).getCell(4).value);
    const desc = cellText(ws.getRow(r).getCell(5).value);
    const qtyRaw = cellText(ws.getRow(r).getCell(6).value);
    const unit = cellText(ws.getRow(r).getCell(7).value) || "pc";
    const invRaw = cellText(ws.getRow(r).getCell(8).value);
    const remarks = cellText(ws.getRow(r).getCell(9).value);
    const dateBroken = cellText(ws.getRow(r).getCell(10).value);

    if (!dateInst || !partCode) continue;
    const inv = Number(invRaw);
    const tsMs = manilaDateToMs(dateInst, 10);
    if (!Number.isFinite(inv) || inv < 1 || inv > 27 || !tsMs) continue;

    const qty = Number(qtyRaw) > 0 ? Number(qtyRaw) : 1;
    const slave = parseSingleNodeFromRemarks(remarks);
    const subsystem = mapPartToSubsystem(partCode, desc);

    const noteParts = [`Part: ${desc} (${partCode}) · Qty: ${qty} ${unit}`];
    if (remarks) noteParts.push(`Remarks: ${remarks}`);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateBroken)) noteParts.push(`Broken: ${dateBroken}`);

    records.push({
      source_key: `spare:r${r}:${dateInst}:inv${inv}:${partCode}`,
      record_type: "spare_part",
      inverter: inv,
      slave,
      subsystem,
      part_code: partCode,
      qty,
      action_type: `Replaced ${desc} (${partCode} ×${qty})`,
      notes: noteParts.join(" | "),
      performed_by: "Inverter Engineer",
      performed_at_date: dateInst,
      performed_at_ms: tsMs,
      reset_baseline: 0,
    });
  }
  return records;
}

async function extractQuarterlyScheduleSheet(filePath, quarterTag) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const ws = wb.getWorksheet("Quarterly");
  if (!ws) throw new Error(`Missing "Quarterly" sheet in ${path.basename(filePath)}`);

  // Map inverter -> latest scheduled date in this quarterly sheet
  const invDateMap = new Map();
  for (let r = 20; r <= Math.min(ws.rowCount, 60); r++) {
    const dateStr = cellText(ws.getRow(r).getCell(4).value);
    const locStr = cellText(ws.getRow(r).getCell(6).value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !locStr) continue;
    for (const inv of parseInverterListText(locStr)) {
      invDateMap.set(inv, dateStr);
    }
  }
  return { quarterTag, invDateMap };
}

async function extract2025Q3AndQ4() {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path.join(PMS_DIR, "Inverter Maintenance Schedule  2025.xlsx"));
  const ws = wb.getWorksheet("Sheet2");
  if (!ws) throw new Error('Missing "Sheet2" in Inverter Maintenance Schedule  2025.xlsx');

  const monthByCol = {};
  const weekByCol = {};
  for (let c = 3; c <= 26; c++) {
    monthByCol[c] = cellText(ws.getRow(18).getCell(c).value);
    weekByCol[c] = cellText(ws.getRow(19).getCell(c).value);
  }

  // Exact representative dates for 2025 Q3 week slots (anchored to 2025-08-23 from 2025-Q3 Checklist for INV 19)
  const q3WeekDate = {
    "JULY|W3":      { default: "2025-07-16" },
    "JULY|W4":      { 13: "2025-07-23", 14: "2025-07-23", 15: "2025-07-24", 16: "2025-07-24", 17: "2025-07-25", 18: "2025-07-25", default: "2025-07-24" },
    "AUGUST|W2":    { 1: "2025-08-12", 2: "2025-08-12", 3: "2025-08-13", 4: "2025-08-13", 24: "2025-08-14", 25: "2025-08-14", default: "2025-08-13" },
    "AUGUST|W3":    { 7: "2025-08-19", 9: "2025-08-20", 10: "2025-08-20", default: "2025-08-19" },
    "AUGUST|W4":    { 19: "2025-08-23", 20: "2025-08-23", default: "2025-08-23" },
    "SEPTEMBER|W1": { 8: "2025-09-03", 11: "2025-09-04", 12: "2025-09-04", default: "2025-09-03" },
    "SEPTEMBER|W3": { 21: "2025-09-17", 22: "2025-09-17", 23: "2025-09-18", default: "2025-09-17" },
    "SEPTEMBER|W4": { 26: "2025-09-24", 27: "2025-09-24", default: "2025-09-24" },
  };

  const q3Map = new Map();
  const q4Map = new Map();

  for (let r = 20; r <= 46; r++) {
    const inv = Number(cellText(ws.getRow(r).getCell(2).value));
    if (!Number.isFinite(inv) || inv < 1 || inv > 27) continue;

    for (let c = 3; c <= 14; c++) {
      const v = cellText(ws.getRow(r).getCell(c).value);
      const argb = ws.getRow(r).getCell(c).fill?.fgColor?.argb || "";
      if (v || argb === "FF00B050" || argb === "FFFFC000") {
        const key = `${monthByCol[c]}|${weekByCol[c]}`;
        const slot = q3WeekDate[key];
        const dateStr = slot ? (slot[inv] || slot.default) : "2025-08-15";
        q3Map.set(inv, { date: dateStr, weekNote: `${monthByCol[c]} ${weekByCol[c]}` });
      }
    }
    for (let c = 15; c <= 26; c++) {
      const v = cellText(ws.getRow(r).getCell(c).value);
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) q4Map.set(inv, v);
    }
  }
  return { q3Map, q4Map };
}

function makePmsRecord(quarterTag, inv, dateStr, sourceNote) {
  return {
    source_key: `pms:${quarterTag}:inv${inv}`,
    record_type: "pms",
    inverter: inv,
    slave: 0,
    subsystem: "all",
    part_code: `PMS-${quarterTag}`,
    qty: 1,
    action_type: `Quarterly PMS (${quarterTag})`,
    notes: `${sourceNote} | ${UNIFORM_PMS_CHECKLIST_SUMMARY}`,
    performed_by: "Clariden D. Montaño (Inverter Engineer)",
    performed_at_date: dateStr,
    performed_at_ms: manilaDateToMs(dateStr, 9),
    reset_baseline: 0,
  };
}

async function extractAllPms() {
  const records = [];

  // 1. 2025-Q1 (no schedule sheet — populated quarter date)
  for (let inv = 1; inv <= 27; inv++) {
    records.push(makePmsRecord("2025-Q1", inv, "2025-02-15", "Date populated (no Q1 2025 schedule sheet)"));
  }
  // 2. 2025-Q2 (no schedule sheet — populated quarter date)
  for (let inv = 1; inv <= 27; inv++) {
    records.push(makePmsRecord("2025-Q2", inv, "2025-05-15", "Date populated (no Q2 2025 schedule sheet)"));
  }

  // 3 & 4. 2025-Q3 & 2025-Q4 from 2025 schedule
  const { q3Map, q4Map } = await extract2025Q3AndQ4();
  for (let inv = 1; inv <= 27; inv++) {
    const q3 = q3Map.get(inv);
    records.push(makePmsRecord(
      "2025-Q3",
      inv,
      q3 ? q3.date : "2025-08-15",
      q3 ? `2025 PMS Schedule (${q3.weekNote})` : "2025 Q3 PMS",
    ));
  }
  for (let inv = 1; inv <= 27; inv++) {
    const d = q4Map.get(inv) || "2025-11-12";
    records.push(makePmsRecord("2025-Q4", inv, d, "2025 Q4 PMS Schedule"));
  }

  // 5. 2026-Q1 from Q1 2026 schedule
  const q1_2026 = await extractQuarterlyScheduleSheet(
    path.join(PMS_DIR, "Inverter Maintenance Schedule - Q1 - 2026.xlsx"),
    "2026-Q1",
  );
  for (let inv = 1; inv <= 27; inv++) {
    const d = q1_2026.invDateMap.get(inv) || "2026-02-16";
    records.push(makePmsRecord("2026-Q1", inv, d, "2026 Q1 PMS Schedule"));
  }

  // 6. 2026-Q2 (no schedule file — populated from 2026-Q2 Checklist date 2026-05-11)
  for (let inv = 1; inv <= 27; inv++) {
    records.push(makePmsRecord(
      "2026-Q2",
      inv,
      "2026-05-11",
      "Date populated from Q2 2026 Checklist (no Q2 2026 schedule sheet)",
    ));
  }

  // 7. 2026-Q3 from Q3 2026 schedule
  const q3_2026 = await extractQuarterlyScheduleSheet(
    path.join(PMS_DIR, "Inverter Maintenance Schedule - Q3 - 2026.xlsx"),
    "2026-Q3",
  );
  for (let inv = 1; inv <= 27; inv++) {
    const d = q3_2026.invDateMap.get(inv) || "2026-07-22";
    records.push(makePmsRecord("2026-Q3", inv, d, "2026 Q3 PMS Schedule"));
  }

  // 8. 2026-Q4 from Q4 2026 schedule (26 active inverters; INV 19 offline 0/4)
  const q4_2026 = await extractQuarterlyScheduleSheet(
    path.join(PMS_DIR, "Inverter Maintenance Schedule - Q4 - 2026.xlsx"),
    "2026-Q4",
  );
  for (let inv = 1; inv <= 27; inv++) {
    const d = q4_2026.invDateMap.get(inv);
    if (!d) continue; // INV 19 not scheduled in Q4 2026 (offline 0/4)
    records.push(makePmsRecord("2026-Q4", inv, d, "2026 Q4 PMS Schedule"));
  }

  return records;
}

/**
 * Operator-confirmed brand-new replacement Power Blocks not listed in the
 * 2025–Sep 2026 Usage sheet (verified by original-vs-newer serial number
 * and near-zero lifetime energy/Conex counters in adsi.db).
 */
function extractConfirmedNewPowerBlocks() {
  const entries = [
    {
      source_key: "pb-new:inv10:n1",
      inverter: 10,
      slave: 1,
      dateStr: "2026-05-12",
      origSerial: "400152915R01",
      note: "Confirmed very new Power Block on Node 1 (verifiable via serial change from original 400152915R01 to newer factory serial; low lifetime energy & Conex cycles vs siblings).",
    },
    {
      source_key: "pb-new:inv9:n3",
      inverter: 9,
      slave: 3,
      dateStr: "2026-11-11",
      origSerial: "400152A17R53",
      note: "Confirmed very new Power Block on Node 3 (verifiable via serial change from original 400152A17R53 to newer factory serial; commissioned 2026-11-11).",
    },
    {
      source_key: "pb-new:inv14:n3",
      inverter: 14,
      slave: 3,
      dateStr: "2026-11-11",
      origSerial: "400152A17R33",
      note: "Confirmed very new Power Block on Node 3 (verifiable via serial change from original 400152A17R33 to newer factory serial; commissioned 2026-11-11).",
    },
    {
      source_key: "pb-new:inv14:n4",
      inverter: 14,
      slave: 4,
      dateStr: "2026-11-11",
      origSerial: "400152A17R34",
      note: "Confirmed very new Power Block on Node 4 (verifiable via serial change from original 400152A17R34 to newer factory serial; commissioned 2026-11-11).",
    },
  ];
  return entries.map((e) => ({
    source_key: e.source_key,
    record_type: "spare_part",
    inverter: e.inverter,
    slave: e.slave,
    subsystem: "igbt",
    part_code: "INV-PB",
    qty: 1,
    action_type: "Installed New Power Block (INV-PB ×1)",
    notes: `Part: Power Block (INV-PB) · Qty: 1 set | ${e.note}`,
    performed_by: "Clariden D. Montaño (Inverter Engineer)",
    performed_at_date: e.dateStr,
    performed_at_ms: manilaDateToMs(e.dateStr, 10),
    reset_baseline: 0,
  }));
}

async function main() {
  const spareRecords = [...(await extractSpareParts()), ...extractConfirmedNewPowerBlocks()];
  const pmsRecords = await extractAllPms();

  const payload = {
    version: 1,
    generated_at: new Date().toISOString(),
    uniform_pms_checklist: UNIFORM_PMS_CHECKLIST_SUMMARY,
    counts: {
      spare_parts: spareRecords.length,
      pms: pmsRecords.length,
      total: spareRecords.length + pmsRecords.length,
    },
    records: [...spareRecords, ...pmsRecords].sort((a, b) => a.performed_at_ms - b.performed_at_ms || a.inverter - b.inverter),
  };

  for (const outPath of [OUT_SERVER, OUT_BACKEND]) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  }

  console.log(`Extracted ${spareRecords.length} spare-part records + ${pmsRecords.length} PMS records = ${payload.counts.total} total`);
  console.log("Wrote:", OUT_SERVER);
  console.log("Wrote:", OUT_BACKEND);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
