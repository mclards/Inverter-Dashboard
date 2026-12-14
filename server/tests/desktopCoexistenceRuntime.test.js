"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { EventEmitter } = require("events");
const yaml = require("js-yaml");
const root = path.resolve(__dirname, "../..");

// Exercise the actual desktop launch function and standalone entrypoint together.
const main = fs.readFileSync(path.join(root, "electron/main.js"), "utf8");
const configure = main.slice(main.indexOf("function configureRuntimeUserData()"), main.indexOf("\nconfigureRuntimeUserData();"));
for (const portable of ["", path.join(root, ".tmp", "portable-profile")]) {
  const assigned = {};
  vm.runInNewContext(`${configure}\nconfigureRuntimeUserData();`, {
    PORTABLE_DATA_DIR: portable, path,
    fs: { mkdirSync() {}, existsSync() { return false; } },
    app: { getPath() { return path.join(root, ".tmp", "app-data"); }, setPath(key, value) { assigned[key] = value; } },
    process: { platform: "win32", env: {} }, console: { log() {}, warn() {}, error() {} },
  });
  const expected = portable ? path.join(portable, "userData") : path.join(root, ".tmp", "app-data", "Inverter-Dashboard-v2");
  assert.strictEqual(assigned.userData, expected);
  assert.strictEqual(assigned.sessionData, expected, "Chromium must use the same isolated/portable profile");
}
const launch = main.slice(main.indexOf("function spawnCalibratorNode()"), main.indexOf("async function waitForCalibratorReady"));
for (const pythonPort of [9270, 19270]) {
  let spawned;
  const child = new EventEmitter(); child.pid = 123;
  const context = {
    calibratorNodeProc: null, CALIBRATOR_NODE_PORT: 3670, CALIBRATOR_PY_PORT: pythonPort,
    CALIBRATOR_NODE_ENTRY: "server/calibratorMain.js", __dirname: path.join(root, "electron"),
    app: { isPackaged: false }, path, process: { execPath: "electron", env: {} },
    console: { log() {}, warn() {}, error() {} }, _attachCalibratorLogging() {},
    spawn(cmd, args, opts) { spawned = { args, opts }; return child; },
  };
  vm.runInNewContext(`${launch}\nspawnCalibratorNode();`, context);
  let config;
  vm.runInNewContext(fs.readFileSync(path.join(root, "server/calibratorMain.js"), "utf8"), {
    require() { return { startCalibratorServer(opts) { config = opts; return { server: { listen() {} }, close() {} }; } }; },
    process: { argv: ["electron", ...spawned.args], env: spawned.opts.env, on() {} },
    console: { log() {} },
  });
  assert.strictEqual(config.calibratorPythonBase, `http://127.0.0.1:${pythonPort}`);
  assert.strictEqual(config.port, 3670);
}

// Test all shipped managers at the process-spawn boundary with real YAML parsing.
for (const file of ["server/go2rtcManager.js", "backend/services/go2rtcManager.js", "backend/engines/go2rtc/go2rtcManager.js"]) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  const fn = source.slice(source.indexOf("function buildSpawnArgs("), source.indexOf("\n/*", source.indexOf("function buildSpawnArgs(")));
  const context = { API_PORT: 19870, RTSP_PORT: 18554, WEBRTC_PORT: 18555 };
  vm.runInNewContext(`${fn}\nthis.args = buildSpawnArgs('camera.yaml');`, context);
  assert.strictEqual(context.args[0], "-config");
  assert.strictEqual(context.args[1], "camera.yaml");
  assert.strictEqual(context.args[2], "-config");
  const override = JSON.parse(context.args[3]);
  for (const base of [
    'api:\n  listen: ":1984"\nwebrtc:\n  listen: ":8555"\nrtsp:\n  listen: "127.0.0.1:8554"\n  username: camera-user\nstreams: {camera: "rtsp://fixture/stream"}',
    "api: {listen: ':1984', origin: '*'}\nwebrtc: {listen: ':8555'}\nrtsp: {listen: ':8554', username: camera-user}\nstreams: {camera: 'rtsp://fixture/stream'}",
    "streams: {camera: 'rtsp://fixture/stream'}",
  ]) {
    const merged = yaml.load(base);
    for (const [section, fields] of Object.entries(override)) merged[section] = { ...merged[section], ...fields };
    assert.strictEqual(merged.rtsp.listen, "127.0.0.1:18554");
    assert.strictEqual(merged.api.listen, ":19870");
    assert.strictEqual(merged.webrtc.listen, ":18555");
    assert.strictEqual(merged.streams.camera, "rtsp://fixture/stream");
    if (base.includes("camera-user")) assert.strictEqual(merged.rtsp.username, "camera-user");
  }
  // No base file must still honor the requested isolated ports.
  vm.runInNewContext(`${fn}\nthis.args = buildSpawnArgs(null);`, context);
  assert.strictEqual(context.args[0], "-config");
  assert.strictEqual(JSON.parse(context.args[1]).rtsp.listen, "127.0.0.1:18554");
  const defaults = { API_PORT: 1984, RTSP_PORT: 8554, WEBRTC_PORT: 8555 };
  vm.runInNewContext(`${fn}\nthis.args = buildSpawnArgs('camera.yaml');`, defaults);
  assert.deepStrictEqual(Array.from(defaults.args), ["-config", "camera.yaml"]);
}
console.log("desktopCoexistenceRuntime.test.js: PASS (calibrator proxy; all go2rtc listener overlays)");
