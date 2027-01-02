// flake-shape: real-process-spawn — each route runs its real command (`rm`, `git rm`, `mv`) between the two bash hooks; a stubbed one would not prove what the command leaves on disk
/**
 * #6541: a deletion the agent made reaches every store, by every route.
 *
 * Recurrence: each route told the language server by hand and nobody else, so
 * knip replayed its answer, an importer's clean row stayed clean and its old
 * finding still held a commit; a deleted folder reached no store at all.
 *
 * Real: both bash hooks, `applyWorkspaceEdit`, `LSPService.renameFile`, the
 * publisher and its subscribers, the coordinator, the widget store and the
 * commit gate. Doubled: the language server's service, the host boundary.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishAgentDeletes } from "../../clients/agent-delete.js";
import { sweepInlineBlockerPastEof } from "../../clients/blocker-past-eof.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { hashContentBytes } from "../../clients/content-stamp.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import type { DiskChange } from "../../clients/disk-changes.js";
import { subscribeDiskChange } from "../../clients/disk-changes.js";
import {
	evaluateGitGuard,
	syncGitGuardRecord,
	writeGitGuardRecord,
} from "../../clients/git-guard.js";
import { applyWorkspaceEdit } from "../../clients/lsp/edits.js";
import { getLSPService, resetLSPService } from "../../clients/lsp/index.js";
import { workspaceFileCreatedAtFor } from "../../clients/lsp/workspace-diagnostics-session.js";
import type { LspMutationContext } from "../../clients/lsp-mutation.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { resetSessionScopedState } from "../../clients/runtime-session.js";
import { handleToolCall } from "../../clients/runtime-tool-call.js";
import { handleToolResult } from "../../clients/runtime-tool-result.js";
import {
	exportWidgetState,
	recordDiagnostics,
	recordFormatter,
	clearWidgetState,
} from "../../clients/widget-state.js";
import { installBusSinkReader } from "../support/bus-sink-reader.js";
import { execFileSync } from "../support/git-fixture-env.js";
import { runHandlerExpectingNoThrow } from "../support/handler-verdict.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import {
	addRenameClient,
	makeRenameClient,
} from "../support/lsp-rename-client-double.js";
import { withPlatform } from "../support/platform-stub.js";
import { setupTestEnvironment } from "./test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
let root: string;
let runtime: RuntimeCoordinator;
let publishes: DiskChange[];
let unsubscribe: () => void;
let held: string[];
const notified = vi.fn(async (_filePath: string, _type: number) => undefined);
let calls = 0;

const at = (name: string): string => path.join(root, name);
/** As a publish spells a path: the path-key form, forward-slashed on Windows. */
const keys = (files: readonly string[]): string[] => files.map(normalizeMapKey);
const publishedPaths = () =>
	publishes.map(({ paths }) => (paths === "unknown" ? paths : keys(paths)));
const toldDeleted = () =>
	keys(
		notified.mock.calls.filter(([, type]) => type === 3).map(([file]) => file),
	);

function write(name: string, text = "export const x = 1;\n"): string {
	fs.mkdirSync(path.dirname(at(name)), { recursive: true });
	fs.writeFileSync(at(name), text);
	return at(name);
}

beforeEach(async () => {
	env = setupTestEnvironment("pi-lens-6541-");
	root = env.tmpDir;
	resetSessionScopedState(root);
	clearWidgetState();
	runtime = new RuntimeCoordinator();
	runtime.projectRoot = root;
	publishes = [];
	held = [];
	unsubscribe = subscribeDiskChange("agent-delete-6541", (change) => {
		if (change.origin === "agent-delete") publishes.push(change);
	});
	notified.mockClear();
	await installLspServiceDouble({
		sendDeletedFiles: (files: string[]) => {
			for (const file of files) void notified(file, 3);
		},
		getOpenDocumentPaths: () => held,
	});
	// `peekLSPService` answers only for a service something has built.
	getLSPService();
});

afterEach(() => {
	unsubscribe();
	resetLSPService();
	env.cleanup();
});

/** One bash call as the host drives it: both hooks around the real command. */
async function bash(
	command: string,
	opts: { isError?: boolean; flags?: string[]; cwd?: string } = {},
): ReturnType<typeof handleToolResult> {
	const cwd = opts.cwd ?? root;
	const toolCallId = `c${++calls}`;
	const shared = {
		getFlag: (name: string) => opts.flags?.includes(name) === true,
		dbg: () => {},
		runtime,
		cacheManager: new CacheManager(false),
		resetLSPService: () => {},
		readGuard: runtime.readGuard,
		sessionId: "s-6541",
	};
	await runHandlerExpectingNoThrow(() =>
		handleToolCall({
			...shared,
			event: { toolName: "bash", toolCallId, input: { command } },
			ctx: { cwd },
			lensEnabled: true,
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
		} as unknown as Parameters<typeof handleToolCall>[0]),
	);
	try {
		execFileSync("sh", ["-c", command], { cwd, stdio: "ignore" });
	} catch {
		expect(opts.isError).toBe(true);
	}
	return handleToolResult({
		...shared,
		cwd,
		event: {
			toolName: "bash",
			toolCallId,
			input: { command },
			content: [{ type: "text", text: "ok" }],
			...(opts.isError && { isError: true }),
		},
		biomeClient: {},
		ruffClient: {},
		testRunnerClient: {},
		agentBehaviorRecord: () => [],
		formatBehaviorWarnings: () => "",
	} as unknown as Parameters<typeof handleToolResult>[0]);
}

const mutationContext = (): LspMutationContext =>
	({
		cwd: root,
		correlationId: "c-6541",
		tool: "lsp_navigation:rename_file",
		source: "lsp-rename",
		runtime,
		cacheManager: new CacheManager(false),
	}) as unknown as LspMutationContext;

const edit = (name: string) =>
	applyWorkspaceEdit(
		{
			documentChanges: [
				{
					kind: "delete",
					uri: pathToFileURL(at(name)).href,
					options: { recursive: true },
				},
			],
		} as never,
		root,
		{ mutationContext: mutationContext() },
	);

async function renameFile(from: string, to: string): Promise<void> {
	// The real module's lifecycle, not the double's: renameFile is the subject.
	const { LSPService } = await import("../../clients/lsp/index.js");
	const service = new LSPService();
	vi.spyOn(service, "notifyExternalFileChange").mockImplementation(notified);
	addRenameClient(service, "ts", root, makeRenameClient(root, null));
	const result = await service.renameFile(at(from), at(to), {
		cwd: root,
		apply: true,
		mutationContext: mutationContext(),
	});
	expect(result.applied).toBe(true);
}

const git = (...args: string[]) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		cwd: root,
		stdio: "ignore",
	});

function gitInit(): void {
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "base");
}

const FILE_ROUTES: Array<[string, () => Promise<unknown>]> = [
	["rm", () => bash("rm src/gone.ts")],
	["git rm", () => bash("git rm -q src/gone.ts")],
	["mv", () => bash("mv src/gone.ts elsewhere.ts")],
	["rename_file", () => renameFile("src/gone.ts", "elsewhere.ts")],
	["a workspace edit", () => edit("src/gone.ts")],
];
const FOLDER_ROUTES: Array<[string, () => Promise<unknown>]> = [
	["rm -r", () => bash("rm -r src")],
	["git rm -r", () => bash("git rm -rq src")],
	["mv", () => bash("mv src moved")],
	["a workspace edit", () => edit("src")],
];

const row = (file: string) =>
	exportWidgetState().files.find((f) => f.filePath === file);
/** Whether the footer and the reports may call `file` checked. */
const reads = (file: string): string => {
	const rec = row(file);
	if (!rec) return "absent";
	const stale = rec.allDiagnostics.some((d) => d.stale === true);
	return `${rec.hasFinalDiagnosticsSnapshot ? "checked" : "not checked"}${stale ? ", stale finding" : ""}`;
};

/** `file` was checked and came back clean. */
function clean(name: string, text: string): string {
	const file = write(name, text);
	recordDiagnostics(file, []);
	expect(reads(file)).toBe("checked");
	return file;
}

/** `file` was checked and holds one blocker, which a commit is refused for. */
function blocked(
	name: string,
	text: string,
	source: "lsp" | "ast-grep" | "tree-sitter" = "lsp",
	of: { takenAt?: number; sessionId?: string } = {},
): string {
	const file = write(name, text);
	const found = {
		id: "r:1",
		tool: source,
		runnerId: source,
		severity: "error" as const,
		semantic: "blocking" as const,
		message: "bad call",
		filePath: file,
		line: 1,
	};
	recordDiagnostics(file, [found]);
	runtime.blockers.recordInlineBlockers(
		file,
		"bad call",
		undefined,
		[source],
		[1],
		{
			size: Buffer.byteLength(text),
			sha256: hashContentBytes(Buffer.from(text)),
		},
		[found],
		undefined,
		of.takenAt ?? Date.now() + 1_000,
		of.sessionId,
	);
	runtime.updateGitGuardStatus(true, "bad call", file);
	return file;
}

