// flake-shape: real-process-spawn — the wrapper child's contract (killed at the
// budget, a late throw ends the child, a fresh module cache) exists only in a
// real node process; a double would encode the guess that the child behaves.
/**
 * #5119. The markdownlint runner lints through markdownlint-cli2's exported
 * `main` with `optionsOverride: { fix: false }`, run in a package-owned wrapper
 * child through the spawn seam (killed at the budget, fresh module cache, a
 * crash costs the child). The real module is driven in
 * markdownlint-no-fix-real.test.ts; this file drives the branches the real
 * module cannot be made to take on demand (a throw, a hang, a spin, a late
 * throw, an edited config) with a stand-in package written to disk in the
 * layouts npm and the platforms produce. The stand-in appends the parameters it
 * received to `cli2-calls.jsonl` in its directory, so the contract with the
 * real `main` is asserted at the call.
 *
 * Recurrences each case guards are named on the case.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import markdownlintRunner from "../../clients/dispatch/runners/markdownlint.js";
import { readOnlyChildInvocation } from "../../clients/dispatch/runners/utils/read-only-check.js";
import { setProjectTrustState } from "../../clients/project-trust.js";
import { safeSpawnAsync } from "../../clients/safe-spawn.js";
import { withPlatform } from "../support/platform-stub.js";
import { makeRunnerCtx } from "../support/runner-ctx.js";
import { removeTempDirSync } from "./test-utils.js";

const { resolveWindowsImpl } = vi.hoisted(() => ({
	resolveWindowsImpl: {
		current: undefined as
			| ((
					command: string,
					cwd: string | undefined,
					env: NodeJS.ProcessEnv,
			  ) => { resolvedPath: string; ext: string } | null)
			| undefined,
	},
}));

// The split-layout case resolves a Windows launcher in one directory while the
// extensionless package anchor sits in another; the resolver is replaced only
// for that case and delegates to the real one everywhere else.
vi.mock("../../clients/safe-spawn.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/safe-spawn.js")>();
	return {
		...actual,
		resolveWindowsCommandAdmitted: (
			command: string,
			cwd: string | undefined,
			env: NodeJS.ProcessEnv,
		) =>
			resolveWindowsImpl.current
				? {
						admitted: true,
						resolved: resolveWindowsImpl.current(command, cwd, env),
					}
				: actual.resolveWindowsCommandAdmitted(command, cwd, env),
	};
});

/** Behaviour keyed by the last argv entry, so one package serves every case. */
const STAND_IN_MAIN = `
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
export async function main(params) {
	fs.appendFileSync(
		path.join(params.directory, "cli2-calls.jsonl"),
		JSON.stringify({
			directory: params.directory,
			argv: params.argv,
			optionsOverride: params.optionsOverride,
		}) + "\\n",
	);
	const file = params.argv.at(-1);
	const clean = path.join(params.directory, "linted.txt");
	if (fs.existsSync(clean)) {
		// cli2's own lines for a run with no finding.
		params.logMessage("Linting: " + fs.readFileSync(clean, "utf8") + " file(s)");
		params.logMessage("Summary: 0 error(s)");
		return file.endsWith("faults.md") ? 1 : 0;
	}
	if (file.endsWith("throws.md")) throw new Error("boom: unreadable config");
	if (file.endsWith("hangs.md")) {
		// A live handle, as a rule awaiting a socket or a timer would hold.
		setInterval(() => {}, 1000);
		return new Promise(() => {});
	}
	if (file.endsWith("spins.md")) {
		const end = Date.now() + 3000;
		while (Date.now() < end) {}
	}
	if (file.endsWith("late-throw.md")) {
		setTimeout(() => {
			throw new Error("late: rule threw after main returned its promise");
		}, 30);
		await new Promise((resolve) => setTimeout(resolve, 400));
	}
	if (file.endsWith("config.md")) {
		// What cli2 does with a .cjs/.mjs config: import(fileUrl).
		const config = await import(pathToFileURL(path.join(params.directory, "config.mjs")).href);
		params.logError(file + ":3 error " + config.default + " from the config");
		return 1;
	}
	params.logMessage("markdownlint-cli2 v0 (stand-in)");
	params.logError(file + ":3 error MD009/no-trailing-spaces Trailing spaces");
	return 1;
}
`;

