/*
 * Host identity and routes of a paired host (docs/protocol.md §2): which addresses may be
 * dialled, in what order, and the proof a host gives before any address receives the token.
 */
import { isLocalUrl } from './local.js';

export const WHOAMI_TIMEOUT_MS = 2500;
const PROOF_TIMEOUT_MS = 4000;

export function isHostId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

/** @returns {'tailscale'|'lan'|'loopback'|null} null: not an address a paired host may use. */
export function routeKind(url) {
  if (typeof url !== 'string' || /[?#@\s]/.test(url)) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if ((u.protocol !== 'ws:' && u.protocol !== 'wss:') || u.pathname !== '/ws') return null;
  if (isLocalUrl(url)) return 'loopback';
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname)) return null;
  const [a, b] = u.hostname.split('.').map(Number);
  if (a === 100 && b >= 64 && b <= 127) return 'tailscale';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'lan';
  return null;
}

/** Private routes only, without repeats: Tailscale first, then LAN, each in the given order. */
export function dialOrder(urls) {
  const unique = [...new Set(Array.isArray(urls) ? urls : [])];
  return ['tailscale', 'lan'].flatMap((kind) => unique.filter((url) => routeKind(url) === kind));
}

/** Where the identity commands ask about a WebSocket address. */
export function probeTarget(url) {
  const u = new URL(url);
  const secure = u.protocol === 'wss:';
  return {
    host: u.hostname === 'localhost' ? '127.0.0.1' : u.hostname,
    port: Number(u.port) || (secure ? 443 : 80),
    secure,
  };
}

const coded = (code) => Object.assign(new Error(code), { code });

function parseReply(reply) {
  if (reply?.status !== 200) throw coded('http_status');
  let body;
  try { body = JSON.parse(reply.body); } catch { throw coded('identity_mismatch'); }
  if (body?.v !== 1 || !isHostId(body.host_id)) throw coded('identity_mismatch');
  return body;
}

/** @returns {Promise<{v:1,host_id:string,name:string,port:number,addresses:string[]}>} */
export async function askWhoami(probe, target) {
  return parseReply(await probe.whoami({ timeoutMs: WHOAMI_TIMEOUT_MS, ...target }));
}

const hex = (bytes) => [...new Uint8Array(bytes)].map((n) => n.toString(16).padStart(2, '0')).join('');

export async function identifyMac({ token, hostId, nonce, ip, port, cryptoImpl }) {
  const { subtle } = cryptoImpl?.subtle ? cryptoImpl : globalThis.crypto;
  const utf8 = new TextEncoder();
  const key = await subtle.importKey('raw', utf8.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const message = ['agentmirror-identify-v1', hostId, nonce, ip, port].join('\x1f');
  return hex(await subtle.sign('HMAC', key, utf8.encode(message)));
}

/**
 * Ask one address to prove it is `hostId` and knows the token. The token itself is never sent.
 * @returns {Promise<true>} rejects with `code`: proof_rejected (only a wrong mac), identity_mismatch,
 *   http_status, unreachable, unsupported_route
 */
export async function proveRoute({ url, hostId, token, probe, cryptoImpl }) {
  if (!routeKind(url)) throw coded('unsupported_route');
  const target = probeTarget(url);
  const random = cryptoImpl?.getRandomValues ? cryptoImpl : globalThis.crypto;
  const nonce = hex(random.getRandomValues(new Uint8Array(16)));
  let reply;
  try {
    reply = await probe.identify({
      ...target,
      timeoutMs: PROOF_TIMEOUT_MS,
      body: JSON.stringify({ v: 1, host_id: hostId, nonce, dest_ip: target.host }),
    });
  } catch (err) {
    const reason = String(err?.message || err);
    if (reason.startsWith('unsupported_route')) throw coded('unsupported_route');
    // The address answered, but not with a proof.
    throw coded(reason.startsWith('invalid_response') ? 'identity_mismatch' : 'unreachable');
  }
  const proof = parseReply(reply);
  if (proof.host_id !== hostId || proof.bound !== `${target.host}:${target.port}`) throw coded('identity_mismatch');
  const mac = await identifyMac({ token, hostId, nonce, ip: target.host, port: target.port, cryptoImpl });
  if (proof.mac !== mac) throw coded('proof_rejected');
  return true;
}
