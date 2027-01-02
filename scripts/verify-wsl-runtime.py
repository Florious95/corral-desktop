#!/usr/bin/env python3
"""Exercise the shipped ELF pair, an actual tmux PTY and the v1 wire. Loopback-only Linux sandbox."""
import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path
import platform
import secrets
import shlex
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request

import websockets

FIXTURE = r'''
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
int main(int argc, char **argv) {
    char buffer[256];
    int fd = argc == 3 ? open(argv[1], O_RDWR | O_CREAT, 0600) : -1;
    if (argc == 3 && (fd < 0 || (!strcmp(argv[2], "hold") && flock(fd, LOCK_EX | LOCK_NB))))
        return 1;
    setvbuf(stdout, NULL, _IONBF, 0);
    puts("fixture-ready");
    while (fgets(buffer, sizeof(buffer), stdin)) {
        if (fd >= 0 && !strcmp(buffer, "fixture-unlock\n") && flock(fd, LOCK_UN))
            return 2;
        printf("fixture-received:%s", buffer);
    }
    return 0;
}
'''

CONVERSATION = "12345678-1234-4321-aaaa-aaaabbbb0001"
UNHELD = "12345678-1234-4321-aaaa-aaaabbbb0002"


async def exchange(port, token, first, second, db, check_read_only):
    async with websockets.connect(f"ws://127.0.0.1:{port}/ws") as ws:
        async def send(kind, **payload):
            await ws.send(json.dumps(dict(v=1, type=kind, payload=payload)))

        async def receive(kind, timeout=8):
            while True:
                raw = await asyncio.wait_for(ws.recv(), timeout)
                if isinstance(raw, str):
                    frame = json.loads(raw)
                    if frame["type"] == kind:
                        return frame["payload"]
                    assert frame["type"] not in ("error", "conversation_closed"), frame

        async def change(ref, state):
            seen = set()
            while seen != {"list_delta", "level2_frame"}:
                frame = await ws.recv()
                if isinstance(frame, bytes):
                    continue
                message = json.loads(frame)
                kind, value = message["type"], message["payload"]
                assert kind != "error", message
                field = {"list_delta": "changed_sessions", "level2_frame": "sessions"}.get(kind)
                if field:
                    for session in value.get(field, []):
                        if session["ref"] == ref and session["activity"] == state:
                            assert session["status"] == state and session["provider"] == "antigravity", session
                            seen.add(kind)
            print(f"PASS: {state} pushed on L1 and L2 without list/poll", flush=True)

        capabilities = ["conversation_v1", "conversation_window_v1", "agent_gui_v1", "slash_commands_v1"]
        await send("auth", token=token, capabilities=capabilities)
        ack = await receive("auth_ack")
        assert ack["ok"] and set(capabilities) <= set(ack.get("capabilities", [])), ack
        launchers = ack["agent_launchers"]
        agy = [x for x in launchers if x["provider"] == "antigravity"]
        assert len(agy) == 1 and agy[0]["display_name"] == "Antigravity" and agy[0]["naming"] == "tmux", ack
        gui = sorted(x["provider"] for x in launchers if x.get("supports_gui"))
        cli_only = sorted(x["provider"] for x in launchers if not x.get("supports_gui"))
        assert gui == ["antigravity", "claude_code", "codex", "grok", "pi"], ack
        assert cli_only == ["copilot", "cursor", "terminal"], ack
        print(f"PASS: GUI launchers {gui}; CLI only {cli_only}", flush=True)
        await send("list", req_id=1)
        listing = await receive("listing")
        sessions = {x["cwd"]: x for w in listing["workspaces"] for x in w.get("sessions", [])}
        assert set(sessions) == {str(first), str(second)}, sessions
        for cwd, session in sessions.items():
            assert session["name"] == Path(cwd).name, session
            assert session["provider"] == "antigravity", session
            state = "idle" if cwd == str(first) else "unknown"
            assert session["activity"] == session["status"] == state, session
            assert not session.get("session_name"), session
        await send("level2_subscribe", workspace=str(first))
        scoped = (await receive("level2_frame"))["sessions"]
        assert [(x["provider"], x["activity"], x["status"]) for x in scoped] == [("antigravity", "idle", "idle")], scoped
        check_read_only()
        print("PASS: held-lock idle and open-without-lock unknown; both basenames, Antigravity CLI launcher, tmux project names; DB/WAL/SHM bytes unchanged", flush=True)
        ref = sessions[str(first)]["ref"]
        await send("subscribe", ref=ref, rows=24, cols=80)
        while True:
            snapshot = await asyncio.wait_for(ws.recv(), 8)
            if isinstance(snapshot, bytes):
                assert b"fixture-ready" in snapshot, snapshot
                break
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
        print("PASS: real PTY input ACK and output", flush=True)

        def update(status, flag, killed=0):
            with db:
                db.execute("UPDATE conversation_summaries SET status=?, not_fully_idle=?, killed=? WHERE conversation_id=?",
                           (f"CASCADE_RUN_STATUS_{status}", flag, killed, CONVERSATION))

        update("RUNNING", 1)
        await asyncio.wait_for(change(ref, "working"), 12)
        update("IDLE", 0)
        await asyncio.wait_for(change(ref, "idle"), 12)
        update("RUNNING", 0)
        await asyncio.wait_for(change(ref, "unknown"), 12)
        update("RUNNING", 1)
        await asyncio.wait_for(change(ref, "working"), 12)
        update("RUNNING", 1, 1)
        await asyncio.wait_for(change(ref, "unknown"), 12)
        update("IDLE", 0)
        await asyncio.wait_for(change(ref, "idle"), 12)
        await send("input", req_id=3, ref=ref, bytes=base64.b64encode(b"fixture-unlock\r").decode())
        await asyncio.wait_for(change(ref, "unknown"), 12)
        print("PASS: inconsistent/killed rows and released lock (FD and row still present) remain unknown", flush=True)

        # Use the same structured launch and opaque ref as the desktop client.
        await send("conversation_create", req_id=4, workspace=str(first), anchor_ref=ref,
                   name="Corral WSL verification", provider="pi")
        created = await receive("conversation_created", 40)
        assert created.get("req_id") == 4 and created.get("ok") and created.get("ref"), created
        await send("list", req_id=5)
        listing = await receive("listing")
        assert listing["req_id"] == 5
        matches = [s for w in listing["workspaces"] for s in w.get("sessions", []) if s["ref"] == created["ref"]]
        assert len(matches) == 1 and matches[0]["provider"] == "pi" and matches[0].get("conversation") is True, matches
        await send("conversation_subscribe", ref=created["ref"], history_mode="windowed")
        ready = await receive("conversation_ready", 40)
        assert ready["ref"] == created["ref"] and ready.get("history_mode") == "windowed"
        assert ready.get("view_id") and ready.get("source_epoch") and ready.get("window_token")
        assert "snapshot_seq" in ready and ready.get("history_support")
        assert ready.get("mode") == "rpc" and ready.get("session_id"), ready
        print("PASS: conversation, window, GUI and slash capabilities echoed; newly created Pi session listed and windowed view ready", flush=True)

        # Like the desktop, reattach to the control stream in TUI mode, then
        # request a new window. Switch replies outlive the view they retire.
        for mode in ("tui", "rpc"):
            command_id = f"pi-{mode}"
            await send("conversation_command", ref=created["ref"], id=command_id,
                       command={"type": "switch_mode", "mode": mode, "force": False})
            while True:
                reply = await receive("conversation_event", 45)
                event = reply["event"]
                if reply["ref"] == created["ref"] and event.get("id") == command_id:
                    break
            assert event.get("type") == "response" and event.get("command") == "switch_mode", event
            assert event.get("success") is True and event["data"]["mode"] == mode, event
            assert event["data"]["parity"]["state"] == "same", event
            options = {"history_mode": "windowed"} if mode == "rpc" else {}
            await send("conversation_subscribe", ref=created["ref"], **options)
            switched = await receive("conversation_ready", 40)
            assert switched["ref"] == created["ref"] and switched["mode"] == mode, switched
        assert switched["history_mode"] == "windowed" and switched["view_id"] != ready["view_id"], switched
        assert switched["session_id"] == ready["session_id"], "Pi switch changed the native session"
        print("PASS: Pi RPC → TUI → RPC, parity same in both directions, original SID in a fresh window", flush=True)


