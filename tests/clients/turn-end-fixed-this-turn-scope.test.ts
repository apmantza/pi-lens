/**
 * #6226: `fixedThisTurn` is one set on the coordinator, and `handleTurnEnd`
 * cleared all of it for whichever session ended its turn. A concurrent
 * secondary session's turn end therefore dropped the primary's marks, and the
 * primary's next edit of the same file ran the immediate autofix a second time
 * (`pipeline.ts` reads `fixedThisTurn.has(filePath)` to skip it).
 *
 * Every mark below is made by the production add route: the agent_end drain
 * (`handleAgentEnd`) runs the real `runAutofix`, which marks the file once its
 * fixer changed it, with the arguments index.ts passes (`sessionRole`,
 * `currentSessionId`, `advisoryScope`). Only the Biome fixer is doubled, at
 * its client boundary, as runtime-agent-end-4862.test.ts does. The turn ends
 * are the real `handleTurnEnd` with the `sessionScope` index.ts hands it.
 */
import * as fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BiomeClient } from "../../clients/biome-client.js";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { handleAgentEnd } from "../../clients/runtime-agent-end.js";
import {
	type FixedThisTurnMarks,
	RuntimeCoordinator,
} from "../../clients/runtime-coordinator.js";
import { resetSessionScopedState } from "../../clients/runtime-session.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import { beginScope, type SessionScope } from "../../clients/session-scope.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

// #6226 compile pin: the facade's clear takes its owner, so a bare `clear()`
// does not compile under any spelling (alias, destructure, bracket access);
// the process-wide form is `clearAll()`. `npm run build` reds on an unused
// directive if the owner ever becomes optional again.
void ((marks: FixedThisTurnMarks) => {
	// @ts-expect-error the owner is required; clearAll() drops every mark.
	marks.clear();
});

const EMPTY_KNIP = {
	success: true,
	issues: [],
	unusedExports: [],
	unusedFiles: [],
	unusedDeps: [],
	unlistedDeps: [],
	summary: "skipped",
};

const PRIMARY_ID = "primary-session";
const SECONDARY_ID = "secondary-session";

