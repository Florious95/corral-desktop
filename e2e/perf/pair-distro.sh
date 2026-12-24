#!/bin/bash
# Runs as root INSIDE the disposable WSL distro "corral-perf-w1", nowhere else.
#
#   prepare <sessions>   user, tmux, stand-in agents, and their start at every boot
#   sessions             that start; also what a cold start brings back
#   refs                 name, socket and pane of every session
#   order <name> <text>  tell one agent what to do
#   did <name>           what it last finished
#   service              processor time (ms) and bytes read and written by the Corral service
#
# WSL distros share one network. The app is built for a private port here, so
# nothing in this distro ever listens on or talks to 9900.
set -euo pipefail
HOME_DIR=/opt/perf
[ "$(id -u)" = 0 ] && { [ "${WSL_DISTRO_NAME:-}" = corral-perf-w1 ] || [ -e /etc/corral-perf-w1 ]; } || { echo 'refusing: not root in corral-perf-w1' >&2; exit 2; }
as_user() { runuser -u perf -- env HOME=/home/perf LANG=C.UTF-8 TERM=xterm-256color PATH=/usr/local/bin:/usr/bin:/bin "$@"; }

case "${1:-}" in
  prepare)
    touch /etc/corral-perf-w1
    export DEBIAN_FRONTEND=noninteractive
    dpkg -s tmux python3 procps >/dev/null 2>&1 || { apt-get -qq update && apt-get -qq install -y --no-install-recommends tmux python3 procps >/dev/null; }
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
  service)
    for p in $(pgrep -x agentmirrord || true); do cat "/proc/$p/stat"; cat "/proc/$p/io"; done |
      awk -v tick="$(getconf CLK_TCK)" '/^rchar/{r+=$2} /^wchar/{w+=$2} /\(agentmirrord\)/{c+=$14+$15+$16+$17} END{printf "%d %d\n", c*1000/tick, r+w}'
    ;;
  *) echo 'usage: see the top of this file' >&2; exit 2 ;;
esac
