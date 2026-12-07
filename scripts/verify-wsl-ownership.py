#!/usr/bin/env python3
"""Run the actual installer in a disposable home; supply only the supervisor/procfs inputs."""
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import threading


if __name__ == '__main__':
    resources, wsl, cargo = (Path(path).resolve() for path in sys.argv[1:])
    generate = runpy.run_path(str(Path(__file__).with_name('verify-wsl-install.py')))['installer']
    with tempfile.TemporaryDirectory(prefix='corral-ownership-') as tmp:
        root = Path(tmp).resolve()
        fake_bin = root / 'bin'
        fake_bin.mkdir()
        commands = {
            'pgrep': 'if [ -n "$FAKE_PGREP_EXIT" ]; then exit "$FAKE_PGREP_EXIT"; fi; '
                     'kill -0 "$FAKE_PID" 2>/dev/null || exit 1; printf "%s\\n" "$FAKE_PID"',
            'systemctl': 'if [ "$1" = "$FAKE_SYSTEMD_SCOPE" ]; then echo loaded; else echo not-found; fi',
        }
        if not shutil.which('sha256sum'):
            commands['sha256sum'] = 'exec shasum -a 256 "$@"'
        for name, body in commands.items():
            path = fake_bin / name
            path.write_text(f'#!/bin/sh\n{body}\n')
            path.chmod(0o755)
        actual = generate(root, resources, wsl, cargo)
        cases = [
            ('system unit', 78, '--system', '/system.slice/agentmirrord.service', False),
            ('user unit', 78, '--user', '/user.slice/user@1000.service/app.slice/agentmirrord.service', False),
            ('inactive user unit file', 78, '', '/init.scope', False),
            ('custom service with app-like argv', 78, '', '/system.slice/custom.service', True),
            ('custom user service', 78, '', '/user.slice/user@1000.service/app.slice/custom.service', True),
            ('foreign launch at managed path', 79, '', '/init.scope', False),
            ('ownership probe failure', 80, '', '/init.scope', False),
            ('previous foreground launch', 0, '', '/user.slice/user@1000.service/session.scope', True),
            ('current foreground launch', 0, '', '/init.scope', True),
            ('no existing service', 0, '', '/init.scope', False),
        ]
        for case, expected, scope, cgroup, owned in cases:
            home = root / case
            target = home / '.local/bin/agentmirrord'
            target.parent.mkdir(parents=True)
            target.write_bytes(b'old daemon')
            target.chmod(0o755)
            marker = target.with_suffix('.version')
            marker.write_text('0.1.15+pi-c28855ea-v1\n')
            probe = target.with_name('nodeprobe')
            probe.write_bytes(b'old probe')
            if case == 'inactive user unit file':
                unit = home / '.config/systemd/user/agentmirrord.service'
                unit.parent.mkdir(parents=True)
                unit.write_text('[Service]\n')
            procfs = home / 'proc'
            process = subprocess.Popen(['/bin/sleep', '60'])
            waiter = threading.Thread(target=process.wait)
            waiter.start()
            try:
                proc = procfs / str(process.pid)
                proc.mkdir(parents=True)
                (proc / 'exe').symlink_to(target)
                (proc / 'cgroup').write_text(f'0::{cgroup}\n')
                cli = ['agentmirrord', '-listen', '127.0.0.1:9900' if owned else '0.0.0.0:9900', '-token', 'fixture']
                if case == 'current foreground launch':
                    cli[0] = str(target)
                    cli += ['-state-dir', str(home / '.config/corral'), '-upload-dir', str(home / 'Downloads/corral-uploads')]
                (proc / 'cmdline').write_bytes(('\0'.join(cli) + '\0').encode())
                env = dict(HOME=str(home), PATH=f'{fake_bin}:{os.environ["PATH"]}',
                           FAKE_PID=str(process.pid), FAKE_SYSTEMD_SCOPE=scope,
                           FAKE_PGREP_EXIT={'no existing service': '1', 'ownership probe failure': '3'}.get(case, ''))
                # Only kernel lookups are pointed at the fixture. The temp
                # filesystem mutations and TERM sent to a real child aren't mocked.
                result = subprocess.run(['sh', '-c', actual.replace('/proc/', f'{procfs}/'), 'verify',
                                         resources / 'agentmirrord-linux-amd64', resources / 'nodeprobe-linux-amd64'],
                                        env=env, timeout=15)
                alive = process.poll() is None
                assert result.returncode == expected, (case, result.returncode, expected, alive, target.read_bytes()[:24])
                if expected:
                    assert alive, f'{case}: received TERM'
                    assert target.read_bytes() == b'old daemon'
                    assert probe.read_bytes() == b'old probe'
                    assert marker.read_text() == '0.1.15+pi-c28855ea-v1\n'
                    assert not (home / 'tools').exists() and not (home / '.pi').exists()
                else:
                    if owned:
                        waiter.join(timeout=2)
                        assert process.returncode == -15
                    else:
                        assert alive, 'no detected daemon means no TERM'
                    assert target.read_bytes() == (resources / 'agentmirrord-linux-amd64').read_bytes()
                    assert probe.read_bytes() == (resources / 'nodeprobe-linux-amd64').read_bytes()
                print(f'PASS: {case} (exit {expected})', flush=True)
            finally:
                if process.poll() is None:
                    process.terminate()
                waiter.join()
