"use strict";

const assert = require("assert");
const childProcess = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

const linuxFiles = [
  "deploy/linux/install.sh",
  "deploy/linux/setup.sh",
  "deploy/linux/update.sh",
  "deploy/linux/scripts/inverter-db-check.sh",
  "deploy/linux/scripts/inverter-health-check.sh",
  "deploy/linux/scripts/inverter-ipconfig-seed.js",
  "deploy/linux/scripts/tailscale-setup.sh",
  "deploy/linux/default/inverter-dashboard",
  "deploy/linux/default/go2rtc.yaml",
  "deploy/linux/default/ipconfig.json",
  "deploy/linux/systemd/inverter.target",
  "deploy/linux/systemd/inverter-engine.service",
  "deploy/linux/systemd/inverter-server.service",
  "deploy/linux/systemd/inverter-forecast.service",
  "deploy/linux/systemd/inverter-go2rtc.service",
];

for (const rel of linuxFiles) {
  const raw = fs.readFileSync(path.join(ROOT, rel));
  assert.notDeepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} must not contain a UTF-8 BOM`);
  assert.equal(raw.includes(Buffer.from("\r\n")), false, `${rel} must use LF line endings`);
}

for (const rel of [
  "deploy/linux/install.sh",
  "deploy/linux/setup.sh",
  "deploy/linux/update.sh",
  "deploy/linux/scripts/inverter-db-check.sh",
  "deploy/linux/scripts/inverter-health-check.sh",
  "deploy/linux/scripts/tailscale-setup.sh",
]) {
  assert.match(read(rel), /^#!\/usr\/bin\/env bash\n/, `${rel} must have an executable Linux shebang`);
}

const attrs = read(".gitattributes");
assert.match(attrs, /\*\.sh text eol=lf/);
assert.match(attrs, /deploy\/linux\/\*\* text eol=lf/);

const canonicalInstallCommand = "sudo bash -c 'command -v curl >/dev/null || { apt-get update -qq && apt-get install -y -qq ca-certificates curl; }; curl -fsSL https://raw.githubusercontent.com/mclards/Inverter-Dashboard/main/deploy/linux/install.sh | bash'";
for (const rel of [
  "AGENTS.md",
  "README.md",
  "LINUX-INSTALL-UPDATE-GUIDE.md",
  "implemented/linux-production-appliance.md",
]) {
  assert.ok(read(rel).includes(canonicalInstallCommand), `${rel} must retain the canonical Linux command`);
}
for (const rel of ["CLAUDE.md", "GEMINI.md", ".github/copilot-instructions.md"]) {
  const instructions = read(rel);
  assert.match(instructions, /AGENTS\.md/);
  assert.match(instructions, /LINUX-INSTALL-UPDATE-GUIDE\.md/);
}

const environment = read("deploy/linux/default/inverter-dashboard");
assert.match(environment, /^ADSI_SERVER_PORT=3500$/m);
assert.match(environment, /^INVERTER_DATA_DIR=\/var\/lib\/inverter-dashboard\/db$/m);
assert.match(environment, /^INVERTER_STORAGE_DIR=\/var\/lib\/inverter-dashboard$/m);
assert.match(environment, /^ADSI_LOGIN_CREDENTIAL_PATH=\/var\/lib\/inverter-dashboard\/auth\/credentials\.json$/m);
assert.doesNotMatch(environment, /^INVERTER_PORTABLE_DATA_DIR=/m);

const setup = read("deploy/linux/setup.sh");
assert.match(setup, /REPO_ROOT.*!=.*APP_DIR/);
assert.match(setup, /GO2RTC_VERSION="1\.9\.14"/);
assert.match(setup, /sha256sum --check --status/);
assert.match(setup, /inverter-health-check\.sh" --wait 30/);
assert.match(setup, /error "Installation completed, but one or more services are not healthy\."/);
assert.match(setup, /cp -a "\$\{ENV_FILE\}" "\$\{ENV_FILE\}\.pre-db-layout"/);
assert.match(setup, /sed -i[\s\S]*INVERTER_PORTABLE_DATA_DIR/);
assert.match(setup, /NODESOURCE_KEYRING="\/usr\/share\/keyrings\/nodesource\.gpg"/);
assert.match(setup, /install -m 644 -o root -g root "\$\{NODE_KEY_GPG\}" "\$\{NODESOURCE_KEYRING\}"/);
assert.match(setup, /gpg --batch --no-default-keyring --keyring "\$\{NODE_KEY_GPG\}" --list-keys/);
assert.match(setup, /Signed-By: \$\{NODESOURCE_KEYRING\}/);
assert.match(setup, /inverter-ipconfig-seed\.js/);
assert.match(setup, /deploy\/linux\/default\/ipconfig\.json/);
assert.match(setup, /inspect\.signature\(ModbusTcpClient\.read_input_registers\)/);
assert.match(setup, /'slave' in inspect\.signature/);
assert.doesNotMatch(setup, /gpg --dearmor --yes -o \/etc\/apt\/keyrings\/nodesource\.gpg/);

const topologySeed = JSON.parse(read("deploy/linux/default/ipconfig.json"));
for (const map of ["inverters", "poll_interval", "units", "losses"]) {
  assert.equal(Object.keys(topologySeed[map]).length, 27, `${map} must seed all 27 inverter records`);
}
assert.deepEqual(topologySeed.units["8"], [2, 4], "sparse node assignments must remain sparse");
assert.deepEqual(topologySeed.units["23"], [3, 4], "disabled nodes must not be silently re-enabled");
assert.equal(topologySeed.inverters["6"], "192.168.1.136");

const topologySeeder = read("deploy/linux/scripts/inverter-ipconfig-seed.js");
assert.match(topologySeeder, /isSyntheticFreshInstall/);
assert.match(topologySeeder, /pre-canonical-seed/);
assert.match(topologySeeder, /Preserved operator topology/);

const seedTestDir = fs.mkdtempSync(path.join(os.tmpdir(), "inverter-linux-seed-"));
try {
  const seedPath = path.join(ROOT, "deploy/linux/default/ipconfig.json");
  const targetPath = path.join(seedTestDir, "ipconfig.json");
  const runSeeder = () => childProcess.execFileSync(
    process.execPath,
    [path.join(ROOT, "deploy/linux/scripts/inverter-ipconfig-seed.js"), seedPath, targetPath],
    { encoding: "utf8" },
  );

  runSeeder();
  assert.deepEqual(JSON.parse(fs.readFileSync(targetPath, "utf8")), topologySeed);

  const customized = structuredClone(topologySeed);
  customized.inverters["1"] = "192.168.1.200";
  fs.writeFileSync(targetPath, JSON.stringify(customized));
  assert.match(runSeeder(), /Preserved operator topology/);
  assert.equal(JSON.parse(fs.readFileSync(targetPath, "utf8")).inverters["1"], "192.168.1.200");

  const synthetic = { inverters: {}, poll_interval: {}, units: {}, losses: {} };
  for (let index = 1; index <= 27; index += 1) {
    const key = String(index);
    synthetic.inverters[key] = `192.168.1.${100 + index}`;
    synthetic.poll_interval[key] = 0.05;
    synthetic.units[key] = [1, 2, 3, 4];
    synthetic.losses[key] = 2.5;
  }
  fs.writeFileSync(targetPath, JSON.stringify(synthetic));
  assert.match(runSeeder(), /Replaced the untouched synthetic topology/);
  assert.deepEqual(JSON.parse(fs.readFileSync(targetPath, "utf8")), topologySeed);
  assert.ok(fs.existsSync(`${targetPath}.pre-canonical-seed`));
} finally {
  fs.rmSync(seedTestDir, { recursive: true, force: true });
}

const bootstrap = read("deploy/linux/install.sh");
assert.match(bootstrap, /apt-get install -y -qq ca-certificates git/);
assert.match(bootstrap, /git clone --depth 1 --branch main/);
assert.match(bootstrap, /core\.fileMode false/);
assert.match(bootstrap, /fetch origin main/);
assert.match(bootstrap, /exec "\$\{APP_DIR\}\/deploy\/linux\/setup\.sh"/);
assert.match(bootstrap, /Removing the unreadable NodeSource repository left by an older installer/);

const updater = read("deploy/linux/update.sh");
for (const [name, source] of [["bootstrap", bootstrap], ["updater", updater]]) {
  assert.match(source, /status --porcelain/, `${name} must reject local edits`);
  assert.match(source, /symbolic-ref -q HEAD/, `${name} must detect detached HEAD before fast-forwarding`);
  assert.match(source, /checkout -B main HEAD/, `${name} must re-attach detached HEAD to main cleanly`);
  assert.match(source, /merge --ff-only origin\/main/, `${name} must only fast-forward`);
  assert.doesNotMatch(source, /checkout\s+-f|reset\s+--hard|git\s+clean/, `${name} must never discard local work`);
}

// Execute the actual update blocks with a stub Git command: no host/package
// operations run, and refusal behavior is tested for dirty/divergent checkouts.
const bash = process.platform === "win32"
  ? path.join(process.env.ProgramFiles || "C:/Program Files", "Git/bin/bash.exe")
  : "bash";
const updateBlocks = [
  bootstrap.slice(bootstrap.indexOf('    git -c safe.directory="${APP_DIR}" -C "${APP_DIR}" config'), bootstrap.indexOf('elif [ -e "${APP_DIR}" ]')),
  updater.slice(updater.indexOf('runuser -u "${APP_USER}" -- git'), updater.indexOf('INVERTER_SKIP_SYSTEM_PACKAGES=1')),
];
for (const block of updateBlocks) {
  for (const scenario of ["clean", "detached", "dirty", "diverged"]) {
    const script = `set -e
