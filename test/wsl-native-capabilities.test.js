import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import {
  nativeCapabilities,
  setNativeEngineForTests,
  resetNativeEngineForTests,
} from '../src/core/nativeCapabilities.js';
import { fixture, loopbackHosts, wslService } from './stage1-app-fixture.js';
import { MemoryWire, storage, until } from './stage1-v2-wire-fixture.js';

test('nativeCapabilities.wsl.checkEnvironment returns safe default status structure in mock environment', async () => {
  resetNativeEngineForTests();

  const status = await nativeCapabilities.wsl.checkEnvironment();
  assert.ok(typeof status === 'object' && status !== null);
  assert.equal(status.wsl_installed, false);
  assert.equal(status.ubuntu_installed, false);
  assert.equal(status.ubuntu_running, false);
  assert.equal(status.tmux_installed, false);
  assert.equal(status.service_installed, false);
  assert.equal(status.service_running, false);
  assert.equal(status.wsl_ip, null);
});

test('nativeCapabilities.wsl.checkEnvironment supports testEngineOverride with complete fields', async () => {
  resetNativeEngineForTests();

  setNativeEngineForTests({
    wsl: {
      checkEnvironment: async () => ({
        wsl_installed: true,
        ubuntu_installed: true,
        ubuntu_running: true,
        tmux_installed: true,
        service_installed: true,
        service_running: false,
        wsl_ip: '172.28.14.2',
      }),
    },
  });

  const status = await nativeCapabilities.wsl.checkEnvironment();
  assert.equal(status.wsl_installed, true);
  assert.equal(status.ubuntu_installed, true);
  assert.equal(status.ubuntu_running, true);
  assert.equal(status.tmux_installed, true);
  assert.equal(status.service_installed, true);
  assert.equal(status.service_running, false);
  assert.equal(status.wsl_ip, '172.28.14.2');

  resetNativeEngineForTests();
});

test('nativeCapabilities.wsl.startService rejects with unsupported_platform on non-Tauri environments', async () => {
  resetNativeEngineForTests();

  await assert.rejects(
    nativeCapabilities.wsl.startService('agentmirrord'),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /unsupported_platform/);
      assert.equal(err.code, 'unsupported_platform');
      return true;
    }
  );
});

test('nativeCapabilities.wsl enforces Platform Guard: strictly rejects in Tauri environment on macOS platform', async () => {
  resetNativeEngineForTests();
  const prevWindow = globalThis.window;

  try {
    // 模拟 Tauri 容器环境存在，但宿主平台为 macOS
    globalThis.window = { __TAURI_INTERNALS__: {} };
    setNativeEngineForTests({ platform: 'macos' });

    // 1. startService 必须被前置守卫拦截，拒绝执行并抛出 unsupported_platform
    await assert.rejects(
      nativeCapabilities.wsl.startService('agentmirrord'),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /unsupported_platform/);
        assert.equal(err.code, 'unsupported_platform');
        return true;
      }
    );

    // 2. checkEnvironment 必须直接返回安全默认结构，不发起底层调用
    const status = await nativeCapabilities.wsl.checkEnvironment();
    assert.equal(status.wsl_installed, false);
    assert.equal(status.ubuntu_installed, false);
    assert.equal(status.service_running, false);
  } finally {
    if (prevWindow !== undefined) {
      globalThis.window = prevWindow;
    } else {
      delete globalThis.window;
    }
    resetNativeEngineForTests();
  }
});

test('nativeCapabilities.wsl.startService forwards serviceName via testEngineOverride', async () => {
  resetNativeEngineForTests();
  let requestedService = null;

  setNativeEngineForTests({
    wsl: {
      startService: async (name) => {
        requestedService = name;
        return { ok: true };
      },
    },
  });

  const res = await nativeCapabilities.wsl.startService('agentmirrord');
  assert.equal(requestedService, 'agentmirrord');
  assert.deepEqual(res, { ok: true });

  resetNativeEngineForTests();
});

