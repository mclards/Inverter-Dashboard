"use strict";

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

process.env.NODE_ENV = "test";
if (!process.env.IM_PORTABLE_DATA_DIR) {
  process.env.IM_PORTABLE_DATA_DIR = fs.mkdtempSync(
    path.join(os.tmpdir(), "adsi-mode-isolation-"),
  );
}
if (!process.env.ADSI_SERVER_PORT) process.env.ADSI_SERVER_PORT = "3512";
fs.mkdirSync(path.join(process.env.IM_PORTABLE_DATA_DIR, "config"), {
  recursive: true,
});

const APP_BASE_URL = `http://127.0.0.1:${Number(process.env.ADSI_SERVER_PORT || 3512)}`;
const GATEWAY_PORT = Number(process.env.ADSI_DUMMY_GATEWAY_PORT || 3513);
function pickNonLoopbackIpv4() {
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets || {})) {
    for (const entry of entries || []) {
      if (!entry || entry.family !== "IPv4" || entry.internal) continue;
      const addr = String(entry.address || "").trim();
      if (addr) return addr;
    }
  }
  return "";
}
const GATEWAY_HOST =
  String(process.env.ADSI_DUMMY_GATEWAY_HOST || pickNonLoopbackIpv4() || "").trim();
const GATEWAY_BASE_URL = `http://${GATEWAY_HOST}:${GATEWAY_PORT}`;

assert.equal(Boolean(GATEWAY_HOST), true, "No non-loopback IPv4 available for mode isolation test.");

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

async function waitFor(fn, timeoutMs = 15000, stepMs = 100) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await fn()) return true;
    await waitMs(stepMs);
  }
  return false;
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch (_) {
    parsed = null;
  }
  if (!response.ok) {
    throw new Error(String(parsed?.error || text || `HTTP ${response.status}`));
  }
  return parsed;
}

