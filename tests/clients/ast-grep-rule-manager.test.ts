import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// #2626 review round 2, F4 pattern: wrap node:fs via vi.mock (a bare
// vi.spyOn cannot redefine a node: built-in's ESM export), default to the
// REAL implementation, and override for a single call in the EACCES cases.
const actualFs = vi.hoisted(() => ({
	readdirSync: undefined as unknown as typeof import("node:fs").readdirSync,
	readFileSync: undefined as unknown as typeof import("node:fs").readFileSync,
}));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	actualFs.readdirSync = actual.readdirSync;
	actualFs.readFileSync = actual.readFileSync;
	return {
		...actual,
		existsSync: vi.fn(actual.existsSync),
		readdirSync: vi.fn(actual.readdirSync),
		readFileSync: vi.fn(actual.readFileSync),
	};
});

import * as fs from "node:fs";
import {
	AstGrepRuleManager,
	checkAstGrepRulesHealth,
} from "../../clients/ast-grep-rule-manager.js";
import { _resetRuleCorpusCycleFingerprintsForTests } from "../../clients/custom-rule-locations.js";
import {
	getAstGrepRuleFingerprint,
	getAstGrepRuleSources,
} from "../../clients/sgconfig.js";
import {
	beginTurnContext,
	runWithTurnContext,
} from "../../clients/turn-context.js";
import { removeTempDirSync } from "./test-utils.js";

/**
 * #2636 (the #2626 class sweep's ast-grep leg): `checkAstGrepRulesHealth`
 * must mirror `loadRuleDescriptions`'s OWN resolution exactly (first
 * existing candidate among `ast-grep-rules/rules`, `rules`, `ruleDir` wins),
 * so a status this reports never disagrees with what the real manager does.
 */

let tmpDirs: string[] = [];

/**
 * Run `fn` inside a FRESH dispatch cycle, entered the way the pi host enters
 * one (`beginTurnContext` from `RuntimeCoordinator.beginTurn`, wrapped by
 * `session-event-guard`'s `runWithTurnContext`). The ast-grep rule fingerprint
 * is memoized per cycle through the same seam the tree-sitter loader uses
 * (#4212 round 4), so a case that must observe a rule edit has to cross that
 * boundary — production crosses it at every turn.
 */
let cycleSessions = 0;
function inNextCycle<T>(fn: () => T): T {
	cycleSessions += 1;
	const session = `ast-grep-cycle-${cycleSessions}`;
	beginTurnContext(session);
	return runWithTurnContext(session, fn);
}

beforeEach(() => {
	tmpDirs = [];
	// Recurrence (#4561, shuffle seed 202): `mockClear()` keeps the previous
	// case's implementation, and `restoreAllMocks()` only restores `vi.spyOn`
	// spies — not the `vi.fn` mocks this file's `vi.mock("node:fs")` factory
	// created. One case's `mockReturnValue(false)` therefore made every later
	// health check see an absent rule dir. `mockReset()` puts back the factory's
	// original implementation (the real fs function).
	vi.mocked(fs.readdirSync).mockReset();
	vi.mocked(fs.existsSync).mockReset();
	vi.mocked(fs.readFileSync).mockReset();
	_resetRuleCorpusCycleFingerprintsForTests();
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of tmpDirs) {
		removeTempDirSync(dir);
	}
});

function freshRuleDir(): string {
	const dir = fsSync.mkdtempSync(
		path.join(os.tmpdir(), "pi-lens-pilens-ast-grep-rules-health-"),
	);
	tmpDirs.push(dir);
	return dir;
}

function writeYaml(dir: string, relPath: string, id = "fake"): void {
	const filePath = path.join(dir, relPath);
	fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
	fsSync.writeFileSync(filePath, `id: ${id}\nmessage: ${id}\n`);
}

