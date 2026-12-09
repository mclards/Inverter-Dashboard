"use strict";

/**
 * inverterHealthXlsx.js — Multi-Sheet ExcelJS Workbook Generators for Asset Health
 *
 * Exports EVERYTHING in styled .xlsx format:
 *   1. buildFleetInverterHealthXlsx(fleetData, opts)
 *      → 7-sheet executive & engineering workbook:
 *        - Sheet 1: Executive Summary (Plant KPIs + 27-inverter ranked leaderboard)
 *        - Sheet 2: All Stages (N1-N4) (108-bay hardware matrix)
 *        - Sheet 3: Critical Alarms (archive-aware hardware-fault & critical episodes)
 *        - Sheet 4: Critical Stop Reasons (archive-aware std + vendor SCOPE + lifetime hist)
 *        - Sheet 5: Thermal & DC Analytics (peer ΔT, TempINT, YoY, derating, Zpos/Zneg, yield)
 *        - Sheet 6: Control, FW & Capacity (commboard gen, FW, RTC, availability, APC verify)
 *        - Sheet 7: Maintenance & Action Plan (maintenance ledger + prioritized spares tally)
 *   2. buildSingleInverterPassportXlsx(passportData, opts)
 *      → 5-sheet deep-dive workbook for one inverter (Summary & 6 Pillars, 4-Stage Matrix,
 *        Critical Alarms, Critical Stops, Trend History & Maintenance Log)
 *   3. buildIgbtFleetXlsx(igbtFleetData, opts)
 *      → Styled IGBT Modules Fleet workbook
 *   4. buildContactorFleetXlsx(contactorFleetData, opts)
 *      → Styled AC Contactor (K1) Fleet workbook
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
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

const THEME = {
  titleFill:  { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } },
  titleFont:  { name: "Calibri", size: 13, bold: true, color: { argb: "FFFFFFFF" } },
  subFill:    { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E293B" } },
  subFont:    { name: "Calibri", size: 10, italic: true, color: { argb: "FFCBD5E1" } },
  hdrFill:    { type: "pattern", pattern: "solid", fgColor: { argb: "FF1D4ED8" } },
  hdrFont:    { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } },
  zebraFill:  { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } },
  border: {
    top:    { style: "thin", color: { argb: "FFD1D5DB" } },
    left:   { style: "thin", color: { argb: "FFD1D5DB" } },
    bottom: { style: "thin", color: { argb: "FFD1D5DB" } },
    right:  { style: "thin", color: { argb: "FFD1D5DB" } },
  },
  tierStyle: {
    eol:     { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFB91C1C" } } },
    urgent:  { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFB91C1C" } } },
    aging:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFEDD5" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFC2410C" } } },
    degraded:{ fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFEDD5" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFC2410C" } } },
    watch:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF9C3" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFA16207" } } },
    healthy: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFDCFCE7" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF15803D" } } },
    offline: { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FF475569" } } },
    critical:{ fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFB91C1C" } } },
    fault:   { fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFEDD5" } }, font: { name: "Calibri", size: 10, bold: true, color: { argb: "FFC2410C" } } },
  },
};

function _addStyledTableSheet(wb, { name, title, subtitle, columns, rows, tierColKey = null }) {
  const ws = wb.addWorksheet(name.slice(0, 31));
  const colCount = Math.max(1, columns.length);

  // Row 1: Banner Title
  ws.mergeCells(1, 1, 1, colCount);
  const titleCell = ws.getCell(1, 1);
  titleCell.value = _safeCell(title);
  titleCell.fill = THEME.titleFill;
  titleCell.font = THEME.titleFont;
  titleCell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  ws.getRow(1).height = 26;

  // Row 2: Subtitle / Metadata
  ws.mergeCells(2, 1, 2, colCount);
  const subCell = ws.getCell(2, 1);
  subCell.value = _safeCell(subtitle);
  subCell.fill = THEME.subFill;
  subCell.font = THEME.subFont;
  subCell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
  ws.getRow(2).height = 20;

  // Row 3: Column Headers
  const hdrRow = ws.getRow(3);
  hdrRow.height = 24;
  columns.forEach((col, i) => {
    const cell = hdrRow.getCell(i + 1);
    cell.value = col.label;
    cell.fill = THEME.hdrFill;
    cell.font = THEME.hdrFont;
    cell.border = THEME.border;
    cell.alignment = { vertical: "middle", horizontal: col.align || "center", wrapText: true };
  });

  // Data rows
  rows.forEach((rowObj, rIdx) => {
    const r = ws.getRow(4 + rIdx);
    const isZebra = rIdx % 2 === 1;
    columns.forEach((col, cIdx) => {
      const cell = r.getCell(cIdx + 1);
      const raw = rowObj[col.key];
      cell.value = _safeCell(raw);
      cell.font = { name: "Calibri", size: 10, color: { argb: "FF0F172A" } };
      cell.border = THEME.border;
      if (isZebra) cell.fill = THEME.zebraFill;
      if (col.numFmt && typeof raw === "number" && Number.isFinite(raw)) {
        cell.numFmt = col.numFmt;
      }
      cell.alignment = {
        vertical: "middle",
        horizontal: col.align || (typeof raw === "number" ? "right" : "left"),
        wrapText: Boolean(col.wrap),
      };

      if (tierColKey && col.key === tierColKey && raw != null) {
        const tKey = String(raw).trim().toLowerCase();
        const st = THEME.tierStyle[tKey];
        if (st) {
          cell.fill = st.fill;
          cell.font = st.font;
          cell.alignment = { vertical: "middle", horizontal: "center" };
        }
      }
    });
  });

  // Column widths, freeze pane & autofilter
  columns.forEach((col, i) => {
    let maxLen = String(col.label || "").length;
    for (let rIdx = 0; rIdx < Math.min(rows.length, 250); rIdx++) {
      const v = rows[rIdx][col.key];
      if (v != null) maxLen = Math.max(maxLen, Math.min(col.maxWidth || 48, String(v).length));
    }
    ws.getColumn(i + 1).width = Math.max(col.minWidth || 10, Math.min(col.maxWidth || 50, col.width || (maxLen + 4)));
  });

  ws.views = [{ state: "frozen", ySplit: 3 }];
  ws.autoFilter = {
    from: { row: 3, column: 1 },
    to: { row: Math.max(3, 3 + rows.length), column: colCount },
  };
  return ws;
}

/**
 * 1. Complete 7-Sheet Whole-Inverter Health & Future-Proofing Workbook (.xlsx)
 */
