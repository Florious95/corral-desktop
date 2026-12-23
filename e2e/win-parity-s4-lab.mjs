/**
 * Builds and removes the machine the Stage 4 tests talk to: a disposable WSL
 * distro named "corral-parity-s4" on this Windows computer.
 *
 * The distro is imported from a root file system given by the caller, never
 * made the default, has Windows interop and drive mounts off, and is
 * unregistered at the end. If the name is already taken, nothing is touched.
 * Other distros are only listed. The app under test never gets here: it has a
 * stand-in wsl.exe and sees an ordinary saved device on 127.0.0.1.
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const NAME = 'corral-parity-s4';
const REPO = fileURLToPath(new URL('..', import.meta.url));
const system = (file) => join(process.env.SystemRoot ?? '', 'System32', file);
const env = { ...process.env, WSL_UTF8: '1' };

function wsl(args, { input, minutes = 2 } = {}) {
  const run = spawnSync(system('wsl.exe'), args, { env, input, encoding: 'utf8', windowsHide: true, timeout: minutes * 60000, maxBuffer: 64 << 20 });
  if (run.status !== 0) throw new Error('wsl ' + args.slice(0, 6).join(' ') + ' failed (' + (run.status ?? run.error?.code) + '): ' + (run.stderr + run.stdout).trim().slice(-600));
  return run.stdout.trim();
}
/** Every distro with its state; the default one carries a star. */
const distros = () => wsl(['--list', '--verbose']).split(/\r?\n/).slice(1).map((line) => { const [, star, name] = /^\s*(\*?)\s*(\S+)/.exec(line) ?? []; return { name, standard: star === '*' }; }).filter((d) => d.name);
const inside = (...args) => ['--distribution', NAME, '--user', 'root', '--cd', '/', '--exec', ...args];
const SCRIPT = '/root/lab/e2e/win-parity-s4-distro.sh';

export class Lab {
  /** previous: resources of the 0.1.18 package, only needed for the upgrade check. */
  constructor({ out, rootfs, runtime, previous, previousVersion }) { Object.assign(this, { out, rootfs, runtime: runtime ?? join(REPO, 'src-tauri', 'resources'), previous, previousVersion }); }

  /** Null when this computer can run it, else the reason. */
  missing() {
    if (process.platform !== 'win32') return 'the disposable distro needs Windows';
    if (!this.rootfs || !existsSync(this.rootfs)) return 'no --rootfs with an Ubuntu 24.04 root file system';
    return null;
  }

  async start({ ports: [port, modelPort], sessions }) {
    const before = distros();
    if (before.some((d) => d.name === NAME)) throw new Error('a distro named ' + NAME + ' already exists; look at it and unregister it first');
    this.standard = before.find((d) => d.standard)?.name ?? null;
    const disk = join(this.out, 'distro');
    mkdirSync(disk);
    this.owned = true;
    wsl(['--import', NAME, disk, this.rootfs, '--version', '2'], { minutes: 10 });
    wsl(inside('sh', '-c', 'printf "[interop]\\nenabled=false\\nappendWindowsPath=false\\n[automount]\\nenabled=false\\n" > /etc/wsl.conf'));
    wsl(['--terminate', NAME]);
    this.copy();
    this.facts = {
      default: this.standard,
      // Read, never contacted: what listens on 9900 in the network all distros share.
      port9900InUse: wsl(inside('sh', '-c', 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null')).split('\n').some((l) => /^\s*\d+: [0-9A-F]+:26AC [0-9A-F:]+ 0A /.test(l)),
      drives: wsl(inside('sh', '-c', 'ls -A /mnt 2>/dev/null | tr "\\n" " "')),
      tools: wsl(inside('bash', SCRIPT, 'prepare', ...(this.previous ? ['upgrade'] : [])), { minutes: 20 }).split('\n').at(-1),
    };
    this.service = spawn(system('wsl.exe'), inside('bash', SCRIPT, 'up', '--runtime', '/root/lab/runtime', '--port', String(port), '--model-port', String(modelPort), '--sessions', sessions), { env, windowsHide: true });
    return this.ready();
  }

  /** Waits for the one line that says everything is up. */
  async ready() {
    const said = [];
    this.service.stderr.on('data', (d) => said.push(String(d)));
    const line = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the service was not ready in time: ' + said.join('').slice(-600))), 180000);
      this.service.once('exit', (code) => { clearTimeout(timer); reject(new Error('the service ended (' + code + '): ' + said.join('').slice(-600))); });
      createInterface({ input: this.service.stdout }).on('line', (l) => { if (l.startsWith('READY ')) { clearTimeout(timer); resolve(l.slice(6)); } });
    });
    return JSON.parse(line);
  }