APP_DIR=/fixture/checkout
APP_USER=inverter
fail() { echo "$1" >&2; exit 1; }
runuser() { shift 3; "$@"; }
git() {
  printf 'git %s\\n' "$*" >&2
  case " $* " in
    *" status --porcelain "*) [ "${scenario}" != dirty ] || echo ' M user-file.js'; return 0 ;;
    *" symbolic-ref -q HEAD "*) [ "${scenario}" != detached ]; return $? ;;
    *" merge --ff-only "*) [ "${scenario}" != diverged ]; return $? ;;
  esac
  return 0
}
${block}`;
    const result = childProcess.spawnSync(bash, ["-c", script], { encoding: "utf8", windowsHide: true });
    assert.ifError(result.error);
    assert.strictEqual(result.status === 0, scenario === "clean" || scenario === "detached", `${scenario}: ${result.stderr}`);
    if (scenario === "dirty") {
      assert.doesNotMatch(result.stderr, /fetch origin|checkout -B main HEAD|merge --ff-only/);
    } else if (scenario === "detached") {
      assert.match(result.stderr, /checkout -B main HEAD/);
      assert.match(result.stderr, /merge --ff-only origin\/main/);
    } else {
      assert.doesNotMatch(result.stderr, /checkout -B main HEAD/);
      assert.match(result.stderr, /merge --ff-only origin\/main/);
    }
  }
}

const tailscaleSetup = read("deploy/linux/scripts/tailscale-setup.sh");
assert.match(tailscaleSetup, /command -v tailscale/);
assert.match(tailscaleSetup, /https:\/\/tailscale\.com\/install\.sh/);
assert.match(tailscaleSetup, /systemctl enable --now tailscaled\.service/);
assert.match(tailscaleSetup, /TAILSCALE_AUTH_KEY/);
assert.match(tailscaleSetup, /tailscale up[\s\S]*--ssh/);
assert.match(tailscaleSetup, /Active Tailscale SSH session detected/);

const healthCheck = read("deploy/linux/scripts/inverter-health-check.sh");
assert.match(healthCheck, /tailscaled\.service/);
assert.match(healthCheck, /"BackendState"/);

const dbCheck = read("deploy/linux/scripts/inverter-db-check.sh");
assert.match(dbCheck, /DB_PATH="\$\{DB_DIR\}\/adsi\.db"/);
assert.match(dbCheck, /PRAGMA quick_check/);
assert.match(dbCheck, /Original left untouched/);

const serverUnit = read("deploy/linux/systemd/inverter-server.service");
assert.match(serverUnit, /ExecStartPre=\/usr\/bin\/bash .*inverter-db-check\.sh/);
assert.match(serverUnit, /ExecStart=\/usr\/bin\/node \/opt\/inverter-dashboard\/server\/index\.js/);
assert.doesNotMatch(serverUnit, /backend\/server\.js/);

const go2rtcUnit = read("deploy/linux/systemd/inverter-go2rtc.service");
assert.match(go2rtcUnit, /ExecStart=\/usr\/local\/bin\/go2rtc /);
assert.match(go2rtcUnit, /go2rtc\.yaml/);

const go2rtcManager = read("server/go2rtcManager.js");
assert.match(go2rtcManager, /INVERTER_STORAGE_DIR/);
assert.match(go2rtcManager, /managedExternally/);

const target = read("deploy/linux/systemd/inverter.target");
for (const service of ["inverter-engine.service", "inverter-server.service", "inverter-forecast.service", "inverter-go2rtc.service"]) {
  assert.match(target, new RegExp(service.replace(".", "\\.")), `${service} must be pulled in by inverter.target`);
}

const defaultGo2rtc = read("deploy/linux/default/go2rtc.yaml");
assert.doesNotMatch(defaultGo2rtc, /rtsp:\/\//i, "default camera config must not ship credentials or RTSP endpoints");

console.log("linuxDeploymentContract.test.js: PASS");
