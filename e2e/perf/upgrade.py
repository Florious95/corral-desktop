#!/usr/bin/env python3
"""An older Corral service is running; the shipped install script puts the new one in its place.

  upgrade.py <new resources> <install script> <new marker> <old resources> <old marker> [--expect red]

Four homes, one after the other, each with the old files, a token, an upload and the old service
running, and an unrelated program of the same name beside it:
  service  the new service has one wrong byte: refused before the old one is stopped
  probe    the same for the probe
  whole    a good package: five files, marker, nothing else touched; again: nothing changes
  half     the script is killed between two files: no new marker; again: everything is there

"--expect red" is for an install script that does not check the service: only "service" may fail.
Loopback-only Linux namespace, declared by CORRAL_WSL_PRIVATE_NAMESPACE=1 (see pair-distro.sh):
the 9900 used in here is the namespace's own and not the computer's.
"""
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

FILES = {'agentmirrord-linux-amd64': '.local/bin/agentmirrord', 'nodeprobe-linux-amd64': '.local/bin/nodeprobe',
         'nodeprobe-providers.tsv': 'tools/nodeprobe/fixtures/providers.tsv',
         'nodeprobe-titles.tsv': 'tools/nodeprobe/fixtures/titles.tsv',
         'nodeprobe-pi-activity.js': '.pi/agent/extensions/nodeprobe-pi-activity.js'}
results = []


def check(scene, label, ok):
    results.append((scene, bool(ok)))
    print('PASS' if ok else 'FAIL', scene.ljust(8), label, flush=True)


