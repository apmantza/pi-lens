/**
 * The one answer to "may this root run its own code?" and the closed list of
 * analyzers that need no answer.
 *
 * Recurrence guarded: each lane decided trust for itself, so a project's own
 * analyzer config ran while pi read that project as untrusted.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNNERS } from "../../clients/test-runner-client.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	projectCodeAdmission,
	secondSessionMayRunItsCode,
} from "../../clients/project-code-admission.js";
import {
	PROJECT_CODE_REFUSED,
	type ProjectTrustState,
	resetProjectTrust,
	setHostProjectTrustLoader,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import { setAmbientAbortSignal } from "../../clients/safe-spawn.js";
import { TEST_RUNNER_MAX_TARGETS } from "../../clients/turn-end/test-runs.js";
import { setupTestEnvironment } from "./test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
let session: string;

const dir = (...parts: string[]): string => {
	const full = path.join(env.tmpDir, ...parts);
	fs.mkdirSync(full, { recursive: true });
	return full;
};

/** A folder pi would ask about: it holds pi resources of its own. */
const withPiResources = (...parts: string[]): string => {
	const root = dir(...parts);
	fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(root, ".pi", "settings.json"), "{}\n");
	return root;
};

/** The files `git worktree add` leaves; the repository rule reads them. */
const linkedWorktree = (...parts: string[]): string => {
	const record = dir("around", "session", ".git", "worktrees", "linked");
	const linked = dir(...parts);
	fs.writeFileSync(
		path.join(session, ".git", "HEAD"),
		"ref: refs/heads/main\n",
	);
	fs.writeFileSync(path.join(linked, ".git"), "gitdir: " + record + "\n");
	fs.writeFileSync(path.join(record, "commondir"), "../..\n");
	fs.writeFileSync(
		path.join(record, "gitdir"),
		path.join(linked, ".git") + "\n",
	);
	return linked;
};

const save = (answers: Record<string, boolean>): void =>
	fs.writeFileSync(
		path.join(dir("agent"), "trust.json"),
		JSON.stringify(answers),
	);

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-code-admission-");
	session = dir("around", "session");
	vi.stubEnv("PI_CODING_AGENT_DIR", dir("agent"));
	vi.spyOn(process, "cwd").mockReturnValue(session);
	resetDegradationLedger();
	// pi's own store and settings. Its walk for resources also reads the
	// folders above the fixture, which belong to the machine, so the fixture
	// answers that one question.
	setHostProjectTrustLoader(async () => ({
		...((await import("@earendil-works/pi-coding-agent")) as object),
		hasTrustRequiringProjectResources: (root: string) =>
			fs.existsSync(path.join(root, ".pi")),
	}));
});

afterEach(() => {
	setHostProjectTrustLoader(undefined);
	resetProjectTrust();
	resetDegradationLedger();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	env.cleanup();
});

describe("a root that is asked about", () => {
	const ask = async (trust: ProjectTrustState, root: string) => {
		setProjectTrustState(trust);
		return (
			(await projectCodeAdmission(session).refusal("tests", root)) === undefined
		);
	};

	it("gives the session project pi's own answer", async () => {
		expect(await ask("trusted", session)).toBe(true);
		expect(await ask("untrusted", session)).toBe(false);
		expect(await ask("unknown", session)).toBe(false);
		// `--approve` overrides a saved no for this run.
		save({ [session]: false });
		expect(await ask("trusted", session)).toBe(true);
	});

	it("covers a root inside a trusted project unless pi saved a no", async () => {
		const plain = dir("around", "session", "plain");
		const own = withPiResources("around", "session", "own");
		const denied = withPiResources("around", "session", "denied");
		save({ [denied]: false });
		expect(await ask("trusted", plain)).toBe(true);
		expect(await ask("trusted", own)).toBe(true);
		expect(await ask("trusted", denied)).toBe(false);
	});

	it("judges a root outside a trusted project on its own", async () => {
		const asked = withPiResources("other", "asked");
		const approved = withPiResources("other", "approved");
		save({ [approved]: true });
		expect(await ask("trusted", dir("other", "plain"))).toBe(true);
		expect(await ask("trusted", asked)).toBe(false);
		expect(await ask("trusted", approved)).toBe(true);
	});

	it("refuses what a refused project shares its code with", async () => {
		expect(await ask("untrusted", dir("around", "session", "pkg"))).toBe(false);
		expect(await ask("untrusted", dir("around"))).toBe(false);
	});

	it("refuses a linked worktree of a refused project", async () => {
		const linked = linkedWorktree("linked");
		expect(await ask("untrusted", linked)).toBe(false);
	});

	it("keeps pi's answer for an unrelated root when the session is refused", async () => {
		expect(await ask("untrusted", dir("other", "plain"))).toBe(true);
		expect(await ask("untrusted", withPiResources("other", "asked"))).toBe(
			false,
		);
	});
});

