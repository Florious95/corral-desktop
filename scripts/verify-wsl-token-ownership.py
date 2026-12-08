#!/usr/bin/env python3
"""Run the exact 0.1.15 migrator and old/new Rust token paths in isolated Linux."""
import base64
import http.client
import json
import os
import platform
from pathlib import Path
import re
import secrets
import shutil
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time

UID = GID = 42317


def read_script(source):
    return re.search(r'const TOKEN_READ_SCRIPT: &str = r#"([\s\S]*?)"#;', source).group(1)


def driver(source_path, output, candidate):
    source = source_path.read_text()
    source = re.sub(r'^#\[cfg\([^\n]+\)\]\n', '', source, flags=re.M)
    start = source.index('const TOKEN_PATH_GUARD' if candidate else 'const TOKEN_READ_SCRIPT')
    end = source.index('fn service_process_ready', start)
    token = source[start:end]
    token = re.sub(r'include_str!\("([^"]+)"\)', lambda m: f'include_str!({json.dumps(str(source_path.parent / m[1]))})', token)
    start = source.index('fn normalize_service_token')
    end = source.index('fn check_windows_environment', start)
    normalize = source[start:end]
    start = source.index('fn generate_service_token')
    end = source.index('const SERVICE_START_SCRIPT', start)
    generator = source[start:end]
    adapter = r'''
use std::os::unix::process::CommandExt;
use std::process::{Command, Output};
mod getrandom {
    use std::io::Read;
    pub fn fill(bytes: &mut [u8]) -> std::io::Result<()> {
        std::fs::File::open("/dev/urandom")?.read_exact(bytes)
    }
}
fn run_wsl(args: &[&str]) -> Result<Output, String> {
    let (root, tail) = match args {
        ["-d", "Ubuntu-24.04", "-e", tail @ ..] => (false, tail),
        ["-d", "Ubuntu-24.04", "-u", "root", "-e", tail @ ..] => (true, tail),
        _ => panic!("unexpected distro/exec selection"),
    };
    if root {
        assert_eq!(&tail[..4], &["/usr/bin/python3", "-I", "-S", "-c"]);
        assert!(!std::env::var_os("NO_ROOT").is_some(), "unexpected privileged repair");
    }
    if tail.starts_with(&["/usr/bin/test", "-x", "/usr/bin/python3"]) && std::env::var_os("NO_PYTHON").is_some() {
        return Command::new("/bin/false").output().map_err(|e| e.to_string());
    }
    let home = std::env::var("FIXTURE_HOME").unwrap();
    let mut cmd = Command::new(tail[0]);
    cmd.args(&tail[1..]).env_clear().env("HOME", if root { "/root" } else { &home }).env("PATH", "/usr/bin:/bin");
    if !root && std::env::var_os("DEFAULT_ROOT").is_none() { cmd.uid(42317).gid(42317); }
    cmd.output().map_err(|e| e.to_string())
}
'''
    call = 'ensure_wsl_service_token("Ubuntu-24.04"' + (', std::env::var_os("MANAGED").is_some()' if candidate else '') + ')'
    main = 'fn main() { match ' + call + ' { Ok(token) => print!("{token}"), Err(code) => { eprintln!("{code}"); std::process::exit(1); } } }'
    rs = output.with_suffix('.rs')
    rs.write_text('\n'.join([adapter, normalize, generator, token, main]))
    subprocess.run(['rustc', '--edition=2021', '-o', output, rs], check=True)


