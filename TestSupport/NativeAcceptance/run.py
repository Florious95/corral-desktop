#!/usr/bin/env python3
"""Packaged native app -> real isolated agentmirrord -> private tmux PTYs.
AppKit events stay in the app; captures use only its exact WindowServer ID.
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import socket
import subprocess
import tempfile
import threading
import time
import traceback
from functools import lru_cache

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent


def wait_for(fn, timeout=20):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        result = fn()
        if result:
            return result
        time.sleep(.05)
    raise AssertionError('Timed out waiting for condition')


# Antigravity Variant 2 (antigravity-variant-2.svg): the official path in the viewBox 22.5 22.833 134.334 134.334.
AGY_PATH = ('M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125'
            'C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062'
            'C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z')
# Titles the accepted corpus classifies for a Codex process: the Antigravity stand-in's activity moves through the
# real daemon by retitling its pane.
STAND_IN_TITLES = {'working': '⠋ Codex synthetic-frame-1', 'idle': 'Codex CLI', 'unknown': '⠁ Codex synthetic-unknown'}


@lru_cache(maxsize=None)
def agy_reference(pixels):
    """The Variant 2 silhouette rasterised here from the spec path, independently of the app: coverage per pixel, rows
    top to bottom as SVG draws them, 4x4 samples a pixel."""
    numbers = [float(n) for n in re.findall(r'-?[0-9.]+', AGY_PATH)]
    scale = pixels / 134.334
    points = [((numbers[i] - 22.5) * scale, (numbers[i + 1] - 22.833) * scale) for i in range(0, len(numbers), 2)]
    polygon, current = [points[0]], points[0]
    for i in range(1, len(points), 3):
        c1, c2, end = points[i:i + 3]
        for k in range(1, 33):
            t = k / 32; u = 1 - t
            polygon.append(tuple(u ** 3 * current[j] + 3 * u * u * t * c1[j] + 3 * u * t * t * c2[j] + t ** 3 * end[j] for j in (0, 1)))
        current = end
    edges = list(zip(polygon, polygon[1:] + polygon[:1]))
    def inside(x, y):
        crossings = False
        for (x1, y1), (x2, y2) in edges:
            if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / (y2 - y1) + x1: crossings = not crossings
        return crossings
    return [sum(inside(px + (sx + .5) / 4, py + (sy + .5) / 4) for sx in range(4) for sy in range(4)) / 16
            for py in range(pixels) for px in range(pixels)]


def mark_overlap(mark):
    """How closely a drawn mark matches the Variant 2 reference at the same size: intersection over union of covered
    pixels, and the mean coverage difference. At 15-18pt the arch's antialiased rim alone keeps the union near 0.9."""
    drawn, reference = [v / 255 for v in base64.b64decode(mark['mask'])], agy_reference(mark['maskSize'])
    both = sum(1 for a, b in zip(drawn, reference) if a > .5 and b > .5)
    either = sum(1 for a, b in zip(drawn, reference) if a > .5 or b > .5)
    return (both / either if either else 0), sum(abs(a - b) for a, b in zip(drawn, reference)) / len(reference)


def near(hex_a, hex_b, tolerance=2):
    return bool(hex_a and hex_b) and all(abs(int(hex_a[i:i + 2], 16) - int(hex_b[i:i + 2], 16)) <= tolerance for i in (0, 2, 4))


