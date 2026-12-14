"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { app, BrowserWindow, session } = require("electron");
const { migrateDeviceProfile } = require("../../../electron/deviceProfileMigration");

const root = process.env.INVERTER_PROFILE_TEST_ROOT;
const phase = process.env.INVERTER_PROFILE_TEST_PHASE;
if (!root || !phase) throw new Error("Isolated test root and phase are required");
const userData = path.join(root, phase === "seed" ? "previous-profile" : "new-profile");
fs.mkdirSync(userData, { recursive: true });
app.setPath("userData", userData);
app.setPath("sessionData", userData);
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});

async function storage(origin, script) {
  const ses = session.defaultSession;
  const scheme = origin.startsWith("file:") ? "file" : "http";
  ses.protocol.handle(scheme, () => new Response("<!doctype html><title>Test fixture</title>", { headers: { "Content-Type": "text/html" } }));
  const win = new BrowserWindow({ show: false, webPreferences: { session: ses, nodeIntegration: false, contextIsolation: true, sandbox: true } });
  try {
    await win.loadURL(scheme === "file" ? origin : `${origin}/fixture`);
    const result = await win.webContents.executeJavaScript(script);
    ses.flushStorageData();
    return result;
  } finally {
    win.destroy();
    ses.protocol.unhandle(scheme);
  }
}

app.whenReady().then(async () => {
  const oldOrigin = "http://localhost:3500";
  const newOrigin = "http://localhost:3570";
  const id = "fixture-device-123";
  const profileKey = `inverter_2_device_profile:${id}:operator_name`;
  if (phase === "seed") {
    await storage(oldOrigin, `(() => {
      const values = ${JSON.stringify({ inverter_2_device_id: id, [profileKey]: "Fixture Operator", inverter_2_operator_name: "Fixture Operator", inverter_2_device_name: "Fixture Workstation", savedRole: "developer", remoteApiToken: "fixture-secret", ipconfig: "must-not-import" })};
      for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
    })()`);
    console.log("fixture seeded");
  } else {
    const migrate = origin => migrateDeviceProfile({
      BrowserWindow, session, userDataDir: userData,
      sourceUserDataDirs: [path.join(root, "previous-profile")], destinationOrigin: origin,
    });
    const result = await migrate(newOrigin);
    assert.strictEqual(result.migrated, true);
    const restored = await storage(newOrigin, "Object.fromEntries(Object.entries(localStorage))");
    assert.strictEqual(restored.inverter_2_device_id, id);
    assert.strictEqual(restored[profileKey], "Fixture Operator");
    assert.strictEqual(restored.inverter_2_device_name, "Fixture Workstation");
    assert.strictEqual(restored.savedRole, undefined);
    assert.strictEqual(restored.remoteApiToken, undefined);
    assert.strictEqual(restored.ipconfig, undefined);
    assert.strictEqual(await storage("file:///C:/fixture-dashboard/index.html", "localStorage.getItem('inverter_2_device_id')"), id, "bundled file fallback must retain the same identity");

    // A later startup must keep the existing identity and updated operator name.
    await storage(newOrigin, `localStorage.setItem(${JSON.stringify(profileKey)}, 'Updated Operator')`);
    assert.strictEqual((await migrate(newOrigin)).existing, true);
    assert.strictEqual(await storage(newOrigin, `localStorage.getItem(${JSON.stringify(profileKey)})`), "Updated Operator");

    // Portable-style port-only migration uses current session storage, without any source directory.
    await storage(oldOrigin, `localStorage.setItem('inverter_2_device_id', 'portable-fixture')`);
    const portable = await migrateDeviceProfile({ BrowserWindow, session, userDataDir: userData, sourceUserDataDirs: [], destinationOrigin: "http://localhost:3571" });
    assert.strictEqual(portable.migrated, true);
    assert.strictEqual(await storage("http://localhost:3571", "localStorage.getItem('inverter_2_device_id')"), "portable-fixture");
    assert.strictEqual(session.defaultSession.protocol.isProtocolHandled ? await session.defaultSession.protocol.isProtocolHandled("http") : false, false);
    console.log("device profile migration verified in real Chromium");
  }
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
