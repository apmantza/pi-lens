import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";

// #1877: inside a Maven/Gradle project the classpath-less javac fallback
// turns every non-JDK import into a blocking "package does not exist" false
// positive. The runner must skip when a build descriptor walks up from the
// file, and keep compiling standalone files with no descriptor.

const safeSpawn = vi.fn();
const safeSpawnAsync = vi.fn((...args: Parameters<typeof safeSpawn>) =>
	Promise.resolve(safeSpawn(...args)),
);

// The dispatch-context cells (#5631) import the dispatcher, which reads more of
// safe-spawn than javac does. Spreading the original keeps those names real.
vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawn,
	safeSpawnAsync,
}));

vi.mock(
	"../../../../clients/dispatch/runners/utils/runner-helpers.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../../clients/dispatch/runners/utils/runner-helpers.js")
		>()),
		createAvailabilityChecker: (command: string) => ({
			isAvailable: () => true,
			isAvailableAsync: async () => true,
			getCommand: () => command,
		}),
	}),
);

async function runJavac(filePath: string, cwd: string, projectRoot?: string) {
	const runner = (await import("../../../../clients/dispatch/runners/javac.js"))
		.default;
	return runner.run(
		makeRunnerCtx(filePath, cwd, { kind: "java", projectRoot }) as never,
	);
}

/**
 * Run javac on the context production builds for a file in a nested module
 * (`runPipeline`): `cwd` is the module's language root, `projectRoot` the
 * workspace (#5631).
 */
async function runJavacOnDispatchContext(
	filePath: string,
	languageRoot: string,
	workspace: string,
) {
	const { createDispatchContext } =
		await import("../../../../clients/dispatch/dispatcher.js");
	const { FactStore } =
		await import("../../../../clients/dispatch/fact-store.js");
	const runner = (await import("../../../../clients/dispatch/runners/javac.js"))
		.default;
	const ctx = createDispatchContext(
		filePath,
		languageRoot,
		{ getFlag: () => undefined } as never,
		new FactStore(),
		false,
		undefined,
		workspace,
	);
	return runner.run(ctx);
}

