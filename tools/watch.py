#!/usr/bin/env python3
# SPDX-License-Identifier: MIT OR Apache-2.0
# Copyright (c) 2026 PIIIX-org contributors
"""Persist peer turn-ended notifications without reading transcripts or calling a provider.

Delivery queues metadata for the master's next ordinary turn without starting a model turn.
Busy/idle and agent_end do not establish task completion or background quiescence.
"""
import argparse
import datetime
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import signal
import socket
import stat
import sys
import tempfile
import time

if os.name == "nt":
    import winwatch
else:
    import fcntl

RPC_TIMEOUT = 2
# Allow one bounded RPC plus time to persist state before launchd escalates.
MANAGED_EXIT_TIMEOUT = RPC_TIMEOUT + 3
# A paused recipient refuses every wake. Keep the digest queued and probe again only this rarely.
PAUSED_RETRY_SECONDS = 30


class PeerPaused(ConnectionError):
    """The peer is explicitly paused: its wake gate refused the request. Not a fault; retry after it resumes."""


def open_regular(path, *, host_log=False):
    """Open `path` for reading without ever blocking: O_NONBLOCK, then only a regular file is accepted.

    A FIFO planted by a same-user process would otherwise hang the watcher in open() or read(); it is refused with OSError,
    which every caller already treats as "unreadable".
    """
    if os.name == "nt":
        try:
            return winwatch.host_log(path) if host_log else winwatch.private_file(path)
        except ValueError as error:
            raise OSError(errno.EINVAL, "unsafe path") from error
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(errno.EINVAL, "not a regular file", str(path))
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def read_json(path):
    try:
        with open_regular(path) as source:
            value = json.loads(source.read().decode("utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def private_directory(path):
    path = Path(path)
    if os.name == "nt":
        return winwatch.private_directory(path)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError("runtime directory must be an owned directory, not a symlink")
    path.chmod(0o700)
    return path


def private_open(path):
    """Open an owned regular runtime file without following a final symlink."""
    if os.name == "nt":
        return winwatch.private_file(path, "r+")
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ValueError("runtime file must be an owned regular file without hard links")
        os.fchmod(fd, 0o600)
        return os.fdopen(fd, "r+")
    except BaseException:
        os.close(fd)
        raise


def atomic_json(path, value):
    if os.name == "nt":
        return winwatch.write_atomic(path, json.dumps(value, separators=(",", ":")).encode())
    fd, temporary = tempfile.mkstemp(prefix="." + path.name + ".", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as out:
            json.dump(value, out, separators=(",", ":"))
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def alive(pid):
    if os.name == "nt":
        return winwatch.birth(pid) is not None
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def peer_rpc(peer, request, *, stop=None):
    """Use peers_send's local protocol with a total deadline and cancellable reads."""
    deadline = time.monotonic() + RPC_TIMEOUT

    def remaining():
        if stop is not None and stop():
            raise ConnectionError("watcher stopping")
        seconds = deadline - time.monotonic()
        if seconds <= 0:
            raise TimeoutError("peer acknowledgement timed out")
        return seconds

    if os.name == "nt":
        data = winwatch.exchange(peer, request, remaining)
    else:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(remaining())
            conn.connect(peer["sock"])
            conn.settimeout(remaining())
            conn.sendall(json.dumps(request).encode() + b"\n")
            data = bytearray()
            while b"\n" not in data:
                conn.settimeout(min(0.05, remaining()) if stop is not None else remaining())
                try:
                    chunk = conn.recv(65536)
                except socket.timeout:
                    continue
                if not chunk:
                    raise ConnectionError("peer closed before acknowledgement")
                data.extend(chunk)
                if len(data) > 256 * 1024:
                    raise ConnectionError("peer response too large")
    remaining()  # A late acknowledgement cannot commit a cancelled delivery.
    response = json.loads(data.split(b"\n", 1)[0])
    if isinstance(response, dict) and response.get("ok") is False and response.get("paused") is True:
        raise PeerPaused("peer is paused")
    if not isinstance(response, dict) or response.get("ok") is not True:
        # Peer error text can contain private content. Do not copy it into logs.
        raise ConnectionError("peer refused notification")
    return response


class Watcher:
    def __init__(self, home, state_dir, interval=1, digest_interval=300):
        self.home = Path(home).expanduser().absolute()
        self.registry = self.home / ".omp/run/peers"
        self.log_dir = self.home / ".omp/logs"
        self.state_dir = private_directory(state_dir)
        self.state_file = self.state_dir / "completions.json"
        self.state = None  # Load only after acquiring the singleton lock.
        self.interval = interval
        self.digest_interval = digest_interval
        self.next_send = 0
        self.stopping = False
        self.managed_stop = None
        self.last_error = None
        self.dirty = False
        self.restored = False

    def load(self):
        with private_open(self.state_file) as source:
            text = source.read()
        self.restored = bool(text)
        if text:
            value = json.loads(text)
            if (not isinstance(value, dict) or value.get("version") != 1
                    or not isinstance(value.get("since"), (float, int))
                    or not all(isinstance(value.get(k), dict) for k in ("sessions", "cursors"))
                    or not all(isinstance(value.get(k), list) for k in ("seen", "outbox"))):
                raise ValueError("unsupported watcher state; preserve it before resetting")
            self.state = value
        else:
            self.state = {"version": 1, "since": time.time(), "sessions": {},
                          "cursors": {}, "seen": [], "outbox": []}
            self.dirty = True

    def save(self):
        if self.dirty:
            atomic_json(self.state_file, self.state)
            self.dirty = False

    def snapshot(self):
        # Stable session + process identity survives peer-ID rotation. Prefer each
        # process's newest registration, then combine live processes conservatively.
        by_process = {}
        if os.name == "nt":
            try:
                winwatch.check_directory(self.registry)
            except FileNotFoundError:
                return {}
        for path in sorted(self.registry.glob("p*.json")):
            peer = read_json(path)
            if os.name == "nt" and not winwatch.live(peer, path.stem):
                continue
            sid = peer.get("sessionId")
            if (not isinstance(sid, str) or not sid or (os.name != "nt" and not alive(peer.get("pid")))
                    or not isinstance(peer.get("sock"), str) or not peer["sock"]):
                continue
            key = peer["pid"]
            if str(peer.get("updatedAt", "")) >= str(by_process.get(key, {}).get("updatedAt", "")):
                by_process[key] = peer
        sessions = {}
        for peer in by_process.values():
            sessions.setdefault(peer["sessionId"], []).append(peer)
        return sessions

    def master(self):
        claim = read_json(self.registry / "master.json")
        identity = claim.get("id")
        # Registry IDs are filenames, not arbitrary paths supplied by the claim.
        if not isinstance(identity, str) or not identity.startswith("p") or Path(identity).name != identity:
            return None
        peer = read_json(self.registry / (identity + ".json"))
        if os.name == "nt":
            if (claim.get("instance") == peer.get("instance") and claim.get("pid") == peer.get("pid")
                    and winwatch.live(peer, identity)):
                return peer
            return None
        if (peer.get("id") == identity and peer.get("pid") == claim.get("pid")
                and alive(peer.get("pid")) and isinstance(peer.get("sock"), str) and peer["sock"]):
            return peer
        return None

    def enqueue(self, sid, name, key, kind, detail, turn=None):
        event_id = hashlib.sha256((sid + "/" + key).encode()).hexdigest()[:20]
        if event_id in self.state["seen"]:
            return
        self.state["seen"].append(event_id)
        self.state["seen"] = self.state["seen"][-8192:]
        self.state["outbox"].append({"event": event_id, "session": sid,
                                     "name": str(name)[:160], "kind": kind, "detail": detail,
                                     "queued_at": time.time(), **({"turn": turn} if turn else {})})
        self.dirty = True

    def notifications(self, sessions, baseline=False):
        """Read the plugin's metadata journal, never session/transcript files."""
        master = self.master()
        master_sid = master.get("sessionId") if master else None
        if os.name == "nt":
            try:
                winwatch.check_directory(self.registry / "notifications")
            except FileNotFoundError:
                return
        for path in sorted((self.registry / "notifications").glob("*.jsonl")):
            try:
                if os.name == "nt":
                    winwatch.local(path)
                info = path.stat()
                cursor = self.state["cursors"].get(str(path))
                # Bound first-install receipt history; old end records still fail the baseline check.
                position = max(0, info.st_size - 4 * 1024 * 1024) if cursor is None and baseline and not self.restored else 0
                if cursor and cursor[0] == info.st_ino and cursor[1] <= info.st_size:
                    position = cursor[1]
                with open_regular(path) as source:
                    source.seek(max(0, position - 1))
                    if position and source.read(1) != b"\n":
                        while True:
                            fragment = source.readline(16384)
                            if not fragment or fragment.endswith(b"\n"):
                                break
                    for _ in range(2000):
                        start = source.tell()
                        line = source.readline(16384)
                        if not line:
                            break
                        if not line.endswith(b"\n"):
                            source.seek(start)
                            break
                        try:
                            item = json.loads(line)
                            sid, turn = item.get("sessionId"), item.get("turnId")
                            stamp = item.get("timestamp")
                            if (item.get("version") != 1 or not isinstance(sid, str) or not sid
                                    or not isinstance(turn, str) or not turn or len(turn) > 128
                                    or not isinstance(stamp, (int, float)) or isinstance(stamp, bool)
                                    or not math.isfinite(stamp)
                                    or (stamp < self.state["since"] and item.get("type") != "report")):
                                continue
                        except (ValueError, AttributeError):
                            continue
                        record = self.state["sessions"].setdefault(sid, {"busy": False, "active_since": 0})
                        if item.get("type") == "report":
                            destination = item.get("destinationSessionId")
                            identity = item.get("destinationId")
                            if (item.get("report") not in ("DONE", "BLOCKED", "WAITING", "DECISION")
                                    or not isinstance(destination, str) or not destination
                                    or not isinstance(identity, str) or not identity):
                                continue
                            reports = record.setdefault("reports", {})
                            destinations = reports.setdefault(turn, [])
                            receipt = [destination, identity]
                            if receipt not in destinations:
                                destinations.append(receipt)
                            while len(reports) > 256:
                                del reports[next(iter(reports))]
                        elif item.get("type") == "end":
                            record.setdefault("log_times", []).append(stamp)
                            record["log_times"] = record["log_times"][-256:]
                            if sid != master_sid and not record.get("was_master", False):
                                peers = sessions.get(sid, [])
                                name = peers[0].get("name", sid) if peers else item.get("name", sid)
                                self.enqueue(sid, name, "turn/" + turn, "agent_end", "agent loop ended", turn)
                        self.dirty = True
                    new_cursor = [info.st_ino, source.tell()]
                if cursor != new_cursor:
                    self.state["cursors"][str(path)] = new_cursor
                    self.dirty = True
            except OSError as error:
                self.report_error("notification metadata unavailable: " + type(error).__name__)

    def lifecycle(self, sid, peers, record, baseline=False, notify=True):
        if os.name == "nt":
            try:
                winwatch.local(self.log_dir)
            except FileNotFoundError:
                return
        for pid in sorted({peer["pid"] for peer in peers}):
            metadata_healthy = any(peer["pid"] == pid and peer.get("notificationVersion") == 1 for peer in peers)
            for path in sorted(self.log_dir.glob("omp.*." + str(pid) + ".log")):
                try:
                    if os.name == "nt":
                        winwatch.local(path)
                    info = path.stat()
                    cursor = self.state["cursors"].get(str(path))
                    if metadata_healthy:
                        checkpoint = [info.st_ino, info.st_size]
                        if cursor != checkpoint:
                            self.state["cursors"][str(path)] = checkpoint
                            self.dirty = True
                        continue
                    if cursor is None:
                        # Existing startup logs establish a baseline, not a replay.
                        position = info.st_size if baseline else 0
                    else:
                        position = cursor[1] if cursor[0] == info.st_ino and cursor[1] <= info.st_size else 0
                    with open_regular(path, host_log=True) as source:
                        source.seek(position)
                        for _ in range(2000):
                            start = source.tell()
                            line = source.readline(1024 * 1024)
                            if not line:
                                break
                            if not line.endswith(b"\n"):
                                source.seek(start)
                                break
                            if b"agent_end maintenance routing" not in line:
                                continue
                            try:
                                item = json.loads(line)
                                if (not isinstance(item, dict)
                                        or item.get("message") != "agent_end maintenance routing"
                                        or item.get("route") != "entered" or item.get("sessionId") != sid):
                                    continue
                                stamp = item.get("timestamp", "")
                                ended = datetime.datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
                                if not math.isfinite(ended) or ended < self.state["since"]:
                                    continue
                            except (ValueError, TypeError, AttributeError, OverflowError):
                                continue
                            record.setdefault("log_times", []).append(ended)
                            record["log_times"] = record["log_times"][-256:]
                            self.dirty = True
                            if not notify or any(start <= ended <= edge for start, edge in record.get("notified_edges", [])):
                                continue
                            reason = item.get("stopReason")
                            if reason not in ("stop", "length", "toolUse", "error", "aborted"):
                                reason = "unknown"
                            self.enqueue(sid, peers[0].get("name", sid), "agent_end/" + str(ended),
                                         "agent_end", "agent loop ended; stopReason=" + reason)
                        new_cursor = [info.st_ino, source.tell()]
                    if cursor != new_cursor:
                        self.state["cursors"][str(path)] = new_cursor
                        self.dirty = True
                except OSError as error:
                    self.report_error("lifecycle metadata unavailable: " + type(error).__name__)

    def observe(self, baseline=False):
        sessions = self.snapshot()
        master = self.master()
        master_sid = master.get("sessionId") if master else None
        now = time.time()
        self.notifications(sessions, baseline=baseline)
        for sid, peers in sessions.items():
            busy = any(p.get("busy") is True for p in peers)
            record = self.state["sessions"].get(sid)
            if record is None:
                record = {"busy": busy, "active_since": now if busy else 0}
                self.state["sessions"][sid] = record
                self.dirty = True
            processes = sorted({str(p["pid"]) + ":" + str(p.get("startedAt", "")) for p in peers})
            previous = record.get("processes", processes)
            if not set(previous).intersection(processes):
                # A replacement process establishes its own baseline. Its initial
                # idle state cannot finish the previous process's abandoned turn.
                record.update(busy=busy, active_since=now if busy else 0)
                self.dirty = True
            if previous != processes or "processes" not in record:
                record["processes"] = processes
                self.dirty = True
            is_master = sid == master_sid
            self.lifecycle(sid, peers, record, baseline=baseline,
                           notify=not is_master and not record.get("was_master", False))
            if is_master or record.get("was_master", False):
                # Consume master lifecycle metadata without reflecting watcher-
                # triggered master turns back into the notification queue.
                values = {"busy": busy, "active_since": record.get("active_since", 0) if busy else 0,
                          "edges": [], "edge_turns": {}, "edge_peers": {}, "was_master": is_master}
                if any(record.get(key) != value for key, value in values.items()):
                    record.update(values)
                    self.dirty = True
                continue
            if busy and not record["busy"]:
                record["active_since"] = now
                self.dirty = True
            if not busy and record["busy"]:
                record.setdefault("edges", []).append([record.get("active_since", 0), now])
                # Persist only lifecycle metadata, not sockets or private status.
                record.setdefault("edge_peers", {})[str(now)] = [
                    {key: p[key] for key in ("pid", "name", "notificationVersion") if key in p}
                    for p in peers
                ]
                turns = {p.get("notificationTurnId") if p.get("notificationVersion") == 1 else None for p in peers}
                if len(turns) == 1 and all(isinstance(turn, str) and turn for turn in turns):
                    record.setdefault("edge_turns", {})[str(now)] = next(iter(turns))
                self.dirty = True
            if record["busy"] != busy:
                record["busy"] = busy
                self.dirty = True
        live_pids = {p["pid"] for peers in sessions.values() for p in peers}
        for sid, record in self.state["sessions"].items():
            edges = record.get("edges", [])
            if not edges:
                continue
            peers = sessions.get(sid, [])
            # A durable edge is evidence of a yield even if its process has left.
            # Never let an old PID alias consume another live session's log cursor.
            sources = {}
            for _, edge in edges:
                saved = record.get("edge_peers", {}).get(str(edge))
                if saved is None:
                    # Version-1 states written before source metadata was added.
                    saved = [{"pid": int(process.split(":", 1)[0]),
                              "notificationVersion": 1 if str(edge) in record.get("edge_turns", {}) else None}
                             for process in record.get("processes", [])]
                for peer in saved:
                    if peer["pid"] not in live_pids:
                        sources[peer["pid"]] = peer
            if sources:
                self.lifecycle(sid, list(sources.values()), record, baseline=False,
                               notify=sid != master_sid and not record.get("was_master", False))
            waiting = []
            for start, edge in record.get("edges", []):
                if now - edge < 2:
                    waiting.append([start, edge])
                    continue
                # Give the lifecycle logger time to flush, then coalesce the log
                # and registry observations into one event for the same turn.
                turn = record.get("edge_turns", {}).pop(str(edge), None)
                saved = record.get("edge_peers", {}).pop(str(edge), [])
                name = (saved or peers or [{}])[0].get("name", sid)
                if turn or not any(start <= ended <= edge for ended in record.get("log_times", [])):
                    self.enqueue(sid, name, "turn/" + turn if turn else "idle/" + str(edge),
                                 "idle_transition", "observed active -> idle", turn)
                    record.setdefault("notified_edges", []).append([start, edge])
                    record["notified_edges"] = record["notified_edges"][-256:]
                self.dirty = True
            record["edges"] = waiting
        # Departure alone never creates an edge.
        self.save()
        return sessions

    def describe(self, event, sessions):
        peers = sessions.get(event["session"], [])
        states = []
        for peer in peers:
            if self.stopping:
                break
            try:
                info = peer_rpc(peer, {"op": "status"}, stop=self.is_stopping).get("info")
                if isinstance(info, dict):
                    states.append(info)
            except (OSError, ValueError, KeyError, ConnectionError):
                continue
        yielded = "agent yielded; " if event["kind"] in ("agent_end", "idle_transition") else ""
        if not states:
            live = yielded + "live state unavailable; background/task completion UNKNOWN"
        else:
            activities = [s["activity"] if isinstance(s.get("activity"), dict) else {} for s in states]
            def count(key):
                values = [activity.get(key) for activity in activities]
                if len(states) == len(peers) and all(type(v) is int and v >= 0 for v in values):
                    # Registrations describe the same logical session, not additive workers.
                    return str(max(values))
                return "?"

            counts = "jobs=" + count("activeJobs") + "; active subagents=" + count("activeSubagents")
            active = any(s.get("busy") is True for s in states)
            work = any(s.get("hasPendingAsyncWork") is True or any(
                type(value) is int and value > 0
                for value in (activity.get("activeJobs"), activity.get("activeSubagents"))
            ) for s, activity in zip(states, activities))
            if work:
                live = "background work pending; NOT task-complete"
            elif (not active and len(states) == len(peers)
                  and all(s.get("busy") is False and s.get("isSettled") is True
                          and s.get("hasPendingAsyncWork") is False for s in states)):
                live = "session reports quiescence (settled; no pending wake work); task completion unverified"
            else:
                live = "live=" + ("active" if active else "idle/unknown")
                live += "; background/task completion UNKNOWN (quiescence unavailable)"
            live = yielded + live + "; " + counts
        return (f"- {json.dumps(event['name'], ensure_ascii=True)}: {event['detail']} "
                f"[{event['kind']}; session={event['session']}; event={event['event']}"
                + (f"; turn={event['turn']}" if event.get("turn") else "") + f"] {live}")

    def deliver(self, sessions):
        if self.stopping or not self.state["outbox"] or time.monotonic() < self.next_send:
            return
        master = self.master()  # Re-resolve the current owner on every attempt.
        if not master:
            return
        outbox = self.state["outbox"]
        filtered = []
        for event in outbox:
            if event["session"] == master.get("sessionId"):
                continue
            reports = self.state["sessions"].get(event["session"], {}).get("reports", {})
            if event.get("turn") and [master.get("sessionId"), master.get("id")] in reports.get(event["turn"], []):
                continue  # This exact recipient already accepted an explicit report for this turn.
            filtered.append(event)
        if len(filtered) != len(outbox):
            self.state["outbox"] = outbox = filtered
            self.dirty = True
            self.save()
        if not outbox:
            return
        now = time.time()
        immediate = any(e["kind"] == "test" for e in outbox)
        due = min(e.get("queued_at", 0) + self.digest_interval for e in outbox)
        if not immediate and now < max(due, self.state.get("next_digest_at", 0)):
            return
        batch = outbox[:20]
        text = "PEER_COMPLETION_WATCHER\nIdle/turn-ended digest (" + str(len(batch)) + " transitions):\n"
        descriptions = []
        for event in batch:
            if self.stopping:
                return
            descriptions.append(self.describe(event, sessions))
        text += "\n".join(descriptions)
        text += ("\nMetadata notification only. No parked project is authorized to resume. "
                 "Deduplicate by event ID; turn ended/idle is not task done. Background work may remain.")
        if self.stopping:
            return
        self.next_send = time.monotonic() + 3.2  # Below the peer's 20 messages/minute limit.
        try:
            peer_rpc(master, {"op": "message", "from": {"id": "completion-watcher", "name": "Completion watcher"},
                             "text": text, "notificationOnly": True}, stop=self.is_stopping)
        except PeerPaused:
            # The master is paused: every digest stays queued, unacknowledged, and the retry is slow and quiet.
            self.next_send = time.monotonic() + PAUSED_RETRY_SECONDS
            if not self.stopping:
                self.report_error("notification deferred: the master session is paused; digests stay queued until it resumes")
            return
        except (OSError, ValueError, ConnectionError) as error:
            if not self.stopping:
                self.report_error("notification pending retry: " + type(error).__name__)
            return
        ids = {e["event"] for e in batch}
        self.state["outbox"] = [e for e in outbox if e["event"] not in ids]
        self.state["next_digest_at"] = time.time() + self.digest_interval
        self.dirty = True
        self.save()
        self.last_error = None
        print("WATCHER_DELIVERED " + json.dumps({"master": master["id"], "events": sorted(ids),
                                               "kinds": [e["kind"] for e in batch]}), flush=True)

    def report_error(self, text):
        if text != self.last_error:
            print("WATCHER_WARNING " + text, file=sys.stderr, flush=True)
            self.last_error = text

    def stop(self, *_):
        self.stopping = True

    def is_stopping(self):
        if self.managed_stop and self.managed_stop():
            self.stopping = True
        return self.stopping

    def run(self, test_message=None, *, managed_stop=None, ready=None):
        self.managed_stop = managed_stop
        with private_open(self.state_dir / "completion.lock") as lock:
            try:
                if os.name == "nt":
                    winwatch.lock(lock)
                else:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise SystemExit("A completion watcher already holds the singleton lock")
            lock.seek(0)
            lock.truncate()
            lock.write(str(os.getpid()))
            lock.flush()
            self.load()
            for sig in (signal.SIGTERM, signal.SIGINT):
                signal.signal(sig, self.stop)
            sessions = self.observe(baseline=True)
            if test_message:
                self.enqueue("", "WATCHER_TEST", test_message, "test", "operator notification test")
                self.save()
            if ready:
                ready()
            print("WATCHER_READY " + json.dumps({"pid": os.getpid(), "sessions": len(sessions)}), flush=True)
            while not self.is_stopping():
                try:
                    sessions = self.observe()
                    self.deliver(sessions)
                except (OSError, ValueError, KeyError, TypeError, ConnectionError) as error:
                    self.report_error("watch loop recovered: " + type(error).__name__)
                # Keep signal handling lock-free and bound wakeup even for long intervals.
                wake_at = time.monotonic() + self.interval
                while not self.is_stopping():
                    remaining = wake_at - time.monotonic()
                    if remaining <= 0:
                        break
                    time.sleep(min(0.05, remaining))
            self.save()
            print("WATCHER_STOPPED", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, default=Path.home(), help="OS home containing .omp/run/peers and .omp/logs")
    parser.add_argument("--state-dir", type=Path, help="private runtime directory (default: HOME/.omp-peer-watch)")
    parser.add_argument("--interval", type=float, default=1)
    parser.add_argument("--digest-interval", type=float, default=300,
                        help="seconds between unreported transition digests (default: 300)")
    parser.add_argument("--notify-test", help="deduplication key for an operator test; may start a master model turn")
    args = parser.parse_args()
    if not math.isfinite(args.interval) or args.interval <= 0:
        parser.error("--interval must be finite and positive")
    if not math.isfinite(args.digest_interval) or args.digest_interval <= 0:
        parser.error("--digest-interval must be finite and positive")
    home = args.home.expanduser().absolute()
    state_dir = (args.state_dir or home / ".omp-peer-watch").expanduser().absolute()
    try:
        Watcher(home, state_dir, args.interval, args.digest_interval).run(args.notify_test)
    except (OSError, ValueError) as error:
        raise SystemExit("Watcher startup failed: " + type(error).__name__) from None


if __name__ == "__main__":
    main()
