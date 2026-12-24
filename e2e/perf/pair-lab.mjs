#!/usr/bin/env node
/**
 * The disposable WSL distro "corral-perf-w1" the paired benchmark talks to.
 *
 *   node e2e/perf/pair-lab.mjs up --out <folder> --rootfs <Ubuntu 24.04 rootfs.tar.gz> [--sessions 12]
 *   node e2e/perf/pair-lab.mjs down --out <folder>
 *
 * "up" stops if the name is taken. "down" unregisters it only when this folder
 * holds the receipt of having made it. Other distros are listed and never
 * started, stopped or changed; WSL as a whole is never shut down.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const NAME = 'corral-perf-w1';
const HERE = fileURLToPath(new URL('.', import.meta.url));
export const REAL_WSL = join(process.env.SystemRoot ?? '', 'System32', 'wsl.exe');

function wsl(args, { input, minutes = 1 } = {}) {
  const run = spawnSync(REAL_WSL, args, { env: { ...process.env, WSL_UTF8: '1' }, input, encoding: 'utf8', windowsHide: true, timeout: minutes * 60000 });
  if (run.status !== 0) throw new Error('wsl ' + args.slice(0, 2).join(' ') + ' failed (' + (run.status ?? run.error?.code) + '): ' + String(run.stderr + run.stdout).trim().slice(-400));
  return run.stdout.trim();
}
const taken = () => wsl(['--list', '--quiet']).split(/\r?\n/).map((l) => l.trim()).includes(NAME);
const root = (...args) => ['-d', NAME, '-u', 'root', '--cd', '/', '--exec', ...args];
const script = (...args) => wsl(root('bash', '/opt/perf/pair-distro.sh', ...args.map(String)), { minutes: 10 });

function up(out, rootfs, sessions) {
  if (process.platform !== 'win32') throw new Error('needs Windows');
  if (!rootfs || !existsSync(rootfs)) throw new Error('--rootfs is missing');
  if (taken()) throw new Error('a distro named ' + NAME + ' already exists; look at it first');
  mkdirSync(join(out, 'distro'), { recursive: true });
  writeFileSync(join(out, 'lab.json'), JSON.stringify({ name: NAME, sessions, madeAt: new Date().toISOString() }) + '\n');
  wsl(['--import', NAME, join(out, 'distro'), rootfs, '--version', '2'], { minutes: 10 });
  wsl(root('mkdir', '-p', '/opt/perf'));
  for (const file of ['pair-distro.sh', 'pair-agent.py']) wsl(root('sh', '-c', 'tr -d "\\r" > /opt/perf/' + file), { input: readFileSync(join(HERE, file), 'utf8') });
  console.log(script('prepare', sessions));
  wsl(['--terminate', NAME]);
}

function down(out) {
  const receipt = join(out, 'lab.json');
  if (!existsSync(receipt) || JSON.parse(readFileSync(receipt, 'utf8')).name !== NAME) throw new Error('this folder did not make the distro; nothing done');
  if (taken()) wsl(['--unregister', NAME]);
  renameSync(receipt, join(out, 'lab-removed.json'));
}

/** What the runner needs from the sessions; the rehearsal has the same on a scripted host. */
export class WslLab {
  constructor(out) { if (!existsSync(join(out, 'lab.json'))) throw new Error('run pair-lab.mjs up first'); }
  async refs() {
    const list = script('refs').split('\n').map((l) => l.trim().split(' '));
    return Object.fromEntries(list.map(([name, socket, pane]) => ['PERF-' + name.slice(5), socket + '\x1f' + pane]));
  }
  /** Everything in the distro ends; its next use boots it, and the boot brings the sessions back. */
  async cold() { wsl(['--terminate', NAME]); }
  async service() { const [cpu, io] = script('service').split(' ').map(Number); return { cpu, io }; }
  /** All bursts start together, "ahead" seconds from now, so that sending the orders is not measured. */
  async burst(names, serial, count, rate, { ahead = 0, keep = true } = {}) {
    const start = Date.now() / 1000 + ahead;
    for (const name of names) script('order', name, ['burst', serial, start.toFixed(3), count, rate, keep ? 1 : 0].join(' '));
    return start * 1000;
  }
  /** Lines written by the agents for this burst. */
  async volume(names, serial) { return names.map((n) => script('did', n).split(' ')).reduce((sum, [s, n]) => sum + (Number(s) === serial ? Number(n) : 0), 0); }
  async pretend(name, other) { script('order', name, 'as ' + other); }
  /** True when the pairing token stands in one of the texts. The token itself stays in this function. */
  async leaked(texts) { const token = wsl(['-d', NAME, '-u', 'perf', '--exec', 'sh', '-c', 'cat "$HOME/.config/corral/token"']); return token.length > 8 && texts.some((t) => t.includes(token)); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; };
  const out = arg('out') && resolve(arg('out')), verb = process.argv[2], sessions = Number(arg('sessions', '12'));
  if (!out || !['up', 'down'].includes(verb) || !(sessions >= 1 && sessions <= 24)) { console.error('usage: pair-lab.mjs up|down --out <folder> [--rootfs <file>] [--sessions 1..24]'); process.exit(2); }
  if (verb === 'up') up(out, arg('rootfs'), sessions); else down(out);
}