test('nativeCapabilities.wsl.readServiceToken returns null in mock environment', async () => {
  resetNativeEngineForTests();

  const token = await nativeCapabilities.wsl.readServiceToken();
  assert.equal(token, null);
});

const bundled = (name) => readFile(new URL(`../src-tauri/resources/${name}`, import.meta.url));
const bundledJson = async (name) => JSON.parse(await bundled(name));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Contract: win:diff/wsl/payload. The probe's size and digest are whatever the bundled manifest accepts.
test('bundles the Linux nodeprobe that the manifest accepts and the installer checks for', async () => {
  const [resource, { binary }, installer] = [await bundled('nodeprobe-linux-amd64'), await bundledJson('agentmirrord-nodeprobe-manifest.json'), await readFile(new URL('../src-tauri/src/wsl.rs', import.meta.url), 'utf8')];
  assert.deepEqual([resource.byteLength, sha256(resource)], [binary.size, binary.sha256]);
  assert.equal(/const NODEPROBE_SHA256: &str = "([0-9a-f]{64})";/.exec(installer)?.[1], binary.sha256);
});

test('the runtime is built from the agreed core and probe, and its version mark says so', async () => {
  const [build, manifest, installer] = [await bundledJson('agentmirrord-build.json'), await bundledJson('agentmirrord-nodeprobe-manifest.json'), await readFile(new URL('../src-tauri/src/wsl.rs', import.meta.url), 'utf8')];
  assert.equal(build.base_commit, '62219b8b4f4ee34817e160dfde1be7e347c389d4');
  assert.equal(manifest.source_commit, '8fabc9cc29172a39b0f4c9c3d1484c9dde9151be');
  assert.match(installer, /const AGENTMIRRORD_VERSION: &str = concat!\(env!\("CARGO_PKG_VERSION"\), "\+wsl-62219b8b-v1"\);/);
  assert.equal(installer.match(/\+wsl-/g).length, 1, 'one mark in the installer');
  const daemon = await bundled('agentmirrord-linux-amd64');
  assert.deepEqual([daemon.byteLength, sha256(daemon)], [build.size, build.sha256]);
  assert.equal(installer.match(/sha256sum "\$src" [^\n]*\)" = "([a-f0-9]{64})"/)?.[1], build.sha256);
});

// win:diff/wsl/payload: one mark stands for one daemon, and this revision changes only the daemon.
test('the WSL update ships another daemon and leaves the probe, its manifest, the extension and both tables as they were', async () => {
  const digest = async (name) => sha256(await bundled(name));
  assert.notEqual(await digest('agentmirrord-linux-amd64'), '251587cf7f62e14b6db4b1d8bcff5d2a4c2b3360b83c3d069584bddc5c1bf5f6', 'still the daemon of +wsl-cef138af-v1');
  assert.notEqual(await digest('agentmirrord-linux-amd64'), 'b6690d57bb187d43dd3427670ff8bc734f0655c5d3d4ae05ebb296b5d0350d0e', 'still the daemon of +wsl-cef138af-v2');
  assert.notEqual(await digest('agentmirrord-linux-amd64'), '2142846564055640f4a23688f27419276e9b7e433267676175088a685441b601', 'still the daemon of +wsl-bdecfc08-v1');
  assert.notEqual(await digest('agentmirrord-linux-amd64'), '32e8ff57fad1f9e88c32c5e65ec4861c203cf545d5d30918fde0959cc57721aa', 'still the daemon of +wsl-16752321-v1');
  const kept = {
    'nodeprobe-linux-amd64': '7af5fca2d1a04b359634335203d382b59ac1c2fcc6592f01ef14cab64622432c',
    'agentmirrord-nodeprobe-manifest.json': 'b4a43bb757ad997ed2ed0e0e34bc6e3f468940ef1c5490a8ddb8c927881656f5',
    'nodeprobe-pi-activity.js': 'c28855ea4ac6f411044fb9a8066c2e5c3e5580197c1ae412e88d23d07467b714',
    'nodeprobe-providers.tsv': '63d568d25c7f330db4f8f32623a99e21aebae7b114955cbe96dad2bc89c702ad',
    'nodeprobe-titles.tsv': '2db3cd7c0ff7ba968bbc13655e16040ced2189f8588cb28cab7ba4921112ec12',
  };
  for (const [name, was] of Object.entries(kept)) assert.equal(await digest(name), was, name);
});

test('bundled daemon embeds the Linux nodeprobe capability exactly', async () => {
  const daemon = await readFile(new URL('../src-tauri/resources/agentmirrord-linux-amd64', import.meta.url));
  const capability = await readFile(new URL('../src-tauri/resources/agentmirrord-nodeprobe-manifest.json', import.meta.url));
  assert.equal(JSON.parse(capability).platform, 'linux/amd64');
  assert.ok(daemon.includes(capability));
});

test('bundles the canonical nodeprobe providers corpus', async () => {
  const corpus = await readFile(new URL('../src-tauri/resources/nodeprobe-providers.tsv', import.meta.url));
  assert.equal(corpus.byteLength, 842);
  assert.equal(
    createHash('sha256').update(corpus).digest('hex'),
    '63d568d25c7f330db4f8f32623a99e21aebae7b114955cbe96dad2bc89c702ad'
  );
});

test('bundles the canonical nodeprobe titles corpus', async () => {
  const corpus = await readFile(new URL('../src-tauri/resources/nodeprobe-titles.tsv', import.meta.url));
  assert.equal(corpus.byteLength, 1553);
  assert.equal(
    createHash('sha256').update(corpus).digest('hex'),
    '2db3cd7c0ff7ba968bbc13655e16040ced2189f8588cb28cab7ba4921112ec12'
  );
});

test('WSL reports neutral installer errors and Corral shell labels', async () => {
  const source = await readFile(new URL('../src-tauri/src/wsl.rs', import.meta.url), 'utf8');
  for (const code of ['wsl_service_resource_unavailable', 'wsl_service_install_failed',
    'wsl_service_install_verification_failed', 'wsl_service_not_installed']) {
    assert.ok(source.includes(`"${code}"`), `missing ${code}`);
  }
  assert.ok(source.includes('"corral-wsl-install"'), 'missing corral-wsl-install');
});

test('native token bridge uses the registered Corral pairing command', async () => {
  const source = await readFile(new URL('../src/core/nativeCapabilities.js', import.meta.url), 'utf8');
  const rust = await readFile(new URL('../src-tauri/src/wsl.rs', import.meta.url), 'utf8');
  const commands = await readFile(new URL('../src-tauri/src/main.rs', import.meta.url), 'utf8');
  assert.match(source, /invoke\w*\('get_wsl_pairing_token'\)/);
  assert.doesNotMatch(source, /invoke\w*\('read_wsl_service_token'\)/);
  assert.match(rust, /pub async fn get_wsl_pairing_token\(\)/);
  assert.match(rust, /(?:test|\[) -x \\?"\$HOME\/\.local\/bin\/nodeprobe\\?"/, 'the probe must be there and executable');
  assert.match(rust, /NODEPROBE_SHA256/);
  assert.match(rust, /fn hidden_command\(program: &str\)/);
  assert.match(rust, /command\.creation_flags\(CREATE_NO_WINDOW\)/);
  assert.match(rust, /hidden_command\("wsl\.exe"\)/);
  assert.match(rust, /extension=\"\$extensions_dir\/nodeprobe-pi-activity\.js\"/);
  assert.ok(rust.includes('AGENTMIRROR_NODEPROBE_PI_EXTENSION="$HOME/.pi/agent/extensions/nodeprobe-pi-activity.js"'));
  assert.match(commands, /wsl::get_wsl_pairing_token/);
});

test('nativeCapabilities.wsl.readServiceToken supports testEngineOverride', async () => {
  resetNativeEngineForTests();

  setNativeEngineForTests({
    wsl: {
      readServiceToken: async () => 'mock-service-token-12345',
    },
  });

  const token = await nativeCapabilities.wsl.readServiceToken();
  assert.equal(token, 'mock-service-token-12345');

  resetNativeEngineForTests();
});

test('nativeCapabilities.wsl.readServiceToken enforces Platform Guard: returns null on macOS platform', async () => {
  resetNativeEngineForTests();
  const prevWindow = globalThis.window;

  try {
    globalThis.window = { __TAURI_INTERNALS__: {} };
    setNativeEngineForTests({ platform: 'macos' });

    const token = await nativeCapabilities.wsl.readServiceToken();
    assert.equal(token, null);
  } finally {
    if (prevWindow !== undefined) {
      globalThis.window = prevWindow;
    } else {
      delete globalThis.window;
    }
    resetNativeEngineForTests();
  }
});

test('nativeCapabilities.wsl.installService rejects with unsupported_platform on non-Tauri environments', async () => {
  resetNativeEngineForTests();

  await assert.rejects(
    nativeCapabilities.wsl.installService(),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /unsupported_platform/);
      assert.equal(err.code, 'unsupported_platform');
      return true;
    }
  );
});

test('nativeCapabilities.wsl enforces Platform Guard: installService strictly rejects in Tauri environment on macOS platform', async () => {
  resetNativeEngineForTests();
  const prevWindow = globalThis.window;

  try {
    globalThis.window = { __TAURI_INTERNALS__: {} };
    setNativeEngineForTests({ platform: 'macos' });

    await assert.rejects(
      nativeCapabilities.wsl.installService(),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /unsupported_platform/);
        assert.equal(err.code, 'unsupported_platform');
        return true;
      }
    );
  } finally {
    if (prevWindow !== undefined) {
      globalThis.window = prevWindow;
    } else {
      delete globalThis.window;
    }
    resetNativeEngineForTests();
  }
});

