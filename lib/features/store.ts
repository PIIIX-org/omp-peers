// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 PIIIX-org contributors

/**
 * Private, versioned feature state under `~/.omp/agent/peer-state/`.
 *
 * Directory 0700, files 0600, whole-file atomic replacement. Read-modify-write is serialised across
 * processes with the host's native kernel `FileLock`, so concurrent writers never lose an update.
 * Final files are never followed through a symlink.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { FileLock } from "@oh-my-pi/pi-natives";
import { lockKey, openPrivate, windows } from "../windows";

export const LOCK_TIMEOUT_MS = 10_000;

export function stateRoot(home: string): string {
	return path.join(home, ".omp", "agent", "peer-state");
}

/** Create `dir` (and parents) owner-only; refuse a symlink or non-directory in its place. */
export function privateDir(dir: string): string {
	if (windows) { windows.mkdir(dir); return dir; }
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const info = fs.lstatSync(dir);
	if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${path.basename(dir)} is not a private directory; refusing to use it`);
	fs.chmodSync(dir, 0o700);
	return dir;
}

/**
 * Read a user-writable file without ever blocking: an O_NONBLOCK open, then only a regular file is read. A FIFO (or any other
 * non-regular file) a same-user process planted there is refused with `code: "NOT_REGULAR"` instead of hanging the caller;
 * symlinks are followed as before on Unix. On Windows only user-edited peers.json accepts inherited ACLs;
 * registry, session and feature files require private ACLs. Both reject reparse points and hard links.
 */
export function readRegularFile(file: string, source: "private" | "config" = "private"): string {
	const fd = !windows ? fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
		: source === "config" ? windows.openInput(file) : openPrivate(file, fs.constants.O_RDONLY);
	try {
		if (!fs.fstatSync(fd).isFile()) throw Object.assign(new Error("not a regular file"), { code: "NOT_REGULAR" });
		return fs.readFileSync(fd, "utf8");
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Read JSON state. A missing file yields `fallback()`. A symlink, unparsable file or one rejected by
 * `validate` (which must throw) is an error: callers must not silently overwrite state they cannot read.
 */
export function readState<T>(file: string, fallback: () => T, validate: (value: unknown) => T): T {
	let text: string;
	try {
		// O_NONBLOCK: opening a same-user FIFO must fail fast instead of blocking every caller. Only regular files are read.
		const fd = openPrivate(file, fs.constants.O_RDONLY);
		try {
			if (!fs.fstatSync(fd).isFile()) throw new Error(`${path.basename(file)} is not a regular file; refusing to read it`);
			text = fs.readFileSync(fd, "utf8");
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return fallback();
		if (code === "ELOOP") throw new Error(`${path.basename(file)} is a symlink; refusing to read it`);
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`${path.basename(file)} is not valid JSON; fix or remove it`);
	}
	try {
		return validate(parsed);
	} catch (error) {
		throw new Error(`${path.basename(file)} is invalid: ${(error as Error).message}`);
	}
}

function writeAtomic(file: string, value: unknown): void {
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		const fd = openPrivate(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
		try {
			fs.writeFileSync(fd, `${JSON.stringify(value, null, "\t")}\n`);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(tmp, file);
	} catch (error) {
		fs.rmSync(tmp, { force: true });
		throw error;
	}
}

export async function acquire(lockPath: string, timeoutMs: number): Promise<FileLock> {
	const deadline = Date.now() + timeoutMs;
	const key = lockKey(lockPath);
	for (let attempt = 0; ; attempt++) {
		const lock = FileLock.tryAcquire(key);
		if (lock.acquired) return lock;
		if (Date.now() >= deadline) throw new Error(`${path.basename(lockPath)} is busy; another process holds the state lock`);
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, Math.min(5 + attempt * 2, 40) + Math.random() * 5);
		await promise;
	}
}

/**
 * Atomic cross-process read-modify-write. `fn` runs synchronously under the lock and returns the
 * value to persist (omit `state` to leave the file untouched) and a `result` for the caller.
 */
export async function updateState<T, R>(
	file: string,
	fallback: () => T,
	validate: (value: unknown) => T,
	fn: (current: T) => { state?: T; result: R },
	timeoutMs = LOCK_TIMEOUT_MS,
): Promise<R> {
	privateDir(path.dirname(file));
	const lock = await acquire(`${file}.lock`, timeoutMs);
	try {
		const out = fn(readState(file, fallback, validate));
		if (out.state !== undefined) writeAtomic(file, out.state);
		return out.result;
	} finally {
		lock.release();
	}
}
