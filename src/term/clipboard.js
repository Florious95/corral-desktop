import { nativeCapabilities } from '../core/nativeCapabilities.js';
import { windowsToWsl } from '../lib/wslPath.js';

export function isCtrlV(ev) {
  return !!ev && ev.type === 'keydown' && ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey
    && (ev.key === 'v' || ev.key === 'V');
}

export function isCtrlShiftV(ev) {
  return !!ev && ev.type === 'keydown' && ev.ctrlKey && !ev.metaKey && !ev.altKey && !!ev.shiftKey
    && (ev.key === 'v' || ev.key === 'V');
}

export function isCtrlShiftC(ev) {
  return !!ev && ev.type === 'keydown' && ev.ctrlKey && !ev.metaKey && !ev.altKey && !!ev.shiftKey
    && (ev.key === 'c' || ev.key === 'C');
}

export function isCtrlC(ev) {
  return !!ev && ev.type === 'keydown' && ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey
    && (ev.key === 'c' || ev.key === 'C');
}

export function isCmdV(ev) {
  return !!ev && ev.type === 'keydown' && ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey
    && (ev.key === 'v' || ev.key === 'V');
}

export function textFromPasteEvent(event) {
  return event?.clipboardData?.getData('text/plain') || '';
}

/**
 * Extract synchronously available payload snapshot from a ClipboardEvent.
 * Must be called synchronously in the event handler before any await tick,
 * so browser clipboardData is not detached or cleared.
 *
 * @param {ClipboardEvent} event
 * @returns {{ text: string, imageFile: File|Blob|null, hasFiles: boolean }}
 */
export function extractPasteEventSnapshot(event) {
  if (!event || !event.clipboardData) {
    return { text: '', imageFile: null, hasFiles: false };
  }
  const text = event.clipboardData.getData?.('text/plain') || '';
  // A page sees that files were copied, but not their paths: those come from the native reader.
  const hasFiles = event.clipboardData.files?.length > 0
    || Array.from(event.clipboardData.items || []).some((item) => item?.kind === 'file');
  if (text.length > 0) {
    return { text, imageFile: null, hasFiles };
  }

  let imageFile = null;
  const items = event.clipboardData.items;
  if (items && typeof items.length === 'number') {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && (item.kind === 'file' || !item.kind) && item.type && item.type.startsWith('image/')) {
        const file = typeof item.getAsFile === 'function' ? item.getAsFile() : (item instanceof Blob ? item : null);
        if (file) {
          imageFile = file;
          break;
        }
      }
    }
  }
  if (!imageFile) {
    const files = event.clipboardData.files;
    if (files && typeof files.length === 'number') {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        if (file && file.type && file.type.startsWith('image/')) {
          imageFile = file;
          break;
        }
      }
    }
  }
  return { text: '', imageFile, hasFiles };
}

/**
 * Convert a File/Blob into an attachment payload { name, mime, bytes }.
 *
 * @param {File|Blob} file
 * @returns {Promise<{ name: string, mime: string, bytes: Uint8Array }|null>}
 */
export async function fileToImageAttachment(file) {
  if (!file) return null;
  const buffer = typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : null;
  if (!buffer) return null;
  const bytes = new Uint8Array(buffer);
  if (bytes.length === 0) return null;
  return {
    name: file.name || 'clipboard.png',
    mime: file.type || 'image/png',
    bytes,
  };
}

/** Extract image attachment from a ClipboardEvent (ev.clipboardData) if present. */
export async function imageFromPasteEvent(event) {
  const snapshot = extractPasteEventSnapshot(event);
  if (!snapshot.imageFile) return null;
  return fileToImageAttachment(snapshot.imageFile);
}

/** Read image bytes through native capabilities only; never touch the Web Clipboard API. */
export async function readClipboardImage({ nativeInvoke } = {}) {
  if (nativeInvoke) {
    const image = await nativeInvoke('read_clipboard_image');
    const bytes = image?.bytes;
    if (!image || (!Array.isArray(bytes) && !(bytes instanceof Uint8Array)) || bytes.length === 0) return null;
    return { name: image.name || 'image', mime: image.mime || 'image/png', bytes: Uint8Array.from(bytes) };
  }
  return nativeCapabilities.clipboard.readImage();
}

/** Read Finder file paths through native capabilities only; null means no native reader is available. */
export async function readClipboardFiles({ nativeInvoke } = {}) {
  if (nativeInvoke) {
    const files = await nativeInvoke('read_clipboard_files');
    if (files == null) return [];
    if (!Array.isArray(files)) throw new Error('剪贴板文件路径无效');
    return files;
  }
  return nativeCapabilities.clipboard.readFiles();
}

const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;
const WIN_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const WSL_UNC_PATH = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(?:\\[\s\S]*)?$/i;

/** Format absolute paths for one shell input without decoding or resolving them. */
export function formatClipboardFiles(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return '';
  return paths.map((path) => {
    if (typeof path !== 'string' || /[\0\r\n]/.test(path)) {
      throw new Error('剪贴板文件路径无法安全粘贴');
    }
    // 严格白名单校验：只允许非双斜杠的 POSIX 绝对路径、Windows 盘符路径、及 WSL 专属 UNC 路径
    const isPosixAbsolute = path.startsWith('/') && !path.startsWith('//');
    const isWinDrive = WIN_DRIVE_PATH.test(path);
    const isWslUnc = WSL_UNC_PATH.test(path);

    if (!isPosixAbsolute && !isWinDrive && !isWslUnc) {
      throw new Error('剪贴板文件路径无法安全粘贴');
    }

    const posixPath = windowsToWsl(path);
    if (!posixPath || !posixPath.startsWith('/') || posixPath.startsWith('//')) {
      throw new Error('剪贴板文件路径无法安全粘贴');
    }
    if (SAFE_PATH.test(posixPath)) return posixPath;
    return `'${posixPath.replaceAll("'", "'\"'\"'")}'`;
  }).join(' ');
}

/**
 * Choose the one kind of content a paste delivers: files, then text, then an image.
 * Throws when a file path cannot be pasted safely; the whole batch is refused.
 *
 * @param {{ files?: string[]|null, text?: string, imageFile?: File|Blob|null, remote?: boolean }} content
 * @returns {{ kind: 'text', text: string }|{ kind: 'image', imageFile: File|Blob }|{ kind: 'empty' }}
 */
export function choosePaste({ files, text, imageFile, remote } = {}) {
  if (files?.length) {
    // A remote host cannot read a local path, but one image can be uploaded to it.
    if (remote && files.length === 1 && imageFile) return { kind: 'image', imageFile };
    return { kind: 'text', text: formatClipboardFiles(files) };
  }
  if (text) return { kind: 'text', text };
  if (imageFile) return { kind: 'image', imageFile };
  return { kind: 'empty' };
}

/** Ctrl+V is image-only: text is deliberately reported as a loud no-op. */
export async function readCtrlV({ nativeInvoke } = {}) {
  try {
    const image = await readClipboardImage({ nativeInvoke });
    return image ? { kind: 'image', attachment: image } : { kind: 'empty' };
  } catch {
    return { kind: 'empty' };
  }
}
