#!/usr/bin/env python3
"""Run the real Rust-generated WSL installer against a disposable Ubuntu home."""
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import socket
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
    # Query the process's network namespace. An inherited /sys mount may show the host.
    isolated = Path("/.dockerenv").is_file() or os.environ.get("CORRAL_WSL_PRIVATE_NAMESPACE") == "1"
    if not (__debug__ and sys.platform == "linux" and platform.machine() == "x86_64" and isolated
            and {name for _, name in socket.if_nameindex()} == {"lo"}):
        raise SystemExit("Requires Linux/amd64 with assertions and loopback only: --network none Docker "
                         "or an explicitly declared private PID/network namespace")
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
        expected = {'agentmirrord-linux-amd64': daemon, 'nodeprobe-linux-amd64': probe,
                    'nodeprobe-providers.tsv': home / 'tools/nodeprobe/fixtures/providers.tsv',
                    'nodeprobe-titles.tsv': home / 'tools/nodeprobe/fixtures/titles.tsv',
                    'nodeprobe-pi-activity.js': home / '.pi/agent/extensions/nodeprobe-pi-activity.js'}
        for name, path in expected.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(baseline / name, path)
        daemon.chmod(0o755)
        probe.chmod(0o755)
        env = dict(HOME=str(home), PATH='/usr/bin:/bin', LANG='C.UTF-8')
        old_env = dict(env, AGENTMIRROR_NODEPROBE_BIN=str(probe), NODEPROBE_FIXTURES=str(expected['nodeprobe-titles.tsv']),
                       NODEPROBE_PROVIDERS=str(expected['nodeprobe-providers.tsv']),
                       AGENTMIRROR_NODEPROBE_PI_EXTENSION=str(expected['nodeprobe-pi-activity.js']),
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
            version = tomllib.loads(cargo.read_text())['package']['version']
            assert marker.read_text() == version + markers[0] + '\n'
            for name, path in expected.items():
                assert path.read_bytes() == (resources / name).read_bytes(), path

            def identities():
                return [(st.st_ino, st.st_mtime_ns) for st in (p.stat() for p in [marker, *expected.values()])]

            before = identities()
            subprocess.run([*invoke, resources / 'nodeprobe-linux-amd64'], check=True, env=env, timeout=5)
            assert before == identities()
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
