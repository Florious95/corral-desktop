import { dialOrder, WHOAMI_TIMEOUT_MS } from './hostIdentity.js';

const SOURCES = ['lan', 'tailscale'];

/**
 * Turns raw sightings into hosts: only an address that answers the identity query counts, and
 * all addresses answering with one host id are one host.
 *
 * @param {Object} opts
 * @param {(onSighting:(s:{host:string,port:number,advertisedHostId:string|null,source:'lan'|'tailscale'})=>void)=>Promise<()=>any>} opts.start
 * @param {(q:{host:string,port:number,timeoutMs:number})=>Promise<{host_id:string,name:string,port:number,addresses:string[]}>} opts.whoami
 * @param {Iterable<string>} [opts.excludedHostIds] read at every merge, so it may still grow
 * @param {(hosts:{hostId:string,name:string,port:number,urls:string[],sources:string[]}[])=>void} opts.onChange
 */
export function createNearbyDiscovery({ start, whoami, excludedHostIds = [], onChange }) {
  let scan = null;
  let listed = false; // hosts were published and not cleared since, also by a scan stopped meanwhile

  const publish = (hosts) => {
    listed = true;
    onChange([...hosts.values()]
      .sort((a, b) => a.name.localeCompare(b.name) || a.hostId.localeCompare(b.hostId)));
  };

  const sighted = async (current, { host, port, advertisedHostId, source }) => {
    if (scan !== current) return;
    const key = `${host}:${port}`;
    if (!current.replies.has(key)) current.replies.set(key, whoami({ host, port, timeoutMs: WHOAMI_TIMEOUT_MS }));
    let reply;
    try { reply = await current.replies.get(key); } catch { return; }
    const hostId = reply?.host_id;
    if (scan !== current || typeof hostId !== 'string' || !hostId) return;
    if ((advertisedHostId && advertisedHostId !== hostId) || [...excludedHostIds].includes(hostId)) return;
    const known = current.hosts.get(hostId);
    const at = reply.port || port;
    const addresses = [...(Array.isArray(reply.addresses) ? reply.addresses : []), host];
    const merged = {
      hostId,
      name: (typeof reply.name === 'string' && reply.name.trim()) || hostId,
      port: at,
      urls: dialOrder([...(known?.urls || []), ...addresses.map((ip) => `ws://${ip}:${at}/ws`)]),
      sources: SOURCES.filter((s) => s === source || known?.sources.includes(s)),
    };
    if (JSON.stringify(merged) === JSON.stringify(known)) return;
    current.hosts.set(hostId, merged);
    publish(current.hosts);
  };

  const stop = async () => {
    const ended = scan;
    scan = null;
    try { await (await ended?.stopNative)?.(); } catch { /* the scan never started or is already gone */ }
  };

  return {
    /** Starts afresh; a running scan is stopped first. */
    async start() {
      stop();
      const current = { replies: new Map(), hosts: new Map() };
      scan = current;
      if (listed) {
        listed = false;
        onChange([]);
      }
      try {
        current.stopNative = start((sighting) => { sighted(current, sighting); });
        await current.stopNative;
      } catch { /* no source: the list stays empty */ }
    },
    stop,
  };
}
