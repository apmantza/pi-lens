/**
 * #5417: a fixer that rewrites the file and then exits nonzero was recorded as
 * "no change". `detectFileChangedAfterCommand` returned 0 for an exit code
 * missing from the caller's ignore list WITHOUT comparing bytes, so rubocop
 * (`-a` exits 1 while offenses remain) and sqlfluff, which pass no list, lost
 * the file's `fixedThisTurn`, `changedFiles` and `needsContentRefresh` while
 * ktlint (ignore `[1]`) kept them for the same bytes and the same exit code.
 *
 * Driven through the production entry (`runAutofix`, the real policy, the real
 * resolver, the real before/after compare). Only `safeSpawnAsync`, the child
 * process boundary, is a double: it rewrites the file the way the fixer does.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTestEnvironment } from "./test-utils.js";

const { safeSpawnAsync } = vi.hoisted(() => ({ safeSpawnAsync: vi.fn() }));
vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	safeSpawnAsync,
}));

import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { runAutofix, runPipeline } from "../../clients/pipeline.js";
import { RuffClient } from "../../clients/ruff-client.js";
import { BiomeClient } from "../../clients/biome-client.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { autofixFailure } from "../../clients/file-utils.js";
import { handleAgentEnd } from "../../clients/runtime-agent-end.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import type { SpawnResult } from "../../clients/safe-spawn.js";

// `status` is an exit code missing from the caller's ignore list before the
// fix: rubocop passed `[1]` and sqlfluff nothing, so rubocop/1 already held.
const ROWS = [
	{
		tool: "rubocop",
		status: 2,
		file: "app.rb",
		config: ".rubocop.yml",
		before: "puts 'x'\n",
		after: 'puts "x"\n',
	},
	{
		tool: "rubocop",
		status: 1,
		file: "app.rb",
		config: ".rubocop.yml",
		before: "puts 'x'\n",
		after: 'puts "x"\n',
	},
	{
		tool: "sqlfluff",
		status: 1,
		file: "q.sql",
		config: ".sqlfluff",
		before: "select 1\n",
		after: "SELECT 1\n",
	},
	{
		tool: "sqlfluff",
		status: 255,
		file: "q.sql",
		config: ".sqlfluff",
		before: "select 1\n",
		after: "SELECT 1\n",
	},
] as const;

// The sqlfluff PATH double below is a POSIX executable file.
const RUNNABLE_ROWS = ROWS.filter(
	(row) => !(row.tool === "sqlfluff" && process.platform === "win32"),
);

function deps() {
	return {
		biomeClient: {
			isSupportedFile: () => false,
			ensureAvailable: async () => false,
		},
		ruffClient: {
			isPythonFile: () => false,
			ensureAvailable: async () => false,
		},
		fixedThisTurn: new Set<string>(),
	};
}

describe("a fixer that rewrites then exits nonzero is recorded as changed (#5417)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;

	beforeEach(() => {
		setProjectTrustState("trusted");
		safeSpawnAsync.mockReset();
		env = setupTestEnvironment("pi-lens-autofix-exit-5417-");
	});
	afterEach(() => {
		resetProjectTrust();
		vi.unstubAllEnvs();
		env.cleanup();
	});

	function project(row: (typeof ROWS)[number]): string {
		if (row.tool === "sqlfluff") {
			// The resolver walks PATH before it probes; a file by the tool's name
			// keeps it off the installer, and the spawn double answers the probe.
			const bin = path.join(env.tmpDir, "bin");
			fs.mkdirSync(bin);
			fs.writeFileSync(path.join(bin, "sqlfluff"), "#!/bin/sh\n", {
				mode: 0o755,
			});
			vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
		}
		fs.writeFileSync(
			path.join(env.tmpDir, row.config),
			row.tool === "sqlfluff" ? "[sqlfluff]\ndialect = ansi\n" : "{}\n",
		);
		const filePath = path.join(env.tmpDir, row.file);
		fs.writeFileSync(filePath, row.before);
		return filePath;
	}

	/** The fixer: a call naming the file rewrites it and exits `status`. */
	function fixerExiting(filePath: string, to: string, status: number) {
		safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) => {
			// Only the fixer call names the file; probes (`--version`, the
			// python user-base lookup) answer without touching it.
			if (!args.includes(filePath)) {
				return { error: null, status: 0, stdout: "1.0.0", stderr: "" };
			}
			fs.writeFileSync(filePath, to);
			return { error: null, status, stdout: "", stderr: "" };
		});
	}

	it.each(RUNNABLE_ROWS)(
		"$tool: the rewritten file is recorded when the fixer exits $status",
		async (row) => {
			const filePath = project(row);
			fixerExiting(filePath, row.after, row.status);
			const fixedThisTurn = new Set<string>();

			const result = await runAutofix(
				filePath,
				env.tmpDir,
				() => undefined,
				() => {},
				{ ...deps(), fixedThisTurn } as never,
			);

			expect(result.attemptedTools).toContain(row.tool);
			expect(fs.readFileSync(filePath, "utf8")).toBe(row.after);
			// #6741: without the flag rubocop corrects a file its config excludes.
			if (row.tool === "rubocop") {
				expect(
					safeSpawnAsync.mock.calls.find(([, args]) =>
						(args as string[]).includes("-a"),
					)?.[1],
				).toContain("--force-exclusion");
			}
			expect(result.fixedCount).toBe(1);
			expect(result.changedFiles).toEqual([path.resolve(filePath)]);
			expect(result.needsContentRefresh).toBe(true);
			expect(fixedThisTurn.has(filePath)).toBe(true);
		},
	);

	it.each(RUNNABLE_ROWS)(
		"$tool: a fixer that exits $status and leaves the bytes alone records nothing",
		async (row) => {
			// Recurrence guard for the opposite direction: success is the exit
			// code and changed is the bytes, so a nonzero exit alone is no change.
			const filePath = project(row);
			fixerExiting(filePath, row.before, row.status);

			const result = await runAutofix(
				filePath,
				env.tmpDir,
				() => undefined,
				() => {},
				deps() as never,
			);

			expect(result.attemptedTools).toContain(row.tool);
			expect(result.fixedCount).toBe(0);
			expect(result.changedFiles).toEqual([]);
			expect(result.needsContentRefresh).toBe(false);
		},
	);

	// Recurrence (#5408 slice 2): the `--dialect ansi` fallback was keyed on a
	// private sqlfluff finder; it is keyed on the seam now. A project that has a
	// sqlfluff config states its own dialect, so the fixer must not be handed one.
	it.each(RUNNABLE_ROWS.filter((r) => r.tool === "sqlfluff"))(
		"$tool: a project with a sqlfluff config is not handed a fallback dialect (#5408)",
		async (row) => {
			const filePath = project(row);
			const calls: string[][] = [];
			safeSpawnAsync.mockImplementation(
				async (_cmd: string, args: string[]) => {
					if (args.includes(filePath)) calls.push(args);
					return { error: null, status: 0, stdout: "1.0.0", stderr: "" };
				},
			);

			await runAutofix(
				filePath,
				env.tmpDir,
				() => undefined,
				() => {},
				deps() as never,
			);

			expect(calls).toHaveLength(1);
			expect(calls[0]).not.toContain("--dialect");
		},
	);

	// The whole-package fixers (`cargo clippy --fix`, `dart fix --apply`) read
	// the project diff, and gated that diff on exit code 0: the same shape.
	it("rust-clippy: the files a nonzero cargo clippy --fix rewrote are recorded", async () => {
		fs.writeFileSync(
			path.join(env.tmpDir, "Cargo.toml"),
			'[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n',
		);
		fs.mkdirSync(path.join(env.tmpDir, "src"));
		const filePath = path.join(env.tmpDir, "src", "main.rs");
		fs.writeFileSync(filePath, "fn main() { let x = 1; }\n");
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) => {
			if (args.includes("--version")) {
				return { error: null, status: 0, stdout: "cargo 1.82.0", stderr: "" };
			}
			if (cmd === "cargo" && args.includes("--fix")) {
				fs.writeFileSync(filePath, "fn main() { let _x = 1; }\n");
				return { error: null, status: 101, stdout: "", stderr: "" };
			}
			return { error: null, status: 0, stdout: "", stderr: "" };
		});

		const result = await runAutofix(
			filePath,
			env.tmpDir,
			(name) => name === "lens-package-wide-autofix",
			() => {},
			deps() as never,
		);

		expect(result.attemptedTools).toContain("rust-clippy");
		expect(fs.readFileSync(filePath, "utf8")).toBe(
			"fn main() { let _x = 1; }\n",
		);
		expect(result.changedFiles).toContain(path.resolve(filePath));
		expect(result.needsContentRefresh).toBe(true);
	});
});

