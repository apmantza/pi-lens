import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
vi.mock("../clients/runtime-session.js", () => ({
	handleSessionStart: async () => {},
}));

const tmpDirs: string[] = [];

function tmpProject(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-trust-wiring-"));
	tmpDirs.push(dir);
	return dir;
}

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

		await pi.emit(
			"session_start",
			{},
			makeCtx({ cwd: tmpProject(), isProjectTrusted: false }),
		);
		expect(getProjectTrustState()).toBe("untrusted");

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
				n.message.includes("1.5.0") &&
				n.message.includes("1.4.9"),
		);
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
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmpProject(), isProjectTrusted: true });

		await pi.emit("session_start", {}, ctx);

		expect(ctx.notifications).toEqual([]);
		expect(
			getDegradationSummary().filter(
				(entry) =>
					entry.kind === "pi-host-unsupported" ||
					entry.kind === "pi-host-version-unreadable",
			),
		).toEqual([]);
	});

	it("delivers one version-naming warning through the host notify seam, once per process", async () => {
		vi.stubEnv("PI_PACKAGE_DIR", hostManifest("1.4.9"));
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmpProject(), isProjectTrusted: true });

		await pi.emit("session_start", {}, ctx);

		expect(warningNotices(ctx)).toHaveLength(1);

		const secondPi = createPiMock();
		extension(secondPi.asExtensionAPI());
		const secondCtx = makeCtx({ cwd: tmpProject(), isProjectTrusted: true });
		await secondPi.emit("session_start", {}, secondCtx);

		expect(warningNotices(secondCtx)).toEqual([]);
	});

	it.each(["print", "json", "rpc"] as const)(
		"writes the refusal text to the ledger once when %s mode has no UI notice",
		async (mode) => {
			vi.stubEnv("PI_PACKAGE_DIR", hostManifest("1.4.9"));
			const pi = createPiMock();
			extension(pi.asExtensionAPI());
			const ctx = makeCtx({
				cwd: tmpProject(),
				isProjectTrusted: true,
				mode,
			});

			await pi.emit("session_start", {}, ctx);

			expect(warningNotices(ctx)).toEqual([]);
			const rows = getDegradationSummary().filter(
				(entry) => entry.kind === "pi-host-unsupported",
			);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.latestReasons[0]?.reason).toContain("1.5.0");
			expect(rows[0]?.latestReasons[0]?.reason).toContain("1.4.9");

			resetDegradationLedger();
			const secondPi = createPiMock();
			extension(secondPi.asExtensionAPI());
			const secondCtx = makeCtx({
				cwd: tmpProject(),
				isProjectTrusted: true,
				mode,
			});
			await secondPi.emit("session_start", {}, secondCtx);
			expect(
				getDegradationSummary().filter(
					(entry) => entry.kind === "pi-host-unsupported",
				),
			).toEqual([]);
		},
	);

	it("records a manifest version that is not a version once per process", async () => {
		vi.stubEnv("PI_PACKAGE_DIR", hostManifest("not-a-version"));
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmpProject(), isProjectTrusted: true });

		await pi.emit("session_start", {}, ctx);

		expect(warningNotices(ctx)).toEqual([]);
		const rows = getDegradationSummary().filter(
			(entry) => entry.kind === "pi-host-version-unreadable",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.latestReasons[0]?.reason).toContain("not a version");
	});

	it("rejects a manifest that names another package instead of warning", async () => {
		const dir = tmpProject();
		fs.writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({ name: "not-the-host", version: "1.4.9" }),
		);
		vi.stubEnv("PI_PACKAGE_DIR", dir);
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmpProject(), isProjectTrusted: true });

		await pi.emit("session_start", {}, ctx);

		expect(warningNotices(ctx)).toEqual([]);
		const rows = getDegradationSummary().filter(
			(entry) => entry.kind === "pi-host-version-unreadable",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.latestReasons[0]?.reason).toContain(
			"names another package",
		);
	});

	it("records a missing host manifest once per process", async () => {
		vi.stubEnv("PI_PACKAGE_DIR", tmpProject());
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmpProject(), isProjectTrusted: true });

		await pi.emit("session_start", {}, ctx);

		expect(warningNotices(ctx)).toEqual([]);
		const rows = getDegradationSummary().filter(
			(entry) => entry.kind === "pi-host-version-unreadable",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.latestReasons[0]?.reason).toContain("not found");
	});

	it("records an unreadable host version once per process and warns nothing", async () => {
		const dir = tmpProject();
		fs.writeFileSync(path.join(dir, "package.json"), "{not json");
		vi.stubEnv("PI_PACKAGE_DIR", dir);
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmpProject(), isProjectTrusted: true });

		await pi.emit("session_start", {}, ctx);

		expect(warningNotices(ctx)).toEqual([]);
		const rows = getDegradationSummary().filter(
			(entry) => entry.kind === "pi-host-version-unreadable",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.latestReasons[0]?.reason).toContain("unreadable");

		resetDegradationLedger();
		const secondPi = createPiMock();
		extension(secondPi.asExtensionAPI());
		const secondCtx = makeCtx({ cwd: tmpProject(), isProjectTrusted: true });
		await secondPi.emit("session_start", {}, secondCtx);
		expect(
			getDegradationSummary().filter(
				(entry) => entry.kind === "pi-host-version-unreadable",
			),
		).toEqual([]);
	});
});
