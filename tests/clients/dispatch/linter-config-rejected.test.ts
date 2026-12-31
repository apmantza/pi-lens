/**
 * #6735: a linter whose config was rejected, or that never read the file, must
 * not read as checked and clean. Recurrence: htmlhint, hadolint, taplo, dart,
 * cue, ktlint, elixir-check, yamllint and PSScriptAnalyzer all did.
 *
 * Drives the REAL dispatcher and runners against stub binaries on PATH that
 * replay what the real tools printed (cargo clippy 0.1.100, cue 0.18.1, dart
 * 3.14.5, htmlhint 1.9.2, hadolint 2.19.0 and 2.20.0, taplo 0.10.0, ktlint 2.0.0, Elixir
 * 1.18.6, PSScriptAnalyzer 1.23.0). POSIX-only: shebang stubs.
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
import cueRunner from "../../../clients/dispatch/runners/cue-vet.js";
import dartRunner from "../../../clients/dispatch/runners/dart-analyze.js";
import elixirRunner from "../../../clients/dispatch/runners/elixir-check.js";
import hadolintRunner from "../../../clients/dispatch/runners/hadolint.js";
import htmlhintRunner from "../../../clients/dispatch/runners/htmlhint.js";
import ktlintRunner from "../../../clients/dispatch/runners/ktlint.js";
import psaRunner, {
	resetPsScriptAnalyzerAvailability,
} from "../../../clients/dispatch/runners/psscriptanalyzer.js";
import clippyRunner from "../../../clients/dispatch/runners/rust-clippy.js";
import ruffRunner from "../../../clients/dispatch/runners/ruff.js";
import { PROJECT_FILE_MAX_BYTES } from "../../../clients/bounded-file-read.js";
import taploRunner from "../../../clients/dispatch/runners/taplo.js";
import yamllintRunner from "../../../clients/dispatch/runners/yamllint.js";
import {
	type RunnerDefinition,
	unansweredAtCommit,
} from "../../../clients/dispatch/types.js";
import { formatFile, taploFormatter } from "../../../clients/formatters.js";
import { resetSpawnTimeoutCooldowns } from "../../../clients/spawn-timeout-cooldown.js";
import { yamllintConfigIgnoresFiles } from "../../../clients/tool-config-presence.js";
import { setupTestEnvironment } from "../test-utils.js";

// The real spawn and cooldown, with a short budget for the second question only.
vi.mock("../../../clients/safe-spawn.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../../clients/safe-spawn.js")>();
	const second =
		/analysis_options\.yaml$|^--log-level=debug$|^eval$|^--show-files$|^--list-files$|^--colors$/;
	return {
		...real,
		safeSpawnAsync: (
			...[command, args, options]: Parameters<typeof real.safeSpawnAsync>
		) =>
			real.safeSpawnAsync(
				command,
				args,
				process.env.PI_LENS_TEST_SHORT_SECOND &&
					args.some((arg) => second.test(arg))
					? { ...options, timeout: 500 }
					: options,
			),
	};
});

// lane: dev-box-only on win32 (the stubs are POSIX shebang scripts).
describe.skipIf(process.platform === "win32")(
	"a config the tool rejected, or a file it never read (#6735)",
	() => {
		let env: ReturnType<typeof setupTestEnvironment>;
		let stubDir: string;

		beforeEach(() => {
			resetSpawnTimeoutCooldowns();
			resetPsScriptAnalyzerAvailability();
			clearCoverageNoticeState();
			env = setupTestEnvironment("pi-lens-config-rejected-6735-");
			stubDir = path.join(env.tmpDir, "stub-bin");
			fs.mkdirSync(stubDir, { recursive: true });
			vi.stubEnv("PATH", `${stubDir}${path.delimiter}${process.env.PATH}`);
		});

		afterEach(() => {
			vi.unstubAllEnvs();
			vi.restoreAllMocks();
			resetSpawnTimeoutCooldowns();
			env.cleanup();
		});

		function write(relative: string, content: string): string {
			const file = path.join(env.tmpDir, relative);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, content);
			return file;
		}

		/** A stub binary: `case "$*"` arms, each `<pattern>) <shell> ;;`. */
		function stub(name: string, arms: string[]) {
			fs.writeFileSync(
				path.join(stubDir, name),
				[
					"#!/bin/sh",
					'case "$*" in',
					`  --version|version) echo '${name} 9.9.9' ;;`,
					...arms,
					"esac",
					"",
				].join("\n"),
				{ mode: 0o755 },
			);
		}

		/** Shell that prints `text` (stored in a file, so no quoting) and exits. */
		function say(text: string, exit = 0, stream: 1 | 2 = 1): string {
			const file = write(`out/${Math.random().toString(36).slice(2)}`, text);
			return `cat '${file}' >&${stream}; exit ${exit}`;
		}

		async function dispatch(
			file: string,
			runner: RunnerDefinition,
			facts = new FactStore(),
		) {
			const ctx = createDispatchContext(
				file,
				env.tmpDir,
				{ getFlag: () => false },
				facts,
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

		const HADOLINT_REFUSED =
			"\"Error parsing your config file in  '/p/.hadolint.yaml':\\nUnexpected '\\n'\\n\"\n";
		function hadolint(findings: string) {
			stub("hadolint", [
				`  *) ${say(HADOLINT_REFUSED, 0, 2).replace("; exit 0", "")}; ${say(findings)} ;;`,
			]);
		}

		it("says a rejected config once per content, naming the file and line", async () => {
			hadolint("[]\n");
			const config = write(".hadolint.yaml", "ignored: [\n");
			const file = write("Dockerfile", "FROM a\n");
			const run = () => dispatch(file, hadolintRunner);
			const first = await run();
			expect(first.row?.skipReason).toBe("config-rejected");
			expect(first.result.verdict.checked).toBe(false);
			expect(first.result.output).toContain("hadolint rejected /p/");
			expect(first.result.output).toContain("Error parsing your config file");
			expect((await run()).result.output).not.toContain("hadolint rejected");
			expect(config).toBeTruthy();
		});

		// hadolint 2.20.0 on `ignored: [`: exit 1, unquoted, no report. Recurrence:
		// it read as `did-not-run`, which the commit gate refuses every time.
		const HADOLINT_220_REFUSED = [
			"Error parsing your config file in  '/p/.hadolint.yaml':",
			"It should contain one of the keys 'override', 'ignored'",
			"or 'trustedRegistries'. For example:",
			"",
			"ignored:",
			"\t- DL3000",
			"",
			"Unexpected '",
			"'",
			"",
		].join("\n");

		it.each(["/p/.hadolint.yaml", "/p/O'Brien/.hadolint.yaml"])(
			"names %s, which hadolint 2.20 refuses, and the commit gate accepts it",
			async (config) => {
				const refusal = HADOLINT_220_REFUSED.replace(
					"/p/.hadolint.yaml",
					config,
				);
				stub("hadolint", [`  *) ${say(refusal, 1, 2)} ;;`]);
				const { row, result } = await dispatch(
					write("Dockerfile", "FROM a\n"),
					hadolintRunner,
				);
				expect(row?.skipReason).toBe("config-rejected");
				expect(result.output).toContain(`hadolint rejected ${config}`);
				expect(unansweredAtCommit("hadolint", row)?.accepts).toBe(
					"config-rejected",
				);
			},
		);

		it.each([
			["unknown wording", "Error reading your config\n", "exit 1"],
			// Cut short: whatever it said first, the run did not finish.
			["a refusal from a killed run", HADOLINT_220_REFUSED, "kill -TERM $$"],
		])("hadolint: %s stays a failed run", async (_, stderr, end) => {
			const printed = say(stderr, 0, 2).replace("exit 0", () => end);
			stub("hadolint", [`  *) ${printed} ;;`]);
			const { row } = await dispatch(
				write("Dockerfile", "FROM a\n"),
				hadolintRunner,
			);
			expect(row?.skipReason).not.toBe("config-rejected");
			expect(unansweredAtCommit("hadolint", row)?.refuseOnce).toBe(false);
		});

		it("delivers findings from a default-settings run beside the notice", async () => {
			hadolint(
				'[{"code":"DL3007","message":"pin it","line":1,"level":"warning"}]\n',
			);
			const { row, result } = await dispatch(
				write("Dockerfile", "FROM a\n"),
				hadolintRunner,
			);
			expect(row?.diagnosticCount).toBe(1);
			expect(result.output).toContain("It ran on its default settings.");
		});

		it("tells a changed, still broken config again", async () => {
			const config = write(".taplo.toml", "a = = 1\n");
			stub("taplo", [
				`  *) ${say(` INFO taplo:load_config: found configuration file path="${config}"\n WARN taplo:load_config: invalid configuration file error=TOML parse error at line 1, column 5\n`, 0, 2)} ;;`,
			]);
			const file = write("a.toml", "a = 1\n");
			const run = async () => (await dispatch(file, taploRunner)).result.output;
			expect(await run()).toContain(`taplo rejected ${config}`);
			expect(await run()).not.toContain("taplo rejected");
			fs.writeFileSync(config, "a = = 2\n");
			expect(await run()).toContain(`taplo rejected ${config}`);
			// #6735 round 3: a config over the read limit is not read whole, so it
			// is known by the tool's words.
			fs.writeFileSync(config, "#".repeat(PROJECT_FILE_MAX_BYTES + 1));
			expect(await run()).toContain(`taplo rejected ${config}`);
			fs.appendFileSync(config, "#");
			expect(await run()).not.toContain("taplo rejected");
		});

		it.each(["a.html", "[id].html"])(
			"htmlhint: %s is linted with its .htmlhintrc",
			async (name) => {
				const config = write(".htmlhintrc", "{\n");
				// Only a run told which config to read sees it: stdin searches from cwd.
				stub("htmlhint", [
					`  *--config\\ ${config}*) ${say(`\n   Config could not be parsed: ${config}\n\n`)} ;;`,
					"  *) : ;;",
				]);
				const { row, result } = await dispatch(
					write(name, "<p></p>\n"),
					htmlhintRunner,
				);
				expect(row?.skipReason).toBe("config-rejected");
				expect(result.output).toContain(`htmlhint rejected ${config}`);
			},
		);

		it.each([
			[
				"module.cue with a position",
				"invalid module file syntax: expected ']', found 'EOF':\n    ./cue.mod/module.cue:1:11\n",
			],
			[
				"a module header with no position",
				"no language version declared in module.cue; run 'cue mod fix'\n",
			],
		])("cue: %s is not clean", async (_, stderr) => {
			write("cue.mod/module.cue", "module: [\n");
			stub("cue", [`  *) ${say(stderr, 1, 2)} ;;`]);
			const { row } = await dispatch(write("a.cue", "package a\n"), cueRunner);
			expect(row?.skipReason).toBe("config-rejected");
		});

		it("cue: a syntax error in the edited module.cue stays a blocking finding", async () => {
			stub("cue", [
				`  *) ${say("invalid module file syntax: expected ']', found 'EOF':\n    ./module.cue:2:23\n", 1, 2)} ;;`,
			]);
			const { row, result } = await dispatch(
				write("cue.mod/module.cue", "module: [\n"),
				cueRunner,
			);
			expect(row?.skipReason).toBeUndefined();
			expect(row?.diagnosticCount).toBe(1);
			expect(result.hasBlockers).toBe(true);
		});

		it("cue: an error that names only a sibling stays clean", async () => {
			stub("cue", [
				`  *) ${say("b: conflicting values:\n    ./other.cue:3:4\n", 1, 2)} ;;`,
			]);
			write("other.cue", "package a\n");
			const { row } = await dispatch(write("a.cue", "package a\n"), cueRunner);
			expect(row?.status).toBe("succeeded");
		});

		it.each([
			[
				"a parse error is rejected",
				"ERROR|COMPILE_TIME_ERROR|PARSE_ERROR|OPTIONS|2|1|0|Expected node content.\n",
				"config-rejected",
			],
			[
				"a missing include is not",
				"WARNING|STATIC_WARNING|INCLUDE_FILE_NOT_FOUND|OPTIONS|1|1|0|x\n",
				undefined,
			],
		])("dart options: %s", async (_, answer, reason) => {
			const options = write("analysis_options.yaml", "analyzer: [\n");
			stub("dart", [
				`  *analysis_options.yaml) ${say(answer.replace("OPTIONS", options), 3)} ;;`,
				"  *) : ;;",
			]);
			const { row } = await dispatch(
				write("a.dart", "void main() {}\n"),
				dartRunner,
			);
			expect(row?.skipReason).toBe(reason);
		});

		it.each([
			["is asked again, then not checked", "", "read-unconfirmed"],
			[
				"is asked again and answers",
				"found files total=1 excluded=0",
				undefined,
			],
		])(
			"taplo: a run that lost its count line %s",
			async (_, second, reason) => {
				const runs = path.join(env.tmpDir, "runs");
				stub("taplo", [
					`  *) echo x >> '${runs}'; [ $(wc -l < '${runs}') -gt 1 ] && echo '${second}' >&2; exit 0 ;;`,
				]);
				const { row } = await dispatch(write("a.toml", "a = 1\n"), taploRunner);
				expect(row?.skipReason).toBe(reason);
				expect(fs.readFileSync(runs, "utf8").trim().split("\n")).toHaveLength(
					2,
				);
			},
		);

		it.each([
			["", "skipped", "taplo: did not say whether it read the file"],
			["found files total=1 excluded=1", "skipped", "taplo: read no file"],
			["found files total=1 excluded=0", "unchanged", undefined],
		])(
			"taplo fmt whose second answer is '%s' is %s",
			async (second, outcome, error) => {
				const runs = path.join(env.tmpDir, "fmt-runs");
				stub("taplo", [
					`  *) echo x >> '${runs}'; [ $(wc -l < '${runs}') -gt 1 ] && echo '${second}' >&2; exit 0 ;;`,
				]);
				// The command resolution is the host boundary here; the rest is real.
				write("taplo.toml", "");
				const formatter = {
					...taploFormatter,
					resolveCommand: async () => [path.join(stubDir, "taplo"), "fmt"],
				};
				const result = await formatFile(write("a.toml", "a = 1\n"), formatter);
				expect(result.outcome).toBe(outcome);
				expect(result.error).toBe(error);
				expect(fs.readFileSync(runs, "utf8").trim().split("\n")).toHaveLength(
					2,
				);
			},
		);

		function ktlint(lint: string, debug: string) {
			stub("ktlint", [`  *log-level=debug*) ${debug} ;;`, `  *) ${lint} ;;`]);
		}

		// 99 is outside ktlint's exit table: the refusal still wins (#6475).
		it.each([1, 99])(
			"ktlint: a refused .editorconfig is a rejected config at exit %i",
			async (exit) => {
				const config = write(".editorconfig", "[*.{kt\n");
				ktlint(
					say(
						`Exception in thread "main" java.util.concurrent.ExecutionException: org.ec4j.core.parser.ParseException: path:${config}:3:3: Glob pattern not closed.\n`,
						exit,
						2,
					),
					":",
				);
				const { row, result } = await dispatch(
					write("A.kt", "class A\n"),
					ktlintRunner,
				);
				expect(row?.skipReason).toBe("config-rejected");
				expect(result.output).toContain(`ktlint rejected ${config}`);
			},
		);

		it.each([
			[
				"disabled is not analysed",
				"x DEBUG io.github.ktlint.core.rule.engine.internal.VisitorProvider -- Skipping file as no enabled rules are found to be executed\n[\n]\n",
				"no-files-matched",
			],
			["enabled stays clean", "[\n]\n", undefined],
		])("ktlint: %s", async (_, debug, reason) => {
			write(".editorconfig", "[*.kt]\nktlint = disabled\n");
			ktlint(say("[\n]\n"), say(debug));
			const { row } = await dispatch(write("A.kt", "class A\n"), ktlintRunner);
			expect(row?.skipReason).toBe(reason);
		});

		it.each([
			["a compiled file stays clean", "lib/a.ex", undefined],
			["a file outside elixirc_paths", "test/a.exs", "no-files-matched"],
			["mix.exs itself", "mix.exs", undefined],
		])("elixir: %s", async (_, name, reason) => {
			write("mix.exs", "defmodule D.MixProject do end\n");
			stub("mix", ["  eval*) echo lib ;;", "  compile*) : ;;"]);
			const { row } = await dispatch(write(name, "x\n"), elixirRunner);
			expect(row?.skipReason).toBe(reason);
		});

		it("elixir: a mix.exs that does not load is a rejected config", async () => {
			write("mix.exs", "defmodule D do\n");
			stub("mix", [
				`  compile*) ${say("** (TokenMissingError) token missing on mix.exs:1:30:\n    (mix 1.18.6) lib/mix/cli.ex:58: Mix.CLI.load_mix_exs/1\n", 1, 2)} ;;`,
			]);
			const { row, result } = await dispatch(
				write("lib/a.ex", "x\n"),
				elixirRunner,
			);
			expect(row?.skipReason).toBe("config-rejected");
			expect(result.output).toContain("TokenMissingError");
		});

		it.each([
			[
				"ktlint",
				ktlintRunner,
				".editorconfig",
				"A.kt",
				["  *log-level=debug*) echo x; exit 1 ;;", "  *) echo '[]' ;;"],
			],
			[
				"mix",
				elixirRunner,
				"mix.exs",
				"lib/a.ex",
				["  eval*) echo lib; exit 1 ;;", "  *) : ;;"],
			],
			[
				"yamllint",
				yamllintRunner,
				".yamllint",
				"a.yaml",
				["  *--list-files*) echo a.yaml; exit 1 ;;", "  *) : ;;"],
			],
		])(
			"%s: a second question that fails is unchecked",
			async (tool, runner, config, name, arms) => {
				write(config, "ktlint\n");
				stub(tool, arms);
				const { row } = await dispatch(write(name, "x\n"), runner);
				expect(row?.skipReason).toBe("read-unconfirmed");
			},
		);

		// Recurrence (#6735 round 2): a slow second question paused the linter.
		it.each([
			[
				"dart",
				dartRunner,
				"analysis_options.yaml",
				"a.dart",
				["  *analysis_options.yaml) echo x; exec sleep 20 ;;", "  *) : ;;"],
			],
			[
				"ktlint",
				ktlintRunner,
				".editorconfig",
				"A.kt",
				["  *log-level=debug*) exec sleep 20 ;;", "  *) echo '[]' ;;"],
			],
			[
				"mix",
				elixirRunner,
				"mix.exs",
				"lib/a.ex",
				["  eval*) exec sleep 20 ;;", "  *) : ;;"],
			],
			[
				"ruff",
				ruffRunner,
				"ruff.toml",
				"a.py",
				["  *--show-files*) exec sleep 20 ;;", "  *) echo '[]' ;;"],
			],
			[
				"yamllint",
				yamllintRunner,
				".yamllint",
				"a.yaml",
				["  *--list-files*) exec sleep 20 ;;", "  *) : ;;"],
			],
			[
				"taplo",
				taploRunner,
				"taplo.toml",
				"a.toml",
				[
					"  *) echo x >> runs; [ $(( $(wc -l < runs) % 2 )) = 0 ] && exec sleep 20; exit 0 ;;",
				],
			],
		])(
			"%s: a second question that times out is unchecked and pauses nothing",
			async (tool, runner, config, name, arms) => {
				vi.stubEnv("PI_LENS_TEST_SHORT_SECOND", "1");
				write(config, "ktlint\n");
				stub(tool, arms);
				const file = write(name, "x\n");
				for (let turn = 0; turn < 2; turn += 1) {
					const { row } = await dispatch(file, runner);
					expect(row?.skipReason).toBe("read-unconfirmed");
					expect(row?.spawnTimedOut).toBeUndefined();
				}
			},
			20_000,
		);

		it("psscriptanalyzer: a refused settings file is not clean", async () => {
			stub("pwsh", [
				`  *-File*) ${say('{"SettingsError":"Settings file is invalid because it does not contain a hashtable."}\n')} ;;`,
				"  *) : ;;",
			]);
			const { row, result } = await dispatch(
				write("a.ps1", "gci\n"),
				psaRunner,
			);
			expect(row?.skipReason).toBe("config-rejected");
			expect(result.output).toContain("does not contain a hashtable");
		});

		it.each([
			["an ignore key", "ignore: |\n  a.yaml\n", "read-unconfirmed"],
			[
				"an ignore key in a local extends",
				"extends: ./base.yml\n",
				"read-unconfirmed",
			],
			["no ignore key", "extends: default\n", undefined],
		])("yamllint without a listing, %s", async (_, config, reason) => {
			write(".yamllint", config);
			write("base.yml", "ignore-from-file: .gitignore\n");
			stub("yamllint", [
				"  *--list-files*) echo 'error: unrecognized arguments: --list-files' >&2; exit 2 ;;",
				"  *) : ;;",
			]);
			const { row } = await dispatch(write("a.yaml", "a: 1\n"), yamllintRunner);
			expect(row?.skipReason).toBe(reason);
		});

		function cargoProject() {
			write("Cargo.toml", '[package]\nname = "p"\n');
		}

		it("clippy: a clippy.toml it cannot read is a rejected config", async () => {
			cargoProject();
			const config = write("clippy.toml", "msrv = x\n");
			stub("cargo", [
				"  clippy\\ --version) : ;;",
				`  *) ${say(`{"reason":"compiler-message","message":{"message":"string values must be quoted, expected literal string","level":"error","spans":[{"file_name":"${config}","line_start":1,"column_start":8}]}}\n`, 101)} ;;`,
			]);
			const { row, result } = await dispatch(
				write("src/lib.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(row?.skipReason).toBe("config-rejected");
			expect(result.output).toContain(`rust-clippy rejected ${config}`);
		});

		it("clippy: a cut-short run did not run, whatever it said about clippy.toml", async () => {
			cargoProject();
			const config = write("clippy.toml", "msrv = x\n");
			stub("cargo", [
				"  clippy\\ --version) : ;;",
				`  *) ${say(`{"reason":"compiler-message","message":{"message":"bad","level":"error","spans":[{"file_name":"${config}","line_start":1,"column_start":8}]}}\n`).replace("; exit 0", "")}; kill -KILL $$ ;;`,
			]);
			const { row } = await dispatch(
				write("src/lib.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(row?.status).toBe("skipped");
			expect(row?.skipReason).not.toBe("config-rejected");
		});

		it("yamllint: a relative extends resolves against the runner's folder", () => {
			const config = write("sub/.yamllint", "extends: ./base.yml\n");
			write("base.yml", "ignore: |\n  a.yaml\n");
			const dir = path.dirname(config);
			expect(yamllintConfigIgnoresFiles(dir, env.tmpDir)).toBe(true);
			expect(yamllintConfigIgnoresFiles(dir, dir)).toBe(false);
		});

		it("taplo fmt that rewrote the file is not asked again", async () => {
			const runs = path.join(env.tmpDir, "fmt-runs");
			write("taplo.toml", "");
			const file = write("a.toml", "a=1\n");
			stub("taplo", [`  *) echo x >> '${runs}'; echo 'a = 1' > '${file}' ;;`]);
			const result = await formatFile(file, {
				...taploFormatter,
				resolveCommand: async () => [path.join(stubDir, "taplo"), "fmt"],
			});
			expect(result.outcome).toBe("formatted");
			expect(fs.readFileSync(runs, "utf8").trim().split("\n")).toHaveLength(1);
		});

		it("clippy: a run that built nothing is not clean", async () => {
			cargoProject();
			stub("cargo", [
				"  clippy\\ --version) : ;;",
				`  *) ${say('{"reason":"build-finished","success":true}\n')} ;;`,
			]);
			const { row } = await dispatch(
				write("tests/it.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(row?.skipReason).toBe("not-compiled");
		});

		it("clippy: a test build that times out pauses nothing and is not retried", async () => {
			cargoProject();
			const dep = write("target/lib-1.d", `${env.tmpDir}/src/lib.rs:\n`);
			const artifact = `{"reason":"compiler-artifact","target":{"src_path":"${env.tmpDir}/src/lib.rs"},"filenames":["${path.join(path.dirname(dep), "libp-1.rmeta")}"]}\n`;
			fs.renameSync(dep, path.join(path.dirname(dep), "p-1.d"));
			const wide = path.join(env.tmpDir, "wide-runs");
			const ran = path.join(env.tmpDir, "plain-ran");
			stub("cargo", [
				"  clippy\\ --version) : ;;",
				`  *--all-targets*) echo x >> '${wide}'; exec sleep 30 ;;`,
				`  *) echo x > '${ran}'; ${say(`${artifact}{"reason":"build-finished"}\n`)} ;;`,
			]);
			const realNow = Date.now.bind(Date);
			// The plain run takes 54 of the 60 seconds.
			vi.spyOn(Date, "now").mockImplementation(
				() => realNow() + (fs.existsSync(ran) ? 54_000 : 0),
			);
			const facts = new FactStore();
			const file = write("tests/it.rs", "fn a() {}\n");
			const first = await dispatch(file, clippyRunner, facts);
			expect(first.row?.skipReason).toBe("not-tried");
			expect(first.row?.spawnTimedOut).toBeUndefined();
			fs.rmSync(ran);
			const second = await dispatch(file, clippyRunner, facts);
			expect(second.row?.skipReason).toBe("not-tried");
			expect(fs.readFileSync(wide, "utf8").trim().split("\n")).toHaveLength(1);
		}, 90_000);
	},
);
