/**
 * #5998: the blocker records of files pi-lens's own writers rewrite.
 *
 * RECURRENCE GUARDED: a writer that stamps nothing. The deferred format, its
 * child that outlives the bound, a deferred autofix, a package-wide fixer's
 * siblings and the `agent_end` quick fix each left the record on the bytes they
 * replaced, and the commit gate then dropped it as an outside change. The
 * session-level half is `tests/index-5998-own-format-keeps-blocker.test.ts`;
 * these cells need a writer or an order a scripted session cannot hold.
 *
 * Real: `RuntimeCoordinator`, the hold, `FormatService`,
 * `runAutofix` and the quick-fix pass. Doubled only at the process boundary
 * (`clients/safe-spawn.js`) and the language server.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { safeSpawnAsync } = vi.hoisted(() => ({ safeSpawnAsync: vi.fn() }));

vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	safeSpawnAsync,
}));

import type { ActionableWarningsReport } from "../../clients/actionable-warnings.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { hashContentBytes } from "../../clients/content-stamp.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import { FormatService } from "../../clients/format-service.js";
import {
	boundedAnchor,
	lineHashesOf,
	lineHashOf,
} from "../../clients/line-alignment.js";
import { holdBlockersOverOwnWrite } from "../../clients/own-write-blockers.js";
import { runAutofix, runPipeline } from "../../clients/pipeline.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { handleAgentEnd } from "../../clients/runtime-agent-end.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	setFirstSession,
	withSessionOwner,
} from "../../clients/session-owner.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { setupTestEnvironment } from "./test-utils.js";

const BEFORE = "const  a = 1;\nbad();\n";
const AFTER = "const a =\n\t1;\nbad();\n";

const baseline = (text: string) => ({
	size: Buffer.byteLength(text),
	sha256: hashContentBytes(Buffer.from(text)),
});

describe("a blocker record across pi-lens's own write (#5998)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let runtime: RuntimeCoordinator;
	/** The verdict's read: later than every write below that precedes it. */
	let readAt: number;

	beforeEach(() => {
		env = setupTestEnvironment("pi-lens-own-write-5998-");
		runtime = new RuntimeCoordinator();
		runtime.projectRoot = env.tmpDir;
		readAt = Date.now() - 10_000;
		safeSpawnAsync.mockReset();
		safeSpawnAsync.mockResolvedValue({ status: 0, stdout: "1.0", stderr: "" });
	});
	afterEach(() => {
		resetProjectTrust();
		env.cleanup();
	});

	/** A file with `text`, and a blocker on its `bad();` line. */
	function blocked(
		name: string,
		text = BEFORE,
		extra: Partial<Diagnostic> = {},
		sessionId?: string,
	): string {
		const file = path.join(env.tmpDir, name);
		fs.writeFileSync(file, text);
		const line = text.split("\n").indexOf("bad();") + 1;
		const row: Diagnostic = {
			id: "r:1",
			tool: "lsp",
			runnerId: "lsp",
			severity: "error",
			semantic: "blocking",
			message: "bad call",
			filePath: file,
			line,
			lineHash: lineHashOf("bad();"),
			...extra,
		};
		runtime.blockers.recordInlineBlockers(
			file,
			"STOP",
			undefined,
			["lsp"],
			[line],
			baseline(text),
			[row],
			undefined,
			readAt,
			sessionId,
		);
		runtime.blockers.setAnalysisAnchor(
			file,
			boundedAnchor(lineHashesOf(text), new Map()),
		);
		runtime.updateGitGuardStatus(true, "STOP", file);
		return file;
	}

	const record = (file: string) =>
		runtime.blockers
			.getInlineBlockersSnapshot()
			.find((r) => r.filePath === file);

	/** What the commit gate does first, then whether the record survived. */
	const heldAtGate = (file: string): boolean => {
		runtime.blockers.retireInlineBlockersChangedOnDisk({
			sessionId: undefined,
		});
		return runtime.blockers.hasInlineBlocker(file);
	};

	const ownWrite = (file: string, text: string) => {
		const settle = holdBlockersOverOwnWrite(runtime)(file);
		fs.writeFileSync(file, text);
		settle();
	};

	// Recurrence: #6895. A package-wide writer moves files of several folders. A
	// rule only a second session's folder switches off kept a blocker above that
	// folder out of the commit gate.
	it("judges a moved row by the settings of the folder that checks its file", () => {
		const sub = path.join(env.tmpDir, "sub");
		fs.mkdirSync(sub);
		fs.writeFileSync(
			path.join(sub, ".pi-lens.json"),
			JSON.stringify({ rules: { "off-rule": { disable: ["off-rule"] } } }),
		);
		const file = blocked("above.ts", BEFORE, { rule: "off-rule" });
		runtime.blockers.applyInlineBlockerPolicyVerdicts([file]);
		setFirstSession(() => ({ root: env.tmpDir }));
		try {
			withSessionOwner({ sessionId: "second", root: sub }, () =>
				ownWrite(file, AFTER),
			);
		} finally {
			setFirstSession(() => ({ root: "" }));
		}
		expect(record(file)?.policySuppressed).toBe(false);
	});

	it("moves the record's bytes and row, and keeps its owner and its read time", () => {
		const file = blocked("a.ts", BEFORE, {}, "other-session");
		ownWrite(file, AFTER);
		expect(record(file)).toMatchObject({
			recordedHash: baseline(AFTER).sha256,
			recordedSize: baseline(AFTER).size,
			lines: [3],
			session: "other-session",
			// The import axis orders the dependencies against the verdict's read.
			recordedAtMs: readAt,
		});
		expect(record(file)?.diagnostics?.[0]?.positionStale).toBeUndefined();
		// What the refused commit quotes.
		expect(runtime.gitGuardStatus().summary).toContain("L3:");
		// The next write aligns from the new bytes.
		expect(runtime.blockers.getAnalysisAnchor(file)?.lineHashes).toEqual(
			lineHashesOf(AFTER),
		);
		expect(heldAtGate(file)).toBe(true);
	});

	it("cites no line for a row whose own line the write changed", () => {
		const file = blocked("own-line.ts");
		ownWrite(file, "const a = 1;\nbad()\n;\n");
		expect(record(file)?.diagnostics?.[0]?.positionStale).toBe(true);
		// A cited line past a shrunken file's end would retire the record.
		expect(record(file)?.lines).toEqual([]);
		expect(heldAtGate(file)).toBe(true);
	});

	it("leaves a row about another file at that file's line", () => {
		const file = blocked("caller.ts", BEFORE, {
			filePath: path.join(env.tmpDir, "other.ts"),
			line: 2,
		});
		ownWrite(file, AFTER);
		expect(record(file)?.diagnostics?.[0]).toMatchObject({ line: 2 });
		expect(record(file)?.diagnostics?.[0]?.positionStale).toBeUndefined();
	});

	it("does not move a record off bytes somebody else replaced first", () => {
		const file = blocked("outside.ts");
		fs.writeFileSync(file, "const  a = 1;\n");
		ownWrite(file, "const a = 1;\n");
		expect(record(file)?.recordedHash).toBe(baseline(BEFORE).sha256);
		expect(heldAtGate(file)).toBe(false);
	});

	it("follows a re-armed record's bytes through the write", () => {
		// #5998: an outside edit, then a look that still found the blocker,
		// re-armed the record at the bytes and line it read (one binding, #5999).
		// pi-lens's own write after it moves that binding, as for any verdict.
		const file = blocked("reobserved.ts");
		const outside = "const  b = 2;\nconst  a = 1;\nbad();\n";
		fs.writeFileSync(file, outside);
		const [row] = record(file)?.diagnostics ?? [];
		runtime.blockers.clearInlineBlockers(file, undefined, undefined, {
			authored: false,
			...baseline(outside),
			blocking: 1,
			readAtMs: readAt + 1,
			observed: row ? [{ ...row, line: 3 }] : [],
			anchor: boundedAnchor(lineHashesOf(outside), new Map()),
		});
		expect(record(file)).toMatchObject({
			recordedHash: baseline(outside).sha256,
			lines: [3],
		});
		const formatted = "const b = 2;\nconst a = 1;\nbad();\n";
		ownWrite(file, formatted);
		expect(heldAtGate(file)).toBe(true);
		expect(record(file)).toMatchObject({
			recordedHash: baseline(formatted).sha256,
			lines: [3],
		});
	});

	// RECURRENCE GUARDED: PR #6200 review CR1. A look ordered only against the
	// verdict's read re-armed the record at the bytes it read before pi-lens's
	// own write, so the binding went back to bytes no longer on disk and the
	// next commit gate retired a blocker the file still held.
	it("keeps the write's binding against a look that read the bytes before it", () => {
		const file = blocked("late-look.ts");
		ownWrite(file, AFTER);
		const [row] = record(file)?.diagnostics ?? [];
		runtime.blockers.clearInlineBlockers(file, undefined, undefined, {
			authored: false,
			...baseline(BEFORE),
			blocking: 1,
			readAtMs: readAt + 1,
			observed: row ? [{ ...row, line: 2 }] : [],
		});
		expect(record(file)).toMatchObject({
			recordedHash: baseline(AFTER).sha256,
			lines: [3],
		});
		expect(heldAtGate(file)).toBe(true);
	});

	it("gives the file back to the disk rule once every writer has ended", () => {
		// A hold that outlives its writer would keep a blocker forever, and one
		// that ends with the first of two would open the gate under the second.
		const file = blocked("two-writers.ts");
		const first = holdBlockersOverOwnWrite(runtime)(file);
		const second = holdBlockersOverOwnWrite(runtime)(file);
		fs.writeFileSync(file, "somebody else's\n");
		first(false);
		expect(heldAtGate(file)).toBe(true);
		second(false);
		expect(record(file)?.recordedHash).toBe(baseline(BEFORE).sha256);
		expect(heldAtGate(file)).toBe(false);
	});

	describe("a collect-later run around the write", () => {
		const settled = (file: string, markedAtMs: number, text: string) =>
			runtime.blockers.retireUnobservedRunnerBlockers(file, {
				runnerId: "lsp",
				observed: [],
				markedAtMs,
				sha256: baseline(text).sha256,
			});

		it("started before the write retires nothing after it", () => {
			// It read the bytes the write replaced, and settles over the new ones,
			// whose hash is now the record's.
			const file = blocked("late-run.ts");
			ownWrite(file, AFTER);
			expect(settled(file, readAt + 1, AFTER)).toBe(0);
			expect(runtime.blockers.hasInlineBlocker(file)).toBe(true);
		});

		it("started after the write retires what it no longer observes", () => {
			const file = blocked("later-run.ts");
			ownWrite(file, AFTER);
			expect(settled(file, Date.now() + 1, AFTER)).toBe(1);
		});

		it("still answers when the writer changed nothing", () => {
			const file = blocked("no-op.ts");
			ownWrite(file, BEFORE);
			expect(settled(file, readAt + 1, BEFORE)).toBe(1);
		});
	});

	it("follows a formatter child that outlives its bound", async () => {
		const file = blocked("late-format.ts");
		fs.writeFileSync(
			path.join(env.tmpDir, "package.json"),
			JSON.stringify({ devDependencies: { "@biomejs/biome": "2.4.12" } }),
		);
		fs.writeFileSync(
			path.join(env.tmpDir, "package-lock.json"),
			JSON.stringify({
				packages: { "node_modules/@biomejs/biome": { version: "2.4.12" } },
			}),
		);
		fs.writeFileSync(path.join(env.tmpDir, "biome.json"), "{}\n");
		const bin = path.join(env.tmpDir, "node_modules", ".bin");
		fs.mkdirSync(bin, { recursive: true });
		for (const name of ["biome", "biome.cmd"])
			fs.writeFileSync(path.join(bin, name), "", { mode: 0o755 });
		setProjectTrustState("trusted");
		let finish: () => void = () => {};
		safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) => {
			if (args.includes("format")) {
				fs.writeFileSync(file, AFTER);
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
			}
			return { status: 0, stdout: "", stderr: "" };
		});
		const service = new FormatService("s");
		service.recordRead(file);
		const result = await service.formatFile(file, {
			formatters: ["biome"],
			budgetMs: 300,
			sessionRoot: env.tmpDir,
			ownWrite: holdBlockersOverOwnWrite(runtime),
		});
		expect(result.abandoned).toBeDefined();
		// It wrote and still runs: a commit now must not end the record.
		expect(fs.readFileSync(file, "utf8")).toBe(AFTER);
		expect(heldAtGate(file)).toBe(true);
		expect(record(file)?.recordedHash).toBe(baseline(BEFORE).sha256);
		finish();
		await result.abandoned;
		expect(record(file)?.recordedHash).toBe(baseline(AFTER).sha256);
		expect(heldAtGate(file)).toBe(true);
	});

	it("follows a single-file fixer on its own file, and no other file", async () => {
		fs.writeFileSync(path.join(env.tmpDir, "ruff.toml"), "");
		const file = blocked("fixed.py");
		const sibling = blocked("sibling.py");
		setProjectTrustState("trusted");
		const ruffClient = {
			isPythonFile: () => true,
			resolveCommandForFile: async () => ({ command: "ruff" }),
			fixFileAsync: async () => {
				fs.writeFileSync(file, AFTER);
				fs.writeFileSync(sibling, AFTER); // somebody else, meanwhile
				// Wrote, then failed: its result claims no fix.
				return { success: false, fixed: 0 };
			},
		};
		await runAutofix(
			file,
			env.tmpDir,
			() => false,
			() => {},
			{
				biomeClient: { isSupportedFile: () => false } as never,
				ruffClient: ruffClient as never,
				fixedThisTurn: new Set<string>(),
			},
			undefined,
			undefined,
			env.tmpDir,
			holdBlockersOverOwnWrite(runtime),
		);
		expect(fs.readFileSync(file, "utf8")).toBe(AFTER);
		expect(heldAtGate(file)).toBe(true);
		expect(heldAtGate(sibling)).toBe(false);
	});

	it.each(["in-band", "deferred"] as const)(
		"follows a %s package-wide fixer to every file that holds a record",
		async (route) => {
			const root = fs.realpathSync(env.tmpDir);
			runtime.projectRoot = root;
			fs.writeFileSync(path.join(root, "pubspec.yaml"), "name: demo\n");
			const target = path.join(root, "main.dart");
			fs.writeFileSync(target, "void main() {}\n");
			const sibling = blocked("sibling.dart");
			setProjectTrustState("trusted");
			safeSpawnAsync.mockImplementation(async (cmd: string, args: string[]) => {
				if (cmd === "dart" && args[0] === "fix")
					fs.writeFileSync(sibling, AFTER);
				return { status: cmd === "git" ? 128 : 0, stdout: "", stderr: "" };
			});
			const flags = new Set([
				"lens-package-wide-autofix",
				"no-lsp",
				"no-autoformat",
			]);
			const host = {
				getFlag: (name: string) => flags.has(name),
				dbg: () => {},
			};
			const deps = {
				biomeClient: { isSupportedFile: () => false } as never,
				ruffClient: { isPythonFile: () => false } as never,
				getFormatService: () => {
					throw new Error("no format");
				},
			};
			if (route === "in-band")
				await runPipeline(
					{
						...host,
						filePath: target,
						toolName: "write",
						cwd: root,
						projectRoot: root,
						autofixMode: "immediate",
						ownWrite: holdBlockersOverOwnWrite(runtime),
					},
					{ ...deps, fixedThisTurn: new Set<string>() },
				);
			else {
				runtime.deferMutation(target, root, "edit", root, "autofix");
				await handleAgentEnd({
					...host,
					...deps,
					ctxCwd: root,
					notify: () => {},
					runtime,
					cacheManager: new CacheManager(false),
					advisoryScope: runtime.captureSessionGeneration(),
				});
			}
			expect(fs.readFileSync(sibling, "utf8")).toBe(AFTER);
			expect(heldAtGate(sibling)).toBe(true);
			expect(record(sibling)?.lines).toEqual([3]);
		},
	);

	it("hands the in-band formatter the hold, for a child that ends late", async () => {
		const file = blocked("in-band.ts");
		const ownWrite = holdBlockersOverOwnWrite(runtime);
		const formatFile = vi.fn(async () => ({
			filePath: file,
			formatters: [],
			anyChanged: false,
			allSucceeded: true,
		}));
		await runPipeline(
			{
				getFlag: (name) =>
					["immediate-format", "no-lsp", "no-autofix"].includes(name),
				dbg: () => {},
				filePath: file,
				toolName: "write",
				cwd: env.tmpDir,
				projectRoot: env.tmpDir,
				ownWrite,
			},
			{
				biomeClient: {} as never,
				ruffClient: {} as never,
				fixedThisTurn: new Set<string>(),
				getFormatService: () => ({ recordRead: () => {}, formatFile }) as never,
			},
		);
		expect(formatFile).toHaveBeenCalledWith(
			file,
			expect.objectContaining({ ownWrite }),
		);
	});

	it.each([
		["applies", true],
		["refuses as stale", false],
	] as const)("follows a quick fix agent_end %s", async (_name, applied) => {
		const file = blocked("quickfix.ts");
		fs.writeFileSync(
			path.join(env.tmpDir, "package.json"),
			JSON.stringify({ devDependencies: { eslint: "^9.0.0" } }),
		);
		fs.writeFileSync(
			path.join(env.tmpDir, "package-lock.json"),
			JSON.stringify({
				packages: { "node_modules/eslint": { version: "9.0.0" } },
			}),
		);
		const at = { line: 0, character: 0 };
		await installLspServiceDouble({
			supportsLSP: () => true,
			openFile: async () => undefined,
			codeAction: async () => {
				// Somebody else fixes the file while the server answers.
				if (!applied) fs.writeFileSync(file, "const a = 1;\n");
				return [
					{
						title: "Fix it",
						kind: "quickfix",
						isPreferred: true,
						edit: {
							changes: {
								[pathToFileURL(file).href]: [
									{ range: { start: at, end: at }, newText: "// fixed\n" },
								],
							},
						},
					},
				];
			},
		});
		runtime.seedProjectSequence(1);
		const report = {
			generatedAt: new Date().toISOString(),
			scope: "turn_delta",
			sessionId: runtime.telemetrySessionId,
			turnIndex: 1,
			projectSeqEnd: 1,
			files: [
				{
					filePath: file,
					displayPath: "quickfix.ts",
					warnings: [
						{
							id: "eslint:fix",
							filePath: file,
							displayPath: "quickfix.ts",
							line: 1,
							column: 1,
							severity: "warning",
							tool: "eslint",
							message: "fixable",
							actions: [
								{
									title: "Fix it",
									hasEdit: true,
									hasCommand: false,
									autoFixEligible: true,
								},
							],
							suppressed: false,
							origin: "lsp",
						},
					],
				},
			],
			summary: {},
		} as unknown as ActionableWarningsReport;
		await handleAgentEnd({
			ctxCwd: env.tmpDir,
			getFlag: (name) =>
				[
					"lens-actionable-warning-autofix",
					"lens-actionable-warnings",
				].includes(name),
			notify: () => {},
			dbg: () => {},
			runtime,
			cacheManager: {
				readCache: () => ({ data: report }),
				addModifiedRange: () => {},
			} as never,
			getFormatService: () => ({ recordRead: () => {} }) as never,
		});
		expect(fs.readFileSync(file, "utf8").startsWith("// fixed")).toBe(applied);
		expect(heldAtGate(file)).toBe(applied);
		expect(record(file)?.lines).toEqual(applied ? [3] : undefined);
	});
});
