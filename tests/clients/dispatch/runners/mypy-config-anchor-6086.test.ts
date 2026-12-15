/**
 * #6086: mypy runs in the directory of the config it is gated on, and the
 * package the file lives in still decides which mypy runs.
 *
 * Recurrence: the gate (`hasToolConfig("mypy", cwd)`) climbs to a repo-root
 * `[tool.mypy]` while the spawn ran at the nearest Python marker below it.
 * mypy 1.10 reads its config from the cwd only, so it read none and reported
 * the file clean (probe in the PR body). Moving the spawn must not move the
 * binary lookup: a package's own venv mypy is still the one that runs.
 *
 * Driven through the real runner, the real tool-cwd seam, the real trust seam
 * and the real command resolver; only the child process is doubled.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDispatchAvailabilityState } from "../../../../clients/dispatch/runners/utils/runner-helpers.js";
import { resetProjectLensConfigCache } from "../../../../clients/project-lens-config.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../../clients/project-trust.js";
import { resetWorkspaceTopology } from "../../../../clients/workspace-topology.js";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";

const { safeSpawnAsync, spawnCalls } = vi.hoisted(() => {
	const spawnCalls: Array<{
		cmd: string;
		args: readonly string[];
		cwd: string | undefined;
	}> = [];
	const safeSpawnAsync = vi.fn(
		async (
			cmd: string,
			args: readonly string[] = [],
			opts: { cwd?: string } = {},
		) => {
			spawnCalls.push({ cmd: String(cmd), args, cwd: opts.cwd });
			const fs = await import("node:fs");
			if (!fs.existsSync(cmd))
				return {
					error: new Error(`spawn ${cmd} ENOENT`),
					status: null,
					stdout: "",
					stderr: "",
					spawnFailure: { kind: "tool-not-found" },
				};
			if (args.length === 1 && args[0] === "--version")
				return { error: null, status: 0, stdout: "mypy 1.10.0\n", stderr: "" };
			return { error: null, status: 0, stdout: "", stderr: "" };
		},
	);
	return { safeSpawnAsync, spawnCalls };
});
vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));

const venvBin = (root: string) =>
	path.join(root, ".venv", process.platform === "win32" ? "Scripts" : "bin");

function write(file: string, content = ""): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	return file;
}

function plantMypy(dir: string): string {
	const file = path.join(
		venvBin(dir),
		process.platform === "win32" ? "mypy.exe" : "mypy",
	);
	write(file, "#!/bin/sh\n");
	fs.chmodSync(file, 0o755);
	// The venv's interpreter marks the directory as a Python environment.
	const python = path.join(
		venvBin(dir),
		process.platform === "win32" ? "python.exe" : "python",
	);
	write(python, "#!/bin/sh\n");
	fs.chmodSync(python, 0o755);
	return file;
}

describe("mypy runs at its config and keeps its package's binary (#6086)", () => {
	let pathEnv: ReturnType<typeof setupTestEnvironment>;
	let workspace: ReturnType<typeof setupTestEnvironment>;

	const runMypy = async (file: string, languageRoot: string) => {
		const runner = (
			await import("../../../../clients/dispatch/runners/mypy.js")
		).default;
		return runner.run(
			makeRunnerCtx(file, languageRoot, {
				kind: "python",
				projectRoot: workspace.tmpDir,
			}) as never,
		);
	};
	/** Runs of a mypy binary; its `--version` probes and other children are not runs. */
	const mypyRuns = () =>
		spawnCalls.filter(
			(call) =>
				/(^|[\\/])mypy(\.exe)?$/.test(call.cmd) &&
				!(call.args.length === 1 && call.args[0] === "--version"),
		);

	beforeEach(() => {
		pathEnv = setupTestEnvironment("pi-lens-6086-mypy-path-");
		workspace = setupTestEnvironment("pi-lens-6086-mypy-ws-");
		vi.stubEnv("PATH", pathEnv.tmpDir);
		setProjectTrustState("trusted");
		resetDispatchAvailabilityState();
		resetProjectLensConfigCache();
		resetWorkspaceTopology();
		spawnCalls.length = 0;
		safeSpawnAsync.mockClear();
	});
	afterEach(() => {
		pathEnv.cleanup();
		workspace.cleanup();
		resetProjectTrust();
		resetProjectLensConfigCache();
		resetWorkspaceTopology();
		resetDispatchAvailabilityState();
		vi.unstubAllEnvs();
	});

	it("spawns at the repo-root [tool.mypy] with the nested package's venv mypy", async () => {
		const root = workspace.tmpDir;
		write(path.join(root, "pyproject.toml"), "[tool.mypy]\nstrict = true\n");
		const pkg = path.join(root, "services", "api");
		write(path.join(pkg, "requirements.txt"));
		const mypy = plantMypy(pkg);
		const file = write(path.join(pkg, "app", "main.py"), "x = 1\n");

		const result = await runMypy(file, pkg);

		expect(result.status).toBe("succeeded");
		expect(mypyRuns().map(({ cmd, cwd }) => ({ cmd, cwd }))).toEqual([
			{ cmd: mypy, cwd: root },
		]);
	});

	it("stays in the package when the package holds its own mypy config", async () => {
		const root = workspace.tmpDir;
		write(path.join(root, "pyproject.toml"), "[tool.mypy]\nstrict = true\n");
		const pkg = path.join(root, "services", "api");
		write(path.join(pkg, "requirements.txt"));
		write(path.join(pkg, "mypy.ini"), "[mypy]\n");
		const mypy = plantMypy(pkg);
		const file = write(path.join(pkg, "app", "main.py"), "x = 1\n");

		const result = await runMypy(file, pkg);

		expect(result.status).toBe("succeeded");
		expect(mypyRuns().map(({ cmd, cwd }) => ({ cmd, cwd }))).toEqual([
			{ cmd: mypy, cwd: pkg },
		]);
	});

	it("skips as absent, without a run, when neither the package nor PATH holds mypy", async () => {
		const root = workspace.tmpDir;
		write(path.join(root, "pyproject.toml"), "[tool.mypy]\nstrict = true\n");
		const pkg = path.join(root, "services", "api");
		write(path.join(pkg, "requirements.txt"));
		const file = write(path.join(pkg, "app", "main.py"), "x = 1\n");

		const result = await runMypy(file, pkg);

		// The suite's install kill switch makes an absent opt-in tool read
		// `install-disabled`; a probe that ran a null command reads otherwise.
		expect(result).toMatchObject({
			status: "skipped",
			skipReason: "install-disabled",
		});
		expect(mypyRuns()).toEqual([]);
	});
});
