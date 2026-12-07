#!/usr/bin/env python3
"""Collect notices for the exact linked Go dependencies and locked Rust crates."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tomllib


def command(*args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs).strip()


def licenses(directory):
    return sorted(p for p in directory.iterdir() if p.is_file() and re.match(
        r"^(license|licence|copyright|notice|copying|patents)([. _-]|$)", p.name, re.I))


def section(title, files):
    if not files:
        raise RuntimeError(f"No notices for {title}")
    print(f"\n{'=' * 72}\n{title}")
    for file in files:
        print(f"\n--- {file.name} ---\n{file.read_text(errors='replace').rstrip()}")


def main(core, nodeprobe, daemon):
    host = command('go', 'env', 'GOROOT')
    rust = Path(command('rustc', '--print', 'sysroot'))
    print('Corral Windows WSL2 runtime — Third-party notices')
    section('Core source license', [core / 'LICENSE'])
    section('Go toolchain and standard library', licenses(Path(host)))
    for line in command('go', 'version', '-m', str(daemon)).splitlines():
        fields = line.split()
        if not fields or fields[0] != 'dep':
            continue
        _, name, version, checksum = fields
        module = json.loads(command('go', 'mod', 'download', '-json', name + '@' + version, cwd=core / 'server'))
        if module.get('Sum') != checksum:
            raise RuntimeError(f'Linked module checksum mismatch: {name} {version}')
        section(f'{name} {version} {checksum}', licenses(Path(module['Dir'])))
    section('Rust standard library copyright', [rust / 'share/doc/rust/COPYRIGHT-library.html'])
    rust_licenses = rust / 'share/doc/rust/licenses'
    section('Rust toolchain license texts', sorted(p for p in rust_licenses.iterdir() if p.is_file()))
    section('musl libc', [Path('/usr/share/doc/musl/copyright')])
    gcc = command('cc', '-dumpversion').split('.')[0]
    section('GCC runtime notices and terms', [Path(f'/usr/share/doc/gcc-{gcc}-base/copyright'), Path('/usr/share/common-licenses/GPL-3')])
    cargo = Path(os.environ.get('CARGO_HOME', Path.home() / '.cargo'))
    lock = tomllib.loads((nodeprobe / 'tools/nodeprobe/Cargo.lock').read_text())
    for entry in lock['package']:
        if not entry.get('source', '').startswith('registry+'):
            continue
        name, version = entry['name'], entry['version']
        package = cargo / 'registry/src'
        directories = list(package.glob(f'*/{name}-{version}'))
        if len(directories) != 1:
            raise RuntimeError(f'Expected exactly one cached crate: {name} {version}')
        section(f"{name} {version} {entry['checksum']}", licenses(directories[0]))


if __name__ == '__main__':
    main(*(Path(value).resolve() for value in sys.argv[1:]))
