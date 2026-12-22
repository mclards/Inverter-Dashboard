"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const guard = require("../publicAssetGuard");

const ROOT = path.resolve(__dirname, "../..");

function run() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adsi-asset-guard-"));
  try {
    const pubDir = path.join(tmp, "public");
    const mirDir = path.join(tmp, "frontend", "public");
    fs.mkdirSync(path.join(pubDir, "js"), { recursive: true });
    fs.mkdirSync(path.join(mirDir, "js"), { recursive: true });

    const validContent = "/* valid app.js */\n" + "console.log('ok');\n".repeat(100);
    const pubApp = path.join(pubDir, "js", "app.js");
    const mirApp = path.join(mirDir, "js", "app.js");
    fs.writeFileSync(mirApp, validContent, "utf8");

    // Test 1: 0-byte public/js/app.js auto-heals atomically from frontend/public mirror
    fs.writeFileSync(pubApp, "", "utf8");
    const r1 = guard.repairTruncatedPublicAsset(pubDir, mirDir, "js/app.js", { log: null });
    assert.strictEqual(r1.repaired, true, "0-byte asset must be repaired");
    assert.strictEqual(r1.oldBytes, 0);
    assert.strictEqual(fs.readFileSync(pubApp, "utf8"), validContent, "restored file must match mirror byte-for-byte");

    // Test 2: Intact public/js/app.js is untouched
    const r2 = guard.repairTruncatedPublicAsset(pubDir, mirDir, "js/app.js", { log: null });
    assert.strictEqual(r2.repaired, false, "intact asset must not be rewritten");
    assert.strictEqual(r2.reason, "intact");

    // Test 3: Missing public/js/app.js is also restored
    fs.unlinkSync(pubApp);
    const r3 = guard.repairAllCriticalPublicAssets(pubDir, mirDir, { log: null });
    const appRes = r3.find((x) => x.relPath === "js/app.js");
    assert.strictEqual(appRes.repaired, true, "missing asset must be restored");
    assert.strictEqual(fs.readFileSync(pubApp, "utf8"), validContent);

    // Test 4: .asar packaged path is safely skipped
    const r4 = guard.repairTruncatedPublicAsset(
      path.join(tmp, "app.asar", "public"),
      mirDir,
      "js/app.js",
      { log: null },
    );
    assert.strictEqual(r4.repaired, false);
    assert.strictEqual(r4.reason, "asar_skip");

    // Test 5: Path traversal is rejected
    const r5 = guard.repairTruncatedPublicAsset(pubDir, mirDir, "../secret.txt", { log: null });
    assert.strictEqual(r5.repaired, false);
    assert.strictEqual(r5.reason, "path_traversal");

    // Test 6: All launch/server/main entry points wire the guard and fast-fail watchdog
    const serverSrc = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
    const backendSrc = fs.readFileSync(path.join(ROOT, "backend", "services", "index.js"), "utf8");
    const launcherSrc = fs.readFileSync(path.join(ROOT, "start-electron.js"), "utf8");
    const mainSrc = fs.readFileSync(path.join(ROOT, "electron", "main.js"), "utf8");

    assert.ok(serverSrc.includes("./publicAssetGuard"), "server/index.js must require publicAssetGuard");
    assert.ok(serverSrc.includes("_staticGzipCache.delete(healed.path)"), "server/index.js must evict stale gzip entry after repair");
    assert.strictEqual(serverSrc, backendSrc, "server/index.js and backend/services/index.js must match");
    assert.ok(launcherSrc.includes("./server/publicAssetGuard"), "start-electron.js must invoke publicAssetGuard");
    assert.ok(mainSrc.includes("armMainScriptCheckTimer"), "electron/main.js must arm 6s script execution watchdog");
    assert.ok(mainSrc.includes("typeof window.showToast === 'function'"), "watchdog must probe js/app.js execution");

    console.log("publicAssetAutoHeal.test.js: PASS");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

run();