interface Cli2Call {
	directory: string;
	argv: string[];
	optionsOverride: unknown;
}

function recordedCalls(): Cli2Call[] {
	try {
		return fs
			.readFileSync(path.join(root, "cli2-calls.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Cli2Call);
	} catch {
		// none: no call recorded yet reads as an empty list the assertion fails on
		return [];
	}
}

let root: string;

/** The package entry the seam locates for markdownlint, or null. */
async function locateEntry(command: string): Promise<string | null> {
	const invocation = await readOnlyChildInvocation({
		tool: "markdownlint",
		command,
		cwd: root,
		args: ["doc.md"],
	});
	return invocation.kind === "spawn" ? (invocation.args[2] ?? null) : null;
}

/** What the runner does with the invocation: the one spawn, at its budget. */
async function spawnNoFixLint(options: {
	command: string;
	cwd: string;
	args: string[];
	timeoutMs: number;
}) {
	const invocation = await readOnlyChildInvocation({
		tool: "markdownlint",
		command: options.command,
		cwd: options.cwd,
		args: options.args,
	});
	if (invocation.kind !== "spawn") {
		throw new Error(`not checked: ${invocation.reason}`);
	}
	return safeSpawnAsync(invocation.command, invocation.args, {
		timeout: options.timeoutMs,
		cwd: options.cwd,
	});
}

function writePackage(
	dir: string,
	main = STAND_IN_MAIN,
	name = "markdownlint-cli2",
) {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "package.json"),
		JSON.stringify({ name, exports: { ".": "./markdownlint-cli2.mjs" } }),
	);
	fs.writeFileSync(path.join(dir, "markdownlint-cli2.mjs"), main);
	fs.writeFileSync(path.join(dir, "markdownlint-cli2-bin.mjs"), "// bin\n");
	return path.join(dir, "markdownlint-cli2.mjs");
}

function writeShim(file: string): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	return file;
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-5119-api-"));
	// The runner resolves the project's own node_modules/.bin only once pi
	// trusts the project (#4268).
	setProjectTrustState("trusted");
});

afterEach(() => {
	resolveWindowsImpl.current = undefined;
	vi.unstubAllEnvs();
	removeTempDirSync(root);
});

