import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nativeCapabilities,
  detectNativeEnvironment,
  setNativeEngineForTests,
  resetNativeEngineForTests,
} from '../src/core/nativeCapabilities.js';

test('detectNativeEnvironment identifies tauri and mock; a WebKit message handler is not a native shell', () => {
  const originalWindow = globalThis.window;

  delete globalThis.window;
  assert.equal(detectNativeEnvironment(), 'mock');

  globalThis.window = { __TAURI_INTERNALS__: {} };
  assert.equal(detectNativeEnvironment(), 'tauri');

  globalThis.window = {
    webkit: {
      messageHandlers: {
        native: { postMessage: () => {} },
      },
    },
  };
  assert.equal(detectNativeEnvironment(), 'mock');

  if (originalWindow !== undefined) {
    globalThis.window = originalWindow;
  } else {
    delete globalThis.window;
  }
});

test('secureStore strictly enforces devices schema whitelist and rejects other keys', async () => {
  resetNativeEngineForTests();

  // Test with mock engine
  await assert.rejects(
    nativeCapabilities.secureStore.get('passwords'),
    /secureStore: key must be 'devices'/,
  );
  await assert.rejects(
    nativeCapabilities.secureStore.get('randomKey'),
    /secureStore: key must be 'devices'/,
  );
  await assert.rejects(
    nativeCapabilities.secureStore.set('tokens', { secret: '123' }),
    /secureStore: key must be 'devices'/,
  );

  // 'devices' key works cleanly
  const testDevices = [{ id: 'd1', name: 'MacBook', url: 'ws://127.0.0.1:9900/ws', token: 'tok-1' }];
  const setResult = await nativeCapabilities.secureStore.set('devices', testDevices);
  assert.equal(setResult, true);

  const getResult = await nativeCapabilities.secureStore.get('devices');
  assert.deepEqual(getResult, testDevices);

  resetNativeEngineForTests();
});

test('setNativeEngineForTests allows comprehensive mocking for testing and fallback', async () => {
  const calls = [];
  setNativeEngineForTests({
    environment: 'test-env',
    window: {
      startDragging: async () => { calls.push('startDragging'); },
      close: async () => { calls.push('close'); },
    },
    clipboard: {
      readFiles: async () => ['/path/one.txt', '/path/two.txt'],
    },
    upload: {
      uploadHttp: async (args) => {
        calls.push(['uploadHttp', args.filename]);
        return `/remote/${args.filename}`;
      },
    },
  });

  assert.equal(nativeCapabilities.environment, 'test-env');

  await nativeCapabilities.window.startDragging();
  await nativeCapabilities.window.close();
  assert.deepEqual(calls, ['startDragging', 'close']);

  const files = await nativeCapabilities.clipboard.readFiles();
  assert.deepEqual(files, ['/path/one.txt', '/path/two.txt']);

  const uploaded = await nativeCapabilities.upload.uploadHttp({ filename: 'diagram.png', bytes: new Uint8Array([1]) });
  assert.equal(uploaded, '/remote/diagram.png');

  resetNativeEngineForTests();
  assert.equal(nativeCapabilities.environment, 'mock');
});

test('uploadHttp rejects when bytes/body is missing or empty', async () => {
  resetNativeEngineForTests();
  await assert.rejects(
    nativeCapabilities.upload.uploadHttp({ url: 'http://localhost/upload' }),
    /invalid_file: empty upload bytes/,
  );
  await assert.rejects(
    nativeCapabilities.upload.uploadHttp({ url: 'http://localhost/upload', bytes: new Uint8Array(0) }),
    /invalid_file: empty upload bytes/,
  );
  await assert.rejects(
    nativeCapabilities.upload.uploadHttp({ url: 'http://localhost/upload', body: [] }),
    /invalid_file: empty upload bytes/,
  );
});

test('uploadHttp accepts body alias and correctly uploads via Web fetch fallback', async () => {
  resetNativeEngineForTests();
  const originalFetch = globalThis.fetch;
  let fetchCall = null;

  globalThis.fetch = async (url, options) => {
    fetchCall = { url, options };
    return {
      ok: true,
      status: 200,
      json: async () => ({ path: '/server/stored/avatar.png' }),
    };
  };

  // Test body alias with byte array
  const pathWithBody = await nativeCapabilities.upload.uploadHttp({
    url: 'http://127.0.0.1:9900/upload',
    token: 'auth-token-1',
    filename: 'avatar.png',
    mime: 'image/png',
    body: [137, 80, 78, 71],
  });

  assert.equal(pathWithBody, '/server/stored/avatar.png');
  assert.equal(fetchCall.url, 'http://127.0.0.1:9900/upload');
  assert.equal(fetchCall.options.headers.Authorization, 'Bearer auth-token-1');
  assert.ok(fetchCall.options.body instanceof FormData);

  // Test Web fetch error handling
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    json: async () => ({ error: 'Unauthorized' }),
  });

  await assert.rejects(
    nativeCapabilities.upload.uploadHttp({
      url: 'http://127.0.0.1:9900/upload',
      bytes: new Uint8Array([1, 2, 3]),
    }),
    /HTTP 401/,
  );

  globalThis.fetch = originalFetch;
});

