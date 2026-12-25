/**
 * Corral 桌面端 · 原生能力抽象层（Native Capabilities Adapter）
 *
 * 统一收敛桌面壳的原生交互，提供四项白名单能力闭集：
 * 1. window: close, minimize, toggleMaximize, isMaximized, maximize, unmaximize, toggleFullscreen, isFullscreen, setFullscreen, startDragging, setFocus, onFileDrop
 * 2. clipboard: readText, readImage, readFiles
 * 3. upload: uploadHttp
 * 4. secureStore: get, set（严格锁定白名单 key === 'devices'）
 *
 * 运行时自动分发：
 * - Tauri 桌面外壳: window.__TAURI_INTERNALS__
 * - Web / Mock 降级: Node.js 单元测试与无原生环境浏览器
 */

function assertDevicesKey(key) {
  if (key !== 'devices') {
    throw new Error(`secureStore: key must be 'devices', got '${key}'`);
  }
}

// In-memory store for Web/Mock fallback
const mockSecureStore = new Map();

export function detectNativeEnvironment() {
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    return 'tauri';
  }
  return 'mock';
}

export function detectPlatform() {
  if (testEngineOverride?.platform) {
    return typeof testEngineOverride.platform === 'function'
      ? testEngineOverride.platform()
      : testEngineOverride.platform;
  }
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent || '';
    const platform = navigator.userAgentData?.platform || navigator.platform || '';
    if (/win/i.test(platform) || /windows/i.test(ua)) return 'windows';
    if (/mac/i.test(platform) || /macintosh/i.test(ua)) return 'macos';
  }
  if (typeof process !== 'undefined' && process.platform) {
    if (process.platform === 'win32') return 'windows';
    if (process.platform === 'darwin') return 'macos';
  }
  return 'unknown';
}

let testEngineOverride = null;

export function setNativeEngineForTests(engine) {
  testEngineOverride = engine;
}

export function resetNativeEngineForTests() {
  testEngineOverride = null;
  mockSecureStore.clear();
}

/**
 * 原生能力统一门面
 */
let cachedTauriInvoke = null;
async function getTauriInvoke() {
  if (!cachedTauriInvoke) {
    const mod = await import('@tauri-apps/api/core');
    cachedTauriInvoke = mod.invoke;
  }
  return cachedTauriInvoke;
}

/** Tauri commands reject with the plain Err(String) code; callers read err.message. */
async function invokeNative(cmd, args, options) {
  const { invoke } = await import('@tauri-apps/api/core');
  try {
    return await invoke(cmd, args, options);
  } catch (err) {
    throw typeof err === 'string' ? new Error(err) : err;
  }
}

/** Commands only the desktop shell has: a test override, the shell, or a refusal. */
function invokeShell(override, cmd, args, body = args, options = undefined) {
  if (override) return override(args);
  if (detectNativeEnvironment() !== 'tauri') return Promise.reject(new Error('unsupported_platform'));
  return invokeNative(cmd, body, options);
}