// #6895: a second session uses its own folder's settings.
describe("a second session's folder", () => {
	const ask = (folder: string | undefined, answered?: string) => {
		setProjectTrustState("trusted", answered);
		return secondSessionMayRunItsCode(folder);
	};

	it("uses its own folder's settings, and the first session's inside it", async () => {
		const beside = withPiResources("other", "beside");
		const inside = withPiResources("around", "session", "inside");
		expect(await ask(beside, session)).toBe(false);
		expect(await ask(inside, session)).toBe(true);
		save({ [beside]: true, [inside]: false });
		expect(await ask(beside, session)).toBe(true);
		expect(await ask(inside, session)).toBe(false);
		expect(await ask(session, session)).toBe(true);
	});

	it("needs both folders to be known", async () => {
		expect(await ask(session)).toBe(false);
		expect(await ask(undefined, session)).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"is the folder a link leads to",
		async () => {
			const link = path.join(dir("links"), "session");
			fs.symlinkSync(session, link);
			save({ [session]: false });
			expect(await ask(link, session)).toBe(true);
			expect(await ask(session, link)).toBe(true);
			const beside = withPiResources("other", "beside");
			const besideLink = path.join(dir("links"), "beside");
			fs.symlinkSync(beside, besideLink);
			expect(await ask(besideLink, session)).toBe(false);
			save({ [beside]: true });
			expect(await ask(besideLink, session)).toBe(true);
		},
	);
});

describe("refusal", () => {
	it("refuses an analyzer nobody classified and records it once", async () => {
		setProjectTrustState("untrusted");
		for (let turn = 0; turn < 2; turn++)
			expect(
				await projectCodeAdmission(session).refusal("a-new-analyzer", session),
			).toBe(PROJECT_CODE_REFUSED);
		const records = getDegradationSummary().filter(
			(entry) => entry.kind === "trust-refusal",
		);
		expect(records).toHaveLength(1);
		expect(records[0]?.count).toBe(1);
		expect(JSON.stringify(records)).toContain("a-new-analyzer");
	});

	it("starts the listed analyzers, and every analyzer in a trusted root", async () => {
		const { refusal } = projectCodeAdmission(session);
		setProjectTrustState("untrusted");
		expect(await refusal("gitleaks", session)).toBeUndefined();
		expect(await refusal("opengrep", session)).toBeUndefined();
		setProjectTrustState("trusted");
		expect(await refusal("knip", session)).toBeUndefined();
		expect(getDegradationSummary()).toEqual([]);
	});

	// Recurrence: the tool climbed from an approved folder to a project pi
	// was never asked about, and ran that project's config.
	it.each([
		["knip", "package.json"],
		["dead-code", "pyproject.toml"],
		["madge", ".madgerc"],
	])("judges %s by the folder that holds its %s", async (check, marker) => {
		const parent = withPiResources("above-" + check);
		const sub = dir("above-" + check, "docs");
		vi.stubEnv("HOME", env.tmpDir);
		vi.stubEnv("USERPROFILE", env.tmpDir);
		setProjectTrustState("trusted");
		const ask = () => projectCodeAdmission(sub).refusal(check, sub);
		expect(await ask()).toBeUndefined();
		fs.writeFileSync(path.join(parent, marker), "{}\n");
		expect(await ask()).toBe(PROJECT_CODE_REFUSED);
		save({ [parent]: true });
		expect(await ask()).toBeUndefined();
	});
});

describe("turn end leaves out the tests of a refused checkout", () => {
	// Recurrence: refused targets were removed after the cap, so they took the
	// places of the trusted project's tests, and none ran.
	it.each(["edited", "carried from the last turn"])(
		"before the target cap: %s",
		async (source) => {
			const refused = linkedWorktree("around", "session", "linked");
			save({ [refused]: false });
			setProjectTrustState("trusted");
			const cacheManager = new CacheManager(false);
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = session;
			const withTest = (root: string, name: string) => {
				const file = path.join(root, name + ".ts");
				fs.writeFileSync(file, "export {};\n");
				fs.writeFileSync(path.join(root, name + ".test.ts"), "export {};\n");
				return file;
			};
			const refusedFiles = Array.from(
				{ length: TEST_RUNNER_MAX_TARGETS },
				(_, i) => withTest(refused, "a" + i),
			);
			const own = withTest(session, "own");
			const testOf = (file: string) => file.replace(/\.ts$/, ".test.ts");
			const edited = source === "edited" ? [...refusedFiles, own] : [own];
			for (const file of edited)
				cacheManager.addModifiedRange(
					file,
					{ start: 1, end: 1 },
					false,
					session,
				);
			if (source !== "edited")
				cacheManager.writeCache(
					"test-runner-findings",
					{
						content: "",
						deferredTargets: refusedFiles.map((file) => ({
							testFile: testOf(file),
							runner: "vitest",
							attempts: 1,
							sessionId: runtime.telemetrySessionId,
						})),
					},
					session,
				);
			const ran: string[] = [];
			await handleTurnEnd({
				ctxCwd: session,
				getFlag: () => false,
				dbg: () => {},
				runtime,
				cacheManager,
				knipClient: {
					ensureAvailable: async () => false,
					analyze: async () => ({ success: true, issues: [] }),
				},
				deadCodeClients: [],
				depChecker: { ensureAvailable: async () => false },
				testRunnerClient: {
					getTestRunTarget: (file: string) => ({
						testFile: testOf(file),
						runner: "vitest",
						config: RUNNERS.vitest,
						strategy: "self",
					}),
					runTestFileAsync: async (file: string) => {
						ran.push(file);
						return {
							file,
							runner: "vitest",
							passed: 1,
							failed: 0,
							duration: 1,
						};
					},
					formatResult: () => "",
				},
				resetLSPService: () => {},
				resetFormatService: () => {},
			} as unknown as Parameters<typeof handleTurnEnd>[0]);
			expect(ran.map((file) => path.normalize(file))).toEqual([testOf(own)]);
			const records = JSON.stringify(getDegradationSummary());
			expect(records.split(JSON.stringify("tests:" + refused))).toHaveLength(2);
		},
	);
});

describe("a refused test that waits for a retry", () => {
	// Recurrence: a turn that refused the test settled it by path, so its batch
	// removed the retry an older batch queued while that batch ran.
	it("keeps the retry another batch queued for it", async () => {
		const linked = linkedWorktree("around", "session", "linked");
		setProjectTrustState("trusted");
		const cacheManager = new CacheManager(false);
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = session;
		const testOf = (file: string) => file.replace(/\.ts$/, ".test.ts");
		const withTest = (root: string) => {
			const file = path.join(root, "a.ts");
			fs.writeFileSync(file, "export {};\n");
			fs.writeFileSync(testOf(file), "export {};\n");
			return file;
		};
		const waiting = withTest(linked);
		const own = withTest(session);
		const record = () =>
			cacheManager.readCache<{
				content?: string;
				deferredTargets?: { testFile: string }[];
				provenance?: { revision?: { generation?: number } };
			}>("test-runner-findings", session)?.data;
		const queued = () =>
			(record()?.deferredTargets ?? []).map((row) =>
				path.normalize(row.testFile),
			);
		/** The next write of the record, by a turn end or by a batch. */
		const commit = cacheManager.writeCache.bind(cacheManager);
		let written = () => {};
		vi.spyOn(cacheManager, "writeCache").mockImplementation((...args) => {
			commit(...args);
			if (args[0] === "test-runner-findings") written();
		});
		const writeAfter = (act: () => void) =>
			new Promise<void>((resolve) => {
				written = resolve;
				act();
			});
		let finishOwn = () => {};
		const ownDone = new Promise<void>((resolve) => {
			finishOwn = resolve;
		});
		/** One real turn end; the returned call cuts the batch it launched. */
		const turn = async (edited: string) => {
			const batch = new AbortController();
			setAmbientAbortSignal(batch.signal);
			cacheManager.addModifiedRange(
				edited,
				{ start: 1, end: 1 },
				false,
				session,
			);
			await handleTurnEnd({
				ctxCwd: session,
				getFlag: () => false,
				dbg: () => {},
				runtime,
				cacheManager,
				knipClient: {
					ensureAvailable: async () => false,
					analyze: async () => ({ success: true, issues: [] }),
				},
				deadCodeClients: [],
				depChecker: { ensureAvailable: async () => false },
				testRunnerClient: {
					getTestRunTarget: (file: string) => ({
						testFile: testOf(file),
						runner: "vitest",
						config: RUNNERS.vitest,
						strategy: "self",
					}),
					runTestFileAsync: async (
						file: string,
						_root: string,
						request: { signal: AbortSignal },
					) => {
						if (path.normalize(file) === testOf(own)) await ownDone;
						else
							await new Promise<void>((resolve) =>
								request.signal.addEventListener("abort", () => resolve()),
							);
						return { file, runner: "vitest", passed: 1, failed: 0 };
					},
					formatResult: () => "",
				},
				resetLSPService: () => {},
				resetFormatService: () => {},
			} as unknown as Parameters<typeof handleTurnEnd>[0]);
			return () => batch.abort();
		};
		try {
			const cutFirst = await turn(waiting);
			const cutSecond = await turn(waiting);
			await writeAfter(cutFirst);
			expect(queued()).toEqual([testOf(waiting)]);
			save({ [linked]: false });
			await turn(own);
			await writeAfter(cutSecond);
			expect(queued()).toEqual([testOf(waiting)]);
			await writeAfter(finishOwn);
			expect(record()?.provenance?.revision?.generation).toBe(3);
			expect(queued()).toEqual([testOf(waiting)]);
		} finally {
			setAmbientAbortSignal(undefined);
		}
	});
});

describe("turn end asks before the import-cycle check", () => {
	it.each([
		["untrusted", 0],
		["trusted", 1],
	] as const)("%s: %i availability probes", async (trust, probes) => {
		setProjectTrustState(trust);
		const cacheManager = new CacheManager(false);
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = session;
		const file = path.join(session, "a.ts");
		fs.writeFileSync(file, "export {};\n");
		cacheManager.addModifiedRange(file, { start: 1, end: 1 }, false, session);
		const ensureAvailable = vi.fn(async () => false);
		await handleTurnEnd({
			ctxCwd: session,
			getFlag: (name: string) => name === "lens-turn-end-madge",
			dbg: () => {},
			runtime,
			cacheManager,
			knipClient: {
				ensureAvailable: async () => false,
				analyze: async () => ({ success: true, issues: [] }),
			},
			deadCodeClients: [],
			depChecker: { ensureAvailable },
			testRunnerClient: { getTestRunTarget: () => null },
			resetLSPService: () => {},
			resetFormatService: () => {},
		} as unknown as Parameters<typeof handleTurnEnd>[0]);
		expect(ensureAvailable).toHaveBeenCalledTimes(probes);
	});
});
