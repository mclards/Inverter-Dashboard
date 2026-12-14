"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { createHash } = require("crypto");
const { selectDeviceProfile } = require("../../electron/deviceProfileMigration");

assert.strictEqual(selectDeviceProfile({}), null);
assert.strictEqual(selectDeviceProfile({ inverter_2_device_id: "bad\nid" }), null);
assert.deepStrictEqual(selectDeviceProfile({ inverter_2_device_id: "device-1", role: "developer", token: "secret" }), { inverter_2_device_id: "device-1" });

if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  console.log("deviceProfileMigration.test.js: PASS (allow-list); Chromium integration skipped on headless Linux appliance");
  return;
}

const repo = path.resolve(__dirname, "../..");
const tempBase = path.join(repo, ".tmp");
fs.mkdirSync(tempBase, { recursive: true });
const root = fs.mkdtempSync(path.join(tempBase, "device-profile-regression-"));
const executable = process.versions.electron ? process.execPath : require("electron");
try {
  let sourceSnapshot;
  for (const phase of ["seed", "migrate"]) {
    const env = { ...process.env, INVERTER_PROFILE_TEST_ROOT: root, INVERTER_PROFILE_TEST_PHASE: phase };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(executable, [path.join(__dirname, "fixtures/deviceProfileMigration.electron.js")], {
      env, cwd: repo, encoding: "utf8", windowsHide: true, timeout: 60000,
    });
    assert.strictEqual(result.status, 0, `${phase} failed: ${result.error?.message || ""}\n${result.stdout}\n${result.stderr}`);
    const source = path.join(root, "previous-profile", "Local Storage", "leveldb");
    const snapshot = Object.fromEntries(fs.readdirSync(source).sort().map(file => [file,
      createHash("sha256").update(fs.readFileSync(path.join(source, file))).digest("hex"),
    ]));
    if (phase === "seed") sourceSnapshot = snapshot;
    else assert.deepStrictEqual(snapshot, sourceSnapshot, "source browser storage must remain byte-for-byte unchanged");
  }
  console.log("deviceProfileMigration.test.js: PASS (Chromium profile copy, port migration, idempotence, allow-list)");
} finally {
  // Only remove this test's own scratch tree, after its Electron processes exit.
  const relative = path.relative(tempBase, root);
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) fs.rmSync(root, { recursive: true, force: true });
}