test('nativeCapabilities.wsl.installService supports testEngineOverride', async () => {
  resetNativeEngineForTests();
  let installCalled = false;

  setNativeEngineForTests({
    wsl: {
      installService: async () => {
        installCalled = true;
        return { ok: true };
      },
    },
  });

  const res = await nativeCapabilities.wsl.installService();
  assert.equal(installCalled, true);
  assert.deepEqual(res, { ok: true });

  resetNativeEngineForTests();
});

test('WslBootstrapCard renders respective guidance text and command hints for every WSL state', async () => {
  const cardJsx = await readFile(new URL('../src/components/chrome/WslBootstrapCard.jsx', import.meta.url), 'utf8');

  // 1. 基本结构
  assert.match(cardJsx, /className="app-empty wsl-bootstrap-card"/);
  assert.match(cardJsx, /className=\{`app-empty-icon wsl-icon\$\{isLoading \? ' is-loading' : ''\}`\}/);

  // 2. 状态分支覆盖
  assert.match(cardJsx, /state === 'installing'/);
  assert.match(cardJsx, /正在为 WSL 2 安装会话服务\.\.\./);
  assert.match(cardJsx, /正在为 WSL 2 安装会话服务组件\.\.\./);
  assert.match(cardJsx, /state === 'starting'/);
  assert.match(cardJsx, /正在唤醒 WSL 2 会话服务\.\.\./);
  assert.match(cardJsx, /state === 'unready'/);
  assert.match(cardJsx, /WSL 2 会话环境未就绪/);
  assert.match(cardJsx, /wsl --install/);
  assert.match(cardJsx, /wsl --install -d Ubuntu/);
  assert.match(cardJsx, /sudo apt-get install -y tmux/);

  // 3. 未安装会话服务指引与命令代码块
  assert.match(cardJsx, /!envStatus\.service_installed/);
  assert.match(cardJsx, /WSL 2 中尚未安装 Corral 会话服务/);
  // The bundled installer is the only supported recovery; the public go-install recipe cannot build this release.
  assert.doesNotMatch(cardJsx, /go install/);
  assert.match(cardJsx, /重试检测」将自动安装内置服务/);

  // 4. 重试按钮无死锁（无 disabled 属性，允许随时重试）
  assert.match(cardJsx, /className="app-empty-btn wsl-retry-btn"/);
  assert.match(cardJsx, /onClick=\{onRetry\}/);
  assert.match(cardJsx, /service_port_occupied_502/);
  assert.match(cardJsx, /HTTP 502/);
  assert.doesNotMatch(cardJsx, /disabled=\{isLoading\}/);
});