async function run() {
  const stats = {
    wsOpened: 0,
    wsClosed: 0,
    settingsRequests: 0,
    lastSettingsPostBody: null,
    lastSettingsHeaders: null,
    forecastRequests: 0,
    lastForecastRequest: null,
    exportRequests: [],
    artifactRequests: [],
    refreshPipelineRequests: 0,
    gatewaySettings: { plantName: "Gateway Plant", inverterCount: 27, operatorName: "Gateway Operator" },
  };
  const sockets = new Set();

  const gatewayServer = http.createServer((req, res) => {
    if (String(req.url || "").startsWith("/api/settings")) {
      stats.settingsRequests += 1;
      if (req.method === "POST") {
        let raw = "";
        req.on("data", (chunk) => { raw += chunk; });
        req.on("end", () => {
          stats.lastSettingsHeaders = { ...req.headers };
          try { stats.lastSettingsPostBody = raw ? JSON.parse(raw) : {}; } catch (_) { stats.lastSettingsPostBody = {}; }
          stats.gatewaySettings = { ...stats.gatewaySettings, ...(stats.lastSettingsPostBody || {}) };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, settings: stats.gatewaySettings }));
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(stats.gatewaySettings));
      return;
    }
    if (String(req.url || "").startsWith("/api/forecast/solcast/")) {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        stats.forecastRequests += 1;
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch (_) {}
        stats.lastForecastRequest = { url: req.url, method: req.method, headers: { ...req.headers }, body };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, source: "gateway" }));
      });
      return;
    }
    if (req.url === "/api/export/refresh-pipelines" && req.method === "POST") {
      stats.refreshPipelineRequests += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        remoteMode: false,
        sources: {
          solcast: { status: "ok", persisted: 2340 },
          solcastSnapshotDates: { status: "ok", count: 16 },
        },
      }));
      return;
    }
    if (req.url === "/api/export/artifact" && req.method === "POST") {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch (_) {}
        stats.artifactRequests.push({ body, headers: { ...req.headers } });
        const payload = Buffer.from("MOCK_XLSX:" + String(body?.relativePath || ""));
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(payload.length),
        });
        res.end(payload);
      });
      return;
    }
    if (
      (req.url === "/api/export/forecast-actual" ||
        req.url === "/api/export/solcast-week-ahead" ||
        req.url === "/api/export/solcast-preview") &&
      req.method === "POST"
    ) {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch (_) {}
        stats.exportRequests.push({ url: req.url, method: req.method, headers: { ...req.headers }, body });
        let relativePath = "";
        let extra = {};
        if (req.url === "/api/export/forecast-actual") {
          relativePath = "All_Inverters/Forecast/Solcast/Day-Ahead/2026-12-31_Solcast_DayAhead_5min_AvgTable.xlsx";
        } else if (req.url === "/api/export/solcast-week-ahead") {
          relativePath = "All_Inverters/Forecast/Solcast/Week-Ahead/2026-12-25_to_2026-12-31_Solcast_WeekAhead.xlsx";
          extra = { source: "solcast", days: 7 };
        } else {
          relativePath = "All_Inverters/Forecast/Solcast/Preview/2026-12-31_Solcast_Preview.xlsx";
          extra = { day: "2026-12-31", dayCount: 1 };
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          relativePath,
          path: "/var/lib/inverter-dashboard/exports/" + relativePath,
          ...extra,
        }));
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const wss = new WebSocket.Server({ server: gatewayServer, path: "/ws" });
  wss.on("connection", (ws) => {
    stats.wsOpened += 1;
    sockets.add(ws);
    ws.send(JSON.stringify({
      type: "init",
      data: {},
      totals: { pac: 0, kwh: 0 },
      todayEnergy: [],
    }));
    ws.on("close", () => {
      stats.wsClosed += 1;
      sockets.delete(ws);
    });
  });

  await new Promise((resolve, reject) => {
    gatewayServer.once("error", reject);
    gatewayServer.listen(GATEWAY_PORT, "0.0.0.0", resolve);
  });
  const serverMod = require("../index.js");

  try {
    const initialSettings = await fetchJson(`${APP_BASE_URL}/api/settings`).catch(async () => {
      const ready = await waitFor(async () => {
        try {
          await fetchJson(`${APP_BASE_URL}/api/settings`);
          return true;
        } catch (_) {
          return false;
        }
      }, 15000, 200);
      if (!ready) throw new Error("App server did not become ready.");
      return fetchJson(`${APP_BASE_URL}/api/settings`);
    });

    const localExportsDir = path.join(process.env.IM_PORTABLE_DATA_DIR, "exports");
    fs.mkdirSync(localExportsDir, { recursive: true });

    await fetchJson(`${APP_BASE_URL}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        csvSavePath: localExportsDir,
        remoteGatewayUrl: GATEWAY_BASE_URL,
        remoteApiToken: "test-remote-token",
      }),
    });

    const remoteSettings = await fetchJson(`${APP_BASE_URL}/api/settings`);
    assert.equal(
      String(remoteSettings?.operationMode || "").trim().toLowerCase(),
      "remote",
      "remote mode should persist after remote settings save",
    );

    const remoteReady = await waitFor(
      () => stats.wsOpened >= 1,
      15000,
      100,
    );
    if (!remoteReady) {
      const latestSettings = await fetchJson(`${APP_BASE_URL}/api/settings`).catch(() => ({}));
      throw new Error(
        `remote mode should open WS | wsOpened=${stats.wsOpened}` +
        ` wsClosed=${stats.wsClosed}`
        ` remoteConnected=${Boolean(latestSettings?.remoteConnected)}` +
        ` remoteLastError=${String(latestSettings?.remoteLastError || "")}` +
        ` remoteLastSyncDirection=${String(latestSettings?.remoteLastSyncDirection || "")}`,
      );
    }

    const remoteSettingsSave = await fetchJson(`${APP_BASE_URL}/api/settings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Device-Id": "123e4567-e89b-12d3-a456-426614174000",
        "X-Operator-Name": "Remote Device Operator",
      },
      body: JSON.stringify({
        plantName: "Authoritative Gateway Plant",
        inverterCount: 24,
        forecastProvider: "solcast",
        solcastTimezone: "Asia/Manila",
        operatorName: "Must Stay Local",
        remoteGatewayUrl: GATEWAY_BASE_URL,
        remoteApiToken: "test-remote-token",
        operationMode: "remote",
      }),
    });
    assert.equal(remoteSettingsSave.settings.plantName, "Authoritative Gateway Plant");
    assert.equal(remoteSettingsSave.settings.inverterCount, 24);
    assert.equal(remoteSettingsSave.settings.forecastProvider, "solcast");
    assert.equal(remoteSettingsSave.settings.solcastTimezone, "Asia/Manila");
    assert.equal(remoteSettingsSave.settings.operationMode, "remote");
    assert.equal(stats.lastSettingsPostBody.plantName, "Authoritative Gateway Plant");
    assert.equal(stats.lastSettingsPostBody.inverterCount, 24);
    assert.equal(stats.lastSettingsPostBody.forecastProvider, "solcast");
    assert.equal(stats.lastSettingsPostBody.solcastTimezone, "Asia/Manila");
    assert.equal(Object.hasOwn(stats.lastSettingsPostBody, "operatorName"), false, "device operator profile must not overwrite gateway settings");
    assert.equal(Object.hasOwn(stats.lastSettingsPostBody, "remoteGatewayUrl"), false, "client gateway URL must never be forwarded");
    assert.equal(Object.hasOwn(stats.lastSettingsPostBody, "remoteApiToken"), false, "client API token must never be forwarded");
    assert.equal(stats.lastSettingsHeaders["x-device-id"], "123e4567-e89b-12d3-a456-426614174000");
    assert.equal(stats.lastSettingsHeaders["x-operator-name"], "Remote Device Operator");

    const remoteForecastTest = await fetchJson(`${APP_BASE_URL}/api/forecast/solcast/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ solcastAccessMode: "toolkit" }),
    });
    assert.equal(remoteForecastTest.source, "gateway");
    assert.equal(stats.forecastRequests, 1, "forecast test must execute at the gateway in Remote mode");
    assert.equal(stats.lastForecastRequest.url, "/api/forecast/solcast/test");
    assert.equal(stats.lastForecastRequest.headers["x-inverter-remote-token"], "test-remote-token");

    // Solcast Day-Ahead export must proxy to the gateway in Remote mode.
    const remoteSolcastDayAhead = await fetchJson(`${APP_BASE_URL}/api/export/forecast-actual`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "solcast",
        startTs: 1798664400000,
        endTs: 1798711200000,
        resolution: "5min",
        format: "xlsx",
        exportFormat: "average-table",
      }),
    });
    assert.equal(remoteSolcastDayAhead.ok, true, "remote solcast day-ahead export should succeed");
    assert.equal(remoteSolcastDayAhead.path.startsWith(localExportsDir), true, "exported file should land in localExportsDir");
    assert.equal(remoteSolcastDayAhead.relativePath.includes("Solcast/Day-Ahead/"), true, "relativePath should include Solcast/Day-Ahead/");
    assert.equal(
      fs.readFileSync(remoteSolcastDayAhead.path, "utf8").replace(/\\/g, "/"),
      "MOCK_XLSX:All_Inverters/Forecast/Solcast/Day-Ahead/2026-12-31_Solcast_DayAhead_5min_AvgTable.xlsx",
    );

    // Solcast Week-Ahead export must proxy to the gateway in Remote mode and preserve metadata.
    const remoteSolcastWeekAhead = await fetchJson(`${APP_BASE_URL}/api/export/solcast-week-ahead`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "solcast", format: "xlsx", resolution: "1hr" }),
    });
    assert.equal(remoteSolcastWeekAhead.ok, true, "remote solcast week-ahead export should succeed");
    assert.equal(remoteSolcastWeekAhead.source, "solcast", "source metadata should be preserved");
    assert.equal(remoteSolcastWeekAhead.days, 7, "days metadata should be preserved");
    assert.equal(remoteSolcastWeekAhead.path.startsWith(localExportsDir), true, "week-ahead file should land in localExportsDir");
    assert.equal(remoteSolcastWeekAhead.relativePath.includes("Solcast/Week-Ahead/"), true, "relativePath should include Solcast/Week-Ahead/");
    assert.equal(
      fs.readFileSync(remoteSolcastWeekAhead.path, "utf8").replace(/\\/g, "/"),
      "MOCK_XLSX:All_Inverters/Forecast/Solcast/Week-Ahead/2026-12-25_to_2026-12-31_Solcast_WeekAhead.xlsx",
    );

    // Solcast Preview export must proxy to the gateway in Remote mode and preserve metadata.
    const remoteSolcastPreview = await fetchJson(`${APP_BASE_URL}/api/export/solcast-preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ day: "2026-12-31", dayCount: 1, resolution: "PT5M" }),
    });
    assert.equal(remoteSolcastPreview.ok, true, "remote solcast preview export should succeed");
    assert.equal(remoteSolcastPreview.day, "2026-12-31", "day metadata should be preserved");
    assert.equal(remoteSolcastPreview.path.startsWith(localExportsDir), true, "preview file should land in localExportsDir");
    assert.equal(remoteSolcastPreview.relativePath.includes("Solcast/Preview/"), true, "relativePath should include Solcast/Preview/");
    assert.equal(
      fs.readFileSync(remoteSolcastPreview.path, "utf8").replace(/\\/g, "/"),
      "MOCK_XLSX:All_Inverters/Forecast/Solcast/Preview/2026-12-31_Solcast_Preview.xlsx",
    );

    assert.equal(stats.exportRequests.length, 3, "all three Solcast exports must execute at the gateway");
    for (const reqInfo of stats.exportRequests) {
      assert.equal(reqInfo.headers["x-inverter-remote-token"], "test-remote-token", `missing remote token on ${reqInfo.url}`);
    }
    assert.equal(stats.artifactRequests.length, 3, "all three exports must download artifacts from the gateway");

    // Pipeline refresh must proxy to the gateway in Remote mode.
    const remoteRefresh = await fetchJson(`${APP_BASE_URL}/api/export/refresh-pipelines`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(remoteRefresh.ok, true, "remote refresh-pipelines should succeed");
    assert.equal(stats.refreshPipelineRequests, 1, "refresh-pipelines must execute at the gateway in Remote mode");
    assert.equal(remoteRefresh.sources?.solcast?.status, "ok");
    assert.equal(remoteRefresh.sources?.solcastSnapshotDates?.count, 16);

    await fetchJson(`${APP_BASE_URL}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ remoteGatewayUrl: "" }),
    });

    const gatewayReady = await waitFor(async () => {
      const settings = await fetchJson(`${APP_BASE_URL}/api/settings`);
      return String(settings?.operationMode || "").trim().toLowerCase() === "gateway";
    }, 10000, 150);
    assert.equal(gatewayReady, true, "gateway mode should persist after switch");

    const localAfterGatewaySwitch = await fetchJson(`${APP_BASE_URL}/api/settings`);
    assert.equal(
      localAfterGatewaySwitch.plantName,
      initialSettings.plantName,
      "gateway settings saved from a Remote client must not be copied into local standby settings",
    );
    assert.equal(
      localAfterGatewaySwitch.forecastProvider,
      initialSettings.forecastProvider,
      "gateway forecast settings must not be copied into local standby settings",
    );

    const wsStopped = await waitFor(
      () => stats.wsClosed >= 1 && sockets.size === 0,
      5000,
      100,
    );
    assert.equal(wsStopped, true, "remote live websocket should close after switch to gateway");

    await waitMs(6500);

    console.log("modeIsolation.test.js: PASS");
  } finally {
    try {
      await Promise.race([
        serverMod.shutdownEmbedded(),
        waitMs(4000),
      ]);
    } catch (_) {}
    await Promise.race([
      new Promise((resolve) => {
        for (const ws of sockets) {
          try { ws.terminate(); } catch (_) {}
        }
        wss.close(() => gatewayServer.close(() => resolve()));
      }),
      waitMs(4000),
    ]);
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("modeIsolation.test.js: FAIL", err?.stack || err);
    process.exit(1);
  });
