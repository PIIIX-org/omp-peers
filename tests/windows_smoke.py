# SPDX-License-Identifier: MIT OR Apache-2.0
# Copyright (c) 2026 PIIIX-org contributors
"""Installed published host, real Windows named pipes and foreground delivery. No live profile."""
from concurrent.futures import ThreadPoolExecutor
import ctypes as c
from ctypes import wintypes as w
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import _winapi

from features_smoke import Harness
from smoke import GUARD_PRELOAD, GUARD_REFUSAL, OMP, REPO, isolated_env, wait_for
from scenarios.hosts import envelope
from watch import Watcher, peer_rpc, read_json
import winwatch


def pipe_access(row, other):
    # Independently inspect the actual host pipe, not a file or a mock ACL.
    handle = _winapi.CreateFile(row["sock"], 0xc0000000, 0, 0, 3, 0x40110000, 0)
    try:
        acl, sd, ace = w.LPVOID(), w.LPVOID(), w.LPVOID()
        assert winwatch.security_info(handle, 6, 4, None, None, c.byref(acl), None, c.byref(sd)) == 0
        try:
            assert acl and c.c_ushort.from_address(acl.value + 4).value == 1
            assert winwatch.get_ace(acl, 0, c.byref(ace)) and c.c_byte.from_address(ace.value).value == 0
            assert winwatch.equal(winwatch.SID, ace.value + 8), "pipe grants another principal access"
        finally:
            winwatch.free(sd)
    finally:
        winwatch.close(handle)
    assert winwatch.live(row, row["id"])
    for changed in ({"pid": other["pid"], "birth": other["birth"]}, {"birth": "0"},
                    {"sock": r"\\invalid\pipe\other"}, {"sock": other["sock"]}):
        try:
            peer_rpc({**row, **changed}, {"op": "status"})
        except ConnectionError:
            continue
        raise AssertionError("mismatched pipe identity accepted")
    assert peer_rpc(row, {"op": "status"})["info"]["id"] == row["id"]
    print("PASS pipe DACL grants only this token user; forged PID, birth, endpoint and remote address rejected")


def cli(h, script, request, *args):
    run = subprocess.run([OMP, "--preload", GUARD_PRELOAD, str(REPO / "scripts" / script), *args],
                         input=json.dumps(request) + "\n", text=True, encoding="utf-8", capture_output=True,
                         env=isolated_env(h.env), cwd=h.root, timeout=20, check=True)
    assert GUARD_REFUSAL not in run.stderr + run.stdout
    return run.stdout


def foreground(h, master):
    state = h.home / ".omp-peer-watch"
    watcher = Watcher(h.home, state, interval=0.05)
    def ready():
        again = subprocess.run([sys.executable, str(REPO / "tools/watch.py"), "--home", str(h.home)],
                               cwd=h.root, env=isolated_env(h.env), text=True, capture_output=True, timeout=10)
        assert again.returncode != 0 and "singleton lock" in again.stderr
        assert watcher.state["outbox"] and len(watcher.state["sessions"]) == 2
    deadline = time.monotonic() + 20
    def delivered():
        if time.monotonic() > deadline:
            raise AssertionError("no watcher acknowledgement from real master")
        return not watcher.state["outbox"]
    before = len(h.gateway.requests)
    watcher.run("offline-delivery", managed_stop=delivered, ready=ready)
    assert read_json(state / "completions.json")["outbox"] == []
    assert len(h.gateway.requests) == before, "notification started a provider turn"
    assert "PEER_COMPLETION_WATCHER" in json.dumps(h.ask(master, "Summarize queued notifications."))
    print("PASS real watcher singleton, acknowledgment, outbox commit, next-turn delivery and bounded stop")


def inherited_config(h, master):
    # Operator settings inherit the host profile ACL; peer state must not.
    config = h.agent / "peers.json"
    settings = {"board": {"pruneDays": 0, "staleHours": 3}, "audit": {"maxAgeDays": 19},
                "tiers": {"light": {"model": "smoke/first", "effort": "low"}}}
    config.write_text(json.dumps(settings), encoding="utf-8")
    try:
        handle = winwatch.checked_handle(config)
    except PermissionError:
        pass
    else:
        winwatch.close(handle)
        raise AssertionError("the fixture must have an ordinary host ACL, not the plugin-private ACL")
    board = h.state / "board.json"
    old = {"session": "p00000000000000ff", "name": "finished", "status": "done", "source": "report",
           "updatedAt": int((time.time() - 8 * 86400) * 1000), "updatedBy": "p00000000000000ff"}
    winwatch.write_atomic(board, json.dumps({"version": 1, "entries": [old]}).encode())
    assert "recorded only" in h.say(master, "/peers board assign worker-b write parser")
    assert old in read_json(board)["entries"], "pruneDays: 0 must preserve finished work on the next write"
    listing = h.say(master, "/peers board list")
    assert "running" in listing and "stale after 3h" in listing
    assert "maxAgeDays 19" in h.say(master, "/peers audit status")
    assert "light: smoke/first / low" in h.say(master, "/peers route")
    settings["board"]["pruneDays"] = 1
    config.write_text(json.dumps(settings), encoding="utf-8")
    alias = h.agent / "linked-config"
    os.link(config, alias)
    assert "automatic pruning paused" in h.say(master, "/peers board set worker-b blocked")
    assert old in read_json(board)["entries"], "an unsafe config must not cause fallback pruning"
    assert "light: @smol / minimal" in h.say(master, "/peers route")
    alias.unlink()
    assert "pruned 1 old finished entry" in h.say(master, "/peers board set worker-b in-progress")
    assert all(row["session"] != old["session"] for row in read_json(board)["entries"])
    config.unlink()
    print("PASS inherited peers.json honors board retention, stale threshold, audit limits and routing tiers")