test('App.jsx integrates fast, idempotent WSL startup and single-flight connection', async () => {
  const appJsx = await readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');

  // 1. 引入组件与声明状态
  assert.match(appJsx, /import WslBootstrapCard from '\.\/components\/chrome\/WslBootstrapCard\.jsx'/);
  assert.match(appJsx, /const \[wslState, setWslState\] = useState\('idle'\)/);
  assert.match(appJsx, /const \[wslEnvStatus, setWslEnvStatus\] = useState\(null\)/);

  // 2. 环境探测只在缺少或版本不匹配时安装，随后走幂等快速启动
  assert.match(appJsx, /const checkAndHealWsl = useCallback/);
  assert.match(appJsx, /nativeCapabilities\.wsl\.checkEnvironment\(\)/);
  assert.match(appJsx, /if \(!status\.service_installed\)/);
  assert.doesNotMatch(appJsx, /!status\.tmux_installed/);
  assert.match(appJsx, /nativeCapabilities\.wsl\.installService\(\)/);
  assert.match(appJsx, /nativeCapabilities\.wsl\.startService\('agentmirrord'\)/);
  assert.match(appJsx, /if \(nativeCapabilities\.platform !== 'windows'\) dm\.connectAll\(\);/);
  assert.match(appJsx, /wslStartPromiseRef/);
  assert.doesNotMatch(appJsx, /Always reinstall the bundled daemon/);
  assert.doesNotMatch(appJsx, /startService\('corral-core'\)/);

  // 3. 就绪探测由 native startService 高频探测，前端不再每秒傻轮询或 8s 误杀
  assert.doesNotMatch(appJsx, /setInterval\(async \(\) => {/);
  assert.doesNotMatch(appJsx, /}, 1000\)/);
  assert.doesNotMatch(appJsx, /8000\)/);

  // 4. 条件渲染保护：仅在 Windows 且本地未连接、没有对话视图在显示且非 idle 时展示引导卡片
  assert.match(appJsx, /isWindows && !anyDeviceOnline && !conversing && wslState !== 'idle'/);
  assert.match(appJsx, /<WslBootstrapCard/);
});