def authenticate(port, token):
    with socket.create_connection(('127.0.0.1', port), 5) as sock, sock.makefile('rb') as reader:
        key = base64.b64encode(secrets.token_bytes(16)).decode()
        sock.sendall((f'GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
                      f'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {key}\r\n\r\n').encode())
        assert reader.readline().startswith(b'HTTP/1.1 101 ')
        for line in reader:
            if line == b'\r\n':
                break
        payload = json.dumps({'v': 1, 'type': 'auth', 'payload': {'token': token}}).encode()
        mask = secrets.token_bytes(4)
        assert len(payload) < 126
        sock.sendall(bytes((0x81, 0x80 | len(payload))) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
        opcode, length = reader.read(2)
        assert opcode == 0x81
        if length == 126:
            length = struct.unpack('>H', reader.read(2))[0]
        frame = json.loads(reader.read(length))
        assert frame['type'] == 'auth_ack' and frame['payload']['ok'] is True


def start_daemon(resources, home, token, uid=UID, gid=GID):
    with socket.socket() as portfinder:
        portfinder.bind(('127.0.0.1', 0))
        port = portfinder.getsockname()[1]
    assert port != 9900
    env = dict(HOME=str(home), PATH='/usr/bin:/bin', AGENTMIRROR_NODEPROBE_BIN=str(resources / 'nodeprobe-linux-amd64'),
               NODEPROBE_FIXTURES=str(resources / 'nodeprobe-titles.tsv'), NODEPROBE_PROVIDERS=str(resources / 'nodeprobe-providers.tsv'),
               AGENTMIRROR_NODEPROBE_PI_EXTENSION=str(resources / 'nodeprobe-pi-activity.js'))
    proc = subprocess.Popen([resources / 'agentmirrord-linux-amd64', '-listen', f'127.0.0.1:{port}', '-token', token,
                             '-state-dir', home / '.config/corral', '-upload-dir', home / 'Downloads/corral-uploads'],
                            env=env, user=uid, group=gid, extra_groups=[], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(80):
            assert proc.poll() is None, proc.returncode
            conn = http.client.HTTPConnection('127.0.0.1', port, timeout=.2)
            try:
                conn.request('GET', '/pair/whoami')
                if conn.getresponse().status == 200:
                    break
            except OSError:
                pass
            finally:
                conn.close()
            time.sleep(.1)
        else:
            raise AssertionError('daemon readiness timed out')
        authenticate(port, token)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=2)


def verify(root, resources, legacy, red, green):
    home = root / 'home'
    config = home / '.config'
    corral = config / 'corral'
    token_path = corral / 'token'
    username = 'corral-token-fixture'
    subprocess.run(['useradd', '-u', str(UID), '-U', '-d', home, username], check=True)
    token = secrets.token_hex(16)
    original = (token + '\n').encode()

    def empty_home():
        if home.is_symlink():
            home.unlink()
        elif home.exists():
            shutil.rmtree(home)
        home.mkdir(mode=0o700)
        os.chown(home, UID, GID)

    def migrate(mask):
        empty_home()
        source = config / 'agentmirror/token'
        source.parent.mkdir(parents=True)
        os.chown(config, UID, GID)
        source.write_bytes(original)
        p = subprocess.run(['sh', '-c', f'umask {mask}\n' + legacy], env=dict(HOME=str(home), PATH='/usr/bin:/bin'),
                           check=True, capture_output=True)
        assert p.stdout == original and token_path.read_bytes() == original
        assert corral.stat().st_uid == token_path.stat().st_uid == 0
        assert stat.S_IMODE(token_path.stat().st_mode) == 0o600

    def run(binary, expect=None, fixture_home=home, **flags):
        result = subprocess.run([binary], env={**os.environ, 'FIXTURE_HOME': str(fixture_home), **flags},
                                capture_output=True, timeout=8, text=True)
        if expect is None:
            assert result.returncode == 0 and not result.stderr, result.stderr
            return result.stdout
        assert result.returncode == 1 and result.stderr.strip() == expect and not result.stdout, (result.returncode, result.stderr)

    def repaired(before):
        assert run(green) == token and token_path.read_bytes() == original and token_path.stat().st_ino == before
        assert (token_path.stat().st_uid, token_path.stat().st_gid, stat.S_IMODE(token_path.stat().st_mode)) == (UID, GID, 0o600)
        assert (corral.stat().st_uid, corral.stat().st_gid, stat.S_IMODE(corral.stat().st_mode)) == (UID, GID, 0o700)
        assert run(green, NO_ROOT='1') == token

    try:
        for mask, mode, error in [('022', 0o755, 'token_file_unavailable'), ('077', 0o700, 'token_file_write_failed')]:
            migrate(mask)
            assert stat.S_IMODE(corral.stat().st_mode) == mode
            run(red, error)
            repaired(token_path.stat().st_ino)
            start_daemon(resources, home, token)
            assert token_path.read_bytes() == original and config.stat().st_uid == UID
            print(f'RED {error}; GREEN exact old migration root:{mode:o}/600 → own 700/600, same inode/bytes, real ELF /pair/whoami and auth_ack')

        migrate('022')
        shutil.rmtree(config / 'agentmirror')
        os.chown(config, 0, 0)
        config.chmod(0o700)
        repaired(token_path.stat().st_ino)
        assert config.stat().st_uid == UID and stat.S_IMODE(config.stat().st_mode) == 0o700
        print('PASS narrow inaccessible root .config with only Corral')

        migrate('022')
        os.chown(config, 0, 0)
        config.chmod(0o755)
        sibling = config / 'unrelated'
        sibling.write_text('do not touch')
        repaired(token_path.stat().st_ino)
        assert config.stat().st_uid == sibling.stat().st_uid == 0
        assert stat.S_IMODE(config.stat().st_mode) == 0o755 and sibling.read_text() == 'do not touch'
        migrate('022')
        os.chown(config, 0, 0)
        config.chmod(0o700)
        run(green, 'token_file_unsafe')
        assert config.stat().st_uid == corral.stat().st_uid == token_path.stat().st_uid == 0
        assert token_path.read_bytes() == original
        print('PASS accessible foreign parent preserved; inaccessible unrelated parent fail-closed')

        empty_home()
        config.mkdir(mode=0o700)
        recovered = run(green)
        assert re.fullmatch('[A-Z2-7]{26}', recovered) and config.stat().st_uid == UID
        assert run(green, NO_ROOT='1') == recovered
        migrate('022')
        token_path.unlink()
        other_state = corral / 'unknown-state'
        other_state.touch()
        run(green, 'token_file_unsafe')
        assert corral.stat().st_uid == other_state.stat().st_uid == 0 and not token_path.exists()
        print('PASS empty root .config can recover; unidentified root state is not adopted')

        migrate('022')
        run(green, 'token_repair_python_unavailable', NO_PYTHON='1', NO_ROOT='1')
        assert token_path.stat().st_uid == 0 and token_path.read_bytes() == original
        os.chown(token_path, 65534, 65534)
        run(green, 'token_file_unsafe')
        assert token_path.stat().st_uid == 65534 and corral.stat().st_uid == 0
        print('PASS missing Python and unrelated file owner leave existing state untouched')

        migrate('022')
        oversized = b'x' * 259
        token_path.write_bytes(oversized)
        run(green, 'token_file_unsafe')
        assert token_path.stat().st_uid == corral.stat().st_uid == 0 and token_path.read_bytes() == oversized
        maximum = b'y' * 256 + b'\r\n'
        token_path.write_bytes(maximum)
        assert run(green) == 'y' * 256 and token_path.read_bytes() == maximum and token_path.stat().st_uid == UID
        print('PASS oversized root token refused without alteration; 256 bytes plus CRLF retained')

        outside = root / 'outside'
        outside.mkdir()
        other = outside / 'token'
        other.write_bytes(original)
        other.chmod(0o600)
        for path in (home, config, corral, token_path):
            migrate('022')
            if path.is_dir():
                shutil.rmtree(path)
                target = outside
            else:
                path.unlink()
                target = other
            path.symlink_to(target)
            # If a symlink is inside the inaccessible root directory, only
            # the privileged, inode-based layer can observe and refuse it.
            run(green, 'token_file_unsafe')
            assert path.is_symlink() and outside.stat().st_uid == other.stat().st_uid == 0
            assert other.read_bytes() == original
        migrate('022')
        token_path.unlink()
        os.link(other, token_path)
        run(green, 'token_file_unsafe')
        assert token_path.stat().st_nlink == 2 and other.stat().st_uid == corral.stat().st_uid == 0
        print('PASS HOME/.config/corral/token symlinks and cross-file hardlink fail-closed')

        empty_home()
        run(green, 'token_file_not_found', MANAGED='1', NO_ROOT='1')
        assert not config.exists()
        generated = run(green, NO_ROOT='1')
        assert re.fullmatch('[A-Z2-7]{26}', generated) and run(green, NO_ROOT='1') == generated
        assert stat.S_IMODE(config.stat().st_mode) == stat.S_IMODE(corral.stat().st_mode) == 0o700
        assert stat.S_IMODE(token_path.stat().st_mode) == 0o600 and token_path.stat().st_uid == UID
        assert token_path.read_text() == generated + '\n'
        token_path.write_bytes(b'')
        run(green, 'token_file_invalid', NO_ROOT='1')
        assert token_path.stat().st_size == 0
        print('PASS untouched empty HOME bootstrap and missing token on a managed daemon never rotates')

        root_home = Path('/root')
        root_token = root_home / '.config/corral/token'
        assert not root_token.exists() and not root_token.is_symlink()
        generated_as_root = run(green, fixture_home=root_home, DEFAULT_ROOT='1', NO_ROOT='1', NO_PYTHON='1')
        assert re.fullmatch('[A-Z2-7]{26}', generated_as_root)
        assert run(green, fixture_home=root_home, DEFAULT_ROOT='1', NO_ROOT='1') == generated_as_root
        assert run(red, fixture_home=root_home, DEFAULT_ROOT='1', NO_ROOT='1') == generated_as_root
        start_daemon(resources, root_home, generated_as_root, uid=0, gid=0)
        assert root_token.read_text() == generated_as_root + '\n'
        assert root_token.stat().st_uid == 0 and stat.S_IMODE(root_token.stat().st_mode) == 0o600
        bad_root_home = root / 'unsafe-root-home'
        bad_root_home.mkdir(mode=0o700)
        run(green, 'token_file_unsafe', fixture_home=bad_root_home, DEFAULT_ROOT='1', NO_ROOT='1')
        assert not (bad_root_home / '.config').exists()
        print('PASS default uid 0 builds and reuses its /root token without elevation; real ELF auth; insecure ancestor refused')
    finally:
        subprocess.run(['userdel', username], check=True)


def main(resources, legacy_source, red_source, green_source):
    if not (sys.platform == 'linux' and platform.machine() == 'x86_64' and os.geteuid() == 0
            and Path('/.dockerenv').is_file() and {p.name for p in Path('/sys/class/net').iterdir()} == {'lo'}):
        raise SystemExit('Run only in disposable rootful Linux/amd64 Docker with --network none and no host mounts or published ports')
    with tempfile.TemporaryDirectory(prefix='corral-token-home-') as tmp:
        root = Path(tmp)
        root.chmod(0o755)
        red, green = root / 'red', root / 'green'
        driver(red_source, red, candidate=False)
        driver(green_source, green, candidate=True)
        verify(root, resources, read_script(legacy_source.read_text()), red, green)


if __name__ == '__main__':
    main(*(Path(arg).resolve() for arg in sys.argv[1:]))
