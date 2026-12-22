"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");

const ROOT = path.resolve(__dirname, "..", "..");

function sha256File(rel) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(path.join(ROOT, rel)))
    .digest("hex");
}

function loadResolveProxyTimeout(relPath) {
  const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  const mConst1 = src.match(/const REMOTE_FETCH_TIMEOUT_MS\s*=\s*[^;]+;/);
  const mConst2 = src.match(/const REMOTE_PROXY_DEFAULT_TIMEOUT_MS\s*=\s*[^;]+;/);
  const mConst3 = src.match(/const REMOTE_PROXY_EXPORT_MIN_TIMEOUT_MS\s*=\s*[^;]+;/);
  const mRules = src.match(/const PROXY_TIMEOUT_RULES\s*=\s*\[[\s\S]*?\n\];/);
  const mFn = src.match(/function resolveProxyTimeout\(targetUrl\)\s*\{[\s\S]*?\n\}/);
  assert.ok(mConst1, `${relPath}: missing REMOTE_FETCH_TIMEOUT_MS`);
  assert.ok(mConst2, `${relPath}: missing REMOTE_PROXY_DEFAULT_TIMEOUT_MS`);
  assert.ok(mConst3, `${relPath}: missing REMOTE_PROXY_EXPORT_MIN_TIMEOUT_MS`);
  assert.ok(mRules, `${relPath}: missing PROXY_TIMEOUT_RULES`);
  assert.ok(mFn, `${relPath}: missing resolveProxyTimeout`);

  const script = [
    mConst1[0],
    mConst2[0],
    mConst3[0],
    mRules[0],
    mFn[0],
    "({ resolveProxyTimeout, REMOTE_FETCH_TIMEOUT_MS, REMOTE_PROXY_DEFAULT_TIMEOUT_MS, REMOTE_PROXY_EXPORT_MIN_TIMEOUT_MS })",
  ].join("\n\n");
  return vm.runInNewContext(script, { URL });
}

function testProxyTimeoutsForFile(relPath) {
  const {
    resolveProxyTimeout,
    REMOTE_FETCH_TIMEOUT_MS,
    REMOTE_PROXY_DEFAULT_TIMEOUT_MS,
    REMOTE_PROXY_EXPORT_MIN_TIMEOUT_MS,
  } = loadResolveProxyTimeout(relPath);

  assert.strictEqual(REMOTE_FETCH_TIMEOUT_MS, 5000, `${relPath}: live bridge timeout must stay 5000 ms`);
  assert.ok(REMOTE_PROXY_DEFAULT_TIMEOUT_MS >= 15000, `${relPath}: default proxy timeout must be >= 15000 ms`);
  assert.ok(REMOTE_PROXY_EXPORT_MIN_TIMEOUT_MS >= 180000, `${relPath}: export min timeout must be >= 180000 ms`);

  const base = "http://100.123.123.123:3500";
  const cases = [
    [`${base}/api/inverter-health/fleet?days=all&_t=1`, (v) => v >= 90000],
    [`${base}/api/inverter-health/fleet.xlsx?days=all`, (v) => v >= 180000],
    [`${base}/api/inverter-health/14/passport.xlsx?days=all`, (v) => v >= 180000],
    [`${base}/api/inverter-health/fleet.csv?days=all`, (v) => v >= 180000],
    [`${base}/api/igbt/fleet?days=all`, (v) => v >= 90000],
    [`${base}/api/igbt/fleet.xlsx?days=all`, (v) => v >= 180000],
    [`${base}/api/contactor/fleet?days=all`, (v) => v >= 90000],
    [`${base}/api/contactor/fleet.xlsx?days=all`, (v) => v >= 180000],
    [`${base}/api/stop-reasons/1/recent`, (v) => v >= 45000],
    [`${base}/api/params/diagnostics`, (v) => v >= 45000],
    [`${base}/api/critical-blocks`, (v) => v >= 45000],
    [`${base}/api/energy/daily`, (v) => v >= 60000],
    [`${base}/api/energy/5min?start=2026-01-01&end=2026-01-02`, (v) => v >= 60000],
    [`${base}/api/unknown-future-export.csv`, (v) => v >= 180000],
    [`${base}/api/unknown-future-export.pdf`, (v) => v >= 180000],
    [`${base}/api/health`, (v) => v >= 15000],
    [`${base}/api/export/csv`, (v) => v === 600000],
    [`${base}/api/serial/bulk/apply`, (v) => v === 960000],
  ];

  for (const [url, check] of cases) {
    const got = resolveProxyTimeout(url);
    assert.ok(check(got), `${relPath}: unexpected timeout ${got} ms for ${url}`);
  }
}

function loadToastHelpers() {
  const src = fs.readFileSync(path.join(ROOT, "public/js/app.js"), "utf8");
  const start = src.indexOf("function showToast(");
  const end = src.indexOf("async function refreshAlarmBadge()", start);
  assert.ok(start >= 0 && end > start, "Could not locate showToast/hideToast block in public/js/app.js");

  const block = src.slice(start, end);
  const children = [];
  const matchSelector = (node, selector) => {
    const parts = selector.split(".").filter(Boolean);
    const classes = String(node.className || "").split(/\s+/).filter(Boolean);
    return parts.every((cls) => classes.includes(cls));
  };
  const toastEl = {
    appendChild(node) {
      node.parentNode = toastEl;
      children.push(node);
    },
    querySelectorAll(selector) {
      return children.filter((n) => matchSelector(n, selector));
    },
  };
  const sandbox = {
    $: (id) => (id === "alarmToast" ? toastEl : null),
    el: (tag, className) => ({
      tag,
      className: className || "",
      dataset: {},
      innerHTML: "",
      parentNode: null,
      remove() {
        const idx = children.indexOf(this);
        if (idx >= 0) children.splice(idx, 1);
        this.parentNode = null;
      },
    }),
    _evictOldestToastItem: (t, maxStack) => {
      while (t.querySelectorAll(".toast-item").length >= maxStack) {
        t.querySelectorAll(".toast-item")[0].remove();
      }
    },
    _notifyToastAppended: () => {},
    _renderToastSummary: () => {},
    fmtDateTime: () => "2026-12-22 11:20:00",
    setTimeout: () => 0,
  };
  vm.runInNewContext(`${block}\n;this.showToast = showToast; this.hideToast = hideToast;`, sandbox);
  return { showToast: sandbox.showToast, hideToast: sandbox.hideToast, children };
}