test('toggleFullscreen and setFullscreen safely catch DOM fullscreen rejections without throwing', async () => {
  resetNativeEngineForTests();
  const originalDocument = globalThis.document;

  // Mock document rejecting requestFullscreen with "TypeError: not granted" (e.g. Headless Chrome without user gesture)
  globalThis.document = {
    fullscreenElement: null,
    documentElement: {
      requestFullscreen: async () => {
        throw new TypeError('not granted');
      },
    },
    exitFullscreen: async () => {
      throw new Error('exit failure');
    },
  };

  // Must not reject, returns false gracefully
  const toggleResult = await nativeCapabilities.window.toggleFullscreen();
  assert.equal(toggleResult, false);

  const setResult = await nativeCapabilities.window.setFullscreen(true);
  assert.equal(setResult, false);

  // When exiting fullscreen and exitFullscreen rejects
  globalThis.document.fullscreenElement = {};
  const toggleExit = await nativeCapabilities.window.toggleFullscreen();
  assert.equal(toggleExit, false);

  const setExit = await nativeCapabilities.window.setFullscreen(false);
  assert.equal(setExit, false);

  if (originalDocument !== undefined) {
    globalThis.document = originalDocument;
  } else {
    delete globalThis.document;
  }
});

test('window.close in Web mode respects window.opener guard to eliminate Chrome console warnings', async () => {
  resetNativeEngineForTests();
  const originalWindow = globalThis.window;
  let closeCalled = false;

  // Case 1: No opener -> close is not invoked
  globalThis.window = {
    opener: null,
    close: () => { closeCalled = true; },
  };

  await nativeCapabilities.window.close();
  assert.equal(closeCalled, false);

  // Case 2: Opener present -> close is invoked
  globalThis.window.opener = {};
  await nativeCapabilities.window.close();
  assert.equal(closeCalled, true);

  if (originalWindow !== undefined) {
    globalThis.window = originalWindow;
  } else {
    delete globalThis.window;
  }
});

test('fullscreen methods check navigator.userActivation.isActive to prevent browser warning before requestFullscreen', async () => {
  resetNativeEngineForTests();
  const originalDocument = globalThis.document;
  const originalNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  let requestCalled = false;
  globalThis.document = {
    fullscreenElement: null,
    documentElement: {
      requestFullscreen: async () => {
        requestCalled = true;
      },
    },
  };

  // When userActivation.isActive is false:
  Object.defineProperty(globalThis, 'navigator', {
    value: { userActivation: { isActive: false } },
    configurable: true,
    writable: true,
  });

  const toggleRes = await nativeCapabilities.window.toggleFullscreen();
  assert.equal(toggleRes, false);
  assert.equal(requestCalled, false, 'requestFullscreen should not be called when userActivation is inactive');

  const setRes = await nativeCapabilities.window.setFullscreen(true);
  assert.equal(setRes, false);
  assert.equal(requestCalled, false, 'requestFullscreen should not be called when userActivation is inactive');

  // When userActivation.isActive is true:
  navigator.userActivation.isActive = true;
  const activeToggleRes = await nativeCapabilities.window.toggleFullscreen();
  assert.equal(activeToggleRes, true);
  assert.equal(requestCalled, true);

  if (originalDocument !== undefined) globalThis.document = originalDocument;
  else delete globalThis.document;

  if (originalNavigatorDesc) {
    Object.defineProperty(globalThis, 'navigator', originalNavigatorDesc);
  } else {
    delete globalThis.navigator;
  }
});

test('secureStore.set rejects with fail-closed Error when devices payload is not an Array', async () => {
  resetNativeEngineForTests();

  await assert.rejects(
    nativeCapabilities.secureStore.set('devices', null),
    /secureStore: devices must be an array/,
  );
  await assert.rejects(
    nativeCapabilities.secureStore.set('devices', 'not-array'),
    /secureStore: devices must be an array/,
  );
  await assert.rejects(
    nativeCapabilities.secureStore.set('devices', { id: 'single-device' }),
    /secureStore: devices must be an array/,
  );
  await assert.rejects(
    nativeCapabilities.secureStore.set('devices', 12345),
    /secureStore: devices must be an array/,
  );

  resetNativeEngineForTests();
});