const commit = () => evaluateGitGuard(runtime, new CacheManager(false), root);

/** The host's commit attempt: the look, then the gate, in one hook. */
const attempt = async (
	command = "git commit -m x",
	opts: {
		run?: RuntimeCoordinator;
		sessionId?: string;
		unguarded?: boolean;
	} = {},
): Promise<{ block?: boolean; reason?: string }> =>
	((await runHandlerExpectingNoThrow(() =>
		handleToolCall({
			event: {
				toolName: "bash",
				toolCallId: `c${++calls}`,
				input: { command },
			},
			getFlag: (name: string) => name === "lens-guard" && !opts.unguarded,
			dbg: () => {},
			runtime: opts.run ?? runtime,
			cacheManager: new CacheManager(false),
			readGuard: (opts.run ?? runtime).readGuard,
			...(opts.sessionId && { sessionId: opts.sessionId }),
			ctx: { cwd: root },
			lensEnabled: true,
			ensureLSPConfigInitialized: async () => {},
			updateLspStatus: () => {},
		} as unknown as Parameters<typeof handleToolCall>[0]),
	)) as { block?: boolean; reason?: string } | undefined) ?? {};

describe("a deleted file is one published change (#6541)", () => {
	for (const [name, run] of FILE_ROUTES)
		it(`${name}: names the path, moves the project sequence, tells the server`, async () => {
			const gone = write("src/gone.ts");
			clean("app.ts", 'import { x } from "./src/gone";\nx;\n');
			gitInit();
			const before = runtime.projectSeq;

			await run();

			expect(publishedPaths()).toEqual([keys([gone])]);
			expect(runtime.projectSeq).toBeGreaterThan(before);
			expect(toldDeleted()).toEqual(keys([gone]));
		});

	for (const [name, run] of FILE_ROUTES)
		it(`${name}: a clean importer is not checked, and a finding on one is out of date`, async () => {
			write("src/gone.ts");
			const importer = clean("app.ts", 'import { x } from "./src/gone";\nx;\n');
			const other = clean("other.ts", 'import "node:fs";\n');
			const found = blocked("held.ts", 'import { x } from "./src/gone";\nx;\n');
			gitInit();

			await run();

			expect(reads(importer)).toBe("not checked");
			expect(reads(other)).toBe("checked");
			expect(reads(found)).toBe("not checked, stale finding");
			expect(runtime.blockers.getInlineBlockersSnapshot()).toMatchObject([
				{ filePath: found, stale: true, staleReason: "dependency-drift" },
			]);
		});
});

describe("a stored project check after a delete", () => {
	// #6541: a gone path resolves to nothing, so an entry cannot say it read it;
	// refusing by path alone replayed the importer's old answer.
	for (const command of ["rm src/gone.ts", "rm -r src"])
		it(`${command}: is refused for every file of the project`, async () => {
			write("src/gone.ts");
			const refusedAt = () =>
				workspaceFileCreatedAtFor(
					() => true,
					// The form the publisher records and `createdSince` compares.
					(held) => held === normalizeMapKey(root),
					({ path: changed }) => changed === normalizeMapKey(root),
				);
			expect(refusedAt()).toBe(0);

			await bash(command);

			expect(refusedAt()).toBe(publishes[0]?.at);
		});
});

describe("a deleted folder reaches every file pi-lens held under it", () => {
	for (const [name, run] of FOLDER_ROUTES)
		it(`${name}: tells the server of each, and leaves a sibling with the same prefix alone`, async () => {
			const files = [write("src/a.ts"), write("src/deep/b.ts")];
			const sibling = write("src2/a.ts");
			const importer = clean("app.ts", 'import "./src/deep/b";\n');
			const besides = clean("besides.ts", 'import "./src2/a";\n');
			held = [...files, sibling];
			gitInit();

			await run();

			expect(publishedPaths()).toEqual([keys([at("src")])]);
			expect(toldDeleted()).toEqual(keys(files));
			expect(reads(importer)).toBe("not checked");
			expect(reads(besides)).toBe("checked");
		});
});

describe("where a deleted folder's files are known from", () => {
	it("an open document, a file the agent read, and one a look has stamped", async () => {
		const [open, read, stamped] = ["o.ts", "r.ts", "s.ts"].map((name) =>
			write(path.posix.join("src", name)),
		) as [string, string, string];
		held = [open];
		await installLspServiceDouble({
			sendDeletedFiles: (files: string[]) => {
				for (const file of files) void notified(file, 3);
			},
			getOpenDocumentPaths: () => held,
			getStampedPaths: () => [stamped],
		});
		getLSPService();
		fs.renameSync(at("src"), at("moved"));
		await publishAgentDeletes({
			root,
			gone: [at("src")],
			source: "bash-delete",
			readGuard: {
				hasKnownPath: () => true,
				getTrackedPaths: () => [read],
				forgetPath: () => {},
			},
		});
		expect(notified.mock.calls.map(([file]) => file).sort()).toEqual(
			[open, read, stamped].sort(),
		);
	});
});

describe("what publishes nothing", () => {
	it("a command that deletes nothing, or names a path that never was", async () => {
		write("kept.ts");
		gitInit();
		await bash("rm nope/gone.ts", { isError: true });
		await bash("rm -f ghost.ts");
		await bash("git rm -q --cached kept.ts");
		expect(publishes).toEqual([]);
		expect(notified).not.toHaveBeenCalled();
	});

	it("tells no server under --no-lsp, and still the other stores", async () => {
		write("src/gone.ts");
		const importer = clean("app.ts", 'import "./src/gone";\n');
		await bash("rm src/gone.ts", { flags: ["no-lsp"] });
		expect(notified).not.toHaveBeenCalled();
		expect(publishes).toHaveLength(1);
		expect(reads(importer)).toBe("not checked");
	});
});

describe("a delete the hooks could miss", () => {
	it("a command that failed after its rm", async () => {
		const gone = write("src/gone.ts");
		const importer = clean("app.ts", 'import "./src/gone";\n');
		await bash("rm src/gone.ts; false", { isError: true });
		expect(publishedPaths()).toEqual([keys([gone])]);
		expect(reads(importer)).toBe("not checked");
	});

	it("a command run from a folder below the project root", async () => {
		const gone = write("pkg/gone.ts");
		const importer = clean("pkg/app.ts", 'import "./gone";\n');
		await bash("rm gone.ts", { cwd: at("pkg") });
		expect(publishedPaths()).toEqual([keys([gone])]);
		expect(reads(importer)).toBe("not checked");
	});
});

describe("which files imported what is gone", () => {
	const cases: Array<
		[string, string, Record<string, string>, string, "in" | "out"]
	> = [
		[
			"a plain import",
			"rm lib/a.ts",
			{ "lib/a.ts": "export const a = 1;\n" },
			'import "./lib/a.js";\n',
			"in",
		],
		[
			"an index file",
			"rm lib/index.ts",
			{ "lib/index.ts": "export const a = 1;\n" },
			'import "./lib";\n',
			"in",
		],
		[
			"a barrel",
			"rm lib/a.ts",
			{
				"lib/a.ts": "export const a = 1;\n",
				"lib/index.ts": 'export * from "./a";\n',
			},
			'import { a } from "./lib";\na;\n',
			"in",
		],
		[
			"a tsconfig alias",
			"rm lib/a.ts",
			{
				"lib/a.ts": "export const a = 1;\n",
				"tsconfig.json":
					'{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["lib/*"]}}}\n',
			},
			'import "@lib/a";\n',
			"in",
		],
		[
			"a folder named by an alias",
			"rm -r lib",
			{
				"lib/a.ts": "export const a = 1;\n",
				"tsconfig.json":
					'{"compilerOptions":{"baseUrl":".","paths":{"@lib/*":["lib/*"]}}}\n',
			},
			'import "@lib/a";\n',
			"in",
		],
		[
			"a declaration script with no import",
			"rm globals.d.ts",
			{ "globals.d.ts": "declare const G: number;\n" },
			"export const g = G;\n",
			"in",
		],
		[
			"an unrelated module",
			"rm lib/a.ts",
			{
				"lib/a.ts": "export const a = 1;\n",
				"lib/b.ts": "export const b = 1;\n",
			},
			'import "./lib/b";\n',
			"out",
		],
		[
			"a file of another language",
			"rm notes.py",
			{ "notes.py": "x = 1\n" },
			'import "./lib/b";\n',
			"out",
		],
	];
	for (const [name, command, files, importer, verdict] of cases)
		it(`${name}: ${verdict}`, async () => {
			for (const [file, text] of Object.entries(files)) write(file, text);
			held = Object.keys(files).map(at);
			const app = clean("app.ts", importer);
			await bash(command);
			expect(reads(app)).toBe(verdict === "in" ? "not checked" : "checked");
		});

	it("a Go file of the same package, and one that imports the package", async () => {
		write("go.mod", "module example.com/m\n\ngo 1.22\n");
		write("lib/a.go", "package lib\n\nfunc A() {}\n");
		const peer = clean("lib/b.go", "package lib\n\nfunc B() { A() }\n");
		const user = clean(
			"main.go",
			'package main\n\nimport "example.com/m/lib"\n\nfunc main() { lib.A() }\n',
		);
		const alone = clean("cmd/x.go", "package main\n\nfunc main() {}\n");
		// Compiled only into the test variant, so no other file needs it.
		write("lib/a_test.go", "package lib\n");
		await bash("rm lib/a_test.go");
		expect([peer, user, alone].map(reads)).toEqual([
			"checked",
			"checked",
			"checked",
		]);
		await bash("rm lib/a.go");
		expect([peer, user, alone].map(reads)).toEqual([
			"not checked",
			"not checked",
			"checked",
		]);
	});

	it("a language whose imports cannot be read is not checked, and its blocker stays", async () => {
		write("Lib.swift", "func lib() {}\n");
		const quiet = clean("Main.swift", "lib()\n");
		const found = blocked("Other.swift", "lib()\n");
		write("notes.py");
		await bash("rm notes.py");
		expect(reads(quiet)).toBe("checked");
		await bash("rm Lib.swift");
		expect(reads(quiet)).toBe("not checked");
		// Not known to depend on it, so the finding is not called out of date.
		expect(reads(found)).toBe("not checked");
		expect(commit()).toMatchObject({ block: true });
		expect(commit()).toMatchObject({ block: true });
		expect(runtime.blockers.hasInlineBlocker(found)).toBe(true);
	});
});