describe("the child package locator finds the package the resolved command belongs to", () => {
	// Recurrence: a locator that knew only the symlink layout (POSIX global or
	// `npm i` on Linux) left every Windows `.cmd` shim, which is a script and
	// not a link, on the spawn path where a project `"fix": true` still wrote.
	it("reads the package beside a plain node_modules/.bin shim (npm and the managed tree on Windows)", async () => {
		const entry = writePackage(
			path.join(root, "node_modules", "markdownlint-cli2"),
		);
		const shim = writeShim(
			path.join(root, "node_modules", ".bin", "markdownlint-cli2"),
		);

		expect(await locateEntry(shim)).toBe(entry);
	});

	it("reads node_modules/markdownlint-cli2 beside a Windows global prefix shim", async () => {
		const prefix = path.join(root, "npm");
		const entry = writePackage(
			path.join(prefix, "node_modules", "markdownlint-cli2"),
		);
		const shim = writeShim(path.join(prefix, "markdownlint-cli2.cmd"));

		expect(await locateEntry(shim)).toBe(entry);
	});

	it("follows a POSIX global symlink into the package", async (ctx) => {
		if (process.platform === "win32") ctx.skip();
		const entry = writePackage(
			path.join(root, "lib", "node_modules", "markdownlint-cli2"),
		);
		fs.mkdirSync(path.join(root, "bin"));
		const link = path.join(root, "bin", "markdownlint-cli2");
		fs.symlinkSync(
			path.join(
				root,
				"lib",
				"node_modules",
				"markdownlint-cli2",
				"markdownlint-cli2-bin.mjs",
			),
			link,
		);

		expect(await locateEntry(link)).toBe(entry);
	});

	// Recurrence: the bare command name the PATH rung returns for a global
	// install was handed to the spawn path unresolved.
	it("resolves a bare command name through PATH", async (ctx) => {
		if (process.platform === "win32") ctx.skip();
		const entry = writePackage(
			path.join(root, "node_modules", "markdownlint-cli2"),
		);
		writeShim(path.join(root, "node_modules", ".bin", "markdownlint-cli2"));
		vi.stubEnv("PATH", path.join(root, "node_modules", ".bin"));

		expect(await locateEntry("markdownlint-cli2")).toBe(entry);
	});

	// Recurrence: a sibling package whose shim shares the directory must never
	// be imported as cli2 (its `main` would run with cli2's parameters).
	it("refuses a directory whose package.json names another package", async () => {
		writePackage(
			path.join(root, "node_modules", "markdownlint-cli2"),
			STAND_IN_MAIN,
			"not-cli2",
		);
		const shim = writeShim(
			path.join(root, "node_modules", ".bin", "markdownlint-cli2"),
		);

		expect(await locateEntry(shim)).toBeNull();
	});

	it("is null for a shim with no package behind it", async () => {
		const shim = writeShim(path.join(root, "bin", "markdownlint-cli2"));

		expect(await locateEntry(shim)).toBeNull();
	});

	it("finds the package beside the extensionless PATH anchor when the resolved Windows launcher is elsewhere (#6670)", async () => {
		const bin = path.join(root, "node_modules", ".bin");
		const entry = writePackage(
			path.join(root, "node_modules", "markdownlint-cli2"),
		);
		writeShim(path.join(bin, "markdownlint-cli2"));
		const launcherDir = path.join(root, "global-bin");
		fs.mkdirSync(launcherDir, { recursive: true });
		const launcher = path.join(launcherDir, "markdownlint-cli2.cmd");
		fs.writeFileSync(launcher, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		vi.stubEnv(
			"PATH",
			`${launcherDir}${path.delimiter}${bin}${path.delimiter}${process.env.PATH ?? ""}`,
		);
		resolveWindowsImpl.current = (command) =>
			command === "markdownlint-cli2"
				? { resolvedPath: launcher, ext: ".cmd" }
				: null;

		await withPlatform("win32", async () => {
			expect(await locateEntry("markdownlint-cli2")).toBe(entry);
			const invocation = await readOnlyChildInvocation({
				tool: "markdownlint",
				command: "markdownlint-cli2",
				cwd: root,
				args: ["doc.md"],
			});
			expect(invocation.kind).toBe("spawn");
			if (invocation.kind !== "spawn") return;
			expect(invocation.command).toBe(process.execPath);
			expect(invocation.args).toContain(entry);
		});
	});
});

describe("markdownlint's read-only invocation runs cli2's main with fix off, in a child", () => {
	function project(main = STAND_IN_MAIN): { shim: string; cwd: string } {
		writePackage(path.join(root, "node_modules", "markdownlint-cli2"), main);
		return {
			shim: writeShim(
				path.join(root, "node_modules", ".bin", "markdownlint-cli2"),
			),
			cwd: root,
		};
	}

	// Recurrence: #5119 itself. A project `"fix": true` is beaten only by an
	// optionsOverride; argv carries no spelling that turns fix off.
	it("passes the project directory, the argv and optionsOverride { fix: false }", async () => {
		const { shim, cwd } = project();

		await spawnNoFixLint({
			command: shim,
			cwd,
			args: ["--config", "core.json", "doc.md"],
			timeoutMs: 15000,
		});

		expect(recordedCalls()).toHaveLength(1);
		expect(recordedCalls()[0]).toMatchObject({
			directory: cwd,
			argv: ["--config", "core.json", "doc.md"],
			optionsOverride: { fix: false },
		});
	});

	// Recurrence: output the host never captured; the loggers are the API's
	// channel and the wrapper maps them onto the child's stdout and stderr.
	it("returns logMessage as stdout, logError as stderr and the exit code as status", async () => {
		const { shim, cwd } = project();

		const result = await spawnNoFixLint({
			command: shim,
			cwd,
			args: ["doc.md"],
			timeoutMs: 15000,
		});

		expect(result).toMatchObject({
			stdout: "markdownlint-cli2 v0 (stand-in)\n",
			stderr: "doc.md:3 error MD009/no-trailing-spaces Trailing spaces\n",
			status: 1,
		});
	});

	// Recurrence: cli2's bin catches a rejected config and exits 2; a throw in
	// the wrapper child must read as the same exit 2, never as exit 1 (findings).
	it("turns a thrown main into exit 2 with the message on stderr", async () => {
		const { shim, cwd } = project();

		const result = await spawnNoFixLint({
			command: shim,
			cwd,
			args: ["throws.md"],
			timeoutMs: 15000,
		});

		expect(result.status).toBe(2);
		expect(result.stderr).toContain("boom: unreadable config");
	});

	// Recurrence: a module that will not load must read as a rejected invocation
	// (exit 2 with the cause), not as a clean file and not as findings.
	it("turns a module that will not load into exit 2 with the cause on stderr", async () => {
		const { shim, cwd } = project('throw new Error("cannot load");\n');

		const result = await spawnNoFixLint({
			command: shim,
			cwd,
			args: ["doc.md"],
			timeoutMs: 15000,
		});

		expect(result.status).toBe(2);
		expect(result.stderr).toContain("cannot load");
	});

	it("turns a module that exports no main into exit 2", async () => {
		const { shim, cwd } = project("export const other = 1;\n");

		const result = await spawnNoFixLint({
			command: shim,
			cwd,
			args: ["doc.md"],
			timeoutMs: 15000,
		});

		expect(result.status).toBe(2);
		expect(result.stderr).toContain("exports no main");
	});

	// Recurrence: the pre-child design left a run that never settles running
	// inside the host; the child is killed at the budget.
	it("reports a run that never settles as a timeout", async () => {
		const { shim, cwd } = project();

		const result = await spawnNoFixLint({
			command: shim,
			cwd,
			args: ["hangs.md"],
			timeoutMs: 1000,
		});

		expect(result).toMatchObject({ status: null, failure: "timeout" });
	});

	// Recurrence (review r1 F1): a rule that spins, or a 240 KB table, ran on the
	// host's event loop (measured 20 s and >60 s blocked) where the old child was
	// killed at 15 s. The event-loop delay histogram is the host loop; the spin is 3 s.
	it("does not block the host loop and times a spinning rule out", async () => {
		const { shim, cwd } = project();
		const delay = monitorEventLoopDelay({ resolution: 10 });
		delay.enable();
		let result: Awaited<ReturnType<typeof spawnNoFixLint>>;
		try {
			result = await spawnNoFixLint({
				command: shim,
				cwd,
				args: ["spins.md"],
				timeoutMs: 700,
			});
		} finally {
			delay.disable();
		}

		expect(result).toMatchObject({ status: null, failure: "timeout" });
		// Nanoseconds; a 3 s spin in the host reads ~3e9.
		expect(delay.max).toBeLessThan(5e8);
	});

	// Recurrence (review r1 F2): cli2 loads .cjs/.mjs configs and custom rules by
	// `import(fileUrl)`, which the host process caches until restart; an agent
	// that edited the config to silence a rule kept getting the rule's findings.
	it("follows an edit of an imported config between two lints", async () => {
		const { shim, cwd } = project();
		const run = () =>
			spawnNoFixLint({
				command: shim,
				cwd,
				args: ["config.md"],
				timeoutMs: 15000,
			});

		fs.writeFileSync(
			path.join(root, "config.mjs"),
			'export default "CONFIG-V1";\n',
		);
		const first = await run();
		fs.writeFileSync(
			path.join(root, "config.mjs"),
			'export default "CONFIG-V2";\n',
		);
		const second = await run();

		expect(first.stderr).toContain("CONFIG-V1");
		expect(second.stderr).toContain("CONFIG-V2");
	});

	// Recurrence (review r1 F3): a rule that throws after `main` returned its
	// promise is an uncaught exception, and pi's interactive mode exits on one.
	// The child dies instead and the run reads as exit 2.
	it("keeps a late throw out of the host", async () => {
		const { shim, cwd } = project();
		const uncaught: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", onUncaught);
		let result: Awaited<ReturnType<typeof spawnNoFixLint>>;
		try {
			result = await spawnNoFixLint({
				command: shim,
				cwd,
				args: ["late-throw.md"],
				timeoutMs: 15000,
			});
		} finally {
			process.off("uncaughtException", onUncaught);
		}

		expect(uncaught).toEqual([]);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("late: rule threw");
	});

	// Recurrence: silently linting by an unresolved spawn hid the one path where
	// a project fix setting can still write. No package beside the command and no
	// managed copy returns not-checked; the plain command is never spawned.
	it("returns not-checked when no package sits beside the command or in the managed tree", async (ctx) => {
		if (process.platform === "win32") ctx.skip();
		const shim = path.join(root, "bin", "markdownlint-cli2");
		fs.mkdirSync(path.dirname(shim), { recursive: true });
		fs.writeFileSync(shim, '#!/bin/sh\necho "argv:$*"\nexit 0\n', {
			mode: 0o755,
		});

		for (let i = 0; i < 2; i += 1) {
			const invocation = await readOnlyChildInvocation({
				tool: "markdownlint",
				command: shim,
				cwd: root,
				args: ["--config", "core.json", "doc.md"],
			});
			expect(invocation.kind).toBe("not-checked");
		}
	});
});

describe.skipIf(process.platform === "win32")(
	"the runner reads the API's output through the shared tail",
	() => {
		// The runner's PATH rung resolves the bare command name (a global
		// install); leading PATH with the stand-in's bin pins which cli2 it gets.
		function useStandInOnPath(): void {
			const bin = path.join(root, "node_modules", ".bin");
			writeShim(path.join(bin, "markdownlint-cli2"));
			vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
		}

		// Recurrence: the runner kept parsing `safeSpawnAsync` output only, so a
		// module-backed run would have produced no diagnostics at all. The shim
		// prints nothing and exits 0, so a finding can only come from `main`.
		it("reports the finding main logged, with the dispatched file's path and line", async () => {
			writePackage(path.join(root, "node_modules", "markdownlint-cli2"));
			useStandInOnPath();
			fs.writeFileSync(path.join(root, ".markdownlint-cli2.jsonc"), "{}\n");
			const filePath = path.join(root, "doc.md");
			fs.writeFileSync(filePath, "# Title\n\ntext   \n");

			const result = await markdownlintRunner.run(
				makeRunnerCtx(filePath, root, { kind: "markdown" }) as never,
			);

			expect(result.diagnostics.map((d) => [d.rule, d.line])).toEqual([
				["MD009", 3],
			]);
			expect(recordedCalls().at(-1)?.optionsOverride).toEqual({ fix: false });
		});

		// #1884: a project's own positive `globs` made every Markdown edit lint
		// every file they match. The flag that drops them also drops the `!`
		// ones, which exclude files, so those are passed after the target. A
		// shape that cannot be narrowed safely keeps the argv it had.
		it.each([
			[
				".markdownlint-cli2.jsonc",
				'{ "globs": ["**/*.md"] }\n',
				["--no-globs", "doc.md"],
			],
			[
				".markdownlint-cli2.yaml",
				"globs:\n  - '**/*.md'\n  - '!old'\n",
				["--no-globs", "doc.md", "!old"],
			],
			[".markdownlint-cli2.jsonc", '{ "globs": ["!old.md"] }\n', ["doc.md"]],
			// A positive glob after a `!` one can bring the excluded file back.
			[
				".markdownlint-cli2.jsonc",
				'{ "globs": ["!old.md", "**/*.md"] }\n',
				["doc.md"],
			],
			[
				".markdownlint-cli2.jsonc",
				'{ "globs": ["*.md", "!old.md", "**/*.md"] }\n',
				["doc.md"],
			],
			// cli2 turns a backslash in argv into `/`, so the exclude would stop.
			[
				".markdownlint-cli2.jsonc",
				'{ "globs": ["*.md", "!doc\\\\.md"] }\n',
				["doc.md"],
			],
			[".markdownlint-cli2.jsonc", '{ "globs": ["*.md", 1] }\n', ["doc.md"]],
			[".markdownlint-cli2.jsonc", '{ "globs": "**/*.md" }\n', ["doc.md"]],
			[".markdownlint-cli2.jsonc", "{ not json\n", ["doc.md"]],
			[
				".markdownlint-cli2.cjs",
				'module.exports = { globs: ["**/*.md"] };\n',
				["doc.md"],
			],
			// cli2 does not read this name, so its globs never applied.
			[".markdownlint-cli2.yml", "globs:\n  - '**/*.md'\n", ["doc.md"]],
			[".markdownlint.json", '{ "globs": ["**/*.md"] }\n', ["doc.md"]],
		])("with %s holding %j, passes cli2 %j", async (name, text, argv) => {
			writePackage(path.join(root, "node_modules", "markdownlint-cli2"));
			useStandInOnPath();
			fs.writeFileSync(path.join(root, name), text);
			const filePath = path.join(root, "doc.md");
			fs.writeFileSync(filePath, "# Title\n");

			await markdownlintRunner.run(
				makeRunnerCtx(filePath, root, { kind: "markdown" }) as never,
			);

			expect(recordedCalls().map((call) => call.argv)).toEqual([argv]);
		});

		// #1884: cli2 reads the target as a glob, so under `--no-globs` a path
		// such as a Next.js route group matched nothing and read clean.
		it("keeps the config globs for a target that is not a plain name", async () => {
			writePackage(path.join(root, "node_modules", "markdownlint-cli2"));
			useStandInOnPath();
			fs.writeFileSync(
				path.join(root, ".markdownlint-cli2.jsonc"),
				'{ "globs": ["**/*.md"] }\n',
			);
			const filePath = path.join(root, "app", "(m)", "page.md");
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, "# Title\n");

			await markdownlintRunner.run(
				makeRunnerCtx(filePath, root, { kind: "markdown" }) as never,
			);

			expect(recordedCalls().map((call) => call.argv)).toEqual([
				["app/(m)/page.md"],
			]);
		});

		// #1884: a run that linted no file (an excluded one), or may have linted
		// another (`{a,b}.md` lints `a.md`), read as a clean file.
		it.each([
			["doc.md", "1", "succeeded", undefined],
			["ελληνικά हिन्दी.md", "1", "succeeded", undefined],
			["doc.md", "0", "skipped", "no-files-matched"],
			["{a,b}.md", "1", "skipped", "no-files-matched"],
			// Exit 1 with no finding stays the fault it was, never a skip.
			["faults.md", "0", "failed", undefined],
		])(
			"reads %s with cli2 linting %s file(s) as %s",
			async (name, count, status, skipReason) => {
				writePackage(path.join(root, "node_modules", "markdownlint-cli2"));
				useStandInOnPath();
				fs.writeFileSync(path.join(root, "linted.txt"), count);
				const filePath = path.join(root, name);
				fs.writeFileSync(filePath, "# Title\n");

				const result = await markdownlintRunner.run(
					makeRunnerCtx(filePath, root, { kind: "markdown" }) as never,
				);

				expect(recordedCalls()).toHaveLength(1);
				expect([result.status, result.skipReason]).toEqual([
					status,
					skipReason,
				]);
			},
		);

		// Recurrence: exit 2 from the API (a rejected config) must read as "the
		// tool never analysed the file", like the spawn path, not as a clean file.
		it("does not report a clean file when main throws", async () => {
			writePackage(path.join(root, "node_modules", "markdownlint-cli2"));
			useStandInOnPath();
			fs.writeFileSync(path.join(root, ".markdownlint-cli2.jsonc"), "{}\n");
			const filePath = path.join(root, "throws.md");
			fs.writeFileSync(filePath, "# Title\n");

			const result = await markdownlintRunner.run(
				makeRunnerCtx(filePath, root, { kind: "markdown" }) as never,
			);

			expect(recordedCalls()).toHaveLength(1);
			expect(result.diagnostics).toEqual([]);
			expect(result.status).toBe("skipped");
		});
	},
);