async function buildFleetInverterHealthXlsx(fleetData, opts = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date(fleetData?.generated_at_ms || Date.now());

  const plantName = String(opts.plantName || "ADSI Solar Plant");
  const genTime = _fmtManilaTs(fleetData?.generated_at_ms || Date.now());
  const winLabel = fleetData?.window_label || (fleetData?.all_history ? "All History" : `${fleetData?.rolling_window_days || 90} days`);
  const cov = fleetData?.history_coverage || {};
  const s = fleetData?.summary || {};
  const subtitle = `${plantName} | Generated: ${genTime} (Asia/Manila) | Assessment Window: ${winLabel} | History Span: ${cov.earliest_date || "N/A"} (${cov.archive_shard_count || 0} archive shards, ${cov.daily_report_days || 0} report days) | Excluded Non-Critical Alarms: 0x0001, 0x0002, 0x1000, 0x2000, 0x8000`;

  const inverters = fleetData?.inverters || [];
  const expEvents = fleetData?.export_events || {};

  // ── Sheet 1: Executive Summary & 27-Inverter Priority Leaderboard ──
  const s1Rows = inverters.map((inv, idx) => ({
    rank: idx + 1,
    inverter: `INV ${String(inv.inverter).padStart(2, "0")}`,
    ip: inv.ip,
    tier: inv.tier_label,
    health_pct: inv.health_pct,
    risk_score: inv.risk_score,
    delta_7d: inv.trend?.delta_7d,
    trend_dir: inv.trend?.direction || "new",
    stages: `${inv.future_proofing.configured_stages}/${inv.future_proofing.total_bays}`,
    online_stages: inv.future_proofing.online_stages,
    lost_kw: inv.future_proofing.lost_capacity_kw,
    at_risk_kw: inv.future_proofing.at_risk_capacity_kw,
    igbt_risk: inv.pillars.igbt.risk,
    ac_risk: inv.pillars.ac_switchgear.risk,
    cooling_risk: inv.pillars.cooling.risk,
    dc_risk: inv.pillars.dc_insulation.risk,
    control_risk: inv.pillars.control_comms.risk,
    capacity_risk: inv.pillars.capacity_redundancy.risk,
    crit_alarms: inv.critical_alarms.total_episodes,
    live_alarms: inv.critical_alarms.live_labels.join(" | "),
    commboard: inv.future_proofing.commboard_label,
    top_findings: inv.top_findings.slice(0, 3).map((f) => f.text).join(" ; "),
    actions: inv.recommended_actions.slice(0, 3).map((a) => a.action).join(" ; "),
    spares: inv.future_proofing.spares_suggested.join(" | "),
  }));

  const s1Cols = [
    { key: "rank", label: "Priority", width: 9, align: "center" },
    { key: "inverter", label: "Inverter", width: 10, align: "center" },
    { key: "ip", label: "IP Address", width: 15, align: "center" },
    { key: "tier", label: "Status", width: 12, align: "center" },
    { key: "health_pct", label: "Health %", width: 11, numFmt: "0.0" },
    { key: "risk_score", label: "Risk Score", width: 11, numFmt: "0.0" },
    { key: "delta_7d", label: "7d Risk Δ", width: 10, numFmt: "+0.0;-0.0;0.0" },
    { key: "trend_dir", label: "Trend", width: 12, align: "center" },
    { key: "stages", label: "Active Bays", width: 11, align: "center" },
    { key: "online_stages", label: "Online Now", width: 11, align: "center" },
    { key: "lost_kw", label: "Lost Cap (kW)", width: 13, numFmt: "#,##0.0" },
    { key: "at_risk_kw", label: "At-Risk (kW)", width: 13, numFmt: "#,##0.0" },
    { key: "igbt_risk", label: "IGBT Risk", width: 11, numFmt: "0.0" },
    { key: "ac_risk", label: "AC/K1 Risk", width: 11, numFmt: "0.0" },
    { key: "cooling_risk", label: "Cooling Risk", width: 12, numFmt: "0.0" },
    { key: "dc_risk", label: "DC/Insul Risk", width: 13, numFmt: "0.0" },
    { key: "control_risk", label: "Ctrl/Comm Risk", width: 14, numFmt: "0.0" },
    { key: "capacity_risk", label: "Capacity Risk", width: 13, numFmt: "0.0" },
    { key: "crit_alarms", label: "Crit Alarms", width: 11, align: "right" },
    { key: "live_alarms", label: "Live Critical Alarms", width: 28, wrap: true },
    { key: "commboard", label: "Commboard Gen", width: 26 },
    { key: "top_findings", label: "Primary Degradation Findings", width: 48, wrap: true },
    { key: "actions", label: "Recommended Actions", width: 48, wrap: true },
    { key: "spares", label: "Suggested Spares", width: 32, wrap: true },
  ];

  const ws1 = _addStyledTableSheet(wb, {
    name: "Executive Summary",
    title: `Whole-Inverter Health & Future-Proofing Report — ${s.attention_needed_count || 0} of ${s.total_inverters || 0} Inverters Need Attention (Urgent: ${s.urgent_count || 0}, Degraded: ${s.degraded_count || 0}, Watch: ${s.watch_count || 0}, Healthy: ${s.healthy_count || 0}, Offline: ${s.offline_count || 0})`,
    subtitle,
    columns: s1Cols,
    rows: s1Rows,
    tierColKey: "tier",
  });

  // Append Plant Summary KPI footer block below the leaderboard
  const kpiStartRow = 5 + s1Rows.length;
  ws1.getCell(kpiStartRow, 1).value = "PLANT FUTURE-PROOFING KPI SUMMARY";
  ws1.getCell(kpiStartRow, 1).font = { name: "Calibri", size: 11, bold: true, color: { argb: "FF1D4ED8" } };
  const kpiPairs = [
    ["Fleet Avg Health %", s.fleet_avg_health_pct ?? "—", "Total Active Stages", `${s.total_active_stages || 0} / ${s.total_bays || 108}`],
    ["Lost Nameplate Capacity (kW)", s.lost_capacity_kw || 0, "At-Risk Active Capacity (kW)", s.at_risk_capacity_kw || 0],
    ["Legacy 2014 Commboards", s.legacy_commboard_count || 0, "Total Critical Alarm Episodes", s.total_critical_alarms || 0],
    ["Inverters w/ Live Critical Alarms", s.live_critical_inverters || 0, "Archive Shards Utilized", cov.archive_shard_count || 0],
  ];
  kpiPairs.forEach((pair, idx) => {
    const r = ws1.getRow(kpiStartRow + 1 + idx);
    r.getCell(1).value = pair[0]; r.getCell(1).font = { bold: true };
    r.getCell(3).value = pair[1];
    r.getCell(5).value = pair[2]; r.getCell(5).font = { bold: true };
    r.getCell(7).value = pair[3];
  });

  // ── Sheet 2: All 108 Stages (N1–N4 Matrix) ──
  const s2Rows = [];
  for (const inv of inverters) {
    for (const st of inv.nodes || []) {
      s2Rows.push({
        inverter: `INV ${String(inv.inverter).padStart(2, "0")}`,
        ip: inv.ip,
        stage: `N${st.slave}`,
        configured: st.configured ? "Active" : "Disabled",
        online: st.configured ? (st.online ? "Online" : "Offline") : "N/A",
        tier: st.configured ? (st.tier === "eol" ? "Urgent" : st.tier === "aging" ? "Degraded" : st.tier === "watch" ? "Watch" : st.tier === "healthy" ? "Healthy" : "Offline") : "Offline",
        health_pct: st.health_pct,
        risk_score: st.risk_score,
        igbt_risk: st.igbt_risk,
        ac_risk: st.ac_risk,
        cooling_risk: st.cooling_risk,
        dc_risk: st.dc_risk,
        temp_ci: st.temp_ci_c,
        temp_int: st.tempint_c,
        peer_dt: st.peer_temp_delta_c,
        derate_min: st.thermal_derate_min,
        zmin: st.zmin_kohm,
        yield_pct: st.peer_yield_pct,
        eff_pct: st.efficiency_pct,
        iac_imbal: st.iac_imbalance_pct,
        vac_imbal: st.vac_imbalance_pct,
        conex: st.conex_lifetime,
        cycles_day: st.cycle_rate_per_day != null ? Math.round(st.cycle_rate_per_day * 100) / 100 : null,
        crit_alarms: st.critical_alarm_episodes,
        top_issue: st.top_issue,
      });
    }
  }
  _addStyledTableSheet(wb, {
    name: "All Stages (N1-N4)",
    title: "Complete 108-Bay Per-Stage Hardware Matrix (N1–N4)",
    subtitle,
    tierColKey: "tier",
    columns: [
      { key: "inverter", label: "Inverter", width: 10, align: "center" },
      { key: "ip", label: "IP", width: 15, align: "center" },
      { key: "stage", label: "Stage", width: 8, align: "center" },
      { key: "configured", label: "Bay Config", width: 11, align: "center" },
      { key: "online", label: "Live", width: 9, align: "center" },
      { key: "tier", label: "Status", width: 11, align: "center" },
      { key: "health_pct", label: "Health %", width: 10, numFmt: "0.0" },
      { key: "risk_score", label: "Risk", width: 9, numFmt: "0.0" },
      { key: "igbt_risk", label: "IGBT Risk", width: 10, numFmt: "0.0" },
      { key: "ac_risk", label: "AC/K1 Risk", width: 10, numFmt: "0.0" },
      { key: "cooling_risk", label: "Cool Risk", width: 10, numFmt: "0.0" },
      { key: "dc_risk", label: "DC Risk", width: 10, numFmt: "0.0" },
      { key: "temp_ci", label: "TempCI (°C)", width: 12, numFmt: "0.0" },
      { key: "temp_int", label: "TempINT (°C)", width: 12, numFmt: "0.0" },
      { key: "peer_dt", label: "Peer ΔT (°C)", width: 12, numFmt: "+0.0;-0.0;0.0" },
      { key: "derate_min", label: "Therm Derate (m)", width: 15, numFmt: "#,##0" },
      { key: "zmin", label: "Min Z (kΩ)", width: 11, numFmt: "#,##0" },
      { key: "yield_pct", label: "Peer Yield %", width: 12, numFmt: "0.0" },
      { key: "eff_pct", label: "Eff %", width: 9, numFmt: "0.00" },
      { key: "iac_imbal", label: "Iac Imbal %", width: 12, numFmt: "0.00" },
      { key: "vac_imbal", label: "Vac Spd %", width: 11, numFmt: "0.00" },
      { key: "conex", label: "Conex Cycles", width: 13, numFmt: "#,##0" },
      { key: "cycles_day", label: "Cycles/Day", width: 11, numFmt: "0.00" },
      { key: "crit_alarms", label: "Crit Alarms", width: 11, numFmt: "#,##0" },
      { key: "top_issue", label: "Primary Stage Finding", width: 42, wrap: true },
    ],
    rows: s2Rows,
  });

  // ── Sheet 3: Critical Alarms (Archive-Aware, Excluding Non-Critical Bits) ──
  const s3Rows = (expEvents.critical_alarms || []).map((a) => ({
    inverter: `INV ${String(a.inverter).padStart(2, "0")}`,
    stage: `N${a.unit}`,
    started: _fmtManilaTs(a.ts),
    cleared: a.live ? "ACTIVE (LIVE)" : _fmtManilaTs(a.cleared_ts),
    duration_s: a.duration_s,
    hex: a.alarm_hex,
    severity: a.severity === "critical" ? "Critical" : "Fault",
    labels: a.critical_labels,
    pillars: a.pillars,
  }));
  _addStyledTableSheet(wb, {
    name: "Critical Alarms",
    title: `Critical & Hardware-Fault Alarm History (${s3Rows.length} episodes — Non-Critical Alarms Excluded)`,
    subtitle,
    tierColKey: "severity",
    columns: [
      { key: "inverter", label: "Inverter", width: 10, align: "center" },
      { key: "stage", label: "Stage", width: 8, align: "center" },
      { key: "started", label: "Raised (Manila)", width: 20, align: "center" },
      { key: "cleared", label: "Cleared (Manila)", width: 20, align: "center" },
      { key: "duration_s", label: "Duration (s)", width: 12, numFmt: "#,##0" },
      { key: "hex", label: "Alarm Hex", width: 11, align: "center" },
      { key: "severity", label: "Severity", width: 11, align: "center" },
      { key: "labels", label: "Critical Alarm Bits", width: 42, wrap: true },
      { key: "pillars", label: "Affected Subsystems", width: 28 },
    ],
    rows: s3Rows,
  });

  // ── Sheet 4: Critical Stop Reasons (Archive-Aware Std + Vendor SCOPE) ──
  const s4Rows = (expEvents.critical_stops || []).map((e) => ({
    inverter: e.inverter ? `INV ${String(e.inverter).padStart(2, "0")}` : e.inverter_ip,
    ip: e.inverter_ip,
    stage: `N${e.slave}`,
    event_time: _fmtManilaTs(e.read_at_ms),
    motive_code: e.motive_code,
    motive_name: e.motive_name,
    source: e.source,
  }));
  _addStyledTableSheet(wb, {
    name: "Critical Stop Reasons",
    title: `Critical Hardware Stop Reasons (${s4Rows.length} combined std + vendor SCOPE events)`,
    subtitle,
    columns: [
      { key: "inverter", label: "Inverter", width: 11, align: "center" },
      { key: "ip", label: "IP Address", width: 15, align: "center" },
      { key: "stage", label: "Stage", width: 8, align: "center" },
      { key: "event_time", label: "Captured (Manila)", width: 20, align: "center" },
      { key: "motive_code", label: "Motive Code", width: 12, align: "center" },
      { key: "motive_name", label: "Motive Label", width: 32 },
      { key: "source", label: "Capture Source", width: 15, align: "center" },
    ],
    rows: s4Rows,
  });

  // ── Sheet 5: Thermal & DC Analytics (Peer ΔT, TempINT, YoY, Zpos/Zneg, Yield) ──
  const peerByNode = expEvents.peer_metrics_by_node || {};
  const s5Rows = [];
  for (const inv of inverters) {
    const yoyBySlave = inv.historical_context?.yoy_baselines || {};
    const histBySlave = inv.historical_context?.lifetime_histograms || {};
    for (const st of inv.nodes || []) {
      if (!st.configured) continue;
      const pm = peerByNode[`${inv.ip}|${st.slave}`] || {};
      const yoy = yoyBySlave[st.slave] || {};
      const lh = histBySlave[st.slave] || {};
      s5Rows.push({
        inverter: `INV ${String(inv.inverter).padStart(2, "0")}`,
        stage: `N${st.slave}`,
        peer_dt: pm.peer_temp_delta_c ?? null,
        peer_dt_samples: pm.peer_temp_samples || 0,
        temp_ci_max: pm.temp_ci_max_c ?? null,
        tempint_p95: pm.tempint_p95_c ?? null,
        tempint_max: pm.tempint_max_c ?? null,
        peer_int_dt: pm.peer_tempint_delta_c ?? null,
        open_ntc: pm.open_ntc_fault ? "YES (FAULT)" : "No",
        therm_derate_m: pm.thermal_derate_min || 0,
        hvdc_derate_m: pm.high_vdc_derate_min || 0,
        yoy_days: yoy.progress?.computed_days ?? 0,
        yoy_mean_c: yoy.current_mean_c ?? null,
        yoy_drift_c: yoy.yoy_drift_c ?? null,
        zpos_min: pm.zpos_min_kohm ?? null,
        zneg_min: pm.zneg_min_kohm ?? null,
        vpv_asym: pm.vpv_asymmetry_pct ?? null,
        peer_yield: pm.peer_yield_pct ?? null,
        eff_pct: pm.efficiency_pct ?? null,
        eff_delta: pm.efficiency_delta_pct ?? null,
        lifetime_crit_stops: lh.critical_lifetime_stops ?? null,
      });
    }
  }
  _addStyledTableSheet(wb, {
    name: "Thermal & DC Analytics",
    title: "Day-1 Peer Thermal, Cabinet TempINT, Silent Derating, DC Insulation & Yield Analytics",
    subtitle,
    columns: [
      { key: "inverter", label: "Inverter", width: 10, align: "center" },
      { key: "stage", label: "Stage", width: 8, align: "center" },
      { key: "peer_dt", label: "Peer ΔT (°C)", width: 12, numFmt: "+0.00;-0.00;0.00" },
      { key: "peer_dt_samples", label: "ΔT Samples", width: 11, numFmt: "#,##0" },
      { key: "temp_ci_max", label: "TempCI Max °C", width: 13, numFmt: "0.0" },
      { key: "tempint_p95", label: "TempINT p95 °C", width: 14, numFmt: "0.0" },
      { key: "tempint_max", label: "TempINT Max °C", width: 14, numFmt: "0.0" },
      { key: "peer_int_dt", label: "Peer TempINT ΔT", width: 14, numFmt: "+0.00;-0.00;0.00" },
      { key: "open_ntc", label: "Open NTC?", width: 12, align: "center" },
      { key: "therm_derate_m", label: "Therm Derate (m)", width: 15, numFmt: "#,##0" },
      { key: "hvdc_derate_m", label: "High-Vdc Derate (m)", width: 16, numFmt: "#,##0" },
      { key: "yoy_days", label: "YoY Days", width: 10, numFmt: "#,##0" },
      { key: "yoy_mean_c", label: "YoY 90d Mean °C", width: 15, numFmt: "0.00" },
      { key: "yoy_drift_c", label: "YoY Drift °C", width: 12, numFmt: "+0.00;-0.00;0.00" },
      { key: "zpos_min", label: "Zpos Min (kΩ)", width: 13, numFmt: "#,##0" },
      { key: "zneg_min", label: "Zneg Min (kΩ)", width: 13, numFmt: "#,##0" },
      { key: "vpv_asym", label: "Vpv Asym %", width: 12, numFmt: "0.0" },
      { key: "peer_yield", label: "Peer Yield %", width: 12, numFmt: "0.0" },
      { key: "eff_pct", label: "Efficiency %", width: 12, numFmt: "0.00" },
      { key: "eff_delta", label: "Eff Δ vs Peer %", width: 14, numFmt: "+0.00;-0.00;0.00" },
      { key: "lifetime_crit_stops", label: "NVRAM Crit Stops", width: 15, numFmt: "#,##0" },
    ],
    rows: s5Rows,
  });

  // ── Sheet 6: Control, Firmware, Comms & Capacity Readiness ──
  const s6Rows = inverters.map((inv) => {
    const cm = inv.pillars.control_comms.metrics || {};
    const cp = inv.pillars.capacity_redundancy.metrics || {};
    const hc = inv.historical_context || {};
    return {
      inverter: `INV ${String(inv.inverter).padStart(2, "0")}`,
      ip: inv.ip,
      commboard: cm.commboard_label,
      is_legacy: cm.is_legacy_commboard ? "Yes (Upgrade)" : "Modern",
      fw_versions: (hc.firmware_versions || []).join(" | ") || "—",
      fw_drift: cm.firmware_drift_nodes || 0,
      avail_14d: cm.availability_14d_pct,
      avail_win: hc.availability_window_pct,
      report_days: hc.report_days || 0,
      total_kwh: hc.total_kwh_window || 0,
      rtc_invalid: cm.rtc_invalid_nodes || 0,
      rtc_drift_s: hc.rtc_drift_max_s,
      frozen_cnt: cm.frozen_counter_nodes || 0,
      cmd_total: hc.command_total || 0,
      cmd_fail: hc.command_failures || 0,
      cmd_fail_pct: cm.command_fail_rate_pct,
      stages_active: cp.configured_stages,
      missing_bays: cp.missing_bays,
      lost_kw: cp.lost_capacity_kw,
      at_risk_kw: inv.future_proofing.at_risk_capacity_kw,
    };
  });
  _addStyledTableSheet(wb, {
    name: "Control, FW & Capacity",
    title: "Control Board, Commboard Generation, Firmware Parity, Telemetry Availability & Stage Capacity",
    subtitle,
    columns: [
      { key: "inverter", label: "Inverter", width: 10, align: "center" },
      { key: "ip", label: "IP Address", width: 15, align: "center" },
      { key: "commboard", label: "Commboard Hardware", width: 28 },
      { key: "is_legacy", label: "Obsolescence", width: 15, align: "center" },
      { key: "fw_versions", label: "Firmware Tuples", width: 24 },
      { key: "fw_drift", label: "FW Drift Nodes", width: 14, numFmt: "#,##0" },
      { key: "avail_14d", label: "Avail 14d %", width: 12, numFmt: "0.0" },
      { key: "avail_win", label: "Avail Window %", width: 14, numFmt: "0.0" },
      { key: "report_days", label: "Report Days", width: 12, numFmt: "#,##0" },
      { key: "total_kwh", label: "Window Energy (kWh)", width: 18, numFmt: "#,##0.0" },
      { key: "rtc_invalid", label: "Invalid RTC", width: 11, numFmt: "#,##0" },
      { key: "rtc_drift_s", label: "Max RTC Drift (s)", width: 15, numFmt: "0.0" },
      { key: "frozen_cnt", label: "Frozen Cnt", width: 11, numFmt: "#,##0" },
      { key: "cmd_total", label: "Cmds Verified", width: 13, numFmt: "#,##0" },
      { key: "cmd_fail", label: "Cmd Failures", width: 12, numFmt: "#,##0" },
      { key: "cmd_fail_pct", label: "Cmd Fail %", width: 11, numFmt: "0.0" },
      { key: "stages_active", label: "Active Bays", width: 11, numFmt: "#,##0" },
      { key: "missing_bays", label: "Missing Bays", width: 12, numFmt: "#,##0" },
      { key: "lost_kw", label: "Lost Cap (kW)", width: 13, numFmt: "#,##0.0" },
      { key: "at_risk_kw", label: "At-Risk (kW)", width: 13, numFmt: "#,##0.0" },
    ],
    rows: s6Rows,
  });

  // ── Sheet 7: Maintenance Log & Fleet Spare Parts Plan ──
  const maintRows = (expEvents.maintenance_log || []).map((m) => ({
    date: _fmtManilaTs(m.performed_at_ms),
    inverter: `INV ${String(m.inverter).padStart(2, "0")}`,
    stage: m.slave ? `N${m.slave}` : "Whole Inverter",
    subsystem: m.subsystem,
    action: m.action_type,
    performed_by: m.performed_by,
    reset_baseline: m.reset_baseline ? "Yes" : "No",
    notes: m.notes || "",
  }));

  const ws7 = _addStyledTableSheet(wb, {
    name: "Maintenance & Action Plan",
    title: "Maintenance Intervention Ledger & Plant-Wide Spare Parts / Future-Proofing Tally",
    subtitle,
    columns: [
      { key: "date", label: "Date (Manila)", width: 20, align: "center" },
      { key: "inverter", label: "Inverter", width: 11, align: "center" },
      { key: "stage", label: "Scope", width: 14, align: "center" },
      { key: "subsystem", label: "Subsystem", width: 18 },
      { key: "action", label: "Action Performed", width: 28 },
      { key: "performed_by", label: "Performed By", width: 18 },
      { key: "reset_baseline", label: "Reset Baseline?", width: 14, align: "center" },
      { key: "notes", label: "Engineering Notes", width: 45, wrap: true },
    ],
    rows: maintRows,
  });

  // Add Fleet-Wide Spares Demand Tally below maintenance log
  const spareCounts = new Map();
  for (const inv of inverters) {
    for (const sp of inv.future_proofing?.spares_suggested || []) {
      const entry = spareCounts.get(sp) || { count: 0, inverters: [] };
      entry.count++;
      entry.inverters.push(`INV ${String(inv.inverter).padStart(2, "0")}`);
      spareCounts.set(sp, entry);
    }
  }
  const tallyStart = 6 + maintRows.length;
  ws7.getCell(tallyStart, 1).value = "FLEET-WIDE RECOMMENDED SPARES & FUTURE-PROOFING DEMAND";
  ws7.getCell(tallyStart, 1).font = { name: "Calibri", size: 11, bold: true, color: { argb: "FF1D4ED8" } };
  const tHdr = ws7.getRow(tallyStart + 1);
  ["Recommended Spare / Upgrade", "Inverters Flagged", "Affected Inverters"].forEach((h, i) => {
    const c = tHdr.getCell(i + 1);
    c.value = h; c.fill = THEME.hdrFill; c.font = THEME.hdrFont; c.border = THEME.border;
  });
  const sortedSpares = [...spareCounts.entries()].sort((a, b) => b[1].count - a[1].count);
  sortedSpares.forEach(([sp, info], idx) => {
    const r = ws7.getRow(tallyStart + 2 + idx);
    r.getCell(1).value = _safeCell(sp); r.getCell(1).border = THEME.border;
    r.getCell(2).value = info.count; r.getCell(2).border = THEME.border;
    r.getCell(3).value = info.inverters.join(", "); r.getCell(3).border = THEME.border;
  });

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * 2. Single-Inverter Deep-Dive Health Passport Workbook (.xlsx)
 */
async function buildSingleInverterPassportXlsx(passportData, opts = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  wb.created = new Date(passportData?.generated_at_ms || Date.now());

  const inv = passportData?.inverter;
  const invLabel = `INV ${String(inv.inverter).padStart(2, "0")}`;
  const genTime = _fmtManilaTs(passportData?.generated_at_ms || Date.now());
  const subtitle = `${opts.plantName || "ADSI Solar Plant"} | ${invLabel} (${inv.ip || "N/A"}) | Window: ${passportData?.window_label || "90d"} | Generated: ${genTime} (Asia/Manila)`;

  // Sheet 1: 6-Pillar Health Summary & Findings
  const pillarRows = Object.values(inv.pillars || {}).map((p) => ({
    pillar: p.label,
    tier: p.tier_label,
    health_pct: p.health_pct,
    risk: p.risk,
    findings: (p.findings || []).map((f) => f.text).join(" ; ") || "No degradation findings",
    actions: (p.findings || []).map((f) => f.action).filter(Boolean).join(" ; ") || "Continue standard PMS",
  }));
  _addStyledTableSheet(wb, {
    name: `${invLabel} Summary`,
    title: `${invLabel} Health Passport — ${inv.tier_label} (${inv.health_pct ?? "—"}% Health · Risk ${inv.risk_score ?? "—"} · ${inv.future_proofing.configured_stages}/4 Stages · ${inv.future_proofing.commboard_label})`,
    subtitle,
    tierColKey: "tier",
    columns: [
      { key: "pillar", label: "Hardware Pillar", width: 24 },
      { key: "tier", label: "Status", width: 12, align: "center" },
      { key: "health_pct", label: "Health %", width: 11, numFmt: "0.0" },
      { key: "risk", label: "Risk Score", width: 11, numFmt: "0.0" },
      { key: "findings", label: "Findings", width: 50, wrap: true },
      { key: "actions", label: "Recommended Actions", width: 50, wrap: true },
    ],
    rows: pillarRows,
  });

  // Sheet 2: 4-Stage Matrix (N1-N4)
  _addStyledTableSheet(wb, {
    name: "Stages (N1-N4)",
    title: `${invLabel} Per-Stage Hardware Comparison (N1–N4)`,
    subtitle,
    tierColKey: "tier",
    columns: [
      { key: "stage", label: "Stage", width: 9, align: "center" },
      { key: "configured", label: "Config", width: 10, align: "center" },
      { key: "online", label: "Online", width: 10, align: "center" },
      { key: "tier", label: "Status", width: 11, align: "center" },
      { key: "health_pct", label: "Health %", width: 10, numFmt: "0.0" },
      { key: "igbt_risk", label: "IGBT Risk", width: 10, numFmt: "0.0" },
      { key: "ac_risk", label: "AC/K1 Risk", width: 10, numFmt: "0.0" },
      { key: "cooling_risk", label: "Cool Risk", width: 10, numFmt: "0.0" },
      { key: "dc_risk", label: "DC Risk", width: 10, numFmt: "0.0" },
      { key: "temp_ci_c", label: "TempCI °C", width: 11, numFmt: "0.0" },
      { key: "tempint_c", label: "TempINT °C", width: 11, numFmt: "0.0" },
      { key: "peer_temp_delta_c", label: "Peer ΔT °C", width: 11, numFmt: "+0.0;-0.0;0.0" },
      { key: "thermal_derate_min", label: "Derate (m)", width: 11, numFmt: "#,##0" },
      { key: "zmin_kohm", label: "Min Z (kΩ)", width: 11, numFmt: "#,##0" },
      { key: "peer_yield_pct", label: "Yield %", width: 10, numFmt: "0.0" },
      { key: "efficiency_pct", label: "Eff %", width: 9, numFmt: "0.00" },
      { key: "iac_imbalance_pct", label: "Iac Imb %", width: 11, numFmt: "0.00" },
      { key: "vac_imbalance_pct", label: "Vac Spd %", width: 11, numFmt: "0.00" },
      { key: "conex_lifetime", label: "Conex", width: 11, numFmt: "#,##0" },
      { key: "top_issue", label: "Top Issue", width: 42, wrap: true },
    ],
    rows: (inv.nodes || []).map((st) => ({
      ...st,
      stage: `N${st.slave}`,
      configured: st.configured ? "Active" : "Disabled",
      online: st.configured ? (st.online ? "Online" : "Offline") : "N/A",
      tier: st.configured ? (st.tier === "eol" ? "Urgent" : st.tier === "aging" ? "Degraded" : st.tier === "watch" ? "Watch" : st.tier === "healthy" ? "Healthy" : "Offline") : "Offline",
    })),
  });

  // Sheet 3: Critical Alarms
  _addStyledTableSheet(wb, {
    name: "Critical Alarms",
    title: `${invLabel} Critical & Hardware-Fault Alarms`,
    subtitle,
    columns: [
      { key: "stage", label: "Stage", width: 9, align: "center" },
      { key: "raised", label: "Raised (Manila)", width: 20, align: "center" },
      { key: "cleared", label: "Cleared (Manila)", width: 20, align: "center" },
      { key: "duration_s", label: "Duration (s)", width: 12, numFmt: "#,##0" },
      { key: "alarm_hex", label: "Hex", width: 10, align: "center" },
      { key: "labels", label: "Critical Alarm Bits", width: 46, wrap: true },
    ],
    rows: (passportData.recent_critical_alarms || []).map((a) => ({
      stage: `N${a.unit}`,
      raised: _fmtManilaTs(a.ts),
      cleared: a.live ? "ACTIVE (LIVE)" : _fmtManilaTs(a.cleared_ts),
      duration_s: a.duration_s,
      alarm_hex: a.alarm_hex,
      labels: (a.critical_labels || []).join(" + "),
    })),
  });

  // Sheet 4: Critical Stop Reasons
  _addStyledTableSheet(wb, {
    name: "Critical Stops",
    title: `${invLabel} Critical Hardware Stop Reasons`,
    subtitle,
    columns: [
      { key: "stage", label: "Stage", width: 9, align: "center" },
      { key: "time", label: "Timestamp (Manila)", width: 20, align: "center" },
      { key: "motive_code", label: "Code", width: 9, align: "center" },
      { key: "motive_name", label: "Motive Label", width: 32 },
      { key: "source", label: "Source", width: 14, align: "center" },
    ],
    rows: (passportData.recent_critical_stops || []).map((e) => ({
      stage: `N${e.slave}`,
      time: _fmtManilaTs(e.read_at_ms),
      motive_code: e.motive_code,
      motive_name: e.motive_name,
      source: e.source,
    })),
  });

  // Sheet 5: Historical Trend & Maintenance Log
  _addStyledTableSheet(wb, {
    name: "Trend & Maintenance",
    title: `${invLabel} Historical Health Trend Snapshots`,
    subtitle,
    tierColKey: "tier",
    columns: [
      { key: "time", label: "Timestamp (Manila)", width: 20, align: "center" },
      { key: "tier", label: "Tier", width: 11, align: "center" },
      { key: "health_pct", label: "Health %", width: 10, numFmt: "0.0" },
      { key: "risk_score", label: "Risk", width: 10, numFmt: "0.0" },
      { key: "igbt_risk", label: "IGBT", width: 9, numFmt: "0.0" },
      { key: "ac_risk", label: "AC/K1", width: 9, numFmt: "0.0" },
      { key: "cooling_risk", label: "Cool", width: 9, numFmt: "0.0" },
      { key: "dc_risk", label: "DC", width: 9, numFmt: "0.0" },
      { key: "control_risk", label: "Ctrl", width: 9, numFmt: "0.0" },
      { key: "capacity_risk", label: "Cap", width: 9, numFmt: "0.0" },
      { key: "critical_alarm_count", label: "Crit Alarms", width: 11, numFmt: "#,##0" },
      { key: "peer_temp_delta_c", label: "Peer ΔT °C", width: 11, numFmt: "+0.0;-0.0;0.0" },
    ],
    rows: (passportData.history || []).map((h) => ({
      ...h,
      time: _fmtManilaTs(h.timestamp_ms),
      tier: h.tier === "eol" ? "Urgent" : h.tier === "aging" ? "Degraded" : h.tier === "watch" ? "Watch" : h.tier === "healthy" ? "Healthy" : "Offline",
    })),
  });

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * 3. IGBT Modules Fleet Workbook (.xlsx)
 */
async function buildIgbtFleetXlsx(igbtData, opts = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  const genTime = _fmtManilaTs(igbtData?.generated_at_ms || Date.now());
  const subtitle = `${opts.plantName || "ADSI Solar Plant"} | Window: ${igbtData?.rolling_window_days || 90} days | Generated: ${genTime} (Asia/Manila)`;

  const rows = (igbtData?.nodes || []).map((n) => ({
    inverter: `INV ${String(n.inverter).padStart(2, "0")}`,
    ip: n.ip,
    stage: `N${n.slave}`,
    tier: n.tier ? (n.tier.charAt(0).toUpperCase() + n.tier.slice(1)) : "Offline",
    risk_score: n.health_score,
    health_pct: n.health_score != null ? Math.round((100 - n.health_score) * 10) / 10 : null,
    thermal_trips: n.thermal_trips || 0,
    frama_total: n.frama_total || 0,
    frama_b1: n.frama_branch1 || 0,
    frama_b2: n.frama_branch2 || 0,
    frama_b3: n.frama_branch3 || 0,
    pi_ana: n.pi_ana_trips || 0,
    imbalance: n.imbalance_pct,
    temp_now: n.temp_pe_now_c,
    yoy_drift: n.yoy_drift_c,
    yoy_days: n.baseline_computed_days || 0,
    scoring_phase: n.scoring_phase || "phase1",
    online: n.is_online_now ? "Online" : "Offline",
    last_event: n.last_event_motive_name || "—",
  }));

  _addStyledTableSheet(wb, {
    name: "IGBT Fleet Health",
    title: `IGBT Module Aging Assessment (${rows.length} Configured Stages)`,
    subtitle,
    tierColKey: "tier",
    columns: [
      { key: "inverter", label: "Inverter", width: 10, align: "center" },
      { key: "ip", label: "IP Address", width: 15, align: "center" },
      { key: "stage", label: "Stage", width: 8, align: "center" },
      { key: "tier", label: "Tier", width: 11, align: "center" },
      { key: "health_pct", label: "Health %", width: 10, numFmt: "0.0" },
      { key: "risk_score", label: "Wear Score", width: 11, numFmt: "0.0" },
      { key: "thermal_trips", label: "Thermal Trips", width: 13, numFmt: "#,##0" },
      { key: "frama_total", label: "FRAMA Total", width: 12, numFmt: "#,##0" },
      { key: "frama_b1", label: "FRAMA B1", width: 10, numFmt: "#,##0" },
      { key: "frama_b2", label: "FRAMA B2", width: 10, numFmt: "#,##0" },
      { key: "frama_b3", label: "FRAMA B3", width: 10, numFmt: "#,##0" },
      { key: "pi_ana", label: "PI Sat", width: 9, numFmt: "#,##0" },
      { key: "imbalance", label: "Iac Imbal % (7d)", width: 15, numFmt: "0.00" },
      { key: "temp_now", label: "TempCI (°C)", width: 12, numFmt: "0.0" },
      { key: "yoy_drift", label: "YoY Drift °C", width: 12, numFmt: "+0.00;-0.00;0.00" },
      { key: "yoy_days", label: "YoY Days", width: 10, numFmt: "#,##0" },
      { key: "scoring_phase", label: "Phase", width: 10, align: "center" },
      { key: "online", label: "Live", width: 9, align: "center" },
      { key: "last_event", label: "Last Stop Motive", width: 28 },
    ],
    rows,
  });

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * 4. AC Contactor (K1) Fleet Workbook (.xlsx)
 */
async function buildContactorFleetXlsx(ctData, opts = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ADSI Inverter Dashboard";
  const genTime = _fmtManilaTs(ctData?.generated_at_ms || Date.now());
  const subtitle = `${opts.plantName || "ADSI Solar Plant"} | Window: ${ctData?.rolling_window_days || 90} days | Generated: ${genTime} (Asia/Manila)`;

  const rows = (ctData?.nodes || []).map((n) => ({
    inverter: `INV ${String(n.inverter).padStart(2, "0")}`,
    ip: n.ip,
    stage: `N${n.slave}`,
    tier: n.tier ? (n.tier.charAt(0).toUpperCase() + n.tier.slice(1)) : "Offline",
    risk_score: n.health_score,
    health_pct: n.health_score != null ? Math.round((100 - n.health_score) * 10) / 10 : null,
    stop_count: n.stop_count || 0,
    alarm_eps: n.alarm_episode_count || 0,
    chatter: n.chatter_count || 0,
    vac_imbal: n.vac_imbalance_pct,
    iac_imbal: n.iac_imbalance_pct,
    conex: n.conex_lifetime,
    cycles_day: n.cycle_rate_per_day != null ? Math.round(n.cycle_rate_per_day * 100) / 100 : null,
    online: n.is_online_now ? "Online" : "Offline",
    last_event: n.last_event_motive_name || "—",
  }));

  _addStyledTableSheet(wb, {
    name: "AC Contactor (K1) Fleet",
    title: `AC Contactor (K1) Wear Assessment (${rows.length} Configured Stages)`,
    subtitle,
    tierColKey: "tier",
    columns: [
      { key: "inverter", label: "Inverter", width: 10, align: "center" },
      { key: "ip", label: "IP Address", width: 15, align: "center" },
      { key: "stage", label: "Stage", width: 8, align: "center" },
      { key: "tier", label: "Tier", width: 11, align: "center" },
      { key: "health_pct", label: "Health %", width: 10, numFmt: "0.0" },
      { key: "risk_score", label: "Wear Score", width: 11, numFmt: "0.0" },
      { key: "stop_count", label: "K1 Stops", width: 11, numFmt: "#,##0" },
      { key: "alarm_eps", label: "Bit-11 Eps", width: 11, numFmt: "#,##0" },
      { key: "chatter", label: "Chatter (<60s)", width: 14, numFmt: "#,##0" },
      { key: "vac_imbal", label: "Vac Spread %", width: 13, numFmt: "0.00" },
      { key: "iac_imbal", label: "Iac Imbal %", width: 12, numFmt: "0.00" },
      { key: "conex", label: "Conex Lifetime", width: 14, numFmt: "#,##0" },
      { key: "cycles_day", label: "Cycles / Day", width: 12, numFmt: "0.00" },
      { key: "online", label: "Live", width: 9, align: "center" },
      { key: "last_event", label: "Last Stop Motive", width: 28 },
    ],
    rows,
  });

  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = {
  buildFleetInverterHealthXlsx,
  buildSingleInverterPassportXlsx,
  buildIgbtFleetXlsx,
  buildContactorFleetXlsx,
};