describe("javac build-descriptor gate (#1877)", () => {
	beforeEach(() => {
		vi.resetModules();
		safeSpawn.mockReset();
		safeSpawnAsync.mockReset();
		safeSpawnAsync.mockImplementation((...args: Parameters<typeof safeSpawn>) =>
			Promise.resolve(safeSpawn(...args)),
		);
		// If the gate fails open, javac reports a clean compile — any status
		// other than "skipped" then proves a spawn the gate should have
		// prevented.
		safeSpawn.mockReturnValue({
			error: null,
			status: 0,
			stdout: "",
			stderr: "",
		});
	});

	it("skips when a pom.xml sits above the file", async () => {
		const env = setupTestEnvironment("pi-lens-javac-gate-maven-");
		try {
			const filePath = path.join(env.tmpDir, "src", "main", "java", "App.java");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "class App {}\n");
			fs.writeFileSync(path.join(env.tmpDir, "pom.xml"), "<project />\n");

			const result = await runJavac(filePath, env.tmpDir);

			expect(result.status).toBe("skipped");
			expect(result.diagnostics).toEqual([]);
			expect(result.semantic).toBe("none");
			expect(safeSpawn).not.toHaveBeenCalled();
		} finally {
			env.cleanup();
		}
	});

	it("finds a descriptor below the dispatch cwd (multi-module walk starts at the file)", async () => {
		const env = setupTestEnvironment("pi-lens-javac-gate-gradle-");
		try {
			// The walk must start at the FILE's directory, not the cwd: the
			// module descriptor sits below the workspace root.
			const moduleDir = path.join(env.tmpDir, "module-a");
			const filePath = path.join(moduleDir, "src", "App.java");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "class App {}\n");
			fs.writeFileSync(path.join(moduleDir, "build.gradle.kts"), "// module\n");

			const result = await runJavac(filePath, env.tmpDir);

			expect(result.status).toBe("skipped");
			expect(result.diagnostics).toEqual([]);
			expect(safeSpawn).not.toHaveBeenCalled();
		} finally {
			env.cleanup();
		}
	});

	it("does not climb past the project root: a pom.xml above it is another project's (#5408)", async () => {
		// Recurrence: the Java descriptor walk was a policy-owned copy with its own
		// ceiling; it is the seam's `ceiling` option now, and this cell is the
		// production caller's contract for it.
		const env = setupTestEnvironment("pi-lens-javac-gate-ceiling-");
		try {
			const project = path.join(env.tmpDir, "work", "app");
			const filePath = path.join(project, "src", "App.java");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "class App {}\n");
			fs.writeFileSync(path.join(env.tmpDir, "pom.xml"), "<project />\n");

			const result = await runJavac(filePath, project, project);

			expect(result.status).not.toBe("skipped");
			expect(safeSpawn).toHaveBeenCalledTimes(1);
		} finally {
			env.cleanup();
		}
	});

	it("ignores a descriptor above the project when the project root does not contain cwd (#5631)", async () => {
		// Recurrence: #5631 F3. javac asked the config seam with
		// `ctx.projectRoot ?? ctx.cwd`, so a project root that did not contain the
		// file's cwd moved the ceiling out of the project, and a pom.xml above the
		// project marked it as a Maven project. The same question asked through
		// `configCeiling` stops at the cwd here.
		const env = setupTestEnvironment("pi-lens-javac-gate-noncontain-");
		try {
			const project = path.join(env.tmpDir, "work", "app");
			const filePath = path.join(project, "src", "App.java");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "class App {}\n");
			fs.writeFileSync(path.join(env.tmpDir, "pom.xml"), "<project />\n");
			const elsewhere = path.join(env.tmpDir, "elsewhere");
			fs.mkdirSync(elsewhere, { recursive: true });

			const result = await runJavac(filePath, project, elsewhere);

			expect(result.status).not.toBe("skipped");
			expect(safeSpawn).toHaveBeenCalledTimes(1);
		} finally {
			env.cleanup();
		}
	});

	it("skips a descriptor at cwd when the project root sits below cwd (#5631)", async () => {
		// Recurrence: #5631 F3, the other direction of the non-containing pair.
		// The project root `src` lies below cwd `workspace` and does not contain
		// it, so the shared ceiling stays at cwd and the pom.xml there marks a
		// Maven project. The pre-fix javac expression (`projectRoot ?? cwd`) stops
		// at `src`, misses the pom and spawns javac. The disjoint cell above pins
		// the opposite direction.
		const env = setupTestEnvironment("pi-lens-javac-gate-belowcwd-");
		try {
			const filePath = path.join(env.tmpDir, "src", "App.java");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "class App {}\n");
			fs.writeFileSync(path.join(env.tmpDir, "pom.xml"), "<project />\n");

			const result = await runJavac(
				filePath,
				env.tmpDir,
				path.join(env.tmpDir, "src"),
			);

			expect(result.status).toBe("skipped");
			expect(result.diagnostics).toEqual([]);
			expect(safeSpawn).not.toHaveBeenCalled();
		} finally {
			env.cleanup();
		}
	});

	it("skips an Eclipse module under a Maven workspace on the dispatch context (#5631)", async () => {
		// Recurrence: #5631 F3 on the production shape. `runPipeline` hands javac
		// `cwd` = the module's language root (its `.classpath`) and `projectRoot` =
		// the workspace, whose pom.xml marks the Maven project. A ceiling of
		// `ctx.cwd` (the module) stops the walk below the pom and runs javac on a
		// Maven project. This cell reds under that mutation.
		const env = setupTestEnvironment("pi-lens-javac-gate-eclipse-");
		try {
			const workspace = env.tmpDir;
			const moduleDir = path.join(workspace, "module");
			const filePath = path.join(moduleDir, "src", "App.java");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "class App {}\n");
			fs.writeFileSync(path.join(moduleDir, ".classpath"), "<classpath />\n");
			fs.writeFileSync(path.join(workspace, "pom.xml"), "<project />\n");

			const result = await runJavacOnDispatchContext(
				filePath,
				moduleDir,
				workspace,
			);

			expect(result.status).toBe("skipped");
			expect(result.diagnostics).toEqual([]);
			expect(safeSpawn).not.toHaveBeenCalled();
		} finally {
			env.cleanup();
		}
	});

	it("still compiles standalone files with no build descriptor", async () => {
		const env = setupTestEnvironment("pi-lens-javac-gate-standalone-");
		try {
			const filePath = path.join(env.tmpDir, "App.java");
			fs.writeFileSync(filePath, "class App {}\n");
			safeSpawn.mockReturnValue({
				error: null,
				status: 1,
				stdout: "",
				stderr: `${filePath}:3: error: cannot find symbol`,
			});

			const result = await runJavac(filePath, env.tmpDir);

			expect(safeSpawn).toHaveBeenCalledTimes(1);
			expect(result.status).toBe("failed");
			expect(result.semantic).toBe("warning");
			expect(result.diagnostics[0]?.tool).toBe("javac");
			expect(result.diagnostics[0]?.semantic).toBe("warning");
			expect(result.diagnostics[0]?.line).toBe(3);
		} finally {
			env.cleanup();
		}
	});
});

