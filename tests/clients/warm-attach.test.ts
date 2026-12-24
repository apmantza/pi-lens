import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import type { InstanceEntry } from "../../clients/instance-registry.js";
import {
	boundUnixSocketKeepsIdentity,
	boundUnixSocketPath,
	diagnosticsIpcPathForCwd,
	WARM_DIAGNOSTICS_SCHEMA_VERSION,
} from "../../clients/mcp/ipc.js";
import { STALE_HEARTBEAT_MS } from "../../clients/instance-reaper.js";
import { normalizeFilePath } from "../../clients/path-utils.js";
import {
	configureWarmAttach,
	selectWarmAttachIncumbent,
} from "../../clients/warm-attach.js";
import {
	_resetWarmAttachForTests,
	_setWarmAttachForTests,
	_warmAttachServerForTests,
	isWarmAttached,
	tryWarmAttachedCodeActions,
	tryWarmAttachedDiagnostics,
} from "../../clients/warm-attach.js";
import {
	connectOutcome,
	minTmpRootLength,
	plantStaleUnixSocket,
	removeTempDirSync,
	setupTestEnvironment,
	tmpRootOfLength,
} from "./test-utils.js";
import { ambientSocketNameIsShared } from "../support/socket-identity.js";

function entry(pid: number, root: string, heartbeatAt: string): InstanceEntry {
	return {
		pid,
		startedAt: heartbeatAt,
		projectRoot: normalizeFilePath(root),
		lspChildren: [],
		lspChildCount: 0,
		rssBytes: 1,
		heartbeatAt,
	};
}

describe("selectWarmAttachIncumbent", () => {
	const now = Date.now();
	const cwd = "C:\\work\\same-root";

	it("selects a PID-confirmed live same-root incumbent", () => {
		const incumbent = entry(11, cwd, new Date(now).toISOString());
		expect(
			selectWarmAttachIncumbent([incumbent], cwd, now, () => true)?.pid,
		).toBe(11);
	});

	it("rejects stale, dead, different-root, and absent incumbents", () => {
		const stale = entry(
			11,
			cwd,
			new Date(now - STALE_HEARTBEAT_MS - 1).toISOString(),
		);
		const dead = entry(12, cwd, new Date(now).toISOString());
		const other = entry(13, "C:\\work\\other", new Date(now).toISOString());
		expect(
			selectWarmAttachIncumbent(
				[stale, dead, other],
				cwd,
				now,
				(pid) => pid !== 12,
			),
		).toBeUndefined();
		expect(selectWarmAttachIncumbent([], cwd, now, () => true)).toBeUndefined();
	});

	it("permanently promotes to local when the incumbent disappears", async () => {
		_setWarmAttachForTests(cwd, 999_999);
		expect(isWarmAttached()).toBe(true);
		await tryWarmAttachedDiagnostics("app.ts", "x", 10);
		expect(isWarmAttached()).toBe(false);
		await tryWarmAttachedDiagnostics("app.ts", "x", 10);
		expect(isWarmAttached()).toBe(false);
		_resetWarmAttachForTests();
	});

	it("does not promote when optional code-action enrichment fails", async () => {
		_setWarmAttachForTests(cwd, 999_998);
		expect(isWarmAttached()).toBe(true);
		const result = await tryWarmAttachedCodeActions(
			"app.ts",
			"diagnostics-hash",
			[],
			10,
		);
		expect(result?.available).toBe(false);
		expect(isWarmAttached()).toBe(true);
		_resetWarmAttachForTests();
	});
});

/**
 * #3255 H1. Narrowing the case fold moved the derived endpoint bytes, so a peer
 * that registered BEFORE the upgrade is still alive and still listening on its
 * old pid-scoped socket while this process derives the new one. Round 1 shipped
 * that as an ordinary promote-to-local: the session silently lost its warm
 * incumbent with nothing a user could read. The ledger entry is what
 * `/lens-perf` renders (index.ts:1550, the same renderer `pilens_health` uses),
 * so this is the existing surface, not a new one.
 */
