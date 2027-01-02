// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 PIIIX-org contributors

/**
 * peers — cross-session messaging + master-session control for omp.
 *
 * Every top-level omp process on this machine:
 *   - publishes ~/.omp/run/peers/<id>.json and listens on a private Unix socket or same-user Windows named pipe,
 *   - can message any other peer (`peers_send`, `/peers msg`),
 *   - can claim the single "master" role (`/peers master`); the master can prompt, abort, compact,
 *     re-model, rename, tail, and shut down every other peer (`peers_control`, `/peers do`, `/peers`).
 *
 * Trust boundary: same OS user (0700 dir, 0600 sockets). Control ops are accepted only when the
 * sender's id equals the id in ~/.omp/run/peers/master.json at request time. A peer can opt out with
 * `/peers refuse` (no inbound at all) or `/peers lock` (messages only, no control).
 */
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { FileLock } from "@oh-my-pi/pi-natives";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type * as SettingsRegistry from "@oh-my-pi/pi-coding-agent/config/registry";
import { formatModelStringWithRouting, resolveModelRoleValue } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Notifications } from "./notifications";
import { formatActivity, initializeActivityHost, readActivity, type PeerActivity } from "../lib/activity";
import { readMessage, sendIngressParameters, sendParameters, type Report } from "../lib/reports";
import { identifyPeers, identityFlags, logicalId, matchesWriter, resolvePeerTargets, skippedLine, stablePeerId, type IdentityStatus, type Skipped } from "../lib/identity";
import { FEATURES } from "../lib/features";
import { openDashboard, parseOptions as parseDashboardOptions, readOnlyView } from "../lib/features/dashboard";
import { autoCompactRuntime } from "../lib/features/autocompact";
import { auditLog, classifyResponse, newRequestId, validRequestId, type AuditInput } from "../lib/features/audit";
import type { FeatureHost, ModelApply, ModelCheck, SendResult } from "../lib/features/host";
import { CONTROL_OPS, groupTargeting, groupsOf } from "../lib/features/groups";
import { privateDir, readRegularFile } from "../lib/features/store";
import { lockKey, openPrivate, windows } from "../lib/windows";
import { callPipe, listenPipe, livePipe, pipeName, type PeerListener } from "../lib/peer-pipe";
import { NEUTRAL_RESUME_HINT, pauseAfterRestart, pauseSession, readPause, resumeHint, restartDecision, restartNotice, RESTART_REASON, RESUME_REFUSED, resumeSession, SUBAGENT_RESUME_ERROR, wakeGate, type PauseBy, type PauseView, type SavedRun } from "../lib/features/pause";
import { readRemoteMessage } from "../lib/features/hosts_wire";
import { frameFor as eventFrameFor, GUARD_CANCELLED, readEnvelope, type EventEnvelope } from "../lib/features/events-wire";
import { startupTemplate } from "../lib/features/templates";
import { usageForRegistry, type PublishedUsage, type UsageSource } from "../lib/features/usage";

const ROOT = path.join(os.homedir(), ".omp", "run", "peers");
const MASTER_FILE = path.join(ROOT, "master.json");
const SESSION_ROOT = path.join(os.homedir(), ".omp", "agent", "peer-sessions");
const MASTER_LOCK = path.join(ROOT, "master.lock");
const notifications = new Notifications(ROOT);

// Settings the master may never touch remotely (credentials, trust/approval/sandbox, transports).
const SETTING_DENY = /^(auth|secrets|collab|share|mcp|providers)\.|approval|token|apikey|api_key|password|credential|trust|sandbox|extension/i;
const MAX_LINE = 256 * 1024;
const RATE_LIMIT = 20; // inbound peer messages per minute per sender

// ---- Cost-aware routing -----------------------------------------------------------------------
// The master picks a model + reasoning effort per task *before* dispatching a prompt, so a typo fix
// does not run on the slow/high-effort model. Classification is a local heuristic (zero tokens).
// Tier models default to omp role aliases (@smol / @default / @slow); override in ~/.omp/agent/peers.json:
//   { "tiers": { "light": { "model": "anthropic/claude-haiku-4-5", "effort": "minimal" } } }
type Tier = "light" | "standard" | "heavy";
interface TierCfg {
	model: string;
	effort: string;
}
const TIERS: Tier[] = ["light", "standard", "heavy"];
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const DEFAULT_TIERS: Record<Tier, TierCfg> = {
	light: { model: "@smol", effort: "minimal" },
	standard: { model: "@default", effort: "medium" },
	heavy: { model: "@slow", effort: "high" },
};
const HEAVY_RE =
	/\b(architect\w*|design|refactor\w*|migrat\w*|root.?cause|race condition|deadlock|security|vulnerab\w*|investigate|diagnos\w*|debug\w*|performance|optimi[sz]\w*|rewrite|multi.?file|concurren\w*|trade.?offs?)\b/i;
const LIGHT_RE =
	/\b(rename|typo|format|lint|list|summari[sz]e|status|commit message|run (the )?tests?|grep|find|what is|show|print|read|reply with|ack)\b/i;

// ---- Automatic subagent routing ------------------------------------------------------------------
// before_subagent_spawn carries the agent name but not its task text, so the tier comes from (1) the
// agent type for specialists and (2) the parent session's current task tier (classified from the
// prompt it is working on) for generic workers. Override per agent in peers.json: {"subagentTiers":{"task":"standard"}}
const DEFAULT_SUB_TIERS: Record<string, Tier> = { scout: "light", sonic: "light", reviewer: "standard", "security-reviewer": "heavy" };

function subTierFor(agent: string, kind: string): { tier: Tier; why: string } {
	const cfg = readJson<{ subagentTiers?: Record<string, string> }>(path.join(os.homedir(), ".omp", "agent", "peers.json"), "config");
	const pinned = { ...DEFAULT_SUB_TIERS, ...(cfg?.subagentTiers ?? {}) }[agent];
	if (TIERS.includes(pinned as Tier)) return { tier: pinned as Tier, why: `agent "${agent}"` };
	if (kind === "eval") return { tier: "light", why: "eval helper" };
	return { tier: state.tier, why: `follows session task tier` };
}

/** "managed" (default): auto-route only while a master session exists and this peer allows control. */
function autoActive(): boolean {
	return state.subAuto === "on" || (state.subAuto === "managed" && state.control && masterId() !== undefined);
}

async function registry(): Promise<typeof SettingsRegistry | undefined> {
	try {
		// Dynamic on purpose: a host that cannot resolve this subpath must not stop the whole extension from loading.
		return await import("@oh-my-pi/pi-coding-agent/config/registry");
	} catch {
		return undefined;
	}
}

/** Unknown pin provenance must not permit a peer to replace an operator selection. */
async function operatorPinned(pi: ExtensionAPI, agent: string): Promise<boolean | undefined> {
	const setting = (await registry())?.lookup("task.agentModelOverrides");
	if (!setting) return undefined;
	const value = setting.get(pi.pi.settings);
	return typeof value === "object" && value !== null && Object.hasOwn(value, agent);
}

function loadTiers(): Record<Tier, TierCfg> {
	const cfg = readJson<{ tiers?: Partial<Record<Tier, Partial<TierCfg>>> }>(path.join(os.homedir(), ".omp", "agent", "peers.json"), "config");
	const out = { ...DEFAULT_TIERS };
	for (const t of TIERS) out[t] = { ...DEFAULT_TIERS[t], ...(cfg?.tiers?.[t] ?? {}) };
	return out;
}

function classify(text: string): { tier: Tier; reason: string } {
	const heavy = HEAVY_RE.exec(text);
	if (heavy) return { tier: "heavy", reason: `keyword "${heavy[0]}"` };
	if (text.length > 1500) return { tier: "heavy", reason: `long task (${text.length} chars)` };
	const light = LIGHT_RE.exec(text);
	if (light && text.length < 300) return { tier: "light", reason: `short, keyword "${light[0]}"` };
	return { tier: "standard", reason: "default" };
}

/** Pick model/effort for a prompt. `tier` overrides the heuristic; "keep" leaves the peer unchanged. */
function routeFor(text: string, tier?: string): { tier: string; reason: string; model?: string; effort?: string } {
	if (tier === "keep") return { tier: "keep", reason: "explicit" };
	const picked = TIERS.includes(tier as Tier) ? { tier: tier as Tier, reason: "explicit" } : classify(text);
	const cfg = loadTiers()[picked.tier];
	return { ...picked, model: cfg.model, effort: cfg.effort };
}

interface PeerInfo extends PeerActivity {
	id: string;
	pid: number;
	birth?: string;
	instance: string;
	name: string;
	cwd: string;
	sessionId: string;
	model: string;
	effort: string;
	subagents: string;
	busy: boolean;
	notificationVersion?: 1;
	notificationTurnId?: string;
	context: string;
	sock: string;
	startedAt: string;
	updatedAt: string;
	inbound: "accept" | "refuse";
	control: boolean;
	routingPolicy: "keep" | "auto";
	/** Explicit pause: wake-triggering requests are refused. Absent on registrations from older versions. */
	paused?: boolean;
	pausedSince?: string;
	/** Who paused (user, master or the restart rule); absent when not paused and on registrations from older versions. */
	pausedBy?: PauseBy;
	/** Token counters this session's user chose to publish (`/peers usage on`); absent means unknown, never zero. */
	usage?: PublishedUsage;
	/** Consecutive assistant turns that ended in an error, counted since this process started (the watchdog reads it). Absent on registrations from older versions. */
	recentErrorTurns?: number;
}
interface Req {
	op: string;
	from?: { id: string; name: string };
	text?: string;
	model?: string;
	effort?: string;
	tier?: string;
	overridePin?: boolean;
	reason?: string;
	key?: string;
	value?: unknown;
	n?: number;
	report?: Report;
	/** Metadata for the next ordinary turn, never an autonomous prompt or report. */
	notificationOnly?: boolean;
	/** Random id the sender attaches to a control op so both sides' audit records correlate. A claim, like `from`. */
	request?: string;
	/** Set by the dependency dispatcher: the receiver refuses this message while its control is locked. */
	dependency?: boolean;
	/** Set only by the multi-host bridge: the message came from another machine (a claim relayed over ssh) and is informational. */
	origin?: "remote";
	/** With `origin: "remote"` always 1: the message has crossed one bridge and no feature may relay it. */
	hops?: number;
	/** Set by the events feature: the structured delivery the receiver renders itself. Honoured only with `dependency` from the master; stripped otherwise. */
	event?: unknown;
	/** Set by a sender whose request came from a subagent, not its main session: a report never feeds report-driven features and `resume` is refused. */
	subagent?: boolean;
}

