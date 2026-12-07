import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { nativeCapabilities, resetNativeEngineForTests, setNativeEngineForTests } from '../src/core/nativeCapabilities.js';

// Render the real card with the production React/Vite toolchain.
const server = await createServer({
  configFile: false,
  root: fileURLToPath(new URL('..', import.meta.url)),
  plugins: [react()],
  server: { middlewareMode: true, watch: null, hmr: false },
  logLevel: 'silent',
});
after(() => server.close());
const { default: WslBootstrapCard } = await server.ssrLoadModule('/src/components/chrome/WslBootstrapCard.jsx');
const render = (errorMsg, envStatus = null) => {
  const html = renderToStaticMarkup(createElement(WslBootstrapCard, { state: 'error', errorMsg, envStatus, onRetry() {} }));
  return {
    html,
    title: html.match(/<div class="app-empty-title">([^<]*)<\/div>/)?.[1],
    subtitle: html.match(/<div class="app-empty-sub">([^<]*)<\/div>/)?.[1],
    hint: html.match(/<code>([^<]*)<\/code>/)?.[1] ?? '',
  };
};
const PORT_502 = '端口 9900 冲突或健康检查失败 (502)';

test('WSL card: every neutral wsl.rs error code maps to Chinese copy and never shows the raw code', () => {
  const cases = [
    ['wsl_service_resource_unavailable', 'Corral 安装不完整', /安装包缺少内置的 WSL 会话服务文件，请重新下载并安装 Corral/],
    ['wsl_service_install_failed', 'WSL 会话服务连接失败', /安装到 WSL 2 失败，点击「重试检测」将重新安装/],
    ['wsl_service_install_verification_failed', 'WSL 会话服务连接失败', /安装后校验未通过，点击「重试检测」将重新安装/],
    ['wsl_service_not_installed', 'WSL 会话服务连接失败', /WSL 2 中尚未安装 Corral 会话服务/],
    ['service_token_not_ready', 'WSL 会话服务连接失败', /配对令牌尚未就绪/],
    ['service_start_failed', 'WSL 会话服务连接失败', /未能在 WSL 2 中启动/],
    ['service_start_failed: launcher exited before readiness', 'WSL 会话服务连接失败', /未能在 WSL 2 中启动/],
    ['wsl_service_start_failed: The system cannot find the file specified. (os error 2)', 'WSL 会话服务连接失败', /未能在 WSL 2 中启动/],
    ['wsl_service_wait_failed', 'WSL 会话服务连接失败', /未能在 WSL 2 中启动/],
    ['ubuntu_not_installed', 'WSL 会话服务连接失败', /尚未安装 Ubuntu 发行版/],
    ['token_file_invalid', 'WSL 会话服务连接失败', /无法读取或写入 WSL 中的会话服务配对令牌/],
    ['token_file_write_failed', 'WSL 会话服务连接失败', /无法读取或写入 WSL 中的会话服务配对令牌/],
    ['token_generation_failed', 'WSL 会话服务连接失败', /无法读取或写入 WSL 中的会话服务配对令牌/],
    ['wsl_unavailable', 'WSL 会话服务连接失败', /WSL 2 命令执行失败或超时/],
    ['wsl_task_failed', 'WSL 会话服务连接失败', /WSL 2 命令执行失败或超时/],
    ['unsupported_service_command', 'WSL 会话服务连接失败', /无法启动 Corral 会话服务/],
  ];
  for (const [code, title, subtitle] of cases) {
    const card = render(code);
    assert.equal(card.title, title, code);
    assert.match(card.subtitle, subtitle, code);
    assert.doesNotMatch(card.html, /[a-z]+_[a-z_]+/, `${code} leaked a raw code`);
  }
  assert.equal(render('ubuntu_not_installed').hint, 'wsl --install -d Ubuntu');
});