describe("warm-attach records a missing incumbent endpoint (#3255)", () => {
	let home: string;
	const savedHome = process.env.PI_LENS_HOME;
	const root = path.resolve("/repo/warm-attach-3255");

	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-warm-3255-"));
		process.env.PI_LENS_HOME = home;
		// A live, same-root incumbent the registry confirms. It must be a real
		// live pid that is NOT this process — `selectLivePeerInstances` excludes
		// `process.pid` by definition, so the parent is the honest stand-in and
		// `isPidAlive` stays the production one, unmocked. Nothing listens on the
		// endpoint derived for it: exactly the upgrade-stranded shape.
		fs.writeFileSync(
			path.join(home, "instances.json"),
			JSON.stringify({
				instances: [entry(process.ppid, root, new Date().toISOString())],
			}),
		);
		resetDegradationLedger();
		_setWarmAttachForTests(root, process.ppid);
	});

	afterEach(() => {
		_resetWarmAttachForTests();
		resetDegradationLedger();
		if (savedHome === undefined) delete process.env.PI_LENS_HOME;
		else process.env.PI_LENS_HOME = savedHome;
		removeTempDirSync(home);
	});

	it("records the missing endpoint exactly once across repeated calls", async () => {
		await tryWarmAttachedDiagnostics("app.ts", "x", 200);
		await tryWarmAttachedDiagnostics("app.ts", "x", 200);

		const group = getDegradationSummary().find(
			(candidate) => candidate.kind === "warm-ipc-endpoint-missing",
		);
		expect(group?.count).toBe(1);
		// The reason has to name the remedy, not just the failure: after an
		// upgrade the incumbent is alive and answering on its PREVIOUS endpoint
		// name, so "no peer" would send the reader looking for a dead process.
		expect(group?.latestReasons[0]?.reason).toMatch(/restart/i);
		expect(isWarmAttached()).toBe(false);
	});

	// lane: Unit tests (CI's short TMPDIR); a live incumbent at a shared
	// pid-scoped name is never dialed, so this case skips there.
	it.skipIf(ambientSocketNameIsShared(process.ppid))(
		"does not record it when the incumbent is listening but slow",
		async () => {
			// The negative direction of the same discriminator. A reachable incumbent
			// that misses the deadline is a TIMEOUT: restarting it is the wrong advice
			// and a ledger entry here would be noise on a healthy warm path.
			const endpoint = diagnosticsIpcPathForCwd(root, process.ppid);
			if (process.platform !== "win32") {
				try {
					fs.unlinkSync(endpoint);
				} catch {
					/* none */
				}
			}
			const silent = net.createServer(() => {
				// Accept and never answer.
			});
			await new Promise<void>((resolve) =>
				silent.listen(boundUnixSocketPath(endpoint), resolve),
			);
			try {
				await tryWarmAttachedDiagnostics("app.ts", "x", 30);
				expect(
					getDegradationSummary().find(
						(candidate) => candidate.kind === "warm-ipc-endpoint-missing",
					),
				).toBeUndefined();
				// Still promoted — the session gave up on the incumbent either way; it
				// is the ADVICE that differs.
				expect(isWarmAttached()).toBe(false);
			} finally {
				// Same teardown as the ipc suite's `afterEach`: drop the connections,
				// then close without awaiting the callback — a still-open peer socket
				// makes `close(cb)` wait out the whole test budget.
				(
					silent as net.Server & { closeAllConnections?: () => void }
				).closeAllConnections?.();
				silent.close();
			}
		},
	);
});

// #6418: `tryWarmAttachedDiagnostics` must pass the target's enabled auxiliary
// ids through to the request so the incumbent starts the same scanners. The
// request listener is the witness: dropping the sixth argument leaves the wire
// field absent and this case fails.
describe("warm-attach forwards auxiliary server ids to the incumbent request (#6418)", () => {
	it.skipIf(ambientSocketNameIsShared(process.ppid))(
		"sends the target's auxiliary server ids in the warm diagnostics request",
		async () => {
			const env = setupTestEnvironment("pi-lens-warm-aux-6418-");
			const savedHome = process.env.PI_LENS_HOME;
			const root = path.join(env.tmpDir, "ws");
			fs.mkdirSync(root, { recursive: true });
			const home = path.join(env.tmpDir, "home");
			fs.mkdirSync(home, { recursive: true });
			process.env.PI_LENS_HOME = home;
			fs.writeFileSync(
				path.join(home, "instances.json"),
				JSON.stringify({
					instances: [entry(process.ppid, root, new Date().toISOString())],
				}),
			);
			_setWarmAttachForTests(root, process.ppid);
			let seen:
				| {
						auxiliaryServerIds?: string[];
						version?: number;
						sessionId?: string;
						saved?: boolean;
				  }
				| undefined;
			const server = net.createServer((socket) => {
				socket.setEncoding("utf8");
				let buffer = "";
				socket.on("data", (chunk: string) => {
					buffer += chunk;
					const nl = buffer.indexOf("\n");
					if (nl === -1) return;
					const request = JSON.parse(buffer.slice(0, nl)) as {
						contentHash: string;
						auxiliaryServerIds?: string[];
						version?: number;
						sessionId?: string;
						saved?: boolean;
					};
					seen = request;
					socket.end(
						`${JSON.stringify({
							result: {
								route: "diagnostics",
								version: WARM_DIAGNOSTICS_SCHEMA_VERSION,
								diagnostics: [],
								contentHash: request.contentHash,
								servedAt: Date.now(),
								fresh: true,
								inconclusive: false,
								confirmation: "confirmed",
								primaryAnswered: true,
								binding: { boundToCurrentDisk: true },
							},
						})}\n`,
					);
				});
			});
			const bound = boundUnixSocketPath(
				diagnosticsIpcPathForCwd(root, process.ppid),
			);
			await new Promise<void>((resolve) => server.listen(bound, resolve));
			try {
				const result = await tryWarmAttachedDiagnostics(
					"app.ts",
					"const x = 1;\n",
					1000,
					"per-edit",
					["ast-grep", "typos"],
					"requester-session",
					true,
				);
				expect(result?.available).toBe(true);
				expect(seen?.version).toBe(WARM_DIAGNOSTICS_SCHEMA_VERSION);
				expect(seen?.auxiliaryServerIds).toEqual(["ast-grep", "typos"]);
				expect(seen?.sessionId).toBe("requester-session");
				expect(seen?.saved).toBe(true);
			} finally {
				(
					server as net.Server & { closeAllConnections?: () => void }
				).closeAllConnections?.();
				await new Promise<void>((resolve) => server.close(() => resolve()));
				if (process.platform !== "win32") fs.rmSync(bound, { force: true });
				_resetWarmAttachForTests();
				resetDegradationLedger();
				if (savedHome === undefined) delete process.env.PI_LENS_HOME;
				else process.env.PI_LENS_HOME = savedHome;
				env.cleanup();
			}
		},
	);
});

