#!/usr/bin/env node
/**
 * The machine side of the Stage 4 tests: the shipped service (Core cef138af),
 * its own tmux, real Pi sessions, and a local stand-in for the AI model. No
 * login, no key and nobody's Pi settings are used: everything lives in --root.
 *
 * win-parity-s4-distro.sh starts it inside the disposable WSL distro, in a
 * network of its own with loopback only. It ends when its input closes.
 *
 *   node win-parity-s4-service.mjs --root <new folder> --runtime <folder with
 *     agentmirrord, nodeprobe and their tables> --port 34048 --model-port 34049 \
 *     --sessions view:70,compose
 *
 * "view:70" is a Pi session named "view" that already holds 70 exchanges, made
 * by Pi itself; without a number it holds one. (Core will not switch a session
 * that was never written to without asking.) When all are up it prints one line: READY {"token":...}.
 *
 * What the stand-in answers depends on marks in the last message:
 *   [slow]  a line every quarter of a second until stopped (two minutes at most)
 *   [rich]  headings, a list, a table, code, and one good and one bad link
 *   [tool]  runs "echo parity-tool-ok" first
 * anything else: "Answer to: " and the message.
 *
 * GET /seen     what the model was asked, pictures as SHA-256
 * GET /files    session files and uploads under --root, with size and SHA-256
 * GET /screen?name=view   what the terminal of that session shows
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const root = resolve(arg('root')), runtime = resolve(arg('runtime'));
const port = Number(arg('port')), modelPort = Number(arg('model-port'));
if ([port, modelPort].some((p) => !Number.isInteger(p) || p < 1025 || p > 65535 || p === 9900)) throw new Error('bad port');
if (existsSync(root)) throw new Error('--root must be a new folder');

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const at = (...parts) => join(root, ...parts);
for (const dir of ['agent/extensions', 'work', 'tmux', 'state', 'uploads', 'home', 'activity']) mkdirSync(at(dir), { recursive: true, mode: 0o700 });

/* ——— the stand-in model ——— */

const seen = [];
const plain = (content) => (typeof content === 'string' ? content : (content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n'));
const RICH = ['## Parity heading', '', 'Some **bold** words and `inline code`.', '', '- first item', '- second item', '', '| Name | Value |', '|---|---:|', '| alpha | 1 |', '',
  '```js', 'const parity = "yes"; // comment', '```', '', '[good link](https://example.com/parity) and [bad link](javascript:alert(1))'].join('\n');

async function answer(req, res) {
  const parts = []; for await (const part of req) parts.push(part);
  const body = JSON.parse(Buffer.concat(parts));
  const last = body.messages.at(-1), user = body.messages.findLast((m) => m.role === 'user');
  const text = plain(user?.content);
  // A message left waiting goes out together with the next one: record all that are new.
  const fresh = body.messages.slice(body.messages.findLastIndex((m) => m.role === 'assistant') + 1).filter((m) => m.role === 'user'), news = fresh.length ? fresh : [user];
  const pictures = news.flatMap((m) => (Array.isArray(m?.content) ? m.content : [])).filter((c) => c.type === 'image_url').map((c) => sha(Buffer.from(c.image_url.url.split(',')[1], 'base64')));
  const entry = { at: Date.now(), model: body.model, thinking: body.reasoning_effort ?? null, text: news.map((m) => plain(m?.content)).join('\n'), pictures, chat: !!body.tools?.length, afterTool: last.role === 'tool', stopped: false };
  seen.push(entry);
  let open = true;
  res.on('close', () => { open = false; if (!res.writableFinished) entry.stopped = true; });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const id = 'parity-' + seen.length;
  const send = (delta, finish = null, extra = {}) => res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra }) + '\n\n');
  let said = '';
  const say = (words) => { said += words; send({ content: words }); };
  send({ role: 'assistant', content: '' });
  let finish = 'stop';
  if (!entry.chat) say('Summary made by the stand-in.');
  else if (text.includes('[tool]') && !entry.afterTool) {
    send({ tool_calls: [{ index: 0, id: 'call_' + seen.length, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'echo parity-tool-ok' }) } }] });
    finish = 'tool_calls';
  } else if (text.includes('[slow]')) for (let n = 1; open && n <= 480; n += 1) { say('slow line ' + n + '\n\n'); await sleep(250); }
  else if (text.includes('[rich]')) for (const line of RICH.split('\n')) { say(line + '\n'); await sleep(15); }
  else say('Answer to: ' + text);
  if (!open) return;
  const prompt = Math.ceil(JSON.stringify(body.messages).length / 4), completion = Math.max(1, Math.ceil(said.length / 4));
  send({}, finish);
  res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: body.model, choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, prompt_tokens_details: { cached_tokens: Math.floor(prompt / 2) } } }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

const listed = (dir, kind) => (existsSync(dir) ? readdirSync(dir, { recursive: true }) : []).map((name) => join(dir, String(name))).filter((path) => statSync(path).isFile())
  .map((path) => ({ kind, path, size: statSync(path).size, sha256: sha(readFileSync(path)) }));

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://local');
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return await answer(req, res);
    const reply = { '/seen': () => seen, '/files': () => [...listed(at('agent/sessions'), 'session'), ...listed(at('uploads'), 'upload')],
      '/screen': () => ({ text: tmux('capture-pane', '-p', '-t', 'parity:' + url.searchParams.get('name')) }) }[url.pathname];
    if (!reply) { res.writeHead(404).end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(reply()));
  } catch (error) { if (!res.headersSent) res.writeHead(500); res.end(String(error.message)); }
});
await new Promise((done) => server.listen(modelPort, '127.0.0.1', done));

