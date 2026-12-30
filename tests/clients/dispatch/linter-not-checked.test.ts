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
import type { RunnerDefinition } from "../../../clients/dispatch/types.js";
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

		/** A cargo whose one unit read `source`, printing `messages` first. */
		function cargo(source: string, messages: string[] = []) {
			const out = path.join(env.tmpDir, "out");
			write("out/small-abc.d", `x.d: ${source}\n\n${source}:\n`);
			const artifact = JSON.stringify({
				reason: "compiler-artifact",
				filenames: [path.join(out, "libsmall-abc.rmeta")],
			});
			const stream = write(
				"out/stream.jsonl",
				[...messages, artifact, '{"reason":"build-finished"}', ""].join("\n"),
			);
			stub("cargo", [
				`echo "$*" >> '${path.join(env.tmpDir, "cargo-args")}'`,
				'case "$*" in',
				"  *--version*) echo clippy 0.1.100 ;;",
				`  *) cat '${stream}' ;;`,
				"esac",
			]);
			write("Cargo.toml", '[package]\nname = "small"\n');
		}

		const warning = JSON.stringify({
			reason: "compiler-message",
			message: {
				code: { code: "clippy::needless_return" },
				level: "warning",
				message: "unneeded `return` statement",
				spans: [{ file_name: "tests/it.rs", line_start: 1, column_start: 37 }],
			},
		});

		it("clippy checks test targets and reports their twice-printed finding once", async () => {
			cargo("tests/it.rs", [warning, warning]);
			const { row } = await dispatch(
				write("tests/it.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(
				fs.readFileSync(path.join(env.tmpDir, "cargo-args"), "utf8"),
			).toContain("--all-targets");
			expect(row?.diagnosticCount).toBe(1);
		});

		it("clippy skips a file no target compiled, and reads a compiled one clean", async () => {
			cargo("src/lib.rs");
			const orphan = await dispatch(
				write("src/orphan.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(orphan.row?.skipReason).toBe("no-files-matched");
			const lib = await dispatch(
				write("src/lib.rs", "fn a() {}\n"),
				clippyRunner,
			);
			expect(lib.row?.status).toBe("succeeded");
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
			expect(first.result.output).toContain("yamllint: its spawn timed out");
			expect(second.result.output).not.toContain(
				"yamllint: its spawn timed out",
			);
		});
	},
);