// Child agents share the main session's server; only one process may publish a logical session.
const state = {
	id: "",
	sessionId: "",
	instance: randomBytes(8).toString("hex"),
	sessionLock: undefined as FileLock | undefined,
	masterLock: undefined as FileLock | undefined,
	saved: { name: "", restoreMaster: false, routingPolicy: "keep" as "keep" | "auto" },
	// Host session object this process is pinned to; refreshes from other sessions never rebind (see bind()).
	manager: undefined as object | undefined,
	identityError: "",
	startedAt: new Date().toISOString(),
	server: undefined as PeerListener | undefined,
	ctx: undefined as ExtensionContext | undefined,
	inbound: (process.env.OMP_PEERS_INBOUND === "refuse" ? "refuse" : "accept") as "accept" | "refuse",
	control: true,
	route: true,
	subModels: {} as Record<string, string>,
	subAuto: "managed" as "managed" | "on" | "off",
	tier: "standard" as Tier,
	forcedTier: undefined as Tier | undefined,
	timer: undefined as unknown,
	rate: new Map<string, number[]>(),
	errorTurns: 0,
	/** False while this process runs, true after a clean teardown; saved so the next start can tell a blackout from a normal exit. */
	clean: false,
	/** A master request was accepted and its turn has not started yet. */
	pendingManaged: false,
	/** The running turn was started by a master request (working under the master's management); cleared at agent_end. */
	managedTurn: false,
	/** The record saveSession wrote last, so an unchanged record is not rewritten every refresh. */
	persisted: "",
	/** The restart rule decided at bind that this session is paused, and that pause is not recorded yet: until it is (or the user resumes), the receiver and the registry row treat the session as paused. */
	restartPending: false,
	restartSettling: undefined as Promise<void> | undefined,
	/** The last reason the restart pause could not be recorded; the warning is shown once per distinct reason. */
	restartWarned: "",
};
let exitHooked = false;
const birth = windows?.birth(process.pid);
const sockPath = () => windows ? pipeName(ROOT, state.id, state.instance) : path.join(ROOT, `${state.id}.sock`);
const infoPath = (id: string) => path.join(ROOT, `${id}.json`);
const sessionPath = () => path.join(SESSION_ROOT, `${state.id}.json`);

// A file owned by a different session id is never overwritten. Every session writes its file: `clean` and `managed` are
// what the restart rule reads at the next start (`false` while this process runs, so a crash leaves it behind).
function saveSession(): void {
	if (!state.sessionLock?.acquired) return;
	const record = { sessionId: state.sessionId, ...state.saved, clean: state.clean, managed: !state.restartPending && state.managedTurn };
	const text = JSON.stringify(record);
	if (text === state.persisted) return;
	const file = sessionPath();
	const existing = readJson<{ sessionId?: string }>(file);
	if (existing && existing.sessionId !== state.sessionId) return;
	writeJson(file, record);
	state.persisted = text;
}

function releaseMaster(): void {
	if (!state.masterLock) return;
	const m = readJson<{ id: string; pid: number }>(MASTER_FILE);
	if (m?.id === state.id && m.pid === process.pid) fs.rmSync(MASTER_FILE, { force: true });
	state.masterLock.release();
	state.masterLock = undefined;
}

function claimMaster(): string | undefined {
	if (!state.sessionLock?.acquired) return state.identityError || "session identity unavailable";
	const current = masterId();
	if (state.masterLock && current !== state.id) releaseMaster();
	if (current === state.id && state.masterLock?.acquired) return;
	if (current) return `master already held by ${current}; ask that session to /peers release`;
	const lock = FileLock.tryAcquire(lockKey(MASTER_LOCK));
	if (!lock.acquired) return "master claim in progress; retry after the next refresh";
	// Recheck legacy masters which do not hold the kernel lock.
	if (masterId()) {
		lock.release();
		return "another session holds the master role";
	}
	try {
		writeJson(MASTER_FILE, { id: state.id, pid: process.pid, instance: state.instance, since: new Date().toISOString() });
		state.masterLock = lock;
	} catch (error) {
		lock.release();
		throw error;
	}
}