// #6828: a fixer that refused its config or crashed read as "nothing to fix":
// no record, no message. The child is the only double.
describe("a failed autofix is told apart from nothing to fix (#6828)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;

	beforeEach(() => {
		setProjectTrustState("trusted");
		resetDegradationLedger();
		safeSpawnAsync.mockReset();
		env = setupTestEnvironment("pi-lens-autofix-failed-6828-");
	});
	afterEach(() => {
		resetProjectTrust();
		resetDegradationLedger();
		env.cleanup();
	});

	const records = () =>
		getDegradationSummary()
			.filter((group) => group.kind === "autofix-failed")
			.flatMap((group) => group.latestReasons.map((row) => row.reason));

	async function write(
		file: string,
		config: string,
		answer: { status: number; stdout?: string; stderr?: string },
	) {
		fs.writeFileSync(path.join(env.tmpDir, config), "{}\n");
		const filePath = path.join(env.tmpDir, file);
		fs.writeFileSync(filePath, "x = 1\n");
		safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) =>
			args.some((arg) => arg === filePath || arg.endsWith(file))
				? { stdout: "", stderr: "", ...answer }
				: { status: 0, stdout: "1.0.0", stderr: "" },
		);
		const ruff = new RuffClient();
		ruff.resolveCommandForFile = async () => ({ command: "ruff" }) as never;
		const result = await runPipeline(
			{
				filePath,
				toolName: "write",
				cwd: env.tmpDir,
				projectRoot: env.tmpDir,
				autofixMode: "immediate",
				getFlag: (name) => name === "no-lsp" || name === "no-autoformat",
				dbg: () => {},
			},
			{
				biomeClient: { isSupportedFile: () => false } as never,
				ruffClient: ruff,
				fixedThisTurn: new Set<string>(),
				getFormatService: () => {
					throw new Error("no format");
				},
			},
		);
		return result;
	}

	// ruff spawns by itself; rubocop goes through the shared helper.
	it.each([
		// ruff 0.17.3's own text for `nope = 1`, shortened.
		[
			"ruff",
			"app.py",
			"ruff.toml",
			"ruff failed\n  Cause: Failed to load configuration `ruff.toml`\n  |\n1 | nope = 1\n  | ^\nunknown field `nope`",
			"ruff failed: unknown field `nope`",
		],
		[
			"rubocop",
			"app.rb",
			".rubocop.yml",
			"cannot load such file -- nope_x",
			"cannot load such file -- nope_x",
		],
	])(
		"%s: a refused config is said and recorded once",
		async (tool, file, config, stderr, line) => {
			const first = await write(file, config, { status: 2, stderr });
			const second = await write(file, config, { status: 2, stderr });

			for (const result of [first, second]) {
				expect(result.output).toContain(`Auto-fix failed: ${tool}: ${line}`);
				expect(result.isError).toBeFalsy();
			}
			expect(records()).toEqual([line]);
		},
	);

	// biome spawns by itself, dart over the whole package.
	it.each([
		["biome", "a.ts", "biome.json", "biome.json:2:1 parse"],
		["dart-analyze", "a.dart", "pubspec.yaml", "Could not read pubspec.yaml"],
	])(
		"%s: a failed run is reported by its own path",
		async (tool, file, config, line) => {
			fs.writeFileSync(path.join(env.tmpDir, config), "{}\n");
			const filePath = path.join(env.tmpDir, file);
			fs.writeFileSync(filePath, "x\n");
			safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) =>
				args.includes("--version")
					? { status: 0, stdout: "1.0.0", stderr: "" }
					: { status: 1, stdout: "", stderr: `${line}\n` },
			);
			// The tool agreement biome's autofix needs (#3005).
			const dev = { devDependencies: { "@biomejs/biome": "2.6.11" } };
			fs.writeFileSync(
				path.join(env.tmpDir, "package.json"),
				JSON.stringify(dev),
			);
			fs.writeFileSync(
				path.join(env.tmpDir, "package-lock.json"),
				JSON.stringify({
					packages: { "node_modules/@biomejs/biome": { version: "2.6.11" } },
				}),
			);
			const biome = new BiomeClient();
			biome.resolveCommandForFile = async () => ({
				cwd: env.tmpDir,
				command: "biome",
			});

			const result = await runAutofix(
				filePath,
				env.tmpDir,
				(name) => name === "lens-package-wide-autofix",
				() => {},
				{
					biomeClient: biome,
					ruffClient: new RuffClient(),
					fixedThisTurn: new Set<string>(),
				},
			);

			expect(result.failures).toEqual([`${tool}: ${line}`]);
			expect(records()).toEqual([line]);
		},
	);

	// Prevents a half-written Rust file reading as a broken fixer on every edit:
	// cargo exits 101 for both, and only a compile leaves a report.
	it("rust-clippy: a compile error is no failed fixer, a refusal is", async () => {
		fs.writeFileSync(
			path.join(env.tmpDir, "Cargo.toml"),
			'[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n',
		);
		const filePath = path.join(env.tmpDir, "lib.rs");
		fs.writeFileSync(filePath, 'pub fn f() -> u8 { "x" }\n');
		const refusal = "error: no VCS found for this package";
		let compiled = true;
		let report = '{"reason":"build-finished","success":false}';
		safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) => {
			if (!args.includes("--fix"))
				return { error: null, status: 0, stdout: "cargo 1.82.0", stderr: "" };
			const reports = compiled && args.includes("--message-format=json");
			return {
				error: null,
				status: 101,
				stdout: reports ? `${report}\n` : "",
				stderr: compiled ? "error: could not compile `fixture`" : refusal,
			};
		});
		const run = () =>
			runAutofix(
				filePath,
				env.tmpDir,
				(name) => name === "lens-package-wide-autofix",
				() => {},
				deps() as never,
			);

		expect((await run()).failures).toEqual([]);
		compiled = false;
		expect((await run()).failures).toEqual([`rust-clippy: ${refusal}`]);

		// cargo 1.99: a clippy.toml it refuses is a report too (#6839).
		const message = {
			level: "error",
			message: "unknown field name",
			spans: [{ file_name: path.join(env.tmpDir, "clippy.toml") }],
		};
		report = JSON.stringify({ reason: "compiler-message", message });
		compiled = true;
		expect((await run()).failures).toEqual([
			"rust-clippy: clippy.toml: unknown field name",
		]);
	});

	it("biome: findings that remain record nothing", async () => {
		fs.writeFileSync(
			path.join(env.tmpDir, "package.json"),
			JSON.stringify({ devDependencies: { "@biomejs/biome": "2.6.11" } }),
		);
		fs.writeFileSync(
			path.join(env.tmpDir, "package-lock.json"),
			JSON.stringify({
				packages: { "node_modules/@biomejs/biome": { version: "2.6.11" } },
			}),
		);
		const filePath = path.join(env.tmpDir, "a.ts");
		fs.writeFileSync(filePath, "x\n");
		// biome 2.6.11: the report is on stdout only under `--reporter=json`.
		safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) => {
			if (args.includes("--version"))
				return { status: 0, stdout: "1.0.0", stderr: "" };
			return args.includes("--reporter=json")
				? { status: 1, stdout: '{"diagnostics":[]}', stderr: "" }
				: { status: 1, stdout: "", stderr: "lint/x found 1 error\n" };
		});
		const biome = new BiomeClient();
		biome.resolveCommandForFile = async () => ({
			cwd: env.tmpDir,
			command: "biome",
		});

		const result = await runAutofix(
			filePath,
			env.tmpDir,
			() => false,
			() => {},
			{
				biomeClient: biome,
				ruffClient: new RuffClient(),
				fixedThisTurn: new Set<string>(),
			},
		);

		expect(result.attemptedTools).toEqual(["biome"]);
		expect(result.failures).toEqual([]);
	});

	// A fixer can rewrite the file and then fail: both facts reach the caller,
	// also when the pre-check's report could not be read (#6839).
	it.each([
		["a readable pre-check", true],
		["an unreadable pre-check", false],
	])(
		"ruff: a run that rewrites and times out keeps both facts, after %s",
		async (_name, readable) => {
			fs.writeFileSync(path.join(env.tmpDir, "ruff.toml"), "");
			const filePath = path.join(env.tmpDir, "app.py");
			fs.writeFileSync(filePath, "x = 1\n");
			const at = { row: 1, column: 1 };
			const finding = {
				code: "F401",
				message: "unused",
				filename: filePath,
				location: at,
				end_location: at,
				fix: { applicability: "safe" },
			};
			safeSpawnAsync.mockImplementation(
				async (_cmd: string, args: string[]) => {
					if (!args.includes("--fix"))
						return {
							status: 1,
							stdout: readable ? JSON.stringify([finding]) : "",
							stderr: "",
						};
					fs.writeFileSync(filePath, "x = 2\n");
					return {
						status: null,
						stdout: "",
						stderr: "",
						failure: "timeout",
						error: new Error("Process timed out"),
					};
				},
			);
			const ruff = new RuffClient();
			ruff.resolveCommandForFile = async () => ({ command: "ruff" }) as never;

			const result = await runAutofix(
				filePath,
				env.tmpDir,
				() => false,
				() => {},
				{
					biomeClient: new BiomeClient(),
					ruffClient: ruff,
					fixedThisTurn: new Set<string>(),
				},
			);

			expect(result.autofixTools).toEqual(["ruff:1"]);
			expect(result.failures).toEqual(["ruff: Process timed out"]);
		},
	);

	// Recurrence (#6839 F1): oxlint exits 1 and prints a banner before its JSON
	// when every file it is named is excluded, so each write of such a file read
	// as a failed fixer. Output of oxlint 1.100.0.
	const NO_FILES = (files: number) =>
		"No files found to lint. Please check your paths and ignore patterns.\n" +
		`{ "diagnostics": [],\n  "number_of_files": ${files},\n  "number_of_rules": 96,\n` +
		'  "threads_count": 32,\n  "start_time": 0.007 }\n';

	it.each([
		["an excluded file is nothing to do", NO_FILES(0), []],
		[
			"a banner beside a linted file is a failure",
			NO_FILES(1),
			[expect.stringContaining("oxlint: No files found to lint.")],
		],
	])("oxlint: %s", async (_name, stdout, expected) => {
		fs.writeFileSync(path.join(env.tmpDir, ".oxlintrc.json"), "{}\n");
		// The tool agreement oxlint's autofix needs (#3005).
		fs.writeFileSync(
			path.join(env.tmpDir, "package.json"),
			JSON.stringify({ devDependencies: { oxlint: "1.99.0" } }),
		);
		fs.writeFileSync(
			path.join(env.tmpDir, "package-lock.json"),
			JSON.stringify({
				packages: { "node_modules/oxlint": { version: "1.99.0" } },
			}),
		);
		const bin = path.join(env.tmpDir, "node_modules", ".bin");
		fs.mkdirSync(bin, { recursive: true });
		for (const name of ["oxlint", "oxlint.cmd"])
			fs.writeFileSync(path.join(bin, name), "", { mode: 0o755 });
		const filePath = path.join(env.tmpDir, "a.js");
		fs.writeFileSync(filePath, "x\n");
		safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) =>
			args.includes("--fix")
				? { status: 1, stdout, stderr: "" }
				: { status: 0, stdout: "1.0.0", stderr: "" },
		);

		const result = await runAutofix(
			filePath,
			env.tmpDir,
			() => undefined,
			() => {},
			deps() as never,
		);

		expect(result.attemptedTools).toEqual(["oxlint"]);
		expect(result.failures).toEqual(expected);
	});

	// Recurrence (#6839 F3): the failure line replaced the file's status, so its
	// warnings and "unconfirmed" were never told.
	it("a failed fixer stands beside the file's own status", async () => {
		const result = await write("app.py", "ruff.toml", {
			status: 2,
			stderr: "ruff failed\nunknown field `nope`\n",
		});

		expect(result.output).toMatch(
			/^⚠ Python unconfirmed [\s\S]*Auto-fix failed: ruff: ruff failed: unknown field `nope`/,
		);
		// The clean line would be news no longer: the transcript must keep it all.
		expect(result.told?.allClear).toBe(false);
		expect(result.checkedClean).toBe(false);
	});

	// Two causes of one tool are two records: the first line alone is shared.
	it("ruff: two causes under one first line are two records", async () => {
		for (const cause of ["unknown field `a`", "unknown field `b`"])
			await write("app.py", "ruff.toml", {
				status: 2,
				stderr: `ruff failed\n${cause}\n`,
			});

		expect(records().sort()).toEqual([
			"ruff failed: unknown field `a`",
			"ruff failed: unknown field `b`",
		]);
	});

	// The drain has no tool result to carry the line: it is a notice.
	it("the deferred drain says a failed fixer and does not requeue it", async () => {
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = env.tmpDir;
		fs.writeFileSync(path.join(env.tmpDir, ".rubocop.yml"), "{}\n");
		const filePath = path.join(env.tmpDir, "app.rb");
		fs.writeFileSync(filePath, "x = 1\n");
		safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) =>
			args.includes("-a")
				? { status: 2, stdout: "", stderr: "bad .rubocop.yml\n" }
				: { status: 0, stdout: "1.0.0", stderr: "" },
		);
		runtime.deferMutation(filePath, env.tmpDir, "edit", env.tmpDir, "autofix");
		const notices: string[] = [];
		const drain = () =>
			handleAgentEnd({
				ctxCwd: env.tmpDir,
				getFlag: (name: string) => name === "no-lsp",
				notify: (msg: string) => notices.push(msg),
				dbg: () => {},
				runtime,
				cacheManager: new CacheManager(false),
				getFormatService: () => {
					throw new Error("no format");
				},
				biomeClient: { isSupportedFile: () => false },
				ruffClient: new RuffClient(),
			} as unknown as Parameters<typeof handleAgentEnd>[0]);

		await drain();

		expect(notices).toContain(
			"pi-lens: Auto-fix failed for app.rb: rubocop: bad .rubocop.yml",
		);
		expect(records()).toEqual(["bad .rubocop.yml"]);
		expect(await drain()).toBeUndefined();
	});

	it.each([
		["ruff", "app.py", "ruff.toml"],
		["rubocop", "app.rb", ".rubocop.yml"],
	])("%s: findings that remain record nothing", async (_tool, file, config) => {
		const result = await write(file, config, {
			status: 1,
			stdout: "1 finding\n",
		});

		expect(result.output).not.toContain("Auto-fix failed");
		expect(records()).toEqual([]);
	});
});

