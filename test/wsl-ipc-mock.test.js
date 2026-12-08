import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const unixShellOnly = { skip: process.platform === 'win32' && 'WSL shell and POSIX modes require a Unix host' };

async function readSources() {
  const rust = await readFile(new URL('src-tauri/src/wsl.rs', root), 'utf8');
  const main = await readFile(new URL('src-tauri/src/main.rs', root), 'utf8');
  const native = await readFile(new URL('src/core/nativeCapabilities.js', root), 'utf8');
  const guard = await readFile(new URL('src-tauri/src/wsl-token-path.sh', root), 'utf8');
  const read = rust.match(/const TOKEN_READ_SCRIPT: &str = r#"([\s\S]*?)"#;/)?.[1];
  assert.ok(read, 'TOKEN_READ_SCRIPT must remain extractable for the IPC harness');
  return { rust, main, native, script: `${guard}\n${read}` };
}

function runScript(script, env) {
  return spawnSync('/bin/sh', ['-c', script], {
    env: { ...process.env, HOME: env.home },
    encoding: 'utf8',
  });
}

async function fakeHomes() {
  const base = await mkdtemp(join(fileURLToPath(root), '.wsl-ipc-'));
  const defaultHome = join(base, 'default');
  const ownerHome = join(base, 'home', 'alaudalancy');
  await mkdir(join(defaultHome, '.config', 'corral'), { recursive: true });
  await mkdir(join(ownerHome, '.config', 'corral'), { recursive: true });
  return { base, defaultHome, ownerHome };
}

test('WSL pairing reads only the managed token in the configured HOME', async () => {
  const { rust, main, native, script } = await readSources();
  assert.match(script, /head -c 257/);
  assert.match(script, /config="\$HOME\/\.config"[\s\S]*?dir="\$config\/corral"[\s\S]*?path="\$dir\/token"/);
  assert.doesNotMatch(script, /\/proc\/|\/etc\/|\/home\/\*/);
  assert.equal([...rust.matchAll(/"-u", "root"/g)].length, 1);
  assert.match(rust, /"-u", "root", "-e", "\/usr\/bin\/python3", "-I", "-S", "-c",\s*TOKEN_REPAIR_SCRIPT, uid, gid, home/);
  assert.match(native, /invokeWsl\('get_wsl_pairing_token'\)/);
  assert.match(main, /wsl::get_wsl_pairing_token/);
});

test('Issue 217 Tier 1: token file under configured HOME is readable with 0600 mode', unixShellOnly, async () => {
  const { base, defaultHome } = await fakeHomes();
  const { script } = await readSources();
  try {
    const tokenPath = join(defaultHome, '.config', 'corral', 'token');
    await writeFile(tokenPath, 'HOME-TOKEN-123\n', { mode: 0o600 });
    await chmod(tokenPath, 0o600);
    const result = runScript(script, { home: defaultHome });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'HOME-TOKEN-123\n');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('a missing managed token does not read another WSL user’s token', unixShellOnly, async () => {
  const { base, defaultHome, ownerHome } = await fakeHomes();
  const { script } = await readSources();
  try {
    await writeFile(join(ownerHome, '.config', 'corral', 'token'), 'OTHER-HOME-456\n', { mode: 0o600 });
    const result = runScript(script, { home: defaultHome });
    assert.equal(result.status, 81, result.stderr);
    assert.equal(result.stdout, '');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('WSL pairing refuses a symlink without reading its target', unixShellOnly, async () => {
  const { base, defaultHome, ownerHome } = await fakeHomes();
  const { script } = await readSources();
  try {
    const outside = join(ownerHome, '.config', 'corral', 'token');
    await writeFile(outside, 'OTHER-HOME-456\n', { mode: 0o600 });
    await symlink(outside, join(defaultHome, '.config', 'corral', 'token'));
    const result = runScript(script, { home: defaultHome });
    assert.equal(result.status, 83, result.stderr);
    assert.equal(result.stdout, '');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('Issue 217 Tier 1: hot runner is fail-closed and never targets system installs', async () => {
  const script = await readFile(new URL('scripts/windows-5090-hot-runner.ps1', root), 'utf8');
  assert.match(script, /AllowTestCleanup/);
  assert.match(script, /Fail-closed/);
  assert.match(script, /Program Files/);
  assert.match(script, /Refusing a non-disposable test root/);
  assert.match(script, /Tauri resources directory not found/);
  assert.match(script, /sourceResourcesPath/);
  assert.match(script, /portableResourcesPath/);
  assert.match(script, /Copy-Item -LiteralPath \$sourceExe -Destination \$portableExe/);
  assert.match(script, /Get-ChildItem -LiteralPath \$sourceResources/);
  assert.match(script, /WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS/);
  assert.match(script, /windows-5090-startup-receipt\.mjs/);
  assert.match(script, /Stop-ExactServicePids/);
  assert.match(script, /tokenValuesOmitted = \$true/);
});
