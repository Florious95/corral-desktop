export const DEFAULT_LOCAL_URL = 'ws://127.0.0.1:9900/ws';
export const DEFAULT_LOCAL_DEVICE = Object.freeze({
  id: 'local',
  name: 'Local',
  url: DEFAULT_LOCAL_URL,
  token: '',
});

export function isLocalUrl(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '127.0.0.1'
      || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

/** This computer's own service; a loopback address on another port may be a tunnel to another host. */
export function isLocalDevice(device) {
  if (device?.id === DEFAULT_LOCAL_DEVICE.id) return true;
  return isLocalUrl(device?.url) && new URL(device.url).port === new URL(DEFAULT_LOCAL_URL).port;
}