test('WSL card: no error code string in wsl.rs ever reaches the user raw', async () => {
  // Tracks the codes the shipped native side can return, including ones added later.
  const rust = await readFile(new URL('../src-tauri/src/wsl.rs', import.meta.url), 'utf8');
  const codes = [...new Set([...rust.matchAll(/"([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?::[^"]*)?"/g)].map((m) => m[0].slice(1, -1)))];
  assert.ok(codes.length > 10, `expected native codes, got ${codes.length}`);
  for (const code of codes) {
    const card = render(code);
    assert.doesNotMatch(card.html, /[a-z0-9]+_[a-z0-9_]+/, `${code} leaked a raw code`);
    assert.ok(card.subtitle, code);
  }
});

test('WSL card: a foreign 9900 listener is not reported as a 502 health failure', () => {
  const occupied = render('service_port_occupied');
  assert.equal(occupied.title, '端口 9900 已被其他程序占用');
  assert.match(occupied.subtitle, /已有其他程序在监听/);
  assert.equal(occupied.hint, 'netstat -ano | findstr :9900');
  assert.doesNotMatch(occupied.html, /502/);

  // A bare "port" substring is not a port conflict.
  assert.notEqual(render('unsupported_platform: WSL2 is available on Windows only').title, PORT_502);
});

test('WSL card: only a real 502 shows the 502 card with the lsof diagnostic', () => {
  for (const msg of ['service_port_occupied_502', '端口 9900 被占用或健康检查失败 (502)，请检查后台服务']) {
    const card = render(msg);
    assert.equal(card.title, PORT_502, msg);
    assert.match(card.subtitle, /HTTP 502/, msg);
    assert.equal(card.hint, 'wsl -d Ubuntu -e lsof -nP -iTCP:9900', msg);
  }
});

test('WSL card: an install error wins over the stale not-installed probe; JS messages pass through', () => {
  const failed = render('wsl_service_install_failed', { wsl_installed: true, ubuntu_installed: true, service_installed: false });
  assert.match(failed.subtitle, /安装到 WSL 2 失败/);
  assert.equal(render('', { service_installed: false }).subtitle, 'WSL 2 中尚未安装 Corral 会话服务，点击「重试检测」将自动安装内置服务');

  assert.equal(render('无法获取 WSL 会话服务配对令牌').subtitle, '无法获取 WSL 会话服务配对令牌');
});

test('WSL card: no hint ever prints the plaintext pairing token', () => {
  for (const msg of ['service_token_not_ready', '无法获取 WSL 会话服务配对令牌', 'token required']) {
    assert.doesNotMatch(render(msg).html, /\bcat\b|config\/corral\/token/, msg);
  }
});

test('a Tauri Err(String) rejection reaches the card as its code, not the generic fallback', async () => {
  // Tauri 2 invoke rejects with the serialized Err payload itself (a plain string), never an Error.
  const prevWindow = globalThis.window;
  const calls = [];
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd) => { calls.push(cmd); throw cmd === 'install_wsl_service' ? 'wsl_service_install_failed' : 'service_port_occupied'; },
    },
  };
  setNativeEngineForTests({ platform: 'windows' });
  try {
    for (const [run, code] of [
      [() => nativeCapabilities.wsl.installService(), 'wsl_service_install_failed'],
      [() => nativeCapabilities.wsl.startService('agentmirrord'), 'service_port_occupied'],
    ]) {
      const err = await run().then(() => assert.fail('expected rejection'), (e) => e);
      assert.ok(err instanceof Error, code);
      // App.jsx: setWslError(err?.message || 'WSL 检测异常')
      const errorMsg = err?.message || 'WSL 检测异常';
      assert.equal(errorMsg, code);
      assert.notEqual(render(errorMsg).subtitle, 'WSL 检测异常');
    }
    assert.deepEqual(calls, ['install_wsl_service', 'start_wsl_service']);
  } finally {
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    resetNativeEngineForTests();
  }
});
