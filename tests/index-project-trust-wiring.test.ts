import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import extension from "../index.js";
import {
	getProjectTrustState,
	UNTRUSTED_PROJECT_NOTICE,
	readAdoptedProjectTrust,
	setHostProjectTrustLoader,
	resetProjectTrust,
	setProjectTrustState,
} from "../clients/project-trust.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../clients/degradation-ledger.js";
import { _resetHostVersionFloorForTests } from "../clients/host-version.js";
import { endMockSessions } from "./support/mock-session-teardown.js";
import { createPiMock, makeCtx } from "./support/pi-mock.js";
import { removeTempDirSync } from "./clients/test-utils.js";

// Same two heavy seams tests/index-wiring.test.ts stubs, so firing
// session_start stays a fast deterministic wiring check.
vi.mock("../clients/bootstrap.js", async () => {
	const { bootstrapSeamMock } = await import("./support/bootstrap-mock.js");
	return bootstrapSeamMock(async () => ({
		todoScanner: {},
		biomeClient: { isAvailable: () => false },
		ruffClient: { isAvailable: () => false },
		knipClient: {
			isAvailable: () => false,
			analyze: async () => ({
				success: false,
				summary: "unavailable",
				issues: [],
			}),
		},
		deadCodeClients: [],
		jscpdClient: { isAvailable: () => false },
		depChecker: { isAvailable: () => false },
		testRunnerClient: { detectRunner: () => null },
		goClient: { isGoAvailableAsync: async () => false },
		rustClient: { isAvailableAsync: async () => false },
		agentBehaviorClient: {
			recordToolCall: () => {},
			formatWarnings: () => "",
		},
		complexityClient: {
			isSupportedFile: () => false,
			analyzeFile: () => null,
		},
	}));
});
vi.mock("../clients/runtime-session.js", async () => {
	const { resetDegradationLedger } =
		await import("../clients/degradation-ledger.js");
	return {
		handleSessionStart: async () => {
			resetDegradationLedger();
		},
	};
});

const tmpDirs: string[] = [];

function tmpProject(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-trust-wiring-"));
	tmpDirs.push(dir);
	return dir;
}

// A host-floor case gives pi a broken manifest. Loaded first under it, pi's
// package fails for the rest of the process, and no saved answer can be read.
beforeAll(async () => {
	await import("@earendil-works/pi-coding-agent");
});

beforeEach(() => {
	resetProjectTrust();
	setHostProjectTrustLoader(undefined);
});

afterEach(async () => {
	// #5146: end the sessions the case started before the trust state resets.
	await endMockSessions();
	resetProjectTrust();
	for (const dir of tmpDirs.splice(0)) removeTempDirSync(dir);
});

/**
 * #1334 S5 — pi-lens CONSUMES the host trust decision through
 * `ctx.isProjectTrusted()` at session_start. It must never register a
 * `project_trust` HANDLER: answering that question on the user's behalf is the
 * host's job, and an extension that answers it would defeat the prompt.
 */
