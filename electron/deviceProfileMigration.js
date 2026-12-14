"use strict";

const fs = require("fs");
const path = require("path");

const DEVICE_ID_KEY = "inverter_2_device_id";
const EMPTY_PAGE = "<!doctype html><meta charset=utf-8><title>Device profile migration</title>";

// This is an identity migration, never a settings, credential or role migration.
function selectDeviceProfile(values = {}) {
  const id = String(values[DEVICE_ID_KEY] || "");
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) return null;
  const result = { [DEVICE_ID_KEY]: id };
  for (const key of [
    `inverter_2_device_profile:${id}:operator_name`,
    "inverter_2_operator_name",
    "inverter_2_device_name",
  ]) {
    if (typeof values[key] === "string") result[key] = values[key].slice(0, 80);
  }
  return result;
}

const READ_PROFILE = `(() => {
  const id = localStorage.getItem(${JSON.stringify(DEVICE_ID_KEY)});
  if (!id) return {};
  const keys = [${JSON.stringify(DEVICE_ID_KEY)},
    'inverter_2_device_profile:' + id + ':operator_name',
    'inverter_2_operator_name', 'inverter_2_device_name'];
  return Object.fromEntries(keys.map(key => [key, localStorage.getItem(key)]));
})()`;

async function withStorageWindow(BrowserWindow, storageSession, origins, action) {
  let win;
  let timer;
  const schemes = ["http", "file"];
  try {
    // Serve an inert document inside this session. Never contact an old gateway,
    // execute its application, or expose Electron/preload APIs to the probe.
    for (const scheme of schemes) {
      storageSession.protocol.handle(scheme, () => new Response(EMPTY_PAGE, {
        headers: { "Content-Type": "text/html", "Content-Security-Policy": "default-src 'none'" },
      }));
    }
    win = new BrowserWindow({
      show: false,
      webPreferences: { session: storageSession, nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const work = action({
      async read(origin) {
        if (!origins.includes(origin)) throw new Error("Unexpected device-profile origin");
        await win.loadURL(origin === "file://" ? "file:///__inverter_device_profile__.html" : `${origin}/__inverter_device_profile__`);
        return selectDeviceProfile(await win.webContents.executeJavaScript(READ_PROFILE));
      },
      async write(profile) {
        // Never replace an identity already present at the destination origin.
        await win.webContents.executeJavaScript(`(() => {
          if (localStorage.getItem(${JSON.stringify(DEVICE_ID_KEY)})) return;
          const profile = ${JSON.stringify(profile)};
          for (const [key, value] of Object.entries(profile)) localStorage.setItem(key, value);
        })()`);
        storageSession.flushStorageData();
      },
    });
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Device-profile migration timed out")), 15000);
    })]);
  } finally {
    clearTimeout(timer);
    if (win && !win.isDestroyed()) win.destroy();
    for (const scheme of schemes) storageSession.protocol.unhandle(scheme);
  }
}

function copyStorageSnapshot(sourceRoot, destinationRoot) {
  const source = path.join(sourceRoot, "Local Storage", "leveldb");
  if (!fs.existsSync(source)) return false;
  if (fs.lstatSync(source).isSymbolicLink()) throw new Error("Device-profile storage must not be a symbolic link");
  const destination = path.join(destinationRoot, "Local Storage", "leveldb");
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    // Chromium opens only the private snapshot, never the source profile or LOCK.
    if (entry.isFile() && entry.name !== "LOCK") {
      fs.copyFileSync(path.join(source, entry.name), path.join(destination, entry.name));
    }
  }
  return true;
}

async function migrateDeviceProfile({ BrowserWindow, session, userDataDir, sourceUserDataDirs = [], destinationOrigin }) {
  const url = new URL(destinationOrigin);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new Error("Device-profile destination must be the local dashboard");
  }
  const origins = [...new Set([url.origin, "http://localhost:3500", "http://127.0.0.1:3500", "file://"])];
  const destinationSession = session.defaultSession;
  return withStorageWindow(BrowserWindow, destinationSession, origins, async (destination) => {
    const existing = await destination.read(url.origin);
    if (existing) {
      // The dashboard may use its bundled file page when the local gateway is off.
      if (!await destination.read("file://")) await destination.write(existing);
      return { migrated: false, existing: true };
    }

    // Handles portable installs and a port change without a profile-directory move.
    let profile = null;
    for (const origin of origins.slice(1)) {
      profile = await destination.read(origin);
      if (profile) break;
    }
    if (!profile) {
      const roots = [...new Set(sourceUserDataDirs.map(dir => path.resolve(dir)))];
      for (const root of roots) {
        if (root.toLowerCase() === path.resolve(userDataDir).toLowerCase()) continue;
        if (!fs.existsSync(path.join(root, "Local Storage", "leveldb"))) continue;
        const snapshotRoot = fs.mkdtempSync(path.join(userDataDir, "device-profile-snapshot-"));
        let snapshotSession;
        try {
          copyStorageSnapshot(root, snapshotRoot);
          snapshotSession = session.fromPath(snapshotRoot, { cache: false });
          profile = await withStorageWindow(BrowserWindow, snapshotSession, origins, async (snapshot) => {
            for (const origin of origins) {
              const candidate = await snapshot.read(origin);
              if (candidate) return candidate;
            }
            return null;
          });
        } finally {
          // Discard copied browser records after extracting the small allow-list.
          if (snapshotSession) await snapshotSession.clearStorageData({ storages: ["localstorage"] });
        }
        if (profile) break;
      }
    }
    if (!profile) return { migrated: false, existing: false };
    await destination.read(url.origin);
    await destination.write(profile);
    const saved = await destination.read(url.origin);
    if (saved?.[DEVICE_ID_KEY] !== profile[DEVICE_ID_KEY]) throw new Error("Device-profile identity verification failed");
    if (!await destination.read("file://")) await destination.write(profile);
    return { migrated: true, existing: false };
  });
}

module.exports = { migrateDeviceProfile, selectDeviceProfile };
