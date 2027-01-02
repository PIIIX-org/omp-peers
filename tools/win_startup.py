# SPDX-License-Identifier: MIT OR Apache-2.0
# Copyright (c) 2026 PIIIX-org contributors
"""Opt-in, per-user Windows logon supervisor. Does not use a service or elevation."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time
import winreg

ROOT = Path(__file__).absolute().parent
if __name__ == "__main__":
    # Isolated interpreter (-I -S): only import the installed, private siblings.
    sys.path.insert(0, str(ROOT))

import winwatch as win
from watch import MANAGED_EXIT_TIMEOUT, Watcher

RUN = r"Software\Microsoft\Windows\CurrentVersion\Run"
SCRIPTS = ("watch.py", "winwatch.py", "win_startup.py")
MANIFEST = "install.json"


@contextmanager
def lease(path, deadline=0):
    with win.private_file(path, "r+") as handle:
        while True:
            try:
                win.lock(handle)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise RuntimeError("watcher busy; refusing to replace a live instance") from None
                time.sleep(0.05)
        yield


def contents(path):
    with win.private_file(path) as source:
        return source.read()


def worker_identity(path, supervisor):
    # A stale ready file is not proof: validate both processes, including PID
    # reuse. The shared-delete read handle never blocks the next atomic publish.
    try:
        status = json.loads(contents(path))
    except FileNotFoundError:
        return None
    if status["parent"] != supervisor or not status["born"] or win.birth(status["pid"]) != status["born"]:
        return None
    return status["pid"], status["born"]


def create(path, data):
    with win.private_file(path, "w+b", exclusive=True) as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())


def registration(key, label):
    try:
        return winreg.QueryValueEx(key, label)
    except FileNotFoundError:
        return None


def command(root, interpreter):
    return [str(interpreter), "-I", "-S", "-B", str(root / "win_startup.py")]


def verify(root, key, label=None):
    record = json.loads(contents(root / MANIFEST))
    if (record.get("installer") != "omp-peers-win-v1" or record.get("root") != str(root)
            or record.get("home") != str(Path.home().absolute()) or (label and label != record.get("label"))
            or registration(key, record["label"]) != (subprocess.list2cmdline(command(root, record["python"])), winreg.REG_SZ)
            or any(record["hashes"][name] != hashlib.sha256(contents(root / name)).hexdigest() for name in SCRIPTS)):
        raise ValueError("refusing an unmanaged or modified login registration")
    return record


def install(home, root, label, python, interval, key):
    if registration(key, label) is not None:
        raise ValueError("refusing to overwrite an existing logon registration")
    if python.name.lower() == "python.exe":
        windowless = python.with_name("pythonw.exe")
        win.local(windowless, missing=True)
        if windowless.is_file():
            python = windowless
    argv = command(root, python)
    value = subprocess.list2cmdline(argv)
    if len(value.encode("utf-16-le")) > 518:
        raise ValueError("logon command too long; use a shorter --state-dir")
    scripts = {name: (ROOT / name).read_bytes() for name in SCRIPTS}
    record = {"installer": "omp-peers-win-v1", "label": label, "root": str(root), "home": str(home),
              "python": str(python), "interval": interval, "instance": secrets.token_hex(16),
              "hashes": {name: hashlib.sha256(data).hexdigest() for name, data in scripts.items()}}
    created = []
    registered = False
    try:
        with lease(root / "supervisor.lock"), lease(root / "completion.lock"):
            for name, data in {**scripts, MANIFEST: json.dumps(record).encode()}.items():
                create(root / name, data)
                created.append(root / name)
            if registration(key, label) is not None:
                raise ValueError("logon registration changed")
            winreg.SetValueEx(key, label, 0, winreg.REG_SZ, value)
            registered = True
        with open(os.devnull, "r+b") as null:
            proc = subprocess.Popen(argv, cwd=root, stdin=null, stdout=null, stderr=null,
                                    creationflags=subprocess.CREATE_NO_WINDOW)
        deadline = time.monotonic() + 10
        while proc.poll() is None and time.monotonic() < deadline:
            if worker_identity(root / ("ready-" + record["instance"]), proc.pid):
                print("Installed current-user logon watcher: " + label)
                return
            time.sleep(0.05)
        raise RuntimeError("supervisor did not start")
    except BaseException:
        if registered:
            uninstall(root, label, False, key)
        else:
            for path in reversed(created):
                path.unlink(missing_ok=True)
        raise


def uninstall(root, label, purge, key):
    record = verify(root, key, label)
    instance = record["instance"]
    stop = root / ("stop-" + instance)
    # The installation-specific request is observed by our supervisor and child
    # only. Never signal a PID read from disk or remove files held by a stranger.
    win.write_atomic(stop, b"stop")
    deadline = time.monotonic() + MANAGED_EXIT_TIMEOUT
    with lease(root / "supervisor.lock", deadline), lease(root / "completion.lock", deadline):
        if verify(root, key, label) != record:
            raise ValueError("installation changed during shutdown")
        winreg.DeleteValue(key, label)
        for name in (*SCRIPTS, MANIFEST, "ready-" + instance, stop.name):
            (root / name).unlink(missing_ok=True)
        if purge:
            (root / "completions.json").unlink(missing_ok=True)
    print("Removed current-user logon watcher: " + label)


def manage(action, home, root, label, python, interval, purge):
    # Validate the drive and every component before is_file, access, is_dir,
    # etc. A metadata probe on a UNC path could itself initiate SMB traffic.
    if action == "uninstall":
        win.check_directory(root)
    else:
        win.local(python)
        if not python.is_file() or not os.access(python, os.X_OK):
            raise ValueError("--python must identify an executable Python 3 interpreter")
        win.private_directory(root)
    with lease(root / "install.lock"), winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN, 0,
                                                          winreg.KEY_QUERY_VALUE | winreg.KEY_SET_VALUE) as key:
        if action == "install":
            install(home, root, label, python, interval, key)
        else:
            uninstall(root, label, purge, key)


def supervise():
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN) as key:
        record = verify(ROOT, key)
    instance = record["instance"]
    stop = ROOT / ("stop-" + instance)
    ready = ROOT / ("ready-" + instance)
    if len(sys.argv) == 4 and sys.argv[1] == "--worker":
        parent, born = int(sys.argv[2]), sys.argv[3]
        def stopped():
            return stop.exists() or win.birth(parent) != born
        if not stopped():
            watcher = Watcher(Path(record["home"]), ROOT, digest_interval=record["interval"])
            def publish():
                pid = os.getpid()
                status = {"parent": parent, "supervisorBirth": born, "pid": pid, "born": win.birth(pid)}
                win.write_atomic(ready, json.dumps(status).encode())
            watcher.run(managed_stop=stopped, ready=publish)
        return
    with lease(ROOT / "supervisor.lock"):
        pid = os.getpid()
        born = win.birth(pid)
        if not born:
            raise RuntimeError("cannot establish supervisor identity")
        argv = command(ROOT, record["python"]) + ["--worker", str(pid), born]
        while not stop.exists():
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN) as key:
                if verify(ROOT, key) != record:
                    return
            subprocess.run(argv, cwd=ROOT, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
            # Do not unlink the readiness file on an unexpected exit: a reader
            # might still have it open. The next worker atomically supersedes it.
            # Only an explicit managed stop should end supervision.
            # Throttle crash restarts without extending the stop deadline.
            for _ in range(50):
                if stop.exists():
                    return
                time.sleep(0.1)


if __name__ == "__main__":
    supervise()
