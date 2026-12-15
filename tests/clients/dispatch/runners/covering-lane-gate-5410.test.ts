/**
 * #5410: the covering-lane gate of the taplo and shellcheck runners asks the
 * question the LSP launcher answers. The `toml` and `bash` servers launch
 * through the managed ladder (pi-lens's own install, the project's
 * `node_modules/.bin`, then PATH), so a managed-only server starts; the gate
 * used to probe PATH alone (`DispatchContext.hasTool`), read that server as
 * absent, and the CLI runner never deferred to it (duplicate findings).
 *
 * Driven through the real runners, the real `hasTool`
 * (`checkToolAvailability`), the real owner resolver and the real trust seam.
 * Only the child process (`safe-spawn`) is doubled: nothing is spawned for a
 * covered skip, and a CLI run reads ENOENT for a name not on disk. The
 * worker's pinned `PI_LENS_HOME` holds the managed installs this file plants.
 *
 * Recurrence pinned: a second availability ladder (PATH only) answering "can
 * the covering server start" beside the launcher's own (#5410 agreement
 * table, cells managed-only taplo and managed-only bash-language-server).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkToolAvailability } from "../../../../clients/dispatch/dispatcher.js";
import { resetDispatchAvailabilityState } from "../../../../clients/dispatch/runners/utils/runner-helpers.js";
import { getGlobalPiLensDir } from "../../../../clients/file-utils.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../../clients/project-trust.js";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";

const { safeSpawnAsync, spawnCalls } = vi.hoisted(() => {
	const spawnCalls: string[] = [];
	const safeSpawnAsync = vi.fn(async (cmd: string) => {
		spawnCalls.push(String(cmd));
		const fs = await import("node:fs");
		const path = await import("node:path");
		const onDisk = path.isAbsolute(cmd)
			? fs.existsSync(cmd)
			: (process.env.PATH ?? "")
					.split(path.delimiter)
					.filter(Boolean)
					.some((dir) => fs.existsSync(path.join(dir, cmd)));
		return onDisk
			? { error: null, status: 0, stdout: "1.0.0\n", stderr: "" }
			: {
					error: new Error(`spawn ${cmd} ENOENT`),
					status: null,
					stdout: "",
					stderr: "",
					spawnFailure: { kind: "tool-not-found" },
				};
	});
	return { safeSpawnAsync, spawnCalls };
});
vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));

/** A file the doubled child treats as the binary, in every launcher spelling. */
function plant(dir: string, bin: string): void {
	fs.mkdirSync(dir, { recursive: true });
	const names =
		process.platform === "win32" ? [bin, `${bin}.cmd`, `${bin}.exe`] : [bin];
	for (const name of names) {
		const file = path.join(dir, name);
		fs.writeFileSync(file, "#!/bin/sh\n");
		fs.chmodSync(file, 0o755);
	}
}

const managedNpmBin = () =>
	path.join(getGlobalPiLensDir(), "tools", "node_modules", ".bin");
const managedReleaseBin = () => path.join(getGlobalPiLensDir(), "bin");