def exercise(h):
    master, worker = h.start(), h.start()
    mr, wr = h.row(master), h.row(worker)
    mid, wid = mr["id"], wr["id"]
    pipe_access(wr, mr)
    assert wid in h.say(master, "/peers list")
    assert "Not the master" in h.say(worker, f"/peers do {mid} rename forbidden")
    assert "now the master" in h.say(master, "/peers master")
    assert "master already held" in h.say(worker, "/peers master")
    assert "refused" in h.say(worker, "/peers lock")
    assert "peer is locked" in h.say(master, f"/peers do {wid} rename forbidden")
    assert "allowed" in h.say(worker, "/peers unlock")
    assert "ok" in h.say(master, f"/peers do {wid} rename worker-b")
    assert "worker-b" in h.say(master, f"/peers do {wid} status")
    assert "refuse" in h.say(worker, "/peers refuse")
    assert "refuses inbound" in h.say(master, f"/peers do {wid} status")
    assert "accept" in h.say(worker, "/peers accept")
    assert "protected" in h.say(master, f"/peers set {wid} get auth.broker.url")
    assert h.say(worker, "/peers pause private").startswith("paused worker-b")
    assert "is paused" in h.say(master, f"/peers msg {wid} not delivered")
    assert "only that user" in h.say(master, f"/peers do {wid} resume")
    assert h.say(worker, "/peers resume").startswith("resumed worker-b")
    assert not h.gateway.requests
    print("PASS two real peers: authorization, master contention, control lock, refuse, pause and protected settings")

    assert "added worker-b" in h.say(master, "/peers groups add frontend worker-b")
    inherited_config(h, master)
    assert h.say(worker, "/peers locks acquire build").startswith("acquired build")
    assert h.say(master, "/peers locks acquire build").startswith("busy build")
    assert h.say(worker, "/peers locks release build").startswith("released build")
    assert "added source ci" in h.say(master, "/peers events source add ci")
    assert "spool reader ON" in h.say(master, "/peers events on cli")
    assert "events OFF" in h.say(master, "/peers events off")
    cli(h, "omp-peers-event.ts", {"id": "local-1", "type": "build", "summary": "ready"}, "--source", "ci")
    spool = next((h.state / "events-spool").glob("ev-*.json"))
    assert read_json(spool)["event"]["id"] == "local-1"
    ordinary = h.root / "event 雪.json"
    ordinary.write_text(json.dumps({"id": "local-2", "type": "build", "summary": "ready"}), encoding="utf-8")
    assert "queued" in cli(h, "omp-peers-event.ts", None, "--source", "ci", "--file", ordinary.name)
    assert {read_json(p)["event"]["id"] for p in spool.parent.glob("ev-*.json")} == {"local-1", "local-2"}
    check = h.say(master, f'/peers events test --source ci --file "{ordinary.name}"')
    assert "event: valid; id local-2" in check
    print("PASS ordinary inherited-ACL relative Windows event input through CLI and /peers events test")
    listing = json.loads(cli(h, "omp-peers-remote.ts", envelope("list")))
    assert listing["ok"] and {row["id"] for row in listing["sessions"]} == {mid, wid}
    assert all(set(row) == {"id", "name", "busy", "paused", "inbound"} for row in listing["sessions"])
    print("PASS groups, board, leases, event CLI spool and local remote-bridge listing")
    foreground(h, master)

    h.ask(worker, "Reply with the word ok.")
    session = worker.call("get_state")["sessionFile"]
    duplicate = h.start(resume=session)
    assert "session already owned" in h.say(duplicate, "/peers master")
    assert h.row(worker)["instance"] == wr["instance"]
    duplicate.close()
    worker.close()
    wait_for(lambda: not (h.registry / (wid + ".json")).exists())
    worker = h.start(resume=session)
    current = h.row(worker)
    assert current["id"] == wid and current["instance"] != wr["instance"] and current["sock"] != wr["sock"]
    assert not winwatch.live(wr, wid)
    assert "worker-b" in h.say(master, f"/peers do {wid} status")
    assert "released" in h.say(master, "/peers release")
    with ThreadPoolExecutor(2) as pool:
        replies = list(pool.map(lambda p: h.say(p, "/peers master"), [master, worker]))
    assert sum("now the master" in r for r in replies) == 1
    owner, survivor = (master, worker) if "now the master" in replies[0] else (worker, master)
    stale = h.row(owner)
    owner.proc.kill()
    owner.proc.wait(timeout=10)
    assert "now the master" in h.say(survivor, "/peers master")
    assert stale["id"] not in h.say(survivor, "/peers list")
    assert not (h.registry / (stale["id"] + ".json")).exists()
    print("PASS duplicate writer excluded; stable restart, new endpoint, concurrent election and crash recovery")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="peers 雪 ") as root:
        harness = Harness(root)
        try:
            exercise(harness)
        finally:
            harness.close()
        assert not (harness.registry / "master.json").exists()
    print("PASS Windows disposable host and registration cleanup")
