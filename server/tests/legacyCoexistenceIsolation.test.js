"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

console.log("=== Running Legacy Coexistence & Isolation Tests ===");

// 1. Electron main.js isolation invariants
const mainSource = read("electron/main.js");

// UserData isolation
assert.match(
  mainSource,
  /path\.join\(appData,\s*"Inverter-Dashboard-v2"\)/,
  "electron/main.js must isolate userData to Inverter-Dashboard-v2 on Windows",
);
assert.match(
  mainSource,
  /configureRuntimeUserData\(\);[\s\S]*?const\s+_gotSingleInstanceLock/,
  "configureRuntimeUserData must run before app.requestSingleInstanceLock()",
);

// AppUserModelId isolation
assert.match(
  mainSource,
  /app\.setAppUserModelId\("com\.engr-m\.inverter-dashboard-app"\)/,
  "electron/main.js must set AppUserModelId to com.engr-m.inverter-dashboard-app",
);

// Registry isolation with backward-compatible read
assert.match(
  mainSource,
  /const\s+LICENSE_REG_PATH\s*=\s*"HKCU\\\\Software\\\\Inverter-Dashboard\\\\License"/,
  "LICENSE_REG_PATH must target Inverter-Dashboard",
);
assert.match(
  mainSource,
  /const\s+LEGACY_LICENSE_REG_PATH\s*=\s*"HKCU\\\\Software\\\\InverterDashboard\\\\License"/,
  "LEGACY_LICENSE_REG_PATH must be preserved as fallback read source",
);
assert.match(
  mainSource,
  /if\s*\(!val\s*&&\s*regPath\s*===\s*LICENSE_REG_PATH\s*&&\s*typeof\s+LEGACY_LICENSE_REG_PATH\s*===\s*"string"\)/,
  "readRegistryValue must fall back to legacy registry key when reading license",
);

// Path-scoped process termination
assert.match(
  mainSource,
  /function\s+killOwnedProcessesByImageNames\s*\(/,
  "electron/main.js must define killOwnedProcessesByImageNames",
);
assert.match(
  mainSource,
  /exePath\.includes\("adsi-dashboard"\)\s*\|\|\s*exePath\.includes\("programdata\\\\inverterdashboard"\)/,
  "killOwnedProcessesByImageNames must strictly ignore legacy adsi-dashboard processes",
);
assert.doesNotMatch(
  mainSource,
  /killImageNames\(LEGACY_SERVICE_IMAGE_NAMES\)/,
  "startServer must never execute blind killImageNames on legacy services",
);

// Desktop port defaults
assert.match(
  mainSource,
  /const\s+DESKTOP_DEFAULT_SERVER_PORT\s*=\s*3570/,
  "electron/main.js must default desktop web server to port 3570",
);
assert.match(
  mainSource,
  /const\s+DESKTOP_DEFAULT_ENGINE_PORT\s*=\s*9170/,
  "electron/main.js must default desktop telemetry engine to port 9170",
);
assert.match(
  mainSource,
  /const\s+DESKTOP_DEFAULT_CALIBRATOR_PY_PORT\s*=\s*9270/,
  "electron/main.js must default desktop calibrator python to port 9270",
);
assert.match(
  mainSource,
  /const\s+DESKTOP_DEFAULT_CALIBRATOR_NODE_PORT\s*=\s*3670/,
  "electron/main.js must default desktop calibrator node to port 3670",
);
assert.match(
  mainSource,
  /const\s+DESKTOP_DEFAULT_TAPO_API_PORT\s*=\s*19870/,
  "electron/main.js must default desktop Tapo API to port 19870",
);
assert.match(
  mainSource,
  /const\s+DESKTOP_DEFAULT_HIK_API_PORT\s*=\s*19970/,
  "electron/main.js must default desktop Hikvision API to port 19970",
);

// 2. Storage paths isolation
const storagePathsSource = read("server/storagePaths.js");
assert.doesNotMatch(
  storagePathsSource,
  /["']ADSI-Dashboard["']/,
  "server/storagePaths.js must not contain ADSI-Dashboard fallback",
);
assert.doesNotMatch(
  storagePathsSource,
  /["']ADSI-InverterDashboard["']/,
  "server/storagePaths.js must not contain ADSI-InverterDashboard fallback",
);

// 3. Exporter CSV save path isolation
const exporterSource = read("server/exporter.js");
assert.match(
  exporterSource,
  /C:\\\\Logs\\\\Inverter-Dashboard/,
  "server/exporter.js default csvSavePath must be C:\\Logs\\Inverter-Dashboard",
);

// 4. Calibrator server DB path isolation
const calibratorServerSource = read("server/calibratorServer.js");
assert.match(
  calibratorServerSource,
  /\.inverter-dashboard-calibrator/,
  "server/calibratorServer.js must use ~/.inverter-dashboard-calibrator for DB",
);

// 5. Inverter engine Python port & kill isolation
const pyEngineSource = read("services/inverter_engine.py");
assert.match(
  pyEngineSource,
  /INVERTER_ENGINE_PORT/,
  "services/inverter_engine.py must respect INVERTER_ENGINE_PORT",
);
assert.match(
  pyEngineSource,
  /"adsi-dashboard"\s+in\s+exe_path\s+or\s+"programdata\\\\inverterdashboard"\s+in\s+exe_path/,
  "services/inverter_engine.py free_engine_port must skip legacy dashboard processes",
);

// 6. Calibrator python port isolation
const pyCalibratorSource = read("services/calibrator_app.py");
assert.match(
  pyCalibratorSource,
  /CALIBRATOR_PY_PORT/,
  "services/calibrator_app.py must respect CALIBRATOR_PY_PORT",
);

// 7. Server index dynamic port and migration
const serverIndexSource = read("server/index.js");
assert.match(
  serverIndexSource,
  /INVERTER_ENGINE_PORT/,
  "server/index.js must dynamically resolve INVERTER_ENGINE_PORT",
);
assert.match(
  serverIndexSource,
  /C:\\\\Logs\\\\Inverter-Dashboard/,
  "server/index.js default csvSavePath must be C:\\Logs\\Inverter-Dashboard",
);

// 8. Go2rtc dynamic port isolation
const go2rtcSource = read("server/go2rtcManager.js");
assert.match(
  go2rtcSource,
  /GO2RTC_API_PORT/,
  "server/go2rtcManager.js must respect GO2RTC_API_PORT",
);
assert.match(
  go2rtcSource,
  /GO2RTC_RTSP_PORT/,
  "server/go2rtcManager.js must respect GO2RTC_RTSP_PORT",
);
assert.match(
  go2rtcSource,
  /GO2RTC_WEBRTC_PORT/,
  "server/go2rtcManager.js must respect GO2RTC_WEBRTC_PORT",
);

// 9. Hikvision dynamic port isolation
const hikvisionSource = read("server/hikvisionManager.js");
assert.match(
  hikvisionSource,
  /HIKVISION_GO2RTC_API_PORT/,
  "server/hikvisionManager.js must respect HIKVISION_GO2RTC_API_PORT",
);
assert.match(
  hikvisionSource,
  /HIKVISION_RTSP_PORT/,
  "server/hikvisionManager.js must respect HIKVISION_RTSP_PORT",
);
assert.match(
  hikvisionSource,
  /HIKVISION_WEBRTC_PORT/,
  "server/hikvisionManager.js must respect HIKVISION_WEBRTC_PORT",
);

console.log("PASS: All legacy coexistence and isolation checks succeeded!");
