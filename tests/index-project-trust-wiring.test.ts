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
	it("delivers one version-naming warning through the host notify seam", async () => {
		vi.resetModules();
		vi.doMock("@earendil-works/pi-coding-agent", () => ({
			VERSION: "1.4.9",
		}));
		try {
			const { default: freshExtension } = await import("../index.js");
			const pi = createPiMock();
			freshExtension(pi.asExtensionAPI());
			await new Promise<void>((resolve) => setImmediate(resolve));
			const ctx = makeCtx({ cwd: tmpProject(), isProjectTrusted: true });

			await pi.emit("session_start", {}, ctx);

			expect(
				ctx.notifications.filter(
					(n) =>
						n.type === "warning" &&
						n.message.includes("1.5.0") &&
						n.message.includes("1.4.9"),
				),
			).toHaveLength(1);
		} finally {
			vi.doUnmock("@earendil-works/pi-coding-agent");
			vi.resetModules();
		}
	});
});
