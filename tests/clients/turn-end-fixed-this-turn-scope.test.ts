/**
 * #6226: `fixedThisTurn` is one set on the coordinator, and `handleTurnEnd`
 * cleared all of it for whichever session ended its turn. A concurrent
 * secondary session's turn end therefore dropped the primary's marks, and the
 * primary's next edit of the same file ran the immediate autofix a second time
 * (`pipeline.ts` reads `fixedThisTurn.has(filePath)` to skip it).
 *
 * The cells below drive the real `handleTurnEnd` against the real coordinator,
 * and add marks through the production add route
 * (`sessionFencedFixedThisTurn`, which is how `runAutofix` marks a file), so
 * the clear is the only thing under test.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import {
	beginScope,
	sessionFencedFixedThisTurn,
	type SessionScope,
} from "../../clients/session-scope.js";
import {
	assertNonEmptyScan,
	listSourceFiles,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { setupTestEnvironment } from "./test-utils.js";

const EMPTY_KNIP = {
	success: true,
	issues: [],
	unusedExports: [],
	unusedFiles: [],
	unusedDeps: [],
	unlistedDeps: [],
	summary: "skipped",
};

/** Write a file into the scenario's project root and return its absolute path. */
function writeFile(root: string, relative: string): string {
	const absolute = path.join(root, relative);
	fs.mkdirSync(path.dirname(absolute), { recursive: true });
	fs.writeFileSync(absolute, "export const value = 1;\n");
	return absolute;
}

/**
 * Write a file AND register it as this session's modified range, so the turn
 * end is a real turn with a worklist rather than the no-file exit (which
 * returns before any cleanup at all — #6225 covers that exit).
 */
function editFile(
	root: string,
	relative: string,
	cacheManager: CacheManager,
	sessionId: string,
): string {
	const absolute = writeFile(root, relative);
	cacheManager.addModifiedRange(
		absolute,
		{ start: 1, end: 1 },
		false,
		root,
		sessionId,
	);
	return absolute;
}

/** One turn end for `scope`, through the real `handleTurnEnd`. */
async function endTurn(args: {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	cwd: string;
	scope: SessionScope;
	sessionId: string;
}): Promise<void> {
	await handleTurnEnd({
		ctxCwd: args.cwd,
		getFlag: () => false,
		dbg: () => {},
		runtime: args.runtime,
		cacheManager: args.cacheManager,
		knipClient: {
			ensureAvailable: async () => false,
			analyze: async () => EMPTY_KNIP,
		},
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
		sessionId: args.sessionId,
		sessionScope: args.scope,
		// biome-ignore lint/suspicious/noExplicitAny: the dep surface is a dozen
		// client interfaces; these cells state only what they exercise.
	} as any);
}

describe("#6226 fixed-this-turn marks belong to the session that made them", () => {
	it("keeps the primary's mark when a secondary session ends its turn", async () => {
		const env = setupTestEnvironment("pi-lens-6226-");
		try {
			const runtime = new RuntimeCoordinator();
			const cacheManager = new CacheManager(false);
			const primaryFile = writeFile(env.tmpDir, "src/primary.ts");
			sessionFencedFixedThisTurn(
				runtime.fixedThisTurn,
				runtime.captureSessionGeneration(),
			).add(primaryFile);
			expect(runtime.fixedThisTurn.has(primaryFile)).toBe(true);

			const secondary = beginScope({
				role: "secondary",
				parentScopeId: runtime.sessionScope.scopeId,
			});
			await endTurn({
				runtime,
				cacheManager,
				cwd: env.tmpDir,
				scope: secondary,
				sessionId: "secondary-session",
			});

			expect(runtime.fixedThisTurn.has(primaryFile)).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	it("clears the secondary's own marks at the secondary's turn end", async () => {
		const env = setupTestEnvironment("pi-lens-6226-");
		try {
			const runtime = new RuntimeCoordinator();
			const cacheManager = new CacheManager(false);
			const secondary = beginScope({
				role: "secondary",
				parentScopeId: runtime.sessionScope.scopeId,
			});
			const secondaryFile = editFile(
				env.tmpDir,
				"src/secondary.ts",
				cacheManager,
				"secondary-session",
			);
			sessionFencedFixedThisTurn(
				runtime.fixedThisTurn,
				secondary.capture(),
			).add(secondaryFile);
			expect(runtime.fixedThisTurn.has(secondaryFile)).toBe(true);

			await endTurn({
				runtime,
				cacheManager,
				cwd: env.tmpDir,
				scope: secondary,
				sessionId: "secondary-session",
			});

			expect(runtime.fixedThisTurn.has(secondaryFile)).toBe(false);
		} finally {
			env.cleanup();
		}
	});

	it("still clears the primary's marks at the primary's turn end", async () => {
		const env = setupTestEnvironment("pi-lens-6226-");
		try {
			const runtime = new RuntimeCoordinator();
			const cacheManager = new CacheManager(false);
			const primaryFile = editFile(
				env.tmpDir,
				"src/primary.ts",
				cacheManager,
				"primary-session",
			);
			sessionFencedFixedThisTurn(
				runtime.fixedThisTurn,
				runtime.captureSessionGeneration(),
			).add(primaryFile);
			expect(runtime.fixedThisTurn.has(primaryFile)).toBe(true);

			await endTurn({
				runtime,
				cacheManager,
				cwd: env.tmpDir,
				scope: runtime.sessionScope,
				sessionId: "primary-session",
			});

			expect(runtime.fixedThisTurn.has(primaryFile)).toBe(false);
		} finally {
			env.cleanup();
		}
	});
});

const CLEAR_CALL = /\.fixedThisTurn\.clear\(([^)]*)\)/g;

describe("#6226 census: a fixed-this-turn clear names whose marks it drops", () => {
	it("finds no bare fixedThisTurn.clear() in clients/", () => {
		const root = process.cwd();
		const files = listSourceFiles(path.join(root, "clients"));
		assertNonEmptyScan("fixed-this-turn clear census", files.length, 100);
		const offenders: string[] = [];
		for (const file of files) {
			// Comments and string contents blanked: a mention is not a call.
			const source = stripSource(fs.readFileSync(file, "utf8"));
			for (const match of source.matchAll(CLEAR_CALL)) {
				if (match[1].trim() !== "") continue;
				offenders.push(`${relativePosix(root, file)}: ${match[0]}`);
			}
		}
		// A process-wide clear at a turn end drops a concurrent session's marks
		// (#6226). Only `resetForSession` may clear every mark, and it clears the
		// field itself, not this facade.
		expect(offenders).toEqual([]);
	});

	it("names the ending scope at every turn-end clear site", () => {
		const source = stripSource(
			fs.readFileSync(
				path.join(process.cwd(), "clients/runtime-turn.ts"),
				"utf8",
			),
		);
		const args = [...source.matchAll(CLEAR_CALL)].map((m) => m[1].trim());
		assertNonEmptyScan("turn-end fixed-this-turn clear sites", args.length);
		expect(args).toEqual(args.map(() => "sessionScope?.scopeId"));
	});
});