describe("session_start project-trust adoption (#1334 S5)", () => {
	it("loads the pi host trust store for an adopted cwd", async () => {
		// Recurrence: #5469 must wire the pi loader rather than inherit A's trust.
		const agent = tmpProject(),
			B = tmpProject();
		vi.stubEnv("PI_CODING_AGENT_DIR", agent);
		fs.writeFileSync(
			path.join(agent, "trust.json"),
			JSON.stringify({ [B]: false }),
		);
		setProjectTrustState("trusted");
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		try {
			expect(await readAdoptedProjectTrust(B)).toBe("untrusted");
		} finally {
			setHostProjectTrustLoader(undefined);
			vi.unstubAllEnvs();
		}
	});

	it("never registers a project_trust handler", () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		expect(pi.getHandlers("project_trust")).toHaveLength(0);
	});

	it("latches 'untrusted' when the host denies trust", async () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		await pi.emit(
			"session_start",
			{},
			makeCtx({ cwd: tmpProject(), isProjectTrusted: false }),
		);

		expect(getProjectTrustState()).toBe("untrusted");
	});

	it("latches 'trusted' when the host grants trust", async () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		await pi.emit(
			"session_start",
			{},
			makeCtx({ cwd: tmpProject(), isProjectTrusted: true }),
		);

		expect(getProjectTrustState()).toBe("trusted");
	});

	it("re-reads on every session_start so a denial is not sticky", async () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());

		const denied = makeCtx({ cwd: tmpProject(), isProjectTrusted: false });
		await pi.emit("session_start", {}, denied);
		expect(getProjectTrustState()).toBe("untrusted");
		// pi ends a session before it starts the next one in its place.
		await pi.emit("session_shutdown", { reason: "new" }, denied);

		await pi.emit(
			"session_start",
			{},
			makeCtx({ cwd: tmpProject(), isProjectTrusted: true }),
		);
		expect(getProjectTrustState()).toBe("trusted");
	});

	it("re-adopts on turn_start so mid-session trust changes converge", async () => {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		await pi.emit(
			"session_start",
			{},
			makeCtx({ cwd: tmpProject(), isProjectTrusted: false }),
		);
		expect(getProjectTrustState()).toBe("untrusted");

		await pi.emit(
			"turn_start",
			{},
			makeCtx({ cwd: tmpProject(), isProjectTrusted: true }),
		);
		expect(getProjectTrustState()).toBe("trusted");
	});

	// The user can also take trust away, or give it, in the middle of either
	// session: each reads pi again, and neither changes the other's answer.
	it("follows a change in the first session, and in a second one", async () => {
		let first = true;
		let second = true;
		const folder = tmpProject();
		const seen: unknown[] = [];
		const session = (trusted: () => boolean) => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx({ cwd: folder, isProjectTrusted: true });
			ctx.isProjectTrusted = trusted;
			return { pi, ctx };
		};
		const one = session(() => first);
		const two = session(() => second);
		await one.pi.emit("session_start", {}, one.ctx);
		await two.pi.emit("session_start", {}, two.ctx);
		const read = async () => {
			await one.pi.emit("turn_start", {}, one.ctx);
			const own = getProjectTrustState();
			// The turn reads its folder from the ctx, inside its own handler.
			let theirs: unknown;
			Object.defineProperty(two.ctx, "cwd", {
				configurable: true,
				get: () => {
					theirs = getProjectTrustState();
					return folder;
				},
			});
			await two.pi.emit("turn_start", {}, two.ctx);
			seen.push([own, theirs, getProjectTrustState()]);
		};
		await read();
		second = false;
		await read();
		first = false;
		second = true;
		await read();
		first = true;
		await read();
		expect(seen).toEqual([
			["trusted", "trusted", "trusted"],
			["trusted", "untrusted", "trusted"],
			["untrusted", "untrusted", "untrusted"],
			["trusted", "trusted", "trusted"],
		]);
	});

	// #6895: a second session's settings are read at its start and at each turn.
	it("reads a second session's settings at its start and at each turn", async () => {
		const [agent, one, two] = [tmpProject(), tmpProject(), tmpProject()];
		vi.stubEnv("PI_CODING_AGENT_DIR", agent);
		const save = (answer: boolean) =>
			fs.writeFileSync(
				path.join(agent, "trust.json"),
				JSON.stringify({ [two]: answer }),
			);
		try {
			const [first, second] = [createPiMock(), createPiMock()];
			for (const pi of [first, second]) extension(pi.asExtensionAPI());
			const firstCtx = makeCtx({ cwd: one, isProjectTrusted: true });
			const ctx = makeCtx({ cwd: two, isProjectTrusted: true });
			await first.emit("session_start", {}, firstCtx);
			await first.emit("turn_start", {}, firstCtx);
			save(false);
			await second.emit("session_start", { type: "session_start" }, ctx);
			expect(ctx.notifications).toContainEqual({
				message: UNTRUSTED_PROJECT_NOTICE,
				type: "warning",
			});
			const third = createPiMock();
			extension(third.asExtensionAPI());
			const inside = makeCtx({ cwd: one, isProjectTrusted: true });
			await third.emit("session_start", { type: "session_start" }, inside);
			expect(inside.notifications).toEqual([]);
			const seen: string[] = [];
			Object.defineProperty(ctx, "cwd", {
				get: () => {
					seen.push(getProjectTrustState());
					return two;
				},
			});
			const during = async (type: string) => {
				seen.length = 0;
				await second.emit(type, { type }, ctx);
				return [...new Set(seen)];
			};
			expect(await during("turn_end")).toEqual(["untrusted"]);
			save(true);
			expect(await during("turn_start")).toEqual(["trusted"]);
			expect(await during("turn_end")).toEqual(["trusted"]);
			save(false);
			expect(await during("turn_start")).toEqual(["untrusted"]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	// Recurrence: the restart ran under the role and the refusal of its old
	// start, so a session that is now the first one started with its checks off.
	it("starts as the first session when it was a refused second one", async () => {
		const [one, two] = [createPiMock(), createPiMock()];
		for (const pi of [one, two]) extension(pi.asExtensionAPI());
		const ctxOf = (trusted: boolean) =>
			makeCtx({ cwd: tmpProject(), isProjectTrusted: trusted });
		const first = ctxOf(true);
		await one.emit("session_start", {}, first);
		await two.emit("session_start", { type: "session_start" }, ctxOf(false));
		await one.emit("session_shutdown", { reason: "quit" }, first);
		const seen = new Set<string>();
		const again = ctxOf(true);
		const { cwd } = again;
		Object.defineProperty(again, "cwd", {
			get: () => {
				seen.add(getProjectTrustState());
				return cwd;
			},
		});
		await two.emit("session_start", { type: "session_start" }, again);
		expect([...seen]).toEqual(["trusted"]);
	});

	// Only a second session has to show an answer of its own per call: pi also
	// calls in without a session ctx, and the first session's checks stay on.
	it.each([
		["the first session", 1, "trusted"],
		["a second session", 2, "untrusted"],
	] as const)(
		"a call without an answer, in %s of %i, reads %s",
		async (_name, sessions, expected) => {
			let last = createPiMock();
			for (let n = 0; n < sessions; n++) {
				last = createPiMock();
				extension(last.asExtensionAPI());
				await last.emit(
					"session_start",
					{},
					makeCtx({ cwd: tmpProject(), isProjectTrusted: true }),
				);
			}
			const seen = new Set<string>();
			const ctx = makeCtx({ cwd: tmpProject(), isProjectTrusted: true });
			Reflect.deleteProperty(ctx, "isProjectTrusted");
			Object.defineProperty(ctx, "cwd", {
				get: () => {
					seen.add(getProjectTrustState());
					return process.cwd();
				},
			});
			await last.emit("turn_end", {}, ctx);
			expect([...seen]).toEqual([expected]);
		},
	);

	// #6098: the user hears about a refusal once per session start, and only
	// when pi said no. Recurrence: nothing told the user why their language
	// servers were off; the model-side copy and the real session are proved in
	// tests/index-6098-untrusted-session.test.ts.
	describe("the untrusted-project notice (#6098)", () => {
		const noticesOf = (ctx: ReturnType<typeof makeCtx>) =>
			ctx.notifications.filter((n) => n.message === UNTRUSTED_PROJECT_NOTICE);

		it("warns once when the host denies trust", async () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx({ cwd: tmpProject(), isProjectTrusted: false });

			await pi.emit("session_start", {}, ctx);

			expect(noticesOf(ctx)).toEqual([
				{ message: UNTRUSTED_PROJECT_NOTICE, type: "warning" },
			]);
		});

		it("silent when the host grants trust", async () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx({ cwd: tmpProject(), isProjectTrusted: true });

			await pi.emit("session_start", {}, ctx);

			expect(noticesOf(ctx)).toEqual([]);
		});

		it("silent in print mode", async () => {
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx({
				cwd: tmpProject(),
				isProjectTrusted: false,
				mode: "print",
			});

			await pi.emit("session_start", {}, ctx);

			expect(noticesOf(ctx)).toEqual([]);
		});
	});
});

