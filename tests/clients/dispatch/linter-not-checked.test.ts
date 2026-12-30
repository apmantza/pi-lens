/**
 * #6733: a linter that did not analyse the file must not read as clean.
 * Recurrence: an ignored file, a clippy test target and a linter paused after a
 * timeout all read as checked and clean (the 2026-12-29 linter audit).
 *
 * Drives the REAL dispatcher and runners against stub binaries on PATH that
 * replay what the real tools printed (yamllint 1.38.0, sqlfluff 4.6.0, ruff
 * 0.17.3, biome 2.6.12, cargo clippy 0.1.100). POSIX-only: shebang stubs.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearCoverageNoticeState,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import biomeRunner from "../../../clients/dispatch/runners/biome-check.js";
import clippyRunner from "../../../clients/dispatch/runners/rust-clippy.js";
import ruffRunner from "../../../clients/dispatch/runners/ruff.js";
import sqlfluffRunner from "../../../clients/dispatch/runners/sqlfluff.js";
import yamllintRunner from "../../../clients/dispatch/runners/yamllint.js";
import {
	cleanResult,
	type RunnerDefinition,
} from "../../../clients/dispatch/types.js";
import {
	noteSpawnTimeout,
	resetSpawnTimeoutCooldowns,
} from "../../../clients/spawn-timeout-cooldown.js";
import { setupTestEnvironment } from "../test-utils.js";

const BIOME_IGNORED =
	'{"summary":{"changed":0,"unchanged":0,"matches":0,"duration":97887,"errors":0,"warnings":0,"infos":0,"skipped":0,"suggestedFixesSkipped":0,"diagnosticsNotPrinted":0,"scannerDuration":533856},"diagnostics":[],"command":"check"}';

// lane: dev-box-only on win32 (the stubs are POSIX shebang scripts).
describe.skipIf(process.platform === "win32")(
	"a linter that did not analyse the file (#6733)",
	() => {
		let env: ReturnType<typeof setupTestEnvironment>;
		let stubDir: string;

		beforeEach(() => {
			resetSpawnTimeoutCooldowns();
			clearCoverageNoticeState();
			env = setupTestEnvironment("pi-lens-not-checked-6733-");
			stubDir = path.join(env.tmpDir, "stub-bin");
			fs.mkdirSync(stubDir, { recursive: true });
			vi.stubEnv("PATH", `${stubDir}${path.delimiter}${process.env.PATH}`);
		});

		afterEach(() => {
			vi.unstubAllEnvs();
			resetSpawnTimeoutCooldowns();
			env.cleanup();
		});

		function stub(name: string, body: string[]) {
			fs.writeFileSync(
				path.join(stubDir, name),
				["#!/bin/sh", ...body, ""].join("\n"),
				{ mode: 0o755 },
			);
		}

		const answersClean = (id: string): RunnerDefinition => ({
			id,
			appliesTo: [],
			priority: 1,
			run: async () => cleanResult(),
		});

		function write(relative: string, content: string): string {
			const file = path.join(env.tmpDir, relative);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, content);
			return file;
		}

		async function dispatch(file: string, runner: RunnerDefinition) {
			const ctx = createDispatchContext(
				file,
				env.tmpDir,
				{ getFlag: () => false },
				new FactStore(),
			);
			const registry = new RunnerRegistry();
			registry.register(runner);
			const result = await dispatchForFile(
				ctx,
				[{ mode: "all", runnerIds: [runner.id] }],
				registry,
			);
			const row = result.latencyReport?.runners.find(
				(r) => r.runnerId === runner.id,
			);
			return { result, row };
		}

		/** `lint` answers a lint run; `list` answers the second, listing run. */
		function linter(name: string, lint: string, list: string, warn = "") {
			stub(name, [
				`case "$*" in`,
				`  *--version*) echo '${name} 9.9.9' ;;`,
				`  *--list-files*|*--show-files*) printf '%s' '${list}' ;;`,
				`  *) printf '%s' '${warn}' >&2; printf '%s' '${lint}' ;;`,
				"esac",
			]);
		}

		it.each([
			[
				"yamllint",
				yamllintRunner,
				".yamllint",
				"extends: default\n",
				"a.yaml",
				"",
			],
			["ruff", ruffRunner, "ruff.toml", "force-exclude = true\n", "a.py", "[]"],
			[
				"sqlfluff",
				sqlfluffRunner,
				".sqlfluffignore",
				"a.sql\n",
				"a.sql",
				"[]",
				"WARNING    Exact file path a.sql was given but it was ignored by an ignore pattern set in .sqlfluff",
			],
			["biome", biomeRunner, "biome.json", "{}\n", "a.js", BIOME_IGNORED],
		] as const)(
			"%s: an ignored file is skipped, not clean",
			async (tool, runner, config, configBody, name, lint, warn?: string) => {
				write(config, configBody);
				linter(tool, lint, "", warn);
				const { result, row } = await dispatch(write(name, "a\n"), runner);
				expect(row?.skipReason).toBe("no-files-matched");
				expect(result.verdict.checked).toBe(false);
				expect(result.output).not.toContain("analysis unavailable");
			},
		);

		it.each([
			[
				"yamllint",
				yamllintRunner,
				".yamllint",
				"extends: default\n",
				"a.yaml",
				"",
			],
			["ruff", ruffRunner, "ruff.toml", "force-exclude = true\n", "a.py", "[]"],
			// Without the warning, an empty report under an ignore file is clean.
			["sqlfluff", sqlfluffRunner, ".sqlfluffignore", "b.sql\n", "a.sql", "[]"],
			// yamllint's `yaml-files` lists lower case only, so it is not asked.
			[
				"yamllint",
				yamllintRunner,
				".yamllint",
				"extends: default\n",
				"a.YAML",
				"",
			],
		] as const)(
			"%s: a file the run analysed stays clean",
			async (tool, runner, config, configBody, name, lint) => {
				write(config, configBody);
				linter(tool, lint, name.endsWith(".YAML") ? "" : name);
				const { row } = await dispatch(write(name, "a\n"), runner);
				expect(row?.status).toBe("succeeded");
			},
		);

		/** A cargo whose one unit read `sources`, printing `messages` first. */
		function cargo(
			sources: string[],
			messages: string[] = [],
			{ exit = 0, src = "src/lib.rs", name = "libsmall-abc.rmeta" } = {},
		) {
			const out = path.join(env.tmpDir, "out", "small-abc");
			const depName = name.startsWith("build-script-")
				? "build_script_build-abc.d"
				: "small-abc.d";
			write(
				`out/small-abc/${depName}`,
				`x.d: ${sources.join(" ")}\n\n${sources.map((s) => `${s}:`).join("\n")}\n`,
			);
			const artifact = JSON.stringify({
				reason: "compiler-artifact",
				target: { src_path: path.join(env.tmpDir, src) },
				filenames: [path.join(out, name)],
			});
			const stream = write(
				"out/stream.jsonl",
				[...messages, artifact, '{"reason":"build-finished"}', ""].join("\n"),
			);
			stub("cargo", [
				`echo "$*" >> '${path.join(env.tmpDir, "cargo-args")}'`,
				'case "$*" in',
				"  *--version*) echo clippy 0.1.100 ;;",
				`  *) cat '${stream}'; exit ${exit} ;;`,
				"esac",
			]);
			write("Cargo.toml", '[package]\nname = "small"\n');
		}

		const message = (level: string, file: string) =>
			JSON.stringify({
				reason: "compiler-message",
				message: {
					code: { code: "clippy::needless_return" },
					level,
					message: "unneeded `return` statement",
					spans: [{ file_name: file, line_start: 1, column_start: 37 }],
				},
			});

		/** The clippy runner beside a server that answered clean. */
		async function dispatchBesideLsp(file: string) {
			const ctx = createDispatchContext(
				file,
				env.tmpDir,
				{ getFlag: () => false },
				new FactStore(),
			);
			const registry = new RunnerRegistry();
			registry.register(clippyRunner);
			registry.register(answersClean("lsp"));
			const result = await dispatchForFile(
				ctx,
				[{ mode: "all", runnerIds: ["lsp", clippyRunner.id] }],
				registry,
			);
			const row = result.latencyReport?.runners.find(
				(r) => r.runnerId === clippyRunner.id,
			);
			return { result, row };
		}

		it("clippy checks test targets and reports their twice-printed finding once", async () => {
			const twice = message("warning", "tests/it.rs");
			cargo(["tests/it.rs"], [twice, twice], { src: "tests/it.rs" });
			const { row } = await dispatch(
				write("tests/it.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(
				fs.readFileSync(path.join(env.tmpDir, "cargo-args"), "utf8"),
			).toContain("--all-targets");
			expect(row?.diagnosticCount).toBe(1);
		});

		it("clippy says a file no compiled target includes, also beside a clean server", async () => {
			cargo(["src/lib.rs"]);
			const file = write("src/orphan.rs", "fn a() {}\n");
			const first = await dispatchBesideLsp(file);
			const second = await dispatchBesideLsp(file);
			expect(first.row?.skipReason).toBe("not-compiled");
			expect(first.result.output).toContain("no compiled target includes");
			expect(second.result.output).not.toContain("no compiled target includes");
			const lib = await dispatch(
				write("src/lib.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(lib.row?.status).toBe("succeeded");
		});

		it("clippy says the build failed when it never reached the file", async () => {
			cargo(["src/lib.rs"], [message("error", "src/lib.rs")], { exit: 101 });
			const { row } = await dispatch(
				write("tests/it.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(row?.skipReason).toBe("build-failed");
		});

		it.each([
			[
				"a `#[path]` module",
				["src/lib.rs", "src/../other/p.rs"],
				"other/p.rs",
				{},
			],
			[
				"a build script's module",
				["build.rs", "helper.rs"],
				"helper.rs",
				{ src: "build.rs", name: "build-script-build" },
			],
		] as const)(
			"clippy reads %s as compiled",
			async (_, sources, file, opts) => {
				cargo([...sources], [], opts);
				const { row } = await dispatch(
					write(file, "fn a() {}\n"),
					clippyRunner,
				);
				expect(row?.status).toBe("succeeded");
				// The dep-info was read, not merely absent.
				const orphan = await dispatch(
					write("src/orphan.rs", "fn a() {}\n"),
					clippyRunner,
				);
				expect(orphan.row?.skipReason).toBe("not-compiled");
			},
		);

		it("clippy does not read a same-named file elsewhere as compiled", async () => {
			cargo(["src/lib.rs"]);
			const { row } = await dispatch(
				write("vendor/src/lib.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(row?.skipReason).toBe("not-compiled");
		});

		it("says a timed-out linter did not run, once, beside a clean primary", async () => {
			const started = path.join(env.tmpDir, "ruff-started");
			stub("ruff", [
				'case "$*" in',
				"  *--version*) echo ruff 9.9.9 ;;",
				`  *) : > '${started}'; exec sleep 30 ;;`,
				"esac",
			]);
			const file = write("a.py", "a = 1\n");
			const run = async () => {
				const ctx = createDispatchContext(
					file,
					env.tmpDir,
					{ getFlag: () => false },
					new FactStore(),
				);
				const registry = new RunnerRegistry();
				registry.register({ ...ruffRunner, timeoutMs: 120_000 });
				registry.register(answersClean("pyright"));
				return dispatchForFile(
					ctx,
					[{ mode: "all", runnerIds: ["pyright", ruffRunner.id] }],
					registry,
				);
			};
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const pending = run();
				await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), {
					timeout: 10_000,
				});
				await vi.advanceTimersByTimeAsync(31_000);
				const first = await pending;
				const second = await run();
				expect(first.output).toContain("ruff-lint: its run timed out");
				expect(second.output).not.toContain("its run timed out");
			} finally {
				vi.useRealTimers();
			}
		});

		it("says a paused linter did not run, once, and reasons every skip", async () => {
			linter("yamllint", "", "");
			noteSpawnTimeout({
				tool: "yamllint",
				command: "yamllint",
				phase: "lint",
			});
			const file = write("a.yaml", "a: 1\n");
			const first = await dispatch(file, yamllintRunner);
			const second = await dispatch(file, yamllintRunner);
			expect(first.row?.skipReason).toBe("paused-after-timeout");
			expect(second.row?.skipReason).toBe("paused-after-timeout");
			expect(first.result.output).toContain("yamllint: its run timed out");
			expect(second.result.output).not.toContain("yamllint: its run timed out");
		});
	},
);
