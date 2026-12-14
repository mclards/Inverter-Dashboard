"use strict";

const assert = require("assert");
const vm = require("vm");
const ExcelJS = require("exceljs");
const { buildFleetInverterHealthXlsx } = require("../inverterHealthXlsx");

async function run() {
  const statuses = [
    ["healthy", "Healthy", "GREEN"], ["watch", "Watch", "YELLOW ALERT"],
    ["aging", "Degraded", "RED FLAG"], ["eol", "Urgent", "RED FLAG"],
    ["offline", "Offline", "RED FLAG"], ["decommissioned", "Decommissioned", "RED FLAG"],
    ["offline", "Out of Service", "RED FLAG"],
  ];
  const inverters = statuses.map(([tier, label], index) => ({
    inverter: index + 1, tier, tier_label: label, health_pct: tier === "offline" ? null : 60,
    future_proofing: { configured_stages: tier === "offline" ? 0 : 4, total_bays: 4, is_out_of_service: label === "Out of Service" },
    critical_alarms: { total_episodes: index === 0 ? 3 : 0 },
    pillars: {}, nodes: [], top_findings: [], recommended_actions: [],
  }));
  const episodes = ["2024-01-10", "2025-12-10", "2026-12-10"].map(date => ({
    date, month: date.slice(0, 7), ts: Date.parse(`${date}T04:00:00Z`),
    inverter: 1, node: 1, bit: 0, hex: "0001H", label: "Test fault",
  }));
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildFleetInverterHealthXlsx({
    generated_at_ms: Date.parse("2026-12-14T04:00:00Z"),
    history_coverage: { earliest_date: "2024-01-10" }, inverters,
    export_events: { critical_alarms_trend: { episodes, resets: [] } },
  }));

  const scorecard = wb.getWorksheet("Fleet Scorecard");
  for (let r = 9; r < 9 + inverters.length; r++) {
    const row = scorecard.getRow(r);
    const n = Number(row.getCell(2).text.replace("INV ", ""));
    const expected = statuses[n - 1][2];
    const alert = row.getCell(5).value;
    // Evaluate the emitted Excel IF/OR expression against actual workbook cells.
    // Cached values alone hid the original recalculation regression.
    const expression = alert.formula.replace(/"(?:[^"]|"")*"|[A-Z]+\d+|=/g, token => {
      if (token[0] === '"') return token;
      if (token === "=") return "===";
      return JSON.stringify(scorecard.getCell(token).value);
    });
    const calculated = vm.runInNewContext(expression, { IF: (cond, yes, no) => cond ? yes : no, OR: (...args) => args.some(Boolean) });
    assert.strictEqual(alert.result, expected, `cached alert for ${row.getCell(4).text}`);
    assert.strictEqual(calculated, expected, `recalculated alert for ${row.getCell(4).text}`);
  }

  const trend = wb.getWorksheet("Critical Alarms Trend");
  const headers = {};
  trend.getRow(26).eachCell((cell, col) => { headers[cell.text] = col; });
  assert.ok(headers["Dec 26*"], "current report month must remain present after 24 months");
  assert.strictEqual(headers.Total - 4, 36, "all 36 history months must be retained");
  let invRow;
  trend.eachRow(row => { if (row.getCell(2).value === "INV 01") invRow = row; });
  const total = invRow.getCell(headers.Total).value;
  const range = /^SUM\(([A-Z]+)(\d+):([A-Z]+)(\d+)\)$/.exec(total.formula);
  assert.ok(range);
  let recalculated = 0;
  for (let c = trend.getColumn(range[1]).number; c <= trend.getColumn(range[3]).number; c++) {
    recalculated += Number(trend.getCell(Number(range[2]), c).value) || 0;
  }
  assert.strictEqual(recalculated, episodes.length, "formula must count every confirmed episode");
  assert.strictEqual(total.result, recalculated, "cached total must agree after Excel recalculation");
  assert.strictEqual(invRow.getCell(headers["Dec 26*"]).value, 1);
  console.log("inverterHealthWorkbookRegression.test.js: PASS (all alert tiers; 36-month totals)");
}
run().catch(error => { console.error(error); process.exitCode = 1; });
