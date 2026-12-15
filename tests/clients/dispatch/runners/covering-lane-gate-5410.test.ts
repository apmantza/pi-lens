/**
 * #5410: the covering-lane gate of the taplo and shellcheck runners asks the
 * question the LSP launcher answers, from the server row's own launch plan
 * (`serverLaunchPlan`) at the server's root: the managed release binary, the
 * row's candidates (bash: the root's `node_modules/.bin`, then PATH; toml:
 * PATH only), then pi-lens's store. The gate used to probe PATH alone
 * (`DispatchContext.hasTool`), read a managed-only server as absent, and the
 * CLI runner never deferred to it (duplicate findings). Round 3 (CR1, CR2):
 * a gate with its own ladder (venv dirs, an ancestor walk, a project taplo)
 * read servers the launcher never starts, so the CLI was skipped for a
 * server that never ran (TOML findings lost wherever npm `@taplo/cli` is a
 * devDependency).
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
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkToolAvailability } from "../../../../clients/dispatch/dispatcher.js";
import { resetDispatchAvailabilityState } from "../../../../clients/dispatch/runners/utils/runner-helpers.js";
import { getGlobalPiLensDir } from "../../../../clients/file-utils.js";
import { isUnderDir } from "../../../../clients/path-utils.js";
import {
	initLSPConfig,
	resetLSPConfigStateForTests,
} from "../../../../clients/lsp/config.js";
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

/**
 * A file the doubled child treats as the binary, in every launcher spelling.
 * Its body exits 1 on `lsp`, as npm `@taplo/cli` does: the gate reads presence
 * from the launcher's candidates, and nothing here answers every argv (the r1
 * to r3 agreement cells read AGREE through a stub that did).
 */
function plant(dir: string, bin: string): void {
	fs.mkdirSync(dir, { recursive: true });
	const names =
		process.platform === "win32" ? [bin, `${bin}.cmd`, `${bin}.exe`] : [bin];
	for (const name of names) {
		const file = path.join(dir, name);
		fs.writeFileSync(file, '#!/bin/sh\n[ "$1" = lsp ] && exit 1\nexit 0\n');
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

	async function runShellcheck(dir = env.tmpDir): Promise<{
		status: string;
		skipReason?: string;
	}> {
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(dir, "run.sh");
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

	// V5-1: the registry refuses every builtin server in an untrusted project
	// before it launches, so a stored server never starts there. The gate
	// reads that refusal; it read the store alone, and TOML findings vanished.
	it("taplo runs in an untrusted project whose toml server sits only in the managed dir", async () => {
		setProjectTrustState("untrusted");
		plantManaged(managedReleaseBin(), "taplo");
		const out = await runTaplo();
		expect(out.skipReason).not.toBe("covered-by-primary");
	});

	// CR1: the project's taplo is npm `@taplo/cli`, which has no LSP. The toml
	// server never launches it, so the CLI keeps the file, as on master.
	it("taplo runs when the trusted project's only taplo is its node_modules/.bin CLI", async () => {
		plant(path.join(env.tmpDir, "node_modules", ".bin"), "taplo");
		const out = await runTaplo();
		expect(out.skipReason).not.toBe("covered-by-primary");
	});

	// CR2 (a): the launcher reads no venv.
	it("taplo runs when its only taplo sits in the project's .venv", async () => {
		plant(
			path.join(
				env.tmpDir,
				".venv",
				process.platform === "win32" ? "Scripts" : "bin",
			),
			"taplo",
		);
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

	// A config override's copy of the toml row launches its own command, not
	// the builtin's plan, so a taplo on PATH says nothing about that server.
	it("taplo runs when lsp.serverOverrides.toml.command replaces the toml server", async () => {
		plant(pathDir, "taplo");
		fs.writeFileSync(
			path.join(env.tmpDir, ".pi-lens.json"),
			JSON.stringify({
				lsp: { serverOverrides: { toml: { command: "my-toml-lsp" } } },
			}),
		);
		await initLSPConfig(env.tmpDir);
		try {
			const out = await runTaplo();
			expect(out.skipReason).not.toBe("covered-by-primary");
		} finally {
			resetLSPConfigStateForTests();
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

	it("shellcheck runs in an untrusted project whose bash server sits only in the managed dir", async () => {
		setProjectTrustState("untrusted");
		plantManaged(managedNpmBin(), "bash-language-server");
		plant(pathDir, "shellcheck");
		const out = await runShellcheck();
		expect(out.skipReason).not.toBe("covered-by-primary");
	});

	it("shellcheck defers to a bash server in the trusted root's node_modules/.bin", async () => {
		plant(
			path.join(env.tmpDir, "node_modules", ".bin"),
			"bash-language-server",
		);
		plant(pathDir, "shellcheck");
		const out = await runShellcheck();
		expect(out.skipReason).toBe("covered-by-primary");
	});

	// `unknown`, not `untrusted`: the registry admits the spawn under
	// `unknown`, so only the launcher's project-local refusal keeps it shut.
	it("shellcheck runs when the root's bash server is refused by trust (the launcher refuses it too)", async () => {
		setProjectTrustState("unknown");
		plant(
			path.join(env.tmpDir, "node_modules", ".bin"),
			"bash-language-server",
		);
		plant(pathDir, "shellcheck");
		const out = await runShellcheck();
		expect(out.skipReason).not.toBe("covered-by-primary");
	});

	// CR2 (b): a monorepo package (its own package.json) is the bash server's
	// root, and the launcher tries only that root's node_modules/.bin, so a
	// copy hoisted to the repository root never starts.
	it("shellcheck runs when the bash server is hoisted above the package that roots the server", async () => {
		plant(
			path.join(env.tmpDir, "node_modules", ".bin"),
			"bash-language-server",
		);
		plant(pathDir, "shellcheck");
		const pkg = path.join(env.tmpDir, "packages", "a");
		fs.mkdirSync(pkg, { recursive: true });
		fs.writeFileSync(path.join(pkg, "package.json"), "{}\n");
		const out = await runShellcheck(pkg);
		expect(out.skipReason).not.toBe("covered-by-primary");
	});

	it("shellcheck defers to a bash server found only on PATH", async () => {
		plant(pathDir, "bash-language-server");
		plant(pathDir, "shellcheck");
		const out = await runShellcheck();
		expect(out.skipReason).toBe("covered-by-primary");
	});

	// The registry gives a file in a host `pi-agent-*` staging dir no root, so
	// no server starts there, whatever is installed.
	it("shellcheck runs for a file the registry gives no server root", async () => {
		plant(pathDir, "bash-language-server");
		plant(pathDir, "shellcheck");
		// A `pi-agent-*` segment anywhere below the OS temp root is staging.
		expect(isUnderDir(env.tmpDir, os.tmpdir())).toBe(true);
		const out = await runShellcheck(path.join(env.tmpDir, "pi-agent-5410"));
		expect(out.skipReason).not.toBe("covered-by-primary");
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