/**
 * Recurrence: a slow or broken publish left importers reading as clean with no
 * trace of it in any log.
 */
describe("what a delete leaves in the records", () => {
	const sink = installBusSinkReader();
	beforeEach(() => resetDegradationLedger());
	const recorded = (kind: string) =>
		getDegradationSummary().filter((group) => group.kind === kind);

	it("one row per command, with what it took and what it marked", async () => {
		// Checked too, and not judged: it is gone, and reading it for its imports
		// would spend the budget of the files that are left.
		clean("src/a.ts", "export const x = 1;\n");
		write("src/b.ts");
		held = [at("src/a.ts"), at("src/b.ts")];
		clean("app.ts", 'import "./src/a";\n');
		clean("other.ts", 'import "node:fs";\n');
		await bash("rm -r src");
		const rows = (await sink.latencyRows()).filter(
			(r) => r.phase === "agent_delete_published",
		);
		expect(rows).toMatchObject([
			{
				result: "bash-delete:1",
				metadata: { gone: 1, files: 2, importersMarked: 1, filesJudged: 2 },
			},
		]);
	});

	it("importers past the time budget are not checked, and it is recorded", async () => {
		write("gone.ts");
		const unread = clean("app.ts", 'import "node:fs";\n');
		// Of another language, and still not checked: its imports were not read.
		const foreign = clean("Main.swift", "main()\n");
		let now = 0;
		vi.spyOn(performance, "now").mockImplementation(() => (now += 1_000));
		await bash("rm gone.ts");
		vi.mocked(performance.now).mockRestore();
		expect(reads(unread)).toBe("not checked");
		expect(reads(foreign)).toBe("not checked");
		expect(recorded("gone-importers-incomplete")).toHaveLength(1);
	});

	// Recurrence: the known files' keys were lowercased on Windows and the
	// folder's was not, so a deleted folder held none of them.
	it("matches a deleted folder to its files in one key form on Windows", async () => {
		const forgotten: string[] = [];
		await withPlatform("win32", () =>
			publishAgentDeletes({
				root,
				gone: ["Repo/Src"],
				source: "bash-delete",
				readGuard: {
					hasKnownPath: () => true,
					getTrackedPaths: () => ["Repo/Src/a.ts"],
					forgetPath: (file) => void forgotten.push(file),
				},
			}),
		);
		expect(forgotten).toContain("Repo/Src/a.ts");
	});

	// Recurrence: the bridge forgets the path, then its publisher runs after an
	// import and forgot the read of the file written there since.
	it("keeps the read of a file that is back before the publish ran", async () => {
		const back = write("back.ts");
		runtime.readGuard.recordWritten(back);
		await publishAgentDeletes({
			root,
			gone: [back],
			source: "bridge-delete",
			readGuard: runtime.readGuard,
		});
		expect(runtime.readGuard.hasKnownPath(back)).toBe(true);
	});

	it("a publish that fails is recorded and does not throw", async () => {
		await publishAgentDeletes({
			root,
			gone: [at("gone.ts")],
			source: "bash-delete",
			readGuard: {
				hasKnownPath: () => true,
				forgetPath: () => {
					throw new Error("guard broke");
				},
			},
		});
		expect(recorded("agent-delete-publish-failed")).toHaveLength(1);
	});
});