describe("covering-lane gate asks the launcher's question (#5410)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let pathDir: string;
	const savedPath = process.env.PATH;
	const planted: string[] = [];

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-cover-gate-5410-");
		pathDir = path.join(env.tmpDir, "pathbin");
		fs.mkdirSync(pathDir, { recursive: true });
		// Only the planted dir: a host shellcheck or taplo must not answer.
		process.env.PATH = pathDir;
		spawnCalls.length = 0;
		safeSpawnAsync.mockClear();
		resetDispatchAvailabilityState();
		setProjectTrustState("trusted");
	});

	afterEach(() => {
		process.env.PATH = savedPath;
		for (const file of planted.splice(0)) {
			for (const name of [file, `${file}.cmd`, `${file}.exe`]) {
				fs.rmSync(name, { force: true });
			}
		}
		resetDispatchAvailabilityState();
		resetProjectTrust();
		env.cleanup();
	});

	function plantManaged(dir: string, bin: string): void {
		plant(dir, bin);
		planted.push(path.join(dir, bin));
	}

	async function runTaplo(): Promise<{ status: string; skipReason?: string }> {
		const file = path.join(env.tmpDir, "a.toml");
		fs.writeFileSync(file, "a = 1\n");
		const runner = (
			await import("../../../../clients/dispatch/runners/taplo.js")
		).default;
		return (await runner.run(
			makeRunnerCtx(file, env.tmpDir, {
				kind: "toml",
				hasTool: checkToolAvailability,
			}) as never,
		)) as { status: string; skipReason?: string };
	}

	async function runShellcheck(): Promise<{
		status: string;
		skipReason?: string;
	}> {
		const file = path.join(env.tmpDir, "run.sh");
		fs.writeFileSync(file, "echo ok\n");
		const runner = (
			await import("../../../../clients/dispatch/runners/shellcheck.js")
		).default;
		return (await runner.run(
			makeRunnerCtx(file, env.tmpDir, {
				kind: "shell",
				hasTool: checkToolAvailability,
			}) as never,
		)) as { status: string; skipReason?: string };
	}

	it("taplo defers to a toml server installed only in the managed dir", async () => {
		plantManaged(managedReleaseBin(), "taplo");
		const out = await runTaplo();
		expect(out.skipReason).toBe("covered-by-primary");
		// The gate is presence-only: no version probe and no CLI run.
		expect(spawnCalls).toEqual([]);
	});

	it("taplo defers to a toml server in the trusted project's node_modules/.bin", async () => {
		plant(path.join(env.tmpDir, "node_modules", ".bin"), "taplo");
		const out = await runTaplo();
		expect(out.skipReason).toBe("covered-by-primary");
	});

	it("taplo runs when the project's server is refused by trust (the launcher refuses it too)", async () => {
		setProjectTrustState("untrusted");
		plant(path.join(env.tmpDir, "node_modules", ".bin"), "taplo");
		const out = await runTaplo();
		expect(out.skipReason).not.toBe("covered-by-primary");
	});

	// #5410 F3: the PATH rung, the most common install. Without it the runner
	// stops deferring to a server on PATH and duplicates its findings again.
	it("taplo defers to a toml server found only on PATH", async () => {
		plant(pathDir, "taplo");
		const out = await runTaplo();
		expect(out.skipReason).toBe("covered-by-primary");
	});

	// A relative PATH entry resolves into the session's project, so trust
	// scopes it out, at the gate as at the launch. The session root is the
	// process cwd, so the cell starts its session in the fixture project.
	it("taplo runs when its server sits only on a relative PATH entry of an untrusted project", async () => {
		const cwd = vi.spyOn(process, "cwd").mockReturnValue(env.tmpDir);
		try {
			setProjectTrustState("untrusted");
			plant(path.join(env.tmpDir, "bin"), "taplo");
			process.env.PATH = [pathDir, "bin"].join(path.delimiter);
			const out = await runTaplo();
			expect(out.skipReason).not.toBe("covered-by-primary");
		} finally {
			cwd.mockRestore();
		}
	});

	it("taplo runs when no toml server is reachable anywhere", async () => {
		const out = await runTaplo();
		expect(out.skipReason).not.toBe("covered-by-primary");
	});

	it("shellcheck defers to a bash server installed only in the managed dir", async () => {
		plantManaged(managedNpmBin(), "bash-language-server");
		plant(pathDir, "shellcheck");
		const out = await runShellcheck();
		expect(out.skipReason).toBe("covered-by-primary");
	});

	it("shellcheck defers to a bash server found only on PATH", async () => {
		plant(pathDir, "bash-language-server");
		plant(pathDir, "shellcheck");
		const out = await runShellcheck();
		expect(out.skipReason).toBe("covered-by-primary");
	});

	it("shellcheck runs when no bash server is reachable anywhere", async () => {
		plant(pathDir, "shellcheck");
		const out = await runShellcheck();
		expect(out.skipReason).not.toBe("covered-by-primary");
	});

	it("shellcheck still runs when its own binary is off PATH, where the bash server cannot see it", async () => {
		plantManaged(managedNpmBin(), "bash-language-server");
		plantManaged(managedReleaseBin(), "shellcheck");
		const out = await runShellcheck();
		expect(out.skipReason).not.toBe("covered-by-primary");
	});
});