// Recurrences prevented (#4353, #4376 review r1):
//  - the stale-endpoint unlink named the untruncated path, so under a long
//    TMPDIR it missed the stale file and `listen` failed EADDRINUSE;
//  - from TMPDIR 66 the pid was cut out of the pid-scoped name, so a second
//    session in one workspace bound the first session's name; once the unlink
//    reached the bound file it silently replaced the live listener (F1);
//  - the unlink could delete an unrelated regular file at the truncated name
//    (F2).
// Session A is a stub listener on another pid's endpoint; session B is the real
// `configureWarmAttach` of this process.
// The root is 75 bytes, or the shortest the host allows: the pid-scoped name
// then crosses sun_path and the cut lands in the FILE name. lane: Unit tests
// (CI's short TMPDIR); a TMPDIR that leaves the cut no room in the file name
// skips these cases.
const LONG_T = Math.max(75, minTmpRootLength());
describe.skipIf(
	process.platform === "win32" ||
		LONG_T + 1 >= (process.platform === "darwin" ? 104 : 108),
)("configureWarmAttach endpoint ownership under a long TMPDIR (#4376)", () => {
	const OTHER_PID = 4_194_303;

	async function withLongTmp(
		body: (ctx: { cwd: string; longTmp: string }) => Promise<void>,
	): Promise<void> {
		const { tmpDir } = setupTestEnvironment("pi-lens-wa-");
		const longTmp = tmpRootOfLength(LONG_T);
		const cwd = path.join(tmpDir, "ws");
		fs.mkdirSync(cwd, { recursive: true });
		vi.stubEnv("TMPDIR", longTmp);
		vi.stubEnv("PI_LENS_WARM_ATTACH", "1");
		try {
			await body({ cwd, longTmp });
		} finally {
			_resetWarmAttachForTests();
			vi.unstubAllEnvs();
		}
	}

	it("never replaces a live listener of another session in the workspace", async () => {
		await withLongTmp(async ({ cwd }) => {
			let reached = 0;
			const sessionA = net.createServer((socket) => {
				reached += 1;
				socket.end();
			});
			const endpointA = diagnosticsIpcPathForCwd(cwd, OTHER_PID);
			await new Promise<void>((resolve) =>
				sessionA.listen(boundUnixSocketPath(endpointA), resolve),
			);
			try {
				await configureWarmAttach(cwd);
				expect(await connectOutcome(boundUnixSocketPath(endpointA))).toBe(
					"connected",
				);
				expect(reached, "session A still owns its endpoint").toBe(1);
			} finally {
				(
					sessionA as net.Server & { closeAllConnections?: () => void }
				).closeAllConnections?.();
				sessionA.close();
			}
		});
	});

	it("clears a stale socket at its own bound name, and leaves a shared name alone", async () => {
		await withLongTmp(async ({ cwd }) => {
			const endpoint = diagnosticsIpcPathForCwd(cwd, process.pid);
			const bound = boundUnixSocketPath(endpoint);
			expect(bound, "the stale socket sits at a truncated name").not.toBe(
				endpoint,
			);
			await plantStaleUnixSocket(bound);
			await configureWarmAttach(cwd);
			// A pid inside the bound name makes the name B's own, so B clears the
			// stale socket and listens. Without it the name is shared, B cannot
			// tell whose socket it is, and it stays refused (cold fallback).
			expect(await connectOutcome(boundUnixSocketPath(endpoint))).toBe(
				boundUnixSocketKeepsIdentity(endpoint, { ownerPid: process.pid })
					? "connected"
					: "ECONNREFUSED",
			);
		});
	});

	it("keeps an unrelated regular file at the bound name", async () => {
		await withLongTmp(async ({ cwd }) => {
			const endpoint = diagnosticsIpcPathForCwd(cwd, process.pid);
			const bound = boundUnixSocketPath(endpoint);
			fs.writeFileSync(bound, "user data");
			await configureWarmAttach(cwd);
			expect(fs.readFileSync(bound, "utf8")).toBe("user data");
			expect(await connectOutcome(boundUnixSocketPath(endpoint))).not.toBe(
				"connected",
			);
		});
	});
});