describe("the commit gate after a delete", () => {
	it("names the deleted import once, then no longer counts the finding", async () => {
		write("gone.ts");
		const found = blocked("app.ts", 'import "./gone";\n');
		await bash("rm gone.ts");

		const first = commit();
		expect(first.block).toBe(true);
		expect(first.reason).toContain(
			"app.ts imports gone.ts, which was deleted after pi-lens recorded a blocker in it",
		);
		expect(commit().block).toBe(false);
		// RECURRENCE GUARDED: #5968 takes a released record back when its file holds
		// the recorded bytes, which an importer nobody edited always does.
		expect(commit().block).toBe(false);
		// The finding is still on screen, out of date.
		expect(reads(found)).toBe("not checked, stale finding");
	});

	it("says a commit ran unchecked only where --lens-guard is on", async () => {
		// RECURRENCE GUARDED: #5968: `lens_diagnostics` releases an outside fix
		// too, so without the flag a result would credit a guard that is off.
		const file = blocked("app.ts", "bad();\n", "lsp", {
			takenAt: Date.now() - 1_000,
		});
		fs.writeFileSync(file, "good();\n");
		runtime.blockers.retireInlineBlockersChangedOnDisk({
			sessionId: undefined,
		});
		const off = await bash("git commit -m x", { isError: true });
		expect(JSON.stringify(off ?? {})).not.toContain("not checked");
		const on = await bash("git commit -m x", {
			isError: true,
			flags: ["lens-guard"],
		});
		expect(JSON.stringify(on)).toContain("not checked: app.ts");
	});

	it("keeps an ast-grep finding on an importer as a current blocker", async () => {
		write("gone.ts");
		blocked("app.ts", 'import "./gone";\n', "ast-grep");
		await bash("rm gone.ts");
		expect(commit().block).toBe(true);
		expect(commit().block).toBe(true);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).not.toBe(
			true,
		);
	});

	/** The turn end's stored record: a blocker in each of `files`. */
	const blockOn = (...files: string[]): void => {
		const text = files.map((file) => `${file}: bad call`).join("\n");
		writeGitGuardRecord(new CacheManager(false), runtime, root, {
			content: text,
			blockerContent: text,
			blockingFiles: files,
			hasBlockers: true,
			affectedFiles: files,
			sessionId: runtime.telemetrySessionId,
			projectSeqStart: runtime.projectSeq,
			projectSeqEnd: runtime.projectSeq,
			fileSeqByPath: {},
			fileContentHashes: {},
			consumed: false,
		});
	};

	const DELETES: Array<[string, () => Promise<unknown>]> = [
		["rm", () => bash("rm src/bad.ts")],
		["rm -r", () => bash("rm -r src")],
		["git rm", () => bash("git rm -q src/bad.ts")],
		["find -delete", () => bash("find src -name bad.ts -delete")],
		["a workspace edit", () => edit("src/bad.ts")],
		[
			"a move out of the project",
			async () => {
				const away = setupTestEnvironment("pi-lens-6541-away-");
				try {
					await bash(`mv src/bad.ts '${away.tmpDir}'`);
				} finally {
					away.cleanup();
				}
			},
		],
	];
	const RENAMES: Array<[string, string, () => Promise<unknown>]> = [
		["mv", "new.ts", () => bash("mv src/bad.ts new.ts")],
		["git mv", "new.ts", () => bash("git mv src/bad.ts new.ts")],
		["rename_file", "new.ts", () => renameFile("src/bad.ts", "new.ts")],
		["mv of its folder", "lib/bad.ts", () => bash("mv src lib")],
		["git mv of its folder", "lib/bad.ts", () => bash("git mv src lib")],
		[
			"cp, then rm",
			"keep.ts",
			() => bash("cp src/bad.ts keep.ts && rm src/bad.ts"),
		],
		[
			"mv beside a copy of another file of its size",
			"new.ts",
			() => {
				write("other.ts", "abc();\n");
				return bash("cp other.ts copy.ts && mv src/bad.ts new.ts");
			},
		],
		[
			"a workspace edit that renames its folder",
			"lib/bad.ts",
			() =>
				applyWorkspaceEdit(
					{
						documentChanges: [
							{
								kind: "rename",
								oldUri: pathToFileURL(at("src")).href,
								newUri: pathToFileURL(at("lib")).href,
							},
						],
					} as never,
					root,
					{ mutationContext: mutationContext() },
				),
		],
	];

	// Recurrence: the delete moves the project sequence, so the turn end's own
	// record read as another state's, and the refusal said to write the deleted
	// file again.
	for (const [name, run] of DELETES)
		it(`${name} of the blocked file: neither its finding nor the stored record holds a commit`, async () => {
			const bad = blocked("src/bad.ts", "bad();\n");
			blockOn(bad);
			gitInit();
			expect(commit().block).toBe(true);
			await run();
			expect((await attempt()).block).not.toBe(true);
		});

	// Recurrence: the old path was gone, so the rename read as a delete and the
	// same bytes were committed unchecked at the new one.
	for (const [name, to, run] of RENAMES) {
		it(`${name}: the finding holds at the new path while no check answered`, async () => {
			blocked("src/bad.ts", "bad();\n");
			gitInit();
			await run();
			expect(commit().block).toBe(true);
			expect(commit().block).toBe(true);
			expect(
				runtime.blockers
					.getInlineBlockersSnapshot()
					.map(({ filePath, diagnostics }) => ({
						filePath: normalizeMapKey(filePath),
						diagnostics: keys((diagnostics ?? []).map((d) => d.filePath ?? "")),
					})),
			).toEqual([
				{ filePath: normalizeMapKey(at(to)), diagnostics: keys([at(to)]) },
			]);
		});

		it(`${name}: the stored record alone still holds a commit`, async () => {
			blockOn(write("src/bad.ts", "bad();\n"));
			gitInit();
			await run();
			expect(commit()).toMatchObject({
				block: true,
				reason: expect.stringContaining("Write the affected files again"),
			});
		});
	}

	const held = () =>
		runtime.blockers
			.getInlineBlockersSnapshot()
			.map((r) => [
				path.relative(root, r.filePath),
				[...(r.sources ?? [])].sort().join("+"),
			])
			.sort();

	// Recurrence: the first destination with the bytes took both findings, and
	// the other was committed unchecked.
	it("two moved files with the same bytes: each destination holds both findings", async () => {
		blocked("a.ts", "bad();\n", "tree-sitter");
		blocked("b.ts", "bad();\n", "lsp");
		await bash("mv a.ts c.ts && mv b.ts d.ts");
		expect(held()).toEqual([
			["c.ts", "lsp+tree-sitter"],
			["d.ts", "lsp+tree-sitter"],
		]);
	});

	// Recurrence: the carried record replaced the destination's, whose finding
	// no source had answered.
	it("a move onto a blocked file keeps both findings until each source answers", async () => {
		blocked("a.ts", "bad();\n", "tree-sitter");
		blocked("b.ts", "bad();\nworse();\n", "lsp");
		const b = at("b.ts");
		runtime.blockers.recordDeferredInlineBlockers(
			b,
			[
				{
					id: "two",
					message: "worse call",
					filePath: b,
					line: 5,
					severity: "error",
					semantic: "blocking",
					tool: "lsp",
					runnerId: "lsp",
				},
			],
			{ recordedAtMs: Date.now() },
		);
		await bash("mv a.ts b.ts");
		expect(held()).toEqual([["b.ts", "lsp+tree-sitter"]]);
		// The overwritten file's line 5 is no line of these bytes.
		expect(sweepInlineBlockerPastEof(runtime, root).demoted).toBe(0);
		const answer = (runner: string) =>
			runtime.blockers.clearInlineBlockers(b, undefined, undefined, {
				authored: true,
				sha256: hashContentBytes(Buffer.from("bad();\n")),
				answered: [runner],
			});
		expect(answer("tree-sitter")).toBe(false);
		expect(answer("lsp")).toBe(false);
		expect(commit().block).toBe(true);
	});

	it("a move onto a blocked file whose record is text only keeps its text", async () => {
		blocked("a.ts", "bad();\n", "lsp");
		const b = write("b.ts", "old();\n");
		runtime.blockers.recordInlineBlockers(b, "older finding");
		await bash("mv a.ts b.ts");
		const [record] = runtime.blockers.getInlineBlockersSnapshot();
		expect(record?.summary).toContain("older finding");
		expect(record?.summary).toContain("bad call");
		// What raised the text is not known, so no server's answer retires it.
		expect(
			runtime.blockers.retireInlineBlockerOnConfirmedClean(b, undefined, [
				"lsp",
			]),
		).toBe(false);
	});

	// Recurrence: a demotion or a policy verdict of one side outlived the merge,
	// so the other side's findings were shown as out of date or not counted.
	it("a merged record is live: no demotion or policy verdict of either side", async () => {
		const a = blocked("a.ts", "bad();\n", "lsp");
		blocked("b.ts", "bad();\n", "lsp");
		runtime.blockers.markImportGone(a, at("missing.ts"));
		runtime.blockers.applyInlineBlockerPolicyVerdicts([a]);
		// No check of the new path, as for a workspace edit.
		fs.renameSync(a, at("b.ts"));
		await publishAgentDeletes({
			root,
			gone: [a],
			arrived: [at("b.ts")],
			source: "workspace-edit",
			runtime,
		});
		const [record] = runtime.blockers.getInlineBlockersSnapshot();
		expect(record).toMatchObject({ stale: false, policySuppressed: false });
		expect(record?.goneImport).toBeUndefined();
	});

	it("a renamed file is released once the runner that raised its finding answers clean", async () => {
		blocked("bad.ts", "bad();\n", "tree-sitter");
		await bash("mv bad.ts new.ts");
		expect(commit()).toEqual({ block: false });
	});

	it("an edit of a renamed file settles it as any edit does", async () => {
		blocked("bad.ts", "bad();\n");
		await bash("mv bad.ts new.ts");
		expect(commit().block).toBe(true);
		await bash("echo 'export const ok = 1;' > new.ts");
		expect(commit()).toEqual({ block: false });
	});

	it("a blocked file that is deleted, then written again, is held for what it holds now", async () => {
		const bad = blocked("bad.ts", "bad();\n");
		blockOn(bad);
		await bash("rm bad.ts");
		expect(commit().block).toBe(false);
		await bash("echo 'export const ok = 1;' > bad.ts");
		expect(commit().block).toBe(true);
	});

	it("a step of another process beside the delete: the stored record holds", async () => {
		blockOn(write("bad.ts", "bad();\n"));
		await bash("rm bad.ts");
		runtime.mergeProjectSequence(runtime.projectSeq + 1, new Map());
		expect(commit().block).toBe(true);
	});

	it("a stored record of another file still holds after a delete", async () => {
		write("gone.ts");
		blockOn(write("other.ts"));
		await bash("rm gone.ts");
		expect(commit()).toMatchObject({
			block: true,
			reason: expect.stringContaining("Write the affected files again"),
		});
	});

	/** `app.ts` has a type error; each case deletes something else. */
	const TYPE_ERROR = "export const n: number = 's';\n";
	const ALIAS =
		'{"compilerOptions":{"baseUrl":".","paths":{"@api":["lib/impl.ts"]}}}\n';

	it("an alias that resolved to the deleted file is an import of it", async () => {
		write("tsconfig.json", ALIAS);
		write("lib/impl.ts");
		blocked("app.ts", `import "@api";\n${TYPE_ERROR}`);
		const importer = clean("clean.ts", 'import "@api";\n');
		await bash("rm lib/impl.ts");
		expect(reads(importer)).toBe("not checked");
		expect(commit().reason).toContain(
			`app.ts imports ${path.join("lib", "impl.ts")},`,
		);
		expect(commit().block).toBe(false);
	});

	it("names the import that is gone, not the first path of the command", async () => {
		write("d/aaa.ts");
		write("d/used.ts");
		blocked("app.ts", `import "./d/used";\n${TYPE_ERROR}`);
		await bash("rm d/aaa.ts d/used.ts");
		expect(commit().reason).toContain(
			`app.ts imports ${path.join("d", "used.ts")},`,
		);
	});

	// Recurrence: a shared name counted as an import, and the gate let the type
	// error through at the second try.
	const GUESSES: Array<[string, string, string]> = [
		[
			"a file with the name of a broken import",
			"tools/utils.ts",
			"./gen/utils",
		],
		[
			"a file with the name of a package entry",
			"tools/utils.ts",
			"lodash/utils",
		],
		["a declaration script", "globals.d.ts", "node:fs"],
	];
	for (const [name, gone, source] of GUESSES)
		it(`${name} deleted: the finding holds every commit`, async () => {
			write(gone, "declare const G: number;\n");
			const app = blocked("src/app.ts", `import "${source}";\n${TYPE_ERROR}`);
			await bash(`rm ${gone}`);
			for (let i = 0; i < 3; i += 1)
				expect(commit()).toMatchObject({
					block: true,
					reason: expect.stringContaining("bad call"),
				});
			expect(reads(app)).toBe("not checked");
		});

	// Recurrence: a slower runner's finding joined the blocker after the delete
	// and was released with it.
	it("a finding another runner adds after the delete holds every commit", async () => {
		write("gone.ts");
		const app = blocked("app.ts", `import "./gone.js";\n${TYPE_ERROR}`);
		await bash("rm gone.ts");
		expect(
			runtime.blockers.recordDeferredInlineBlockers(
				app,
				[
					{
						id: "late",
						message: "late",
						filePath: app,
						line: 2,
						severity: "error",
						semantic: "blocking",
						tool: "tree-sitter",
					},
				],
				{ recordedAtMs: Date.now() },
			),
		).toBe(1);
		for (let commits = 0; commits < 3; commits += 1)
			expect(commit().block).toBe(true);
	});

	it("a barrel whose module was deleted: the finding of its importer holds", async () => {
		write("lib/a.ts");
		write("lib/index.ts", 'export * from "./a";\n');
		blocked("app.ts", `import "./lib";\n${TYPE_ERROR}`);
		await bash("rm lib/a.ts");
		expect(commit().block).toBe(true);
		expect(commit().block).toBe(true);
	});

	it("an import that is back on disk: the finding holds again", async () => {
		write("x.ts");
		blocked("app.ts", `import "./x";\n${TYPE_ERROR}`);
		gitInit();
		await bash("rm x.ts");
		await bash("git checkout -- x.ts");
		expect(commit()).toMatchObject({
			block: true,
			reason: expect.stringContaining("bad call"),
		});
		expect(commit().block).toBe(true);

		await bash("rm x.ts");
		expect(commit().reason).toContain("app.ts imports x.ts,");
		await bash("git checkout -- x.ts");
		expect(commit().block).toBe(true);
	});

	// Recurrence: the probe of one operand threw, the hook's outer catch took it,
	// and the commit beside it was never judged.
	it("an operand that cannot be probed does not open the gate for a chained commit", async () => {
		write("package.json", "{}\n");
		blocked("bad.ts", "bad();\n");
		const verdict = await runHandlerExpectingNoThrow(() =>
			handleToolCall({
				event: {
					toolName: "bash",
					toolCallId: `c${++calls}`,
					input: { command: "rm package.json/child.ts; git commit -m x" },
				},
				getFlag: (name: string) => name === "lens-guard",
				dbg: () => {},
				runtime,
				cacheManager: new CacheManager(false),
				readGuard: runtime.readGuard,
				ctx: { cwd: root },
				lensEnabled: true,
				ensureLSPConfigInitialized: async () => {},
				updateLspStatus: () => {},
			} as unknown as Parameters<typeof handleToolCall>[0]),
		);
		expect(verdict).toMatchObject({ block: true });
	});
});