def main(resources):
    # Query the process's network namespace. An inherited /sys mount may show the host.
    isolated = Path("/.dockerenv").is_file() or os.environ.get("CORRAL_WSL_PRIVATE_NAMESPACE") == "1"
    if not (__debug__ and sys.platform == "linux" and platform.machine() == "x86_64" and isolated
            and {name for _, name in socket.if_nameindex()} == {"lo"}):
        raise SystemExit("Requires Linux/amd64 with assertions and loopback only: --network none Docker "
                         "or an explicitly declared private PID/network namespace")
    resources = resources.resolve()
    with tempfile.TemporaryDirectory(prefix="corral-wsl-") as directory:
        root = Path(directory)
        home = root / "home"
        socket_dir = root / "sockets" / f"tmux-{os.getuid()}"
        socket_dir.mkdir(mode=0o700, parents=True)
        home.mkdir()
        sock = socket_dir / "default"
        env = dict(PATH="/usr/local/bin:/usr/bin:/bin", HOME=str(home), LANG="C.UTF-8", TERM="xterm-256color",
                   TMUX_TMPDIR=str(socket_dir.parent), AGENTMIRROR_NODEPROBE_BIN=str(resources / "nodeprobe-linux-amd64"),
                   NODEPROBE_FIXTURES=str(resources / "nodeprobe-titles.tsv"), NODEPROBE_PROVIDERS=str(resources / "nodeprobe-providers.tsv"),
                   AGENTMIRROR_NODEPROBE_PI_EXTENSION=str(resources / "nodeprobe-pi-activity.js"))

        if not shutil.which("pi", path=env["PATH"]):
            raise SystemExit("Install the official Pi CLI in /usr/local/bin or /usr/bin before isolating the sandbox")

        def cmd(*args):
            return subprocess.check_output(args, env=env, timeout=10)

        def tmux(*args):
            return cmd("tmux", "-S", str(sock), "-f", "/dev/null", *args)

        state = home / ".gemini" / "antigravity-cli"
        presence = state / "presence"
        presence.mkdir(parents=True)
        db = sqlite3.connect(state / "conversation_summaries.db")
        windows, daemon = {}, None
        try:
            assert db.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
            db.execute("PRAGMA wal_autocheckpoint=0")
            with db:
                db.execute("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, status TEXT, not_fully_idle INTEGER, killed INTEGER)")
                db.executemany("INSERT INTO conversation_summaries VALUES (?, ?, ?, 0)", [(CONVERSATION, "CASCADE_RUN_STATUS_IDLE", 0), (UNHELD, "CASCADE_RUN_STATUS_RUNNING", 1)])
            source = root / "fixture.c"
            source.write_text(FIXTURE)
            for exe, project in [("agy", "project-agy"), ("antigravity", "project-full"), ("Agy", "negative-case"), ("sh", "negative-shell")]:
                project = root / project
                project.mkdir()
                binary = root / exe
                if exe != "sh":
                    cmd("cc", "-o", str(binary), str(source))
                invocation = [str(binary)] if exe != "sh" else ["/bin/sh"]
                if exe in ("agy", "antigravity"):
                    uuid, mode = (CONVERSATION, "hold") if exe == "agy" else (UNHELD, "open")
                    invocation += [str(presence / f"{uuid}.lock"), mode]
                label = str(len(windows))
                tmux("new-session", "-d", "-s", label, "-n", exe, "-c", str(project), "exec " + shlex.join(invocation))
                tmux("select-pane", "-t", label, "-T", platform.node())
                windows[exe] = project
            node = json.loads(cmd(str(resources / "nodeprobe-linux-amd64"), "-S", str(sock)))
            assert sorted(x["provider"] for x in node["nodes"]) == ["antigravity", "antigravity", "unknown", "unknown"], node
            def db_snapshot():
                return tuple((p.stat().st_ino, hashlib.sha256(p.read_bytes()).hexdigest())
                             for p in sorted(state.glob('conversation_summaries.db*')))

            without_reader = db_snapshot()
            assert len(without_reader) == 3, without_reader

            def check_read_only():
                assert db_snapshot() == without_reader, 'reader changed/replaced the DB, WAL or SHM'

            with socket.socket() as reserved:
                reserved.bind(("127.0.0.1", 0))
                port = reserved.getsockname()[1]
            assert port != 9900
            token = secrets.token_urlsafe(24)
            with (root / "daemon.log").open("w+") as log:
                # Same setsid invocation as SERVICE_START_SCRIPT. Popen inherits
                # our process group, so setsid execs in place rather than forking.
                binary = resources / "agentmirrord-linux-amd64"
                daemon = subprocess.Popen(["/usr/bin/setsid", "--wait", binary, "-listen", f"127.0.0.1:{port}", "-token", token,
                                           "-state-dir", root / "state", "-upload-dir", root / "uploads"],
                                          env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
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
                    proc = Path(f"/proc/{daemon.pid}")
                    assert (proc / "exe").samefile(binary), "expected the daemon, not a launcher"
                    # Skip pid and the parenthesized comm: field 7 is tty_nr.
                    tty_nr = int((proc / "stat").read_text().rsplit(")", 1)[1].split()[4])
                    assert tty_nr == 0 and os.getsid(daemon.pid) == daemon.pid, f"daemon not detached: tty_nr={tty_nr}"
                    print("PASS: daemon runs in a new session with tty_nr=0", flush=True)
                    asyncio.run(asyncio.wait_for(exchange(port, token, windows["agy"], windows["antigravity"], db, check_read_only), 180))
                except BaseException:
                    log.seek(0)
                    print('\n'.join(line for line in log if line.startswith('time=')).replace(token, "[fixture token omitted]"), file=sys.stderr)
                    raise
        finally:
            db.close()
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
