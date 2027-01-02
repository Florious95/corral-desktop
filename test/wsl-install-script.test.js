// Runs the installer script the desktop hands to WSL, in a temporary home.
// Contract: win:diff/wsl/{replace,payload}. Which processes belong to Corral is answered by a stand-in
// that knows only the one process started here, so nothing else on this machine can be stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const native = fileURLToPath(new URL('../src-tauri/', import.meta.url));
const bundled = (name) => join(native, 'resources', name);
const MARK = '0.1.23+wsl-62219b8b-v1';
// Git's shell on Windows never reports a Linux program as executable, so the script cannot finish there.
const unixShellOnly = { skip: process.platform === 'win32' && 'WSL shell and POSIX modes require a Unix host' };

/** The text of the Rust format string, with its constants filled in as the compiler would. */
function installScript() {
  const rust = readFileSync(join(native, 'src/wsl.rs'), 'utf8');
  const version = /^version = "(.+)"$/m.exec(readFileSync(join(native, 'Cargo.toml'), 'utf8'))[1];
  const text = /fn install_script\(\) -> String \{\s*format!\(\s*r#"([\s\S]*?)"#,/.exec(rust)?.[1];
  assert.ok(text, 'the installer script is one raw format string');
  const quoted = (name) => `'${readFileSync(bundled(name), 'utf8').replaceAll('\r', '').replaceAll("'", "'\\''")}'`;
  const known = {
    WSL_SERVICE_OWNERSHIP: 'corral_owned_pids() { if kill -0 "$CORRAL_TEST_PID" 2>/dev/null; then echo "$CORRAL_TEST_PID"; fi; }',
    providers: quoted('nodeprobe-providers.tsv'), titles: quoted('nodeprobe-titles.tsv'),
    probe_base64: readFileSync(bundled('nodeprobe-pi-activity.js')).toString('base64'),
  };
  return text.replace(/\{\{|\}\}|\{(\w+)\}/g, (all, name) => {
    if (!name) return all[0];
    const [, joined, plain] = new RegExp(`const ${name}: &str = (?:concat!\\(env!\\("CARGO_PKG_VERSION"\\), "([^"]*)"\\)|"([^"]*)");`).exec(rust) ?? [];
    const value = known[name] ?? (joined === undefined ? plain : version + joined);
    assert.notEqual(value, undefined, `the script uses {${name}}`);
    return value;
  });
}

const FILES = {
  'agentmirrord-linux-amd64': ['.local/bin/agentmirrord', 0o755], 'nodeprobe-linux-amd64': ['.local/bin/nodeprobe', 0o755],
  'nodeprobe-providers.tsv': ['tools/nodeprobe/fixtures/providers.tsv', 0o600], 'nodeprobe-titles.tsv': ['tools/nodeprobe/fixtures/titles.tsv', 0o600],
  'nodeprobe-pi-activity.js': ['.pi/agent/extensions/nodeprobe-pi-activity.js', 0o644],
};
const MARKER = '.local/bin/agentmirrord.version';

/** A home with an older installation and its running service. */
async function oldInstallation(t, mark) {
  const root = mkdtempSync(join(tmpdir(), 'corral-install-'));
  const home = join(root, 'home');
  const put = (path, data, mode) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); chmodSync(path, mode); };
  for (const [path, mode] of Object.values(FILES)) put(join(home, path), `old ${path}\n`, mode);
  put(join(home, MARKER), `${mark}\n`, 0o600);
  const service = spawn('sleep', ['300'], { stdio: 'ignore' });
  const ended = new Promise((r) => service.on('exit', r));
  t.after(async () => { service.kill('SIGKILL'); await ended; rmSync(root, { recursive: true, force: true }); });
  await new Promise((r) => service.on('spawn', r));
  const path = join(root, 'shims');
  mkdirSync(path);
  return {
    root, put,
    /** A command that fails, in front of the real one. */
    breakCommand: (name) => put(join(path, name), '#!/bin/sh\nexit 1\n', 0o755),
    mend: (name) => rmSync(join(path, name)),
    /** Runs beside this process, so an ended service is not left behind as a zombie. */
    install: (daemon = bundled('agentmirrord-linux-amd64'), probe = bundled('nodeprobe-linux-amd64')) => new Promise((r) => {
      const run = spawn('sh', ['-c', installScript(), 'corral-wsl-install', daemon, probe], {
        env: { HOME: home, PATH: `${path}:/usr/bin:/bin:/usr/sbin:/sbin`, LANG: 'C', CORRAL_TEST_PID: String(service.pid) }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let said = '';
      for (const s of [run.stdout, run.stderr]) s.on('data', (d) => { said += d; });
      run.on('close', (code) => r({ code, said }));
    }),
    running: () => service.exitCode === null && service.signalCode === null,
    mark: () => (existsSync(join(home, MARKER)) ? readFileSync(join(home, MARKER), 'utf8').trim() : null),
    installed: () => Object.fromEntries(Object.entries(FILES).map(([name, [p]]) => [name, readFileSync(join(home, p))])),
    stamps: () => [MARKER, ...Object.values(FILES).map(([p]) => p)].map((p) => { const s = statSync(join(home, p)); return [p, s.ino, s.mtimeMs]; }),
    leftovers: () => readdirSync(home, { recursive: true }).filter((p) => p.includes('.tmp.')),
  };
}
const theBundle = () => Object.fromEntries(Object.keys(FILES).map((name) => [name, readFileSync(bundled(name))]));
function assertBundle(got) {
  for (const [name, bytes] of Object.entries(theBundle())) assert.ok(bytes.equals(got[name]), `${name} differs from the bundled one`);
}

test('this machine can run the script', () => {
  assert.equal(spawnSync('sh', ['-n', '-c', installScript()]).status, 0);
  assert.equal(spawnSync('sh', ['-c', 'command -v sha256sum base64 install awk']).status, 0);
});

for (const old of ['0.1.18+wsl-eb28663d-v2', '0.1.18+wsl-cef138af-v1', '0.1.21+wsl-cef138af-v2', '0.1.22+wsl-bdecfc08-v1', '0.1.23+wsl-16752321-v1']) {
  test(`${old} is replaced by ${MARK}; a second run changes nothing`, unixShellOnly, async (t) => {
    const home = await oldInstallation(t, old);
    // An up-to-date probe, as the first wave left it: only the mark tells the versions apart.
    home.put(join(home.root, 'home', FILES['nodeprobe-linux-amd64'][0]), readFileSync(bundled('nodeprobe-linux-amd64')), 0o755);
    const { code, said } = await home.install();
    assert.equal(code, 0, said);
    assert.equal(home.mark(), MARK);
    assertBundle(home.installed());
    assert.equal(home.running(), false, 'the old service was stopped');
    assert.deepEqual(home.leftovers(), []);
    const before = home.stamps();
    assert.equal((await home.install()).code, 0);
    assert.deepEqual(home.stamps(), before);
  });
}

for (const [what, broken] of [['service', 'agentmirrord-linux-amd64'], ['probe', 'nodeprobe-linux-amd64']]) {
  test(`a damaged ${what} is refused while the old service still runs`, unixShellOnly, async (t) => {
    const home = await oldInstallation(t, '0.1.18+wsl-cef138af-v1');
    const bytes = readFileSync(bundled(broken));
    bytes[bytes.length >> 1] ^= 1;
    const damaged = join(home.root, 'damaged');
    home.put(damaged, bytes, 0o755);
    const [files, stamps] = [home.installed(), home.stamps()];
    const { code } = await (what === 'service' ? home.install(damaged) : home.install(undefined, damaged));
    assert.notEqual(code, 0, 'accepted');
    assert.equal(home.running(), true, 'the old service was stopped');
    assert.equal(home.mark(), '0.1.18+wsl-cef138af-v1');
    assert.deepEqual(home.installed(), files);
    assert.deepEqual(home.stamps(), stamps);
  });
}

test('an installation cut short leaves no new mark, and the next one completes it', unixShellOnly, async (t) => {
  for (const command of ['install', 'tr', 'base64']) {
    await t.test(`${command} fails`, async (sub) => {
      const home = await oldInstallation(sub, '0.1.18+wsl-cef138af-v1');
      home.breakCommand(command);
      await home.install();
      assert.notEqual(home.mark(), MARK);
      home.mend(command);
      const { code, said } = await home.install();
      assert.equal(code, 0, said);
      assert.equal(home.mark(), MARK);
      assertBundle(home.installed());
      assert.deepEqual(home.leftovers(), []);
    });
  }
});
