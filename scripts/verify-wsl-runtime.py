#!/usr/bin/env python3
"""Exercise the shipped ELF pair, an actual tmux PTY and the v1 wire. Container only."""
import asyncio
import base64
import json
import os
from pathlib import Path
import platform
import shlex
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import secrets

import websockets

FIXTURE = r'''
#include <stdio.h>
int main(void) {
    char buffer[256];
    setvbuf(stdout, NULL, _IONBF, 0);
    puts("fixture-ready");
    while (fgets(buffer, sizeof(buffer), stdin))
        printf("fixture-received:%s", buffer);
    return 0;
}
'''


async def exchange(port, token, first, second):
    async with websockets.connect(f"ws://127.0.0.1:{port}/ws") as ws:
        async def send(kind, **payload):
            await ws.send(json.dumps(dict(v=1, type=kind, payload=payload)))

        async def receive(kind):
            while True:
                raw = await asyncio.wait_for(ws.recv(), 8)
                if isinstance(raw, str):
                    frame = json.loads(raw)
                    if frame["type"] == kind:
                        return frame["payload"]
                    assert frame["type"] != "error", frame

        await send("auth", token=token)
        ack = await receive("auth_ack")
        assert ack["ok"]
        assert all(x["provider"] != "antigravity" for x in ack.get("agent_launchers", [])), ack
        await send("list", req_id=1)
        listing = await receive("listing")
        sessions = {x["cwd"]: x for w in listing["workspaces"] for x in w.get("sessions", [])}
        assert set(sessions) == {str(first), str(second)}, sessions
        for cwd, session in sessions.items():
            assert session["name"] == Path(cwd).name, session
            assert session["provider"] == "antigravity", session
            assert session["activity"] == session["status"] == "unknown", session
            assert not session.get("session_name"), session
        await send("level2_subscribe", workspace=str(first))
        scoped = (await receive("level2_frame"))["sessions"]
        assert [x["provider"] for x in scoped] == ["antigravity"], scoped
        ref = sessions[str(first)]["ref"]
        await send("subscribe", ref=ref, rows=24, cols=80)
        snapshot = await asyncio.wait_for(ws.recv(), 8)
        assert isinstance(snapshot, bytes) and b"fixture-ready" in snapshot
        await send("input", req_id=2, ref=ref, bytes=base64.b64encode(b"verify-core\r").decode())
        received, acked = b"", False
        while b"fixture-received:verify-core" not in received or not acked:
            frame = await asyncio.wait_for(ws.recv(), 8)
            if isinstance(frame, bytes):
                received += frame
            else:
                message = json.loads(frame)
                if message["type"] == "input_ack":
                    assert message["payload"]["ok"], message
                    acked = message["payload"]["req_id"] == 2
                else:
                    assert message["type"] != "error", message
        print("PASS: both Linux names, negative panes excluded, project names, unknown activity, no launcher, L2, real input ACK and PTY output")


def main(resources):
    if not (sys.platform == "linux" and platform.machine() == "x86_64" and Path("/.dockerenv").is_file()):
        raise SystemExit("Run only inside an isolated Linux/amd64 Docker container")
    resources = resources.resolve()
    with tempfile.TemporaryDirectory(prefix="corral-wsl-") as directory:
        root = Path(directory)
        home = root / "home"
        socket_dir = root / "sockets" / f"tmux-{os.getuid()}"
        socket_dir.mkdir(mode=0o700, parents=True)
        home.mkdir()
        sock = socket_dir / "default"
        env = dict(PATH="/usr/bin:/bin", HOME=str(home), LANG="C.UTF-8", TERM="xterm-256color",
                   TMUX_TMPDIR=str(socket_dir.parent), AGENTMIRROR_NODEPROBE_BIN=str(resources / "nodeprobe-linux-amd64"),
                   NODEPROBE_FIXTURES=str(resources / "nodeprobe-titles.tsv"), NODEPROBE_PROVIDERS=str(resources / "nodeprobe-providers.tsv"),
                   AGENTMIRROR_NODEPROBE_PI_EXTENSION=str(resources / "nodeprobe-pi-activity.js"))

        def cmd(*args):
            return subprocess.check_output(args, env=env, timeout=10)

        def tmux(*args):
            return cmd("tmux", "-S", str(sock), "-f", "/dev/null", *args)

        windows, daemon = {}, None
        try:
            source = root / "fixture.c"
            source.write_text(FIXTURE)
            for exe, project in [("agy", "project-agy"), ("antigravity", "project-full"), ("Agy", "negative-case"), ("sh", "negative-shell")]:
                project = root / project
                project.mkdir()
                binary = root / exe
                if exe != "sh":
                    cmd("cc", "-o", str(binary), str(source))
                invocation = shlex.quote(str(binary)) if exe != "sh" else "/bin/sh"
                label = str(len(windows))
                tmux("new-session", "-d", "-s", label, "-n", exe, "-c", str(project), invocation)
                tmux("select-pane", "-t", label, "-T", platform.node())
                windows[exe] = project
            node = json.loads(cmd(str(resources / "nodeprobe-linux-amd64"), "-S", str(sock)))
            assert sorted(x["provider"] for x in node["nodes"]) == ["antigravity", "antigravity", "unknown", "unknown"], node
            with socket.socket() as reserved:
                reserved.bind(("127.0.0.1", 0))
                port = reserved.getsockname()[1]
            assert port != 9900
            token = secrets.token_urlsafe(24)
            with (root / "daemon.log").open("w+") as log:
                daemon = subprocess.Popen([str(resources / "agentmirrord-linux-amd64"), "-listen", f"127.0.0.1:{port}",
                                           "-state-dir", str(root / "state"), "-upload-dir", str(root / "uploads"), "-token", token],
                                          env=env, stdout=log, stderr=log)
                try:
                    for _ in range(80):
                        assert daemon.poll() is None, daemon.returncode
                        try:
                            with urllib.request.urlopen(f"http://127.0.0.1:{port}/pair/whoami", timeout=.2) as response:
                                assert response.status == 200
                            break
                        except OSError:
                            time.sleep(.1)
                    else:
                        raise AssertionError("daemon readiness timed out")
                    asyncio.run(asyncio.wait_for(exchange(port, token, windows["agy"], windows["antigravity"]), 22))
                except BaseException:
                    log.seek(0)
                    print('\n'.join(line for line in log if line.startswith('time=')).replace(token, "[fixture token omitted]"), file=sys.stderr)
                    raise
        finally:
            if daemon is not None and daemon.poll() is None:
                daemon.terminate()
                try:
                    daemon.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    daemon.kill()
                    daemon.wait(timeout=2)
            if sock.exists():
                tmux("kill-server")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