export const nativeCapabilities = {
  get environment() {
    if (testEngineOverride?.environment) {
      return typeof testEngineOverride.environment === 'function'
        ? testEngineOverride.environment()
        : testEngineOverride.environment;
    }
    return detectNativeEnvironment();
  },

  get platform() {
    return detectPlatform();
  },

  window: {
    async close() {
      if (testEngineOverride?.window?.close) return testEngineOverride.window.close();
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        return getCurrentWindow().close();
      }
      if (typeof window !== 'undefined' && window.opener && typeof window.close === 'function') {
        window.close();
      }
    },

    async minimize() {
      if (testEngineOverride?.window?.minimize) return testEngineOverride.window.minimize();
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        return getCurrentWindow().minimize();
      }
    },

    async isMaximized() {
      if (testEngineOverride?.window?.isMaximized) return testEngineOverride.window.isMaximized();
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        return getCurrentWindow().isMaximized();
      }
      return false;
    },

    async maximize() {
      if (testEngineOverride?.window?.maximize) return testEngineOverride.window.maximize();
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        return getCurrentWindow().maximize();
      }
      return true;
    },

    async unmaximize() {
      if (testEngineOverride?.window?.unmaximize) return testEngineOverride.window.unmaximize();
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        return getCurrentWindow().unmaximize();
      }
      return false;
    },

    async toggleMaximize() {
      if (testEngineOverride?.window?.toggleMaximize) return testEngineOverride.window.toggleMaximize();
      if (testEngineOverride?.window?.isMaximized) {
        const max = await testEngineOverride.window.isMaximized();
        if (max) {
          if (testEngineOverride?.window?.unmaximize) await testEngineOverride.window.unmaximize();
          return false;
        } else {
          if (testEngineOverride?.window?.maximize) await testEngineOverride.window.maximize();
          return true;
        }
      }
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const w = getCurrentWindow();
        const max = await w.isMaximized();
        if (max) {
          await w.unmaximize();
          return false;
        } else {
          await w.maximize();
          return true;
        }
      }
      return false;
    },

    async toggleFullscreen() {
      if (testEngineOverride?.window?.toggleFullscreen) return testEngineOverride.window.toggleFullscreen();
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const w = getCurrentWindow();
        const fs = await w.isFullscreen();
        return w.setFullscreen(!fs);
      }
      if (typeof document !== 'undefined') {
        // 若浏览器支持 userActivation 且未被用户手势激活，直接安全返回 false，避免触发 Chrome 控制台警告
        if (typeof navigator !== 'undefined' && navigator.userActivation && !navigator.userActivation.isActive) {
          return false;
        }
        try {
          if (!document.fullscreenElement) {
            await document.documentElement?.requestFullscreen?.();
            return true;
          }
          await document.exitFullscreen?.();
          return false;
        } catch (_) {
          return false; // 浏览器拒绝全屏（如缺少用户手势）时安全降级，不抛出未处理异常
        }
      }
      return false;
    },

    async isFullscreen() {
      if (testEngineOverride?.window?.isFullscreen) return testEngineOverride.window.isFullscreen();
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        return getCurrentWindow().isFullscreen();
      }
      return typeof document !== 'undefined' ? Boolean(document.fullscreenElement) : false;
    },


    async setFullscreen(flag) {
      if (testEngineOverride?.window?.setFullscreen) return testEngineOverride.window.setFullscreen(flag);
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        return getCurrentWindow().setFullscreen(Boolean(flag));
      }
      if (typeof document !== 'undefined') {
        // 若要进入全屏，且浏览器支持 userActivation 但当前未激活手势，直接安全返回 false，避免触发 Chrome 控制台警告
        if (flag && typeof navigator !== 'undefined' && navigator.userActivation && !navigator.userActivation.isActive) {
          return false;
        }
        try {
          if (flag && !document.fullscreenElement) {
            await document.documentElement?.requestFullscreen?.();
            return true;
          }
          if (!flag && document.fullscreenElement) {
            await document.exitFullscreen?.();
            return false;
          }
        } catch (_) {
          return false; // 浏览器拒绝全屏（如缺少用户手势）时安全降级，不抛出未处理异常
        }
      }
      return false;
    },

    async startDragging() {
      if (testEngineOverride?.window?.startDragging) return testEngineOverride.window.startDragging();
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        return getCurrentWindow().startDragging();
      }
    },

    /** Give the window the keyboard: a drop leaves it with the file manager. */
    async setFocus() {
      if (testEngineOverride?.window?.setFocus) return testEngineOverride.window.setFocus();
      if (detectNativeEnvironment() !== 'tauri') return;
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      return getCurrentWindow().setFocus();
    },

    /**
     * Files dropped on the window by the system file manager.
     * The listener gets { paths, x, y } in CSS pixels. Returns the unsubscribe function.
     */
    onFileDrop(listener) {
      if (testEngineOverride?.window?.onFileDrop) return testEngineOverride.window.onFileDrop(listener);
      if (detectNativeEnvironment() !== 'tauri') return () => {};
      let active = true;
      const subscribed = import('@tauri-apps/api/webview').then(({ getCurrentWebview }) => (
        getCurrentWebview().onDragDropEvent(({ payload }) => {
          if (!active || payload.type !== 'drop') return;
          const scale = window.devicePixelRatio || 1;
          listener({ paths: payload.paths, x: payload.position.x / scale, y: payload.position.y / scale });
        })
      )).catch((error) => console.warn('file drop unavailable', error));
      return () => {
        active = false;
        subscribed.then((unlisten) => unlisten?.());
      };
    },
  },

  clipboard: {
    async readText() {
      if (testEngineOverride?.clipboard?.readText) return testEngineOverride.clipboard.readText();
      if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
        try {
          return await navigator.clipboard.readText();
        } catch {
          return '';
        }
      }
      return '';
    },

    async readImage() {
      if (testEngineOverride?.clipboard?.readImage) return testEngineOverride.clipboard.readImage();
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const image = await invoke('read_clipboard_image');
          const bytes = image?.bytes;
          if (image && (Array.isArray(bytes) || bytes instanceof Uint8Array) && bytes.length > 0) {
            return {
              name: image.name || 'image',
              mime: image.mime || 'image/png',
              bytes: Uint8Array.from(bytes),
            };
          }
        } catch {
          // Native command not supported or failed on this platform, fall through
        }
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.read) {
        try {
          const items = await navigator.clipboard.read();
          for (const item of items) {
            const imageType = item.types?.find((t) => t.startsWith('image/'));
            if (imageType) {
              const blob = await item.getType(imageType);
              const buffer = await blob.arrayBuffer();
              const bytes = new Uint8Array(buffer);
              if (bytes.length > 0) {
                return {
                  name: 'clipboard.png',
                  mime: imageType,
                  bytes,
                };
              }
            }
          }
        } catch {
          // Permissions or no image available
        }
      }
      return null;
    },

    async readFiles() {
      if (testEngineOverride?.clipboard?.readFiles) return testEngineOverride.clipboard.readFiles();
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        try {
          const { invoke } = await import('@tauri-apps/api/core');
          const files = await invoke('read_clipboard_files');
          if (files == null) return [];
          if (!Array.isArray(files)) throw new Error('剪贴板文件路径无效');
          return files;
        } catch {
          return [];
        }
      }
      return [];
    },
  },

  upload: {
    async uploadHttp({ url, token, filename, mime, bytes, body } = {}) {
      if (testEngineOverride?.upload?.uploadHttp) {
        return testEngineOverride.upload.uploadHttp({ url, token, filename, mime, bytes, body });
      }
      const safeFilename = filename || 'image';
      const safeMime = mime || 'application/octet-stream';

      const dataBytes = bytes || body;
      if (!dataBytes) {
        throw new Error('invalid_file: empty upload bytes');
      }
      const u8 = dataBytes instanceof Uint8Array ? dataBytes : new Uint8Array(dataBytes);
      if (u8.length === 0) {
        throw new Error('invalid_file: empty upload bytes');
      }

      const env = detectNativeEnvironment();

      if (env === 'tauri') {
        const invoke = await getTauriInvoke();
        const result = await invoke('upload_http', {
          url,
          token,
          filename: safeFilename,
          mime: safeMime,
          bytes: Array.from(u8),
        });
        const path = typeof result === 'string' ? result : result?.path;
        if (!path || typeof path !== 'string') {
          throw new Error('invalid_response: missing upload path');
        }
        return path;
      }

      // Web / Mock fallback
      if (typeof fetch === 'function') {
        const body = new FormData();
        body.append('file', new Blob([u8], { type: safeMime }), safeFilename);
        const response = await fetch(url, {
          method: 'POST',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          body,
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const json = await response.json();
        if (!json?.path) throw new Error('invalid_response: missing path');
        return json.path;
      }
      throw new Error('upload unavailable in current environment');
    },
  },

  secureStore: {
    async get(key) {
      assertDevicesKey(key);
      if (testEngineOverride?.secureStore?.get) return testEngineOverride.secureStore.get(key);
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { load } = await import('@tauri-apps/plugin-store');
        const s = await load('devices.json', { autoSave: false });
        return s.get('devices');
      }
      return mockSecureStore.get(key) || null;
    },

    async set(key, value) {
      assertDevicesKey(key);
      if (!Array.isArray(value)) {
        throw new Error('secureStore: devices must be an array');
      }
      if (testEngineOverride?.secureStore?.set) return testEngineOverride.secureStore.set(key, value);
      const env = detectNativeEnvironment();
      if (env === 'tauri') {
        const { load } = await import('@tauri-apps/plugin-store');
        const { invoke } = await import('@tauri-apps/api/core');
        const s = await load('devices.json', { autoSave: false });
        await s.set('devices', value);
        await s.save();
        await invoke('lock_devices_file');
        return true;
      }
      mockSecureStore.set(key, JSON.parse(JSON.stringify(value)));
      return true;
    },
  },



  wsl: {
    async checkEnvironment() {
      if (testEngineOverride?.wsl?.checkEnvironment) {
        return testEngineOverride.wsl.checkEnvironment();
      }
      const platform = detectPlatform();
      const env = detectNativeEnvironment();
      if (platform === 'windows' && env === 'tauri') {
        const status = await invokeNative('check_wsl_environment');
        if (status && typeof status === 'object') {
          return {
            wsl_installed: Boolean(status.wsl_installed),
            ubuntu_installed: Boolean(status.ubuntu_installed),
            ubuntu_running: Boolean(status.ubuntu_running),
            tmux_installed: Boolean(status.tmux_installed),
            service_installed: Boolean(status.service_installed),
            service_running: Boolean(status.service_running),
            wsl_ip: typeof status.wsl_ip === 'string' ? status.wsl_ip : null,
          };
        }
      }
      return {
        wsl_installed: false,
        ubuntu_installed: false,
        ubuntu_running: false,
        tmux_installed: false,
        service_installed: false,
        service_running: false,
        wsl_ip: null,
      };
    },

    async startService(serviceName = 'agentmirrord') {
      if (testEngineOverride?.wsl?.startService) {
        return testEngineOverride.wsl.startService(serviceName);
      }
      const platform = detectPlatform();
      const env = detectNativeEnvironment();
      if (platform === 'windows' && env === 'tauri') {
        return invokeNative('start_wsl_service', {
          service_cmd: serviceName,
          serviceCmd: serviceName,
          service: serviceName,
        });
      }
      const err = new Error('unsupported_platform: WSL2 is available on Windows only');
      err.code = 'unsupported_platform';
      throw err;
    },

    async readServiceToken() {
      if (testEngineOverride?.wsl?.readServiceToken) {
        return testEngineOverride.wsl.readServiceToken();
      }
      const platform = detectPlatform();
      const env = detectNativeEnvironment();
      if (platform === 'windows' && env === 'tauri') {
        const token = await invokeNative('get_wsl_pairing_token');
        return typeof token === 'string' && token.trim().length > 0 ? token.trim() : null;
      }
      return null;
    },

    async installService() {
      if (testEngineOverride?.wsl?.installService) {
        return testEngineOverride.wsl.installService();
      }
      const platform = detectPlatform();
      const env = detectNativeEnvironment();
      if (platform === 'windows' && env === 'tauri') {
        return invokeNative('install_wsl_service');
      }
      const err = new Error('unsupported_platform: WSL2 is available on Windows only');
      err.code = 'unsupported_platform';
      throw err;
    },
  },

  // Image bytes travel as the raw request body, never as a JSON array.
  pairingImage: {
    /** @returns {Promise<string[]>} text of each distinct QR code in the image */
    async decode(bytes) {
      return invokeShell(testEngineOverride?.pairingImage?.decode, 'decode_pairing_qr', bytes);
    },
    /** @returns {Promise<boolean>} false: the user cancelled the save panel */
    async save(bytes) {
      return invokeShell(testEngineOverride?.pairingImage?.save, 'save_pairing_qr', bytes);
    },
  },

  nearby: {
    /** @returns {Promise<() => Promise<void>>} stops this scan */
    async start(onSighting) {
      if (testEngineOverride?.nearby?.start) return testEngineOverride.nearby.start(onSighting);
      if (detectNativeEnvironment() !== 'tauri') throw new Error('unsupported_platform');
      const { Channel } = await import('@tauri-apps/api/core');
      const channel = new Channel();
      channel.onmessage = onSighting;
      const scanId = await invokeNative('start_nearby_scan', { onSighting: channel });
      return () => invokeNative('stop_nearby_scan', { scanId });
    },
  },

  // Every failure is one error code in Error.message. `route` is the ws(s) address in use.
  conversation: {
    /** @returns {Promise<string>} the response text of POST /conversation/history */
    async history({ route, token, body }) {
      return invokeShell(testEngineOverride?.conversation?.history, 'conversation_history', { route, token, body });
    },
    /** @returns {Promise<string>} absolute path on the host */
    async upload({ route, token, name, mime, bytes }) {
      return invokeShell(testEngineOverride?.conversation?.upload, 'conversation_upload', { route, token, name, mime, bytes }, bytes, {
        headers: {
          'x-corral-route': encodeURIComponent(route),
          'x-corral-token': encodeURIComponent(token),
          'x-corral-name': encodeURIComponent(name),
          'x-corral-mime': encodeURIComponent(mime || ''),
        },
      });
    },
    /** @returns {Promise<{ticket:string,name:string}|null>} null: the user cancelled the save panel */
    async exportChoose() {
      return invokeShell(testEngineOverride?.conversation?.exportChoose, 'conversation_export_choose');
    },
    /** @returns {Promise<number>} bytes downloaded */
    async exportDownload({ ticket, route, token, sessionId, sessionRef }) {
      return invokeShell(testEngineOverride?.conversation?.exportDownload, 'conversation_export_download', { ticket, route, token, sessionId, sessionRef });
    },
    /** @returns {Promise<boolean>} true: the chosen file now holds the download */
    async exportFinish({ ticket, keep }) {
      return invokeShell(testEngineOverride?.conversation?.exportFinish, 'conversation_export_finish', { ticket, keep });
    },
  },

  shell: {
    /** Opens a web or mail link in the system's default program. */
    async openExternal(url) {
      if (testEngineOverride?.shell?.openExternal) return testEngineOverride.shell.openExternal(url);
      return invokeShell(null, 'open_external_link', { url });
    },
  },

  // Neither request ever carries a token.
  hostIdentity: {
    /** @returns {Promise<{status:number,body:string}>} */
    async whoami({ host, port, secure, timeoutMs }) {
      return invokeShell(testEngineOverride?.hostIdentity?.whoami, 'host_whoami', { host, port, secure, timeoutMs });
    },
    async identify({ host, port, secure, timeoutMs, body }) {
      return invokeShell(testEngineOverride?.hostIdentity?.identify, 'host_identify', { host, port, secure, timeoutMs, body });
    },
  },
};