// #6828: one judgement of a fixer run, for every way a run can end.
describe("autofixFailure (#6828)", () => {
	const run = (over: Partial<SpawnResult>): SpawnResult => ({
		stdout: "",
		stderr: "",
		status: 1,
		...over,
	});
	const json = { remain: [1], report: "json" } as const;
	const text = { remain: [1], report: "text" } as const;

	it.each([
		["clean", run({ status: 0 }), json, undefined],
		["remain, no report named", run({}), { remain: [1] }, undefined],
		["remain with its json", run({ stdout: "[]" }), json, undefined],
		["remain with its text", run({ stdout: "x.sql" }), text, undefined],
		[
			"refused config, plain text where json is due",
			run({ stdout: "Failed to parse config\n" }),
			json,
			"Failed to parse config",
		],
		[
			"refused config, nothing where text is due",
			run({ stderr: "Traceback" }),
			text,
			"Traceback",
		],
		// A child that traps the kill exits by itself: still a timeout.
		[
			"timed out, child exited 0",
			run({ status: 0, failure: "timeout", error: new Error("timed out") }),
			{},
			"timed out",
		],
		["no exit row", run({}), {}, "exited with status 1"],
		[
			"timed out",
			run({ status: null, failure: "timeout", error: new Error("timed out") }),
			json,
			"timed out",
		],
		[
			"killed",
			run({ status: null, signal: "SIGKILL" }),
			{},
			"exited with status null",
		],
		[
			"aborted by the caller",
			run({ status: null, failure: "aborted", error: new Error("aborted") }),
			{},
			undefined,
		],
		[
			"trust refused",
			run({
				status: null,
				error: new Error("refused"),
				spawnFailure: { kind: "trust-refused" } as never,
			}),
			{},
			undefined,
		],
	])("%s", (_name, result, exit, expected) => {
		expect(autofixFailure(result, exit)).toBe(expected);
	});
});