class Home:
    def __init__(self, root, new, script, marker, old, old_marker):
        self.new, self.script, self.marker, self.old, self.old_marker = new, script, marker, old, old_marker
        self.root, self.home = root, root / 'home'
        self.version = self.home / '.local/bin/agentmirrord.version'
        for name, place in FILES.items():
            path = self.home / place
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(old / name, path)
            path.chmod(0o755)
        self.version.write_text(old_marker + '\n')
        state, uploads = self.home / '.config/corral', self.home / 'Downloads/corral-uploads'
        state.mkdir(parents=True, mode=0o700)
        uploads.mkdir(parents=True)
        self.mine = {state / 'token': secrets.token_hex(16).encode(), uploads / 'picture.png': b'an upload'}
        for path, data in self.mine.items():
            path.write_bytes(data)
        self.env = dict(HOME=str(self.home), PATH='/usr/bin:/bin', LANG='C.UTF-8')
        at = {name: str(self.home / place) for name, place in FILES.items()}
        run = dict(self.env, AGENTMIRROR_NODEPROBE_BIN=at['nodeprobe-linux-amd64'], NODEPROBE_FIXTURES=at['nodeprobe-titles.tsv'],
                   NODEPROBE_PROVIDERS=at['nodeprobe-providers.tsv'], AGENTMIRROR_NODEPROBE_PI_EXTENSION=at['nodeprobe-pi-activity.js'])
        # Exactly how the app starts it: the install script tells its own service by these arguments.
        self.service = subprocess.Popen([at['agentmirrord-linux-amd64'], '-listen', '127.0.0.1:9900', '-token', self.mine[state / 'token'].decode(),
                                         '-state-dir', str(state), '-upload-dir', str(uploads)], env=run, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        other = root / 'agentmirrord'
        shutil.copy2('/bin/bash', other) # not "sleep": on newer systems that is one program for many names and refuses this one
        self.other = subprocess.Popen([other, '-c', 'read x'], stdin=subprocess.PIPE, env=self.env)
        for _ in range(100):
            try:
                with urllib.request.urlopen('http://127.0.0.1:9900/pair/whoami', timeout=.3) as answer:
                    if answer.status == 200:
                        return
            except OSError:
                if self.service.poll() is not None:
                    break
                time.sleep(.1)
        raise SystemExit('the old service did not start')

    def install(self, wrong=None, path=None):
        given = []
        for name in ('agentmirrord-linux-amd64', 'nodeprobe-linux-amd64'):
            source = self.new / name
            if name == wrong: # the same size, one byte changed
                data = bytearray(source.read_bytes())
                data[len(data) // 2] ^= 0xff
                source = self.root / name
                source.write_bytes(data)
            given.append(str(source))
        env = dict(self.env, PATH=path) if path else self.env
        return subprocess.run(['sh', '-c', self.script, 'corral-wsl-install', *given], env=env, timeout=40, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode

    def holds(self, resources):
        return all((self.home / place).read_bytes() == (resources / name).read_bytes() for name, place in FILES.items())

    def marked(self):
        return self.version.read_text().strip() if self.version.exists() else None

    def stopped(self):
        try:
            self.service.wait(timeout=3)
            return True
        except subprocess.TimeoutExpired:
            return False

    def identities(self):
        paths = [self.version, *(self.home / place for place in FILES.values()), *self.mine]
        return [(s.st_ino, s.st_mtime_ns, s.st_size) for s in (p.stat() for p in paths)]

    def kept(self):
        return all(path.exists() and path.read_bytes() == data for path, data in self.mine.items()) and self.other.poll() is None

    def close(self):
        for process in (self.service, self.other):
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)


def refused(home, scene, wrong):
    code = home.install(wrong=wrong)
    check(scene, 'one wrong byte is refused', code != 0)
    check(scene, 'the old service is still running', home.service.poll() is None)
    check(scene, 'the old marker and files are untouched', home.marked() == home.old_marker and home.holds(home.old))
    check(scene, 'token, upload and the unrelated program are untouched', home.kept())


def finished(home, scene):
    check(scene, 'the install ends well', home.install() == 0)
    check(scene, 'the old service has stopped', home.stopped())
    check(scene, 'the marker is ' + home.marker, home.marked() == home.marker)
    check(scene, 'five files are those of the package', home.holds(home.new))
    check(scene, 'token, upload and the unrelated program are untouched', home.kept())
    before = home.identities()
    code = home.install()
    check(scene, 'installing again changes nothing', code == 0 and home.identities() == before)


def killed(home, scene):
    # Its second "mv" puts the second file in place: end the script right there, as a closed laptop would.
    shim = home.root / 'shim'
    shim.mkdir()
    (shim / 'mv').write_text(f'#!/bin/sh\nn=$(cat {shim}/n 2>/dev/null || echo 0)\nn=$((n + 1))\necho $n > {shim}/n\n[ "$n" != 2 ] || {{ kill -KILL "$PPID"; exit 1; }}\nexec /bin/mv "$@"\n')
    (shim / 'mv').chmod(0o755)
    code = home.install(path=f'{shim}:/usr/bin:/bin')
    check(scene, 'the script was cut off half way', code != 0 and (shim / 'n').read_text().strip() == '2')
    check(scene, 'no new marker is left behind', home.marked() != home.marker)
    finished(home, scene)


def main(new, script, marker, old, old_marker, expect='green'):
    if not (sys.platform == 'linux' and os.environ.get('CORRAL_WSL_PRIVATE_NAMESPACE') == '1' and {name for _, name in socket.if_nameindex()} == {'lo'}):
        raise SystemExit('refusing: not a private Linux namespace with loopback only')
    if marker == old_marker:
        raise SystemExit('both packages carry the same marker')
    new, old, script = Path(new).resolve(), Path(old).resolve(), Path(script).read_text()
    scenes = {'service': lambda h, s: refused(h, s, 'agentmirrord-linux-amd64'), 'probe': lambda h, s: refused(h, s, 'nodeprobe-linux-amd64'), 'whole': finished, 'half': killed}
    for name, scene in scenes.items():
        with tempfile.TemporaryDirectory(prefix='corral-upgrade-') as tmp:
            home = Home(Path(tmp), new, script, marker, old, old_marker)
            try:
                scene(home, name)
            finally:
                home.close()
    bad = {scene for scene, ok in results if not ok}
    fine = bad == ({'service'} if expect == 'red' else set())
    print(f'{old_marker} to {marker}: {sum(ok for _, ok in results)}/{len(results)} passed, expected {expect}: {"yes" if fine else "NO"}')
    return 0 if fine else 1


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if a not in ('--expect', 'red')]
    if len(args) != 5:
        raise SystemExit(__doc__)
    sys.exit(main(*args, expect='red' if '--expect' in sys.argv else 'green'))
