import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PostAutofixNotice } from "../../clients/post-autofix-notice.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";

const { safeSpawnAsync } = vi.hoisted(() => ({
	safeSpawnAsync: vi.fn(),
}));

vi.mock("../../clients/safe-spawn.js", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("../../clients/safe-spawn.js")>();
	return {
		...original,
		safeSpawnAsync,
	};
});

import { _resetAgentNudgeForTests } from "../../clients/agent-nudge.js";
import { takeAgentNudge } from "../support/agent-nudges.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { resolvePiLensFlag } from "../../clients/lens-config.js";
import { runAutofix, runPipeline } from "../../clients/pipeline.js";
import {
	loadPiLensProjectConfig,
	resetProjectLensConfigCache,
} from "../../clients/project-lens-config.js";
import { renderPostAutofixNotice } from "../../clients/post-autofix-notice.js";
import { handleAgentEnd } from "../../clients/runtime-agent-end.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";

describe("package-wide autofix trust and explicit opt-in (#5851)", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-pkg-autofix-"));
		resetDegradationLedger();
		resetProjectTrust();
		safeSpawnAsync.mockReset();
		safeSpawnAsync.mockResolvedValue({
			status: 0,
			stdout: "1.0.0",
			stderr: "",
		});
	});

	afterEach(() => {
		resetProjectTrust();
		resetDegradationLedger();
		resetProjectLensConfigCache();
		_resetAgentNudgeForTests();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	function deps() {
		return {
			biomeClient: { isSupportedFile: () => false } as never,
			ruffClient: { isPythonFile: () => false } as never,
			fixedThisTurn: new Set<string>(),
		};
	}

	function setupProject(tool: "rust-clippy" | "dart-analyze"): string {
		if (tool === "rust-clippy") {
			fs.writeFileSync(
				path.join(tmpDir, "Cargo.toml"),
				'[package]\nname = "demo"\nversion = "0.1.0"\n',
			);
			fs.writeFileSync(path.join(tmpDir, "clippy.toml"), "");
			const file = path.join(tmpDir, "main.rs");
			fs.writeFileSync(file, "fn main() {}\n");
			return file;
		}
		fs.writeFileSync(path.join(tmpDir, "pubspec.yaml"), "name: demo\n");
		fs.writeFileSync(path.join(tmpDir, "analysis_options.yaml"), "");
		const file = path.join(tmpDir, "main.dart");
		fs.writeFileSync(file, "void main() {}\n");
		return file;
	}

	it.each([
		["rust-clippy", "untrusted"],
		["rust-clippy", "unknown"],
		["dart-analyze", "untrusted"],
		["dart-analyze", "unknown"],
	] as const)(
		"%s: declines under %s trust even when opted in, with autofix:<tool> subject",
		async (tool, trust) => {
			setProjectTrustState(trust);
			const file = setupProject(tool);
			let acquired = false;

			await runAutofix(
				file,
				tmpDir,
				(name) => name === "lens-package-wide-autofix",
				() => {},
				deps(),
				undefined,
				{
					acquire: async () => {
						acquired = true;
					},
					enter: async () => {},
					release: () => {},
				},
			);

			expect(acquired).toBe(false);
			expect(safeSpawnAsync).not.toHaveBeenCalled();
			expect(getDegradationSummary()).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						kind: "autofix-agreement-unavailable",
						latestReasons: expect.arrayContaining([
							expect.objectContaining({ subject: `autofix:${tool}` }),
						]),
					}),
				]),
			);
		},
	);

	it.each(["rust-clippy", "dart-analyze"] as const)(
		"%s: does not run in a trusted project without explicit lens-package-wide-autofix opt-in",
		async (tool) => {
			setProjectTrustState("trusted");
			const file = setupProject(tool);

			await runAutofix(
				file,
				tmpDir,
				() => false,
				() => {},
				deps(),
			);

			expect(safeSpawnAsync).not.toHaveBeenCalled();
		},
	);

	it.each(["rust-clippy", "dart-analyze"] as const)(
		"%s: runs in a trusted project when opted in and stops if trust is lost after the hold",
		async (tool) => {
			setProjectTrustState("trusted");
			const file = setupProject(tool);

			await runAutofix(
				file,
				tmpDir,
				(name) => name === "lens-package-wide-autofix",
				() => {},
				deps(),
				undefined,
				{
					acquire: async () => {
						setProjectTrustState("untrusted");
					},
					enter: async () => {},
					release: () => {},
				},
			);

			expect(
				safeSpawnAsync.mock.calls.some(
					([cmd, args]) =>
						(cmd === "cargo" &&
							Array.isArray(args) &&
							args.includes("--fix")) ||
						(cmd === "dart" && Array.isArray(args) && args.includes("--apply")),
				),
			).toBe(false);
		},
	);

	it("returns a trust_refused skip reason when a mid-hold trust loss refuses every writer", async () => {
		setProjectTrustState("trusted");
		const file = setupProject("rust-clippy");

		const result = await runAutofix(
			file,
			tmpDir,
			(name) => name === "lens-package-wide-autofix",
			() => {},
			deps(),
			undefined,
			{
				acquire: async () => {
					setProjectTrustState("untrusted");
				},
				enter: async () => {},
				release: () => {},
			},
		);

		expect(result.fixedCount).toBe(0);
		expect(result.skipReason).toBe("trust_refused");
	});

	it("leaves skipReason unset when a writer fixed before the trust refusal", async () => {
		setProjectTrustState("trusted");
		fs.writeFileSync(
			path.join(tmpDir, "Cargo.toml"),
			'[package]\nname = "demo"\nversion = "0.1.0"\n',
		);
		fs.writeFileSync(path.join(tmpDir, "clippy.toml"), "");
		// A project language policy can name two fixers, so a partial success is
		// reachable: rust-clippy fixes, then eslint's hold flips trust mid-run.
		fs.writeFileSync(
			path.join(tmpDir, ".pi-lens.json"),
			JSON.stringify({
				autofix: { packageWide: true },
				languages: {
					typescript: { autofix: { tools: ["rust-clippy", "eslint"] } },
				},
			}),
		);
		resetProjectLensConfigCache();
		const file = path.join(tmpDir, "a.ts");
		fs.writeFileSync(file, "const x = 1\n");
		// eslint's agreement needs a package declaration with lockfile evidence,
		// and its resolver needs the binary the lockfile pins, so the second
		// hold is reached and its acquire can flip trust mid-run.
		fs.writeFileSync(path.join(tmpDir, ".eslintrc.json"), "{}\n");
		fs.writeFileSync(
			path.join(tmpDir, "package.json"),
			JSON.stringify({ devDependencies: { eslint: "^10.5.0" } }),
		);
		fs.writeFileSync(
			path.join(tmpDir, "package-lock.json"),
			JSON.stringify({
				lockfileVersion: 3,
				packages: { "": {}, "node_modules/eslint": { version: "10.5.0" } },
			}),
		);
		fs.mkdirSync(path.join(tmpDir, "node_modules", ".bin"), {
			recursive: true,
		});
		const eslintBin = path.join(tmpDir, "node_modules", ".bin", "eslint");
		fs.writeFileSync(eslintBin, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(eslintBin, 0o755);

		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) => {
			if (cmd === "git") {
				return { stdout: "", stderr: "", status: 128 };
			}
			if (cmd === "cargo" && Array.isArray(args) && args.includes("--fix")) {
				fs.writeFileSync(file, "fn fixed() {}\n");
				return { error: null, stdout: "", stderr: "", status: 0 };
			}
			return { error: null, stdout: "ok", stderr: "", status: 0 };
		});

		let holdsTaken = 0;
		const result = await runAutofix(
			file,
			tmpDir,
			(name) => name === "lens-package-wide-autofix",
			() => {},
			deps(),
			undefined,
			{
				acquire: async () => {
					holdsTaken += 1;
					if (holdsTaken >= 2) setProjectTrustState("untrusted");
				},
				enter: async () => {},
				release: () => {},
			},
		);

		expect(holdsTaken).toBeGreaterThanOrEqual(2);
		expect(result.fixedCount).toBeGreaterThan(0);
		expect(
			result.autofixTools.some((label) => label.startsWith("rust-clippy")),
		).toBe(true);
		expect(result.skipReason).toBeUndefined();
	});

	it("uses autofix:<tool> subject for untrusted non-Node linters (F6)", async () => {
		setProjectTrustState("untrusted");
		const file = path.join(tmpDir, "app.py");
		fs.writeFileSync(file, "x = 1\n");

		await runAutofix(
			file,
			tmpDir,
			() => false,
			() => {},
			deps(),
		);

		expect(getDegradationSummary()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "autofix-agreement-unavailable",
					latestReasons: expect.arrayContaining([
						expect.objectContaining({ subject: "autofix:ruff" }),
					]),
				}),
			]),
		);
	});

	it("resolves autofix.packageWide from .pi-lens.json (default off, explicit opt-in)", () => {
		const file = path.join(tmpDir, "main.rs");
		fs.writeFileSync(file, "fn main() {}\n");

		expect(
			resolvePiLensFlag(
				"lens-package-wide-autofix",
				false,
				{},
				undefined,
				file,
			),
		).toBe(false);

		fs.writeFileSync(
			path.join(tmpDir, ".pi-lens.json"),
			JSON.stringify({ autofix: { packageWide: true } }),
		);
		resetProjectLensConfigCache();

		const projectConfig = loadPiLensProjectConfig(tmpDir);
		expect(projectConfig.autofix?.packageWide).toBe(true);
		expect(
			resolvePiLensFlag(
				"lens-package-wide-autofix",
				false,
				{},
				projectConfig,
				file,
			),
		).toBe(true);
	});

	// Recurrence: #5891 r4 (CodeRabbit AKWZV). The flag resolver fell through
	// to the global config, so a user-wide `autofix.packageWide` let Clippy or
	// Dart rewrite siblings in a trusted project that never opted in (#5851:
	// consent is the project's own). The getFlag below is index.ts's.
	it.each(["rust-clippy", "dart-analyze"] as const)(
		"%s: a global autofix.packageWide is not project consent; .pi-lens.json is",
		async (tool) => {
			setProjectTrustState("trusted");
			const file = setupProject(tool);
			const globalConfig = { autofix: { packageWide: true } } as never;
			const getFlag = (name: string, editedFilePath?: string) =>
				resolvePiLensFlag(
					name,
					false,
					globalConfig,
					loadPiLensProjectConfig(tmpDir),
					editedFilePath,
					tmpDir,
				);
			const fixerSpawns = () =>
				safeSpawnAsync.mock.calls.filter(
					([cmd, args]) =>
						Array.isArray(args) &&
						((cmd === "cargo" && args.includes("--fix")) ||
							(cmd === "dart" && args.includes("--apply"))),
				).length;

			await runAutofix(file, tmpDir, getFlag, () => {}, deps());
			expect(fixerSpawns()).toBe(0);

			// Control: the project's own opt-in reaches the same fixer.
			fs.writeFileSync(
				path.join(tmpDir, ".pi-lens.json"),
				JSON.stringify({ autofix: { packageWide: true } }),
			);
			resetProjectLensConfigCache();
			await runAutofix(file, tmpDir, getFlag, () => {}, deps());
			expect(fixerSpawns()).toBe(1);
		},
	);

	it("names modified non-target files in inline and deferred output when opted in", async () => {
		const realRoot = fs.realpathSync(tmpDir);
		setProjectTrustState("trusted");
		fs.writeFileSync(path.join(realRoot, "pubspec.yaml"), "name: demo\n");
		const target = path.join(realRoot, "main.dart");
		const sibling = path.join(realRoot, "sibling.dart");
		fs.writeFileSync(target, "void main() {}\n");
		fs.writeFileSync(sibling, "int x = 1;\n");

		let pass = 0;
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) => {
			if (cmd === "git" && args[0] === "ls-files") {
				return { stdout: "", stderr: "not a git repo", status: 128 };
			}
			if (cmd === "dart" && args[0] === "fix") {
				pass += 1;
				fs.writeFileSync(sibling, `int x = ${pass + 1};\n`);
				return { stdout: "", stderr: "", status: 0 };
			}
			return { stdout: "", stderr: "", status: 0 };
		});

		// Inline output via runPipeline
		const inlineResult = await runPipeline(
			{
				filePath: target,
				toolName: "write",
				cwd: realRoot,
				projectRoot: realRoot,
				autofixMode: "immediate",
				getFlag: (name) =>
					name === "lens-package-wide-autofix" ||
					name === "no-lsp" ||
					name === "no-autoformat",
				dbg: () => {},
			},
			{
				biomeClient: { isSupportedFile: () => false } as never,
				ruffClient: { isPythonFile: () => false } as never,
				fixedThisTurn: new Set<string>(),
				getFormatService: () => {
					throw new Error("no format");
				},
			},
		);

		// The notice the tool result ends with names them once (#6599).
		expect(
			renderPostAutofixNotice(
				inlineResult.postAutofixNotice as PostAutofixNotice,
			),
		).toContain("sibling.dart");

		// Deferred output via handleAgentEnd
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = realRoot;
		runtime.deferMutation(target, realRoot, "edit", realRoot, "autofix");
		const notify = vi.fn();
		const scope = runtime.captureSessionGeneration();

		await handleAgentEnd({
			ctxCwd: realRoot,
			getFlag: (name) =>
				name === "lens-package-wide-autofix" || name === "no-lsp",
			notify,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			biomeClient: { isSupportedFile: () => false } as never,
			ruffClient: { isPythonFile: () => false } as never,
			getFormatService: () => {
				throw new Error("no format");
			},
			advisoryScope: scope,
		});

		const advisory = takeAgentNudge(runtime.sessionScope);
		expect(
			advisory?.messages.some((m) => m.content.includes("sibling.dart")),
		).toBe(true);
		expect(
			notify.mock.calls.some(
				([msg]) => typeof msg === "string" && msg.includes("sibling.dart"),
			),
		).toBe(true);
	});

	// Recurrence: #5891 r6 (Greptile AMtka). Both sibling lists named every
	// changed path, so one package-wide fix over a large package put thousands
	// of names in one message. They now share the post-autofix notice's cap.
	it("caps the modified-file list on the inline and deferred routes", async () => {
		const realRoot = fs.realpathSync(tmpDir);
		setProjectTrustState("trusted");
		fs.writeFileSync(path.join(realRoot, "pubspec.yaml"), "name: demo\n");
		const target = path.join(realRoot, "main.dart");
		fs.writeFileSync(target, "void main() {}\n");
		const siblings = Array.from({ length: 11 }, (_, i) =>
			path.join(realRoot, `sib${i}.dart`),
		);
		for (const sibling of siblings) fs.writeFileSync(sibling, "int x = 0;\n");

		let pass = 0;
		safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) => {
			if (cmd === "git" && args[0] === "ls-files") {
				return { stdout: "", stderr: "not a git repo", status: 128 };
			}
			if (cmd === "dart" && args[0] === "fix") {
				pass += 1;
				for (const sibling of siblings)
					fs.writeFileSync(sibling, `int x = ${pass};\n`);
				return { stdout: "", stderr: "", status: 0 };
			}
			return { stdout: "", stderr: "", status: 0 };
		});
		const listed = (text: string) => (text.match(/sib\d+\.dart/g) ?? []).length;

		const inlineResult = await runPipeline(
			{
				filePath: target,
				toolName: "write",
				cwd: realRoot,
				projectRoot: realRoot,
				autofixMode: "immediate",
				getFlag: (name) =>
					name === "lens-package-wide-autofix" ||
					name === "no-lsp" ||
					name === "no-autoformat",
				dbg: () => {},
			},
			{
				biomeClient: { isSupportedFile: () => false } as never,
				ruffClient: { isPythonFile: () => false } as never,
				fixedThisTurn: new Set<string>(),
				getFormatService: () => {
					throw new Error("no format");
				},
			},
		);
		const inlineLine = inlineResult.postAutofixNotice
			? renderPostAutofixNotice(inlineResult.postAutofixNotice, "")
			: "";
		expect(inlineLine).toContain("Re-read them before you edit them");
		expect(listed(inlineLine)).toBe(8);
		expect(inlineLine).toContain("... and 3 more");

		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = realRoot;
		runtime.deferMutation(target, realRoot, "edit", realRoot, "autofix");
		const notify = vi.fn();
		await handleAgentEnd({
			ctxCwd: realRoot,
			getFlag: (name) =>
				name === "lens-package-wide-autofix" || name === "no-lsp",
			notify,
			dbg: () => {},
			runtime,
			cacheManager: new CacheManager(false),
			biomeClient: { isSupportedFile: () => false } as never,
			ruffClient: { isPythonFile: () => false } as never,
			getFormatService: () => {
				throw new Error("no format");
			},
			advisoryScope: runtime.captureSessionGeneration(),
		});
		const deferred = notify.mock.calls
			.map(([msg]) => String(msg))
			.find((msg) => msg.includes("also modified"));
		expect(listed(deferred ?? "")).toBe(8);
		expect(deferred).toContain("... and 3 more");
	});
});