function sourceOf(
	dir: string,
	overrides: Partial<{
		origin: "project" | "user" | "bundled";
		tier: "primary" | "secondary";
		exists: boolean;
	}> = {},
) {
	return {
		dir,
		origin: overrides.origin ?? "bundled",
		tier: overrides.tier ?? "primary",
		exists: overrides.exists ?? fsSync.existsSync(dir),
	} as const;
}

describe("checkAstGrepRulesHealth", () => {
	it("refreshes descriptions at the next dispatch cycle after an edit or a removal", () => {
		const machine = freshRuleDir();
		const previous = process.env.PI_LENS_HOME;
		process.env.PI_LENS_HOME = machine;
		try {
			const rel = path.join(
				"rules",
				"ast-grep-rules",
				"rules",
				"live-description.yml",
			);
			writeYaml(machine, rel, "live-description");
			const file = path.join(machine, rel);
			fsSync.writeFileSync(file, "id: live-description\nmessage: OLD\n");
			const manager = new AstGrepRuleManager(
				process.cwd(),
				() => {},
				() => getAstGrepRuleFingerprint(process.cwd()),
			);
			expect(
				manager.loadRuleDescriptions().get("live-description")?.message,
			).toBe("OLD");

			fsSync.writeFileSync(file, "id: live-description\nmessage: NEW\n");
			expect(
				manager.loadRuleDescriptions().get("live-description")?.message,
			).toBe("OLD");
			expect(
				inNextCycle(
					() => manager.loadRuleDescriptions().get("live-description")?.message,
				),
			).toBe("NEW");

			fsSync.rmSync(file);
			expect(
				inNextCycle(() =>
					manager.loadRuleDescriptions().has("live-description"),
				),
			).toBe(false);
		} finally {
			if (previous === undefined) delete process.env.PI_LENS_HOME;
			else process.env.PI_LENS_HOME = previous;
		}
	});

	it("default fingerprint follows each project root across cycles", () => {
		const previous = process.env.PI_LENS_HOME;
		const rootA = freshRuleDir();
		const rootB = freshRuleDir();
		const home = freshRuleDir();
		process.env.PI_LENS_HOME = home;
		try {
			const rel = path.join(
				"rules",
				"ast-grep-rules",
				"rules",
				"root-fingerprint.yml",
			);
			const rule = (message: string) =>
				`id: root-fingerprint\nmessage: ${message}\n`;
			fsSync.mkdirSync(path.dirname(path.join(rootA, rel)), {
				recursive: true,
			});
			fsSync.mkdirSync(path.dirname(path.join(rootB, rel)), {
				recursive: true,
			});
			fsSync.writeFileSync(path.join(rootA, rel), rule("A OLD"));
			fsSync.writeFileSync(path.join(rootB, rel), rule("B OLD"));
			const managerA = new AstGrepRuleManager(rootA, () => {});
			const managerB = new AstGrepRuleManager(rootB, () => {});
			expect(
				managerA.loadRuleDescriptions().get("root-fingerprint")?.message,
			).toBe("A OLD");
			expect(
				managerB.loadRuleDescriptions().get("root-fingerprint")?.message,
			).toBe("B OLD");

			fsSync.writeFileSync(path.join(rootB, rel), rule("B NEW"));
			const messages = inNextCycle(() => ({
				A: managerA.loadRuleDescriptions().get("root-fingerprint")?.message,
				B: managerB.loadRuleDescriptions().get("root-fingerprint")?.message,
			}));
			expect(messages).toEqual({ A: "A OLD", B: "B NEW" });
		} finally {
			if (previous === undefined) delete process.env.PI_LENS_HOME;
			else process.env.PI_LENS_HOME = previous;
		}
	});

	it("reports absent when every source directory is missing", () => {
		const dir = path.join(freshRuleDir(), "does-not-exist");
		expect(checkAstGrepRulesHealth([sourceOf(dir)])).toEqual({
			status: "absent",
		});
		expect(checkAstGrepRulesHealth([])).toEqual({ status: "absent" });
	});

	it("reports empty when existing source directories hold no .yml file", () => {
		const dir = freshRuleDir();
		expect(checkAstGrepRulesHealth([sourceOf(dir)])).toEqual({
			status: "empty",
		});
	});

	it("counts every existing source directory, matching loadRuleDescriptions", () => {
		const root = freshRuleDir();
		writeYaml(
			root,
			path.join("rules", "ast-grep-rules", "rules", "one.yml"),
			"one",
		);
		writeYaml(
			root,
			path.join(
				"rules",
				"ast-grep-rules",
				"coderabbit",
				"rules",
				"typescript",
				"two.yml",
			),
			"two",
		);
		const sources = getAstGrepRuleSources(root).filter(
			(source) => source.origin === "project" && source.exists,
		);
		expect(checkAstGrepRulesHealth(sources)).toEqual({
			status: "healthy",
			entryCount: 2,
		});
		const manager = new AstGrepRuleManager(root, () => {});
		const loaded = manager.loadRuleDescriptions();
		expect(loaded.has("one")).toBe(true);
		expect(loaded.has("two")).toBe(true);
	});

	it("skips a missing source directory and counts the remaining ones", () => {
		const dir = freshRuleDir();
		writeYaml(dir, "one.yml", "one");
		const missing = path.join(dir, "missing");
		expect(checkAstGrepRulesHealth([sourceOf(missing), sourceOf(dir)])).toEqual(
			{ status: "healthy", entryCount: 1 },
		);
	});

	it("reports empty (not absent) when existing sources hold no .yml, even beside a missing one", () => {
		const dir = freshRuleDir();
		const missing = path.join(dir, "missing");
		expect(checkAstGrepRulesHealth([sourceOf(missing), sourceOf(dir)])).toEqual(
			{ status: "empty" },
		);
	});

	it("distinguishes an unreadable source directory (EACCES) from absent (ENOENT)", () => {
		const dir = freshRuleDir();
		const error = Object.assign(new Error("permission denied"), {
			code: "EACCES",
		});
		vi.mocked(fs.readdirSync).mockImplementationOnce(() => {
			throw error;
		});
		expect(checkAstGrepRulesHealth([sourceOf(dir)])).toEqual({
			status: "unreadable",
			fsErrorCode: "EACCES",
		});
	});

	it("reports unreadable when a nested source directory is unreadable (EACCES)", () => {
		const dir = freshRuleDir();
		writeYaml(dir, "ok.yml", "ok");
		writeYaml(dir, path.join("typescript", "hidden.yml"), "hidden");
		const nested = path.join(dir, "typescript");
		vi.mocked(fs.readdirSync).mockImplementation(((
			dirPath: fs.PathLike,
			options?: unknown,
		) => {
			if (String(dirPath) === nested) {
				throw Object.assign(new Error("permission denied"), {
					code: "EACCES",
				});
			}
			return actualFs.readdirSync(dirPath as never, options as never);
		}) as unknown as typeof fs.readdirSync);

		expect(checkAstGrepRulesHealth([sourceOf(dir)])).toEqual({
			status: "unreadable",
			fsErrorCode: "EACCES",
		});
	});

	it("logs one failure and keeps readable and bundled descriptions when a nested directory is unreadable", () => {
		const root = freshRuleDir();
		const home = freshRuleDir();
		const previous = process.env.PI_LENS_HOME;
		process.env.PI_LENS_HOME = home;
		try {
			writeYaml(
				root,
				path.join("rules", "ast-grep-rules", "rules", "ok.yml"),
				"ok",
			);
			const nested = path.join(
				root,
				"rules",
				"ast-grep-rules",
				"rules",
				"typescript",
			);
			writeYaml(
				root,
				path.join(
					"rules",
					"ast-grep-rules",
					"rules",
					"typescript",
					"hidden.yml",
				),
				"hidden",
			);
			const secondNested = path.join(
				root,
				"rules",
				"ast-grep-rules",
				"rules",
				"python",
			);
			writeYaml(
				root,
				path.join(
					"rules",
					"ast-grep-rules",
					"rules",
					"python",
					"hidden-python.yml",
				),
				"hidden-python",
			);
			vi.mocked(fs.readdirSync).mockImplementation(((
				dirPath: fs.PathLike,
				options?: unknown,
			) => {
				if (String(dirPath) === nested || String(dirPath) === secondNested) {
					throw Object.assign(new Error("permission denied"), {
						code: "EACCES",
					});
				}
				return actualFs.readdirSync(dirPath as never, options as never);
			}) as unknown as typeof fs.readdirSync);
			const logs: string[] = [];
			const manager = new AstGrepRuleManager(root, (msg) => logs.push(msg));

			const loaded = manager.loadRuleDescriptions();

			expect(
				logs.filter((line) =>
					line.startsWith("Failed to load rule descriptions"),
				),
			).toHaveLength(1);
			expect(loaded.has("ok")).toBe(true);
			expect(loaded.has("hidden")).toBe(false);
			expect(loaded.has("hidden-python")).toBe(false);
			expect(loaded.has("advisory-registry-subset")).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.PI_LENS_HOME;
			else process.env.PI_LENS_HOME = previous;
		}
	});

	it("logs one failure, keeps later files and bundled descriptions, and reloads after an unreadable file is restored", () => {
		const root = freshRuleDir();
		const home = freshRuleDir();
		const previous = process.env.PI_LENS_HOME;
		process.env.PI_LENS_HOME = home;
		try {
			const rulesDir = path.join(root, "rules", "ast-grep-rules", "rules");
			writeYaml(rulesDir, "a-ok.yml", "a-ok");
			const unreadableA = path.join(rulesDir, "b-unreadable.yml");
			const unreadableB = path.join(rulesDir, "c-unreadable.yml");
			writeYaml(rulesDir, "b-unreadable.yml", "b-unreadable");
			writeYaml(rulesDir, "c-unreadable.yml", "c-unreadable");
			writeYaml(rulesDir, "z-after.yml", "z-after");
			const unreadable = new Set([unreadableA, unreadableB]);
			let failUnreadable = true;
			vi.mocked(fs.readFileSync).mockImplementation(((
				filePath: fs.PathLike,
				options?: unknown,
			) => {
				if (failUnreadable && unreadable.has(String(filePath))) {
					throw Object.assign(new Error("permission denied"), {
						code: "EACCES",
					});
				}
				return actualFs.readFileSync(filePath as never, options as never);
			}) as unknown as typeof fs.readFileSync);
			const logs: string[] = [];
			const manager = new AstGrepRuleManager(
				root,
				(msg) => logs.push(msg),
				() => "same-fingerprint",
			);

			const first = manager.loadRuleDescriptions();

			expect(
				logs.filter((line) =>
					line.startsWith("Failed to load rule descriptions"),
				),
			).toHaveLength(1);
			expect(first.has("a-ok")).toBe(true);
			expect(first.has("b-unreadable")).toBe(false);
			expect(first.has("c-unreadable")).toBe(false);
			expect(first.has("z-after")).toBe(true);
			expect(first.has("advisory-registry-subset")).toBe(true);

			failUnreadable = false;
			const second = manager.loadRuleDescriptions();

			expect(second.has("a-ok")).toBe(true);
			expect(second.has("b-unreadable")).toBe(true);
			expect(second.has("c-unreadable")).toBe(true);
			expect(second.has("z-after")).toBe(true);
			expect(second.has("advisory-registry-subset")).toBe(true);
			expect(
				logs.filter((line) =>
					line.startsWith("Failed to load rule descriptions"),
				),
			).toHaveLength(1);
		} finally {
			if (previous === undefined) delete process.env.PI_LENS_HOME;
			else process.env.PI_LENS_HOME = previous;
		}
	});
});