describe("#6226 fixed-this-turn marks belong to the session that made them", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let runtime: RuntimeCoordinator;
	let cacheManager: CacheManager;
	let secondary: SessionScope;

	beforeEach(() => {
		setProjectTrustState("trusted");
		const fixture = setupTestEnvironment("pi-lens-6226-");
		// macOS /var may alias /private/var (runtime-agent-end-4862.test.ts).
		env = { ...fixture, tmpDir: fs.realpathSync(fixture.tmpDir) };
		resetSessionScopedState(env.tmpDir);
		runtime = new RuntimeCoordinator();
		runtime.projectRoot = env.tmpDir;
		cacheManager = new CacheManager(false);
		// index.ts:2893: a concurrent secondary's own scope; the coordinator's
		// scope stays the primary's.
		secondary = beginScope({
			role: "secondary",
			parentScopeId: runtime.sessionScope.scopeId,
		});
		// A project-local Biome, so the drain resolves and runs the fixer.
		createTempFile(env.tmpDir, "biome.json", "{}\n");
		createTempFile(
			env.tmpDir,
			"package.json",
			JSON.stringify({ devDependencies: { "@biomejs/biome": "1.0.0" } }),
		);
		createTempFile(
			env.tmpDir,
			"package-lock.json",
			JSON.stringify({
				packages: { "node_modules/@biomejs/biome": { version: "1.0.0" } },
			}),
		);
	});

	afterEach(() => {
		resetProjectTrust();
		resetSessionScopedState(env.tmpDir);
		env.cleanup();
	});

	const biome = {
		isSupportedFile: () => true,
		ensureAvailable: async () => true,
		fixFileAsync: async (filePath: string) => {
			const before = fs.readFileSync(filePath, "utf8");
			fs.writeFileSync(filePath, before.replace("let ", "const "));
			return { success: true, changed: true, fixed: 1 };
		},
	} as unknown as BiomeClient;

	/**
	 * One session edits `name` and its agent_end drain autofixes it, which
	 * marks it through `sessionFencedFixedThisTurn` with the route's own
	 * owner. The edit is also the session's modified range, so its turn end
	 * is a real turn with a worklist.
	 */
	async function autofixedBy(
		role: "primary" | "secondary",
		name: string,
	): Promise<string> {
		const sessionId = role === "primary" ? PRIMARY_ID : SECONDARY_ID;
		const file = createTempFile(env.tmpDir, `src/${name}.ts`, "let v = 1;\n");
		cacheManager.addModifiedRange(
			file,
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			sessionId,
		);
		runtime.deferMutation(
			file,
			env.tmpDir,
			"edit",
			env.tmpDir,
			"autofix",
			sessionId,
		);
		const result = await handleAgentEnd({
			ctxCwd: env.tmpDir,
			getFlag: (flag) => flag === "no-lsp",
			notify: vi.fn(),
			dbg: () => {},
			runtime,
			cacheManager,
			biomeClient: biome,
			ruffClient: {} as never,
			getFormatService: () => {
				throw new Error("autofix-only records must not format");
			},
			currentSessionId: sessionId,
			sessionRole: role === "primary" ? "primary" : "concurrent-secondary",
			// index.ts:3966: the session's own scope, as `scopeOfSession` finds it.
			advisoryScope: (role === "primary"
				? runtime.sessionScope
				: secondary
			).capture(),
		});
		expect(result?.failed).toEqual([]);
		expect(fs.readFileSync(file, "utf8")).toBe("const v = 1;\n");
		expect(runtime.fixedThisTurn.has(file)).toBe(true);
		return file;
	}

	/** One turn end through the real `handleTurnEnd`; no scope is the MCP shape. */
	async function endTurn(
		sessionId: string,
		sessionScope: SessionScope | undefined,
	): Promise<void> {
		await handleTurnEnd({
			ctxCwd: env.tmpDir,
			getFlag: () => false,
			dbg: () => {},
			runtime,
			cacheManager,
			knipClient: {
				ensureAvailable: async () => false,
				analyze: async () => EMPTY_KNIP,
			},
			deadCodeClients: [],
			depChecker: { ensureAvailable: async () => false },
			testRunnerClient: { getTestRunTarget: () => null },
			resetLSPService: () => {},
			resetFormatService: () => {},
			sessionId,
			...(sessionScope && { sessionScope }),
			// biome-ignore lint/suspicious/noExplicitAny: the dep surface is a dozen
			// client interfaces; these cells state only what they exercise.
		} as any);
	}

	it("keeps the primary's mark when a secondary session ends its turn", async () => {
		const primaryFile = await autofixedBy("primary", "primary");
		// The secondary's own edit, so its turn end reaches the clear.
		const otherFile = createTempFile(env.tmpDir, "src/other.ts", "\n");
		cacheManager.addModifiedRange(
			otherFile,
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			SECONDARY_ID,
		);

		await endTurn(SECONDARY_ID, secondary);

		expect(runtime.fixedThisTurn.has(primaryFile)).toBe(true);
	});

	// F1 (review r1): the drain's fence is the coordinator's scope, the
	// primary's, for a secondary too. Stamped with the fence, the secondary's
	// mark was cleared by the primary's turn end and kept by its own.
	it("clears a secondary's autofix mark at its own turn end and not the primary's", async () => {
		const secondaryFile = await autofixedBy("secondary", "secondary");

		await endTurn(PRIMARY_ID, runtime.sessionScope);
		expect(runtime.fixedThisTurn.has(secondaryFile)).toBe(true);

		await endTurn(SECONDARY_ID, secondary);
		expect(runtime.fixedThisTurn.has(secondaryFile)).toBe(false);
	});

	it("still clears the primary's marks at the primary's turn end", async () => {
		const primaryFile = await autofixedBy("primary", "primary");

		await endTurn(PRIMARY_ID, runtime.sessionScope);

		expect(runtime.fixedThisTurn.has(primaryFile)).toBe(false);
	});

	// F3 (review r1): the MCP route ends its turn with no session scope
	// (clients/mcp/session.ts); that clear drops every mark, owned or not.
	it("drops every mark at a turn end with no session scope (the MCP shape)", async () => {
		const ownedFile = await autofixedBy("primary", "owned");
		const unownedFile = createTempFile(env.tmpDir, "src/unowned.ts", "\n");
		runtime.fixedThisTurn.add(unownedFile);

		await endTurn(PRIMARY_ID, undefined);

		expect(runtime.fixedThisTurn.has(ownedFile)).toBe(false);
		expect(runtime.fixedThisTurn.has(unownedFile)).toBe(false);
	});

	it("leaves an unowned mark at a scoped turn end", async () => {
		const ownedFile = await autofixedBy("primary", "owned");
		const unownedFile = createTempFile(env.tmpDir, "src/unowned.ts", "\n");
		runtime.fixedThisTurn.add(unownedFile);

		await endTurn(PRIMARY_ID, runtime.sessionScope);

		expect(runtime.fixedThisTurn.has(ownedFile)).toBe(false);
		expect(runtime.fixedThisTurn.has(unownedFile)).toBe(true);
	});
});
