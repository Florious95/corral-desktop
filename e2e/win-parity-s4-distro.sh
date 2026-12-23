#!/bin/bash
# Runs as root INSIDE the disposable WSL distro "corral-parity-s4", nowhere else.
# win-parity-s4-lab.mjs copies this folder to /root/lab and calls it.
#
#   prepare [upgrade]   install tmux, Node and Pi (and rustc for "upgrade")
#   up <arguments>      start win-parity-s4-service.mjs in a private network
#   relay <port>        join standard input and output to a port of that network
#   upgrade             0.1.18 -> new package, in a private network of its own
#
# WSL distros share one network. "up" and "upgrade" therefore run in a new
# network and process namespace that holds loopback only: port 9900 in there is
# not the machine's 9900. If the namespace is not private, nothing is started.
set -euo pipefail
LAB=/root/lab
NODE=v22.23.2
PI=1.8.0
PID_FILE=/run/corral-parity-s4.pid

[ "$(id -u)" = 0 ] && [ "${WSL_DISTRO_NAME:-}" = corral-parity-s4 ] || { echo 'refusing: not root in corral-parity-s4' >&2; exit 2; }

private() { # replaces this shell; the relay finds the network by its process id
  echo $$ > "$1"; shift
  exec unshare --net --mount --pid --fork --kill-child --mount-proc /bin/bash "$0" inside "$@"
}

case "${1:-}" in
  prepare)
    export DEBIAN_FRONTEND=noninteractive
    packages="tmux curl xz-utils ca-certificates python3 iproute2"
    [ "${2:-}" != upgrade ] || packages="$packages rustc"
    dpkg -s $packages >/dev/null 2>&1 || { apt-get -qq update && apt-get -qq install -y --no-install-recommends $packages >/dev/null; }
    if [ "$(node --version 2>/dev/null || true)" != "$NODE" ]; then
      get=$(mktemp -d); cd "$get"
      name=node-$NODE-linux-x64.tar.xz
      curl -fsSLO "https://nodejs.org/dist/$NODE/$name"
      curl -fsSLO "https://nodejs.org/dist/$NODE/SHASUMS256.txt"
      grep " $name\$" SHASUMS256.txt | sha256sum -c - >/dev/null
      tar -xJf "$name" -C /usr/local --strip-components=1 --no-same-owner
      cd /; rm -rf "$get"
    fi
    [ "$(PI_OFFLINE=1 pi --version 2>/dev/null || true)" = "$PI" ] || npm install --global --silent --no-fund --no-audit "@earendil-works/pi-coding-agent@$PI"
    echo "tmux: $(tmux -V)  node: $(node --version)  pi: $(PI_OFFLINE=1 pi --version)"
    ;;
  up) shift; private "$PID_FILE" service "$@" ;;
  upgrade) private /run/corral-parity-s4-upgrade.pid upgrade ;;
  relay)
    [[ "$2" =~ ^[0-9]+$ ]] && [ "$2" != 9900 ] || { echo 'refusing this port' >&2; exit 2; }
    exec nsenter --net --target "$(cat "$PID_FILE")" node -e '
      const s = require("node:net").connect(Number(process.argv[1]), "127.0.0.1");
      process.stdin.pipe(s); s.pipe(process.stdout);
      s.on("error", () => process.exit(1)); s.on("close", () => process.exit(0));' "$2"
    ;;
  inside)
    mount -t sysfs sysfs /sys
    mount -t tmpfs tmpfs /tmp
    [ "$(ls /sys/class/net)" = lo ] && [ "$$" -lt 10 ] || { echo 'refusing: this namespace is not private' >&2; exit 2; }
    ip link set lo up
    cd /tmp
    case "$2" in
      service) shift 2; exec node "$LAB/e2e/win-parity-s4-service.mjs" --root /root/parity "$@" ;;
      # CORRAL_WSL_PRIVATE_NAMESPACE declares what was checked just above.
      upgrade) CORRAL_WSL_PRIVATE_NAMESPACE=1 exec python3 "$LAB/verify-wsl-install.py" "$LAB/runtime" "$LAB/previous" "$LAB/wsl.rs" "$LAB/Cargo.toml" "$(cat "$LAB/previous-version")" ;;
    esac
    ;;
  *) echo 'usage: see the top of this file' >&2; exit 2 ;;
esac
