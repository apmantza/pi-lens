/**
 * #6226: `fixedThisTurn` is one store on the coordinator, which serves
 * concurrent secondary sessions. `pipeline.ts` skips an immediate autofix of a
 * file the store marks, so a mark must dedupe only the turn of the session
 * that made it:
 * - a secondary's turn end dropped the primary's marks, and the primary's next
 *   edit of the same file ran the autofix twice (the issue);
 * - a secondary's agent_end drain marked the files it fixed after its last
 *   turn_end, no turn end ever dropped those marks, and the primary's autofix
 *   of those files was skipped for the rest of the session (review r2, F9).
 *
 * Marks come from the production add routes: `markedBy` passes the tool_result
 * route's arguments (the coordinator capture as the fence, the session's own
 * scope ticket as the owner; runtime-tool-result.test.ts pins the call site),
 * and `drain` runs the real agent_end drain (`handleAgentEnd`) and its real
 * `runAutofix`, with only the Biome fixer doubled at its client boundary, as
 * runtime-agent-end-4862.test.ts does. Turn ends are the real `handleTurnEnd`
 * with the `sessionScope` index.ts hands it.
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
import {
	beginScope,
	type SessionScope,
	sessionFencedFixedThisTurn,
} from "../../clients/session-scope.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

// #6226 compile pin: every read and clear of the store names its owner, so a
// bare `has(path)` or `clear()` does not compile under any spelling (alias,
// destructure, bracket access); the process-wide clear is `clearAll()`.
// `npm run lint` (tsc over tests/, CI "Lint & type-check") reds on an unused
// directive if either owner ever becomes optional again.
void ((marks: FixedThisTurnMarks) => {
	// @ts-expect-error the owner is required; clearAll() drops every mark.
	marks.clear();
	// @ts-expect-error the owner is required; a mark dedupes only its owner.
	marks.has("a.ts");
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

type Role = "primary" | "secondary";
const UNFIXED = "let v = 1;\n";
const FIXED = "const v = 1;\n";

describe("#6226 fixed-this-turn marks dedupe only the turn of the session that made them", () => {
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
		vi.restoreAllMocks();
		resetProjectTrust();
		resetSessionScopedState(env.tmpDir);
		env.cleanup();
	});

	const biome = {
		isSupportedFile: () => true,
		resolveCommandForFile: async () => ({ cwd: "", command: "biome" }),
		fixFileAsync: async (filePath: string) => {
			const before = fs.readFileSync(filePath, "utf8");
			fs.writeFileSync(filePath, before.replace("let ", "const "));
			return { success: true, changed: true, fixed: 1 };
		},
	} as unknown as BiomeClient;

	const sessionIdOf = (role: Role) =>
		role === "primary" ? "primary-session" : "secondary-session";
	const scopeOf = (role: Role) =>
		role === "primary" ? runtime.sessionScope : secondary;
	const ownerOf = (role: Role) => scopeOf(role).scopeId;

	/** `role` writes `name` with unfixed bytes; its turn end has a worklist. */
	function editedBy(role: Role, name: string): string {
		const file = createTempFile(env.tmpDir, `src/${name}.ts`, UNFIXED);
		cacheManager.addModifiedRange(
			file,
			{ start: 1, end: 1 },
			false,
			env.tmpDir,
			sessionIdOf(role),
		);
		return file;
	}

	/** The tool_result route's mark: coordinator fence, the session's owner. */
	function markedBy(role: Role, file: string): void {
		sessionFencedFixedThisTurn(
			runtime.fixedThisTurn,
			runtime.captureSessionGeneration(),
			ownerOf(role),
		).add(file);
	}

	/** `role` rewrites `file` unfixed and its agent_end drain autofixes it. */
	async function drain(role: Role, file: string): Promise<void> {
		fs.writeFileSync(file, UNFIXED);
		runtime.deferMutation(
			file,
			env.tmpDir,
			"edit",
			env.tmpDir,
			"autofix",
			sessionIdOf(role),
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
			currentSessionId: sessionIdOf(role),
			sessionRole: role === "primary" ? "primary" : "concurrent-secondary",
			// index.ts:3966: the session's own scope, as `scopeOfSession` finds it.
			advisoryScope: scopeOf(role).capture(),
		});
		expect(result?.failed).toEqual([]);
	}

	/** One turn end through the real `handleTurnEnd`; no role is the MCP shape. */
	async function endTurn(role: Role | undefined): Promise<void> {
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
			sessionId: role ? sessionIdOf(role) : "mcp-session",
			...(role && { sessionScope: scopeOf(role) }),
			// biome-ignore lint/suspicious/noExplicitAny: the dep surface is a dozen
			// client interfaces; these cells state only what they exercise.
		} as any);
	}

	it("keeps the primary's mark when a secondary session ends its turn", async () => {
		const file = editedBy("primary", "primary");
		markedBy("primary", file);
		editedBy("secondary", "other");

		await endTurn("secondary");

		expect(runtime.fixedThisTurn.has(file, ownerOf("primary"))).toBe(true);
	});

	it("clears a secondary's mark at its own turn end and not the primary's", async () => {
		const file = editedBy("secondary", "secondary");
		markedBy("secondary", file);
		editedBy("primary", "other");

		await endTurn("primary");
		expect(runtime.fixedThisTurn.has(file, ownerOf("secondary"))).toBe(true);

		await endTurn("secondary");
		expect(runtime.fixedThisTurn.has(file, ownerOf("secondary"))).toBe(false);
	});

	it("still clears the primary's marks at the primary's turn end", async () => {
		const file = editedBy("primary", "primary");
		markedBy("primary", file);

		await endTurn("primary");

		expect(runtime.fixedThisTurn.has(file, ownerOf("primary"))).toBe(false);
	});

	// Review r1 F3: the MCP route ends its turn with no session scope
	// (clients/mcp/session.ts); that clear drops every owner's marks.
	it("drops every mark at a turn end with no session scope (the MCP shape)", async () => {
		const file = editedBy("primary", "shared");
		markedBy("primary", file);
		markedBy("secondary", file);

		await endTurn(undefined);

		expect(runtime.fixedThisTurn.has(file, ownerOf("primary"))).toBe(false);
		expect(runtime.fixedThisTurn.has(file, ownerOf("secondary"))).toBe(false);
	});

	// Review r2 CR1: two sessions marking one path kept only the last owner, so
	// the second owner's turn end dropped the first owner's mark too.
	it("keeps the primary's mark on a path both sessions marked when the secondary's turn ends", async () => {
		const file = editedBy("primary", "shared");
		markedBy("primary", file);
		markedBy("secondary", file);

		await endTurn("secondary");

		expect(runtime.fixedThisTurn.has(file, ownerOf("primary"))).toBe(true);
		expect(runtime.fixedThisTurn.has(file, ownerOf("secondary"))).toBe(false);
	});

	// The dedupe the marks exist for: a session's own mark skips its second
	// autofix of the file before its turn ends.
	it("skips the primary's autofix of a file the primary already fixed this turn", async () => {
		const file = editedBy("primary", "a");
		markedBy("primary", file);

		await drain("primary", file);

		expect(fs.readFileSync(file, "utf8")).toBe(UNFIXED);
	});

	// Review r2 F9, the reader half: a mark another session made does not skip
	// this session's autofix of the file.
	it("runs the primary's autofix of a file the secondary marked", async () => {
		const file = editedBy("secondary", "b");
		markedBy("secondary", file);

		await drain("primary", file);

		expect(fs.readFileSync(file, "utf8")).toBe(FIXED);
	});

	// Review r2 F9, the verify's sequence in process: the secondary's drain
	// fixes a file after its last turn end, then the primary writes it again.
	it("runs the primary's autofix of a file the secondary's agent_end drain fixed", async () => {
		const file = editedBy("secondary", "b");
		await drain("secondary", file);
		expect(fs.readFileSync(file, "utf8")).toBe(FIXED);

		await drain("primary", file);

		expect(fs.readFileSync(file, "utf8")).toBe(FIXED);
	});

	// Review r2 F9, the lifetime half: no turn end follows the drain, so its
	// marks drop when the run ends and the store stays bounded.
	it("drops a drain's own marks when its run ends", async () => {
		const file = editedBy("secondary", "b");

		await drain("secondary", file);

		expect(fs.readFileSync(file, "utf8")).toBe(FIXED);
		expect(runtime.fixedThisTurn.has(file, ownerOf("secondary"))).toBe(false);
	});

	it("drops the session's marks when its agent_end drain throws", async () => {
		const file = editedBy("secondary", "b");
		markedBy("secondary", file);
		vi.spyOn(runtime, "readGuardFor").mockImplementationOnce(() => {
			throw new Error("drain fault");
		});

		await expect(drain("secondary", file)).rejects.toThrow("drain fault");

		expect(runtime.fixedThisTurn.has(file, ownerOf("secondary"))).toBe(false);
	});
});