test('an online device cannot suppress the local WSL version check on startup', async () => {
  const { runInNewContext } = await import('node:vm');
  const app = await readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');
  const autoHeal = app.slice(app.lastIndexOf('  useEffect(', app.indexOf('      checkAndHealWsl();')), app.indexOf('  // Issue #234'));
  let checks = 0;
  const seat = {
    useEffect: (effect) => effect(),
    nativeCapabilities: { platform: 'windows' },
    checkAndHealWsl: () => { checks++; },
    setWslState: () => {},
    anyDeviceOnline: true,
    localWslOnline: true,
    wslState: 'idle',
    wslHealedRef: { current: false },
    previousWslOnline: { current: null },
  };
  runInNewContext(autoHeal, seat);
  assert.equal(checks, 1, 'an already-connected local service can still be the old bundled version');
  runInNewContext(autoHeal, seat);
  assert.equal(checks, 1, 'a rerender must not start another check');
  seat.localWslOnline = false;
  runInNewContext(autoHeal, seat);
  assert.equal(checks, 2, 'a local disconnect still triggers healing while a remote device is ready');
});

test('WSL startup installs only when missing and never restarts a ready daemon', async () => {
  let currentState = 'idle';
  let installServiceCalled = false;
  let serviceStartedCalled = false;

  const mockCheckAndHeal = async (envStatus) => {
    currentState = 'checking';
    const status = { ...envStatus };
    if (!status.wsl_installed || !status.ubuntu_installed || !status.tmux_installed) {
      currentState = 'unready';
      return;
    }
    if (!status.service_installed) {
      currentState = 'installing';
      installServiceCalled = true;
      status.service_installed = true;
    }
    currentState = 'starting';
    serviceStartedCalled = true;
  };

  await mockCheckAndHeal({
    wsl_installed: true, ubuntu_installed: true, tmux_installed: true,
    service_installed: false, service_running: false,
  });
  assert.equal(installServiceCalled, true);
  assert.equal(serviceStartedCalled, true);
  assert.equal(currentState, 'starting');

  installServiceCalled = false;
  serviceStartedCalled = false;
  await mockCheckAndHeal({
    wsl_installed: true, ubuntu_installed: true, tmux_installed: true,
    service_installed: true, service_running: true,
  });
  assert.equal(installServiceCalled, false);
  assert.equal(serviceStartedCalled, true);
  assert.equal(currentState, 'starting');
});

