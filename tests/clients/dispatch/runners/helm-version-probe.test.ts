/**
 * helm availability probe against helm 4's real CLI contract (#4453).
 *
 * helm 4.3.0 has no `--version` flag: `helm --version` prints
 * `Error: unknown flag: --version` and exits 1 (probed with the real binary,
 * as was `helm version --short` -> `v4.3.0+gbec5b06`, exit 0). The helm-lint
 * and helm-render availability checkers probed with the default `--version`,
 * read the rejection as `non-installable`, and the runners never ran against any
 * real helm 4. Their own tests mocked the checker whole, so none exercised the
 * probe argv.
 *
 * Only the process boundary is replaced: `safeSpawnAsync` answers like helm 4.3.0
 * does. The availability checker, the resolver, and both runners are real.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { withPlatform } from "../../../support/platform-stub.js";
import { withEnv } from "../../../support/with-env.js";

const { safeSpawnAsync, fakeWindowsFiles } = vi.hoisted(() => ({
	safeSpawnAsync: vi.fn(),
	fakeWindowsFiles: new Set<string>(),
}));

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));

// The Windows resolver stats win32 paths with the host filesystem API, which
// no POSIX fixture directory can satisfy; these names answer as real files so
// the PATHEXT walk runs on every lane (shape 35).
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		statSync: ((candidate: unknown, options?: unknown) => {
			const key = String(candidate);
			if (fakeWindowsFiles.has(key)) {
				return { isFile: () => true, size: 4 };
			}
			return actual.statSync(candidate as never, options as never);
		}) as typeof actual.statSync,
	};
});

// The simulated win32 lookup hands the trust judge `\\home\\x`, which a POSIX
// host reads as a relative name inside the project. Only that spelling is
// translated back; the judge, the trust filter and the resolver are real.
vi.mock("../../../../clients/session-repository.js", async (importOriginal) => {
	const actual =
		await importOriginal<
			typeof import("../../../../clients/session-repository.js")
		>();
	const hostSpelling = (target: string) =>
		path.sep === "/" && target.startsWith("\\")
			? target.replaceAll("\\", "/")
			: target;
	return {
		...actual,
		sessionRepositoryJudge: () => {
			const judge = actual.sessionRepositoryJudge();
			return (target: string) => judge(hostSpelling(target));
		},
		isSessionRepositoryPath: (target: string) =>
			actual.isSessionRepositoryPath(hostSpelling(target)),
		isUntrustedProjectPath: (target: string) =>
			actual.isUntrustedProjectPath(hostSpelling(target)),
	};
});

const fixtures = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"..",
	"fixtures",
);

/**
 * spotbugs 4.10.2's answers (probed with a real JRE 21): `--version` throws
 * `IllegalArgumentException: Unknown option: --version` and exits 1; `-version`
 * prints `4.10.2`.
 */
function spotbugs4(args: string[]) {
	return args.length === 1 && args[0] === "-version"
		? { error: null, status: 0, stdout: "4.10.2\n", stderr: "" }
		: {
				error: null,
				status: 1,
				stdout: "",
				stderr: `java.lang.IllegalArgumentException: Unknown option: ${args[0]}\n`,
			};
}

/** helm 4.3.0's answers, byte for byte, for the three invocations the runners make. */
function helm4(args: string[]) {
	if (args.length === 1 && args[0] === "--version")
		return {
			error: null,
			status: 1,
			stdout: "",
			stderr: "Error: unknown flag: --version\n",
		};
	if (args[0] === "version" && args[1] === "--short")
		return { error: null, status: 0, stdout: "v4.3.0+gbec5b06\n", stderr: "" };
	return { error: null, status: 0, stdout: "", stderr: "" };
}

let workspace: string;
let originalPath: string | undefined;

beforeEach(async () => {
	vi.resetModules();
	workspace = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-helm-probe-")),
	);
	// The checker looks the command up on disk before it spawns anything; the
	// stand-in is never executed because the spawn is mocked.
	const bin = path.join(workspace, "bin");
	fs.mkdirSync(bin);
	const stub = path.join(
		bin,
		process.platform === "win32" ? "helm.exe" : "helm",
	);
	fs.writeFileSync(stub, "#!/bin/sh\nexit 0\n");
	fs.chmodSync(stub, 0o755);
	originalPath = process.env.PATH;
	process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
	safeSpawnAsync.mockReset();
	safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) =>
		helm4(args),
	);
	const { resetProjectLensConfigCache } =
		await import("../../../../clients/project-lens-config.js");
	resetProjectLensConfigCache();
});