describe("host-floor warning (#6362)", () => {
	function hostManifest(version: string | undefined): string {
		const dir = tmpProject();
		fs.writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({
				name: "@earendil-works/pi-coding-agent",
				...(version !== undefined ? { version } : {}),
			}),
		);
		return dir;
	}

	function warningNotices(ctx: ReturnType<typeof makeCtx>) {
		return ctx.notifications.filter(
			(n) =>
				n.type === "warning" &&
				n.message.includes("1.8.0") &&
				n.message.includes("1.7.9"),
		);
	}

	function unsupportedRows() {
		return getDegradationSummary().filter(
			(entry) => entry.kind === "pi-host-unsupported",
		);
	}

	function unreadableRows() {
		return getDegradationSummary().filter(
			(entry) => entry.kind === "pi-host-version-unreadable",
		);
	}

	async function startSession(mode: "tui" | "rpc" | "json" | "print" = "tui") {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({
			cwd: tmpProject(),
			isProjectTrusted: true,
			mode,
		});
		await pi.emit("session_start", {}, ctx);
		return ctx;
	}

	beforeEach(() => {
		_resetHostVersionFloorForTests();
		resetDegradationLedger();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		_resetHostVersionFloorForTests();
		resetDegradationLedger();
	});

	it("stays silent on the installed supported host manifest", async () => {
		vi.stubEnv("PI_PACKAGE_DIR", "");
		const ctx = await startSession();

		expect(ctx.notifications).toEqual([]);
		expect(unsupportedRows()).toEqual([]);
		expect(unreadableRows()).toEqual([]);
	});

	it.each(["tui", "rpc"] as const)(
		"delivers one version-naming warning per process and records the ledger row per session in %s mode",
		async (mode) => {
			vi.stubEnv("PI_PACKAGE_DIR", hostManifest("1.7.9"));
			const first = await startSession(mode);

			expect(warningNotices(first)).toHaveLength(1);
			expect(unsupportedRows()).toHaveLength(1);
			expect(unsupportedRows()[0]?.latestReasons[0]?.reason).toContain("1.8.0");
			expect(unsupportedRows()[0]?.latestReasons[0]?.reason).toContain("1.7.9");

			const second = await startSession(mode);

			expect(warningNotices(second)).toEqual([]);
			expect(unsupportedRows()).toHaveLength(1);
		},
	);

	it.each(["print", "json"] as const)(
		"records the refusal text once per session without a UI notice in %s mode",
		async (mode) => {
			vi.stubEnv("PI_PACKAGE_DIR", hostManifest("1.7.9"));
			const first = await startSession(mode);

			expect(warningNotices(first)).toEqual([]);
			expect(unsupportedRows()).toHaveLength(1);
			expect(unsupportedRows()[0]?.latestReasons[0]?.reason).toContain("1.8.0");
			expect(unsupportedRows()[0]?.latestReasons[0]?.reason).toContain("1.7.9");

			const second = await startSession(mode);

			expect(warningNotices(second)).toEqual([]);
			expect(unsupportedRows()).toHaveLength(1);
		},
	);

	it.each(["not-a-version", "1.8.0garbage", "1.7.9garbage"])(
		"records a malformed manifest version %s as unreadable once per session",
		async (version) => {
			vi.stubEnv("PI_PACKAGE_DIR", hostManifest(version));
			const first = await startSession();

			expect(warningNotices(first)).toEqual([]);
			expect(unreadableRows()).toHaveLength(1);
			expect(unreadableRows()[0]?.latestReasons[0]?.reason).toContain(
				"not a version",
			);

			const second = await startSession();

			expect(warningNotices(second)).toEqual([]);
			expect(unreadableRows()).toHaveLength(1);
		},
	);

	it.each(["1.8.0", "1.8.0+build.7", "1.9.0-rc.1", "v1.8.0"])(
		"accepts the valid supported release %s",
		async (version) => {
			vi.stubEnv("PI_PACKAGE_DIR", hostManifest(version));
			const ctx = await startSession();

			expect(ctx.notifications).toEqual([]);
			expect(unsupportedRows()).toEqual([]);
			expect(unreadableRows()).toEqual([]);
		},
	);

	it.each(["1.8.0-rc.1", "1.8.0-alpha"])(
		"warns on the prerelease %s of the floor and records pi-host-unsupported",
		async (version) => {
			vi.stubEnv("PI_PACKAGE_DIR", hostManifest(version));
			const ctx = await startSession("tui");

			expect(
				ctx.notifications.filter(
					(n) => n.type === "warning" && n.message.includes(version),
				),
			).toHaveLength(1);
			expect(unsupportedRows()).toHaveLength(1);
			expect(unsupportedRows()[0]?.latestReasons[0]?.reason).toContain(version);
			expect(unreadableRows()).toEqual([]);
		},
	);

	it("rejects a manifest that names another package instead of warning", async () => {
		const dir = tmpProject();
		fs.writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({ name: "not-the-host", version: "1.7.9" }),
		);
		vi.stubEnv("PI_PACKAGE_DIR", dir);
		const ctx = await startSession();

		expect(warningNotices(ctx)).toEqual([]);
		expect(unreadableRows()).toHaveLength(1);
		expect(unreadableRows()[0]?.latestReasons[0]?.reason).toContain(
			"names another package",
		);
	});

	it("records a JSON-null manifest as unreadable once per session", async () => {
		const dir = tmpProject();
		fs.writeFileSync(path.join(dir, "package.json"), "null");
		vi.stubEnv("PI_PACKAGE_DIR", dir);
		const first = await startSession();

		expect(warningNotices(first)).toEqual([]);
		expect(unreadableRows()).toHaveLength(1);
		expect(unreadableRows()[0]?.latestReasons[0]?.reason).toContain(
			"not a JSON object",
		);

		const second = await startSession();

		expect(warningNotices(second)).toEqual([]);
		expect(unreadableRows()).toHaveLength(1);
	});

	it("records a missing host manifest once per session", async () => {
		vi.stubEnv("PI_PACKAGE_DIR", tmpProject());
		const first = await startSession();

		expect(warningNotices(first)).toEqual([]);
		expect(unreadableRows()).toHaveLength(1);
		expect(unreadableRows()[0]?.latestReasons[0]?.reason).toContain(
			"not found",
		);

		const second = await startSession();

		expect(warningNotices(second)).toEqual([]);
		expect(unreadableRows()).toHaveLength(1);
	});

	it("records an unreadable host version once per session and warns nothing", async () => {
		const dir = tmpProject();
		fs.writeFileSync(path.join(dir, "package.json"), "{not json");
		vi.stubEnv("PI_PACKAGE_DIR", dir);
		const first = await startSession();

		expect(warningNotices(first)).toEqual([]);
		expect(unreadableRows()).toHaveLength(1);
		expect(unreadableRows()[0]?.latestReasons[0]?.reason).toContain(
			"unreadable",
		);

		const second = await startSession();

		expect(warningNotices(second)).toEqual([]);
		expect(unreadableRows()).toHaveLength(1);
	});
});
