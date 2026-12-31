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
	type RunnerVerdict,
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

		/** yamllint before 1.29: argparse refuses the listing option. */
		function oldYamllint(listing: string[]) {
			stub("yamllint", [
				'case "$*" in',
				"  *--version*) echo 'yamllint 1.28.0' ;;",
				`  *--list-files*) echo x >> '${path.join(env.tmpDir, "listings")}'`,
				...listing,
				"  *) : ;;",
				"esac",
			]);
		}

		async function lintTwice(file: string) {
			const facts = new FactStore();
			const registry = new RunnerRegistry();
			registry.register(yamllintRunner);
			const rows = [];
			for (let edit = 0; edit < 2; edit++) {
				const result = await dispatchForFile(
					createDispatchContext(
						file,
						env.tmpDir,
						{ getFlag: () => false },
						facts,
					),
					[{ mode: "all", runnerIds: [yamllintRunner.id] }],
					registry,
				);
				rows.push({
					output: result.output,
					row: result.latencyReport?.runners[0],
				});
			}
			const listings = fs
				.readFileSync(path.join(env.tmpDir, "listings"), "utf8")
				.trim()
				.split("\n").length;
			return { rows, listings };
		}

		it("lets yamllint without --list-files decide by its own run, asking once", async () => {
			write(".yamllint", "extends: default\n");
			oldYamllint([
				"    echo 'usage: yamllint' >&2",
				"    echo 'yamllint: error: unrecognized arguments: --list-files' >&2",
				"    exit 2 ;;",
			]);
			const { rows, listings } = await lintTwice(write("a.yaml", "a: 1\n"));
			expect(rows.map((r) => r.row?.status)).toEqual([
				"succeeded",
				"succeeded",
			]);
			expect(rows.map((r) => r.output).join("")).not.toContain(
				"analysis unavailable",
			);
			expect(listings).toBe(1);
		});

		it("keeps any other listing failure not checked", async () => {
			write(".yamllint", "extends: default\n");
			oldYamllint(["    echo 'invalid config' >&2; exit 2 ;;"]);
			const { rows, listings } = await lintTwice(write("a.yaml", "a: 1\n"));
			expect(rows.map((r) => r.row?.status)).not.toContain("succeeded");
			expect(listings).toBe(2);
		});

		/** What one cargo run prints: a unit that read `sources`. */
		interface CargoPass {
			sources: string[];
			messages?: string[];
			exit?: number;
			src?: string;
			name?: string;
		}

		/** `plain` answers `cargo clippy`; `wide` answers `--all-targets`. */
		function cargo(plain: CargoPass, wide: CargoPass = plain) {
			const stream = (tag: string, pass: CargoPass) => {
				const {
					sources,
					messages = [],
					src = "src/lib.rs",
					name = "libsmall-abc.rmeta",
				} = pass;
				const out = path.join(env.tmpDir, "out", tag, "small-abc");
				const depName = name.startsWith("build-script-")
					? "build_script_build-abc.d"
					: "small-abc.d";
				// rustc escapes each space in a dep-info path, phony lines too.
				const escaped = sources.map((s) => s.replaceAll(" ", "\\ "));
				write(
					`out/${tag}/small-abc/${depName}`,
					`x.d: ${escaped.join(" ")}\n\n${escaped.map((s) => `${s}:`).join("\n")}\n`,
				);
				const artifact = JSON.stringify({
					reason: "compiler-artifact",
					target: { src_path: path.join(env.tmpDir, src) },
					filenames: [path.join(out, name)],
				});
				return write(
					`out/${tag}.jsonl`,
					[...messages, artifact, '{"reason":"build-finished"}', ""].join("\n"),
				);
			};
			stubCargo(
				stream("plain", plain),
				stream("wide", wide),
				plain.exit,
				wide.exit,
			);
		}

		function stubCargo(plain: string, wide: string, exit = 0, wideExit = 0) {
			stub("cargo", [
				'case "$*" in',
				"  *--version*) echo clippy 0.1.100; exit 0 ;;",
				"esac",
				`echo "$*" >> '${path.join(env.tmpDir, "cargo-args")}'`,
				'case "$*" in',
				`  *--all-targets*) cat '${wide}'; exit ${wideExit} ;;`,
				`  *) cat '${plain}'; exit ${exit} ;;`,
				"esac",
			]);
			write("Cargo.toml", '[package]\nname = "small"\n');
		}

		const cargoRuns = () =>
			fs
				.readFileSync(path.join(env.tmpDir, "cargo-args"), "utf8")
				.trim()
				.split("\n");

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

		it("clippy widens to test targets only for a file the plain run skipped", async () => {
			const twice = message("warning", "tests/it.rs");
			cargo(
				{ sources: ["src/lib.rs"] },
				{
					sources: ["tests/it.rs"],
					messages: [twice, twice],
					src: "tests/it.rs",
				},
			);
			const { row } = await dispatch(
				write("tests/it.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(cargoRuns()).toEqual([
				"clippy --message-format=json -q",
				"clippy --all-targets --message-format=json -q",
			]);
			expect(row?.diagnosticCount).toBe(1);
		});

		// A test unit of a `no_std` crate links std, so `--all-targets` fails a
		// clean file with E0152. The streams are cargo 1.99.1's own.
		it("clippy does not widen a no_std file the plain run compiled", async () => {
			const recorded = (name: string) =>
				write(
					`out/${name}.jsonl`,
					fs
						.readFileSync(
							path.join("tests/fixtures/rust-clippy-no-std", `${name}.jsonl`),
							"utf8",
						)
						.replaceAll("/probe/ns", env.tmpDir),
				);
			stubCargo(recorded("plain"), recorded("all-targets"), 0, 101);
			const { row } = await dispatch(
				write("src/main.rs", "#![no_std]\n"),
				clippyRunner,
			);
			expect(row?.status).toBe("succeeded");
			expect(row?.diagnosticCount).toBe(0);
			expect(cargoRuns()).toHaveLength(1);
		});

		it("clippy says the build failed when only the test build errors elsewhere", async () => {
			// The errored file is real: a finding naming no file is no answer (#6761).
			write("src/lib.rs", "fn lib() {}\n");
			cargo(
				{ sources: ["src/lib.rs"] },
				{
					sources: ["tests/it.rs"],
					src: "tests/it.rs",
					messages: [message("error", "src/lib.rs")],
					exit: 101,
				},
			);
			const { row } = await dispatch(
				write("tests/it.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(row?.skipReason).toBe("build-failed");
			expect(row?.diagnosticCount).toBe(0);
		});

		it("clippy gives the test build only what is left of its budget", async () => {
			cargo({ sources: ["src/lib.rs"] });
			const realNow = Date.now.bind(Date);
			const ran = path.join(env.tmpDir, "cargo-args");
			// The plain run takes 58 of the 60 seconds.
			vi.spyOn(Date, "now").mockImplementation(
				() => realNow() + (fs.existsSync(ran) ? 58_000 : 0),
			);
			try {
				const { row } = await dispatch(
					write("tests/it.rs", "fn a() {}\n"),
					clippyRunner,
				);
				expect(row?.skipReason).toBe("not-tried");
				expect(cargoRuns()).toHaveLength(1);
			} finally {
				vi.mocked(Date.now).mockRestore();
			}
		});

		// Recurrence (#6735 round 2): `not-tried` beside a clean server said nothing.
		it("clippy says it had no time left, once, also beside a clean server", async () => {
			cargo({ sources: ["src/lib.rs"] });
			const realNow = Date.now.bind(Date);
			const ran = path.join(env.tmpDir, "cargo-args");
			vi.spyOn(Date, "now").mockImplementation(
				() => realNow() + (fs.existsSync(ran) ? 58_000 : 0),
			);
			const file = write("tests/it.rs", "fn a() {}\n");
			try {
				const first = await dispatchBesideLsp(file);
				fs.rmSync(ran);
				const second = await dispatchBesideLsp(file);
				expect(first.row?.skipReason).toBe("not-tried");
				expect(first.result.output).toContain("no time left to check it");
				expect(second.result.output).not.toContain("no time left");
			} finally {
				vi.mocked(Date.now).mockRestore();
			}
		});

		it.each([
			[
				"a compiled file in a spaced folder",
				["src/lib.rs", "src/sp ace/c.rs"],
				"src/lib.rs",
				"src/sp ace/c.rs",
				undefined,
			],
			[
				"an orphan in a spaced package",
				["my crate/src/lib.rs"],
				"my crate/src/lib.rs",
				"my crate/src/orphan.rs",
				"not-compiled",
			],
		] as const)(
			"clippy reads %s",
			async (_, sources, src, file, skipReason) => {
				// The dep-info names its sources relative to the workspace root.
				cargo({ sources: [...sources], src });
				const { row } = await dispatch(
					write(file, "fn a() {}\n"),
					clippyRunner,
				);
				expect(row?.skipReason).toBe(skipReason);
			},
		);

		it("clippy says a file no compiled target includes, also beside a clean server", async () => {
			cargo({ sources: ["src/lib.rs"] });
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
			// The errored file is real: a finding naming no file is no answer (#6761).
			write("src/lib.rs", "fn lib() {}\n");
			cargo({
				sources: ["src/lib.rs"],
				messages: [message("error", "src/lib.rs")],
				exit: 101,
			});
			const { row } = await dispatch(
				write("tests/it.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(row?.skipReason).toBe("build-failed");
			// A failed plain run is not widened.
			expect(cargoRuns()).toHaveLength(1);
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
				cargo({ sources: [...sources], ...opts });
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
			cargo({ sources: ["src/lib.rs"] });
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
				// #6475: silent is not clean.
				expect(second.verdict.checked).toBe(false);
			} finally {
				vi.useRealTimers();
			}
		});

		// Recurrence (#6818 review): ruff's 30 s budget lapses before its child's
		// 30 s timeout, and that write read as clean.
		it("does not call the file clean when the runner's own time ran out", async () => {
			let answer = (_: RunnerVerdict) => {};
			const lateAnswer = new Promise<RunnerVerdict>((resolve) => {
				answer = resolve;
			});
			const run = async (name: string, failed: boolean) => {
				const file = write(name, "a = 1\n");
				const ctx = createDispatchContext(
					file,
					env.tmpDir,
					{ getFlag: () => false },
					new FactStore(),
				);
				const registry = new RunnerRegistry();
				registry.register({
					...answersClean("ruff-lint"),
					timeoutMs: 1,
					run: () =>
						failed
							? Promise.resolve({
									status: "failed",
									diagnostics: [],
									semantic: "blocking",
									failureKind: "blocking_diagnostics",
								})
							: lateAnswer,
				});
				registry.register(answersClean("pyright"));
				return dispatchForFile(
					ctx,
					[{ mode: "all", runnerIds: ["pyright", "ruff-lint"] }],
					registry,
				);
			};
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const late = async (name: string) => {
					const pending = run(name, false);
					await vi.advanceTimersByTimeAsync(120_000);
					return pending;
				};
				const first = await late("a.py");
				const second = await late("b.py");
				expect(first.output).toContain("ruff-lint: it did not finish in time");
				expect(first.output).not.toContain("paused");
				expect(second.output).not.toContain("did not finish in time");
				expect(first.verdict.checked).toBe(false);
				expect(second.verdict.checked).toBe(false);
				// A linter that answered with an error did check the file.
				expect((await run("a.py", true)).verdict.checked).toBe(true);
			} finally {
				answer(cleanResult());
				vi.useRealTimers();
			}
		});

		it("does not call a linter paused while its retry is pending", async () => {
			const started = path.join(env.tmpDir, "yamllint-started");
			stub("yamllint", [
				'case "$*" in',
				"  *--version*) echo yamllint 9.9.9 ;;",
				`  *) : > '${started}'; exec sleep 30 ;;`,
				"esac",
			]);
			const file = write("a.yaml", "a: 1\n");
			const ctx = createDispatchContext(
				file,
				env.tmpDir,
				{ getFlag: () => false },
				new FactStore(),
				false,
				undefined,
				undefined,
				1,
			);
			const registry = new RunnerRegistry();
			registry.register({ ...yamllintRunner, timeoutMs: 120_000 });
			registry.register(answersClean("lsp"));
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			try {
				const pending = dispatchForFile(
					ctx,
					[{ mode: "all", runnerIds: ["lsp", yamllintRunner.id] }],
					registry,
				);
				await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), {
					timeout: 10_000,
				});
				await vi.advanceTimersByTimeAsync(16_000);
				const { output, warnings, verdict } = await pending;
				expect(output).toContain("one background retry is pending");
				expect(verdict.checked).toBe(false);
				// #6162: a "not checked" notice is no code-quality warning.
				const notice = warnings.filter((d) =>
					d.id.startsWith("withheld-compile:"),
				);
				expect(notice).toHaveLength(1);
				const { recordFromCodeQualityDiagnostic } =
					await import("../../../clients/code-quality-warnings.js");
				expect(recordFromCodeQualityDiagnostic(notice[0]!, env.tmpDir)).toBe(
					undefined,
				);
				expect(output).not.toContain("so it is paused");
			} finally {
				// The reserved retry runs the stub again; end it too.
				await vi.advanceTimersByTimeAsync(31_000);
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

		// Recurrence (#6475): without Node, markdownlint was skipped, the file read
		// "Markdown clean" and the agent never read the linter's name.
		const lacksNode: RunnerDefinition = {
			...answersClean("markdownlint"),
			run: async () => ({
				status: "skipped",
				diagnostics: [],
				semantic: "none",
				skipReason: "runtime-missing",
			}),
		};
		const finds: RunnerDefinition = {
			...answersClean("pyright"),
			run: async () => ({
				status: "failed",
				diagnostics: [
					{
						id: "bug:1",
						message: "a finding beside the gap",
						filePath: path.join(env.tmpDir, "a.py"),
						line: 1,
						severity: "error",
						semantic: "blocking",
						tool: "pyright",
					},
				],
				semantic: "blocking",
			}),
		};

		async function withoutNode(
			others: RunnerDefinition[],
			session: string,
			name = "a.py",
			dedupeCoverageNotice?: boolean,
		) {
			const made = createDispatchContext(
				write(name, "a\n"),
				env.tmpDir,
				{ getFlag: () => false },
				new FactStore(),
			);
			const ctx = { ...made, sessionId: session };
			const registry = new RunnerRegistry();
			const runners = [...others, lacksNode];
			for (const runner of runners) registry.register(runner);
			return dispatchForFile(
				ctx,
				[{ mode: "all", runnerIds: runners.map((r) => r.id) }],
				registry,
				undefined,
				{ dedupeCoverageNotice },
			);
		}
		const NAMED = "markdownlint: a runtime it needs";

		it.each([
			["another checker answered", [answersClean("pyright")]],
			["no other checker answered", []],
		])(
			"names a linter without its runtime once a session when %s",
			async (_, others) => {
				const first = await withoutNode(others, "s1");
				const second = await withoutNode(others, "s1", "b.py");
				const later = await withoutNode(others, "s2");
				expect(first.output).toContain(NAMED);
				expect(second.output).not.toContain(NAMED);
				expect(later.output).toContain(NAMED);
				// An answer that was already unchecked keeps its own reason.
				if (others.length === 0)
					expect(first.verdict).not.toMatchObject({
						reason: expect.stringContaining("not checked ("),
					});
				expect([first, second, later].map((r) => r.verdict.checked)).toEqual([
					false,
					false,
					false,
				]);
			},
		);

		it("names it on every pull, beside the other linter's findings", async () => {
			for (let pull = 0; pull < 2; pull++) {
				const result = await withoutNode([finds], "s1", "a.py", false);
				expect(result.output).toContain("a finding beside the gap");
				expect(result.output).toContain(NAMED);
			}
		});

		it("says nothing when every linter has its runtime", async () => {
			const result = await dispatch(
				write("a.py", "a\n"),
				answersClean("pyright"),
			);
			expect(result.result.output).not.toContain("a runtime it needs");
			expect(result.result.verdict.checked).toBe(true);
		});
	},
);
