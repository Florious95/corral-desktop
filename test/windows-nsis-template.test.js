import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const template = read('src-tauri/windows/installer.nsi');
// crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi at tag tauri-cli-v2.11.4,
// byte-identical to the template embedded in @tauri-apps/cli 2.11.4.
const UPSTREAM_SHA256 = '20f4ecc730defb71f1342eaeaec4021df13be3d843abba0effe88ea5835fa079';
const CONSENT = /    ; Corral: the previous NSIS uninstaller[\s\S]*?\n\n(?=    HideWindow\n)/;
const SILENT = /      ; Corral: run the previous uninstaller silently[\s\S]*?StrCpy \$R1 "\$R1 \/S"\n/;

test('the NSIS template is the Tauri CLI 2.11.4 template plus only the two Corral upgrade edits', () => {
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.packages['node_modules/@tauri-apps/cli'].version, '2.11.4', 'rebase src-tauri/windows/installer.nsi when changing the Tauri CLI');
  assert.equal(JSON.parse(read('src-tauri/tauri.conf.json')).bundle.windows.nsis.template, 'windows/installer.nsi');
  assert.match(template, CONSENT);
  assert.match(template, SILENT);
  const upstream = template.replace(CONSENT, '').replace(SILENT, '');
  assert.equal(createHash('sha256').update(upstream).digest('hex'), UPSTREAM_SHA256);
});

test('upgrade asks about a running app in the new installer, then runs the old NSIS uninstaller silently', () => {
  const reinstall = template.slice(template.indexOf('  reinst_uninstall:'), template.indexOf('  reinst_done:'));
  assert.ok(reinstall.indexOf('MessageBox MB_OKCANCEL $0 IDOK') < reinstall.indexOf('HideWindow'));
  // NSIS requires _?= to stay last; /S must reach only the NSIS uninstaller, not msiexec.
  assert.match(reinstall, /\$\{Else\}[\s\S]*StrCpy \$R1 "\$R1 \/S"\n\s+StrCpy \$R1 "\$R1 _\?=\$4"[^\n]*\n\s+ExecWait '\$R1' \$0\n\s+\$\{EndIf\}/);
  assert.doesNotMatch(reinstall.slice(0, reinstall.indexOf('${Else}')), /\/S"/);
});
