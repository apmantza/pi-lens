import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDispatchAvailabilityState } from "../../../../clients/dispatch/runners/utils/runner-helpers.js";
import { runAutofix } from "../../../../clients/pipeline.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../../clients/project-trust.js";

// #5851 Maintainer Decision 1 constraint 4: native Windows .cmd shim test
// driving runAutofix's bound-path resolution and real shim execution on the
// Windows CI lane, so probe and write bind the exact same .cmd command.
// The real children (cmd.exe, powershell.exe via the shim) are admitted by
// the #5100 run-time ledger (real-spawn-observed.json): the static census
// names no spawn literal here — production safe-spawn starts them — and the
// shim execution is the subject, so removing the spawns would test nothing.
// lane: windows-vitest
describe.runIf(process.platform === "win32")(
	"Windows .cmd shim binding for bound-path autofix (#5851)",
	() => {
		let tmpDir: string;
		let projectDir: string;
		let binDir: string;
		let logFile: string;

		beforeEach(() => {
			tmpDir = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-win-bound-shim-"),
			);
			projectDir = path.join(tmpDir, "project");
			binDir = path.join(tmpDir, "bin");
			logFile = path.join(tmpDir, "invocations.jsonl");
			fs.mkdirSync(projectDir, { recursive: true });
			fs.mkdirSync(binDir, { recursive: true });
			setProjectTrustState("trusted");
			resetDispatchAvailabilityState();
		});

		afterEach(() => {
			resetProjectTrust();
			resetDispatchAvailabilityState();
			vi.unstubAllEnvs();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		function plantCmdShim(dir: string, label: string): string {
			const scriptPath = path.join(dir, `markdownlint-${label}.js`);
			const shimPath = path.join(dir, "markdownlint-cli2.cmd");
			fs.writeFileSync(
				scriptPath,
				[
					'const fs = require("node:fs");',
					'const path = require("node:path");',
					"const args = process.argv.slice(2);",
					`fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ label: ${JSON.stringify(label)}, args }) + "\\n");`,
					'if (args.includes("--help")) {',
					'  process.stdout.write("markdownlint-cli2 v0.23.2\\n  - --no-globs  Disable globs\\n");',
					"  process.exit(2);",
					"}",
					'if (args.includes("--fix")) {',
					"  const target = args[args.length - 1];",
					"  const resolved = path.resolve(process.cwd(), target);",
					`  fs.writeFileSync(resolved, "# Fixed by ${label}\\n");`,
					"  process.exit(0);",
					"}",
					"process.exit(0);",
				].join("\n"),
				"utf8",
			);
			fs.writeFileSync(
				shimPath,
				`@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
				"utf8",
			);
			return fs.realpathSync(shimPath);
		}

		// Recurrence: #5891 r4 (CodeRabbit AKWZl, AKWZo). A standalone resolver
		// call supplied the `--help` row, and an unchanged PATH let a bare-name
		// write reach the same shim, so the case passed with the binding gone.
		// Every row now comes from runAutofix, and a decoy shim goes first on
		// PATH once the command is bound: only the bound write still reaches
		// `primary`.
		it("binds and executes the same .cmd shim for probe and write", async () => {
			const decoyDir = path.join(tmpDir, "decoy");
			fs.mkdirSync(decoyDir, { recursive: true });
			plantCmdShim(binDir, "primary");
			plantCmdShim(decoyDir, "decoy");
			fs.writeFileSync(
				path.join(projectDir, ".markdownlint-cli2.jsonc"),
				"{}\n",
			);
			const target = path.join(projectDir, "README.md");
			fs.writeFileSync(target, "# Needs fix\n\n\n");

			const basePath = process.env.PATH ?? process.env.Path ?? "";
			vi.stubEnv("PATH", `${binDir};${basePath}`);
			vi.stubEnv("Path", `${binDir};${basePath}`);
			let acquired = false;

			const result = await runAutofix(
				target,
				projectDir,
				() => false,
				() => {},
				{
					biomeClient: { isSupportedFile: () => false } as never,
					ruffClient: { isPythonFile: () => false } as never,
					fixedThisTurn: new Set<string>(),
				},
				undefined,
				{
					// The command is bound by now; a fresh PATH lookup would find
					// the decoy first.
					acquire: async () => {
						acquired = true;
						vi.stubEnv("PATH", `${decoyDir};${binDir};${basePath}`);
						vi.stubEnv("Path", `${decoyDir};${binDir};${basePath}`);
					},
					enter: async () => {},
					release: () => {},
				},
			);

			expect(acquired).toBe(true);
			expect(result.fixedCount).toBe(1);
			expect(fs.readFileSync(target, "utf8")).toBe("# Fixed by primary\n");

			const rows = fs
				.readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as { label: string; args: string[] });
			expect(rows.map((row) => row.label)).not.toContain("decoy");
			expect(
				rows.some(
					(row) => row.label === "primary" && row.args.includes("--help"),
				),
			).toBe(true);
			expect(
				rows.some(
					(row) =>
						row.label === "primary" &&
						row.args.includes("--no-globs") &&
						row.args.includes("--fix"),
				),
			).toBe(true);
		});
	},
);
