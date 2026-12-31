# SPDX-License-Identifier: MIT OR Apache-2.0
# Copyright (c) 2026 PIIIX-org contributors
"""Hosted Windows only: exercise a unique synthetic Run value and remove it even on failure."""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import winreg

from smoke import isolated_env, REPO, wait_for

sys.path.insert(0, str(REPO / "tools"))
from win_startup import RUN, contents, registration, worker_identity
import winwatch as win


def exercise(home):
    state = win.private_directory(home / "watcher 雪")
    env = isolated_env({"HOME": str(home), "PATH": os.environ["PATH"]})
    label = "org.omp-peers.ci-" + secrets.token_hex(12)
    installer = [sys.executable, str(REPO / "tools/install_watcher.py")]
    def invoke(*args, success=True):
        result = subprocess.run([*installer, *args, "--label", label, "--state-dir", str(state)],
                                env=env, cwd=home, capture_output=True, text=True, timeout=25)
        assert (result.returncode == 0) == success, (args, result.stderr)
        return result.stderr
    def owner():
        status = json.loads(contents(ready))
        assert win.birth(status["parent"]) == status["supervisorBirth"], "supervisor exited unexpectedly"
        return worker_identity(ready, status["parent"])
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, RUN, 0, winreg.KEY_QUERY_VALUE | winreg.KEY_SET_VALUE) as key:
        assert registration(key, label) is None
        unrelated = state / "unrelated.txt"
        unrelated.write_text("keep")
        foreign = ("unmanaged", winreg.REG_SZ)
        expected = None
        try:
            winreg.SetValueEx(key, label, 0, foreign[1], foreign[0])
            assert "existing logon registration" in invoke("install", success=False)
            assert registration(key, label) == foreign
            winreg.DeleteValue(key, label)
            with win.private_file(state / "completion.lock", "r+") as lock:
                win.lock(lock)
                assert "watcher busy" in invoke("install", success=False)
                assert registration(key, label) is None
            script = state / "watch.py"
            script.write_text("unmanaged")
            invoke("install", success=False)
            assert script.read_text() == "unmanaged"
            script.unlink()
            invoke("install")
            expected = registration(key, label)
            assert expected and expected[1] == winreg.REG_SZ and str(state / "win_startup.py") in expected[0]
            assert json.loads((state / "install.json").read_bytes())["label"] == label
            ready = next(state.glob("ready-*"))
            original = wait_for(owner)
            # Kill only our synthetic test worker, never a PID obtained from the user profile.
            handle = win.open_process(0x101001, False, original[0])
            assert handle
            try:
                assert original == owner()
                import _winapi
                _winapi.TerminateProcess(handle, 1)
                assert _winapi.WaitForSingleObject(handle, 5000) == 0
            finally:
                win.close(handle)
            replacement = wait_for(lambda: result if (result := owner()) and result != original else None, seconds=18)
            assert win.birth(replacement[0]) == replacement[1]
            winreg.SetValueEx(key, label, 0, foreign[1], foreign[0])
            assert "unmanaged" in invoke("uninstall", success=False)
            assert registration(key, label) == foreign and owner() == replacement
            winreg.SetValueEx(key, label, 0, expected[1], expected[0])
            invoke("uninstall", "--purge")
            assert registration(key, label) is None and not win.birth(replacement[0])
            assert unrelated.read_text() == "keep"
            for name in ["watch.py", "winwatch.py", "win_startup.py", "completions.json", "install.json"]:
                assert not (state / name).exists(), name
            assert not list(state.glob("ready-*")) and not list(state.glob("stop-*"))
            print("PASS current-user logon, crash restart, refusal of unmanaged state and graceful uninstall")
        finally:
            if expected and registration(key, label) == foreign:
                winreg.SetValueEx(key, label, 0, expected[1], expected[0])
            if (state / "install.json").is_file() and registration(key, label) is not None:
                invoke("uninstall")
            if registration(key, label) == foreign:
                winreg.DeleteValue(key, label)
            assert registration(key, label) is None


if __name__ == "__main__":
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        raise SystemExit("Run only inside the disposable GitHub-hosted Windows job")
    with tempfile.TemporaryDirectory(prefix="startup 雪 ") as root:
        exercise(Path(root))
