#!/bin/bash
# Runs as root INSIDE the disposable WSL distro "corral-perf-w1", nowhere else.
#
#   prepare <sessions>   user, tmux, stand-in agents, and their start at every boot
#   sessions             that start; also what a cold start brings back
#   refs                 name, socket and pane of every session
#   order <name> <text>  tell one agent what to do
#   did <name>           what it last finished
#   kinds up|down        five more sessions, PERF-101 to 105, that redraw in ways of their own
#   digest               SHA-256 of the program the running Corral service was started from
#   disk                 bytes the service and its children read from and wrote to disk
#   disk-check           "yes" when a known write shows up in that count
#   tools                Node, for "redraw"
#   redraw <args>        redraw.spec.mjs in a private network (loopback only)
#   upgrade <args>       upgrade.py in a private network
#   service              processor time (ms) and bytes read and written by the Corral service
#
# WSL distros share one network. The app is built for a private port here, so
# nothing in this distro ever listens on or talks to 9900. Only "upgrade" uses that
# number, inside a network namespace that holds its own loopback and nothing else.
set -euo pipefail
HOME_DIR=/opt/perf
[ "$(id -u)" = 0 ] && { [ "${WSL_DISTRO_NAME:-}" = corral-perf-w1 ] || [ -e /etc/corral-perf-w1 ]; } || { echo 'refusing: not root in corral-perf-w1' >&2; exit 2; }
NODE=v22.23.2
private() { # replaces this shell
  exec unshare --net --mount --pid --fork --kill-child --mount-proc /bin/bash "$0" inside "$@"
}
as_user() { runuser -u perf -- env HOME=/home/perf LANG=C.UTF-8 TERM=xterm-256color PATH=/usr/local/bin:/usr/bin:/bin "$@"; }

case "${1:-}" in
  prepare)
    touch /etc/corral-perf-w1
    export DEBIAN_FRONTEND=noninteractive
    packages="tmux python3 procps iproute2 curl ca-certificates xz-utils"
    dpkg -s $packages >/dev/null 2>&1 || { apt-get -qq update && apt-get -qq install -y --no-install-recommends $packages >/dev/null; }
    id perf >/dev/null 2>&1 || useradd --create-home --shell /bin/bash perf
    # Providers are told apart by program name, so the stand-in is a Python called "codex".
    install -m 0755 "$(readlink -f /usr/bin/python3)" "$HOME_DIR/codex"
    echo "$2" > /etc/corral-perf-w1
    # Drives stay readable: the app copies its own service from the Windows side.
    printf '[boot]\nsystemd=false\ncommand="bash %s/pair-distro.sh sessions"\n[user]\ndefault=perf\n[interop]\nenabled=false\nappendWindowsPath=false\n[automount]\nenabled=true\noptions="ro"\n' "$HOME_DIR" > /etc/wsl.conf
    tmux -V
    ;;
  sessions)
    mkdir -p /run/perf; rm -f /run/perf/*; chown perf /run/perf
    for n in $(seq "$(cat /etc/corral-perf-w1)"); do
      dir=/home/perf/work-$(( (n - 1) % 3 + 1 )); as_user mkdir -p "$dir"
      as_user tmux -f /dev/null new-session -d -s "perf-$n" -x 120 -y 40 -c "$dir" "PYTHONHOME=/usr exec $HOME_DIR/codex $HOME_DIR/pair-agent.py PERF-$n"
    done
    as_user tmux set-option -g status off
    ;;
  refs) # a cold distro starts its sessions beside the first command
    for _ in $(seq 100); do [ "$(as_user tmux list-panes -a 2>/dev/null | wc -l)" -ge "$(cat /etc/corral-perf-w1)" ] && break; sleep 0.1; done
    as_user tmux list-panes -a -F '#{session_name} #{socket_path} #{pane_id}' ;;
  order) printf '%s\n' "$3" > "/run/perf/$2.new"; mv "/run/perf/$2.new" "/run/perf/$2" ;;
  did) cat "/run/perf/$2.did" 2>/dev/null || true ;;
  kinds)
    n=100
    for kind in marked wrap stages spin deaf; do
      n=$((n + 1))
      if [ "$2" = up ]; then as_user tmux new-session -d -s "perf-$n" -x 120 -y 40 -c /home/perf/work-1 "PYTHONHOME=/usr exec $HOME_DIR/codex $HOME_DIR/pair-kinds.py PERF-$n $kind"
      else as_user tmux kill-session -t "=perf-$n" 2>/dev/null || true; fi
    done
    ;;
  digest) for p in $(pgrep -x agentmirrord || true); do sha256sum "/proc/$p/exe" | cut -d' ' -f1; done ;;
  # The kernel adds what an ended child did to its parent, so only children still running are read as well.
  disk) for p in $(pgrep -x agentmirrord || true); do cat "/proc/$p/io"; for c in $(pgrep -P "$p" || true); do cat "/proc/$c/io" 2>/dev/null || true; done; done |
      awk '/^read_bytes/{r+=$2} /^write_bytes/{w+=$2} END{printf "%d %d\n", r, w}' ;;
  disk-check)
    count() { awk '/^write_bytes/{print $2}' "/proc/$$/io"; }
    a=$(count); dd if=/dev/zero of="$HOME_DIR/disk-check" bs=1M count=8 conv=fsync 2>/dev/null; b=$(count); rm -f "$HOME_DIR/disk-check"
    [ $((b - a)) -ge 8388608 ] && [ $((b - a)) -lt 33554432 ] && echo yes || echo no
    ;;
  tools)
    if [ "$(node --version 2>/dev/null || true)" != "$NODE" ]; then
      get=$(mktemp -d); cd "$get"
      name=node-$NODE-linux-x64.tar.xz
      curl -fsSLO "https://nodejs.org/dist/$NODE/$name"
      curl -fsSLO "https://nodejs.org/dist/$NODE/SHASUMS256.txt"
      grep " $name\$" SHASUMS256.txt | sha256sum -c - >/dev/null
      tar -xJf "$name" -C /usr/local --strip-components=1 --no-same-owner
      cd /; rm -rf "$get"
    fi
    node --version
    ;;
  redraw|upgrade) private "$@" ;;
  inside)
    mount -t sysfs sysfs /sys
    mount -t tmpfs tmpfs /tmp
    [ "$(ls /sys/class/net)" = lo ] && [ "$$" -lt 10 ] || { echo 'refusing: this namespace is not private' >&2; exit 2; }
    ip link set lo up
    cd /tmp
    verb=$2; shift 2
    case "$verb" in
      redraw) node "$HOME_DIR/redraw.spec.mjs" "$@" --out /tmp/redraw && code=0 || code=$?; echo '=== redraw.json'; cat /tmp/redraw/redraw.json; exit $code ;;
      # Declares what was checked just above.
      upgrade) CORRAL_WSL_PRIVATE_NAMESPACE=1 exec python3 "$HOME_DIR/upgrade.py" "$@" ;;
    esac
    ;;
  service)
    for p in $(pgrep -x agentmirrord || true); do cat "/proc/$p/stat"; cat "/proc/$p/io"; done |
      awk -v tick="$(getconf CLK_TCK)" '/^rchar/{r+=$2} /^wchar/{w+=$2} /\(agentmirrord\)/{c+=$14+$15+$16+$17} END{printf "%d %d\n", c*1000/tick, r+w}'
    ;;
  *) echo 'usage: see the top of this file' >&2; exit 2 ;;
esac