  /** Copies what the distro needs through standard input: it has no drive mounts. */
  copy() {
    const stage = join(this.out, 'lab');
    cpSync(join(REPO, 'e2e'), join(stage, 'e2e'), { recursive: true });
    cpSync(this.runtime, join(stage, 'runtime'), { recursive: true });
    if (this.previous) {
      cpSync(this.previous, join(stage, 'previous'), { recursive: true });
      cpSync(join(REPO, 'scripts', 'verify-wsl-install.py'), join(stage, 'verify-wsl-install.py'));
      cpSync(join(REPO, 'src-tauri', 'src', 'wsl.rs'), join(stage, 'wsl.rs'));
      cpSync(join(REPO, 'src-tauri', 'Cargo.toml'), join(stage, 'Cargo.toml'));
      writeFileSync(join(stage, 'previous-version'), this.previousVersion);
    }
    const tar = join(this.out, 'lab.tar');
    const packed = spawnSync(system('tar.exe'), ['-cf', tar, '-C', stage, '.'], { windowsHide: true });
    if (packed.status !== 0) throw new Error('could not pack the lab: ' + packed.stderr);
    wsl(inside('sh', '-c', 'mkdir -p /root/lab && tar -xf - --no-same-owner -C /root/lab && cd /root/lab/runtime && for n in agentmirrord nodeprobe; do install -m 755 $n-linux-amd64 $n; done && tr -d "\\r" < ../e2e/win-parity-s4-distro.sh > /tmp/d && cat /tmp/d > ../e2e/win-parity-s4-distro.sh'), { input: readFileSync(tar) });
  }

  /** One connection into the private network. */
  connect(port) {
    const child = spawn(system('wsl.exe'), inside('bash', SCRIPT, 'relay', String(port)), { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    return { input: child.stdin, output: child.stdout, end: () => child.kill() };
  }

  /** The shipped install script over a running 0.1.18. Gives the line it reports. */
  upgrade() { return wsl(inside('bash', SCRIPT, 'upgrade'), { minutes: 5 }); }

  async stop() {
    if (this.service?.exitCode === null) { const gone = once(this.service, 'exit'); this.service.stdin.end(); await Promise.race([gone, new Promise((r) => setTimeout(r, 9000))]); }
    if (!this.owned) return null;
    wsl(['--unregister', NAME]);
    const after = distros();
    return { removed: !after.some((d) => d.name === NAME), default: after.find((d) => d.standard)?.name ?? null, before: this.standard };
  }
}

/**
 * The address the app is given: 127.0.0.1:<port> here, the service in there.
 * It can lose the network, or hold back what the service says.
 */
export class Gate {
  constructor(lab, port, target) { Object.assign(this, { lab, port, target, links: new Set(), requests: [], shut: false, held: null, exportLimit: Infinity }); }
  async open() {
    this.server = createServer((client) => this.link(client));
    this.server.listen(this.port, '127.0.0.1');
    await once(this.server, 'listening');
  }
  link(client) {
    client.on('error', () => {});
    if (this.shut) { client.destroy(); return; }
    const far = this.lab.connect(this.target), link = { client, far };
    let exported = null;
    const over = () => { this.links.delete(link); client.destroy(); far.end(); };
    link.over = over;
    this.links.add(link);
    far.input.on('error', over);
    client.on('data', (bytes) => {
      const line = /^(GET|POST) (\S+) HTTP/.exec(bytes.toString('latin1', 0, 400));
      if (line) { this.requests.push({ at: Date.now(), method: line[1], path: line[2].split('?')[0] }); exported = line[2].startsWith('/artifacts/') ? 0 : null; }
      far.input.write(bytes);
    });
    client.on('close', over);
    far.output.on('data', (bytes) => {
      if (exported !== null) { exported += bytes.length; if (exported > this.exportLimit) { client.write(bytes.subarray(0, 1000)); this.cut(); return; } }
      if (this.held) this.held.push(() => client.writable && client.write(bytes)); else client.write(bytes);
    });
    far.output.on('close', () => { if (this.held) this.held.push(over); else over(); });
  }
  /** The network is gone: every connection ends and new ones are refused. */
  cut() { this.shut = true; this.held = null; for (const link of [...this.links]) link.over(); }
  restore() { this.shut = false; this.exportLimit = Infinity; }
  /** What the service says waits here; what the app says still arrives. */
  hold() { this.held = []; }
  release() { const waiting = this.held ?? []; this.held = null; for (const go of waiting) go(); }
  mark() { return this.requests.length; }
  asked(mark, path) { return this.requests.slice(mark).filter((r) => r.path.startsWith(path)); }
  async close() { this.cut(); if (this.server?.listening) await new Promise((r) => this.server.close(r)); }
}
