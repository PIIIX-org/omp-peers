// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 PIIIX-org contributors
/** Windows x64/arm64: access checks are on the token SID and DACL, never Unix mode bits. */
import { dlopen, ptr, read } from "bun:ffi";
import * as fs from "node:fs";
import * as path from "node:path";

const wide = (value: string) => Buffer.from(value + "\0", "utf16le");
const denied = () => Object.assign(new Error("expected an owner-only Windows ACL and a local, non-reparse path"), { code: "EACCES" });

function windowsApi() {
	const kernel = dlopen("kernel32.dll", {
		CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" },
		CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
		GetFileAttributesW: { args: ["ptr"], returns: "u32" },
		GetDriveTypeW: { args: ["ptr"], returns: "u32" },
		LocalFree: { args: ["ptr"], returns: "ptr" },
		OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
		GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
		WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
		CloseHandle: { args: ["u64"], returns: "i32" },
	}).symbols;
	const security = dlopen("advapi32.dll", {
		GetTokenInformation: { args: ["i64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
		EqualSid: { args: ["ptr", "ptr"], returns: "i32" },
		InitializeSecurityDescriptor: { args: ["ptr", "u32"], returns: "i32" },
		InitializeAcl: { args: ["ptr", "u32", "u32"], returns: "i32" },
		AddAccessAllowedAceEx: { args: ["ptr", "u32", "u32", "u32", "ptr"], returns: "i32" },
		SetSecurityDescriptorDacl: { args: ["ptr", "i32", "ptr", "i32"], returns: "i32" },
		SetSecurityDescriptorOwner: { args: ["ptr", "ptr", "i32"], returns: "i32" },
		SetSecurityDescriptorControl: { args: ["ptr", "u16", "u16"], returns: "i32" },
		GetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
		GetAce: { args: ["ptr", "u32", "ptr"], returns: "i32" },
	}).symbols;

	// GetCurrentProcessToken() is the -4 pseudo-handle. The TOKEN_USER buffer owns
	// the SID, and all three buffers must outlive the absolute descriptor's pointers.
	const user = new BigUint64Array(16), acl = Buffer.alloc(128), descriptor = Buffer.alloc(40);
	if (!security.GetTokenInformation(-4n, 1, user, user.byteLength, new Uint32Array(1)) || !user[0] ||
		!security.InitializeAcl(acl, acl.length, 2) || !security.AddAccessAllowedAceEx(acl, 2, 3, 0x1f01ff, user[0]) ||
		!security.InitializeSecurityDescriptor(descriptor, 1) || !security.SetSecurityDescriptorOwner(descriptor, user[0], 0) ||
		!security.SetSecurityDescriptorDacl(descriptor, 1, acl, 0) || !security.SetSecurityDescriptorControl(descriptor, 0x1000, 0x1000)) throw denied();
	// SECURITY_ATTRIBUTES (64-bit Windows), non-inheritable handle; protected DACL,
	// one inheritable FILE_ALL_ACCESS grant to this user, at creation time.
	const attributes = new BigUint64Array([24n, BigInt(ptr(descriptor)), 0n]);

	function local(file: string): void {
		if (!/^[a-z]:[\\/]/i.test(file)) throw denied();
		file = file.replaceAll("/", "\\");
		const root = path.parse(file).root;
		if (!/^[a-z]:\\$/i.test(root) || kernel.GetDriveTypeW(wide(root)) !== 3) throw denied(); // fixed drive only
		if (file === root) return;
		let current = root;
		for (const part of file.slice(root.length).split(/[\\/]/)) {
			if (!part || /[:\0]|[ .]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) throw denied();
			current = path.join(current, part);
			const flags = kernel.GetFileAttributesW(wide(current));
			if (flags === 0xffffffff) {
				// Preserve ENOENT for callers which distinguish absence from refusal.
				fs.lstatSync(current);
				throw denied();
			}
			if (flags & 0x400) throw Object.assign(new Error("Windows reparse point refused"), { code: "ELOOP" });
		}
	}

	function check(file: string, directory = false): void {
		local(file);
		const owner = new BigUint64Array(1), dacl = new BigUint64Array(1), sd = new BigUint64Array(1);
		// SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
		if (security.GetNamedSecurityInfoW(wide(file), 1, 5, owner, null, dacl, null, sd) !== 0) throw denied();
		try {
			const ace = new BigUint64Array(1);
			if (!owner[0] || !security.EqualSid(owner[0], user[0]) || !dacl[0] || read.u16(dacl[0], 4) !== 1 ||
				!security.GetAce(dacl[0], 0, ace) || read.u8(ace[0]) !== 0 || !security.EqualSid(ace[0] + 8n, user[0])) throw denied();
			// An inherit-only or non-propagating grant cannot secure future children.
			if (directory && (read.u8(ace[0], 1) & 15) !== 3) throw denied();
		} finally {
			kernel.LocalFree(sd[0]);
		}
	}

	function create(file: string, exclusive: boolean): void {
		// CREATE_NEW with an explicit owner also works with an elevated user's
		// token, whose default owner may otherwise be the Administrators group.
		const handle = kernel.CreateFileW(wide(file), 0x40000000, 7, attributes, 1, 0x80, 0n);
		if (handle === 0xffffffffffffffffn) {
			if (exclusive) throw denied();
			check(file); // another writer may have won the race
		} else kernel.CloseHandle(handle);
	}

	function mkdir(dir: string): void {
		const parent = path.dirname(dir);
		try { local(parent); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === dir) throw error;
			mkdir(parent);
		}
		// An existing directory (including one just created by a racing peer) must
		// already be private. Never repair or adopt an untrusted tree.
		kernel.CreateDirectoryW(wide(dir), attributes);
		check(dir, true);
		if (!fs.lstatSync(dir).isDirectory()) throw denied();
	}

	function birth(pid: number): string | undefined {
		if (!Number.isInteger(pid) || pid < 1 || pid > 0xffffffff) return;
		const handle = kernel.OpenProcess(0x101000, 0, pid); // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
		if (!handle) return;
		try {
			const created = new BigUint64Array(1), times = new BigUint64Array(3);
			if (kernel.WaitForSingleObject(handle, 0) !== 258 ||
				!kernel.GetProcessTimes(handle, created, times, times.subarray(1), times.subarray(2))) return;
			return created[0].toString();
		} finally {
			kernel.CloseHandle(handle);
		}
	}
	function openInput(file: string): number {
		const resolved = path.resolve(file);
		local(resolved);
		return openVerified(resolved, fs.constants.O_RDONLY, local);
	}

	return { mkdir, create, openInput, check, local, birth, buffers: [user, descriptor, acl] };
}

export const windows = process.platform === "win32" ? windowsApi() : undefined;

/** FileLock's Windows mutex hashes the exact spelling. Fold path aliases before hashing. */
export function lockKey(file: string): string {
	return windows ? path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)).toLowerCase() : file;
}

/** O_NOFOLLOW is unavailable on Windows. Require a private path and the same single-link file on both sides of open. */
export function openPrivate(file: string, flags: number): number {
	if (!windows) return fs.openSync(file, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
	if (flags & fs.constants.O_CREAT) windows.check(path.dirname(file), true);
	try {
		windows.check(file);
		if (flags & fs.constants.O_EXCL) throw denied();
	} catch (error) {
		if (!(flags & fs.constants.O_CREAT) || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		windows.create(file, !!(flags & fs.constants.O_EXCL));
	}
	return openVerified(file, flags & ~(fs.constants.O_CREAT | fs.constants.O_EXCL), windows.check);
}

/** Both ordinary local inputs and private state require the same single-link, non-reparse file after open. */
function openVerified(file: string, flags: number, check: (file: string) => void): number {
	const fd = fs.openSync(file, flags);
	try {
		check(file);
		const actual = fs.fstatSync(fd, { bigint: true }), expected = fs.lstatSync(file, { bigint: true });
		if (!actual.isFile() || actual.nlink !== 1n || actual.dev !== expected.dev || actual.ino !== expected.ino) throw denied();
		return fd;
	} catch (error) {
		fs.closeSync(fd);
		throw error;
	}
}
