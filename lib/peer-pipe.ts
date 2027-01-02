// SPDX-License-Identifier: MIT OR Apache-2.0
// Copyright (c) 2026 PIIIX-org contributors
/** SID-checked Windows named pipes. No listener or payload is ever sent over TCP. */
import { IpcConnection, IpcServer, ipcEndpoint } from "@oh-my-pi/pi-natives";
import { windows } from "./windows";

export interface PeerListener { readonly listening: boolean; close(): void }

// An old registry snapshot must not address a successor, even if the PID is reused.
export function pipeName(root: string, id: string, instance: string): string {
	return ipcEndpoint(root, `peers-${id}-${instance}`);
}

export function livePipe(root: string, id: string, pid: number, row: { instance?: unknown; birth?: unknown; sock?: unknown }): boolean {
	return typeof row.instance === "string" && /^[0-9a-f]{16}$/.test(row.instance) &&
		row.sock === pipeName(root, id, row.instance) && typeof row.birth === "string" && row.birth === windows?.birth(pid);
}

/** The native server creates the first pipe instance with a current-user DACL and rejects remote clients. */
export function listenPipe(endpoint: string, limit: number, handle: (line: string) => Promise<string>,
	ready: () => void, failed: () => void): PeerListener {
	let server: IpcServer | undefined;
	let stopped = false;
	const pending = new Set<IpcConnection>();
	void IpcServer.listen(endpoint, { framing: "lines", maxFrameBytes: limit }, conn => {
		if (stopped) return conn.destroy();
		pending.add(conn);
		const timer = setTimeout(() => conn.destroy(), 30_000);
		timer.unref();
		let handled = false;
		conn.start(line => {
			if (handled || stopped) return;
			handled = true;
			void handle(line).then(reply => {
				if (stopped || conn.closed) return;
				conn.send(reply);
				conn.end();
			}).catch(() => conn.destroy());
		}, () => { clearTimeout(timer); pending.delete(conn); });
	}).then(bound => {
		// Session switches and shutdown can overtake async bind.
		if (stopped) return bound.close();
		server = bound;
		server.unref();
		ready();
	}).catch(() => { if (!stopped) failed(); });
	return {
		get listening() { return !!server && !stopped; },
		close() {
			stopped = true;
			for (const conn of pending) conn.destroy();
			if (server) void server.close();
		},
	};
}

/** Caller has checked livePipe. connect verifies the server token SID before the first byte is sent. */
export function callPipe(endpoint: string, request: object, timeoutMs: number, limit: number): Promise<Record<string, unknown>> {
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	let connection: IpcConnection | undefined;
	let done = false;
	function finish(reply: Record<string, unknown>): void {
		if (done) return;
		done = true;
		clearTimeout(timer);
		connection?.destroy();
		resolve(reply);
	}
	const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), timeoutMs);
	void IpcConnection.connect(endpoint, { framing: "lines", timeoutMs, maxFrameBytes: limit }).then(conn => {
		if (done) return conn.destroy();
		connection = conn;
		conn.start(line => {
			try {
				const response = JSON.parse(line);
				if (response && typeof response === "object" && !Array.isArray(response)) return finish(response);
			} catch {}
			finish({ ok: false, error: "bad response" });
		}, () => finish({ ok: false, error: "connection closed" }));
		conn.send(JSON.stringify(request));
	}).catch(() => finish({ ok: false, error: "unreachable pipe" }));
	return promise;
}