afterEach(() => {
	process.env.PATH = originalPath;
	fakeWindowsFiles.clear();
	fs.rmSync(workspace, { recursive: true, force: true });
});

describe("helm availability probe", () => {
	it("helm-lint runs against a helm that rejects --version", async () => {
		const chart = path.join(workspace, "chart");
		fs.cpSync(path.join(fixtures, "tool-smoke", "helm"), chart, {
			recursive: true,
		});
		const runner = (
			await import("../../../../clients/dispatch/runners/helm-lint.js")
		).default;

		const result = await runner.run(
			makeRunnerCtx(path.join(chart, "templates", "bad.yaml"), workspace, {
				kind: "yaml",
				projectRoot: workspace,
			}),
		);

		expect(result.failureKind).not.toBe("unavailable");
		const subcommands = safeSpawnAsync.mock.calls.map(
			(call) => (call[1] as string[])[0],
		);
		expect(subcommands).toContain("lint");
	});

	it("helm-render runs against a helm that rejects --version", async () => {
		const chart = path.join(workspace, "chart");
		fs.cpSync(path.join(fixtures, "helm-render", "valid-chart"), chart, {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(workspace, ".pi-lens.json"),
			JSON.stringify({ helm: { renderValidation: { enabled: true } } }),
		);
		const { resetProjectLensConfigCache } =
			await import("../../../../clients/project-lens-config.js");
		resetProjectLensConfigCache();
		const { setProjectTrustState } =
			await import("../../../../clients/project-trust.js");
		setProjectTrustState("trusted");
		const runner = (
			await import("../../../../clients/dispatch/runners/helm-render.js")
		).default;

		const result = await runner.run(
			makeRunnerCtx(path.join(chart, "values.yaml"), workspace, {
				kind: "yaml",
				projectRoot: workspace,
			}),
		);

		expect(result.failureKind).not.toBe("unavailable");
		const subcommands = safeSpawnAsync.mock.calls.map(
			(call) => (call[1] as string[])[0],
		);
		expect(subcommands).toContain("template");
	});

	// The installer verifies a managed binary by spawning the registry row's own
	// `checkArgs` (clients/installer/index.ts verifyToolBinary). A row whose probe
	// the tool rejects turns every good install into "installed but does not run".
	it("verifies a bare Windows PATH command at the executable PATH names (#6670)", async () => {
		const restorePlatform = withEnv({ PI_LENS_TEST_PLATFORM: "win32" });
		const { setProjectTrustState } =
			await import("../../../../clients/project-trust.js");
		setProjectTrustState("trusted");
		const dir = "C:\\pi-lens-helm-exe";
		const exe = path.win32.join(dir, "helm.exe");
		fakeWindowsFiles.add(exe);
		safeSpawnAsync.mockReset();
		safeSpawnAsync.mockResolvedValue({
			error: null,
			status: 0,
			stdout: "v4.3.0",
			stderr: "",
		});
		try {
			const restorePath = withEnv({ PATH: dir, PATHEXT: ".EXE" });
			try {
				const { verifyToolBinary } =
					await import("../../../../clients/installer/index.js");
				expect(
					await verifyToolBinary("helm", undefined, undefined, 5000, [
						"version",
						"--short",
					]),
				).toBe(true);
				expect(safeSpawnAsync.mock.calls[0]?.[0]).toBe(exe);
			} finally {
				restorePath();
			}
		} finally {
			restorePlatform();
		}
	});

	it.each([
		[".CMD;.EXE helm.cmd works", ".CMD;.EXE", "helm.cmd", "helm.cmd", true],
		[".CMD;.EXE helm.exe works", ".CMD;.EXE", "helm.exe", "helm.cmd", false],
		[".EXE;.CMD helm.exe works", ".EXE;.CMD", "helm.exe", "helm.exe", true],
		[".EXE;.CMD helm.cmd works", ".EXE;.CMD", "helm.cmd", "helm.exe", false],
	] as const)(
		"resolves and probes the Windows launcher PATHEXT picks: %s (#6670)",
		async (label, pathext, workingName, expectedName, verdict) => {
			const restorePlatform = withEnv({ PI_LENS_TEST_PLATFORM: "win32" });
			const { setProjectTrustState } =
				await import("../../../../clients/project-trust.js");
			setProjectTrustState("trusted");
			const dir = "C:\\pi-lens-helm-pathext";
			const cmd = path.win32.join(dir, "helm.cmd");
			const exe = path.win32.join(dir, "helm.exe");
			const working = path.win32.join(dir, workingName);
			const expected = path.win32.join(dir, expectedName);
			fakeWindowsFiles.add(cmd);
			fakeWindowsFiles.add(exe);
			try {
				const { verifyToolBinary } =
					await import("../../../../clients/installer/index.js");
				safeSpawnAsync.mockReset();
				safeSpawnAsync.mockImplementation(async (command: string) =>
					command === working
						? { error: null, status: 0, stdout: "v4.3.0", stderr: "" }
						: { error: null, status: 1, stdout: "", stderr: "rejected" },
				);
				const restorePath = withEnv({ PATH: dir, PATHEXT: pathext });
				try {
					expect(
						await verifyToolBinary("helm", undefined, undefined, 5000, [
							"version",
							"--short",
						]),
						label,
					).toBe(verdict);
					expect(safeSpawnAsync.mock.calls[0]?.[0], label).toBe(expected);
				} finally {
					restorePath();
				}
			} finally {
				restorePlatform();
			}
		},
	);

	it("start-checks a Windows .com launcher as itself, not with .cmd appended (#6670)", async () => {
		const restorePlatform = withEnv({ PI_LENS_TEST_PLATFORM: "win32" });
		const com = "C:\\pi-lens-tools\\helm.com";
		safeSpawnAsync.mockReset();
		safeSpawnAsync.mockResolvedValue({
			error: null,
			status: 1,
			stdout: "",
			stderr: "broken",
		});
		try {
			const { verifyToolBinary } =
				await import("../../../../clients/installer/index.js");
			const transient = vi.fn();
			expect(await verifyToolBinary(com, undefined, transient, 5000)).toBe(
				false,
			);
			expect(safeSpawnAsync.mock.calls[0]?.[0]).toBe(com);
			expect(transient).not.toHaveBeenCalled();
		} finally {
			restorePlatform();
		}
	});

	it("never resolves a bare Windows name to an extensionless shim (#6670)", async () => {
		const { setProjectTrustState } =
			await import("../../../../clients/project-trust.js");
		setProjectTrustState("trusted");
		const cases = [
			["extensionless only", ["helm"], null],
			["extensionless beside helm.exe", ["helm", "helm.exe"], "helm.exe"],
			["extensionless beside helm.cmd", ["helm", "helm.cmd"], "helm.cmd"],
			[
				"extensionless beside helm.exe and helm.cmd",
				["helm", "helm.exe", "helm.cmd"],
				"helm.exe",
			],
		] as const;
		const root = "C:\\pi-lens-helm-shim";
		const pathext = ".COM;.EXE;.BAT;.CMD";
		for (const [label, files, expected] of cases) {
			const dir = path.win32.join(root, label.replace(/[^a-z0-9]+/gi, "-"));
			for (const name of files)
				fakeWindowsFiles.add(path.win32.join(dir, name));
			const restorePath = withEnv({ PATH: dir, PATHEXT: pathext });
			try {
				const { findCommandOnPath } =
					await import("../../../../clients/command-path.js");
				expect(findCommandOnPath("helm", true), label).toBe(
					expected === null ? null : path.win32.join(dir, expected),
				);
			} finally {
				restorePath();
			}
		}
		// The shim earlier on PATH must not hide an executable in a later dir.
		const shimDir = path.win32.join(root, "shim-dir");
		const exeDir = path.win32.join(root, "exe-dir");
		const cmdDir = path.win32.join(root, "cmd-dir");
		for (const candidate of [
			path.win32.join(shimDir, "helm"),
			path.win32.join(exeDir, "helm.exe"),
			path.win32.join(cmdDir, "helm.cmd"),
		])
			fakeWindowsFiles.add(candidate);
		const { findCommandOnPath } =
			await import("../../../../clients/command-path.js");
		for (const [realDir, expected] of [
			[exeDir, "helm.exe"],
			[cmdDir, "helm.cmd"],
		] as const) {
			const restorePath = withEnv({
				PATH: `${shimDir};${realDir}`,
				PATHEXT: pathext,
			});
			try {
				expect(findCommandOnPath("helm", true)).toBe(
					path.win32.join(realDir, expected),
				);
			} finally {
				restorePath();
			}
		}
		const restorePath = withEnv({ PATH: exeDir, PATHEXT: pathext });
		try {
			expect(findCommandOnPath("helm.exe", true)).toBe(
				path.win32.join(exeDir, "helm.exe"),
			);
		} finally {
			restorePath();
		}
	});

	it("finds a bare Windows name whose only executable is a .com, as safe-spawn does (#6670)", async () => {
		const { setProjectTrustState } =
			await import("../../../../clients/project-trust.js");
		setProjectTrustState("trusted");
		const dir = "C:\\pi-lens-helm-com";
		const com = path.win32.join(dir, "helm.com");
		// An extensionless companion must not shadow the runnable .com.
		fakeWindowsFiles.add(path.win32.join(dir, "helm"));
		fakeWindowsFiles.add(com);
		const restorePath = withEnv({
			PATH: dir,
			PATHEXT: ".COM;.EXE;.BAT;.CMD",
		});
		try {
			const { findCommandOnPath } =
				await import("../../../../clients/command-path.js");
			expect(findCommandOnPath("helm", true)).toBe(com);
			expect(findCommandOnPath("helm.com", true)).toBe(com);
		} finally {
			restorePath();
		}
	});

	it("finds the machine's Windows tool behind an untrusted project's copy (#6670)", async () => {
		const { setProjectTrustState } =
			await import("../../../../clients/project-trust.js");
		const { findCommandOnPath } =
			await import("../../../../clients/command-path.js");
		const machine = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-machine-"));
		const project = path.join(workspace, "tools");
		fs.mkdirSync(project);
		const exeIn = (dir: string) =>
			path.win32.join(path.win32.normalize(dir), "helm.exe");
		fakeWindowsFiles.add(exeIn(project));
		fakeWindowsFiles.add(exeIn(machine));
		// The trust filter splits PATH with the host's delimiter, the Windows
		// resolver with `;`: on POSIX this separator ends the first entry for both.
		const separator = path.delimiter === ";" ? ";" : ";:";
		const restoreEnv = withEnv({
			PATH: [project, machine].join(separator),
			PATHEXT: ".EXE",
		});
		const previousCwd = process.cwd();
		process.chdir(workspace);
		try {
			setProjectTrustState("untrusted");
			expect(withPlatform("win32", () => findCommandOnPath("helm", true))).toBe(
				exeIn(machine),
			);
			setProjectTrustState("trusted");
			expect(withPlatform("win32", () => findCommandOnPath("helm", true))).toBe(
				exeIn(project),
			);
		} finally {
			setProjectTrustState("trusted");
			process.chdir(previousCwd);
			restoreEnv();
			fs.rmSync(machine, { recursive: true, force: true });
		}
	});

	it("the installer's helm and spotbugs rows probe with an argv their tool accepts", async () => {
		const { TOOLS, verifyToolBinary } =
			await import("../../../../clients/installer/index.js");
		const binary = path.join(workspace, "bin", "helm");
		for (const [id, answer] of [
			["helm", helm4],
			["spotbugs", spotbugs4],
		] as const) {
			const row = TOOLS.find((tool) => tool.id === id);
			expect(row, id).toBeDefined();
			safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) =>
				answer(args),
			);
			expect(
				await verifyToolBinary(
					binary,
					undefined,
					undefined,
					10000,
					row?.checkArgs,
				),
				`${id} checkArgs ${JSON.stringify(row?.checkArgs)}`,
			).toBe(true);
		}
	});
});