/* ——— Pi ——— */

const cost = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 };
const thinks = { reasoning: true, compat: { supportsReasoningEffort: true, supportsDeveloperRole: false } };
const model = (id, extra) => ({ id, name: id, input: ['text', 'image'], contextWindow: 128000, maxTokens: 4096, cost, ...extra });
const provider = (models) => ({ baseUrl: 'http://127.0.0.1:' + modelPort + '/v1', api: 'openai-completions', apiKey: 'not-a-key', models });
writeFileSync(at('agent/models.json'), JSON.stringify({ providers: { parity: provider([model('parity-one', thinks), model('parity-two', thinks)]), spare: provider([model('spare-plain', { reasoning: false })]) } }, null, 2));
writeFileSync(at('agent/settings.json'), JSON.stringify({ defaultProvider: 'parity', defaultModel: 'parity-one', defaultThinkingLevel: 'low', quietStartup: true, defaultProjectTrust: 'never', compaction: { keepRecentTokens: 1000 } }, null, 2));
const extension = at('agent/extensions/nodeprobe-pi-activity.js');
copyFileSync(join(runtime, 'nodeprobe-pi-activity.js'), extension);

const env = {
  PATH: process.env.PATH, LANG: 'C.UTF-8', TERM: 'xterm-256color', SHELL: '/bin/sh', HOME: at('home'), TMUX_TMPDIR: at('tmux'), PI_OFFLINE: '1',
  PI_CODING_AGENT_DIR: at('agent'), NODEPROBE_PI_ACTIVITY_DIR: at('activity'), AGENTMIRROR_NODEPROBE_PI_EXTENSION: extension,
  AGENTMIRROR_NODEPROBE_BIN: join(runtime, 'nodeprobe'), NODEPROBE_FIXTURES: join(runtime, 'nodeprobe-titles.tsv'), NODEPROBE_PROVIDERS: join(runtime, 'nodeprobe-providers.tsv'),
};
const tmux = (...args) => execFileSync('tmux', ['-L', 'parity', '-f', '/dev/null', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Pi writes its own history: one prompt after another, no hand-made session file. */
async function talk(cwd, turns) {
  const pi = spawn('pi', ['--mode', 'rpc'], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  let settled, file;
  createInterface({ input: pi.stdout }).on('line', (line) => {
    let event; try { event = JSON.parse(line); } catch { return; }
    if (event.type === 'agent_settled') settled?.();
    if (event.type === 'response' && event.command === 'get_state') { file = event.data.sessionFile; settled?.(); }
    if (event.type === 'response' && !event.success) throw new Error('Pi refused: ' + line);
  });
  const ask = (command) => new Promise((done) => { settled = done; pi.stdin.write(JSON.stringify(command) + '\n'); });
  for (let n = 1; n <= turns; n += 1) await ask({ type: 'prompt', message: 'Old question ' + n });
  await ask({ type: 'get_state' });
  pi.stdin.end();
  await new Promise((done) => pi.once('exit', done));
  return file;
}

const sessions = arg('sessions').split(',').map((item) => { const [name, turns] = item.split(':'); return { name, turns: Number(turns ?? 1), cwd: at('work', name) }; });
for (const s of sessions) {
  mkdirSync(s.cwd);
  const file = await talk(s.cwd, s.turns);
  const where = s === sessions[0] ? ['new-session', '-d', '-s', 'parity', '-x', '120', '-y', '40'] : ['new-window', '-d', '-t', 'parity:'];
  tmux(...where, '-n', s.name, '-c', s.cwd, "pi --session '" + file + "'");
  tmux('set-option', '-w', '-t', 'parity:' + s.name, 'automatic-rename', 'off');
  tmux('set-option', '-w', '-t', 'parity:' + s.name, 'allow-rename', 'off');
}

/* ——— the service ——— */

const token = randomBytes(18).toString('base64url');
const binary = ['agentmirrord', 'agentmirrord-linux-amd64'].map((name) => join(runtime, name)).find(existsSync);
const daemon = spawn(binary, ['-listen', '127.0.0.1:' + port, '-token', token, '-state-dir', at('state'), '-upload-dir', at('uploads'), '-list-interval', '1s'], { cwd: root, env, stdio: ['ignore', 'ignore', 'inherit'] });
let ending = false;
function end(code) {
  if (ending) return; ending = true;
  daemon.kill('SIGTERM');
  try { tmux('kill-server'); } catch { /* already gone */ }
  setTimeout(() => { daemon.kill('SIGKILL'); process.exit(code); }, 6000).unref();
  daemon.once('exit', () => process.exit(code));
  if (daemon.exitCode !== null) process.exit(code);
}
daemon.once('exit', (code) => { if (!ending) { console.error('the service ended early: ' + code); end(1); } });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => end(0));
process.stdin.on('end', () => end(0)).resume();
for (let n = 0; ; n += 1) {
  try { if ((await fetch('http://127.0.0.1:' + port + '/pair/whoami')).ok) break; } catch { /* not up yet */ }
  if (n > 100) { console.error('the service did not start'); end(1); break; }
  await sleep(100);
}
console.log('READY ' + JSON.stringify({ token, sha256: sha(readFileSync(binary)), pi: execFileSync('pi', ['--version'], { env, encoding: 'utf8' }).trim(), sessions }));
