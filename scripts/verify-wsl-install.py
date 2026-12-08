#!/usr/bin/env python3
"""Run the real Rust-generated WSL installer against a disposable Ubuntu home."""
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import tomllib
import urllib.request


def installer(root, resources, rust_source, cargo_manifest):
    source = rust_source.read_text()
    names = 'AGENTMIRRORD_NAME|AGENTMIRRORD_VERSION|NODEPROBE_SHA256|PROVIDERS_TSV|TITLES_TSV|PI_PROBE_SOURCE'
    constants = '\n'.join(re.findall(rf'^const (?:{names}): &str = [^\n]+$', source, re.M))
    constants = constants.replace('"../resources/', f'"{resources}/')
    start = source.index('fn install_script()')
    end = source.index('#[cfg(windows)]\nfn install_wsl_service_windows', start)
    code = constants + '\n' + source[start:end].replace('#[cfg(any(windows, test))]\n', '')
    code += '\nfn main() { print!("{}", install_script()); }\n'
    rs, generator = root / 'generated.rs', root / 'generator'
    rs.write_text(code)
    version = tomllib.loads(cargo_manifest.read_text())['package']['version']
    subprocess.run(['rustc', '-o', generator, rs], check=True, env={**os.environ, 'CARGO_PKG_VERSION': version})
    return subprocess.check_output([generator], text=True)


def main(resources, baseline, wsl, cargo, old_version='0.1.15+pi-c28855ea-v1'):
    if not (sys.platform == 'linux' and platform.machine() == 'x86_64' and Path('/.dockerenv').is_file()
            and {p.name for p in Path('/sys/class/net').iterdir()} == {'lo'}):
        raise SystemExit('Run only inside isolated Linux/amd64 Docker with --network none and no published ports')
    with tempfile.TemporaryDirectory(prefix='corral-install-') as tmp:
        root = Path(tmp)
        home = root / 'home'
        bin_dir = home / '.local/bin'
        bin_dir.mkdir(parents=True)
        daemon = bin_dir / 'agentmirrord'
        probe = bin_dir / 'nodeprobe'
        marker = daemon.with_suffix('.version')
        markers = re.findall(r'\+wsl-[\w-]+', wsl.read_text())
        assert len(markers) == 1, markers
        assert not old_version.endswith(markers[0]), 'fixture already reports the current revision'
        marker.write_text(old_version)
        shutil.copy2(baseline / 'agentmirrord-linux-amd64', daemon)
        shutil.copy2(baseline / 'nodeprobe-linux-amd64', probe)
        daemon.chmod(0o755)
        probe.chmod(0o755)
        env = dict(HOME=str(home), PATH='/usr/bin:/bin', LANG='C.UTF-8')
        old_env = dict(env, AGENTMIRROR_NODEPROBE_BIN=str(probe), NODEPROBE_FIXTURES=str(baseline / 'nodeprobe-titles.tsv'),
                       NODEPROBE_PROVIDERS=str(baseline / 'nodeprobe-providers.tsv'),
                       AGENTMIRROR_NODEPROBE_PI_EXTENSION=str(baseline / 'nodeprobe-pi-activity.js'),
                       AGENTMIRROR_STATE_DIR=str(root / 'state'), AGENTMIRROR_UPLOAD_DIR=str(root / 'uploads'))
        # Use the actual predecessor argv only in the isolated loopback namespace.
        port = 9900
        args = [daemon, '-listen', f'127.0.0.1:{port}', '-token', secrets.token_urlsafe(24)]
        if '+wsl-' in old_version:
            args += ['-state-dir', home / '.config/corral', '-upload-dir', home / 'Downloads/corral-uploads']
        managed = subprocess.Popen(args, env=old_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        foreign = root / 'agentmirrord'
        shutil.copy2('/bin/sleep', foreign)
        sibling = subprocess.Popen([foreign, '60'], env=env)
        try:
            for _ in range(90):
                assert managed.poll() is None, managed.returncode
                try:
                    with urllib.request.urlopen(f'http://127.0.0.1:{port}/pair/whoami', timeout=.2) as response:
                        assert response.status == 200
                    break
                except OSError:
                    time.sleep(.1)
            else:
                raise AssertionError('old managed daemon did not start')
            install = installer(root, resources, wsl, cargo)
            invoke = ['sh', '-c', install, 'verify', resources / 'agentmirrord-linux-amd64']
            corrupted_probe = root / 'corrupted-probe'
            corrupted_probe.write_bytes(b'invalid nodeprobe fixture\n')
            bad = subprocess.run([*invoke, corrupted_probe], env=env, timeout=5)
            assert (bad.returncode and managed.poll() is None and marker.read_text() == old_version), (
                bad.returncode, managed.poll(), marker.read_text())
            subprocess.run([*invoke, resources / 'nodeprobe-linux-amd64'], check=True, env=env, timeout=14)
            managed.wait(timeout=3)
            assert sibling.poll() is None, 'an unrelated executable of the same basename was stopped'
            assert marker.read_text().strip().endswith(markers[0])
            expected = {'agentmirrord-linux-amd64': daemon, 'nodeprobe-linux-amd64': probe,
                        'nodeprobe-providers.tsv': home / 'tools/nodeprobe/fixtures/providers.tsv',
                        'nodeprobe-titles.tsv': home / 'tools/nodeprobe/fixtures/titles.tsv',
                        'nodeprobe-pi-activity.js': home / '.pi/agent/extensions/nodeprobe-pi-activity.js'}
            for name, path in expected.items():
                assert path.read_bytes() == (resources / name).read_bytes(), path
            before = tuple(path.stat().st_ino for path in [marker, *expected.values()])
            subprocess.run([*invoke, resources / 'nodeprobe-linux-amd64'], check=True, env=env, timeout=5)
            assert before == tuple(path.stat().st_ino for path in [marker, *expected.values()])
            print(f'PASS: real {old_version} daemon running; bad probe rejected before stop; new package stops only managed daemon, installs exact bytes, publishes marker and repeats without overwriting', flush=True)
        finally:
            for process in (managed, sibling):
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=2)


if __name__ == '__main__':
    main(*(Path(path).resolve() for path in sys.argv[1:5]), *sys.argv[5:])