// #6584: javac writes class files beside the source unless `-d` names another
// folder. The check must leave the project as it found it.
describe("javac output folder (#6584)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let filePath: string;
	let parent: string;
	const clean = { error: null, status: 0, stdout: "", stderr: "" };
	const outputDirOf = (call: unknown[]) => {
		const args = call[1] as string[];
		return args[args.indexOf("-d") + 1] as string;
	};

	beforeEach(() => {
		vi.resetModules();
		safeSpawn.mockReset();
		safeSpawnAsync.mockReset();
		env = setupTestEnvironment("pi-lens-javac-outdir-");
		parent = path.join(env.tmpDir, "scratch");
		fs.mkdirSync(parent);
		const project = path.join(env.tmpDir, "project");
		fs.mkdirSync(project);
		filePath = path.join(project, "App.java");
		fs.writeFileSync(filePath, "class App {}\n");
		vi.stubEnv("PI_LENS_TEST_SCANNER_TMPDIR", parent);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		env.cleanup();
	});

	it("gives each run its own folder outside the project and removes it", async () => {
		const seen: { dir: string; existed: boolean }[] = [];
		safeSpawnAsync.mockImplementation(async (...args: unknown[]) => {
			const dir = outputDirOf(args);
			seen.push({ dir, existed: fs.existsSync(dir) });
			return clean;
		});

		const project = path.dirname(filePath);
		await Promise.all([
			runJavac(filePath, project),
			runJavac(filePath, project),
		]);

		expect(seen.map((run) => run.existed)).toEqual([true, true]);
		expect(seen[0]?.dir).not.toBe(seen[1]?.dir);
		expect(seen.map((run) => path.dirname(run.dir))).toEqual([parent, parent]);
		expect(fs.readdirSync(parent)).toEqual([]);
		expect(fs.readdirSync(project)).toEqual(["App.java"]);
	});

	it.each([
		[
			"a timed-out compile",
			() =>
				Promise.resolve({
					error: new Error("timed out"),
					status: null,
					signal: "SIGTERM",
					stdout: "",
					stderr: "",
				}),
		],
		["a spawn that rejects", () => Promise.reject(new Error("aborted"))],
	])("removes the folder, with its class files, after %s", async (_n, end) => {
		let outputDir = "";
		safeSpawnAsync.mockImplementation((...args: unknown[]) => {
			outputDir = outputDirOf(args);
			if (path.dirname(outputDir) === parent)
				fs.writeFileSync(path.join(outputDir, "App.class"), "x");
			return end();
		});

		await runJavac(filePath, path.dirname(filePath)).catch(() => undefined);

		expect(path.dirname(outputDir)).toBe(parent);
		expect(fs.readdirSync(parent)).toEqual([]);
	});

	it("reads as not run, never clean, when no folder can be created", async () => {
		vi.stubEnv("PI_LENS_TEST_SCANNER_TMPDIR", path.join(parent, "absent"));
		safeSpawnAsync.mockResolvedValue(clean);
		const { getDegradationSummary, resetDegradationLedger } =
			await import("../../../../clients/degradation-ledger.js");
		resetDegradationLedger();

		const result = await runJavac(filePath, path.dirname(filePath));

		expect(result.status).toBe("skipped");
		expect(result.skipFault).toBe("did-not-run");
		expect(safeSpawnAsync).not.toHaveBeenCalled();
		const recorded = JSON.stringify(getDegradationSummary());
		expect(recorded).toContain("no output folder: ENOENT");
	});

	// Root ignores directory permissions, and Windows has no such mode.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"keeps the verdict and records the folder it could not remove",
		async () => {
			safeSpawnAsync.mockImplementation(async (...args: unknown[]) => {
				fs.writeFileSync(path.join(outputDirOf(args), "App.class"), "x");
				fs.chmodSync(parent, 0o500);
				return {
					error: null,
					status: 1,
					stdout: "",
					stderr: `${filePath}:1: error: cannot find symbol`,
				};
			});
			const latency = await import("../../../../clients/latency-logger.js");
			const logged = vi.spyOn(latency, "logLatency");
			try {
				const result = await runJavac(filePath, path.dirname(filePath));

				expect(result.status).toBe("failed");
				expect(result.diagnostics[0]?.line).toBe(1);
				expect(logged).toHaveBeenCalledWith(
					expect.objectContaining({ phase: "javac_scratch_leak" }),
				);
			} finally {
				fs.chmodSync(parent, 0o700);
				logged.mockRestore();
			}
		},
	);
});