class Run:
    def __init__(self, legacy, case='parity', no_resize=False, server_binary=None, pi_session=None, runtime_root=None, app_binary=None):
        self.legacy = legacy
        self.case = case
        self.no_resize = no_resize
        self.server_binary = server_binary
        self.runtime_root = runtime_root
        self.app_binary = app_binary
        self.suffixes = 'ABCDEFGHIJ' if case.startswith('many-sessions') else 'ABCD'
        if case == 'session-liveness': self.suffixes = [f'S{i:02}' for i in range(50)]
        if case == 'sidebar-pick': self.suffixes = 'ABCDEFG'
        # A real Pi TUI (offline, no extensions) on a private copy of a long session.
        self.pi_session = pi_session
        if case in ('pi-scrollbar-drag', 'mobile-shared-anchor', 'mobile-resize-repro'): self.suffixes = 'ABCDP'
        self.directory = Path(tempfile.mkdtemp(prefix='corral-native-acceptance-', dir='/tmp')).resolve()
        self.nonce = secrets.token_hex(4).upper()
        self.processes = []
        self.command_id = 0
        self.receipts = []
        self.socket = self.directory / ('tmux-'+str(os.getuid())) / 'acceptance'
        self.refs = {}
        self.pty_sampler_stop = None
        self.pty_sampler_thread = None
        self.pty_samples = []
        self.pty_phase = 'startup'

    def start_process(self, args, env, name):
        log = open(self.directory / (name + '.log'), 'wb')
        process = subprocess.Popen(args, env=env, stdout=log, stderr=subprocess.STDOUT)
        self.processes.append(process)
        return process

    def tmux(self, *args):
        return subprocess.check_output(['/opt/homebrew/bin/tmux', '-S', str(self.socket), *args], text=True).strip()

    def start(self):
        runtime = self.runtime_root or ROOT / 'TestSupport/Fixtures/runtime/nodeprobe'
        runtime = runtime.resolve()
        assert runtime.is_dir(), f'private runtime directory is missing: {runtime}'
        self.socket.parent.mkdir(mode=0o700)
        helper = self.directory / 'helpers'
        helper.mkdir()
        adapter = helper / 'tmux-format.py'
        adapter.write_text('''#!/usr/bin/python3
import os, subprocess, sys
args = sys.argv[1:]
scopes = [(args[i], args[i+1]) for i in range(len(args)-1) if args[i] in ('-S', '-L')]
if scopes != [('-S', %r)]: raise SystemExit(64)
if 'list-panes' in args and '-F' in args and '\\x1f' in args[args.index('-F')+1]:
    i = args.index('-F')+1
    args[i] = args[i].replace('\\x1f', '|')
    p = subprocess.run(['/opt/homebrew/bin/tmux', *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    sys.stdout.buffer.write(p.stdout.replace(b'|', b'\\x1f'))
    sys.stderr.buffer.write(p.stderr)
    raise SystemExit(p.returncode)
os.execv('/opt/homebrew/bin/tmux', ['tmux', *args])
''' % str(self.socket))
        wrapper = helper / 'tmux'
        wrapper.write_text('#!/bin/sh\n'
            '[ "$1" = "-S" ] && [ "$2" = '+shlex.quote(str(self.socket))+' ] || exit 64\n'
            'case "$*" in *\'\x1f\'*) exec /usr/bin/python3 '+shlex.quote(str(adapter))+' "$@";; esac\n'
            'exec /opt/homebrew/bin/tmux "$@"\n')
        wrapper.chmod(0o700)
        agent = self.directory / 'codex'
        subprocess.run(['clang', '-D_DARWIN_C_SOURCE', '-Os', str(HERE / 'terminal-fixture.c'), '-o', str(agent)], check=True)
        binaries = {suffix: agent for suffix in self.suffixes}
        if self.case == 'provider-icon':
            # The daemon tells agents apart by the process's own name: the same fixture as Claude and Pi.
            for suffix, name in (('B', 'claude'), ('C', 'pi')):
                binaries[suffix] = self.directory / name
                binaries[suffix].write_bytes(agent.read_bytes())
                binaries[suffix].chmod(0o700)
        for suffix in self.suffixes:
            session = f'ACCEPT-{suffix}-{self.nonce}'
            if suffix == 'P':
                transcript = self.directory / 'pi-session.jsonl'
                transcript.write_bytes(self.pi_session.read_bytes())
                # Pi's fullscreen copy-on-select defaults to the HOST clipboard.
                # Isolate its config as well as Corral's pasteboard: a TUI selection
                # must never run pbcopy or load the operator's resources/credentials.
                pi_config = self.directory / 'pi-config'
                pi_config.mkdir(mode=0o700)
                (pi_config / 'settings.json').write_text(json.dumps({
                    'fullscreenCopyOnSelect': False, 'tuiMode': 'fullscreen',
                    'defaultProjectTrust': 'never', 'cacheWarming': 'off',
                    'enableInstallTelemetry': False, 'enableAnalytics': False}))
                self.tmux('new-session', '-d', '-s', session, '-x', '110', '-y', '32', '-c', str(self.directory),
                          '/usr/bin/env', 'PI_CODING_AGENT_DIR=' + str(pi_config), 'PI_TELEMETRY=0',
                          'PI_SKIP_VERSION_CHECK=1', '/opt/homebrew/bin/pi', '--offline', '--no-extensions', '--no-skills', '--no-prompt-templates',
                          '--no-context-files', '--session', str(transcript), '--session-dir', str(self.directory / 'pi-sessions'))
                self.tmux('set-option', '-t', session, 'status', 'off')
                continue
            self.tmux('new-session', '-d', '-s', session, '-x', '110', '-y', '32', '-c', str(self.directory),
                      str(binaries[suffix]), suffix, self.nonce, str(self.directory / f'input-{suffix}.bin'),
                      ('empty' if suffix == 'F' else 'busy') if self.case == 'many-sessions-stress'
                      else 'busy' if self.case == 'session-liveness' else 'normal')
            self.tmux('set-option', '-t', session, 'status', 'off')
            self.tmux('select-pane', '-t', session, '-T', session)
        self.refs = {name.split('-')[1]: str(self.socket) + "\x1f" + ref for ref, name in
                     (line.split('\t') for line in self.tmux('list-panes', '-a', '-F', '#{pane_id}\t#{session_name}').splitlines())}
        token = secrets.token_hex(32)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        assert port != 9900
        self.daemon_port = port
        env = {k: v for k, v in os.environ.items() if k in ('LANG', 'LC_CTYPE', 'LC_ALL', 'TMPDIR')}
        env.update(PATH=str(helper)+':/usr/bin:/bin:/opt/homebrew/bin',
                   AGENTMIRROR_TOKEN=token, AGENTMIRROR_NODEPROBE_BIN=str(runtime / 'nodeprobe'),
                   NODEPROBE_FIXTURES=str(runtime / 'titles.tsv'), NODEPROBE_PROVIDERS=str(runtime / 'providers.tsv'),
                   AGENTMIRROR_NODEPROBE_PI_EXTENSION=str(runtime / 'nodeprobe-pi-activity.js'),
                   AGENTMIRROR_E2E_DISCOVERY_SOCKET_DIRS=str(self.socket.parent))
        daemon = self.server_binary or ROOT / '.build/native-acceptance-server/agentmirrord'
        assert daemon.resolve().is_relative_to((ROOT / '.build').resolve()), 'only a private test binary copy is accepted'
        server_identity = json.loads(daemon.with_name('build.json').read_text())
        if not self.server_binary:
            assert server_identity['commit'] == 'f664ec3fde8c96b8d326802dfc92020a2ff818a3', 'rebuild the daemon with build-server.py'
        assert hashlib.sha256(daemon.read_bytes()).hexdigest() == server_identity['sha256']
        daemon_process = self.start_process([str(daemon), '-listen', f'127.0.0.1:{port}', '-state-dir', str(self.directory / 'server-state'),
                                            '-upload-dir', str(self.directory / 'uploads')], env, 'daemon')
        def listening():
            assert daemon_process.poll() is None, 'isolated daemon exited; see daemon.log'
            try:
                with socket.create_connection(('127.0.0.1', port), timeout=.1): return True
            except OSError: return False
        wait_for(listening)
        self.daemon_env = env
        proxy_env = dict(env, CORRAL_WEB_PACKAGE=str(self.legacy / 'package.json'),
                         CORRAL_ACCEPTANCE_RUN=str(self.directory), CORRAL_ACCEPTANCE_DAEMON_PORT=str(port))
        if self.case == 'provider-icon':
            # The accepted daemon predates Antigravity, so the wire names session D as Runtime1771 does; its PTY,
            # titles and activity stay the daemon's own.
            proxy_env['CORRAL_ACCEPTANCE_PROVIDER_OVERRIDES'] = json.dumps({self.refs['D']: 'antigravity'})
        self.start_process(['node', str(HERE / 'wire-proxy.mjs')], proxy_env, 'proxy')
        wait_for(lambda: (self.directory / 'proxy-port').exists())
        proxy_port = int((self.directory / 'proxy-port').read_text())
        assert proxy_port != 9900
        app_env = dict(os.environ, CORRAL_NATIVE_ACCEPTANCE_DIRECTORY=str(self.directory), CORRAL_NATIVE_BACKGROUND='1',
                       CORRAL_NATIVE_ENDPOINT=f'ws://127.0.0.1:{proxy_port}/ws', CORRAL_NATIVE_TOKEN=token)
        app_env.pop('CORRAL_NATIVE_NO_RESIZE', None)
        if self.no_resize: app_env['CORRAL_NATIVE_NO_RESIZE'] = '1'
        app = self.app_binary or ROOT / '.build/CorralNativeDev.app/Contents/MacOS/CorralApp'
        app = app.resolve()
        assert app.is_file(), f'candidate app executable is missing: {app}'
        self.app = self.start_process([str(app)], app_env, 'app')
        self.app_env = app_env
        self.app_path = app
        self.identity = {'app': str(app), 'appSHA256': hashlib.sha256(app.read_bytes()).hexdigest(),
                         'baseHEAD': subprocess.check_output(['git','rev-parse','HEAD'], cwd=ROOT, text=True).strip(),
                         'sourceTree': subprocess.check_output(['git','rev-parse','HEAD^{tree}'], cwd=ROOT, text=True).strip(),
                         'worktreeStatus': subprocess.check_output(['git','status','--porcelain'], cwd=ROOT, text=True),
                         'runnerSHA256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                         'server': server_identity, 'daemonPort': port, 'clientPort': proxy_port, 'tmuxSocket': str(self.socket), 'refs': self.refs,
                         'origin': 'appkit-synthetic', 'systemHID': 'NOT-RUN', 'nativeOSDragTracking': 'NOT-RUN',
                         'case': self.case, 'noResize': self.no_resize,
                         'piIsolatedConfig': str(self.directory / 'pi-config') if self.pi_session else None,
                         'piCopyOnSelect': False if self.pi_session else None,
                         'runtimeRoot': str(runtime),
                         'nodeprobeRuntime': {name: hashlib.sha256((runtime / name).read_bytes()).hexdigest()
                                              for name in ('nodeprobe', 'nodeprobe-pi-activity.js', 'titles.tsv', 'providers.tsv')}}
        print(f'RUN_DIR={self.directory}', flush=True)
        wait_for(lambda: self.command('state').get('connected'), 25)
        self.state = wait_for(lambda: self.ready_state(), 25)
        self.ids = {suffix: next(a['id'] for a in self.state['agents'] if a['id'].endswith(ref)) for suffix, ref in self.refs.items()}
        print('APP_CONNECTED', json.dumps(self.state['agents']), flush=True)

    def ready_state(self):
        state = self.command('state')
        return state if len(state['agents']) == len(self.suffixes) and any(self.nonce in '\n'.join(p['rows']) for p in state['panes']) else None

    def command(self, op, **kwargs):
        self.command_id += 1
        data = {'id': self.command_id, 'op': op, **kwargs}
        path = self.directory / 'command.json'
        temporary = self.directory / 'command.tmp'
        temporary.write_text(json.dumps(data))
        temporary.replace(path)
        result_path = self.directory / 'result.json'
        def get():
            assert self.app.poll() is None, 'packaged app exited'
            if not result_path.exists(): return None
            result = json.loads(result_path.read_text())
            return result if result.get('id') == self.command_id else None
        result = wait_for(get, 25)
        self.receipts.append({'command': data, 'reply': result})
        if self.case != 'session-liveness':
            (self.directory / 'commands.json').write_text(json.dumps(self.receipts, ensure_ascii=False, indent=2))
        assert result['ok'], result
        return result['state']

    def capture(self, name, state):
        path = self.directory / (name + '.png')
        subprocess.run(['screencapture', '-l', str(state['windowID']), '-o', '-x', str(path)], check=True)
        return path

    def session_id(self, suffix):
        if hasattr(self, 'ids'): return self.ids[suffix]
        return next(a['id'] for a in self.command('state')['agents'] if a['id'].endswith(self.refs[suffix]))

    def view(self, state, suffix, visible=True):
        return next(p for p in state['panes'] if p['ref'] == self.refs[suffix] and (not visible or not p['hidden']))

    def visible(self, suffix):
        def get():
            state = self.command('state')
            panes = [p for p in state['panes'] if not p['hidden'] and p['ref'] == self.refs[suffix]]
            return state if panes and self.nonce in '\n'.join(panes[0]['rows']) else None
        return wait_for(get)

    def sidebar(self, suffix, **kwargs):
        self.command('sidebar', session=self.session_id(suffix), **kwargs)
        return self.visible(suffix)

    def wire(self):
        return [json.loads(line) for line in (self.directory / 'wire.jsonl').read_text().splitlines()]

    def live_subscriptions(self):
        live = set()
        for event in self.wire():
            if event.get('direction') != 'client-to-daemon': continue
            if event.get('type') == 'subscribe': live.add(event['payload']['ref'])
            elif event.get('type') == 'unsubscribe': live.discard(event['payload']['ref'])
        return live

    def settle_geometry(self, state):
        expected = {p['ref'].split('\x1f')[-1]: (p['cols'], len(p['rows']))
                    for p in state['panes'] if not p['hidden']}
        def matches():
            actual = {ref: (int(cols), int(rows)) for ref, cols, rows in
                      (line.split('\t') for line in self.tmux('list-panes','-a','-F','#{pane_id}\t#{pane_width}\t#{pane_height}').splitlines())}
            return all(actual.get(ref) == size for ref, size in expected.items())
        start = time.monotonic()
        wait_for(matches, 30)
        self.receipts.append({'realPTYGeometry': expected, 'settleSeconds': time.monotonic()-start})

    def output_assertion(self, screenshot, suffix):
        output = subprocess.check_output(['swift', str(HERE / 'recognize.swift'), str(screenshot)], text=True)
        lines = json.loads(output)
        (screenshot.with_suffix('.ocr.json')).write_text(json.dumps(lines, indent=2))
        # Vision can return Cyrillic homoglyphs for these identical Latin glyphs.
        # Session A/B/C/D remain distinct; the stale-A negative control uses this
        # exact same normalization and must still reject the wrong session.
        homographs = str.maketrans({'А':'A','В':'B','С':'C','Е':'E','З':'3','О':'0','Ø':'0','O':'0'})
        matched = any(suffix + '/' + self.nonce in ''.join(line.split()).upper().translate(homographs) for line in lines)
        assert matched, {'expected': suffix + '/' + self.nonce, 'ocr': lines}
        return lines

    def run_suite(self):
        from PIL import Image, ImageChops
        state = self.visible('A')
        host = state['workspace']['tabs'][0]
        first = self.capture('session-A', state)
        self.output_assertion(first, 'A')
        state = self.sidebar('B', jitter=.2)
        assert state['previewUID'] == self.session_id('B')
        assert state['workspace']['tabs'] == [host], 'preview must preserve host root/title/focus'
        second = self.capture('preview-B', state)
        self.output_assertion(second, 'B')
        try:
            self.output_assertion(first, 'B')
        except AssertionError:
            self.receipts.append({'negativeControl': 'A image cannot satisfy B marker', 'result': 'EXPECTED_RED'})
        else: raise AssertionError('session image negative control did not reject stale A')
        assert any(e.get('type') == 'subscribe' and e['payload']['ref'] == self.refs['B'] for e in self.wire())
        pane = self.view(state, 'B')
        assert state['backingScale'] == pane['contentsScale'] == 2
        assert pane['font'] == 'Menlo-Regular' and pane['pointSize'] == 13
        x, y, _, _ = map(round, pane['pixelROI'])
        # Fixed 80-column x 25-row text sample at default Menlo 13pt, 2x. No resampling.
        roi = Image.open(second).crop((x, y, x+1280, y+800))
        roi_path = self.directory / 'retina-text-roi.png'
        roi.save(roi_path)
        verifier = self.legacy / 'scripts/verify_font_sharpness.py'
        sharp = subprocess.run(['python3', str(verifier), str(roi_path)], capture_output=True, text=True)
        (self.directory / 'sharpness.json').write_text(sharp.stdout)
        assert sharp.returncode == 0, sharp.stdout
        # Negative control changes only the captured image, never the pass thresholds.
        blurry = self.directory / 'retina-negative-1x.png'
        roi.resize((640,400), Image.Resampling.BILINEAR).resize((1280,800), Image.Resampling.BILINEAR).save(blurry)
        red = subprocess.run(['python3', str(verifier), str(blurry)], capture_output=True, text=True)
        (self.directory / 'sharpness-negative.json').write_text(red.stdout)
        assert red.returncode == 1, '1x interpolated capture must fail the unchanged sharpness gate'
        print('PASS preview A->B WindowServer/OCR, Retina, negative controls', flush=True)
        self.command('exit-preview')
        state = self.visible('A')
        assert state['workspace']['tabs'] == [host] and not state['previewUID']
        state = self.sidebar('B', count=2)
        assert len(state['workspace']['tabs']) == 2 and not state['previewUID']
        assert all(not tab['pinned'] for tab in state['workspace']['tabs'])
        self.command('new-tab')
        state = self.sidebar('C')
        assert len(state['workspace']['tabs']) == 3 and not state['previewUID']
        before_tab_count = len(state['workspace']['tabs'])
        state = self.command('key', text='t', code=17, modifiers=1<<20)
        assert len(state['workspace']['tabs']) == before_tab_count+1, 'Cmd+T creates a blank persistent Tab'
        state = self.sidebar('D')
        assert not state['previewUID']
        identities = {p['ref']:p['viewIdentity'] for p in state['panes']}
        before = [e for e in self.wire() if e.get('type') in ('subscribe','unsubscribe','resize')]
        for suffix in 'ABCDBA':
            state = self.sidebar(suffix)
            assert self.view(state, suffix)['viewIdentity'] == identities[self.refs[suffix]]
            assert not state['previewUID']
        for suffix in 'DCBA':
            tab = next(t for t in state['workspace']['tabs'] if t['activeUid'].endswith(self.refs[suffix]))
            self.command('tab', tab=tab['id'])
            state = self.visible(suffix)
            assert state['workspace']['activeTabId'] == tab['id']
            assert self.view(state, suffix)['viewIdentity'] == identities[self.refs[suffix]]
        after = [e for e in self.wire() if e.get('type') in ('subscribe','unsubscribe','resize')]
        assert before == after, 'warm switches must not re-subscribe/unsubscribe/resize'
        print('PASS permanent Tabs, +, Cmd+T, retained views and warm-switch wire silence', flush=True)
        for zone in ('top', 'bottom', 'left', 'right', 'center'):
            state = self.sidebar('A')
            self.settle_geometry(state)
            unhighlighted = self.capture('before-zone-'+zone, state)
            stage_x, stage_y, _, _ = self.view(state, 'A')['pixelROI']
            width, height = state['stageSize']
            x,y = {'top':(width/2,10), 'bottom':(width/2,height-10), 'left':(10,height/2),
                   'right':(width-10,height/2), 'center':(width/2,height/2)}[zone]
            sid = self.session_id('B')
            state = self.command('hover', session=sid, x=x, y=y)
            assert state['dropVisible'] and state['dropZone'] == zone
            predicted = state['dropFrame']
            highlighted = self.capture('zone-'+zone, state)
            px, py, pw, ph = predicted
            box = tuple(round(v) for v in (stage_x+2*(px+8),stage_y+2*(py+8),stage_x+2*(px+pw-8),stage_y+2*(py+ph-8)))
            difference = ImageChops.difference(Image.open(unhighlighted).convert('RGB').crop(box),
                                              Image.open(highlighted).convert('RGB').crop(box)).getchannel('B')
            changed = sum(difference.histogram()[4:]) / (difference.width*difference.height)
            assert changed > .5, (zone, 'WindowServer capture must contain the visible highlight', changed)
            self.receipts.append({'zone':zone, 'highlightChangedPixelFraction':changed})
            self.command('drop', session=sid, x=x, y=y)
            state = self.visible('B')
            actual = next(p['frame'] for p in state['projection'] if p['id'] == sid)
            assert actual == predicted, (zone, predicted, actual)
            assert len(state['projection']) == (1 if zone == 'center' else 2)
            assert all(p['frame'][2] >= 120 and p['frame'][3] >= 60 for p in state['projection'])
            self.settle_geometry(state)
            screenshot = self.capture('split-'+zone, state)
            self.output_assertion(screenshot, 'B')
            if zone != 'center': self.output_assertion(screenshot, 'A')
            if zone != 'center': self.command('close-pane', session=sid)
            else: self.command('drop', session=self.session_id('A'), x=width/2, y=height/2)
        state = self.visible('A')
        width,height=state['stageSize']
        self.command('drop', session=self.session_id('B'), x=width-10,y=height/2)
        state = self.visible('B')
        before_width = state['projection'][0]['frame'][2]
        state = self.command('splitter', path='root', delta=90)
        assert state['projection'][0]['frame'][2] == before_width+90
        self.settle_geometry(state)
        print('PASS all five AppKit destination zones, exact projected layout, minimum sizes and splitter', flush=True)
        state = self.command('terminal-click', ref=self.refs['A'])
        assert self.view(state,'A')['focused']
        self.input_checks('A')
        self.command('key', text='MOUSE-ON', code=0)
        wait_for(lambda: b'MOUSE-ON' in (self.directory/'input-A.bin').read_bytes())
        wait_for(lambda: self.view(self.command('state'),'A')['mouseMode'] != 'off')
        self.command('terminal-click', ref=self.refs['B'])
        before = (self.directory/'input-A.bin').read_bytes()
        self.command('terminal-click', ref=self.refs['A'])
        wait_for(lambda: re.fullmatch(rb'\x1b\[<0;(\d+);(\d+)M\x1b\[<0;\1;\2m',
                                     (self.directory/'input-A.bin').read_bytes()[len(before):]))
        print('PASS focused first click reaches SGR 1006 PTY press and release', flush=True)
        before = (self.directory/'input-A.bin').read_bytes()
        self.command('scroll', ref=self.refs['A'], delta=.5)
        assert (self.directory/'input-A.bin').read_bytes() == before, 'sub-cell precise scrolling accumulates without jumping a line'
        self.command('scroll', ref=self.refs['A'], delta=15.5)
        wait_for(lambda: b'\x1b[<64;' in (self.directory/'input-A.bin').read_bytes()[len(before):])
        wheel = (self.directory/'input-A.bin').read_bytes()[len(before):]
        assert wheel.count(b'\x1b[<64;') == 1, repr(wheel)
        print('PASS hit-tested scroll handler: precise accumulation and one SGR wheel step (OS dispatch NOT-RUN)', flush=True)
        self.tmux('send-keys','-t',self.refs['C'].split('\x1f')[-1],'-l','BACKGROUND-ORDER-1')
        self.tmux('send-keys','-t',self.refs['C'].split('\x1f')[-1],'-l','BACKGROUND-ORDER-2')
        self.sidebar('C')
        def background_delivered():
            text='\n'.join(self.view(self.command('state'),'C')['rows'])
            return 'BACKGROUND-ORDER-1'.encode().hex() in text and 'BACKGROUND-ORDER-2'.encode().hex() in text
        wait_for(background_delivered)
        print('PASS hidden Tab continues consuming ordered real PTY output', flush=True)
        summary = {'status':'PASS_APP_LOCAL', 'identity':self.identity, 'sharpness':json.loads(sharp.stdout),
                   'limitations':['OS NSDraggingSession tracking, system IME activation and OS wheel dispatch require a dedicated GUI environment'],
                   'commands':len(self.receipts)}
        (self.directory/'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2))

    def run_many_sessions(self):
        identities = {}
        for gesture, order in [('preview', self.suffixes), ('permanent', self.suffixes), ('return', self.suffixes[::-1])]:
            for index, suffix in enumerate(order, 1):
                try:
                    if gesture == 'preview' and suffix == 'F' and self.case == 'many-sessions-stress':
                        self.command('sidebar', session=self.session_id(suffix))
                        state = self.command('state')
                        pane = self.view(state, suffix)
                        assert not ''.join(pane['rows']).strip(), 'sixth PTY must start genuinely empty'
                        assert pane['focused'] and pane['frame'][2] > 120 and pane['frame'][3] > 60
                        self.capture('sixth-empty-before-input', state)
                        self.command('key', text='x', plain='x', code=7)
                        wait_for(lambda: (self.directory/'input-F.bin').read_bytes() == b'x')
                    state = self.sidebar(suffix, count=2 if gesture == 'permanent' else 1)
                except Exception:
                    self.capture(f'{gesture}-{index}-{suffix}-failure', self.command('state'))
                    raise
                pane = self.view(state, suffix)
                if gesture != 'preview' and suffix in identities:
                    assert pane['viewIdentity'] == identities[suffix], 'switching must retain the terminal view'
                if gesture == 'permanent': identities[suffix] = pane['viewIdentity']
                if self.case == 'many-sessions-stress' and suffix != 'F':
                    previous = max(map(int, re.findall(r'LIVE-(\d+)', '\n'.join(pane['rows']))))
                    def advanced():
                        current = self.command('state')
                        values = re.findall(r'LIVE-(\d+)', '\n'.join(self.view(current, suffix)['rows']))
                        return current if values and max(map(int, values)) > previous else None
                    state = wait_for(advanced)
                else:
                    marker = f'{gesture}-{suffix}'
                    self.command('key', text=marker, code=0)
                    def echoed():
                        current = self.command('state')
                        return current if marker.encode().hex() in ''.join(self.view(current, suffix)['rows']) else None
                    state = wait_for(echoed)
                screenshot = self.capture(f'{gesture}-{index}-{suffix}', state)
                self.output_assertion(screenshot, suffix)
                if not self.no_resize: self.settle_geometry(state)
                if gesture == 'preview':
                    expected = {self.refs['A'], self.refs[suffix]}
                    live = self.live_subscriptions()
                    assert set(state['subscribed']) == live == expected, ('departed previews must release their subscriptions', suffix, live, expected)
                print(f'PASS {gesture} {index}/10 {suffix}: real PTY -> WindowServer OCR', flush=True)
            if gesture == 'preview' and self.case == 'many-sessions-stress':
                order = 'BCDEFGHIJABCDEFGHIF' * 3
                self.command('sidebar-sequence', sessions=[self.session_id(s) for s in order])
                state = self.visible('F')
                self.output_assertion(self.capture('rapid-preview-final-F', state), 'F')
                assert set(state['subscribed']) == self.live_subscriptions() == {self.refs['A'], self.refs['F']}
                assert len(state['panes']) == 2, 'abandoned preview viewports must be released'
                print('PASS 54 rapid previews under sustained PTY output; empty/idle sixth remains interactive', flush=True)
        assert len(identities) == 10 and len(state['subscribed']) == 10
        assert len(state['workspace']['tabs']) == 10
        self.write_case_summary()

    def run_session_liveness(self):
        latencies = []
        send_latencies = []
        identities = {}
        host = self.suffixes[0]

        def verify(suffix, label):
            state = self.visible(suffix)
            pane = self.view(state, suffix)
            assert state['connected'] and not state['lastError'], state['lastError']
            assert pane['focused'] and pane['hitTestMatches'], 'visible terminal must own focus and hit testing'
            assert len([p for p in state['panes'] if not p['hidden']]) == 1, 'exactly one preview surface'
            before_live = max(map(int, re.findall(r'LIVE-(\d+)', '\n'.join(pane['rows']))))
            path = self.directory / f'input-{suffix}.bin'
            baseline = path.read_bytes()
            marker = f'{label}-{suffix}'.encode()
            ack = state['inputAckSequence']
            state = self.command('key', text=marker.decode(), code=0)
            dispatched = state['lastKeyDispatchTime']
            wait_for(lambda: path.read_bytes() == baseline + marker, 3)
            timing = [json.loads(line) for line in path.with_suffix('.bin.timing.jsonl').read_text().splitlines()]
            received = next(e['at'] for e in timing if e['offset'] + e['length'] >= len(baseline) + len(marker))
            latency = (received - dispatched) * 1000
            latencies.append(latency)
            assert latency >= 0, ('invalid timing receipt', suffix, latency)
            # "Key sent" ends at the observed WebSocket write. The frozen Core
            # subsequently runs tmux commands; retain its separate PTY latency.
            written = next(e['at'] for e in reversed(self.wire()) if e.get('type') == 'input' and
                           e['payload']['ref'] == self.refs[suffix] and base64.b64decode(e['payload']['bytes']) == marker)
            send_latency = max(0, written - dispatched * 1000)  # proxy clock has 1 ms resolution
            send_latencies.append(send_latency)
            assert send_latency < 100, ('native key-to-socket deadline (ms)', suffix, send_latency)

            def advanced():
                current = self.command('state')
                assert current['connected'], current['lastError']
                numbers = re.findall(r'LIVE-(\d+)', '\n'.join(self.view(current, suffix)['rows']))
                return current if numbers and max(map(int, numbers)) > before_live and current['inputAckSequence'] > ack and current['inputAckSucceeded'] else None

            state = wait_for(advanced, 5)
            screenshot = self.capture(label+'-'+suffix, state)
            self.output_assertion(screenshot, suffix)
            return state

        for suffix in self.suffixes:
            self.command('sidebar', session=self.ids[suffix])
            state = verify(suffix, 'preview')
            expected = {self.refs[host], self.refs[suffix]}
            assert set(state['subscribed']) == self.live_subscriptions() == expected
            assert len(state['panes']) == len(expected), 'departed previews must release their physical views'
            print(f'PASS preview {suffix}: live output, focus/hit-test, key-to-PTY {latencies[-1]:.2f} ms', flush=True)
        for iteration in range(3):
            order = self.suffixes[::-1] if iteration % 2 == 0 else self.suffixes
            switched = self.command('sidebar-sequence', sessions=[self.ids[s] for s in order])
            assert len(switched['switchSamples']) == 50
            assert all(s['requested'] == s['visible'] and s['milliseconds'] < 100 for s in switched['switchSamples']), 'every local click must advance the stage within 100 ms'
            state = verify(order[-1], f'rapid-{iteration}')
            assert len(state['panes']) == len({host, order[-1]})
            assert set(state['subscribed']) == self.live_subscriptions() == {self.refs[host], self.refs[order[-1]]}
        for suffix in self.suffixes:
            self.command('sidebar', session=self.ids[suffix], count=2)
            state = verify(suffix, 'permanent')
            identities[suffix] = self.view(state, suffix)['viewIdentity']
            print(f'PASS permanent {suffix}: live output and key-to-PTY {latencies[-1]:.2f} ms', flush=True)
        assert len(state['workspace']['tabs']) == len(state['panes']) == len(state['subscribed']) == 50
        for iteration in range(3):
            order = self.suffixes[::-1] if iteration % 2 == 0 else self.suffixes
            switched = self.command('sidebar-sequence', sessions=[self.ids[s] for s in order])
            assert len(switched['switchSamples']) == 50
            assert all(s['requested'] == s['visible'] and s['milliseconds'] < 100 for s in switched['switchSamples'])
            state = verify(order[-1], f'warm-{iteration}')
            assert all(self.view(state, s, visible=False)['viewIdentity'] == identities[s] for s in self.suffixes)
        self.input_checks(self.suffixes[0])
        (self.directory/'latency.json').write_text(json.dumps({'samples':latencies, 'maximumMs':max(latencies),
            'p95Ms': sorted(latencies)[int(len(latencies)*.95)], 'boundary':'AppKit key dispatch -> read(STDIN_FILENO)',
            'nativeKeyToSocketMs': send_latencies, 'nativeKeyToSocketMaxMs': max(send_latencies),
            'deliveryDeadlineSeconds': 3, 'nativeSendDeadlineMs': 100}, indent=2))
        self.write_case_summary()

    def run_mouse_drag_backlog(self, seconds=5, rate=120):
        """Pi's TUI mode: a held drag becomes SGR motion reports. Hand stops -> PTY stops."""
        self.visible('A')
        state = self.command('terminal-click', ref=self.refs['A'])
        assert self.view(state, 'A')['focused']
        path = self.directory / 'input-A.bin'
        self.command('key', text='MOUSE-ANY', code=0)
        wait_for(lambda: b'MOUSE-ANY' in path.read_bytes())
        wait_for(lambda: self.view(self.command('state'), 'A')['mouseMode'] == 'anyEvent')
        time.sleep(1)
        before = len(path.read_bytes())
        wire_before = len(self.wire())
        drag = self.command('terminal-drag', ref=self.refs['A'], seconds=seconds, rate=rate,
                            path=[.05, .1, .9, .85])['lastDrag']
        timing_path = path.with_suffix('.bin.timing.jsonl')
        def settled():
            entries = [json.loads(line) for line in timing_path.read_text().splitlines()]
            last = max((e['at'] for e in entries if e['offset'] + e['length'] > before), default=0)
            return last if last and time.time() - last > 3 else None
        last_receipt = wait_for(settled, 180)
        reports = re.findall(rb'\x1b\[<(\d+);(\d+);(\d+)([Mm])', path.read_bytes()[before:])
        motions = [r for r in reports if int(r[0]) & 32 and not int(r[0]) & 64]
        assert reports and reports[0][3] == b'M' and not int(reports[0][0]) & 32, 'the press must arrive first'
        assert reports[-1][3] == b'm', 'the release must arrive last'
        inputs = [e for e in self.wire()[wire_before:] if e.get('direction') == 'client-to-daemon' and e.get('type') == 'input']
        summary = {'dragEvents': drag['events'], 'dragSeconds': drag['releasedWall'] - drag['startedWall'],
                   'motionReportsAtPTY': len(motions), 'inputMessages': len(inputs),
                   'releaseTailMilliseconds': round((last_receipt - drag['releasedWall']) * 1000, 1),
                   'finalMotionCell': [int(v) for v in motions[-1][1:3]] if motions else None,
                   'releaseCell': [int(v) for v in reports[-1][1:3]]}
        self.receipts.append({'mouseDragBacklog': summary})
        (self.directory / 'mouse-drag-backlog.json').write_text(json.dumps(summary, indent=2))
        print('MOUSE_DRAG_BACKLOG', json.dumps(summary), flush=True)
        assert summary['finalMotionCell'] == summary['releaseCell'], 'the latest pointer position must reach the PTY'
        assert summary['releaseTailMilliseconds'] <= 500, ('RED: input kept replaying after the hand stopped', summary)
        print('PASS mouse drag: latest position delivered, PTY quiet within 500 ms of release', flush=True)

    def run_pi_scrollbar_drag(self, seconds=10, rate=120, cycles=5):
        """User benchmark: shake a long Pi transcript's scrollbar at full amplitude for 10 s."""
        self.command('sidebar', session=self.session_id('P'), count=2)
        def pi_pane():
            pane = next((p for p in self.command('state')['panes'] if p['ref'] == self.refs['P'] and not p['hidden']), None)
            return pane if pane and pane['mouseMode'] != 'off' else None
        if not wait_for(pi_pane, 30)['focused']: self.command('terminal-click', ref=self.refs['P'], x=60, y=200)
        assert pi_pane()['focused']
        time.sleep(4)
        wire_before = len(self.wire())
        # Pi shows its auto-hiding scrollbar on scroll activity; grab it right away in the last column.
        self.command('scroll', ref=self.refs['P'], delta=40, precise=True)
        drag = self.command('terminal-drag', ref=self.refs['P'], seconds=seconds, rate=rate, cycles=cycles,
                            column=-1, path=[1, .03, 1, .78])['lastDrag']
        ref = self.refs['P']
        def settled():
            events = self.wire()[wire_before:]
            acks = [e['at'] for e in events if e.get('type') == 'input_ack']
            return events if acks and time.time() * 1000 - acks[-1] > 3000 else None
        events = wait_for(settled, 240)
        released = drag['releasedWall'] * 1000
        inputs = [e for e in events if e.get('direction') == 'client-to-daemon' and e.get('type') == 'input']
        acks = [e['at'] for e in events if e.get('type') == 'input_ack']
        frames = [e['at'] for e in events if e.get('binary') and e.get('ref') == ref and e.get('kind') == 2]
        # The visible motion ends at the first 1.5 s pause; a later lone repaint (scrollbar auto-hide) is not motion.
        render_tail, previous = 0, released
        for at in frames:
            if at <= released: continue
            if at - previous > 1500: break
            render_tail, previous = at - released, at
        histogram = [sum(1 for at in frames if released + i * 1000 < at <= released + (i + 1) * 1000) for i in range(40)]
        summary = {'dragEvents': drag['events'], 'dragSeconds': round(drag['releasedWall'] - drag['startedWall'], 2),
                   'inputMessages': len(inputs), 'framesDuringDrag': sum(1 for at in frames if at <= released),
                   'injectionTailMilliseconds': round(acks[-1] - released, 1),
                   'renderTailMilliseconds': round(render_tail, 1), 'framesPerSecondAfterRelease': histogram}
        (self.directory / 'pi-session.jsonl').unlink()
        self.receipts.append({'piScrollbarDrag': summary})
        (self.directory / 'pi-scrollbar-drag.json').write_text(json.dumps(summary, indent=2))
        print('PI_SCROLLBAR_DRAG', json.dumps(summary), flush=True)
        assert summary['framesDuringDrag'] > 20, 'the drag must actually move the Pi transcript'
        assert summary['injectionTailMilliseconds'] <= 500, ('RED: stale drag input kept reaching Pi', summary)
        assert summary['renderTailMilliseconds'] <= 2000, ('RED: Pi kept moving after the hand stopped', summary)
        print('PASS Pi scrollbar: input and transcript stop with the hand', flush=True)

    def pane_size(self, suffix):
        ref = self.refs[suffix].split('\x1f')[-1]
        sizes = dict((line.split('\t')[0], tuple(map(int, line.split('\t')[1:]))) for line in
                     self.tmux('list-panes', '-a', '-F', '#{pane_id}\t#{pane_width}\t#{pane_height}').splitlines())
        return sizes[ref]

    def start_pty_sampler(self):
        self.pty_sampler_stop = threading.Event()
        def sample():
            while not self.pty_sampler_stop.is_set():
                try:
                    grid = list(self.pane_size('P'))
                    self.pty_samples.append({'at': int(time.time() * 1000), 'phase': self.pty_phase, 'grid': grid})
                except (OSError, subprocess.SubprocessError, KeyError):
                    pass
                self.pty_sampler_stop.wait(.02)
        self.pty_sampler_thread = threading.Thread(target=sample, name='private-pty-sampler', daemon=True)
        self.pty_sampler_thread.start()

    def stop_pty_sampler(self):
        if self.pty_sampler_stop:
            self.pty_sampler_stop.set()
        if self.pty_sampler_thread:
            self.pty_sampler_thread.join(timeout=2)
        self.pty_sampler_stop = None
        self.pty_sampler_thread = None

    def run_mobile_shared_anchor(self, phone=(46, 44)):
        """A phone shares Pi: the desktop keeps the phone's PTY grid, hung from the pane's bottom-left."""
        from PIL import Image
        self.command('sidebar', session=self.session_id('P'), count=2)
        def pi_pane(state=None):
            state = state or self.command('state')
            pane = next((p for p in state['panes'] if p['ref'] == self.refs['P'] and not p['hidden']), None)
            return pane if pane and pane['mouseMode'] != 'off' else None
        wait_for(pi_pane, 30)
        desktop = pi_pane()
        wait_for(lambda: self.pane_size('P') == (desktop['cols'], len(desktop['rows'])), 15)
        wire_before = len(self.wire())
        mobile_log = self.directory / 'mobile.jsonl'
        mobile = self.start_process(['node', str(HERE / 'mobile-client.mjs'), str(self.daemon_port), self.refs['P'],
                                     str(phone[0]), str(phone[1]), str(mobile_log)],
                                    dict(self.daemon_env, CORRAL_WEB_PACKAGE=str(self.legacy / 'package.json')), 'mobile')
        wait_for(lambda: self.pane_size('P') == phone, 15)
        summary = {'phone': phone, 'desktopGridBefore': [desktop['cols'], len(desktop['rows'])], 'checks': []}
        def check(name, window):
            self.command('resize-window', width=window[0], height=window[1])
            time.sleep(3)
            state = self.command('state')
            view = pi_pane(state)
            pane = next(p for p in state['projectionWindow'] if p['id'] == self.session_id('P'))['frame']
            frame = view['frame']
            tmux_last = self.tmux('capture-pane', '-p', '-t', self.refs['P'].split('\x1f')[-1]).rstrip('\n').split('\n')[-1].rstrip()
            shot = self.capture('anchor-' + name, state)
            result = {'name': name, 'window': window, 'ptyGrid': list(self.pane_size('P')),
                      'localGrid': [view['cols'], len(view['rows'])], 'viewFrame': frame, 'paneFrame': pane,
                      'leftAligned': abs(frame[0] - pane[0]) < .5, 'bottomAligned': abs(frame[1] - pane[1]) < .5,
                      'overflowsTop': frame[1] + frame[3] > pane[1] + pane[3] + .5,
                      'lastRowMatchesPTY': view['rows'][-1].rstrip() == tmux_last, 'hitTestMatches': view['hitTestMatches'],
                      'screenshot': shot.name}
            # The pane's bottom three rows, exactly as WindowServer shows them, must hold the PTY's last line.
            scale = state['backingScale']
            top = state['windowFrame'][3] - pane[1]
            cell = frame[3] / max(1, len(view['rows']))
            strip = Image.open(shot).crop((round(pane[0] * scale), round((top - 3 * cell) * scale),
                                           round((pane[0] + pane[2]) * scale), round(top * scale)))
            strip_path = self.directory / ('anchor-' + name + '-bottom.png')
            strip.save(strip_path)
            ocr = json.loads(subprocess.check_output(['swift', str(HERE / 'recognize.swift'), str(strip_path)], text=True))
            words = [w for w in re.findall(r'[A-Za-z0-9.]{4,}', tmux_last)]
            result['bottomStripOCR'] = ocr
            result['bottomStripHasPTYLastLine'] = bool(words) and any(w in ''.join(ocr).replace(' ', '') for w in words)
            summary['checks'].append(result)
        check('wide', (1400, 860))
        check('short', (1000, 420))
        marker = 'ANCHOR' + self.nonce
        self.command('key', text=marker, code=0)
        typed = wait_for(lambda: marker in self.tmux('capture-pane', '-p', '-t', self.refs['P'].split('\x1f')[-1]), 10)
        summary['typedReachedPTY'] = bool(typed)
        summary['typedVisibleOnDesktop'] = any(marker in row for row in pi_pane()['rows'])
        summary['desktopResizesWhilePhonePresent'] = [e['payload'] for e in self.wire()[wire_before:]
            if e.get('direction') == 'client-to-daemon' and e.get('type') == 'resize']
        mobile.terminate(); mobile.wait(timeout=5)
        self.command('resize-window', width=1400, height=860)
        def taken_over():
            view = pi_pane()
            grid = (view['cols'], len(view['rows']))
            return grid if grid != phone and self.pane_size('P') == grid else None
        try: summary['takeoverGrid'] = list(wait_for(taken_over, 15))
        except AssertionError: summary['takeoverGrid'] = None
        (self.directory / 'pi-session.jsonl').unlink()
        self.receipts.append({'mobileSharedAnchor': summary})
        (self.directory / 'mobile-shared-anchor.json').write_text(json.dumps(summary, indent=2, ensure_ascii=False))
        print('MOBILE_SHARED_ANCHOR', json.dumps({k: v for k, v in summary.items() if k != 'checks'}, ensure_ascii=False), flush=True)
        for c in summary['checks']:
            print('ANCHOR_CHECK', json.dumps({k: v for k, v in c.items() if k != 'bottomStripOCR'}), flush=True)
        failures = [name for name, ok in [
            ('no desktop resize while the phone is attached', not summary['desktopResizesWhilePhonePresent']),
            ('phone keeps its PTY grid', all(c['ptyGrid'] == list(phone) for c in summary['checks'])),
            ('desktop keeps the remote grid locally', all(c['localGrid'] == list(phone) for c in summary['checks'])),
            ('bottom-left anchored', all(c['leftAligned'] and c['bottomAligned'] for c in summary['checks'])),
            ('short pane clips the top', summary['checks'][1]['overflowsTop']),
            ('bottom row is the PTY bottom row', all(c['lastRowMatchesPTY'] for c in summary['checks'])),
            ('WindowServer bottom strip shows the PTY last line', all(c['bottomStripHasPTYLastLine'] for c in summary['checks'])),
            ('input still reaches the PTY', summary['typedReachedPTY'] and summary['typedVisibleOnDesktop']),
            ('desktop takes over after the phone leaves', summary['takeoverGrid'] is not None)] if not ok]
        assert not failures, ('RED', failures)
        print('PASS mobile-shared anchor: remote grid kept, bottom-left anchored, top clipped, input live, takeover', flush=True)

    def run_mobile_resize_repro(self):
        """Red gate: mobile owns P while desktop opens, resizes, switches and reconnects."""
        phone_one = (46, 44)
        phone_two = (80, 24)
        p_ref = self.refs['P']
        p_id = self.session_id('P')
        a_id = self.session_id('A')
        records = []
        wire_cursor = 0
        mobile_logs = []
        self.start_pty_sampler()

        def wire_since():
            nonlocal wire_cursor
            events = self.wire()[wire_cursor:]
            wire_cursor += len(events)
            return events

        def start_mobile(phone, label):
            log = self.directory / (label + '.jsonl')
            mobile = self.start_process(
                ['node', str(HERE / 'mobile-client.mjs'), str(self.daemon_port), p_ref,
                 str(phone[0]), str(phone[1]), str(log)],
                dict(self.daemon_env, CORRAL_WEB_PACKAGE=str(self.legacy / 'package.json')),
                label)
            mobile_logs.append({'label': label, 'phone': list(phone), 'log': log.name})
            return mobile

        def capture_checkpoint(label, expected_phone=None):
            state = self.command('state')
            pty = list(self.pane_size('P'))
            p_view = next((p for p in state['panes'] if p['ref'] == p_ref and not p['hidden']), None)
            desktop_resizes = [e for e in wire_since()
                               if e.get('direction') == 'client-to-daemon' and e.get('type') == 'resize']
            shot = self.capture('mobile-resize-' + label, state)
            records.append({
                'label': label,
                'at': int(time.time() * 1000),
                'ptyGrid': pty,
                'expectedMobileGrid': list(expected_phone) if expected_phone else None,
                'pViewGrid': [p_view['cols'], len(p_view['rows'])] if p_view else None,
                'visibleRefs': [p['ref'] for p in state['panes'] if not p['hidden']],
                'activeTab': state['workspace'].get('activeTabId'),
                'desktopResizeFrames': desktop_resizes,
                'screenshot': shot.name,
            })

        # Phone first: P must be at the phone grid before desktop ever opens P.
        self.pty_phase = 'mobile-one-online'
        mobile_one = start_mobile(phone_one, 'mobile-online-one')
        wait_for(lambda: self.pane_size('P') == phone_one, 20)
        capture_checkpoint('mobile-online-before-desktop', phone_one)

        # Desktop initial subscribe, activation and window resizes while phone is online.
        self.pty_phase = 'desktop-open-after-mobile'
        self.command('sidebar', session=p_id, count=2)
        wait_for(lambda: self.view(self.command('state'), 'P')['ref'] == p_ref, 15)
        time.sleep(1)
        capture_checkpoint('desktop-opens-after-mobile', phone_one)
        self.pty_phase = 'desktop-activates-a-mobile-one'
        self.command('sidebar', session=a_id, count=2)
        time.sleep(.5)
        capture_checkpoint('desktop-activates-a-mobile-p', phone_one)
        for label, size in [('wide', (1400, 860)), ('short', (1000, 420)), ('narrow', (800, 380))]:
            self.pty_phase = 'desktop-resize-mobile-one-' + label
            self.command('resize-window', width=size[0], height=size[1])
            time.sleep(1.5)
            capture_checkpoint('mobile-one-' + label, phone_one)
        self.pty_phase = 'desktop-reactivates-p-mobile-one'
        self.command('sidebar', session=p_id, count=2)
        time.sleep(.8)
        capture_checkpoint('desktop-reactivates-p-mobile-one', phone_one)

        # Restart only this private desktop process with the phone still connected.
        self.pty_phase = 'desktop-app-reconnect-mobile-one'
        self.app.terminate()
        self.app.wait(timeout=5)
        self.app = self.start_process([str(self.app_path)], self.app_env, 'app-reconnect')
        wait_for(lambda: self.command('state').get('connected'), 25)
        time.sleep(1)
        capture_checkpoint('desktop-reconnected-mobile-one', phone_one)
        self.pty_phase = 'desktop-reconnected-activates-a-mobile-one'
        self.command('sidebar', session=a_id, count=2)
        self.pty_phase = 'desktop-reconnected-resize-mobile-one'
        time.sleep(.5)
        self.command('resize-window', width=1200, height=640)
        time.sleep(1.5)
        capture_checkpoint('desktop-reconnected-activates-a-mobile-one', phone_one)
        self.pty_phase = 'desktop-reconnected-reactivates-p-mobile-one'
        self.command('sidebar', session=p_id, count=2)
        time.sleep(.8)
        capture_checkpoint('desktop-reconnected-reactivates-p-mobile-one', phone_one)

        # Mobile reconnect with a changed phone grid, then repeat desktop actions.
        self.pty_phase = 'mobile-one-disconnect'
        mobile_one.terminate()
        mobile_one.wait(timeout=5)
        time.sleep(1.5)
        capture_checkpoint('mobile-disconnected', None)
        self.pty_phase = 'desktop-resize-without-mobile'
        self.command('resize-window', width=1400, height=860)
        time.sleep(1.5)
        capture_checkpoint('desktop-resizes-without-mobile', None)
        self.pty_phase = 'mobile-two-reconnect'
        mobile_two = start_mobile(phone_two, 'mobile-online-two')
        wait_for(lambda: self.pane_size('P') == phone_two, 20)
        capture_checkpoint('mobile-two-reconnected-before-desktop', phone_two)
        self.pty_phase = 'desktop-activates-a-mobile-two'
        self.command('sidebar', session=a_id, count=2)
        time.sleep(.5)
        capture_checkpoint('desktop-activates-a-mobile-two', phone_two)
        for label, size in [('mobile-two-short', (1000, 420)), ('mobile-two-wide', (1400, 860))]:
            self.pty_phase = 'desktop-resize-' + label
            self.command('resize-window', width=size[0], height=size[1])
            time.sleep(1.5)
            capture_checkpoint(label, phone_two)
        self.pty_phase = 'desktop-reactivates-p-mobile-two'
        self.command('sidebar', session=p_id, count=2)
        time.sleep(.8)
        capture_checkpoint('desktop-reactivates-p-mobile-two', phone_two)
        self.pty_phase = 'mobile-two-disconnect'
        mobile_two.terminate()
        mobile_two.wait(timeout=5)
        time.sleep(1.5)
        self.pty_phase = 'desktop-final-resize-without-mobile'
        self.command('resize-window', width=1400, height=860)
        time.sleep(1.5)
        capture_checkpoint('mobile-two-disconnected-final', None)

        all_wire = self.wire()
        all_resizes = [e for e in all_wire if e.get('direction') == 'client-to-daemon' and e.get('type') == 'resize']
        mobile_events = []
        for item in mobile_logs:
            path = self.directory / item['log']
            events = [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
            item['eventTypes'] = [e.get('type') for e in events]
            item['events'] = events
            mobile_events.extend(events)
        transitions = []
        last = None
        for sample in self.pty_samples:
            key = tuple(sample['grid'])
            if key != last:
                transitions.append(sample)
                last = key
        self.stop_pty_sampler()
        summary = {
            'phoneGrids': [list(phone_one), list(phone_two)],
            'checkpoints': records,
            'desktopResizeFrames': all_resizes,
            'mobileLogs': mobile_logs,
            'mobileEventTypes': [e.get('type') for e in mobile_events],
            'appReconnect': True,
            'ptyGridTransitions': transitions,
            'destructiveResizeEvidence': [
                {'label': r['label'], 'expected': r['expectedMobileGrid'], 'actualPTY': r['ptyGrid'],
                 'desktopResizeFrames': r['desktopResizeFrames']}
                for r in records if r['expectedMobileGrid'] and r['ptyGrid'] != r['expectedMobileGrid']
            ],
        }
        (self.directory / 'mobile-resize-repro.json').write_text(json.dumps(summary, indent=2, ensure_ascii=False))
        self.receipts.append({'mobileResizeRepro': summary})
        print('MOBILE_RESIZE_REPRO', json.dumps({k: v for k, v in summary.items() if k not in ('checkpoints', 'desktopResizeFrames', 'mobileLogs')}, ensure_ascii=False), flush=True)
        for record in records:
            print('MOBILE_RESIZE_CHECK', json.dumps({k: v for k, v in record.items() if k != 'desktopResizeFrames'}, ensure_ascii=False), flush=True)
        assert not summary['destructiveResizeEvidence'], ('RED: desktop changed the shared PTY grid while mobile was online', summary['destructiveResizeEvidence'])
        self.write_case_summary()

    def run_window_resize(self):
        state = self.sidebar('A')
        width, height = state['stageSize']
        self.command('drop', session=self.session_id('B'), x=width-10, y=height/2)
        state = self.visible('B')
        first_width = state['projection'][0]['frame'][2]
        self.command('splitter', path='root', delta=round((width-6)/3)-first_width)
        initial_grids = {p['ref']: (p['cols'], len(p['rows'])) for p in self.command('state')['panes'] if not p['hidden']}
        for width, height in [(1400, 860), (1000, 720), (800, 700), (640, 600), (480, 480), (480, 360), (1400, 860)]:
            state = self.command('resize-window', width=width, height=height)
            screenshot = self.capture(f'window-{width}x{height}', state)
            assert state['windowFrame'][2:] == [width, height], ('window must accept the requested size', state['windowFrame'])
            assert state['workspaceFrame'][2:] == [width, height], ('workspace must follow its host', state['workspaceFrame'])
            sx, sy, sw, sh = state['stageFrame']
            assert sx >= 0 and sy >= 0 and sx+sw <= width and sy+sh <= height
            assert len(state['projection']) == 2
            expected_first = min(max((sw - 6) // 3, 120), sw - 6 - 120)
            assert abs(state['projection'][0]['frame'][2] - expected_first) <= 1, 'ratio adapts only when a pane minimum requires it'
            for suffix in 'AB':
                pane = self.view(state, suffix)
                x, y, w, h = pane['frame']
                assert w >= 120 and h >= 60 and x >= 0 and y >= 0 and x+w <= width and y+h <= height, pane['frame']
                projected = next(p['frame'] for p in state['projection'] if p['id'] == self.session_id(suffix))
                assert [w, h] == projected[2:], ('terminal and pane chrome must share the same rectangle', pane['frame'], projected)
                assert (pane['cols'],len(pane['rows'])) != initial_grids[pane['ref']] or width == 1400, 'terminal grid must follow window size'
                self.output_assertion(screenshot, suffix)
            if not self.no_resize: self.settle_geometry(state)
            detail = 'local grids with remote resize blocked' if self.no_resize else 'native grids match real PTY geometry'
            print(f'PASS window {width}x{height}: both panes visible; {detail}', flush=True)
        if self.no_resize:
            assert not any(e.get('type')=='resize' for e in self.wire()), 'inspection must not resize the remote PTY'
        self.write_case_summary()

    def run_sidebar_hover(self):
        """Collapsed hover-to-float on the packaged app: the stage, panes, PTYs and wire stay still while the columns
        float, the region keeps them across its gaps, a held press keeps them, a click pins them, and they show exactly
        what the docked sidebar shows for each Tab. Pointer moves are app-local enter/exit events (see the driver)."""
        def chrome(state): return state['sidebarChrome']
        def control(state, ident): return next(c for c in chrome(state)['controls'] if c['id'] == ident)
        def middle(rect): return [rect[0] + rect[2] / 2, rect[1] + rect[3] / 2]
        def panes(state): return {p['ref']: (p['frame'], p['cols'], len(p['rows'])) for p in state['panes'] if not p['hidden']}
        def shown(state):
            c = chrome(state)
            return {k: c[k] for k in ('spaces', 'selectedSpace', 'selectedSpaceRow', 'agentOrder', 'selectedAgentRow', 'agentRows', 'twoColumn', 'order')}
        def ptys(): return self.tmux('list-panes', '-a', '-F', '#{pane_id}\t#{pane_width}\t#{pane_height}')
        def churn(mark): return [e for e in self.wire()[mark:] if e.get('direction') == 'client-to-daemon' and e.get('type') in ('resize', 'subscribe', 'unsubscribe')]
        def floating(expected, timeout=3):
            return wait_for(lambda: (lambda s: s if chrome(s)['floating'] == expected else None)(self.command('state')), timeout)
        def pointer(*points, dwell=0):
            return self.command('pointer', path=[[x, y, dwell] for x, y in points])
        def inside(point, rect): return rect[0] <= point[0] < rect[0] + rect[2] and rect[1] <= point[1] < rect[1] + rect[3]
        def settings(tag, closes_over, columns, expect_cards):
            """Footer Settings -> custom font field -> pointer away holds the columns; closing it lets the cursor decide."""
            self.command('click-ax', identifier='corral.sidebar.settings', native=True)
            state = wait_for(lambda: (lambda s: s if chrome(s)['dialogPresented'] else None)(self.command('state')))
            self.command('click-ax', identifier='corral.settings.font.custom', native=True)
            state = self.command('state')
            assert chrome(state)['keyboard'] == 'corral.settings.font.custom', (tag, 'custom font field lacks the keyboard', chrome(state)['keyboard'])
            pointer(away)
            time.sleep(.9)
            c = chrome(still(tag + ' held'))
            assert c['floating'] and c['dialogPresented'] and c['keyboard'] == 'corral.settings.font.custom', (tag, 'Settings did not hold the columns', c)
            assert [not card['hidden'] and card['frame'][2] > 0 for card in c['cards']] == expect_cards, (tag, 'a floating card went away', c['cards'])
            if closes_over: pointer(middle(columns[0]))
            self.command('click-ax', identifier='corral.settings.done', native=True)
            if closes_over:
                time.sleep(.9)
                assert chrome(still(tag + ' closed over'))['floating'], (tag, 'closing Settings over the columns put them away')
                pointer(away)
            state = floating(False)
            assert not chrome(state)['dialogPresented'] and any(p['focused'] for p in state['panes'] if not p['hidden']), (tag, 'the pane did not get the keyboard back')
            still(tag + ' closed')
        def race(tag, over, columns):
            """Settings holds the columns, the exit is tracked, and Done lands inside the grace: the cursor now decides."""
            self.command('click-ax', identifier='corral.sidebar.settings', native=True)
            wait_for(lambda: chrome(self.command('state'))['dialogPresented'])
            self.command('click-ax', identifier='corral.settings.font.custom', native=True)
            spot = middle(columns[-1]) if over else away
            self.command('cursor-source', source='point', x=spot[0], y=spot[1])
            state = self.command('batch', commands=[{'op': 'pointer', 'path': [[away[0], away[1], 0]]},
                                                    {'op': 'click-ax', 'identifier': 'corral.settings.done', 'native': True, 'waitMs': 40}])
            # From the tracked exit's dispatch to Done's press dispatch.
            gap = state['lastMouseDownUptime'] - state['lastPointerEventUptime']
            assert 0 < gap < .25, (tag, 'Done did not land inside the grace', gap)
            time.sleep(.9)
            c = chrome(still(tag))
            assert not c['dialogPresented'] and c['floating'] == over, (tag, 'the cursor where it is now did not decide', gap, c['floating'])
            self.command('cursor-source', source='pointer')
            if over:
                pointer(middle(columns[-1]), away)
                floating(False)
            return round(gap, 3)
        races = []
        evidence = []
        # Locks end with a look at the cursor; this run moves only its app-local pointer, except where it says so.
        self.command('cursor-source', source='pointer')

        self.sidebar('A')
        state = self.sidebar('B', count=2)
        tabs = state['workspace']['tabs']
        assert len(tabs) == 2, tabs
        tab_ids = {suffix: next(t['id'] for t in tabs if t['activeUid'].endswith(self.refs[suffix])) for suffix in 'AB'}
        real_cursor_checked = None
        for suffix, layout in (('A', 'singleColumn'), ('B', 'twoColumn'), ('A', 'twoColumn'), ('B', 'singleColumn')):
            label = f'{suffix}/{layout}'
            self.command('preferences', sidebarLayout=layout)
            self.command('tab', tab=tab_ids[suffix])
            state = self.visible(suffix)
            assert not chrome(state)['collapsed'] and chrome(state)['twoColumn'] == (layout == 'twoColumn'), (label, chrome(state))
            docked = shown(state)
            self.command('click-ax', identifier='corral.sidebar.toggle', native=True)
            state = wait_for(lambda: (lambda s: s if chrome(s)['collapsed'] and s['stageFrame'][0] < 10 else None)(self.command('state')))
            self.settle_geometry(state)
            state = self.command('state')
            stage, frames, sizes, mark = chrome(state)['stageWindowFrame'], panes(state), ptys(), len(self.wire())
            assert chrome(state)['cards'][0]['hidden'] and not chrome(state)['floating'], (label, chrome(state))
            expand = control(state, 'corral.sidebar.expand')['frame']
            away = [stage[0] + stage[2] - 40, stage[1] + stage[3] / 2]

            def still(tag):
                current = self.command('state')
                assert chrome(current)['stageWindowFrame'] == stage, (label, tag, 'stage moved', chrome(current)['stageWindowFrame'], stage)
                assert panes(current) == frames, (label, tag, 'pane frame or grid changed', panes(current), frames)
                return current

            # Resting on the control floats the columns over a stage that does not move.
            pointer(away, middle(expand))
            state = floating(True)
            c = chrome(state)
            first, second = c['cards'][0], c['cards'][1]
            assert not first['hidden'] and first['floating'] and first['withinWindow'] and c['cardsAboveStage'], (label, c)
            assert abs(first['frame'][0] - 6) < .01 and first['frame'][1] + first['frame'][3] <= expand[1], (label, first)
            assert (not second['hidden']) == (layout == 'twoColumn'), (label, second)
            assert control(state, 'corral.sidebar.expand')['plate'], (label, 'the expand control is not lit')
            assert shown(state) == docked, (label, 'floating sidebar differs from docked', shown(state), docked)
            still('floated')
            # The region: the bridge, both columns and the gutter between them, then back to the control.
            columns = [first['frame']] + ([second['frame']] if layout == 'twoColumn' else [])
            bridge_y = (expand[1] + first['frame'][1] + first['frame'][3]) / 2
            stops = [('bridge', [expand[0] + expand[2] / 2, bridge_y]), ('first column', middle(first['frame']))]
            if layout == 'twoColumn':
                gap = first['frame'][0] + first['frame'][2] + 3
                stops += [('gutter', [gap, middle(first['frame'])[1]]), ('second column', middle(second['frame']))]
            stops.append(('control', middle(expand)))
            for tag, point in stops:
                pointer(point, dwell=450)
                assert chrome(still(tag))['floating'], (label, tag, 'closed inside the region')
            # A slip past the edge and back within the grace does not flicker.
            edge = columns[-1]
            pointer([edge[0] + edge[2] + 30, middle(edge)[1]], middle(edge), dwell=90)
            time.sleep(.4)
            assert chrome(still('slip'))['floating'], (label, 'a slip closed the columns')
            # Leaving the region puts them away after the grace.
            left = time.monotonic()
            pointer(away)
            state = floating(False)
            elapsed = time.monotonic() - left
            c = chrome(state)
            assert c['cards'][0]['hidden'] and not c['cardsAboveStage'] and not control(state, 'corral.sidebar.expand')['plate'], (label, c)
            still('closed')
            # A press held on an agent row keeps them open while the pointer is away; the release lets them go.
            pointer(middle(expand))
            state = floating(True)
            agents, visible = chrome(state)['agentOrder'], state['visibleSessionID']
            assert len(set(agents)) > 1, (label, agents)
            pointer(middle(columns[-1]))
            self.command('agent-press', session=agents[0], phase='down')
            pointer(away)
            time.sleep(.9)
            assert chrome(still('held'))['floating'], (label, 'a held press did not keep the columns')
            self.command('agent-press', session=agents[-1], phase='up')
            state = floating(False)
            assert state['visibleSessionID'] == visible, (label, 'a press released on another row opened a session')
            still('released')
            expect_cards = [True, layout == 'twoColumn']
            for closes_over in (False, True):
                pointer(away, middle(expand))
                floating(True)
                settings(f'{label} settings closed {"over" if closes_over else "away"}', closes_over, columns, expect_cards)
            for over in (True, False):
                pointer(away, middle(expand))
                floating(True)
                races.append({'case': label, 'cursorOverCard': over, 'exitToDoneSeconds': race(f'{label} race cursor {"over" if over else "away"}', over, columns)})
            # Once per run, the real cursor decides: it must be away from the region, since nothing here may move it.
            if not real_cursor_checked:
                pointer(away, middle(expand))
                state = floating(True)
                cursor, c = chrome(state)['realCursor'], chrome(state)
                region = [expand] + [card['frame'] for card in c['cards'] if not card['hidden']]
                if any(inside(cursor, rect) for rect in region):
                    real_cursor_checked = f'NOT-RUN: real cursor {cursor} rests over the region'
                    pointer(away)
                    floating(False)
                else:
                    self.command('cursor-source', source='real')
                    settings(f'{label} settings, real cursor at {cursor}', False, columns, expect_cards)
                    self.command('cursor-source', source='pointer')
                    real_cursor_checked = f'PASS: real cursor {cursor} away from the region dismissed the columns after Settings closed'
            # Nothing reached the daemon or the PTYs while the columns came and went.
            assert churn(mark) == [], (label, 'stage churn on the wire', churn(mark))
            assert ptys() == sizes, (label, 'PTY geometry changed', ptys(), sizes)
            # A click on the control while floating pins the sidebar open, showing what it showed docked.
            pointer(away, middle(expand))
            floating(True)
            self.command('click-ax', identifier='corral.sidebar.expand', native=True)
            state = wait_for(lambda: (lambda s: s if not chrome(s)['collapsed'] else None)(self.command('state')))
            c = chrome(state)
            assert not c['floating'] and not c['cards'][0]['hidden'] and not c['cards'][0]['withinWindow'] and not c['cardsAboveStage'], (label, c)
            assert state['stageFrame'][0] > 100, (label, 'the pinned sidebar did not dock', state['stageFrame'])
            assert shown(state) == docked, (label, 'pinned sidebar differs from docked', shown(state), docked)
            evidence.append({'case': label, 'closeSeconds': round(elapsed, 3), 'stage': stage, 'panes': {k: v for k, v in frames.items()},
                             'ptys': sizes, 'wireFramesChecked': len(self.wire()) - mark})
            print(f'PASS sidebar-hover {label}: floated over a still stage, region held, press and Settings held, click pinned', flush=True)
        evidence.append({'realCursor': real_cursor_checked, 'races': races})
        print('RACES', json.dumps(races), flush=True)
        print('REAL_CURSOR', real_cursor_checked, flush=True)
        (self.directory / 'sidebar-hover.json').write_text(json.dumps(evidence, indent=2))
        self.write_case_summary()

    def run_sidebar_occupancy(self):
        """A session other Tabs show looks exactly like one no Tab shows on the packaged app: its row in Favorites and in
        its Space, in one or two columns, docked or floating, idle or hovered, draws the same pixels, composites to the
        same pixels in the window's layer tree, and keeps the same row attributes. The active session's selection and the
        pointer's hover still mark rows, and switching Tabs moves the selection. Row hover is app-local enter/exit (see
        the driver's pointer); screenshots need a Screen Recording grant this runner does not have."""
        favorites = '00000000-0000-0000-0000-000000000002'
        def chrome(state): return state['sidebarChrome']
        def middle(rect): return [rect[0] + rect[2] / 2, rect[1] + rect[3] / 2]
        def until(predicate, timeout=20):
            return wait_for(lambda: (lambda s: s if predicate(s) else None)(self.command('state')), timeout)
        def strings(value):
            if isinstance(value, str): yield value
            elif isinstance(value, dict): yield from (s for v in value.values() for s in strings(v))
            elif isinstance(value, list): yield from (s for v in value for s in strings(v))
        def holders(state, sid): return [t['id'] for t in state['workspace']['tabs'] if sid in strings(t.get('root'))]
        def statuses(state): return {r['id']: r['status'] for r in chrome(state)['agentRows']}
        def selected(state): return chrome(state)['agentOrder'][chrome(state)['selectedAgentRow']] if chrome(state)['selectedAgentRow'] >= 0 else None
        held, free, home_sid = self.session_id('B'), self.session_id('C'), self.session_id('A')
        attributes = ('pixels', 'composite', 'selected', 'emphasized', 'alpha', 'hidden', 'layerFill', 'sublayers')
        self.command('cursor-source', source='pointer')
        state = self.sidebar('A')
        assert len(state['workspace']['tabs']) == 1 and holders(state, held) == holders(state, free) == [], ('one Tab showing A', state['workspace']['tabs'])
        home = state['workspace']['activeTabId']
        for sid in (held, free): self.command('row-action', session=sid, title='收藏')
        state = until(lambda s: all(r['favorite'] for r in chrome(s)['agentRows'] if r['id'] in (held, free)))
        space = None
        for candidate in (s['id'] for s in chrome(state)['spaces'] if s['id'] not in (favorites, '00000000-0000-0000-0000-000000000001')):
            if held in chrome(self.command('row-action', space=candidate))['agentOrder']: space = candidate; break
        assert space, ('no Space lists the held session', chrome(state)['spaces'])
        stage = state['sidebarChrome']['stageWindowFrame']
        away = [stage[0] + stage[2] - 40, stage[1] + stage[3] / 2]

        def survey(phase):
            """Every layout, presentation and list: each row's look, idle and hovered."""
            seen, settle = {}, None
            for layout in ('singleColumn', 'twoColumn'):
                self.command('preferences', sidebarLayout=layout)
                for floating in (False, True):
                    mode = 'floating' if floating else 'docked'
                    if floating:
                        self.command('click-ax', identifier='corral.sidebar.toggle', native=True)
                        state = until(lambda s: chrome(s)['collapsed'])
                        expand = next(c for c in chrome(state)['controls'] if c['id'] == 'corral.sidebar.expand')
                        self.command('pointer', path=[[*middle(expand['frame']), 400]])
                        state = until(lambda s: chrome(s)['floating'], 3)
                    for listed, shown in (('Favorites', favorites), ('Space', space)):
                        self.command('row-action', space=shown)
                        state = self.command('looks')
                        c = chrome(state)
                        assert (c['twoColumn'], c['floating'], c['selectedSpace']) == (layout == 'twoColumn', floating, shown), (phase, layout, mode, listed, c)
                        card = c['cards'][0]['frame']
                        rest = [card[0] + card[2] / 2, card[1] + 22] if floating else away  # the footer, off every row
                        self.command('pointer', path=[[*rest, 0]])
                        tag = f'{layout} {mode} {listed}'
                        idle = self.command('looks')
                        for who, sid in (('held', held), ('free', free)):
                            row = next(r for r in idle['agentRowLooks'] if r['id'] == sid)
                            seen[f'{tag} {who}'] = {k: row[k] for k in attributes}
                            self.command('pointer', path=[[*middle(row['frame']), 0]])
                            row = next(r for r in self.command('looks')['agentRowLooks'] if r['id'] == sid)
                            seen[f'{tag} {who} hovered'] = {k: row[k] for k in attributes}
                            self.command('pointer', path=[[*rest, 0]])
                        assert chrome(self.command('state'))['floating'] == floating, (phase, tag, 'the floating columns went away')
                    if floating:
                        self.command('click-ax', identifier='corral.sidebar.expand', native=True)
                        until(lambda s: not chrome(s)['collapsed'] and not chrome(s)['floating'])
            self.command('pointer', path=[[*away, 0]])
            return seen

        alone = survey('alone')
        assert len(alone) == 32, len(alone)
        for key, look in alone.items():
            if key.endswith('hovered'): continue
            hovered = alone[key + ' hovered']
            assert not look['selected'], (key, 'an inactive row is selected')
            assert look['pixels'] != hovered['pixels'] and look['composite'] != hovered['composite'], (key, 'hover does not mark the row')
        quiet = statuses(self.command('state'))

        # Two more Tabs show the held session; the home Tab is active again.
        for _ in range(2):
            self.command('new-tab')
            until(lambda s: not holders(s, held) or s['workspace']['activeTabId'] not in holders(s, held))
            self.command('row-action', session=held, title='添加到当前标签页')
            until(lambda s: s['visibleSessionID'] == held)
        state = self.command('tab', tab=home)
        state = until(lambda s: s['visibleSessionID'] == home_sid and statuses(s) == quiet)
        tabs = holders(state, held)
        assert len(tabs) == 2 and home not in tabs and holders(state, free) == [], ('held by two other Tabs', state['workspace']['tabs'])

        shared = survey('shared')
        differences = {key: [k for k in attributes if alone[key][k] != shared[key][k]] for key in sorted(alone) if alone[key] != shared[key]}
        assert not differences, ('a session two other Tabs show looks different from one no Tab shows', differences)
        print(f'PASS sidebar-occupancy: {len(alone)} row looks identical with 0 and 2 other Tabs (drawn pixels, composited pixels, row attributes)', flush=True)

        # Switching to a Tab that shows it makes it the active session, and only that marks it.
        self.command('tab', tab=tabs[0])
        state = until(lambda s: s['visibleSessionID'] == held and chrome(s)['selectedSpace'] == space)
        state = self.command('looks')
        row = next(r for r in state['agentRowLooks'] if r['id'] == held)
        assert row['selected'] and selected(state) == held, ('the active session is not selected', chrome(state))
        reference = alone['twoColumn docked Space held']
        assert row['pixels'] != reference['pixels'] and row['composite'] != reference['composite'], 'the active session draws no selection'
        free_row = next(r for r in state['agentRowLooks'] if r['id'] == free)
        assert {k: free_row[k] for k in attributes} == alone['twoColumn docked Space free'], 'an untouched row changed'
        self.command('tab', tab=home)
        state = until(lambda s: s['visibleSessionID'] == home_sid and selected(s) == home_sid)
        state = self.command('looks')
        row = next(r for r in state['agentRowLooks'] if r['id'] == held)
        assert {k: row[k] for k in attributes} == reference, 'leaving it for another Tab left a mark'
        print('PASS sidebar-occupancy: the active session alone is selected, hover marks rows, Tab switches move the selection', flush=True)
        (self.directory / 'sidebar-occupancy.json').write_text(json.dumps({
            'heldBy': tabs, 'home': home, 'space': space, 'looks': alone}, indent=2))
        self.write_case_summary()

    def run_sidebar_pick(self):
        """Picking on the packaged app with real tmux PTYs. A sweep inside the Agents column picks up to five rows, down or
        up, in one or two columns, top-down or bottom-up, docked or floating (held open while the pointer strays), in its
        Space or Favorites; clicks toggle, a blank click clears, and picking opens nothing. A card dragged right out of the
        column still splits the stage. The right-click opens the picks side by side in a new Tab just right of the active
        one, one live PTY per column left to right, which survives Tab switches while the Tab they came from keeps its
        session. Rows still look as PR-7 left them. Pointer moves are app-local, and the window server's drag session
        cannot follow synthetic events, so a card dragged out is recorded and then dropped through the stage."""
        favorites, all_spaces = '00000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001'
        def chrome(state): return state['sidebarChrome']
        def until(predicate, timeout=20): return wait_for(lambda: (lambda s: s if predicate(s) else None)(self.command('state')), timeout)
        def middle(rect): return [rect[0] + rect[2] / 2, rect[1] + rect[3] / 2]
        def row(state, index): return middle(chrome(state)['agentRowFrames'][index])
        def gesture(*events): return self.command('agent-events', events=[[kind, x, y] for kind, (x, y) in events])
        def sweep(state, path): return gesture(('down', row(state, path[0])), *[('drag', row(state, i)) for i in path[1:]], ('up', row(state, path[-1])))
        def click(point): return gesture(('down', point), ('up', point))
        def blank(state):
            column, frames = chrome(state)['agentsColumn'], chrome(state)['agentRowFrames']
            low, high = min(f[1] for f in frames), max(f[1] + f[3] for f in frames)
            if low - column[1] > 20: return [column[0] + column[2] / 2, (column[1] + low) / 2]
            assert column[1] + column[3] - high > 20, ('no room left in the list', column, frames)
            return [column[0] + column[2] / 2, (high + column[1] + column[3]) / 2]
        def picked_rows(state): return [chrome(state)['agentOrder'].index(i) for i in chrome(state)['picked']]
        def active_row(state): return [i for i, r in enumerate(chrome(state)['agentRows']) if r['active']]
        def strings(value):
            if isinstance(value, str): yield value
            elif isinstance(value, dict): yield from (s for v in value.values() for s in strings(v))
            elif isinstance(value, list): yield from (s for v in value for s in strings(v))
        def holding(state, sid): return [t['id'] for t in state['workspace']['tabs'] if sid in strings(t.get('root'))]
        def shown(state): return sorted((p for p in state['panes'] if not p['hidden']), key=lambda p: p['frame'][0])
        def refs(state): return [p['ref'] for p in shown(state)]
        def suffix_of(sid): return next(s for s in self.suffixes if self.session_id(s) == sid)
        def live(state, sid):
            """Typing into a column reaches its own PTY and its echo comes back into that column."""
            ref = self.refs[suffix_of(sid)]
            self.command('terminal-click', ref=ref)
            self.command('key', text='p', plain='p', code=35)
            echo = f'ECHO-{suffix_of(sid)}:70'
            until(lambda s: any(echo in line for p in shown(s) if p['ref'] == ref for line in p['rows']))
        def equal_columns(state, count, context):
            """The column cells and the terminals drawn in them are equal to the point (at most one point over)."""
            for name, widths in (('cells', [p['frame'][2] for p in state['projection']]), ('terminals', [p['frame'][2] for p in shown(state)])):
                assert len(widths) == count and max(widths) - min(widths) <= 1, (f'unequal {name} ({context})', widths, state['stageSize'])
            return [p['frame'][2] for p in state['projection']]
        def across_widths(count, context):
            """The same Tab on a wide and a narrow stage, then back at the width it had."""
            base = self.command('state')
            offset, size, widths = base['workspaceFrame'][2] - base['stageSize'][0], base['workspaceFrame'][2:], {}
            for stage_width in (1400, 660):
                self.command('resize-window', width=stage_width + offset, height=size[1])
                self.settle_geometry(until(lambda s: abs(s['stageSize'][0] - stage_width) <= 1 and len(shown(s)) == count))
                state = self.command('state')
                widths[state['stageSize'][0]] = equal_columns(state, count, f'{context} on a {state["stageSize"][0]:.0f}pt stage')
            self.command('resize-window', width=size[0], height=size[1])
            self.settle_geometry(until(lambda s: s['stageSize'] == base['stageSize']))
            return widths

        self.command('cursor-source', source='pointer')
        self.command('drag-source', source='record')
        state = self.sidebar('A')
        home, a = state['workspace']['activeTabId'], self.session_id('A')
        for suffix in self.suffixes: self.command('row-action', session=self.session_id(suffix), title='收藏')
        state = until(lambda s: all(r['favorite'] for r in chrome(s)['agentRows']))
        space = next(s['id'] for s in chrome(state)['spaces'] if s['id'] not in (favorites, all_spaces)
                     and a in chrome(self.command('row-action', space=s['id']))['agentOrder'])
        stage = chrome(state)['stageWindowFrame']
        away = [stage[0] + stage[2] - 40, stage[1] + stage[3] / 2]
        self.command('row-action', space=all_spaces)
        before_look = next(r for r in self.command('looks')['agentRowLooks'] if r['id'] == self.session_id('C'))
        quiet = {r['id']: r['status'] for r in chrome(self.command('state'))['agentRows']}

        lanes = []
        for layout, order, floating, listed in (('singleColumn', 'topDown', False, space), ('twoColumn', 'bottomUp', False, favorites),
                                                ('singleColumn', 'bottomUp', True, favorites), ('twoColumn', 'topDown', True, space)):
            label = f'{layout}/{order}/{"floating" if floating else "docked"}/{"Favorites" if listed == favorites else "Space"}'
            self.command('preferences', sidebarLayout=layout, sidebarOrder=order)
            if floating:
                self.command('click-ax', identifier='corral.sidebar.toggle', native=True)
                state = until(lambda s: chrome(s)['collapsed'])
                expand = next(c for c in chrome(state)['controls'] if c['id'] == 'corral.sidebar.expand')
                self.command('pointer', path=[[*middle(expand['frame']), 400]])
                until(lambda s: chrome(s)['floating'], 3)
            state = self.command('row-action', space=listed)
            c = chrome(state)
            assert (c['twoColumn'], c['order'], c['floating'], c['selectedSpace'], len(c['agentOrder'])) == (layout == 'twoColumn', order, floating, listed, 7), (label, c)
            active, workspace = active_row(state), state['workspace']
            assert c['selectedAgentRows'] == active, (label, 'the active row is not the selection', c['selectedAgentRows'], active)
            if floating:
                # The press holds the columns while the pointer strays out of them; the sweep goes on from there.
                self.command('pointer', path=[[*row(state, 0), 0]])
                gesture(('down', row(state, 0)))
                self.command('pointer', path=[[*away, 0]])
                time.sleep(.8)
                assert chrome(self.command('state'))['floating'], (label, 'a sweep in progress let the columns go')
                self.command('pointer', path=[[*row(state, 0), 0]])
                state = gesture(*[('drag', row(state, i)) for i in range(1, 7)], ('up', row(state, 6)))
            else:
                state = sweep(state, range(7))
            assert picked_rows(state) == chrome(state)['selectedAgentRows'] == [0, 1, 2, 3, 4], (label, 'a sweep down picks five', chrome(state)['picked'])
            assert picked_rows(click(row(state, 2))) == [0, 1, 3, 4], (label, 'a click drops a pick')
            assert picked_rows(click(row(state, 6))) == [0, 1, 3, 4, 6], (label, 'a click adds a pick')
            state = click(row(state, 5))
            assert picked_rows(state) == chrome(state)['selectedAgentRows'] == [0, 1, 3, 4, 6], (label, 'never more than five')
            assert state['workspace'] == workspace, (label, 'picking opened or switched something')
            state = click(blank(state))
            assert chrome(state)['picked'] == [] and chrome(state)['selectedAgentRows'] == active, (label, 'a blank click did not clear', chrome(state))
            state = sweep(state, range(6, -1, -1))
            assert picked_rows(state) == [2, 3, 4, 5, 6], (label, 'a sweep up picks five', picked_rows(state))
            state = click(blank(state))
            assert chrome(state)['picked'] == [] and state['workspace'] == workspace, label
            assert chrome(state)['floating'] == floating, (label, 'the floating columns went away')
            if floating:
                self.command('click-ax', identifier='corral.sidebar.expand', native=True)
                until(lambda s: not chrome(s)['collapsed'] and not chrome(s)['floating'])
            lanes.append(label)
            print(f'PASS sidebar-pick {label}: sweep down/up capped at five, click toggles, blank clears, nothing opened', flush=True)

        # A card dragged right out of the column on its own row still goes to the stage (docked, then floating).
        self.command('preferences', sidebarLayout='singleColumn', sidebarOrder='topDown')
        state = self.command('row-action', space=all_spaces)
        b = self.session_id('B')
        column = chrome(state)['agentsColumn']
        start = row(state, chrome(state)['agentOrder'].index(b))
        state = gesture(('down', start), ('drag', [start[0] + 40, start[1] + 4]), ('drag', [column[0] + column[2] + 20, start[1] + 6]),
                        ('up', [column[0] + column[2] + 20, start[1] + 6]))
        assert state['lastDragOut'] == b and chrome(state)['picked'] == [], ('the card did not drag out', state['lastDragOut'])
        width, height = state['stageSize']
        self.command('drop', session=b, x=width - 10, y=height / 2)
        state = until(lambda s: s['workspace']['activeTabId'] == home and refs(s) == [self.refs['A'], self.refs['B']])
        self.settle_geometry(state)
        self.command('click-ax', identifier='corral.sidebar.toggle', native=True)
        state = until(lambda s: chrome(s)['collapsed'])
        expand = next(c for c in chrome(state)['controls'] if c['id'] == 'corral.sidebar.expand')
        self.command('pointer', path=[[*middle(expand['frame']), 400]])
        state = until(lambda s: chrome(s)['floating'], 3)
        d = self.session_id('D')
        column, start = chrome(state)['agentsColumn'], row(state, chrome(state)['agentOrder'].index(d))
        state = gesture(('down', start), ('drag', [column[0] + column[2] + 20, start[1]]), ('up', [column[0] + column[2] + 20, start[1]]))
        assert state['lastDragOut'] == d, ('the floating card did not drag out', state['lastDragOut'])
        self.command('click-ax', identifier='corral.sidebar.expand', native=True)
        state = until(lambda s: not chrome(s)['collapsed'] and not chrome(s)['floating'])
        print('PASS sidebar-pick drag-out: a card leaving the column right on its own row drags out (docked and floating); dropped, it splits the stage', flush=True)

        # Three picks, one of them shown by the home Tab, open side by side in a new Tab right of it.
        state = self.command('row-action', space=all_spaces)
        order = chrome(state)['agentOrder']
        state = sweep(state, [2, 1, 0])
        picks = chrome(state)['picked']
        assert picks == order[:3] and a in picks, ('three picks including A', picks)
        self.command('agent-menu', x=row(state, 5)[0], y=row(state, 5)[1])
        state = self.command('agent-menu', x=row(state, 1)[0], y=row(state, 1)[1])
        assert state['lastMenu'] == [{'title': '在右侧新标签页并排打开（3）', 'enabled': True}], state['lastMenu']
        wide, before, mark = state['workspaceFrame'][2:], state['workspace'], len(self.wire())
        # The menu really tracking: the window shrinks under it below three columns, and its item, chosen while still
        # open, does nothing; the open menu shows it disabled by then.
        state = self.command('agent-menu-live', x=row(state, 1)[0], y=row(state, 1)[1], width=480, height=540, ms=600, title='在右侧新标签页并排打开（3）')
        tracked = state['lastMenuLive']
        assert tracked.get('tracking') and tracked['trackedSeconds'] >= .85 and tracked.get('chosenAfter', 0) >= .85, ('the menu did not track', tracked)
        assert tracked['enabledWhileOpen'] is False, ('the open menu kept its item enabled on a stage too narrow', tracked)
        time.sleep(1)
        state = self.command('state')
        assert state['workspace'] == before and chrome(state)['picked'] == picks, ('the item chosen in the open menu acted', state['workspace']['tabs'], chrome(state)['picked'])
        home_refs = {self.refs['A'], self.refs['B']}
        churn = [e for e in self.wire()[mark:] if e.get('direction') == 'client-to-daemon' and e.get('type') in ('resize', 'subscribe', 'unsubscribe')]
        assert all(e['type'] == 'resize' and e['payload'].get('ref') in home_refs for e in churn), ('beyond the shrink of the home panes, the wire moved', churn)
        print(f'PASS sidebar-pick live menu: tracked {tracked["trackedSeconds"]:.2f}s, shrunk while open, its item disabled and inert', flush=True)
        # The item kept from the wide window, fired once the shrink has settled, changes nothing either.
        self.settle_geometry(until(lambda s: s['stageSize'][0] < 3 * 120 + 2 * 6))
        time.sleep(.5)
        def ptys(): return self.tmux('list-panes', '-a', '-F', '#{pane_id}\t#{pane_width}\t#{pane_height}')
        narrow, mark, sizes = self.command('state'), len(self.wire()), ptys()
        self.command('fire-kept-menu', title='在右侧新标签页并排打开（3）')
        time.sleep(1)
        state = self.command('state')
        assert state['workspace'] == narrow['workspace'], ('a stale item opened a Tab too narrow for it', state['workspace']['tabs'])
        assert chrome(state)['picked'] == picks, ('the stale item dropped the picks', chrome(state)['picked'])
        assert [(p['ref'], p['frame'], p['cols'], len(p['rows'])) for p in shown(state)] == [(p['ref'], p['frame'], p['cols'], len(p['rows'])) for p in shown(narrow)], 'the stage changed'
        churn = [e for e in self.wire()[mark:] if e.get('direction') == 'client-to-daemon' and e.get('type') in ('resize', 'subscribe', 'unsubscribe')]
        assert churn == [] and ptys() == sizes, ('a PTY was touched', churn)
        state = self.command('agent-menu', x=row(state, 1)[0], y=row(state, 1)[1])
        assert state['lastMenu'] == [{'title': '窗口太窄，放不下 3 列并排', 'enabled': False}], state['lastMenu']
        print(f'PASS sidebar-pick stale item: fired on a {narrow["stageSize"][0]:.0f}pt stage it changed no Tab, pick, pane or PTY', flush=True)
        # The item fired at the wide window, and the window shrinks in that same turn, before the open it queued has run:
        # the store judges the columns on the stage as it commits, so no Tab is made or saved, and the picks stay.
        self.command('resize-window', width=wide[0], height=wide[1])
        self.settle_geometry(until(lambda s: s['stageSize'][0] >= 3 * 120 + 2 * 6))
        time.sleep(.5)
        saved = list((self.directory / 'storage').glob('*/workspace.json'))
        assert len(saved) == 1, saved
        home_panes = {r.split('\x1f')[-1] for r in home_refs}
        def other_ptys(): return [line for line in ptys().splitlines() if line.split('\t')[0] not in home_panes]
        before, on_disk, mark, sizes = self.command('state')['workspace'], saved[0].read_bytes(), len(self.wire()), other_ptys()
        state = self.command('agent-menu', x=row(state, 1)[0], y=row(state, 1)[1], title='在右侧新标签页并排打开（3）', width=480, height=540)
        fired = state['lastMenu']
        assert [(m['title'], m['enabled']) for m in fired] == [('在右侧新标签页并排打开（3）', True)] and fired[0]['firedOnStage'] >= 3 * 120 + 2 * 6, fired
        time.sleep(1)
        state = self.command('state')
        assert state['stageSize'][0] < 3 * 120 + 2 * 6, state['stageSize']
        assert state['workspace'] == before, ('the open queued at the wide window made a Tab on the narrow stage', state['workspace']['tabs'])
        assert saved[0].read_bytes() == on_disk, 'the open queued at the wide window saved a Tab'
        assert chrome(state)['picked'] == picks, ('the refused open dropped the picks', chrome(state)['picked'])
        churn = [e for e in self.wire()[mark:] if e.get('direction') == 'client-to-daemon' and e.get('type') in ('resize', 'subscribe', 'unsubscribe')]
        assert all(e['type'] == 'resize' and e['payload'].get('ref') in home_refs for e in churn), ('beyond the shrink of the home panes, the wire moved', churn)
        assert other_ptys() == sizes, 'a PTY the home Tab does not show was resized'
        print(f'PASS sidebar-pick same turn: fired on a {fired[0]["firedOnStage"]:.0f}pt stage that shrank to {state["stageSize"][0]:.0f}pt '
              'before the open ran, it made and saved no Tab, kept the picks and moved only the home panes', flush=True)
        self.command('resize-window', width=wide[0], height=wide[1])
        until(lambda s: s['stageSize'][0] >= 3 * 120 + 2 * 6)
        self.command('fire-kept-menu', title='在右侧新标签页并排打开（3）')
        state = until(lambda s: s['workspace']['activeTabId'] != home and refs(s) == [self.refs[suffix_of(i)] for i in picks])
        tabs = [t['id'] for t in state['workspace']['tabs']]
        side = state['workspace']['activeTabId']
        assert tabs.index(side) == tabs.index(home) + 1, ('not just right of the home Tab', tabs)
        assert home in holding(state, a) and home not in holding(state, self.session_id('C')), ('the home Tab changed', state['workspace']['tabs'])
        assert chrome(state)['picked'] == [], 'picking did not end'
        frames = [p['frame'] for p in shown(state)]
        assert [f[0] for f in frames] == sorted(f[0] for f in frames) and len({(f[1], f[3]) for f in frames}) == 1, ('not one row left to right', frames)
        widths = {state['stageSize'][0]: equal_columns(state, 3, 'opened')}
        self.settle_geometry(state)
        for sid in picks: live(state, sid)
        identities = {p['ref']: p['viewIdentity'] for p in shown(state)}
        self.command('tab', tab=home)
        until(lambda s: s['workspace']['activeTabId'] == home and refs(s) == [self.refs['A'], self.refs['B']])
        state = self.command('tab', tab=side)
        state = until(lambda s: refs(s) == [self.refs[suffix_of(i)] for i in picks])
        assert [p['frame'] for p in shown(state)] == frames and {p['ref']: p['viewIdentity'] for p in shown(state)} == identities, 'the Tab came back changed'
        equal_columns(state, 3, 'back from the home Tab')
        self.settle_geometry(state)
        assert {self.refs[suffix_of(i)] for i in picks} | {self.refs['A'], self.refs['B']} <= set(state['subscribed']), state['subscribed']
        print('PASS sidebar-pick side by side: 3 picks open in a new Tab right of the active one, one row of live PTYs left to right, kept across Tab switches, A still in the home Tab', flush=True)
        widths.update(across_widths(3, 'three'))
        print(f'PASS sidebar-pick three equal: cells and terminals within 1pt on stages {widths}', flush=True)

        # Five fit this stage, again just right of the active Tab.
        state = sweep(state, range(7))
        five = chrome(state)['picked']
        assert len(five) == 5, five
        state = self.command('agent-menu', x=row(state, 0)[0], y=row(state, 0)[1], title='在右侧新标签页并排打开（5）')
        state = until(lambda s: refs(s) == [self.refs[suffix_of(i)] for i in five])
        tabs = [t['id'] for t in state['workspace']['tabs']]
        assert tabs.index(state['workspace']['activeTabId']) == tabs.index(side) + 1, tabs
        frames = [p['frame'] for p in shown(state)]
        assert len(frames) == 5 and min(f[2] for f in frames) >= 120 and [f[0] for f in frames] == sorted(f[0] for f in frames), frames
        widths, five_tab = {state['stageSize'][0]: equal_columns(state, 5, 'five')}, state['workspace']['activeTabId']
        self.settle_geometry(state)
        live(state, five[-1])
        print('PASS sidebar-pick five: five live columns, each at least 120pt, right of the active Tab', flush=True)
        widths.update(across_widths(5, 'five'))
        print(f'PASS sidebar-pick five equal: cells and terminals within 1pt on stages {widths}', flush=True)

        # PR-7: back home, a row other Tabs show still looks as it did before any of this.
        self.command('tab', tab=home)
        until(lambda s: s['workspace']['activeTabId'] == home)
        self.command('pointer', path=[[*away, 0]])
        self.command('row-action', space=all_spaces)
        state = until(lambda s: {r['id']: r['status'] for r in chrome(s)['agentRows']} == quiet)
        assert len(holding(state, self.session_id('C'))) == 2, state['workspace']['tabs']
        after_look = next(r for r in self.command('looks')['agentRowLooks'] if r['id'] == self.session_id('C'))
        assert {k: after_look[k] for k in ('pixels', 'composite', 'selected')} == {k: before_look[k] for k in ('pixels', 'composite', 'selected')}, \
            ('a row other Tabs show changed look', before_look, after_look)
        print('PASS sidebar-pick PR-7: a row two other Tabs show looks as it did before', flush=True)
        # A fresh app process reads both Tabs back from disk, and their columns are still equal to the point.
        tabs = [(t['id'], t.get('root')) for t in self.command('state')['workspace']['tabs']]
        self.app.terminate()
        self.app.wait(timeout=5)
        self.app = self.start_process([str(self.app_path)], self.app_env, 'app-reload')
        wait_for(lambda: self.command('state').get('connected'), 25)
        state = until(lambda s: [(t['id'], t.get('root')) for t in s['workspace']['tabs']] == tabs, 30)
        reloaded = {}
        for tab, count in ((side, 3), (five_tab, 5)):
            self.command('tab', tab=tab)
            self.settle_geometry(until(lambda s: s['workspace']['activeTabId'] == tab and len(shown(s)) == count and len(s['projection']) == count, 30))
            state = self.command('state')
            reloaded[count] = equal_columns(state, count, f'{count} reloaded on a {state["stageSize"][0]:.0f}pt stage')
        print(f'PASS sidebar-pick reload: read back from disk by a new app process, both Tabs keep equal columns {reloaded}', flush=True)
        # The dividers between the five still follow the pointer to the point, and the Tab keeps the ratios dragged.
        def edges(s): return [p['frame'][0] + p['frame'][2] for p in s['projection']]
        start = edges(self.command('state'))
        self.command('splitter', path='root', delta=23)
        state = until(lambda s: edges(s)[0] == start[0] + 23)
        dragged = edges(state)
        self.command('splitter', path='root.second', delta=-37)
        state = until(lambda s: edges(s)[1] == dragged[1] - 37)
        assert edges(state)[0] == dragged[0], ('dragging the second divider moved the first', dragged, edges(state))
        root = next(t for t in state['workspace']['tabs'] if t['id'] == five_tab)['root']['split']
        assert root['ratio'] != .2 and root['second']['split']['ratio'] != .25, ('the dragged ratios were not kept', root)
        self.settle_geometry(state)
        print(f'PASS sidebar-pick dividers: dragged +23pt and -37pt between the five columns, each landed on the pointer {start} -> {edges(state)}', flush=True)
        (self.directory / 'sidebar-pick.json').write_text(json.dumps({'lanes': lanes, 'sideBySide': side, 'picks': picks, 'five': five}, indent=2))
        self.write_case_summary()

    def run_provider_icon(self):
        """Antigravity CLI on the packaged app with real tmux PTYs and the real daemon. The accepted daemon predates
        Antigravity, so session D is a Codex fixture the wire names "antigravity" as Runtime1771 does; its activity is
        the daemon's own, moved by retitling its pane. Its Tab (15pt) and Agents row (18pt), in one column and two, in
        Favorites and in the floating columns, draw the Variant 2 silhouette in the text tint, never the circled-letter
        fallback. With its Tab left mounted, unknown, working and idle from the daemon and Light and Dark re-tint that
        same mark in place. Codex, Claude and Pi, named by their processes, keep their own marks."""
        favorites = '00000000-0000-0000-0000-000000000002'
        def chrome(state): return state['sidebarChrome']
        def until(predicate, timeout=30, op='state'): return wait_for(lambda: (lambda s: s if predicate(s) else None)(self.command(op)), timeout)
        def middle(rect): return [rect[0] + rect[2] / 2, rect[1] + rect[3] / 2]
        def marks(state, place, provider): return [m for m in state['providerMarks'] if m['place'] == place and m['provider'] == provider]
        def status(state, sid): return next((r['status'] for r in chrome(state)['agentRows'] if r['id'] == sid), None)
        def retitle(activity): self.tmux('select-pane', '-t', f'ACCEPT-D-{self.nonce}', '-T', STAND_IN_TITLES[activity])
        def variant_two(mark, size, context):
            assert not mark['fallback'] and mark['label'] == 'Antigravity' and mark['size'] == [size, size], (context, {k: v for k, v in mark.items() if k != 'mask'})
            overlap, difference = mark_overlap(mark)
            assert overlap >= .85 and difference <= .08, (context, 'not the Variant 2 silhouette', overlap, difference)
            assert near(mark['ink'], mark['tint']), (context, 'the ink is not the tint', mark['ink'], mark['tint'])
            return round(overlap, 3)
        agy, ids = self.session_id('D'), {s: self.session_id(s) for s in 'ABCD'}
        retitle('unknown')
        self.command('preferences', theme='light', sidebarLayout='singleColumn')
        self.command('sidebar', session=agy, count=2)
        until(lambda s: any(t.get('activeUid') == agy for t in s['workspace']['tabs'] if t['id'] == s['workspace']['activeTabId']))
        listing = [x for e in self.wire() if e.get('type') == 'listing' for w in e['payload'].get('workspaces', []) for x in w.get('sessions', [])]
        providers = {x['ref']: x['provider'] for x in listing}
        assert [providers.get(self.refs[s]) for s in 'ABCD'] == ['codex', 'claude_code', 'pi', 'antigravity'], ('the daemon named them otherwise', providers)
        assert any(self.refs['D'] in e.get('relabeled', []) for e in self.wire()), 'the wire did not name D'
        state = until(lambda s: status(s, agy) == 'unknown' and marks(s, 'tab', 'antigravity') and marks(s, 'agents', 'antigravity'), op='marks')
        evidence = {'overlap': {}, 'others': {}}
        tab_mark = marks(state, 'tab', 'antigravity')[0]
        evidence['overlap']['tab'] = variant_two(tab_mark, 15, 'Tab')
        assert tab_mark['tint'] == '3A3835' and abs(tab_mark['alpha'] - .4) < .01, ('unknown Light Tab mark', tab_mark['tint'], tab_mark['alpha'])
        evidence['overlap']['agents/singleColumn'] = variant_two(marks(state, 'agents', 'antigravity')[0], 18, 'Agents row')
        for provider in ('codex', 'claude_code', 'pi'):
            mark = next(iter(marks(state, 'agents', provider)), None)
            assert mark and not mark['fallback'] and mark_overlap(mark)[0] < .6, (provider, mark and {k: v for k, v in mark.items() if k != 'mask'}, mark and mark_overlap(mark))
            evidence['others'][provider] = {'label': mark['label'], 'tint': mark['tint'], 'alpha': mark['alpha'], 'overlap': round(mark_overlap(mark)[0], 3),
                                            'mask': hashlib.sha256(base64.b64decode(mark['mask'])).hexdigest()}
        print(f'PASS provider-icon slots: Tab 15pt and Agents row 18pt draw Variant 2 (overlap {evidence["overlap"]}), '
              f'codex/claude/pi keep their own marks', flush=True)

        # Two columns, Favorites, and the floating columns all mount the same 18pt mark.
        self.command('row-action', session=agy, title='收藏')
        until(lambda s: next(r['favorite'] for r in chrome(s)['agentRows'] if r['id'] == agy))
        for layout, listed, floating in (('twoColumn', None, False), ('singleColumn', favorites, False), ('twoColumn', favorites, True)):
            label = f'{layout}/{"Favorites" if listed else "Space"}/{"floating" if floating else "docked"}'
            self.command('preferences', sidebarLayout=layout)
            if listed: self.command('row-action', space=listed)
            if floating:
                self.command('click-ax', identifier='corral.sidebar.toggle', native=True)
                state = until(lambda s: chrome(s)['collapsed'])
                expand = next(c for c in chrome(state)['controls'] if c['id'] == 'corral.sidebar.expand')
                self.command('pointer', path=[[*middle(expand['frame']), 400]])
                until(lambda s: chrome(s)['floating'], 3)
            state = until(lambda s: marks(s, 'agents', 'antigravity') and chrome(s)['twoColumn'] == (layout == 'twoColumn') and chrome(s)['floating'] == floating, op='marks')
            evidence['overlap'][label] = variant_two(marks(state, 'agents', 'antigravity')[0], 18, label)
            if floating:
                self.command('click-ax', identifier='corral.sidebar.expand', native=True)
                until(lambda s: not chrome(s)['collapsed'] and not chrome(s)['floating'])
        self.command('preferences', sidebarLayout='singleColumn')
        self.command('row-action', space='00000000-0000-0000-0000-000000000001')
        until(lambda s: any(r['id'] == agy for r in chrome(s)['agentRows']))
        print(f'PASS provider-icon lists: two columns, Favorites and the floating columns draw Variant 2 {evidence["overlap"]}', flush=True)

        # The mounted Tab follows the session's activity and the theme in place. Its title is the session's, which the
        # corpus titles also rename (and a new title rebuilds a Tab by design), so it takes a title of its own first.
        tab = self.command('state')['workspace']['activeTabId']
        self.command('rename-tab', tab=tab, title='Antigravity probe')
        state = until(lambda s: (lambda m: m and m[0]['tab'] == 'Antigravity probe')(marks(s, 'tab', 'antigravity')), op='marks')
        mark = marks(state, 'tab', 'antigravity')[0]
        identity, host, steps = mark['identity'], mark['host'], []
        def step(activity, theme, tint, alpha):
            if activity: retitle(activity)
            if theme: self.command('preferences', theme=theme)
            state = until(lambda s: (lambda m: m and m[0]['tint'] == tint and abs(m[0]['alpha'] - alpha) < .01)(marks(s, 'tab', 'antigravity')), op='marks')
            mark = marks(state, 'tab', 'antigravity')[0]
            assert (mark['identity'], mark['host']) == (identity, host), ('the Tab or its mark was rebuilt', activity, theme)
            # Idle after work reads as done (finished) in the list; both are inactive.
            assert activity is None or status(state, agy) in ({activity, 'done'} if activity == 'idle' else {activity}), ('the row did not follow', status(state, agy))
            variant_two(mark, 15, f'{activity}/{theme}')
            steps.append({'activity': activity, 'theme': theme, 'tint': mark['tint'], 'alpha': round(mark['alpha'], 2)})
        step('working', None, '3A3835', 1)
        step('idle', None, '3A3835', .4)
        step('working', None, '3A3835', 1)
        step(None, 'dark', 'E5E7EB', 1)
        step('idle', None, 'E5E7EB', .65)
        step(None, 'light', '3A3835', .4)
        step('working', None, '3A3835', 1)
        evidence['steps'] = steps
        print(f'PASS provider-icon live Tab: one mounted Tab and mark followed working/idle and Light/Dark in place {steps}', flush=True)
        (self.directory / 'provider-icon.json').write_text(json.dumps(evidence, indent=2))
        self.write_case_summary()

    def write_case_summary(self):
        (self.directory/'summary.json').write_text(json.dumps({'status':'PASS_APP_LOCAL', 'case':self.case,
            'identity':self.identity, 'commands':len(self.receipts)},ensure_ascii=False,indent=2))

    def input_checks(self, suffix):
        path = self.directory / ('input-'+suffix+'.bin')
        baseline = path.read_bytes()
        for text,plain,code,modifiers,expected in [
            ('x','x',7,0,b'x'), ('\r','\r',36,0,b'\r'), ('\t','\t',48,0,b'\t'),
            ('\x1b','\x1b',53,0,b'\x1b'), ('\uf700','\uf700',126,0,b'\x1b[A'),
            ('\uf701','\uf701',125,0,b'\x1b[B'), ('\uf702','\uf702',123,0,b'\x1b[D'),
            ('\uf703','\uf703',124,0,b'\x1b[C'),
            ('\x03','c',8,1<<18,b'\x03'), ('\x04','d',2,1<<18,b'\x04')]:
            self.command('key',text=text,plain=plain,code=code,modifiers=modifiers)
            baseline += expected
            wait_for(lambda:path.read_bytes() == baseline, 5)
        for preedit, committed in [('zhong', '中文'), ('にほんご', '日本語')]:
            self.command('ime',ref=self.refs[suffix],marked=preedit)
            assert path.read_bytes() == baseline, 'IME preedit must not escape to the server'
            state = self.command('ime',ref=self.refs[suffix],marked=committed,commit=committed)
            baseline += committed.encode()
            wait_for(lambda:path.read_bytes()==baseline, 5)
            assert not self.view(state,suffix)['markedText']
        self.command('clipboard',text='two lines\nwithout enter')
        self.command('key',text='v',plain='v',code=9,modifiers=1<<20)
        baseline += b'two lines\nwithout enter'
        wait_for(lambda:path.read_bytes()==baseline,5)
        file_path = self.directory / 'a file.txt'
        file_path.write_text('isolated paste fixture')
        self.command('clipboard',file=str(file_path))
        self.command('key',text='v',plain='v',code=9,modifiers=1<<20)
        wait_for(lambda:len(path.read_bytes())>len(baseline),5)
        file_input = path.read_bytes()[len(baseline):].decode()
        # NSURL may canonically spell /private/tmp as /tmp. Require one quoted
        # path to the same real file, with no trailing Enter or extra argument.
        assert file_input.startswith("'") and file_input.endswith("'") and '\n' not in file_input
        arguments = shlex.split(file_input)
        assert len(arguments) == 1 and os.path.samefile(arguments[0], file_path)
        baseline += file_input.encode()
        from PIL import Image
        image = self.directory / 'paste.png'
        Image.new('RGB',(2,2),(120,80,30)).save(image)
        self.command('clipboard',image=str(image))
        self.command('key',text='\x16',plain='v',code=9,modifiers=1<<18)
        wait_for(lambda:len(path.read_bytes())>len(baseline),5)
        added = path.read_bytes()[len(baseline):].decode()
        assert added.startswith("'") and added.endswith(".png'"), repr(added)
        pasted = Image.open(added[1:-1]).convert('RGBA')
        expected = Image.open(image).convert('RGBA')
        assert pasted.size == expected.size and pasted.tobytes() == expected.tobytes()
        Path(added[1:-1]).unlink()
        print('PASS PTY keys/Enter/Tab/Esc/arrows/Ctrl+C/D, IME composition, text/file/image paste',flush=True)

    def cleanup(self):
        self.stop_pty_sampler()
        for process in reversed(self.processes):
            if process.poll() is None:
                process.terminate()
                try: process.wait(timeout=5)
                except subprocess.TimeoutExpired: process.kill(); process.wait(timeout=3)
        if self.socket.exists():
            self.tmux('kill-server')
        (self.directory / 'pi-session.jsonl').unlink(missing_ok=True)
        (self.directory / 'identity.json').write_text(json.dumps(getattr(self, 'identity', {}), indent=2))
        (self.directory / 'commands.json').write_text(json.dumps(self.receipts, ensure_ascii=False, indent=2))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--legacy-root', type=Path, required=True)
    parser.add_argument('--smoke', action='store_true')
    parser.add_argument('--case', choices=['parity','many-sessions','many-sessions-stress','window-resize','sidebar-hover','sidebar-occupancy','sidebar-pick','provider-icon','session-liveness','mouse-drag-backlog','pi-scrollbar-drag','mobile-shared-anchor','mobile-resize-repro'], default='parity')
    parser.add_argument('--no-resize', action='store_true')
    parser.add_argument('--server-binary', type=Path)
    parser.add_argument('--pi-session', type=Path, help='Pi transcript copied privately for pi-scrollbar-drag')
    parser.add_argument('--runtime-root', type=Path, help='private accepted nodeprobe runtime directory')
    parser.add_argument('--app-binary', type=Path, help='candidate CorralApp executable')
    args = parser.parse_args()
    assert args.case not in ('pi-scrollbar-drag', 'mobile-shared-anchor', 'mobile-resize-repro') or args.pi_session, '--pi-session is required'
    run = Run(args.legacy_root, args.case, args.no_resize, args.server_binary, args.pi_session, args.runtime_root, args.app_binary)
    try:
        run.start()
        if args.smoke: print('CAPTURE', run.capture('initial', run.state), flush=True)
        elif args.case == 'session-liveness': run.run_session_liveness()
        elif args.case.startswith('many-sessions'): run.run_many_sessions()
        elif args.case == 'window-resize': run.run_window_resize()
        elif args.case == 'sidebar-hover': run.run_sidebar_hover()
        elif args.case == 'sidebar-occupancy': run.run_sidebar_occupancy()
        elif args.case == 'sidebar-pick': run.run_sidebar_pick()
        elif args.case == 'provider-icon': run.run_provider_icon()
        elif args.case == 'mouse-drag-backlog': run.run_mouse_drag_backlog()
        elif args.case == 'pi-scrollbar-drag': run.run_pi_scrollbar_drag()
        elif args.case == 'mobile-shared-anchor': run.run_mobile_shared_anchor()
        elif args.case == 'mobile-resize-repro': run.run_mobile_resize_repro()
        else: run.run_suite()
    except Exception:
        (run.directory/'failure.txt').write_text(traceback.format_exc())
        (run.directory/'summary.json').write_text(json.dumps({'status': 'FAIL', 'identity': getattr(run,'identity',{}),
            'lastCommand': run.receipts[-1].get('command') if run.receipts else None}, indent=2))
        raise
    finally:
        run.cleanup()


if __name__ == '__main__':
    main()
