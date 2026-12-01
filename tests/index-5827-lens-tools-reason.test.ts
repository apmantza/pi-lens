/**
 * #5827 r3: what `/lens-tools` shows for a tool whose install failed.
 *
 * RECURRENCES THIS FILE PREVENTS.
 * - The reason line was rendered with no test that read the command's own
 *   output: widening the 200-character cap in `index.ts` (to 200000) stayed
 *   green across the installer suites (verify r2, F5).
 * - `getAllToolStatuses` read `installAttempts`, which no session reset
 *   cleared, so `/lens-tools` in a NEW session showed the previous session's
 *   install failure as the current reason (Greptile, PRRT_kwDORt8rec697xWl).
 *   `getInstallAttempt` leaked the same way on master before the reason was
 *   rendered.
 *
 * The real installer runs (only the spawn layer is mocked, `PI_LENS_HOME` is a
 * temp dir) and the real `lens-tools` command handler renders its statuses.
 * "A new session" is `resetSessionScopedState`, the function
 * `handleSessionStart` calls to re-arm session-owned state; this file does not
 * prove the call site inside `handleSessionStart`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPiMock, makeCtx } from "./support/pi-mock.js";
import { pinFixtureHome } from "./clients/test-utils.js";
import { withEnv } from "./support/with-env.js";

const { safeSpawnAsync } = vi.hoisted(() => ({ safeSpawnAsync: vi.fn() }));

vi.mock("../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../clients/safe-spawn.js")>()),
	safeSpawnAsync,
	safeSpawn: vi.fn(() => ({ stdout: "", stderr: "", status: 1 })),
	resetSafeSpawnWindowsCommandCache: vi.fn(),
	isCommandAvailableAsync: vi.fn(async () => false),
}));

let piLensHome: string;
let fixtureHome: ReturnType<typeof pinFixtureHome>;
let restoreEnv: () => void;

/** A pip failure whose reason is longer than the 200-character TUI bound. */
const LONG_STDERR = `ERROR: Could not find a version that satisfies the requirement cmake-language-server ${"x".repeat(400)}`;

function failPip(stderr: string): void {
	safeSpawnAsync.mockImplementation(async (command: string) =>
		command === "pip3"
			? { stdout: "", stderr, status: 1 }
			: { stdout: "", stderr: "", status: 1, error: new Error("ENOENT") },
	);
}

/** Fresh modules so `TOOLS_DIR` follows `PI_LENS_HOME`; the command and the installer share one graph. */
async function loadLensTools() {
	vi.resetModules();
	const installer = await import("../clients/installer/index.js");
	const { resetSessionScopedState } =
		await import("../clients/runtime-session.js");
	const { default: piLens } = await import("../index.js");
	const pi = createPiMock();
	piLens(pi.asExtensionAPI());
	const ctx = makeCtx();
	return {
		installer,
		resetSessionScopedState,
		/** The "Missing" line `/lens-tools` printed for `toolName`, if any. */
		async missingLine(toolName: string): Promise<string | undefined> {
			ctx.notifications.length = 0;
			await pi.runCommand("lens-tools", "", ctx);
			const text = ctx.notifications.map((n) => n.message).join("\n");
			return text.split("\n").find((l) => l.startsWith(`  ✗ ${toolName} `));
		},
	};
}

beforeEach(() => {
	safeSpawnAsync.mockReset();
	piLensHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-tools-5827-"));
	// An empty home and PATH, so no host copy of the tool under test makes
	// `/lens-tools` list it as installed. The home sits outside PI_LENS_HOME.
	fixtureHome = pinFixtureHome("lens-tools-5827");
	restoreEnv = withEnv({
		PI_LENS_HOME: piLensHome,
		PATH: path.join(piLensHome, "empty-bin"),
		PI_LENS_DISABLE_TOOL_INSTALL: undefined,
	});
});

afterEach(() => {
	restoreEnv();
	fixtureHome.restore();
	fs.rmSync(piLensHome, { recursive: true, force: true });
});

describe("/lens-tools install-failure reason (#5827)", () => {
	it("renders the recorded reason cut to 200 characters", async () => {
		const lens = await loadLensTools();

		failPip(LONG_STDERR);
		expect(await lens.installer.ensureTool("cmake-language-server")).toBe(
			undefined,
		);
		const long = lens.installer.getInstallAttempt(
			"cmake-language-server",
		)?.reason;
		expect(long?.length).toBeGreaterThan(200);
		const line = await lens.missingLine("CMake Language Server");
		const rendered = line?.split(" — ")[1];
		expect(rendered?.length).toBe(198);
		expect(rendered?.endsWith("…")).toBe(true);
		expect(long?.startsWith(rendered?.slice(0, -1) ?? "?")).toBe(true);
	}, 60_000);

	it("shows no reason for a failure recorded in a previous session", async () => {
		const lens = await loadLensTools();
		failPip(LONG_STDERR);
		await lens.installer.ensureTool("cmake-language-server");
		expect(await lens.missingLine("CMake Language Server")).toContain(" — ");

		lens.resetSessionScopedState(piLensHome);

		const after = await lens.missingLine("CMake Language Server");
		expect(after).toBe("  ✗ CMake Language Server (pip)");
		expect(
			lens.installer.getInstallAttempt("cmake-language-server"),
		).toBeUndefined();
	}, 60_000);
});