// #6839 F2: the first line alone often names no cause. Each stderr is the real
// text of the tool, shortened.
describe("the cause a failed fixer is worded with (#6839)", () => {
	it.each([
		[
			"sqlfluff traceback",
			"Traceback (most recent call last):\n  File \"x.py\", line 10\n    sys.exit(cli())\n             ^^^^^\nKeyError: 'Unknown dialect'\n",
			"Traceback (most recent call last):: KeyError: 'Unknown dialect'",
		],
		[
			"eslint crash, stack frames last",
			"\nOops! Something went wrong! :(\n\nESLint: 9.39.5\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'nope-pkg'\n    at Object.getPackageJSONURL (node:internal/x:314:9)\n    at ModuleJob._link (node:internal/y:182:49)\n",
			"Oops! Something went wrong! :(: Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'nope-pkg'",
		],
		[
			"rubocop, ruby frames last",
			"cannot load such file -- nope_x\n/gems/lib/rubocop/feature_loader.rb:46:in `rescue in load'\n/gems/bin/rubocop:25:in `<main>'\n",
			"cannot load such file -- nope_x",
		],
		[
			"closers and carets last",
			"error: unclosed table, expected `]`\n 1 | [package\n   |         ^\n  }\n",
			"error: unclosed table, expected `]`: 1 | [package",
		],
		[
			"colour codes and a tab",
			"\u001b[31mbad\tconfig\u001b[0m\u0007\n",
			"bad config",
		],
		[
			"each line cut once",
			`${"a".repeat(300)}\n${"b".repeat(300)}\n`,
			`${"a".repeat(200)}…: ${"b".repeat(200)}…`,
		],
	])("%s", (_name, stderr, expected) => {
		expect(autofixFailure({ status: 2, stdout: "", stderr })).toBe(expected);
	});
});