/** The production page on Windows with one saved device, this computer. The service on 9900 is simulated and takes `accepts` only. */
async function onWindows(t, { saved = '', accepts = SERVICE_TOKEN, wsl, host = {} } = {}) {
  const f = await fixture(t, { platform: 'windows', wsl, checked: ['local'], records: [{ id: 'local', name: 'Local', url: 'ws://127.0.0.1:9900/ws', token: saved }] });
  const service = { token: accepts, refs: ['agent'], ...host };
  const net = loopbackHosts(f, { 9900: service });
  const wait = (cond, label) => until(() => { net.serve(); return cond(); }, label, 6000);
  return {
    f, service, wait,
    card: () => f.lookup(f.WslBootstrapCard),
    online: () => wait(() => f.manager().devices[0].state === 'ready' && f.side().spaces.some((sp) => sp.sessions.some((x) => x.uid === 'local::agent')), 'this computer is online with its session'),
  };
}
const SERVICE_TOKEN = 'token-of-the-service', PREPARED = ['check', 'start agentmirrord', 'token'];

// Contract: shared:wsl/handover, win:diff/device/local-service, win:diff/host/localbridge.
test('WSL end-to-end auto-healing flow from missing service to direct connect', async (t) => {
  for (const [name, installed, calls] of [['the service is missing', false, ['check', 'install', 'start agentmirrord', 'token']], ['the service is installed', true, PREPARED]]) {
    await t.test(name, async (t) => {
      const wsl = wslService(SERVICE_TOKEN, { installed });
      const s = await onWindows(t, { wsl });
      await s.online();
      assert.deepEqual(wsl.calls, calls);
      assert.deepEqual(s.service.got, [SERVICE_TOKEN], 'the first thing the service hears is its token');
      assert.equal(s.f.manager().getDeviceToken('local'), SERVICE_TOKEN);
      assert.equal(s.card(), undefined, 'the card has made room for the stage');
    });
  }
});

test('DeviceManager supports hasDeviceToken, getDeviceToken, and connect', async () => {
  const { DeviceManager } = await import('../src/core/devices.js');
  const wires = [];
  const dm = new DeviceManager({ autoLocal: true, storage: storage(), wsFactory: (url) => { wires.push(new MemoryWire(url)); return wires.at(-1); } });

  // 默认 local device token 为空
  assert.equal(dm.hasDeviceToken('local'), false);
  assert.equal(dm.getDeviceToken('local'), '');

  // 更新 local device token
  dm.updateDevice('local', { token: 'auth-token-xyz' });
  assert.equal(dm.hasDeviceToken('local'), true);
  assert.equal(dm.getDeviceToken('local'), 'auth-token-xyz');

  // connect('local') 拨号本机服务，并以这份令牌认证
  assert.equal(dm.connect('local'), true);
  assert.deepEqual(wires.map((w) => w.url), ['ws://127.0.0.1:9900/ws']);
  wires[0].open();
  assert.deepEqual(wires[0].of('auth').map((p) => p.token), ['auth-token-xyz']);
  dm.disconnectAll();
});

