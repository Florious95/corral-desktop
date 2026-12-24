#!/usr/bin/env node
/**
 * Two builds that differ only by the wave (shared:release/paired).
 *
 * On a computer with the repository:
 *   node e2e/perf/pair-prep.mjs cut --old <sha> --new <sha> --core <corral-core checkout> --out <new folder> [--port 39900] [--flags]
 * writes old/, new/ and, if asked for, flags/ (new without the WebView memory flag), as
 * plain sources, and arms.json. upgrade/ gets the unchanged service resources of 0.1.18,
 * wave 1 and the new build, for "pair-lab.mjs service". The app always talks to its own WSL service on 9900,
 * which on the test computer may be the owner's. So in every arm, and only in
 * these copies, 9900 becomes the private port in the three files that dial or
 * listen. The same rule for all arms; what it changed is listed in arms.json.
 *
 * On the test computer, in the folder copied there:
 *   node new/e2e/perf/pair-prep.mjs build --out <folder>     (needs npm, cargo and the MSVC tools)
 * builds the arms one after another and puts the recording wsl.exe beside each. Every build
 * brings the service of its own commit; arms.json holds its SHA-256. "installers" (part of
 * "build", runs anywhere with rustc) prints each shipped install script to upgrade/<name>/install.sh.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { NAME, REAL_WSL } from './pair-lab.mjs';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
/** The packages people upgrade from. */
const BEFORE = { v0118: '85d562336f250ec6c6e328e3ebee0f74b2f028c4', w1: 'ad9190364c6b63638dd56e1fa531da701f4cab41' };
const DIAL = ['src-tauri/src/wsl.rs', 'src/core/local.js', 'src/core/devices.js'];
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; };
const out = arg('out') && resolve(arg('out')), sha256 = (x) => createHash('sha256').update(x).digest('hex');
const run = (cmd, args, options = {}) => { const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 30, ...options }); if (r.status !== 0) throw new Error(cmd + ' ' + args[0] + ' failed: ' + String(r.stderr ?? r.error ?? '').slice(-800)); return r.stdout; };

function copy(repo, commit, to, paths = []) {
  mkdirSync(to, { recursive: true });
  const tar = spawnSync('git', ['-C', repo, 'archive', commit, ...paths], { maxBuffer: 1 << 30 });
  if (tar.status !== 0) throw new Error('git archive ' + commit + ' failed');
  run('tar', ['-x', '-C', to], { input: tar.stdout });
}

function cut() {
  const port = Number(arg('port', '39900')), commits = { old: arg('old'), new: arg('new') }, core = arg('core');
  if (!out || existsSync(out) || !core || Object.values(commits).some((c) => !/^[0-9a-f]{40}$/.test(c ?? '')) || !Number.isInteger(port) || port < 10000 || port > 65535) throw new Error('see the top of this file');
  const arms = {};
  for (const [name, commit] of [['old', commits.old], ['new', commits.new], ...(process.argv.includes('--flags') ? [['flags', commits.new]] : [])]) {
    const dir = join(out, name);
    copy(REPO, commit, dir);
    const pinned = run('git', ['-C', REPO, 'rev-parse', commit + ':deps/corral-core']).trim();
    copy(core, pinned, join(dir, 'deps', 'corral-core'), ['web', 'app/app/src/main/res']); // all the page takes from it
    const changed = {};
    for (const file of DIAL) {
      const text = readFileSync(join(dir, file), 'utf8'), next = text.replace(/\b9900\b/g, String(port));
      const lines = text.split('\n').flatMap((l, i) => (/\b9900\b/.test(l) ? [i + 1] : []));
      if (!lines.length) throw new Error(name + ': no 9900 in ' + file + '; the app dials somewhere else now, look before measuring');
      writeFileSync(join(dir, file), next);
      changed[file] = lines;
    }
    // Text for people and tests may still say 9900; nothing else in the shipped code may.
    const rest = run('git', ['-C', REPO, 'grep', '-nE', '(127\\.0\\.0\\.1|localhost)[:/]9900', commit, '--', 'src', 'src-tauri/src'], {}).split('\n').filter(Boolean)
      .map((l) => l.split(':').slice(1, 3).join(':')).filter((l) => !DIAL.includes(l.split(':')[0]) && !/upload\.rs:/.test(l));
    if (rest.length) throw new Error(name + ': 9900 is also dialled in ' + rest.join(', '));
    const conf = JSON.parse(readFileSync(join(dir, 'src-tauri/tauri.conf.json'), 'utf8')), bundle = 'com.corral.desktop.test.perf' + name, own = { identifier: bundle, build: { beforeBuildCommand: 'npx vite build' } }; // the core check needs Git; the archive above is already the pinned commit
    if (name === 'flags') {
      const [window] = conf.app.windows, args = window.additionalBrowserArgs, less = args.replace(/\s*--js-flags="[^"]*"/, '');
      if (less === args) throw new Error('no --js-flags to leave out');
      own.app = { windows: [{ ...window, additionalBrowserArgs: less }] };
    }
    writeFileSync(join(dir, 'perf.conf.json'), JSON.stringify(own));
    arms[name] = { commit, core: pinned, bundle, changed };
  }
  const upgrade = {};
  for (const [name, commit] of Object.entries({ ...BEFORE, new: commits.new })) {
    copy(REPO, commit, join(out, 'upgrade', name), ['src-tauri/src/wsl.rs', 'src-tauri/Cargo.toml', 'src-tauri/resources']);
    upgrade[name] = { commit, marker: marker(join(out, 'upgrade', name)) };
  }
  writeFileSync(join(out, 'arms.json'), JSON.stringify({ port, distro: NAME, upgrade, rule: '9900 -> ' + port + ' in ' + DIAL.join(', '), arms }, null, 2) + '\n');
  console.log(readFileSync(join(out, 'arms.json'), 'utf8'));
}

