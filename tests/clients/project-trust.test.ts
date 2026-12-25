import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";

const { logExtension } = vi.hoisted(() => ({ logExtension: vi.fn() }));
import type { HostPorts } from "../../clients/host-ports.js";
import {
	type ProjectTrustState,
	adoptProjectTrustFromContext,
	adoptProjectTrustFromPorts,
	assertInstallAllowed,
	getProjectTrustGeneration,
	getProjectTrustState,
	isLspSpawnAllowedByTrust,
	isToolInstallAllowedByTrust,
	projectTrustDenialReason,
	readProjectTrustFromContext,
	resetProjectTrust,
	setProjectTrustState,
	withProjectTrustRefused,
} from "../../clients/project-trust.js";

vi.mock("../../clients/extension-log.js", () => ({ logExtension }));

afterEach(() => {
	resetProjectTrust();
	resetDegradationLedger();
	logExtension.mockClear();
});

describe("readProjectTrustFromContext (#1334 S5)", () => {
	it("maps the host boolean onto the three-valued state", () => {
		expect(readProjectTrustFromContext({ isProjectTrusted: () => true })).toBe(
			"trusted",
		);
		expect(readProjectTrustFromContext({ isProjectTrusted: () => false })).toBe(
			"untrusted",
		);
	});

	it("fails closed on a ctx without the required trust accessor", () => {
		expect(readProjectTrustFromContext({})).toBe("untrusted");
		expect(readProjectTrustFromContext(undefined)).toBe("untrusted");
		expect(readProjectTrustFromContext(null)).toBe("untrusted");
		expect(readProjectTrustFromContext({ isProjectTrusted: true })).toBe(
			"untrusted",
		);
	});

	it("fails closed on a throwing accessor but keeps non-boolean unknown", () => {
		expect(
			readProjectTrustFromContext({
				isProjectTrusted: () => {
					throw new Error("host blew up");
				},
			}),
		).toBe("untrusted");
		expect(
			readProjectTrustFromContext({ isProjectTrusted: () => undefined }),
		).toBe("unknown");
	});
});

// Recurrence: a subagent's answer replaced the one for the project the process
// works in, so an untrusted project's code ran (and the reverse).
describe("one answer, written by the primary activation", () => {
	const ports = (state: ProjectTrustState) =>
		({ trust: { isProjectTrusted: () => state } }) as HostPorts;

	it.each([
		["untrusted", "trusted", "untrusted"],
		["trusted", "untrusted", "untrusted"],
		["trusted", "trusted", "trusted"],
	] as const)(
		"a %s project with a second session that pi calls %s",
		(primary, second, own) => {
			adoptProjectTrustFromPorts(ports(primary), true);
			expect(adoptProjectTrustFromPorts(ports(second), false)).toBe(own);
			expect(getProjectTrustState()).toBe(primary);
		},
	);

	it("holds a refusal to the refused session's own work, across awaits", async () => {
		setProjectTrustState("trusted");
		const outside = getProjectTrustGeneration();
		let inside: unknown[] = [];
		await withProjectTrustRefused(async () => {
			await Promise.resolve();
			inside = [
				getProjectTrustState(),
				isToolInstallAllowedByTrust(),
				isLspSpawnAllowedByTrust(),
				getProjectTrustGeneration() === outside,
			];
		});
		expect(inside).toEqual(["untrusted", false, false, false]);
		expect(getProjectTrustState()).toBe("trusted");
		expect(getProjectTrustGeneration()).toBe(outside);
	});

	// pi evaluates the extension's modules again for each session it loads.
	it("is one answer for every copy of the module", async () => {
		setProjectTrustState("untrusted");
		vi.resetModules();
		const copy = await import("../../clients/project-trust.js");
		expect(copy.setProjectTrustState).not.toBe(setProjectTrustState);
		expect(copy.getProjectTrustState()).toBe("untrusted");
	});
});

describe("project-trust policy gates", () => {
	it("warns once per refusal context and resets the warning set on trust changes", () => {
		setProjectTrustState("untrusted");
		expect(assertInstallAllowed("test install")).toBe(false);
		expect(assertInstallAllowed("test install")).toBe(false);
		expect(getDegradationSummary()).toEqual([
			expect.objectContaining({ kind: "trust-refusal", count: 1 }),
		]);
		expect(
			logExtension.mock.calls.filter(([entry]) => entry.level === "warn"),
		).toHaveLength(1);

		setProjectTrustState("trusted");
		setProjectTrustState("untrusted");
		expect(assertInstallAllowed("test install")).toBe(false);
		expect(
			logExtension.mock.calls.filter(([entry]) => entry.level === "warn"),
		).toHaveLength(2);
	});

	it("keeps installs and legacy raw LSP spawns fail-open when nothing has been adopted", () => {
		expect(getProjectTrustState()).toBe("unknown");
		expect(isToolInstallAllowedByTrust()).toBe(true);
		expect(isLspSpawnAllowedByTrust()).toBe(true);
		expect(projectTrustDenialReason()).toBeUndefined();
	});

	it("blocks installs and LSP spawns only on an explicit host denial", () => {
		setProjectTrustState("trusted");
		expect(isToolInstallAllowedByTrust()).toBe(true);
		expect(isLspSpawnAllowedByTrust()).toBe(true);
		expect(projectTrustDenialReason()).toBeUndefined();

		setProjectTrustState("untrusted");
		expect(isToolInstallAllowedByTrust()).toBe(false);
		expect(isLspSpawnAllowedByTrust()).toBe(false);
		expect(projectTrustDenialReason()).toContain("not trusted");
	});

	it("adopts from a ctx and latches the result", () => {
		expect(
			adoptProjectTrustFromContext({ isProjectTrusted: () => false }),
		).toBe("untrusted");
		expect(getProjectTrustState()).toBe("untrusted");

		// A later session_start on a trusted cwd must lift the gate again.
		expect(adoptProjectTrustFromContext({ isProjectTrusted: () => true })).toBe(
			"trusted",
		);
		expect(isLspSpawnAllowedByTrust()).toBe(true);

		// A malformed ctx fails closed rather than carrying a sticky grant.
		expect(adoptProjectTrustFromContext({})).toBe("untrusted");
		expect(isToolInstallAllowedByTrust()).toBe(false);
		expect(isLspSpawnAllowedByTrust()).toBe(false);
	});
});