function bindIdentity(sessionId: string): void {
	if (state.sessionId === sessionId) return;
	teardown();
	state.sessionId = sessionId;
	notifications.bind(sessionId);
	state.id = stablePeerId(sessionId);
	state.saved = { name: "", restoreMaster: false, routingPolicy: "keep" };
	state.errorTurns = 0;
	state.clean = false;
	state.pendingManaged = false;
	state.managedTurn = false;
	state.persisted = "";
	state.restartPending = false;
	state.restartSettling = undefined;
	state.identityError = "";
	privateDir(ROOT);
	privateDir(SESSION_ROOT);
	if (windows && !birth) throw new Error("cannot establish Windows peer process identity");
	const lock = FileLock.tryAcquire(lockKey(path.join(ROOT, `${state.id}.lock`)));
	if (!lock.acquired) {
		state.identityError = `session already owned by another process (${state.id}); no peer server or master claim started`;
		return;
	}
	state.sessionLock = lock;
	const saved = readJson<SavedRun & { sessionId: string; name?: string; restoreMaster?: boolean; routingPolicy?: string }>(sessionPath());
	if (saved && saved.sessionId !== sessionId) {
		lock.release();
		state.sessionLock = undefined;
		state.identityError = "session identity collision; refusing to overwrite stored identity";
		return;
	}
	state.saved = {
		name: typeof saved?.name === "string" ? saved.name : "",
		restoreMaster: saved?.restoreMaster === true,
		routingPolicy: saved?.routingPolicy === "auto" ? "auto" : "keep",
	};
	// Decided from the previous run's record, before saveSession overwrites it with this run's (`clean: false`).
	state.restartPending = restartDecision(saved, readPause(os.homedir(), state.id)) === "pause";
	saveSession();
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readJson<T>(file: string, source: "private" | "config" = "private"): T | undefined {
	try {
		return JSON.parse(readRegularFile(file, source)) as T;
	} catch {
		return undefined;
	}
}

/** Atomic replace through a temp file that only this call can have created (random name, O_EXCL, no symlink or FIFO can be pre-placed). */
function writeJson(file: string, value: unknown): void {
	const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		const fd = openPrivate(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
		try {
			// writeFileSync loops until everything is written; a single writeSync could short-write on a full disk and rename half a JSON.
			fs.writeFileSync(fd, JSON.stringify(value));
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(tmp, file);
	} catch (error) {
		fs.rmSync(tmp, { force: true });
		throw error;
	}
}

/** Numeric aggregates only: the host's running usage totals and the model/provider facts needed to label them. No message text is read. */
function usageSourceOf(ctx: ExtensionContext | undefined): UsageSource | undefined {
	if (!ctx) return undefined;
	try {
		const manager = ctx.sessionManager;
		const model = ctx.models.current();
		const header = manager.getHeader();
		return {
			stats: typeof manager.getUsageStatistics === "function" ? manager.getUsageStatistics() : undefined,
			model: model ? `${model.provider}/${model.id}` : undefined,
			subscription: model && typeof ctx.modelRegistry.isUsingSubscription === "function" ? ctx.modelRegistry.isUsingSubscription(model) : undefined,
			since: header?.timestamp,
			forked: typeof header?.parentSession === "string",
		};
	} catch {
		return undefined; // a host without these APIs leaves usage unknown
	}
}

function selfInfo(pi: ExtensionAPI): PeerInfo {
	const ctx = state.ctx;
	const usage = ctx?.getContextUsage?.() as { tokens?: number; percent?: number } | undefined;
	const model = ctx?.models.current();
	const pause = pauseView();
	return {
		id: state.id,
		instance: state.instance,
		pid: process.pid,
		birth,
		name: pi.getSessionName() || state.saved.name || path.basename(ctx?.cwd ?? process.cwd()),
		cwd: ctx?.cwd ?? process.cwd(),
		sessionId: ctx?.sessionManager.getSessionId() ?? "",
		model: model ? formatModelStringWithRouting(model) : "",
		effort: String(pi.getThinkingLevel() ?? ""),
		subagents: [
			`auto=${state.subAuto}${autoActive() ? "(active)" : ""} tier=${state.tier}`,
			...Object.entries(state.subModels).map(([a, m]) => `${a}=${m}`),
		].join(" "),
		busy: ctx ? !ctx.isIdle() : false,
		notificationVersion: notifications.available ? 1 : undefined,
		notificationTurnId: notifications.turnId(),
		...readActivity(ctx),
		context: usage?.tokens != null ? `${usage.tokens}${usage.percent != null ? ` (${Math.round(usage.percent)}%)` : ""}` : "",
		sock: sockPath(),
		startedAt: state.startedAt,
		updatedAt: new Date().toISOString(),
		inbound: state.inbound,
		control: state.control,
		routingPolicy: state.saved.routingPolicy,
		paused: pause.paused,
		pausedSince: pause.since === undefined ? undefined : new Date(pause.since).toISOString(),
		pausedBy: pause.by,
		usage: usageForRegistry(os.homedir(), state.id, () => usageSourceOf(ctx)),
		recentErrorTurns: state.errorTurns,
	};
}

function publish(pi: ExtensionAPI): void {
	if (!state.server || (windows && !state.server.listening)) return;
	try {
		const name = pi.getSessionName();
		if (name && name !== state.saved.name) state.saved.name = name;
		saveSession();
		writeJson(infoPath(state.id), selfInfo(pi));
	} catch {
		// registry write is best-effort; the socket still serves `status`
	}
}

function masterId(): string | undefined {
	const m = readJson<{ id: string; pid: number; instance?: string }>(MASTER_FILE);
	if (!m || !/^p(?:[0-9a-f]{6}|[0-9a-f]{16})$/.test(m.id) || (!windows && !alive(m.pid))) return undefined;
	const peer = readJson<PeerInfo>(infoPath(m.id));
	if (!peer || peer.pid !== m.pid || (m.instance && peer.instance !== m.instance)) return undefined;
	if (windows && (peer.id !== m.id || m.instance !== peer.instance || !livePipe(ROOT, m.id, m.pid, peer) ||
		!FileLock.isHeld(lockKey(MASTER_LOCK)) || !FileLock.isHeld(lockKey(path.join(ROOT, `${m.id}.lock`))))) return undefined;
	return m.id;
}

function scanPeers(): PeerInfo[] {
	let files: string[] = [];
	try {
		windows?.check(ROOT, true);
		files = fs.readdirSync(ROOT).filter(f => /^p(?:[0-9a-f]{6}|[0-9a-f]{16})\.json$/.test(f));
	} catch {
		return [];
	}
	const out: PeerInfo[] = [];
	for (const f of files) {
		const info = readJson<PeerInfo>(path.join(ROOT, f));
		if (!info || info.id !== f.slice(0, -5) || typeof info.pid !== "number" || typeof info.sock !== "string" || typeof info.name !== "string") continue;
		if (windows ? !livePipe(ROOT, info.id, info.pid, info) : !alive(info.pid)) {
			const lock = FileLock.tryAcquire(lockKey(path.join(ROOT, `${info.id}.lock`)));
			if (!lock.acquired) continue;
			try {
				const current = readJson<PeerInfo>(path.join(ROOT, f));
				if (current?.instance !== info.instance || current?.pid !== info.pid) continue;
				fs.rmSync(path.join(ROOT, f), { force: true });
				if (!windows && info.sock === path.join(ROOT, `${info.id}.sock`)) fs.rmSync(info.sock, { force: true });
			} finally {
				lock.release();
			}
			continue;
		}
		out.push({ ...info, sessionId: typeof info.sessionId === "string" ? info.sessionId : "" });
	}
	return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

async function listPeers(): Promise<Array<PeerInfo & IdentityStatus>> {
	return identifyPeers(scanPeers(), async peer => {
		const lockPath = lockKey(path.join(ROOT, `${peer.id}.lock`));
		if (!FileLock.isHeld(lockPath)) return false;
		const response = peer.id === state.id && peer.instance === state.instance
			? { ok: true, sessionOwner: state.sessionLock?.acquired === true,
				info: { id: state.id, pid: process.pid, instance: state.instance, sessionId: state.sessionId, sock: sockPath() } }
			: await call(peer, { op: "status" }, 1_000);
		return matchesWriter(peer, response, FileLock.isHeld(lockPath));
	});
}

/** `op` decides which group members are skipped (refusing, locked for control ops, paused for wake ops). */
async function resolveTargets(spec: string, op: string): Promise<{ peers: Array<PeerInfo & IdentityStatus>; error?: string; skipped?: Skipped[] }> {
	const roster = await listPeers();
	try {
		return resolvePeerTargets(spec, roster, state.id, state.sessionId, groupTargeting<PeerInfo & IdentityStatus>(os.homedir(), op));
	} catch (error) {
		return { peers: [], error: (error as Error).message };
	}
}

function call(peer: PeerInfo, req: Req, timeoutMs = 10_000): Promise<Record<string, unknown>> {
	if (windows) return callPipe(peer.sock, req, timeoutMs, MAX_LINE);
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	let buf = "";
	let done = false;
	const finish = (v: Record<string, unknown>) => {
		if (done) return;
		done = true;
		clearTimeout(timer);
		sock.destroy();
		resolve(v);
	};
	const sock = net.createConnection(peer.sock);
	const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), timeoutMs);
	sock.on("connect", () => sock.write(`${JSON.stringify(req)}\n`));
	sock.on("data", d => {
		buf += d.toString();
		if (buf.length > MAX_LINE) return finish({ ok: false, error: "response too large" });
		const nl = buf.indexOf("\n");
		if (nl >= 0) {
			try {
				finish(JSON.parse(buf.slice(0, nl)));
			} catch {
				finish({ ok: false, error: "bad response" });
			}
		}
	});
	sock.on("error", e => finish({ ok: false, error: `unreachable (${(e as NodeJS.ErrnoException).code ?? e.message})` }));
	sock.on("close", () => finish({ ok: false, error: "connection closed" }));
	return promise;
}

function messageText(entry: unknown): string {
	const m = (entry as { message?: { role?: string; content?: unknown } }).message;
	if (!m) return "";
	const c = m.content;
	const text = typeof c === "string" ? c : Array.isArray(c) ? c.map(b => (b?.type === "text" ? b.text : "")).join("") : "";
	return text.trim();
}

function rateOk(sender: string): boolean {
	const now = Date.now();
	const hits = (state.rate.get(sender) ?? []).filter(t => now - t < 60_000);
	if (hits.length >= RATE_LIMIT) return false;
	hits.push(now);
	state.rate.set(sender, hits);
	return true;
}

/** Explicit overrides are authorized by handle(); automatic dispatch cannot prove a host selection unpinned. */
async function applyRouting(
	pi: ExtensionAPI, ctx: ExtensionContext, req: Req, explicit = false,
): Promise<{ ok: true; routed: string } | { ok: false; error: string }> {
	const current = () => {
		const model = ctx.models.current();
		return model ? formatModelStringWithRouting(model) : "(none)";
	};
	const oldModel = current();
	const oldEffort = pi.getThinkingLevel();
	const kept = (why: string) => ({ ok: true as const, routed: `kept model=${oldModel}, effort=${oldEffort}; reason=${why}` });
	if (req.tier === "keep") return kept("explicit keep");
	if (!req.model && !req.effort) return kept("no routing requested");
	if (!explicit && state.saved.routingPolicy === "keep") return kept("session pin (default; /peers unpin opts in)");
	if (!ctx.isIdle()) {
		return explicit ? { ok: false, error: "peer busy; explicit routing refused without dispatch; retry when idle" } : kept("automatic routing skipped: peer busy");
	}
	if (req.effort && !EFFORTS.includes(req.effort)) return { ok: false, error: `invalid effort "${req.effort}"` };
	const resolved = req.model ? resolveModelRoleValue(req.model, ctx.models.list(), { settings: pi.pi.settings }) : undefined;
	const model = resolved?.model;
	if (req.model && (!model || resolved?.warning)) return { ok: false, error: `unavailable model "${req.model}" (unknown, unauthenticated or invalid selector); no dispatch or effort change` };
	// Even an unchanged requested model must pass the host credential check before dispatch.
	if (model && !(await pi.setModel(model))) {
		return { ok: false, error: `no credentials for model "${req.model}"; no dispatch or effort change` };
	}
	// setModel may reset thinking; routing without an effort must preserve it.
	const effort = req.effort ?? oldEffort;
	if (effort && pi.getThinkingLevel() !== effort) pi.setThinkingLevel(effort as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
	if (explicit) {
		state.saved.routingPolicy = "keep";
		saveSession();
	}
	const reason = explicit ? "explicit master override (session pinned)" : `automatic tier ${req.tier ?? "unspecified"} (${req.reason ?? "master routing"})`;
	const routed = `model ${oldModel} -> ${current()}, effort ${oldEffort} -> ${pi.getThinkingLevel()}; reason=${reason}`;
	publish(pi);
	ctx.ui.notify(`[peers routing] ${routed}`, "info");
	pi.sendMessage({ customType: "peer-routing", content: `[peers routing] ${routed}`, display: true }, { triggerTurn: false });
	return { ok: true, routed };
}

/** Check a selector like a routed model change does: among the available models, credentials present, no substitution. */
async function checkModel(pi: ExtensionAPI, ctx: ExtensionContext, selector: string): Promise<{ check: ModelCheck; model?: NonNullable<ExtensionContext["model"]> }> {
	const resolved = resolveModelRoleValue(selector, ctx.models.list(), { settings: pi.pi.settings });
	const model = resolved.model;
	if (!model || resolved.warning) return { check: { ok: false, error: "not among the available models (unknown, unauthenticated or invalid selector)" } };
	if (resolved.explicitThinkingLevel) return { check: { ok: false, error: "the selector carries a thinking level; templates do not set one" } };
	try {
		if (!(await ctx.modelRegistry.getApiKey(model))) return { check: { ok: false, error: "no credentials for this model" } };
	} catch {
		return { check: { ok: false, error: "authentication failed for this model" } };
	}
	const current = ctx.models.current();
	return { check: { ok: true, model: formatModelStringWithRouting(model), current: current ? formatModelStringWithRouting(current) : undefined }, model };
}

/** Resolve a tier name (light|standard|heavy) to its configured model[:effort]; pass other specs through. */
function expandSpec(spec: string): string {
	const tier = TIERS.find(t => t === spec.trim().toLowerCase());
	if (!tier) return spec.trim();
	const cfg = loadTiers()[tier];
	return cfg.effort && cfg.effort !== "off" ? `${cfg.model}:${cfg.effort}` : cfg.model;
}

/** Master-driven read/write of any (non-denied) omp setting, as an in-memory runtime override. */
async function settingOp(pi: ExtensionAPI, req: Req): Promise<Record<string, unknown>> {
	const reg = await registry();
	if (!reg) return { ok: false, error: "settings registry unavailable" };
	const scope = pi.pi.settings;
	const mode = req.text || "get";
	if (mode === "list") {
		const prefix = req.key ?? "";
		const ids = reg.all().map(s => s.id as string).filter(id => id.startsWith(prefix) && !SETTING_DENY.test(id));
		return { ok: true, settings: ids.slice(0, 300) };
	}
	const key = req.key;
	if (!key) return { ok: false, error: "missing setting key" };
	if (SETTING_DENY.test(key)) return { ok: false, error: `setting "${key}" is protected and cannot be changed remotely` };
	const s = reg.lookup(key);
	if (!s) return { ok: false, error: `unknown setting "${key}"` };
	try {
		if (mode === "set") (s as { override(scope: unknown, v: unknown): void }).override(scope, req.value);
		else if (mode === "clear") s.clearOverride(scope);
		else if (mode !== "get") return { ok: false, error: `unknown setting mode "${mode}" (get|set|clear|list)` };
	} catch (e) {
		return { ok: false, error: (e as Error).message };
	}
	return { ok: true, key, value: s.get(scope), provenance: s.provenance(scope) };
}

// Set by the extension factory: feature hooks that run from the receiver path need the same host the commands get.
let featureHostFor: ((ctx: ExtensionContext) => FeatureHost) | undefined;

/** What the receiver path learned that its audit record or the deferred follow-up needs. */
interface HandleTrace {
	masterChecked?: boolean;
	/** Remote shutdown was accepted; `handleAudited` schedules it once the completed audit record is written. */
	shutdown?: boolean;
}

/**
 * Provenance of a turn is fixed when it starts: a master prompt or message that arrives while the session is idle starts
 * a turn "under the master's management" (remembered until the agent run ends and saved, so the restart rule can leave
 * such a session running). A master message that arrives while a turn is already running does not change that turn, and
 * a user message that joins a managed turn does not either. The sender's id is a claim, like every `from` here; a false
 * claim can only make the restart rule skip the automatic pause.
 */
function noteManaged(req: Req): void {
	if (req.notificationOnly === true || !req.from?.id || masterId() !== req.from.id) return;
	if (state.ctx?.isIdle() !== false) state.pendingManaged = true;
}

/** The pause as the receiver and the registry row see it: an unrecorded restart pause counts as a pause by the restart rule. */
function pauseView(): PauseView {
	const view = readPause(os.homedir(), state.id);
	return state.restartPending && !view.paused ? { paused: true, by: "restart", reason: RESTART_REASON } : view;
}

/**
 * Apply the restart rule decided at bind: record the pause (`by: restart`) and tell this session's user. A failed write
 * keeps `restartPending` set, so the session stays gated (see `pauseView`); the warning is shown once per reason and
 * every refresh retries, until it is recorded or the user runs /peers resume. Never throws.
 */
function settleRestart(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	if (!state.restartPending) return Promise.resolve();
	const { sessionId, id } = state;
	state.restartSettling ??= (async () => {
		const name = pi.getSessionName() || state.saved.name || path.basename(ctx.cwd);
		let failure = "";
		try {
			const result = await pauseAfterRestart(os.homedir(), id, Date.now());
			if (!result.ok) failure = result.error;
			else if (!result.already && state.sessionId === sessionId && state.restartPending) ctx.ui.notify(restartNotice(name, id), "warning");
		} catch (error) {
			failure = (error as Error).message;
		} finally {
			if (state.sessionId === sessionId) {
				if (!failure) {
					state.restartPending = false;
					state.restartWarned = "";
				} else if (failure !== state.restartWarned) {
					state.restartWarned = failure;
					ctx.ui.notify(`peers: ${name} (${id}) is treated as paused after a restart, but the pause could not be recorded: ${failure}. Retrying on every refresh; /peers resume cancels it`, "warning");
				}
				state.restartSettling = undefined;
			}
		}
	})();
	return state.restartSettling;
}

async function handle(pi: ExtensionAPI, req: Req, trace: HandleTrace = {}): Promise<Record<string, unknown>> {
	const ctx = state.ctx;
	if (!ctx) return { ok: false, error: "session not ready" };
	if (state.inbound === "refuse") return { ok: false, error: "peer refuses inbound requests" };
	// A message that arrived through the multi-host bridge is informational: it must carry the remote marker and hops 1, and can never be a report, dependency trigger or control request.
	if (req.origin !== undefined && (req.origin !== "remote" || req.op !== "message")) return { ok: false, error: "origin is valid only for remote message requests" };
	const remote = req.origin === undefined ? undefined : readRemoteMessage(req);
	if (remote && !remote.ok) return { ok: false, error: remote.error };
	if (req.report !== undefined && req.op !== "message") return { ok: false, error: "report is valid only for message requests" };
	if (req.notificationOnly !== undefined && (typeof req.notificationOnly !== "boolean" || req.op !== "message")) {
		return { ok: false, error: "notificationOnly must be a boolean on a message request" };
	}
	const text = typeof req.text === "string" ? req.text : "";
	if (CONTROL_OPS.has(req.op)) {
		if (!state.control) return { ok: false, error: "peer is locked (control refused)" };
		trace.masterChecked = !!req.from?.id && masterId() === req.from.id;
		if (!trace.masterChecked) return { ok: false, error: "sender is not the master session" };
	}
	// `resume` is a control op like `pause` (master claim and control lock were checked above), but the receiver alone decides:
	// it clears only a pause the master set itself (see resumeSession); the session's own user always has `/peers resume`.
	// The one wake gate: every sender (master dispatch, peers_send, the watcher, future digests and triggers) reaches
	// this receiver, so a paused session refuses wake-triggering ops here regardless of who asks.
	const gate = wakeGate(pauseView(), req.op);
	if (!gate.allow) return gate.result;
	switch (req.op) {
		case "status":
			return { ok: true, info: selfInfo(pi), sessionOwner: state.sessionLock?.acquired === true };
		case "pause": {
			// An unrecorded restart pause already holds the session; writing a master entry now would replace its provenance.
			if (state.restartPending) return { ok: true, paused: true };
			const paused = await pauseSession(os.homedir(), state.id, "master", Date.now(), text);
			if (!paused.ok) return { ok: false, error: paused.error };
			publish(pi);
			return { ok: true, paused: true, pausedSince: new Date(paused.entry.since).toISOString() };
		}
		case "resume": {
			if (req.subagent === true) return { ok: false, error: SUBAGENT_RESUME_ERROR };
			if (state.restartPending) return { ok: false, error: RESUME_REFUSED.restart };
			const senderId = req.from?.id;
			// Checked again inside the locked update: the master handoff or `/peers lock` may land while this call waits for the lock.
			const stillAuthorized = () => {
				if (state.inbound === "refuse") return "peer refuses inbound requests";
				if (!state.control) return "peer is locked (control refused)";
				return senderId && masterId() === senderId ? undefined : "sender is not the master session";
			};
			const resumed = await resumeSession(os.homedir(), state.id, { stillAuthorized });
			if (!resumed.ok) return { ok: false, error: resumed.error };
			publish(pi);
			return { ok: true, paused: false, cleared: resumed.cleared !== undefined };
		}
		case "message": {
			let text: string;
			let report: Report | undefined;
			try {
				({ text, report } = readMessage(req));
			} catch (error) {
				return { ok: false, error: `invalid message/report: ${(error as Error).message}` };
			}
			const notificationOnly = req.notificationOnly === true;
			if (notificationOnly && (report !== undefined || req.dependency === true || req.event !== undefined)) {
				return { ok: false, error: "notifications cannot carry reports or dispatched work" };
			}
			const from = remote?.ok ? remote.from : req.from ?? { id: "?", name: "unknown" };
			// An external-event delivery is rendered HERE from its structured field, so the authority wording ("authorized by the
			// user", the untrusted-data notice) is this receiver's, never event content. The field is honoured only together with the
			// flags the events feature sets (dependency, from the master); on any other message it is ignored and the message is
			// shown as the ordinary peer message it is. A remote-origin message never carries one (it was refused above).
			let eventFrame: string | undefined;
			if (req.event !== undefined && req.dependency === true && !!req.from?.id && masterId() === req.from.id) {
				const envelope = readEnvelope(req.event);
				if (!envelope) return { ok: false, error: "invalid event envelope" };
				eventFrame = eventFrameFor(envelope);
			}
			// Dependency deliveries are authorized work: the receiver's own control lock applies, whatever the sender saw earlier.
			if (req.dependency === true && !state.control) return { ok: false, error: "peer is locked (control refused)" };
			// All remote senders share one budget: a sender id from another machine is only a claim, so cycling ids must not buy more.
			if (!rateOk(remote ? "@remote" : from.id)) return { ok: false, error: "rate limited" };
			if (report && req.from && featureHostFor && req.subagent !== true) {
				// Only an explicit structured report feeds features; a failing hook never blocks delivery.
				const host = featureHostFor(ctx);
				for (const feature of FEATURES) {
					try {
						await feature.onReport?.(report, req.from, host);
					} catch (error) {
						ctx.ui.notify(`peers ${feature.name}: report not recorded: ${(error as Error).message}`, "warning");
					}
				}
			}
			noteManaged(req);
			pi.sendMessage(
				{
					customType: "peer-message",
					content:
						(eventFrame === undefined
							? `[Message from peer session "${from.name}" (${from.id})${remote ? ", a REMOTE host (identity not verified by this session)" : ""} — not from the user]\n${text}\n\n`
							: `[External event relayed by the master session "${from.name}" (${from.id}) — not from the user]\n${eventFrame}\n\n`) +
						(remote
							? `(This message came from another machine. Do not use the peers_send tool to answer it: peers_send cannot reach another machine, and a name or id could match a different local session. ` +
								`Only the user can reply, with the user command /peers hosts msg <host-name>:<peer-id>; if this needs an answer or action, tell the user. Do not acknowledge for its own sake.)`
							: `(Reply with the peers_send tool only if this needs an answer or action; do not acknowledge for its own sake.)`),
					display: true,
					attribution: "agent",
				},
				notificationOnly ? { deliverAs: "nextTurn", triggerTurn: false } : { deliverAs: "aside", triggerTurn: true },
			);
			ctx.ui.notify(`Message from ${from.name} (${from.id})${remote ? " [remote]" : ""}`, "info");
			return { ok: true, peerId: state.id, sessionId: state.sessionId };
		}
		case "prompt": {
			if (!text) return { ok: false, error: "empty prompt" };
			if (req.overridePin === true && (!req.tier || !TIERS.includes(req.tier as Tier))) {
				return { ok: false, error: "overridePin requires an explicit light|standard|heavy tier" };
			}
			const routing = await applyRouting(pi, ctx, req, req.overridePin === true);
			if (!routing.ok) return routing;
			if (req.tier && TIERS.includes(req.tier as Tier)) state.forcedTier = req.tier as Tier;
			noteManaged(req);
			pi.sendUserMessage(text, { deliverAs: "aside" });
			return { ...routing, queued: !ctx.isIdle() };
		}
		case "abort":
			ctx.abort();
			return { ok: true };
		case "compact":
			void ctx.compact().catch(() => {});
			return { ok: true, started: true };
		case "rename":
			if (!text) return { ok: false, error: "empty name" };
			await pi.setSessionName(text);
			publish(pi);
			return { ok: true };
		case "subagents": {
			// text: "clear" | "<spec>" (all agents) | "agent=spec,agent2=spec2"; spec = model selector, @role, or light|standard|heavy
			if (text === "auto" || text === "auto-off" || text === "auto-managed") {
				state.subAuto = text === "auto" ? "on" : text === "auto-off" ? "off" : "managed";
				publish(pi);
				return { ok: true, routed: `subagent auto-routing: ${state.subAuto}${autoActive() ? " (active)" : ""}` };
			}
			if (!text || text === "clear") state.subModels = {};
			else {
				const next: Record<string, string> = {};
				for (const part of text.split(",")) {
					const eq = part.indexOf("=");
					const agent = eq < 0 ? "*" : part.slice(0, eq).trim();
					const spec = expandSpec(eq < 0 ? part : part.slice(eq + 1));
					if (agent && spec) next[agent] = spec;
				}
				state.subModels = next;
			}
			publish(pi);
			const cur = Object.entries(state.subModels).map(([a, m]) => `${a}=${m}`).join(", ");
			return { ok: true, routed: cur ? `subagents: ${cur}` : "subagent overrides cleared" };
		}
		case "setting":
			return settingOp(pi, req);
		case "effort":
			if (!EFFORTS.includes(text)) return { ok: false, error: `effort must be one of ${EFFORTS.join(", ")}` };
			return applyRouting(pi, ctx, { ...req, effort: text }, true);
		case "model":
			if (!text) return { ok: false, error: "missing model selector" };
			return applyRouting(pi, ctx, { ...req, model: text }, true);
		case "tail": {
			const n = Math.max(1, Math.min(req.n ?? 6, 30));
			const rows = (ctx.sessionManager.getBranch() as Array<{ type?: string; message?: { role?: string } }>)
				.filter(e => e.type === "message")
				.slice(-n)
				.map(e => ({ role: e.message?.role ?? "?", text: messageText(e).slice(0, 2000) }))
				.filter(r => r.text);
			return { ok: true, entries: rows };
		}
		case "shutdown":
			trace.shutdown = true;
			return { ok: true };
		default:
			return { ok: false, error: `unknown op "${req.op}"` };
	}
}

// Local audit log (opt-in): the receiving session records every control attempt and its outcome. Recording never
// throws and never blocks the op; `req.from` is only a claim, so records say "claimed actor".
const auditWarn = (text: string) => state.ctx?.ui.notify(text, "warning");
const auditRecord = (input: AuditInput) => auditLog.record(os.homedir(), Date.now(), input, auditWarn);

async function handleAudited(pi: ExtensionAPI, req: Req): Promise<Record<string, unknown>> {
	if (!CONTROL_OPS.has(req.op)) return handle(pi, req);
	const base = {
		request: validRequestId(req.request) ?? newRequestId(),
		side: "receiver" as const,
		actor: { id: req.from?.id, name: req.from?.name },
		target: { id: state.id, name: pi.getSessionName() || state.saved.name || path.basename(state.ctx?.cwd ?? process.cwd()) },
		op: req.op,
		args: req,
	};
	await auditRecord({ ...base, phase: "attempted" });
	const trace: HandleTrace = {};
	const response = await handle(pi, req, trace).catch(e => ({ ok: false, error: String((e as Error)?.message ?? e) }));
	await auditRecord({ ...base, phase: "completed", masterChecked: trace.masterChecked, result: classifyResponse(req.op, response) });
	// Only now: the timer must not outrun the completed record (the audit write can wait for the lock) or the reply.
	if (trace.shutdown) state.ctx?.setTimeout(() => state.ctx?.shutdown(), 150);
	return response;
}

function startServer(pi: ExtensionAPI): void {
	if (state.server || !state.sessionLock?.acquired) return;
	privateDir(ROOT);
	if (windows) {
		state.server = listenPipe(sockPath(), MAX_LINE, async line => {
			let req: Req;
			try { req = JSON.parse(line); } catch { return JSON.stringify({ ok: false, error: "bad request" }); }
			return JSON.stringify(await handleAudited(pi, req).catch(e => ({ ok: false, error: String(e?.message ?? e) })));
		}, () => {
			publish(pi);
			if (state.saved.restoreMaster) claimMaster();
		}, () => {
			state.server?.close();
			state.server = undefined;
			state.ctx?.ui.notify("peers: private Windows pipe unavailable; will retry on refresh", "error");
		});
		return;
	}
	fs.rmSync(sockPath(), { force: true });
	const server = net.createServer(conn => {
		let buf = "";
		let handled = false;
		conn.on("error", () => conn.destroy());
		conn.on("data", d => {
			if (handled) return;
			buf += d.toString();
			if (buf.length > MAX_LINE) return conn.destroy();
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			handled = true;
			let req: Req;
			try {
				req = JSON.parse(buf.slice(0, nl));
			} catch {
				conn.end(`${JSON.stringify({ ok: false, error: "bad request" })}\n`);
				return;
			}
			handleAudited(pi, req)
				.catch(e => ({ ok: false, error: String((e as Error)?.message ?? e) }))
				.then(res => conn.end(`${JSON.stringify(res)}\n`));
		});
	});
	server.on("error", () => {});
	server.listen(sockPath(), () => {
		try {
			fs.chmodSync(sockPath(), 0o600);
		} catch {}
		publish(pi);
		if (state.saved.restoreMaster) claimMaster();
	});
	server.unref();
	state.server = server;
}

/** `clean` is false for an exit that is not a normal one (a nonzero process exit code): the next start then sees a blackout. */
function teardown(clean = true): void {
	releaseMaster();
	if (state.server) {
		state.server.close();
		state.server = undefined;
		if (!windows) fs.rmSync(sockPath(), { force: true });
		fs.rmSync(infoPath(state.id), { force: true });
	}
	if (state.sessionLock?.acquired && clean) {
		// An unrecorded restart pause must survive a normal close as an unmanaged, unclean run.
		state.clean = !state.restartPending;
		state.pendingManaged = false;
		state.managedTurn = false;
		saveSession();
	}
	state.sessionLock?.release();
	state.sessionLock = undefined;
}

function fmt(p: PeerInfo & Partial<IdentityStatus>, master: string | undefined): string {
	const flags = [p.id === master ? "★master" : "", p.id === state.id ? "this" : "", p.paused === true ? (p.pausedBy ? `paused:${p.pausedBy}` : "paused") : "", p.inbound === "refuse" ? "refuses" : p.control ? "" : "locked",
		...(p.duplicateNames && p.duplicateSession ? identityFlags(p as PeerInfo & IdentityStatus) : [])]
		.filter(Boolean)
		.join(",");
	const home = os.homedir();
	const cwd = p.cwd.startsWith(home) ? `~${p.cwd.slice(home.length)}` : p.cwd;
	return `${p.id}  ${p.name}  ${p.busy ? "busy" : "idle"}  ${formatActivity(p)}  ${p.model || "-"}${p.effort ? `:${p.effort}` : ""}  routing:${p.routingPolicy ?? "legacy"}${p.subagents ? `  sub:${p.subagents}` : ""}  ctx:${p.context || "-"}  ${cwd}${flags ? `  [${flags}]` : ""}`;
}

/** `name` labels a paused refusal: the sender sees who is paused and that the request was deferred, not that it failed. */
function summarize(res: Record<string, unknown>, name = "peer", hint = NEUTRAL_RESUME_HINT): string {
	if (!res.ok) {
		if (res.paused === true && (res.status === "deferred" || res.status === "refused")) return `not delivered: ${name} is paused; resend after it is resumed (${hint})`;
		return `failed: ${String(res.error)}`;
	}
	if (Array.isArray(res.entries)) {
		return (res.entries as Array<{ role: string; text: string }>).map(e => `${e.role}: ${e.text}`).join("\n---\n") || "(empty)";
	}
	if (res.info) return fmt(res.info as PeerInfo, masterId());
	if (typeof res.paused === "boolean") return res.paused ? "ok (paused)" : res.cleared === false ? "ok (was not paused)" : "ok (resumed)";
	if (Array.isArray(res.settings)) return (res.settings as string[]).join(", ") || "(none)";
	if ("key" in res && "value" in res) return `${String(res.key)} = ${JSON.stringify(res.value)} (${String(res.provenance)})`;
	return typeof res.routed === "string" && res.routed ? `ok (${res.routed})` : "ok";
}

export default function peers(pi: ExtensionAPI) {
	const z = pi.zod;
	pi.setLabel("Peers (cross-session messaging + master control)");
	// One process-level cleanup hook, however many times the identity rebinds.
	if (!exitHooked) {
		exitHooked = true;
		process.on("exit", code => teardown(code === 0));
	}

	// ACP can host several sessions in one process, each with its own session manager. The first bound manager owns this
	// process's identity; events from other managers are ignored. OMP mutates one manager in place for /new, /resume and
	// /fork, so only the pinned manager may switch the logical identity (via `session_switch` or any refresh).
	const bind = (ctx: ExtensionContext): boolean => {
		if (ctx.agent.kind !== "main") return false;
		if (state.manager && state.manager !== ctx.sessionManager) return false;
		state.manager = ctx.sessionManager;
		bindIdentity(ctx.sessionManager.getSessionId());
		state.ctx = ctx;
		autoCompactRuntime.bind(ctx);
		return true;
	};
	const refresh = (ctx: ExtensionContext) => {
		if (!bind(ctx)) return;
		if (state.identityError) {
			ctx.ui.setStatus("peers", state.identityError);
			return;
		}
		// A restart pause that could not be written yet is retried here; until then the receiver and the registry treat the session as paused.
		if (state.restartPending) void settleRestart(pi, ctx).then(() => publish(pi));
		startServer(pi);
		publish(pi);
		if (state.masterLock && masterId() !== state.id) releaseMaster();
		if (state.saved.restoreMaster && state.server?.listening) claimMaster();
		const n = scanPeers().filter(p => p.id !== state.id).length;
		const m = masterId();
		ctx.ui.setStatus("peers", `peers:${n}${m === state.id ? " ★master" : m ? ` master:${m}` : ""}${pauseView().paused ? " paused" : ""}`);
	};

	// Periodic feature work (the watchdog) rides the 5 s refresh, runs only in the master session and never overlaps itself.
	// A failing tick warns once per feature and never breaks the refresh.
	let ticking = false;
	const warnedTicks = new Set<string>();
	const runTicks = async (ctx: ExtensionContext) => {
		if (ticking || !state.sessionLock?.acquired || state.identityError || masterId() !== state.id) return;
		ticking = true;
		try {
			const host = featureHost(ctx);
			for (const feature of FEATURES) {
				try {
					await feature.tick?.(host);
				} catch (error) {
					if (warnedTicks.has(feature.name)) continue;
					warnedTicks.add(feature.name);
					ctx.ui.notify(`peers ${feature.name}: periodic check failed: ${(error as Error).message}`, "warning");
				}
			}
		} finally {
			ticking = false;
		}
	};

	pi.on("session_start", async (_e, ctx) => {
		if (ctx.mode === "print" || ctx.mode === "json" || !bind(ctx)) return;
		await initializeActivityHost();
		await settleRestart(pi, ctx);
		refresh(ctx);
		if (state.timer) ctx.clearTimer(state.timer as never);
		state.timer = ctx.setInterval(() => {
			refresh(state.ctx ?? ctx);
			void runTicks(state.ctx ?? ctx);
		}, 5_000);
		// A template named in the environment is only shown, never applied: the variable is inherited by every program this session starts.
		if (process.env.OMP_PEERS_TEMPLATE?.trim()) {
			const text = state.sessionLock?.acquired
				? await startupTemplate(featureHost(ctx), process.env)
				: `template not applied: ${state.identityError || "session identity unavailable"}`;
			if (text) ctx.ui.notify(text, "info");
		}
	});
	const refreshAfterEvent = async (_event: unknown, ctx: ExtensionContext) => {
		if (ctx.agent.kind === "main" && state.server) refresh(ctx);
	};
	pi.on("session_switch", async (event, ctx) => {
		if (ctx.agent.kind === "main") autoCompactRuntime.onSessionChange(ctx);
		await refreshAfterEvent(event, ctx);
	});
	pi.on("agent_start", async (_event, ctx) => {
		autoCompactRuntime.onAgentStart(ctx);
		if (ctx.agent.kind === "main" && state.server && bind(ctx)) notifications.start();
		// The turn a master request asked for has begun: it is working under the master's management until it ends.
		if (ctx.agent.kind === "main" && state.manager === ctx.sessionManager && state.pendingManaged) {
			state.pendingManaged = false;
			state.managedTurn = true;
		}
		await refreshAfterEvent(_event, ctx);
	});
	pi.on("agent_end", async (_event, ctx) => {
		if (ctx.agent.kind === "main" && state.server && bind(ctx)) notifications.end(selfInfo(pi).name);
		if (ctx.agent.kind === "main" && state.manager === ctx.sessionManager) {
			state.pendingManaged = false;
			state.managedTurn = false;
		}
		await refreshAfterEvent(_event, ctx);
	});
	pi.on("turn_end", async (event, ctx) => {
		// Metadata only: the stop reason of this session's own assistant turns, never their content.
		if (ctx.agent.kind === "main" && state.manager === ctx.sessionManager && event.message.role === "assistant") {
			state.errorTurns = event.message.stopReason === "error" ? state.errorTurns + 1 : 0;
		}
		await refreshAfterEvent(event, ctx);
	});
	// Track the session's current task tier from the prompt it is about to work on (the master's explicit tier wins).
	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.reason === "revive" || !event.prompt) return;
		if (event.prompt.startsWith("[Message from peer session") || event.prompt.startsWith("[External event relayed by")) return;
		state.tier = state.forcedTier ?? classify(event.prompt).tier;
		state.forcedTier = undefined;
	});
	// Feature context (e.g. standing rules) is appended through the host's documented before_agent_start `systemPrompt` result.
	// It applies to the next request only and is never stored in the conversation, so a removed rule cannot linger in history.
	const featureHost = (ctx: ExtensionContext): FeatureHost => {
		const id = stablePeerId(ctx.sessionManager.getSessionId());
		return {
			home: os.homedir(),
			now: Date.now,
			self: () => ({ id, name: pi.getSessionName() || state.saved.name || path.basename(ctx.cwd) }),
			isMaster: () => masterId() === id,
			notify: text => ctx.ui.notify(text, "info"),
			peers: async () => (await listPeers())
				.filter(p => !p.duplicateSession.length || p.canonicalId === p.id)
				.map(p => ({ id: logicalId(p), name: p.name, acceptsRemote: p.inbound === "accept" && p.control, refusesInbound: p.inbound === "refuse", busy: p.busy, context: p.context, paused: p.paused, recentErrorTurns: p.recentErrorTurns, usage: p.usage, updatedAt: p.updatedAt, cwd: p.cwd, activeJobs: p.activity?.activeJobs, activeSubagents: p.activity?.activeSubagents, isSettled: p.isSettled })),
			groupsOf: peerId => groupsOf(os.homedir(), peerId),
			resolveGroup: async (name, op) => {
				const { peers, error, skipped } = await resolveTargets(`group:${name}`, op);
				return { recipients: peers.map(p => ({ id: logicalId(p), name: p.name })), skipped: skipped ?? [], error };
			},
			send: (to, req) => sendTo(to, req.text, req.dependency === true, req.event, req.guard),
			acceptsRemote: () => state.inbound === "accept" && state.control,
			usageNow: () => usageSourceOf(ctx),
			resolveModel: async selector => (await checkModel(pi, ctx, selector)).check,
			applyModel: async (selector): Promise<ModelApply> => {
				const { check, model } = await checkModel(pi, ctx, selector);
				if (!check.ok || !model) return { ok: false, error: check.ok ? "model unavailable" : check.error };
				const effort = pi.getThinkingLevel();
				if (!(await pi.setModel(model))) return { ok: false, error: "no credentials for this model" };
				// setModel may reset thinking; a template does not set one, so keep the session's.
				if (effort && pi.getThinkingLevel() !== effort) pi.setThinkingLevel(effort);
				publish(pi);
				return { ok: true, model: check.model, previous: check.current };
			},
		};
	};
	featureHostFor = featureHost;
	// Opt-in auto-compact (/peers autocompact): evaluated only after the main agent's whole run ended, never from turn_end.
	pi.on("agent_end", async (_event, ctx) => {
		if (ctx.agent.kind === "main" && state.server && bind(ctx)) autoCompactRuntime.onAgentEnd(ctx, featureHost(ctx));
	});
	pi.on("auto_compaction_start", async (_event, ctx) => {
		if (ctx.agent.kind === "main") autoCompactRuntime.onHostCompaction(true);
	});
	pi.on("auto_compaction_end", async (_event, ctx) => {
		if (ctx.agent.kind === "main") autoCompactRuntime.onHostCompaction(false);
	});
	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		const host = featureHost(ctx);
		const blocks: string[] = [];
		for (const feature of FEATURES) {
			try {
				const block = await feature.agentContext?.(host);
				if (block) blocks.push(block);
			} catch (error) {
				ctx.ui.notify(`peers ${feature.name}: not injected: ${(error as Error).message}`, "warning");
			}
		}
		if (blocks.length) return { systemPrompt: [...event.systemPrompt, blocks.join("\n\n")] };
	});
	// Operator task pins win over both peer overrides and automatic tiering.
	pi.on("before_subagent_spawn", async (event, ctx) => {
		const pinned = await operatorPinned(pi, event.agent);
		if (pinned !== false) return;
		const manual = state.subModels[event.agent] ?? state.subModels["*"];
		if (!manual && (!autoActive() || event.agent === "seance")) return;
		const { tier, why } = subTierFor(event.agent, event.invocationKind);
		const cfg = loadTiers()[tier];
		const spec = manual ?? `${cfg.model}:${cfg.effort}`;
		const resolved = resolveModelRoleValue(spec, ctx.models.list(), { settings: pi.pi.settings });
		const model = resolved.model;
		if (!model || resolved.warning) {
			return { block: true, reason: `peers routing: unavailable model "${spec}" (unknown, unauthenticated or invalid selector); no substitute spawned` };
		}
		try {
			if (!(await ctx.modelRegistry.getApiKey(model))) {
				return { block: true, reason: `peers routing: no credentials for "${spec}"; no substitute spawned` };
			}
		} catch {
			return { block: true, reason: `peers routing: authentication failed for "${spec}"; no substitute spawned` };
		}
		const effort = resolved.explicitThinkingLevel ? resolved.thinkingLevel : undefined;
		const next = `${formatModelStringWithRouting(model)}${effort !== undefined ? `:${effort}` : ""}`;
		const note = `model ${event.patterns.join(", ") || "(host default)"} -> ${next}; reason=${manual ? "explicit peer subagent override" : `automatic tier ${tier} (${why})`}`;
		ctx.ui.notify(`[peers routing] ${note}`, "info");
		return { model: next, note };
	});
	pi.on("session_shutdown", async (_e, ctx) => {
		// A pinned process releases its identity only when the pinned session shuts down.
		if (ctx.agent.kind !== "main" || (state.manager && state.manager !== ctx.sessionManager)) return;
		autoCompactRuntime.onSessionChange(ctx);
		teardown();
		state.manager = undefined;
		if (state.timer) ctx.clearTimer(state.timer as never);
		state.timer = undefined;
	});

	const senderInfo = () => ({ id: state.id, name: selfInfo(pi).name });

	async function fanout(spec: string, req: Omit<Req, "from">, recordReport = true): Promise<string> {
		if (req.op === "message") {
			try {
				const message = readMessage(req);
				// Reports travel as structured data, never as a legacy marker plus rendered text.
				req = message.report ? { op: "message", report: message.report } : { op: "message", text: message.text };
			} catch (error) {
				return `error: invalid message/report: ${(error as Error).message}`;
			}
		}
		if (!state.sessionLock?.acquired) return `error: ${state.identityError || "session identity unavailable"}`;
		const { peers: targets, error, skipped = [] } = await resolveTargets(spec, req.op);
		if (error) return [`error: ${error}`, ...skipped.map(skippedLine)].join("\n");
		let out = req;
		let note = "";
		if (req.op === "prompt" && req.text && (state.route || req.tier)) {
			const r = routeFor(req.text, req.tier);
			out = { ...req, model: r.model, effort: r.effort, tier: r.tier, reason: r.reason };
			note = `[route: ${r.tier} — ${r.reason}${r.model ? `, ${r.model}/${r.effort}` : ""}]\n`;
		}
		const turn = notifications.current();
		const reportMaster = req.report ? masterId() : undefined;
		const lines = await Promise.all(
			targets.map(async t => {
				const request = CONTROL_OPS.has(req.op) ? newRequestId() : undefined;
				const audit = request && { request, side: "sender" as const, actor: senderInfo(), target: t, op: req.op, args: req };
				if (audit) await auditRecord({ ...audit, phase: "attempted" });
				// A subagent's report must not stamp its parent's state: the receiver skips feature hooks for it.
				const response = await call(t, { ...out, from: senderInfo(), request, ...(recordReport ? {} : { subagent: true }) });
				if (audit) await auditRecord({ ...audit, phase: "completed", result: classifyResponse(req.op, response) });
				if (req.op === "message" && req.report && recordReport && reportMaster === t.id && masterId() === t.id) {
					notifications.reported(turn, req.report.kind, t, response);
				}
				const summary = summarize(response, t.name, resumeHint(os.homedir(), t.id));
				return response.ok === false && response.paused === true ? `${summary} (${t.id})` : `${t.name} (${t.id}): ${summary}`;
			}),
		);
		return note + [...lines, ...skipped.map(skippedLine)].join("\n");
	}

	/** One message to one live session by stable id, through the same resolution and socket path as fanout(). */
	async function sendTo(to: string, text: string, dependency = false, event?: EventEnvelope, guard?: () => boolean): Promise<SendResult> {
		if (!state.sessionLock?.acquired) return { status: "failed", reason: state.identityError || "session identity unavailable" };
		let message: ReturnType<typeof readMessage>;
		try {
			message = readMessage({ text });
		} catch (error) {
			return { status: "failed", reason: `invalid message: ${(error as Error).message}` };
		}
		if (!(await listPeers()).some(p => p.id === to)) return { status: "offline" };
		const { peers: targets, error } = await resolveTargets(to, "message");
		if (error || targets.length !== 1 || targets[0].id !== to) return { status: "failed", reason: error ?? "target is ambiguous" };
		// The guard runs after every await above (peer list, target resolution) and right before the call: authorization is rechecked at the last moment.
		if (guard && !guard()) return { status: "failed", reason: GUARD_CANCELLED };
		const response = await call(targets[0], { op: "message", text: message.text, from: senderInfo(), ...(dependency ? { dependency: true } : {}), ...(event ? { event } : {}) });
		return response.ok ? { status: "delivered" } : { status: "failed", reason: String(response.error) };
	}

	// ---- LLM tools -------------------------------------------------------------------------
	pi.registerTool({
		name: "peers_list",
		label: "List Peers",
		description:
			"List the other omp sessions running on this machine (id, name, busy/idle, background job/subagent counts, settled state, model, cwd) and which one is the master. Unknown activity is not zero; settled is not task completion.",
		parameters: z.object({}),
		async execute() {
			const m = masterId();
			const text = (await listPeers()).map(p => fmt(p, m)).join("\n") || "(no peers)";
			return { content: [{ type: "text", text }], details: { master: m } };
		},
	});

	// Host schema repair must not erase invalid report fields before our strict
	// validator sees them. The ingress schema preserves them; execute validates.
	pi.registerTool({
		name: "peers_send",
		label: "Message Peer",
		description:
			"Send an agent-attributed message to a peer, 'all', or 'group:<name>' (a group set with /peers groups; paused and refusing members are skipped and listed in the result). Supply either ordinary text or a structured report (kind plus required human-readable fields). Reports deliver immediately; only acknowledged main-session reports suppress exact same-turn watcher notices. Idle recipients may start a turn.",
		parameters: sendIngressParameters,
		async execute(_id, p: unknown, _signal, _onUpdate, ctx) {
			const parsed = sendParameters.safeParse(p);
			const text = parsed.success
				? await fanout(parsed.data.to, { op: "message", text: parsed.data.text, report: parsed.data.report },
					ctx.agent.kind === "main" && ctx.sessionManager.getSessionId() === state.sessionId)
				: `error: invalid message/report: ${parsed.error.message}`;
			return { content: [{ type: "text", text }], details: {}, ...(text.startsWith("error:") ? { isError: true } : {}) };
		},
	});

	for (const feature of FEATURES) {
		for (const spec of feature.tools?.() ?? []) {
			pi.registerTool({
				name: spec.name,
				label: spec.label,
				description: spec.description,
				parameters: spec.parameters(z),
				async execute(_id, p: unknown, _signal, _onUpdate, ctx) {
					if (!state.sessionLock?.acquired) return { content: [{ type: "text", text: `error: ${state.identityError || "session identity unavailable"}` }], details: {}, isError: true };
					const out = await spec.execute((p ?? {}) as Record<string, unknown>, featureHost(ctx.agent.kind === "main" ? ctx : (state.ctx ?? ctx)));
					return { content: [{ type: "text", text: out.text }], details: {}, ...(out.isError ? { isError: true } : {}) };
				},
			});
		}
	}

	const controlParameters = z.object({
		to: z.string().describe("Stable peer id, name (or unique prefix), 'all', or 'group:<name>' (members that are paused, refusing or locked are skipped and listed)"),
		action: z.enum(["prompt", "abort", "compact", "model", "effort", "subagents", "setting", "rename", "tail", "shutdown", "status", "pause", "resume"]),
		text: z
			.string()
			.optional()
			.describe(
				"prompt: the task. model: selector/@role. effort: off|minimal|low|medium|high|xhigh|max. subagents: 'auto' (automatic per-task tiering, always on) | 'auto-off' | 'auto-managed' (default: on only while a master exists) | 'clear' (drop manual overrides) | '<spec>' (pin all subagents) | 'agent=spec,agent2=spec2' where spec is a model selector (optionally ':high'), an @role, or a tier light|standard|heavy; manual pins beat auto and apply to subagents spawned afterwards. setting: mode get|set|clear|list (default get). rename: new name. tail: message count. pause: optional reason, at most 120 characters (pause gates new wake-triggering messages and prompts only; use abort to stop a running turn).",
			),
		key: z.string().optional().describe("setting only: setting id, e.g. task.agentModelOverrides, modelRoles, retry.fallbackChains; for mode=list an id prefix"),
		value: z.string().optional().describe("setting set only: JSON value, e.g. {\"task\":\"@smol\"} or \"high\" or true"),
		overridePin: z.boolean().optional().describe("prompt only: explicit authorized model/effort override, including a pinned session; requires a non-keep tier and idle receiver. Success pins the resulting selection."),
		tier: z
			.enum(["light", "standard", "heavy", "keep"])
			.optional()
			.describe(
				"prompt only. light|standard|heavy selects a requested tier; omit to classify automatically. Receiver pins retain model AND effort unless overridePin=true; 'keep' never changes either. Receiver /peers unpin opts in to automatic routing.",
			),
	});
	pi.registerTool({
		name: "peers_control",
		label: "Control Peer",
		description:
			"MASTER ONLY. Control other omp sessions (by id/name, 'all' or 'group:<name>'): prompt (give the session a task as if the user typed it), abort, compact, model (text=model spec), rename (text=name), tail (read its last messages; text=count), shutdown, status, pause (refuse new wake-triggering messages/prompts; text=optional reason; the pause records that the master set it), resume (clears a pause ONLY if the master paused that session itself; a session paused by its own user, or automatically after a restart because it was idle, stays paused and can only be resumed by its user with /peers resume; the receiver refuses with a fixed error naming who may resume it). Fails unless this session is the master (claimed by the user with /peers master).",
		parameters: controlParameters,
		async execute(_id, p: typeof controlParameters.infer, _signal, _onUpdate, ctx) {
			const fromMain = ctx.agent.kind === "main" && ctx.sessionManager.getSessionId() === state.sessionId;
			if (p.action === "resume" && !fromMain) {
				return { content: [{ type: "text", text: `error: ${SUBAGENT_RESUME_ERROR}` }], details: {}, isError: true };
			}
			if (p.action !== "status" && masterId() !== state.id) {
				return { content: [{ type: "text", text: "error: this session is not the master; ask the user to run /peers master" }], details: {}, isError: true };
			}
			const n = p.action === "tail" && p.text ? Number.parseInt(p.text, 10) || undefined : undefined;
			let value: unknown = p.value;
			if (typeof value === "string") {
				try {
					value = JSON.parse(value);
				} catch {
					// plain string value
				}
			}
			if (p.overridePin && (p.action !== "prompt" || !p.tier || p.tier === "keep")) {
				return { content: [{ type: "text", text: "error: overridePin requires prompt with an explicit light|standard|heavy tier" }], details: {}, isError: true };
			}
			const text = await fanout(p.to, { op: p.action, text: p.text, n, tier: p.tier, overridePin: p.overridePin, key: p.key, value }, fromMain);
			return { content: [{ type: "text", text }], details: {} };
		},
	});

	// ---- /peers ----------------------------------------------------------------------------
	const ACTIONS = ["message", "prompt", "tail", "abort", "compact", "rename", "model", "effort", "subagents", "shutdown", "pause", "resume"] as const;
	pi.registerCommand("peers", {
		description:
			`Peer sessions: /peers [list|master|release|msg <peer> <text>|report <peer> <json-report>|do <peer|all> <action> [text]|set <peer|all> <get|set|clear|list> <key> [json]|route [on|off]|pin|unpin|accept|refuse|lock|unlock${FEATURES.map(f => `|${f.name} ...`).join("")}]`,
		handler: async (args, ctx) => {
			refresh(ctx);
			const [sub, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const m = masterId();
			const say = (s: string) => ctx.ui.notify(s, "info");
			if (!state.sessionLock?.acquired) return say(state.identityError || "session identity unavailable");
			// The live overlay only in a terminal UI; `--once`, RPC and print get the same renderer as one plain-text snapshot below.
			if (sub === "dashboard" && ctx.hasUI && ctx.mode === "tui") {
				const parsed = parseDashboardOptions(rest);
				if (!parsed.ok) return say(parsed.error);
				if (!parsed.once) {
					const timers = { setInterval: (callback: () => void, ms: number) => ctx.setInterval(callback, ms), clearTimer: (timer: unknown) => ctx.clearTimer(timer as never) };
					return openDashboard(ctx.ui, readOnlyView(featureHost(ctx)), parsed.options, timers);
				}
			}
			const feature = FEATURES.find(f => f.name === sub);
			if (feature) {
				// Network-capable features act for the user's main session only, never for a subagent that shares this extension.
				if (feature.mainOnly && ctx.agent.kind !== "main") return say(`/peers ${feature.name} runs only in a main session`);
				if (sub === "resume" && rest.length === 0) {
					// The user's own resume also cancels a restart pause that could not be recorded.
					await state.restartSettling;
					if (state.restartPending) {
						state.restartPending = false;
						state.restartWarned = "";
						publish(pi);
						return say(`resumed ${selfInfo(pi).name} (${state.id}) (the restart pause could not be recorded and is cancelled): wake-triggering messages and prompts are accepted again`);
					}
				}
				if (sub === "pause" && rest[0] === "status" && state.restartPending) {
					return say(`${selfInfo(pi).name} (${state.id}) is treated as paused by the restart rule (${RESTART_REASON}), but the pause could not be recorded yet (${state.restartWarned || "write pending"}); retried on every refresh; resumable by only its user (/peers resume)`);
				}
				const out = await feature.command(rest, featureHost(ctx));
				publish(pi); // a pause or resume must show in the registry now, not at the next 5 s refresh
				return say(out);
			}
			switch (sub) {
				case "list": {
					return say((await listPeers()).map(p => fmt(p, m)).join("\n") || "(no peers)");
				}
				case "master": {
					if (rest.length && (rest.length !== 1 || rest[0] !== "--restore")) return say("usage: /peers master [--restore]");
					const error = claimMaster();
					if (error) return say(error);
					if (rest[0] === "--restore") {
						state.saved.restoreMaster = true;
						saveSession();
					}
					refresh(ctx);
					return say(`This session (${state.id}) is now the master.${state.saved.restoreMaster ? " Restore on resume enabled." : ""}`);
				}
				case "release":
					state.saved.restoreMaster = false;
					saveSession();
					releaseMaster();
					refresh(ctx);
					return say("Master role released; restore on resume disabled.");
				case "set": {
					const [to, mode, key, ...v] = rest;
					if (!to || !mode) return say("usage: /peers set <peer|all> <get|set|clear|list> [key] [json]");
					if (m !== state.id) return say("Not the master. Run /peers master first.");
					let value: unknown = v.join(" ") || undefined;
					if (typeof value === "string") {
						try {
							value = JSON.parse(value);
						} catch {
							// plain string value
						}
					}
					return say(await fanout(to, { op: "setting", text: mode, key, value }));
				}
				case "pin":
				case "unpin":
					state.saved.routingPolicy = sub === "pin" ? "keep" : "auto";
					saveSession();
					publish(pi);
					return say(`Session routing policy: ${state.saved.routingPolicy}; saved for this logical session. ${sub === "pin" ? "Default prompts keep model and effort." : "Automatic prompt routing may change model and effort while idle."}`);
				case "route": {
					const arg = rest[0];
					if (arg === "on" || arg === "off") state.route = arg === "on";
					const t = loadTiers();
					return say(
						`Auto-routing: ${state.route ? "on" : "off"}\n` + TIERS.map(k => `${k}: ${t[k].model} / ${t[k].effort}`).join("\n"),
					);
				}
				case "accept":
				case "refuse":
					state.inbound = sub;
					publish(pi);
					return say(`Inbound peer requests: ${sub}`);
				case "lock":
				case "unlock":
					state.control = sub === "unlock";
					publish(pi);
					return say(`Control from master: ${state.control ? "allowed" : "refused"}`);
				case "report": {
					const match = /^report\s+(\S+)\s+([\s\S]+)$/.exec(args.trim());
					if (!match) return say("usage: /peers report <peer|all> <json-report>");
					try {
						return say(await fanout(match[1], { op: "message", report: JSON.parse(match[2]) }));
					} catch (error) {
						return say(`error: invalid report JSON: ${(error as Error).message}`);
					}
				}
				case "msg": {
					const [to, ...t] = rest;
					if (!to || !t.length) return say("usage: /peers msg <peer|all> <text>");
					return say(await fanout(to, { op: "message", text: t.join(" ") }));
				}
				case "do": {
					const [to, action, ...t] = rest;
					if (!to || !action) return say("usage: /peers do <peer|all> <action> [text]");
					if (action !== "status" && m !== state.id) return say("Not the master. Run /peers master first.");
					const text = t.join(" ");
					return say(await fanout(to, { op: action, text, n: action === "tail" ? Number.parseInt(text, 10) || undefined : undefined }));
				}
				default: {
					// interactive dashboard
					const peersNow = (await listPeers()).filter(p => p.id !== state.id);
					if (!peersNow.length) return say(`No other peers. This session is ${state.id}.${m === state.id ? " (master)" : ""}`);
					const rows = new Map(peersNow.map(p => [fmt(p, m), p]));
					const pickedLabel = await ctx.ui.select(m === state.id ? "Peers (you are master)" : "Peers", [...rows.keys()]);
					const peer = pickedLabel ? rows.get(pickedLabel) : undefined;
					if (!peer) return;
					const isMaster = m === state.id;
					const actions = isMaster ? [...ACTIONS] : ["message"];
					const action = await ctx.ui.select(`${peer.name} (${peer.id})`, actions);
					if (!action) return;
					const op = action === "message" ? "message" : action;
					let text: string | undefined;
					if (["message", "prompt", "rename", "model", "effort", "subagents"].includes(op)) {
						text = await ctx.ui.input(op, op === "model" ? "provider/model" : op === "effort" ? "minimal|low|medium|high|xhigh" : op === "subagents" ? "auto | auto-off | light | agent=model,... | clear" : "text");
						if (!text) return;
					}
					if (op === "shutdown" && !(await ctx.ui.confirm("Shut down peer?", `${peer.name} (${peer.id})`))) return;
					say(await fanout(peer.id, { op, text }));
				}
			}
		},
	});
}
