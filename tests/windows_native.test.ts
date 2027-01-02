// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 PIIIX-org contributors
// Windows-only CI entry. These assertions require real NTFS security and kernel objects.
import { afterAll, expect, test } from "bun:test";
import { FileLock } from "@oh-my-pi/pi-natives";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import net from "node:net";
import { expectViolations } from "./netguard_policy";
import { lockKey, openPrivate, windows } from "../lib/windows";
import { privateDir, readRegularFile, readState, updateState } from "../lib/features/store";
import { readSecretFile } from "../lib/features/secretfile";
import { readSecretFile as readHmac } from "../lib/features/events-ingest";
import { scanSpool, spoolDir, writeSpoolEvent } from "../lib/features/events-spool";
import { resolveSshBin, runSsh, sshEnv } from "../lib/features/hosts";
import { livePipe, pipeName } from "../lib/peer-pipe";

if (!windows) throw new Error("Windows-native runner required");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "peers 雪 "));
const root = privateDir(path.join(home, "private"));
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

function put(file: string, value: string) {
	const fd = openPrivate(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
	try { fs.writeFileSync(fd, value); } finally { fs.closeSync(fd); }
}

test("an added Everyone read ACE, hard links, junctions, ADS and device paths are refused", () => {
	const credential = path.join(root, "local key");
	put(credential, "x".repeat(24));
	expect(readSecretFile(credential)).toHaveLength(24);
	expect(readHmac(credential).ok).toBe(true);
	const link = path.join(root, "other");
	fs.linkSync(credential, link);
	expect(() => readSecretFile(credential)).toThrow();
	expect(() => readRegularFile(link, "config")).toThrow();
	fs.unlinkSync(link);
	const junction = path.join(home, "junction");
	fs.symlinkSync(root, junction, "junction");
	expect(() => privateDir(path.join(junction, "child"))).toThrow();
	expect(fs.existsSync(path.join(root, "child"))).toBe(false);
	expect(() => readRegularFile(path.join(junction, "local key"))).toThrow();
	expect(() => readRegularFile(path.join(junction, "local key"), "config")).toThrow();
	expect(() => readRegularFile(credential + ":other")).toThrow();
	expect(() => readRegularFile(path.join(root, "NUL"))).toThrow();
	for (const file of [credential, privateDir(path.join(home, "other dir"))]) {
		const result = Bun.spawnSync([path.join(process.env.SystemRoot!, "System32", "icacls.exe"), file, "/grant", "*S-1-1-0:(R)"]);
		expect(result.exitCode).toBe(0);
		if (file === credential) {
			expect(() => readSecretFile(file)).toThrow();
			expect(() => readRegularFile(file)).toThrow();
			expect(readHmac(file).ok).toBe(false);
		} else expect(() => privateDir(file)).toThrow();
	}
});

test("case aliases contend, atomic updates preserve every writer and malformed state is not replaced", async () => {
	const file = path.join(root, "count.json");
	const update = () => updateState(file, () => 0, Number, n => ({ state: n + 1, result: n + 1 }));
	const lock = FileLock.tryAcquire(lockKey(`${file}.lock`));
	try {
		expect(lock.acquired).toBe(true);
		expect(FileLock.tryAcquire(lockKey(`${file.toUpperCase()}.LOCK`)).acquired).toBe(false);
	} finally { lock.release(); }
	await Promise.all(Array.from({ length: 8 }, update));
	expect(readState(file, () => 0, Number)).toBe(8);
	fs.writeFileSync(file, "broken");
	await expect(update()).rejects.toThrow("not valid JSON");
	expect(readRegularFile(file)).toBe("broken");
	expect(fs.readdirSync(root).some(name => name.endsWith(".tmp"))).toBe(false);
});

test("event producer and consumer require private files even without Unix mode bits", () => {
	const dir = privateDir(spoolDir(home));
	const event = { id: "build-8", type: "build", summary: "finished" };
	expect(writeSpoolEvent(home, "ci", event).ok).toBe(true);
	const entry = scanSpool(dir).entries[0];
	expect("body" in entry).toBe(true);
	expect(JSON.parse(readRegularFile(path.join(dir, entry.name))).event).toMatchObject(event);
});

test("stale creation time, altered incarnation, arbitrary local pipe and remote UNC fail discovery", () => {
	const id = "p" + "1".repeat(16), instance = "a".repeat(16), pid = process.pid;
	const row = { instance, birth: windows!.birth(pid), sock: pipeName(root, id, instance) };
	expect(livePipe(root, id, pid, row)).toBe(true);
	for (const other of [{ birth: "0" }, { instance: "b".repeat(16) }, { sock: String.raw`\\.\pipe\foreign` }, { sock: String.raw`\\invalid\pipe\foreign` }]) {
		expect(livePipe(root, id, pid, { ...row, ...other })).toBe(false);
	}
});

test("network guard covers Windows executable aliases, shell forms and UNC", async () => {
	for (const command of [["SsH.ExE", "-V"], ["git.CMD", "--version"], ["cmd.exe", "/c", "curl.exe --version"],
		["powershell.exe", "-Command", "Invoke-WebRequest -?"], ["pwsh", "-c", "& 'C:\\Tools\\wget.exe' --help"]]) {
		const violations = await expectViolations(() => { expect(() => Bun.spawnSync(command)).toThrow("network guard: refused"); });
		expect(violations).toHaveLength(1);
	}
	const refusals = await expectViolations(() => { expect(() => net.connect(String.raw`\\invalid\pipe\peer`)).toThrow("network guard: refused"); });
	expect(refusals).toHaveLength(1);
});

test("only local ssh.exe resolves; processes receive literal argv, bounded output and a hard deadline", async () => {
	const tools = privateDir(path.join(home, "native tools"));
	fs.writeFileSync(path.join(tools, "ssh.cmd"), "exit 1");
	expect(() => resolveSshBin(tools)).toThrow("ssh client not found");
	const exe = path.join(tools, "ssh.exe");
	fs.copyFileSync(path.join(process.env.SystemRoot!, "System32", "where.exe"), exe);
	expect(resolveSshBin(`.;${tools}`)).toBe(exe);
	const env = sshEnv({ HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH });
	const run = (code: string, timeoutMs = 5000) => runSsh([process.execPath, "-e", code], "", { timeoutMs, stdoutMax: 4096, stderrMax: 1024, env });
	const literal = "a;b $HOME & 雪";
	const result = await run(`console.log(${JSON.stringify(literal)})`);
	expect(result.stdout.trim()).toBe(literal);
	expect(result.exitCode).toBe(0);
	expect(await run('console.log("x".repeat(8192));setInterval(() => {}, 1000)')).toMatchObject({ overflow: true, timedOut: false });
	const timed = await run(`const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {stdout: "inherit"}); console.log(child.pid); setInterval(() => {}, 1000)`, 1800);
	expect(timed.timedOut).toBe(true);
	expect(Number(timed.stdout)).toBeGreaterThan(0);
	expect(windows!.birth(Number(timed.stdout))).toBeUndefined();
}, 12000);
