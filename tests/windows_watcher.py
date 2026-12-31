# SPDX-License-Identifier: MIT OR Apache-2.0
# Copyright (c) 2026 PIIIX-org contributors
"""Native watcher failure paths. All files and named pipes belong to this test."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import ctypes
import datetime
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import time
from unittest.mock import patch
import _winapi

from smoke import REPO

sys.path.insert(0, str(REPO / "tools"))
import install_watcher
import win_startup
import winwatch as win
from watch import RPC_TIMEOUT, Watcher, read_json


def reject_remote_options(home):
    # Any filesystem probe is a failure, not just a successful connection.
    # Do not let even a broken implementation make a real SMB request.
    def forbidden(*_args, **_kwargs):
        raise AssertionError("file probe before local path validation")
    for action, option in [("install", "--python"), ("uninstall", "--state-dir")]:
        with ExitStack() as stack:
            stack.enter_context(patch.dict(os.environ, {"USERPROFILE": str(home)}))
            stack.enter_context(patch.object(sys, "argv", ["installer", action, option, r"\\invalid\share\test"]))
            for name in ("is_file", "is_dir", "stat", "lstat", "exists", "mkdir", "open"):
                stack.enter_context(patch.object(type(Path()), name, forbidden))
            stack.enter_context(patch.object(os, "access", forbidden))
            stack.enter_context(patch.object(win_startup.winreg, "CreateKeyEx", forbidden))
            try:
                install_watcher.main()
            except SystemExit as exc:
                assert "local fixed drive" in str(exc)
            else:
                raise AssertionError("remote installer option accepted")
    print("PASS remote interpreter and runtime directory rejected before any filesystem or registration probe")


def registration(home):
    registry = win.private_directory(home / ".omp/run/peers")
    identity, instance = "p" + secrets.token_hex(8), secrets.token_hex(8)
    endpoint = rf"\\.\pipe\omp-peers-{identity}-{instance}-{secrets.token_hex(8)}"
    row = {"id": identity, "instance": instance, "pid": os.getpid(), "birth": win.birth(os.getpid()),
           "sessionId": "watcher-probe", "sock": endpoint, "name": "probe", "busy": False}
    win.write_atomic(registry / (identity + ".json"), json.dumps(row).encode())
    return registry, row


def lifecycle(home):
    logs = home / ".omp/logs"
    logs.mkdir(parents=True)
    watcher = Watcher(home, home / "runtime")
    watcher.load()
    _, row = registration(home)
    watcher.observe(baseline=True)
    log = logs / f"omp.fixture.{row['pid']}.log"
    stamp = datetime.datetime.now(datetime.timezone.utc).isoformat()
    log.write_text(json.dumps({"message": "agent_end maintenance routing", "route": "entered",
                               "sessionId": row["sessionId"], "timestamp": stamp, "stopReason": "stop"}) + "\n")
    def refuse_as_state():
        try:
            with win.private_file(log):
                raise AssertionError("a host-inherited log must not qualify as plugin-private state")
        except PermissionError:
            pass
    refuse_as_state()
    watcher.observe()
    watcher.observe()
    assert [event["kind"] for event in watcher.state["outbox"]] == ["agent_end"]
    refuse_as_state()
    print("PASS missing journal falls back to inherited-ACL host metadata once without changing its privacy")


def finish(op):
    if _winapi.WaitForSingleObject(op.event, 5000) != 0:
        op.cancel()
        op.GetOverlappedResult(True)
        raise AssertionError("test pipe did not complete")
    count, error = op.GetOverlappedResult(True)
    assert error == 0
    return count


def stalled(home, cancel):
    registry, row = registration(home)
    win.write_atomic(registry / "master.json", json.dumps(row).encode())
    watcher = Watcher(home, home / "runtime", interval=30)
    attrs = win.attributes()
    try:
        # Duplex, first instance, overlapped and remote clients rejected.
        pipe = _winapi.CreateNamedPipe(row["sock"], 0x40080003, 8, 1, 65536, 65536, 0, ctypes.addressof(attrs))
    finally:
        win.free(attrs.descriptor)
    requested, release = threading.Event(), threading.Event()
    def serve():
        finish(_winapi.ConnectNamedPipe(pipe, True))
        read, _ = _winapi.ReadFile(pipe, 65536, True)
        assert finish(read) > 0
        assert json.loads(read.getbuffer())["notificationOnly"] is True
        if not cancel:
            first = b'{"ok":'
            assert finish(_winapi.WriteFile(pipe, first, True)[0]) == len(first)
        requested.set()
        assert release.wait(6)
    def stop():
        if time.monotonic() - started > RPC_TIMEOUT + 2:
            raise AssertionError("watcher exceeded the total pipe deadline")
        return requested.is_set() if cancel else watcher.last_error is not None
    initial = []
    def ready():
        initial.extend(read_json(watcher.state_file)["outbox"])
    try:
        with ThreadPoolExecutor(1) as pool:
            server = pool.submit(serve)
            started = time.monotonic()
            try:
                watcher.run("offline-stall", ready=ready, managed_stop=stop)
                elapsed = time.monotonic() - started
            finally:
                release.set()
                server.result(timeout=6)
    finally:
        win.close(pipe)
    assert requested.is_set() and initial and initial == read_json(watcher.state_file)["outbox"]
    if cancel:
        assert elapsed < RPC_TIMEOUT and watcher.last_error is None
    else:
        assert RPC_TIMEOUT <= elapsed < RPC_TIMEOUT + 2 and watcher.last_error.endswith("TimeoutError")
    with win.private_file(watcher.state_dir / "completion.lock", "r+") as lease:
        win.lock(lease)
    print("PASS", "managed stop during stalled read" if cancel else "total deadline on partial reply",
          "preserves outbox and releases singleton")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="watch events 雪 ") as root:
        base = Path(root)
        reject_remote_options(base)
        lifecycle(base / "host logs")
        stalled(base / "cancel", True)
        stalled(base / "fragment", False)