// #6746: a git checkout moves or deletes files as `mv` and `rm` do. Recurrence:
// only the agent's own delete carried a blocker and marked importers, so the
// commit gate forgot an error that was still in the moved file.
describe("#6746: a git checkout reaches the records of a gone file", () => {
	/** A commit on branch `other` made by `change`; HEAD returns to the first. */
	const branch = (change: () => void) => {
		gitInit();
		git("checkout", "-qb", "other");
		change();
		git("add", "-A");
		git("commit", "-qm", "other");
		git("checkout", "-q", "-");
	};
	const blockedFiles = () =>
		runtime.blockers
			.getInlineBlockersSnapshot()
			.map((record) => path.relative(root, record.filePath))
			.sort();

	it("a checkout that renames a blocked file keeps the block, there and back", async () => {
		blocked("a.ts", "bad();\n", "lsp");
		branch(() => fs.renameSync(at("a.ts"), at("b.ts")));
		await bash("git checkout -q other");
		expect(blockedFiles()).toEqual(["b.ts"]);
		expect(commit().block).toBe(true);
		await bash("git checkout -q -");
		expect(blockedFiles()).toEqual(["a.ts"]);
		expect(commit().block).toBe(true);
	});

	// Recurrence (review F1): the deleted declaration file was published first,
	// and its importer pass dropped the moved file's record before the move was
	// seen, so the commit gate opened on an error that is still there.
	it.each([
		["a checkout", "git checkout -q other"],
		["an agent command", "mv a.ts b.ts && rm types.d.ts"],
	])(
		"%s that also deletes a declaration file keeps the moved block",
		async (_name, command) => {
			write("types.d.ts", "declare const G: number;\n");
			blocked("a.ts", "bad();\n", "lsp");
			branch(() => {
				fs.renameSync(at("a.ts"), at("b.ts"));
				fs.rmSync(at("types.d.ts"));
			});
			await bash(command);
			expect(blockedFiles()).toEqual(["b.ts"]);
			expect(commit().block).toBe(true);
		},
	);

	// Recurrence (review F2): a record of a file some other change removed moved
	// onto an unrelated new file with the same bytes.
	it("a record outside the change is not moved onto equal bytes", async () => {
		const other = blocked("other/m.ts", "bad();\n", "lsp");
		write("gone.ts");
		fs.rmSync(other);
		write("n.ts", "bad();\n");
		await publishAgentDeletes({
			root,
			gone: [at("gone.ts")],
			arrived: [at("n.ts")],
			source: "workspace-edit",
			runtime,
		});
		expect(blockedFiles()).toEqual([]);
	});

	it("a checkout that deletes a file leaves its clean importer unchecked", async () => {
		write("gone.ts");
		const app = clean("app.ts", 'import { x } from "./gone";\nx;\n');
		branch(() => fs.rmSync(at("gone.ts")));
		await bash("git checkout -q other");
		expect(reads(app)).toBe("not checked");
	});

	it("a checkout that rewrites the bytes of a moved blocked file carries no record", async () => {
		blocked("a.ts", "bad();\n", "lsp");
		branch(() => {
			fs.rmSync(at("a.ts"));
			write("b.ts", "good();\n");
		});
		await bash("git checkout -q other");
		expect(blockedFiles()).toEqual([]);
		expect(row(at("b.ts"))).toBeUndefined();
	});

	// The two ends of a move land in different 64-path publishes.
	it("a folder of more than 64 files keeps each block", async () => {
		const names = Array.from({ length: 70 }, (_, i) => "f" + (i + 100) + ".ts");
		for (const name of names) write("src/" + name, "// " + name + "\n");
		blocked("src/f100.ts", "bad();\n", "lsp");
		branch(() => fs.renameSync(at("src"), at("zed")));
		await bash("git checkout -q other");
		expect(blockedFiles()).toEqual([path.join("zed", "f100.ts")]);
		expect(commit().block).toBe(true);
	});
});

