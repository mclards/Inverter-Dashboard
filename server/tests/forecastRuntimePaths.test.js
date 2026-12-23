"use strict";

const assert = require("assert");
const { spawnSync } = require("child_process");
const path = require("path");

// Execute only the path declarations with a fake filesystem; importing the
// full worker would create directories, load models, and contact providers.
const script = String.raw`
from pathlib import Path, PurePosixPath, PureWindowsPath
from types import SimpleNamespace

files = ['services/forecast_engine.py', 'backend/engines/forecast/forecast_engine.py']
cases = [
    ('linux', {'INVERTER_STORAGE_DIR': '/var/lib/inverter-dashboard', 'INVERTER_DATA_DIR': '/var/lib/inverter-dashboard/db'}, '/var/lib/inverter-dashboard', '/var/lib/inverter-dashboard/db/adsi.db', '/var/lib/inverter-dashboard/db/ipconfig.json'),
    ('linux', {}, '/var/lib/inverter-dashboard', '/var/lib/inverter-dashboard/db/adsi.db', '/var/lib/inverter-dashboard/db/ipconfig.json'),
    ('linux', {'INVERTER_STORAGE_DIR': '/operator/runtime'}, '/operator/runtime', '/operator/runtime/db/adsi.db', '/operator/runtime/db/ipconfig.json'),
    ('linux', {'INVERTER_STORAGE_DIR': '/operator/runtime', 'INVERTER_DATA_DIR': '/operator/db', 'IM_DATA_DIR': '/ignored'}, '/operator/runtime', '/operator/db/adsi.db', '/operator/db/ipconfig.json'),
    ('linux', {'INVERTER_PORTABLE_DATA_DIR': '/portable'}, '/portable/programdata', '/portable/db/adsi.db', '/portable/config/ipconfig.json'),
    ('win32', {'PROGRAMDATA': r'C:\ProgramData', 'APPDATA': r'C:\Users\fixture\AppData'}, r'C:\ProgramData\Inverter-Dashboard', r'C:\ProgramData\Inverter-Dashboard\db\adsi.db', r'C:\ProgramData\Inverter-Dashboard\db\ipconfig.json'),
]
for file in files:
    source = Path(file).read_text(encoding='utf8')
    block = source[source.index('PORTABLE_ROOT_RAW ='):source.index('SQLITE_READ_TIMEOUT_SEC =')]
    for platform, env, base, db, ipconfig in cases:
        Pure = PureWindowsPath if platform == 'win32' else PurePosixPath
        for exists in [False, True]:
            class FakePath(Pure):
                def exists(self): return exists
                def resolve(self): return self
                @classmethod
                def home(cls): return cls('/fixture/home')
            scope = {'Path': FakePath, 'os': SimpleNamespace(getenv=lambda key: env.get(key)), 'sys': SimpleNamespace(platform=platform), '__file__': '/fixture/repository/' + file}
            exec(compile(block, file, 'exec'), scope)
            assert scope['BASE'] == Pure(base if exists or base != '/portable/programdata' else '/portable'), (file, platform, scope['BASE'])
            assert scope['APP_DB_FILE'] == Pure(db), (file, platform, scope['APP_DB_FILE'])
            assert scope['IPCONFIG_FILE'] == Pure(ipconfig), (file, platform, scope['IPCONFIG_FILE'])
            assert scope['WEATHER_DIR'] == scope['BASE'] / 'weather'
            assert scope['PORTABLE_ROOT'] is None or 'INVERTER_PORTABLE_DATA_DIR' in env
print('forecast runtime paths: 24 cases passed; repository storage never overrides runtime settings')
`;
const result = spawnSync(process.platform === "win32" ? "python" : "python3", ["-c", script], {
  cwd: path.resolve(__dirname, "../.."), encoding: "utf8", windowsHide: true,
});
assert.ifError(result.error);
assert.strictEqual(result.status, 0, result.stderr || result.stdout);
console.log(result.stdout.trim());

const fs = require("fs");
for (const gatewayRel of ["server/index.js", "backend/services/index.js"]) {
  const src = fs.readFileSync(path.resolve(__dirname, "../..", gatewayRel), "utf8");
  assert(
    src.includes('"ForecastCoreService.py", "forecast_engine.py"'),
    `${gatewayRel} must support both ForecastCoreService.py and forecast_engine.py`,
  );
  assert(
    src.includes('"/opt/inverter-dashboard"') && src.includes('"backend", "engines", "forecast"'),
    `${gatewayRel} must resolve Linux venv and backend/engines/forecast launch paths`,
  );
  assert(
    src.includes('ADSI_FORECAST_DIRECT_UNDER_PARENT_LOCK: "1"'),
    `${gatewayRel} must pass ADSI_FORECAST_DIRECT_UNDER_PARENT_LOCK="1" to Node-spawned forecast children`,
  );
  assert(
    src.includes("process.env.INVERTER_STORAGE_DIR") &&
      src.includes('process.platform === "linux"') &&
      src.includes('"/var/lib/inverter-dashboard"'),
    `${gatewayRel} must resolve PROGRAMDATA_ROOT from INVERTER_STORAGE_DIR and Linux default /var/lib/inverter-dashboard`,
  );
}
console.log("forecast gateway launch paths: server/index.js and backend/services/index.js verified");