function testToastSeverityAndLifecycle() {
  const { showToast, hideToast, children } = loadToastHelpers();

  // 1. Legacy numeric loading toast -> INFO + toast-loading, NOT ALARM
  showToast("Loading inverter health...", 0);
  assert.strictEqual(children.length, 1);
  assert.ok(children[0].className.includes("sev-info"), "loading toast must have sev-info");
  assert.ok(children[0].className.includes("toast-loading"), "ttlMs=0 toast must have toast-loading");
  assert.ok(children[0].innerHTML.includes("INFO"), "loading toast must show INFO label");
  assert.ok(!children[0].innerHTML.includes("ALARM"), "loading toast must not show ALARM label");

  // Replacing sticky loading toast removes the previous one
  showToast("Generating Excel workbook…", "info", 0);
  assert.strictEqual(children.filter((n) => n.className.includes("toast-loading")).length, 1);

  // 2. Real fault alarm toast must survive hideToast()
  showToast("INV 04 DC fault", "critical", 8000);
  assert.strictEqual(children.length, 2);
  hideToast();
  assert.strictEqual(children.length, 1, "hideToast() must only remove loading toasts");
  assert.ok(children[0].innerHTML.includes("CRITICAL"));

  // 3. Legacy numeric error toast -> ERROR, NOT ALARM
  showToast("Error: network timeout", 5000);
  const errToast = children[children.length - 1];
  assert.ok(errToast.className.includes("sev-error"), "error toast must have sev-error");
  assert.ok(errToast.innerHTML.includes("ERROR"), "error toast must show ERROR label");
  assert.ok(!errToast.innerHTML.includes("ALARM"), "error toast must not show ALARM label");

  // 4. Aliases: "ok" -> success, "warn" -> warning
  showToast("Saved", "ok", 3000);
  assert.ok(children[children.length - 1].className.includes("sev-success"));
  assert.ok(children[children.length - 1].innerHTML.includes("SUCCESS"));

  showToast("Careful", "warn", 3000);
  assert.ok(children[children.length - 1].className.includes("sev-warning"));
  assert.ok(children[children.length - 1].innerHTML.includes("WARNING"));

  // 5. hideToast(false) clears all toasts
  hideToast(false);
  assert.strictEqual(children.length, 0);
}

function testMirrors() {
  for (const name of ["index.html", "css/style.css", "js/app.js"]) {
    assert.strictEqual(
      sha256File(`public/${name}`),
      sha256File(`frontend/public/${name}`),
      `Mirror mismatch for ${name}`,
    );
  }
}

function testCardHealthPillResponsive() {
  const css = fs.readFileSync(path.join(ROOT, "public/css/style.css"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "public/js/app.js"), "utf8");

  assert.ok(css.includes("container-name: card-hdr;"), "card-hdr must declare container-name");
  assert.ok(css.includes("@container card-hdr (max-width: 289px)"), "compact container rule missing");
  assert.ok(css.includes("@container card-hdr (max-width: 195px)"), "dot-only container rule missing");
  assert.ok(css.includes(".inv-card-health-pill"), "health pill styles missing");
  assert.match(css, /\.card-title\s*\{[\s\S]*?white-space:\s*nowrap;/, "card-title must forbid wrapping");
  assert.ok(js.includes("inv-hp-dot"), "app.js must render inv-hp-dot");
  assert.ok(js.includes("inv-hp-label"), "app.js must render inv-hp-label");
  assert.ok(js.includes("inv-hp-short"), "app.js must render inv-hp-short");
}

function testExportRevealInFolder() {
  const mainJs = fs.readFileSync(path.join(ROOT, "electron/main.js"), "utf8");
  const preloadJs = fs.readFileSync(path.join(ROOT, "electron/preload.js"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "public/js/app.js"), "utf8");

  assert.ok(mainJs.includes("function installDownloadRevealHook()"), "electron/main.js missing installDownloadRevealHook");
  assert.ok(mainJs.includes('ses.on("will-download"'), "electron/main.js missing will-download listener");
  assert.ok(mainJs.includes('if (state !== "completed") return;'), "electron/main.js must guard completed state");
  assert.ok(mainJs.includes("shell.showItemInFolder(savePath);"), "electron/main.js must call showItemInFolder on download savePath");
  assert.ok(mainJs.includes('ipcMain.handle("show-item-in-folder"'), "electron/main.js missing show-item-in-folder IPC handler");
  assert.ok(preloadJs.includes("showItemInFolder:"), "electron/preload.js missing showItemInFolder bridge");
  assert.match(appJs, /async function openExportPathFolder\([\s\S]*?showItemInFolder[\s\S]*?openFolder/, "openExportPathFolder must prefer showItemInFolder before openFolder");
}

testProxyTimeoutsForFile("server/index.js");
testProxyTimeoutsForFile("backend/services/index.js");
testToastSeverityAndLifecycle();
testCardHealthPillResponsive();
testExportRevealInFolder();
testMirrors();
console.log("remoteProxyTimeoutsAndToast.test.js: ALL TESTS PASSED");