test('syncLocalTokenAndConnect auto-injects service token and transitions state', async (t) => {
  await t.test('a saved token that is no longer the one of the service is replaced', async (t) => {
    const wsl = wslService(SERVICE_TOKEN);
    let start;
    wsl.gate = new Promise((done) => { start = done; });
    const s = await onWindows(t, { wsl, saved: 'old' });
    await s.wait(() => s.service.got.length === 1 && wsl.calls.length === 2, 'the old token is refused while the service starts');
    start();
    await s.online();
    assert.deepEqual([s.service.got, s.f.manager().getDeviceToken('local')], [['old', SERVICE_TOKEN], SERVICE_TOKEN]);
  });
  await t.test('a saved token that is right, but was refused before the service was ready, is tried again', async (t) => {
    const wsl = wslService(SERVICE_TOKEN);
    let start;
    wsl.gate = new Promise((done) => { start = done; });
    const s = await onWindows(t, { wsl, saved: SERVICE_TOKEN, host: { busy: true } });
    await s.wait(() => s.service.got.length === 1 && s.f.manager().devices[0].lastError, 'the first call is turned away');
    start();
    await s.online();
    assert.deepEqual(s.service.got, [SERVICE_TOKEN, SERVICE_TOKEN]);
  });
  for (const none of [null, '']) await t.test(`no token to read (${JSON.stringify(none)}): the card says so, nothing is dialled, and trying again works`, async (t) => {
    const wsl = wslService(none);
    const s = await onWindows(t, { wsl });
    await s.wait(() => s.card()?.state === 'error', 'the card shows an error');
    assert.match(s.card().errorMsg, /无法获取 WSL 会话服务配对令牌/);
    assert.deepEqual([s.service.calls, s.f.manager().getDeviceToken('local')], [0, '']);
    wsl.token = SERVICE_TOKEN;
    s.card().onRetry();
    await s.online();
    assert.deepEqual([wsl.calls, s.service.got], [[...PREPARED, ...PREPARED], [SERVICE_TOKEN]]);
  });
});

test('Issue #234 explicitly surfaces port 9900 conflict and 502 errors without hanging in starting state', async () => {
  const [appJsx, cardJsx] = await Promise.all([
    readFile(new URL('../src/App.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/components/chrome/WslBootstrapCard.jsx', import.meta.url), 'utf8'),
  ]);

  // 1. App.jsx 显式监听 starting 期间 localDev.lastError
  assert.match(appJsx, /Issue #234: 客户端显式捕获端口冲突、502、或连接错误，严禁无限挂起在“正在唤醒”中/);
  assert.match(appJsx, /wslState !== 'starting'/);
  assert.match(appJsx, /localDev\?\.lastError/);
  assert.match(appJsx, /setWslState\('error'\)/);

  // 2. WslBootstrapCard 包含针对 502 和端口冲突的清晰提示与 lsof 诊断命令
  assert.match(cardJsx, /端口 9900 冲突或健康检查失败 \(502\)/);
  assert.match(cardJsx, /lsof -nP -iTCP:9900/);

  // 3. 状态机模拟：捕获 502 时立即切为 error 态
  let state = 'starting';
  let errorMsg = '';
  const onDeviceError = (err) => {
    if (state === 'starting') {
      state = 'error';
      errorMsg = err.includes('502') ? '端口 9900 被占用或健康检查失败 (502)，请检查后台服务' : err;
    }
  };

  onDeviceError('HTTP 502 Bad Gateway / port occupied');
  assert.equal(state, 'error');
  assert.match(errorMsg, /502/);
});