/* Stage 3 commands: win:diff/host/routing, win:diff/device/{pairing-image,nearby-scan,host-proof}. */
const target = { host: '192.168.7.20', port: 9900, secure: false, timeoutMs: 2500 };
/** Runs `use` in a desktop shell whose commands are answered here; returns what was invoked. */
async function inShell(answers, use) {
  resetNativeEngineForTests();
  const calls = [];
  const had = Object.getOwnPropertyDescriptor(globalThis, 'window');
  globalThis.window = { __TAURI_INTERNALS__: { transformCallback: () => 1, unregisterCallback() {}, invoke: async (cmd, args) => { calls.push([cmd, args]); return answers[cmd]?.(args) ?? null; } } };
  try { await use(calls); } finally { if (had) Object.defineProperty(globalThis, 'window', had); else delete globalThis.window; }
  return calls;
}
const bytesOf = (body) => { assert.ok(body instanceof Uint8Array || body instanceof ArrayBuffer, 'a raw body, not a JSON list'); return [...new Uint8Array(body)]; };

test('outside the desktop shell every new entry is refused as unsupported_platform', async () => {
  resetNativeEngineForTests();
  for (const [name, call] of Object.entries({
    decode: () => nativeCapabilities.pairingImage.decode(new Uint8Array([1])),
    save: () => nativeCapabilities.pairingImage.save(new Uint8Array([1])),
    nearby: () => nativeCapabilities.nearby.start(() => {}),
    whoami: () => nativeCapabilities.hostIdentity.whoami(target),
    identify: () => nativeCapabilities.hostIdentity.identify({ ...target, body: '{}' }),
  })) {
    await assert.rejects(async () => call(), (e) => { assert.match(`${e?.code} ${e?.message ?? e}`, /unsupported_platform/, name); return true; }, name);
  }
});
test('pairing pictures travel as raw bytes and the answers come back unchanged', async () => {
  const calls = await inShell({ decode_pairing_qr: () => ['one', 'two'], save_pairing_qr: () => true }, async () => {
    assert.deepEqual(await nativeCapabilities.pairingImage.decode(new Uint8Array([1, 2, 255])), ['one', 'two']);
    assert.equal(await nativeCapabilities.pairingImage.save(new Uint8Array([9, 8])), true);
  });
  assert.deepEqual(calls.map(([cmd, body]) => [cmd, bytesOf(body)]), [['decode_pairing_qr', [1, 2, 255]], ['save_pairing_qr', [9, 8]]]);
  await inShell({ decode_pairing_qr: () => [], save_pairing_qr: () => false }, async () => {
    assert.deepEqual([await nativeCapabilities.pairingImage.decode(new Uint8Array([1])), await nativeCapabilities.pairingImage.save(new Uint8Array([1]))], [[], false]);
  });
});
test('a nearby scan reports each find and is stopped by its own number', async () => {
  const seen = [], find = { host: '192.168.7.20', port: 9900, advertisedHostId: null, source: 'lan' };
  const calls = await inShell({ start_nearby_scan: ({ onSighting }) => { onSighting.onmessage(find); return 7; } }, async () => {
    const stop = await nativeCapabilities.nearby.start((s) => seen.push(s));
    assert.deepEqual(seen, [find]);
    await stop();
  });
  assert.deepEqual(calls.map(([cmd]) => cmd), ['start_nearby_scan', 'stop_nearby_scan']);
  assert.deepEqual([Object.keys(calls[0][1]), calls[1][1]], [['onSighting'], { scanId: 7 }]);
});
test('identity requests pass exactly the agreed arguments and return the status and text as they are', async () => {
  const calls = await inShell({ host_whoami: () => ({ status: 302, body: '' }), host_identify: () => ({ status: 200, body: '{"v":1}' }) }, async () => {
    assert.deepEqual(await nativeCapabilities.hostIdentity.whoami(target), { status: 302, body: '' });
    assert.deepEqual(await nativeCapabilities.hostIdentity.identify({ ...target, body: '{"v":1}' }), { status: 200, body: '{"v":1}' });
  });
  assert.deepEqual(calls, [['host_whoami', target], ['host_identify', { ...target, body: '{"v":1}' }]]);
});
