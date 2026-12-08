import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const template = read('src-tauri/windows/installer.nsi');
// crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi at tag tauri-cli-v2.11.4,
// byte-identical to the template embedded in @tauri-apps/cli 2.11.4.
const UPSTREAM_SHA256 = '20f4ecc730defb71f1342eaeaec4021df13be3d843abba0effe88ea5835fa079';
const IN_PLACE = /  ; Corral: upgrade an older NSIS install[\s\S]*?    StrCpy \$CorralInPlaceUpgrade 1\n    Abort\n  \$\{EndIf\}\n\n/;
const DIRECTORY = /; Corral: also skipped for an in-place upgrade[^\n]*\n!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassiveOrInPlaceUpgrade\n!insertmacro MUI_PAGE_DIRECTORY\nFunction SkipIfPassiveOrInPlaceUpgrade\n[\s\S]*?FunctionEnd\n/;

test('the NSIS template is the Tauri CLI 2.11.4 template plus only the Corral in-place upgrade edits', () => {
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.packages['node_modules/@tauri-apps/cli'].version, '2.11.4', 'rebase src-tauri/windows/installer.nsi when changing the Tauri CLI');
  assert.equal(JSON.parse(read('src-tauri/tauri.conf.json')).bundle.windows.nsis.template, 'windows/installer.nsi');
  for (const edit of [IN_PLACE, DIRECTORY, /^Var CorralInPlaceUpgrade\n/m]) assert.match(template, edit);
  const upstream = template
    .replace(IN_PLACE, '')
    .replace(DIRECTORY, '!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipIfPassive\n!insertmacro MUI_PAGE_DIRECTORY\n')
    .replace(/^Var CorralInPlaceUpgrade\n/m, '');
  assert.equal(createHash('sha256').update(upstream).digest('hex'), UPSTREAM_SHA256);
});

test('an interactive upgrade of the recorded NSIS install is in place and never runs the old uninstaller', () => {
  const page = template.slice(template.indexOf('Function PageReinstall\n'), template.indexOf('Function PageReinstallUpdateSelection'));
  // Skipping the page before the passive branch means PageLeaveReinstall, the only
  // caller of the previous uninstaller, never runs; Section Install still asks
  // before closing a running app. WiX installs, same-version and downgrade keep the page.
  assert.match(page, /ReadRegStr \$0 SHCTX "\$\{MANUPRODUCTKEY\}" ""\n  \$\{If\} \$R0 = 1\n  \$\{AndIf\} \$WixMode <> 1\n  \$\{AndIf\} \$PassiveMode <> 1\n  \$\{AndIf\} \$0 == \$INSTDIR\n    StrCpy \$CorralInPlaceUpgrade 1\n    Abort\n  \$\{EndIf\}\n\n  ; Skip showing the page if passive/);
  assert.ok(page.indexOf('StrCpy $CorralInPlaceUpgrade 1') < page.indexOf('Call PageLeaveReinstall'));
  assert.match(template, /Function SkipIfPassiveOrInPlaceUpgrade\n  \$\{IfThen\} \$PassiveMode = 1 \$\{\|\} Abort \$\{\|\}\n  \$\{IfThen\} \$CorralInPlaceUpgrade = 1 \$\{\|\} Abort \$\{\|\}\nFunctionEnd/);
  assert.match(template, /Section Install\n  SetOutPath \$INSTDIR\n[\s\S]*?!insertmacro CheckIfAppIsRunning "\$\{MAINBINARYNAME\}\.exe" "\$\{PRODUCTNAME\}"\n\n  ; Copy main executable/);
  assert.doesNotMatch(template, /StrCpy \$R1 "\$R1 \/S"/);
});