const wslSource = (dir) => readFileSync(join(dir, 'src-tauri/src/wsl.rs'), 'utf8').replaceAll('\r', '');
const packageVersion = (dir) => /^version = "([^"]+)"/m.exec(readFileSync(join(dir, 'src-tauri/Cargo.toml'), 'utf8'))[1];
function marker(dir) {
  const found = wslSource(dir).match(/\+wsl-[\w-]+/g);
  if (found?.length !== 1) throw new Error(dir + ': not exactly one service marker: ' + found);
  return packageVersion(dir) + found[0];
}

/** The product's own install script, printed by the product's own function. */
function installers() {
  const plan = JSON.parse(readFileSync(join(out, 'arms.json'), 'utf8'));
  for (const name of Object.keys(plan.upgrade)) {
    const dir = join(out, 'upgrade', name), text = wslSource(dir), start = text.indexOf('fn install_script()'), end = text.indexOf('#[cfg(windows)]\nfn install_wsl_service_windows', start);
    if (start < 0 || end < start) throw new Error(name + ': no install script in wsl.rs');
    const constants = text.match(/^const (?:AGENTMIRRORD_NAME|AGENTMIRRORD_VERSION|\w*SHA256|PROVIDERS_TSV|TITLES_TSV|PI_PROBE_SOURCE): &str = [^\n]+$/gm).join('\n');
    const file = join(dir, 'src-tauri/src/print-install.rs'), exe = join(dir, 'print-install.exe'); // beside wsl.rs: it reads the resources by relative path
    writeFileSync(file, constants + '\n' + text.slice(start, end).replaceAll('#[cfg(any(windows, test))]\n', '') + '\nfn main() { print!("{}", install_script()); }\n');
    run('rustc', ['--edition', '2021', '-A', 'dead_code', '-o', exe, file], { stdio: 'inherit', env: { ...process.env, CARGO_PKG_VERSION: packageVersion(dir) } });
    const script = run(exe, []);
    if (!script.includes(plan.upgrade[name].marker)) throw new Error(name + ': the install script does not carry its marker');
    writeFileSync(join(dir, 'install.sh'), script);
  }
}

function build() {
  if (process.platform !== 'win32' || !out) throw new Error('see the top of this file');
  const plan = JSON.parse(readFileSync(join(out, 'arms.json'), 'utf8')), shell = { shell: true, stdio: ['ignore', 'inherit', 'inherit'] };
  installers();
  for (const [name, arm] of Object.entries(plan.arms)) {
    const dir = join(out, name), app = join(out, 'app-' + name), exe = join(app, 'corral-desktop.exe');
    mkdirSync(app);
    run('npm', ['ci', '--no-audit', '--no-fund'], { ...shell, cwd: dir });
    run('npx', ['tauri', 'build', '--no-bundle', '--config', join('..', 'perf.conf.json')], { ...shell, cwd: join(dir, 'src-tauri') });
    cpSync(join(dir, 'src-tauri/target/release/corral-desktop.exe'), exe);
    cpSync(join(dir, 'src-tauri/resources'), join(app, 'resources'), { recursive: true });
    run('rustc', ['-O', '-o', join(app, 'wsl.exe'), join(fileURLToPath(new URL('.', import.meta.url)), 'wsl-proxy.rs')], { stdio: 'inherit' });
    writeFileSync(join(app, 'wsl-proxy.txt'), REAL_WSL + '\n' + plan.distro + '\n');
    const page = readdirSync(join(dir, 'dist/assets')).filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(dir, 'dist/assets', f), 'latin1')).join('\n'), bytes = readFileSync(exe);
    for (const [what, text] of [['the page', page], ['the program', bytes.toString('latin1')]]) {
      if (/(127\.0\.0\.1|localhost)[:/]9900/.test(text)) throw new Error(name + ': ' + what + ' still dials 9900');
      if (!text.includes('127.0.0.1:' + plan.port)) throw new Error(name + ': the private port is not in ' + what);
    }
    Object.assign(arm, { exe, sha256: sha256(bytes), service: sha256(readFileSync(join(app, 'resources/agentmirrord-linux-amd64'))) });
    writeFileSync(join(out, 'arms.json'), JSON.stringify(plan, null, 2) + '\n');
  }
}

const verb = { cut, installers, build }[process.argv[2]];
if (!verb) { console.error('see the top of this file'); process.exit(2); }
verb();