// #6746: the same moves and deletes, made by a program pi-lens did not start.
// Recurrence: the ledger dropped the record of a missing file on its next read,
// so the commit gate opened on an error that was still in the moved file.
describe("#6746: a blocked file another program moved or deleted", () => {
	const blockedFiles = () =>
		runtime.blockers
			.getInlineBlockersSnapshot()
			.map((record) => path.relative(root, record.filePath))
			.sort();
	const move = (from: string, to: string) => {
		fs.mkdirSync(path.dirname(at(to)), { recursive: true });
		fs.renameSync(at(from), at(to));
	};

	/** As the gate prints a project path. */
	const native = (name: string) => name.split("/").join(path.sep);

	it("mv: the block holds at the new path, and importers are not checked", async () => {
		blocked("src/bad.ts", "bad();\n");
		const app = clean("app.ts", 'import "./src/bad";\n');
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		for (let i = 0; i < 2; i += 1)
			expect(await attempt()).toMatchObject({
				block: true,
				reason: expect.stringContaining("bad call"),
			});
		expect(blockedFiles()).toEqual([path.join("src", "moved.ts")]);
		expect(reads(app)).toBe("not checked");
	});

	it("rm: no commit is held, and importers are not checked", async () => {
		blocked("src/bad.ts", "bad();\n");
		const app = clean("app.ts", 'import "./src/bad";\n');
		gitInit();
		fs.rmSync(at("src/bad.ts"));
		expect((await attempt()).block).not.toBe(true);
		expect(reads(app)).toBe("not checked");
	});

	/** A blocker taken before the test's own moves, as a real one is. */
	const taken = { takenAt: 1 };
	const unplaced = () =>
		getDegradationSummary().filter(
			(group) => group.kind === "gone-blocker-unplaced",
		);

	// Decided cell: moved and edited. Nothing says which new file it is, so the
	// gate names what no check has read, once.
	it("mv, then an edit: one refusal names the unchecked new file", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", taken);
		write("notes.md", "old\n");
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		write("src/moved.ts", "bad(1);\n");
		clean("src/seen.ts", "export {};\n");
		write("scratch.md", "new\n");

		const { block, reason } = await attempt();
		expect(block).toBe(true);
		expect(reason).toContain(`${native("src/bad.ts")} disappeared`);
		expect(reason).toContain(
			`one of which may be it: ${native("src/moved.ts")}. `,
		);
		expect((await attempt()).block).not.toBe(true);
	});

	it("names three unchecked files and counts the rest", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", taken);
		gitInit();
		fs.rmSync(at("src/bad.ts"));
		for (const name of ["a", "b", "c", "d", "e"]) write(name + ".ts");
		expect((await attempt()).reason).toContain("a.ts, b.ts, c.ts and 2 more. ");
	});

	// Recurrence: git lists a nested checkout as one new path, and its name can
	// read as a source file, so the gate asked for a check of a folder.
	it("rm beside a new nested checkout named like a source file holds no commit", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", taken);
		gitInit();
		fs.rmSync(at("src/bad.ts"));
		write("vendor/three.ts/a.md");
		git("-C", "vendor/three.ts", "init", "-q");
		git("-C", "vendor/three.ts", "add", "-A");
		git("-C", "vendor/three.ts", "commit", "-qm", "nested");
		expect((await attempt()).block).not.toBe(true);
	});

	// Recurrence: a formatter run moved the time of the old clean answer past the
	// overwrite, so the moved error lost its block.
	it("mv over a clean file: a later formatter run is no check of the new bytes", async () => {
		blocked("src/bad.ts", "bad();\n");
		const target = write("src/target.ts", "export {};\n");
		recordDiagnostics(target, [], undefined, Date.now() - 60_000);
		gitInit();
		move("src/bad.ts", "src/target.ts");
		recordFormatter(target, "prettier", false, false);
		expect((await attempt()).reason).toContain("bad call");
		expect(blockedFiles()).toEqual([path.join("src", "target.ts")]);
	});

	it("rm beside an edit of a tracked file holds no commit", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", taken);
		write("other.ts");
		gitInit();
		fs.rmSync(at("src/bad.ts"));
		write("other.ts", "export const y = 2;\n");
		expect((await attempt()).block).not.toBe(true);
	});

	it("is published once, with both ends of the move", async () => {
		blocked("src/bad.ts", "bad();\n");
		blocked("src/late.ts", "late();\n", "lsp", taken);
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		fs.rmSync(at("src/late.ts"));
		write("new.ts");
		const seen: DiskChange[] = [];
		const stop = subscribeDiskChange("agent-delete-6541-gone", (change) => {
			if (change.sources?.includes("blocked-file-gone")) seen.push(change);
		});
		try {
			await attempt("ls");
			await attempt("ls");
		} finally {
			stop();
		}
		expect(seen.map(({ paths }) => keys(paths as string[]).sort())).toEqual([
			keys(["src/bad.ts", "src/late.ts", "src/moved.ts"].map(at)).sort(),
		]);
	});

	// The agent's own delete knows of its files only.
	it("an agent's delete of another file leaves the record for the look", async () => {
		blocked("src/bad.ts", "bad();\n");
		write("gone.ts");
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		fs.rmSync(at("gone.ts"));
		await publishAgentDeletes({
			root,
			gone: [at("gone.ts")],
			source: "workspace-edit",
			runtime,
		});
		expect((await attempt()).reason).toContain("bad call");
	});

	// A file of another repository, edited from this session.
	it("a blocked file gone from another checkout marks its importers there, and holds no commit here", async () => {
		const away = setupTestEnvironment("pi-lens-6746-away-");
		try {
			const inAway = (name: string) =>
				path.relative(root, path.join(away.tmpDir, name));
			blocked(inAway("bad.ts"), "bad();\n", "lsp", taken);
			const app = clean(inAway("app.ts"), 'import "./bad";\n');
			write("here.ts");
			gitInit();
			git("-C", away.tmpDir, "init", "-q");
			fs.rmSync(path.join(away.tmpDir, "bad.ts"));
			write(inAway("new.ts"));
			const before = runtime.projectSeq;

			expect((await attempt()).block).not.toBe(true);
			expect(reads(app)).toBe("not checked");
			expect(runtime.projectSeq).toBe(before);
			// Unchecked there: a commit in that repository is told so.
			expect(
				(await attempt("git -C '" + away.tmpDir + "' commit -m x")).reason,
			).toContain("disappeared");
		} finally {
			away.cleanup();
		}
	});

	// #5950 B1: an old scratch file is no moved file.
	it("rm beside an untracked file older than the finding holds no commit", async () => {
		blocked("src/bad.ts", "bad();\n");
		gitInit();
		write("scratch.ts", "old();\n");
		fs.rmSync(at("src/bad.ts"));
		expect((await attempt()).block).not.toBe(true);
	});

	it("mv of its folder: the block holds at the new path", async () => {
		blocked("src/bad.ts", "bad();\n");
		gitInit();
		move("src", "lib");
		expect((await attempt()).reason).toContain("bad call");
		expect(blockedFiles()).toEqual([path.join("lib", "bad.ts")]);
	});

	it.each([
		["mv", () => fs.renameSync(at("src/bad.ts"), at("src/moved.ts")), true],
		["rm", () => fs.rmSync(at("src/bad.ts")), false],
	] as const)(
		"%s by a git checkout reaches the commit attempt the same way",
		async (_name, change, held) => {
			blocked("src/bad.ts", "bad();\n");
			const app = clean("app.ts", 'import "./src/bad";\n');
			gitInit();
			git("checkout", "-qb", "other");
			change();
			git("add", "-A");
			git("commit", "-qm", "other");
			git("checkout", "-q", "-");
			// The look that knows this HEAD; then another program moves it.
			await attempt("git status");
			git("checkout", "-q", "other");

			expect((await attempt()).block === true).toBe(held);
			expect(reads(app)).toBe("not checked");
		},
	);

	// Decided cell: git cannot answer. Unknown is not a deletion.
	it("a failing git status refuses once, and is recorded", async () => {
		blocked("src/bad.ts", "bad();\n");
		gitInit();
		fs.rmSync(at("src/bad.ts"));
		const index = fs.readFileSync(at(".git/index"));
		write(".git/index", "not an index");

		const { block, reason } = await attempt();
		expect(block).toBe(true);
		expect(reason).toContain("git has not said whether it was moved");
		// The commit itself needs a working index.
		fs.writeFileSync(at(".git/index"), index);
		expect((await attempt()).reason).toBeUndefined();
		expect(unplaced()).toHaveLength(1);
	});

	// Recurrence: a read that could not look (here a link loop, as a folder
	// without search permission) took the file for back, so one absence was
	// refused twice. Windows needs a privilege to make the link.
	it.skipIf(process.platform === "win32")(
		"a stat that cannot tell does not end the absence",
		async () => {
			blocked("src/bad.ts", "bad();\n", "lsp", taken);
			gitInit();
			move("src/bad.ts", "moved.ts");
			write("moved.ts", "bad(1);\n");
			expect((await attempt()).reason).toContain("moved.ts");

			fs.rmdirSync(at("src"));
			fs.symlinkSync("src", at("src"));
			expect(runtime.blockers.getInlineBlockersSnapshot()).toHaveLength(1);
			fs.unlinkSync(at("src"));
			expect((await attempt()).block).not.toBe(true);
		},
	);

	it("outside a git checkout nothing is held, and it is recorded", async () => {
		blocked("src/bad.ts", "bad();\n");
		fs.rmSync(at("src/bad.ts"));
		expect((await attempt()).block).not.toBe(true);
		expect(unplaced()).toHaveLength(1);
	});

	// Decided cell: the look has not answered. The gate does not open on it, and
	// the look still carries the record when it ends.
	it("a commit the look has not answered is refused, then held at the new path", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", taken);
		gitInit();
		move("src/bad.ts", "src/moved.ts");

		const cut = commit();
		expect(cut.block).toBe(true);
		expect(cut.reason).toContain("git has not said whether it was moved");
		expect((await attempt()).reason).toContain("bad call");
		expect(blockedFiles()).toEqual([path.join("src", "moved.ts")]);
		// The carried record has its own one refusal left.
		write("src/moved.ts", "bad(1);\n");
		expect((await attempt()).reason).toContain(
			`${native("src/moved.ts")} changed outside pi-lens`,
		);
	});

	it("a read before the look keeps the record for it, and shows nothing", async () => {
		blocked("src/bad.ts", "bad();\n");
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		expect(blockedFiles()).toEqual([]);
		expect((await attempt()).reason).toContain("bad call");
	});

	it("a file that is back at its path blocks as before", async () => {
		blocked("src/bad.ts", "bad();\n");
		gitInit();
		fs.rmSync(at("src/bad.ts"));
		write(".git/index", "not an index");
		await attempt("git status");
		write("src/bad.ts", "bad();\n");
		expect((await attempt()).reason).toContain("bad call");
		expect(
			runtime.blockers.getInlineBlockersSnapshot()[0]?.fileGone,
		).toBeUndefined();
	});

	it("a new file at the old path reads as changed", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", taken);
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		write("src/bad.ts", "export const fresh = 1;\n");
		expect((await attempt()).reason).toContain(
			`${native("src/bad.ts")} changed outside pi-lens`,
		);
	});

	it("a record the policy silenced holds no commit once its file is gone", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", taken);
		runtime.blockers.applyInlineBlockerPolicyVerdicts([at("src/bad.ts")]);
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		write("src/moved.ts", "bad(1);\n");
		expect((await attempt()).block).not.toBe(true);
	});

	it("two sessions: the other session's moved blocker keeps its owner", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", { sessionId: "one" });
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		expect((await attempt("git commit -m x", { sessionId: "two" })).block).toBe(
			true,
		);
		const own = (sessionId: string) =>
			runtime.blockers
				.getInlineBlockersSnapshot({ sessionId })
				.map(({ filePath }) => path.basename(filePath));
		expect(own("one")).toEqual(["moved.ts"]);
		expect(own("two")).toEqual([]);
	});

	/** The stored record of a session that holds what `blocked` recorded. */
	const store = (sessionId: string) =>
		syncGitGuardRecord(
			runtime,
			new CacheManager(false),
			root,
			undefined,
			undefined,
			undefined,
			sessionId,
		);

	// Decided cell: a process that ended without a hand-off left the stored record
	// alone, and a missing file in it read as resolved.
	it.each([
		["mv", () => move("src/bad.ts", "src/moved.ts"), [true, true, true]],
		["rm", () => fs.rmSync(at("src/bad.ts")), [false, false, false]],
		[
			"mv, then an edit,",
			() => {
				move("src/bad.ts", "src/moved.ts");
				write("src/moved.ts", "bad(1);\n");
			},
			[true, false, false],
		],
	] as const)(
		"%s while pi was not running: the stored record alone answers",
		async (_name, change, held) => {
			const sessionId = "s-6746";
			blocked("src/bad.ts", "bad();\n", "lsp", { sessionId });
			store(sessionId);
			gitInit();
			// File times come from a coarser clock than the record's.
			const stored = Date.now();
			while (fs.statSync(write("tick.md")).ctimeMs <= stored);
			change();
			const run = new RuntimeCoordinator();
			run.projectRoot = root;
			const answers: boolean[] = [];
			for (let i = 0; i < 3; i += 1)
				answers.push(
					(await attempt("git commit -m x", { run, sessionId })).block === true,
				);
			expect(answers).toEqual(held);
		},
	);

	it("a stored record does not replace the finding the session still holds", async () => {
		const sessionId = "s-6746";
		blocked("src/bad.ts", "bad();\n", "lsp", { sessionId });
		store(sessionId);
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		expect((await attempt("git commit -m x", { sessionId })).reason).toContain(
			"bad call",
		);
		expect(runtime.blockers.getInlineBlockersSnapshot()).toMatchObject([
			{ diagnostics: [{ message: "bad call" }] },
		]);
	});

	// Recurrence (r2 review R1): "deleted" dropped the record, so a file that
	// came back with the same error was committed.
	it("a file away on another branch blocks again when its branch is back", async () => {
		write("here.ts");
		gitInit();
		git("checkout", "-qb", "feat");
		blocked("src/bad.ts", "bad();\n");
		git("add", "-A");
		git("commit", "-qm", "feat");
		await attempt("git status");
		git("checkout", "-q", "-");
		expect((await attempt()).block).not.toBe(true);
		expect(blockedFiles()).toEqual([]);
		git("checkout", "-q", "feat");
		expect((await attempt("git push")).reason).toContain("bad call");
	});

	it("a file stashed and popped by another program blocks again", async () => {
		write("here.ts");
		gitInit();
		blocked("src/bad.ts", "bad();\n");
		git("stash", "-qu");
		await attempt("ls");
		expect((await attempt()).block).not.toBe(true);
		git("stash", "pop", "-q");
		expect((await attempt()).reason).toContain("bad call");
	});

	it("a file the agent deleted and restored blocks again", async () => {
		blocked("src/bad.ts", "bad();\n");
		gitInit();
		await bash("rm src/bad.ts");
		expect((await attempt()).block).not.toBe(true);
		git("checkout", "-q", "--", "src/bad.ts");
		expect((await attempt()).reason).toContain("bad call");
	});

	// Recurrence (R3): the refusal spent on the absence outlived it.
	it.each([
		["other bytes", "bad(2);\n", "changed outside pi-lens"],
		["the same bytes", "bad();\n", "bad call"],
	])(
		"a file that comes back with %s after a refusal is judged afresh",
		async (_name, text, said) => {
			blocked("src/bad.ts", "bad();\n", "lsp", taken);
			gitInit();
			move("src/bad.ts", "src/moved.ts");
			write("src/moved.ts", "bad(1);\n");
			expect((await attempt()).reason).toContain("disappeared");
			expect((await attempt()).block).not.toBe(true);
			fs.rmSync(at("src/moved.ts"));
			write("src/bad.ts", text);
			expect((await attempt()).reason).toContain(said);
		},
	);

	it("a second move after a return is refused afresh", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", taken);
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		write("src/moved.ts", "bad(1);\n");
		await attempt();
		write("src/bad.ts", "bad();\n");
		await attempt("ls");
		move("src/bad.ts", "src/again.ts");
		write("src/again.ts", "bad(2);\n");
		expect((await attempt()).reason).toContain("disappeared");
	});

	it("moved twice: the block follows", async () => {
		blocked("src/bad.ts", "bad();\n");
		gitInit();
		move("src/bad.ts", "src/one.ts");
		await attempt("ls");
		move("src/one.ts", "src/two.ts");
		expect((await attempt()).reason).toContain("bad call");
		expect(blockedFiles()).toEqual([path.join("src", "two.ts")]);
	});

	// Recurrence (CR1): two refused commits dropped the record, and the answer
	// that would have placed it found nothing to carry.
	it("git answers after both gates: the record is still there to carry", async () => {
		blocked("src/bad.ts", "bad();\n");
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		expect(commit().block).toBe(true);
		expect(commit().block).toBe(false);
		expect((await attempt()).reason).toContain("bad call");
	});

	it.skipIf(process.platform === "win32")(
		"a git slower than two commit attempts still carries the block",
		async () => {
			blocked("src/bad.ts", "bad();\n");
			gitInit();
			move("src/bad.ts", "src/moved.ts");
			const bin = setupTestEnvironment("pi-lens-6746-git-");
			const answer = path.join(bin.tmpDir, "answer");
			fs.writeFileSync(
				path.join(bin.tmpDir, "git"),
				[
					"#!/bin/sh",
					'case " $* " in *" status "*)',
					// The look's own read is the first; the write baseline reads too.
					`	mkdir "${answer}.asked" 2>/dev/null && while [ ! -e "${answer}" ]; do sleep 0.05; done ;;`,
					"esac",
					`PATH="${process.env.PATH}" exec git "$@"`,
					"",
				].join("\n"),
				{ mode: 0o755 },
			);
			vi.stubEnv("PATH", `${bin.tmpDir}${path.delimiter}${process.env.PATH}`);
			try {
				expect((await attempt()).reason).toContain(
					"git has not said whether it was moved",
				);
				expect((await attempt()).block).not.toBe(true);
				fs.writeFileSync(answer, "");
				await expect.poll(blockedFiles).toEqual([path.join("src", "moved.ts")]);
				expect((await attempt()).reason).toContain("bad call");
			} finally {
				vi.unstubAllEnvs();
				bin.cleanup();
			}
		},
	);

	it("a hidden record is in no count, no status and no turn-end pass", async () => {
		blocked("src/bad.ts", "bad();\n");
		gitInit();
		runtime.blockers.applyInlineBlockerPolicyVerdicts([at("src/bad.ts")]);
		fs.rmSync(at("src/bad.ts"));
		await attempt();
		expect(blockedFiles()).toEqual([]);
		expect(runtime.gitGuardStatus().hasBlockers).toBe(false);
		// The pass saw no blocker, so it has no verdict on this one.
		expect(runtime.blockers.applyInlineBlockerPolicyVerdicts([])).toBe(0);
		expect(runtime.blockers.consumeInlineBlockers()).toEqual([]);
		write("src/bad.ts", "bad();\n");
		expect(runtime.blockers.getInlineBlockersSnapshot()).toMatchObject([
			{ policySuppressed: true },
		]);
		expect(runtime.blockers.consumeInlineBlockers()).toHaveLength(1);
		expect(runtime.blockers.peekInlineBlockers()).toEqual([]);
	});

	// Recurrence (R4): equal bytes alone carried a finding to a file no finding
	// can be about, or to one a check had found clean.
	it.each([
		["a file of another language", () => write("bad.txt", "bad();\n")],
		["a twin checked clean", () => clean("twin.ts", "bad();\n")],
	])(
		"rm beside %s with the same bytes holds no commit",
		async (_name, twin) => {
			blocked("src/bad.ts", "bad();\n", "lsp", taken);
			gitInit();
			twin();
			fs.rmSync(at("src/bad.ts"));
			expect((await attempt()).block).not.toBe(true);
			expect(blockedFiles()).toEqual([]);
		},
	);

	it.each([
		["a finished check", undefined],
		["a check that did not finish", { reason: "no server answered" }],
	])(
		"mv onto a file whose clean row is from %s keeps the block",
		async (_name, unchecked) => {
			blocked("src/bad.ts", "bad();\n");
			const twin = write("twin.ts");
			gitInit();
			// Observed well before, or after, the move that replaces the bytes.
			const observedAt = Date.now() + (unchecked ? 1_000 : -1_000);
			move("src/bad.ts", "twin.ts");
			recordDiagnostics(twin, [], undefined, observedAt, unchecked);
			expect((await attempt()).reason).toContain("bad call");
		},
	);

	// R7: the refusal is spent for every file, so it says how many it is about.
	it("a refusal about more than three files names three and counts the rest", async () => {
		const names = ["a", "b", "c", "d", "e"].map((name) => `src/${name}.ts`);
		for (const name of names) blocked(name, `bad("${name}");\n`, "lsp", taken);
		gitInit();
		fs.rmSync(at("src"), { recursive: true });
		write("new.ts");
		const { reason } = await attempt();
		expect(reason?.match(/ disappeared after /g)).toHaveLength(3);
		expect(reason).toContain(
			"The same holds for 2 more files with a recorded blocker.",
		);
		expect((await attempt()).block).not.toBe(true);
	});

	const resumed = (): RuntimeCoordinator => {
		const run = new RuntimeCoordinator();
		run.projectRoot = root;
		return run;
	};
	const answersOf = async (
		run: RuntimeCoordinator,
		times: number,
		command = "git commit -m x",
	) => {
		const reasons: Array<string | undefined> = [];
		for (let i = 0; i < times; i += 1)
			reasons.push(
				(await attempt(command, { run, sessionId: "s-6746" })).reason,
			);
		return reasons;
	};
	const sessionId = "s-6746";

	/** Change fields of the stored record, as another writer's version holds them. */
	const restamp = (fields: Record<string, unknown>) => {
		const cache = new CacheManager(false);
		const record = cache.readCache<Record<string, unknown>>(
			"turn-end-findings",
			root,
		)?.data;
		cache.writeCache("turn-end-findings", { ...record, ...fields }, root);
	};

	// Recurrence (CR3): every file the record names was adopted as blocked.
	it("resumed: a clean file of the stored record is no blocker", async () => {
		blocked("app.ts", "bad();\n", "lsp", { sessionId });
		clean("notes.ts", "export {};\n");
		store(sessionId);
		restamp({ blockingFiles: [at("app.ts"), at("notes.ts")] });
		gitInit();
		move("notes.ts", "moved-notes.ts");
		write("moved-notes.ts", "export const x = 2;\n");
		const run = resumed();
		await answersOf(run, 1);
		expect(run.blockers.peekInlineBlockers()).toEqual([]);
	});

	it("resumed: a carried section is adopted under its own session", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", { sessionId: "other" });
		store("other");
		blocked("app.ts", "bad(3);\n", "lsp", { sessionId });
		store(sessionId);
		gitInit();
		move("src/bad.ts", "src/moved.ts");
		const run = resumed();
		expect((await answersOf(run, 1))[0]).toBeDefined();
		expect(
			run.blockers
				.peekInlineBlockers()
				.map((record) => [path.basename(record.filePath), record.session]),
		).toEqual([["moved.ts", "other"]]);
	});

	it.each([
		["the same bytes", "bad();\n", "A blocker was recorded in"],
		["other bytes", "bad(2);\n", "changed outside pi-lens"],
	])(
		"resumed: the file comes back with %s and is judged by them",
		async (_name, text, said) => {
			blocked("src/bad.ts", "bad();\n", "lsp", { sessionId });
			store(sessionId);
			// As a turn end writes it.
			restamp({ blockerWrittenAt: Date.now() });
			gitInit();
			fs.rmSync(at("src/bad.ts"));
			const run = resumed();
			expect(await answersOf(run, 1)).toEqual([undefined]);
			write("src/bad.ts", text);
			// Later than the record, so its bytes are compared.
			const later = Date.now() / 1000 + 60;
			fs.utimesSync(at("src/bad.ts"), later, later);
			expect((await answersOf(run, 1))[0]).toContain(said);
		},
	);

	it("resumed without --lens-guard: the stored record is not adopted", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", { sessionId });
		store(sessionId);
		gitInit();
		fs.rmSync(at("src/bad.ts"));
		const run = resumed();
		await attempt("git commit -m x", { run, sessionId, unguarded: true });
		expect(run.blockers.peekInlineBlockers()).toEqual([]);
	});

	// The gate reads a record of an older project state as stale; so does adoption.
	it("resumed: a record of an older project state is not adopted", async () => {
		blocked("src/bad.ts", "bad();\n", "lsp", { sessionId });
		store(sessionId);
		restamp({ projectSeqEnd: 41 });
		gitInit();
		fs.rmSync(at("src/bad.ts"));
		const run = resumed();
		await answersOf(run, 1);
		expect(run.blockers.peekInlineBlockers()).toEqual([]);
	});

	// Recurrence (R2): a change outside the project does not move its sequence,
	// so the stored copy was adopted, and refused for, at every commit.
	it.each(["edited", "moved and checked"])(
		"resumed: a file of another checkout, %s, is adopted once and named",
		async (how) => {
			const away = setupTestEnvironment("pi-lens-6746-away-");
			try {
				const inAway = (name: string) =>
					path.relative(root, path.join(away.tmpDir, name));
				blocked(inAway("bad.ts"), "bad();\n", "lsp", { sessionId });
				store(sessionId);
				write("here.ts");
				gitInit();
				git("-C", away.tmpDir, "init", "-q");
				const stored = Date.now();
				while (fs.statSync(write("tick.md")).ctimeMs <= stored);
				move(inAway("bad.ts"), inAway("new.ts"));
				const command = `git -C '${away.tmpDir}' commit -m x`;
				const run = resumed();
				if (how === "edited") {
					write(inAway("new.ts"), "bad(1);\n");
					const reasons = await answersOf(run, 3, command);
					expect(reasons[0]).toContain(path.join(away.tmpDir, "bad.ts"));
					expect(reasons[0]).toContain(path.join(away.tmpDir, "new.ts"));
					expect(reasons.slice(1).join()).not.toContain("disappeared");
				} else {
					expect((await answersOf(run, 1, command))[0]).toContain(
						"A blocker was recorded in",
					);
					run.blockers.clearInlineBlockers(at(inAway("new.ts")));
					await answersOf(run, 1, command);
				}
				expect(run.blockers.getInlineBlockersSnapshot()).toEqual([]);
			} finally {
				away.cleanup();
			}
		},
	);

	// An adopted record names no runner, so no runner's answer covers it.
	it.each([true, false])(
		"resumed: a run that checked the whole file (%s) settles a carried blocker",
		async (wholeFile) => {
			blocked("src/bad.ts", "bad();\n", "lsp", { sessionId });
			store(sessionId);
			gitInit();
			move("src/bad.ts", "src/moved.ts");
			const run = resumed();
			await answersOf(run, 1);
			expect(
				run.blockers.clearInlineBlockers(
					at("src/moved.ts"),
					undefined,
					undefined,
					{
						authored: true,
						sha256: hashContentBytes(Buffer.from("bad();\n")),
						answered: ["lsp"],
						wholeFile,
					},
				),
			).toBe(wholeFile);
		},
	);
});
