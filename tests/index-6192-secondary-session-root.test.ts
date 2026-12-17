/**
 * #6192 witness: a declined (concurrent-secondary) session that runs on a
 * module instance no session start has bound works from its OWN root, never
 * from the host process's cwd.
 *
 * Recurrence prevented: pi re-evaluates the extension module when its loader
 * does not reuse the factory (the uncached `loadExtensions`, or the cached
 * one after a cwd change invalidated it) and jiti transpiles the entry. The
 * new instance's `runtime.projectRoot` starts at `process.cwd()`; the
 * session-lifecycle registration is process-wide, so the start is declined
 * as a concurrent secondary, skips `handleSessionStart`, and nothing ever
 * wrote the root. Every write then resolved against the host directory: the
 * project's `ignore` did not apply and an in-repo document took the
 * adopted-root allowlist (Frankstar's SDK repro, 4/4 on 4.6.2).
 *
 * Tier 2, inline-factory mode. A fresh module instance is a fresh graph of
 * this file's modules (`vi.resetModules()` before the import), the topology
 * pi's transpiling loader builds: module-scope state new, `globalThis` state
 * (the session-lifecycle registration, the NDJSON writers) shared. The shared
 * instance cases hand every session the SAME factory, the topology a native
 * ESM import gives. pi's real `AgentSession` runs the real `write` tool; the
 * observables are the rows the loaded copy writes to `latency.log`.
 *
 * Does not prove: the reporter's bundled `dist/index.js` under a jiti that
 * transpiles it. The jiti in this repo's host imports an ESM `.js` entry
 * natively, so the bundled entry never forms a second instance here.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { endTurn, step } from "./support/pi-session-commit-gate.js";
import {
	fauxToolCall,
	type PiSession,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();
const savedCwd = process.cwd();
// The host process's cwd sits outside both projects, as in the report.
const hostDir = path.join(fixture.root, "host");

beforeAll(() => {
	fs.mkdirSync(hostDir, { recursive: true });
	process.chdir(hostDir);
});

afterAll(() => {
	process.chdir(savedCwd);
});

// Imported late, after `startPiSession` pinned the homes: a static import of a
// `clients/` module would bind the log paths of the shared graph before the
// pin. The registration it clears is process-wide (`globalThis`), so any
// graph's copy clears it.
afterEach(async () => {
	(
		await import("../clients/session-lifecycle.js")
	)._resetSessionLifecycleForTests();
});

const IGNORED = "openspec/changes/example";

/** A project whose own config ignores `openspec/`. */
function project(caseName: string, name: string): string {
	const dir = path.join(fixture.root, caseName, name);
	fs.mkdirSync(path.join(dir, IGNORED), { recursive: true });
	fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
	fs.writeFileSync(
		path.join(dir, ".pi-lens.json"),
		JSON.stringify({ ignore: ["**/openspec/**"] }),
	);
	return dir;
}

/** The factory of the module instance every earlier import shares. */
const sharedFactory = async (): Promise<ExtensionFactory> =>
	(await import("../index.js")).default;

/** A factory from a fresh module instance, as pi's transpiling loader makes. */
const freshFactory = async (): Promise<ExtensionFactory> => {
	vi.resetModules();
	return (await import("../index.js")).default;
};

/** A session that writes `files` (relative to its cwd) in one prompt. */
async function session(
	cwd: string,
	factory: () => Promise<ExtensionFactory>,
	files: readonly string[],
): Promise<PiSession> {
	return startPiSession({
		root: fixture.root,
		cwd,
		inlineFactory: factory,
		responses: [
			...files.map((file) =>
				step(fauxToolCall("write", { path: file, content: "# Example\n" })),
			),
			endTurn(),
		],
	});
}

/** The phases the loaded copies logged for one absolute file. */
async function phasesFor(
	handle: PiSession,
	absolute: string,
): Promise<string[]> {
	const { rows, skipped } = await handle.latencyRows();
	expect(skipped).toBe(0);
	// The write landed: a missing file would make every absence below vacuous.
	const target = fs.realpathSync.native(absolute);
	const same = (file: unknown): boolean =>
		typeof file === "string" &&
		path.isAbsolute(file) &&
		fs.existsSync(file) &&
		fs.realpathSync.native(file) === target;
	return rows
		.filter((row) => same(row.filePath))
		.map((row) => String(row.phase));
}

/** `boundRoot` of every `concurrent_session_bind` row the copies logged. */
async function boundRoots(handle: PiSession): Promise<unknown[]> {
	const { rows } = await handle.latencyRows();
	return rows
		.filter((row) => row.phase === "concurrent_session_bind")
		.map(
			(row) => (row.metadata as { boundRoot?: unknown } | undefined)?.boundRoot,
		);
}

/**
 * A write the session treats as its own project file: the turn state tracks
 * it and the dispatch is not an adopted root's.
 */
async function expectSessionFile(
	handle: PiSession,
	absolute: string,
): Promise<void> {
	const phases = await phasesFor(handle, absolute);
	expect(phases).toContain("turn_state_tracking");
	expect(phases).not.toContain("dispatch_adopted_root_allowlist");
}

/** A write the project's `ignore` skips: no turn state, no dispatch. */
async function expectIgnored(
	handle: PiSession,
	absolute: string,
): Promise<void> {
	const phases = await phasesFor(handle, absolute);
	expect(phases).not.toContain("turn_state_tracking");
	expect(phases).not.toContain("dispatch_start");
	expect(phases).not.toContain("dispatch_adopted_root_allowlist");
}

describe("#6192: a declined session on an unbound module instance works from its own root", () => {
	it("switch: A in repo, X in other and B in repo on fresh instances; B honours ignore and dispatches docs/b.md under repo", async () => {
		const repo = project("switch", "repo");
		const other = project("switch", "other");
		const a = await session(repo, sharedFactory, [
			`${IGNORED}/a.md`,
			"docs/a.md",
		]);
		await a.prompt("write a");
		const declinedBefore = (await boundRoots(a)).length;
		const x = await session(other, freshFactory, ["docs/x.md"]);
		const b = await session(repo, freshFactory, [
			`${IGNORED}/b.md`,
			"docs/b.md",
		]);
		// Both starts were declined, and each bound its own fresh instance.
		expect((await boundRoots(a)).slice(declinedBefore)).toEqual([true, true]);
		await b.prompt("write b");
		await x.prompt("write x");

		await expectIgnored(b, path.join(repo, IGNORED, "b.md"));
		await expectSessionFile(b, path.join(repo, "docs", "b.md"));
		// X binds its own instance to its own root too.
		await expectSessionFile(x, path.join(other, "docs", "x.md"));
		// A, the primary, is unaffected.
		await expectIgnored(a, path.join(repo, IGNORED, "a.md"));
		await expectSessionFile(a, path.join(repo, "docs", "a.md"));
		expect([a.errors, x.errors, b.errors]).toEqual([[], [], []]);
	}, 90_000);

	it("fresh loader: A then B on a fresh instance, no X; B honours ignore", async () => {
		const repo = project("fresh", "repo");
		const a = await session(repo, sharedFactory, [`${IGNORED}/a.md`]);
		await a.prompt("write a");
		const b = await session(repo, freshFactory, [
			`${IGNORED}/b.md`,
			"docs/b.md",
		]);
		await b.prompt("write b");

		await expectIgnored(a, path.join(repo, IGNORED, "a.md"));
		await expectIgnored(b, path.join(repo, IGNORED, "b.md"));
		await expectSessionFile(b, path.join(repo, "docs", "b.md"));
		expect([a.errors, b.errors]).toEqual([[], []]);
	}, 90_000);

	it("shared instance: a declined X in another root leaves the primary A's root alone (#473)", async () => {
		const repo = project("shared", "repo");
		const other = project("shared", "other");
		const a = await session(repo, sharedFactory, [
			`${IGNORED}/a.md`,
			"docs/a.md",
		]);
		const declinedBefore = (await boundRoots(a)).length;
		const x = await session(other, sharedFactory, []);
		// X was declined and found A's root already bound.
		expect((await boundRoots(a)).slice(declinedBefore)).toEqual([false]);
		await a.prompt("write a after x");

		await expectIgnored(a, path.join(repo, IGNORED, "a.md"));
		await expectSessionFile(a, path.join(repo, "docs", "a.md"));
		expect([a.errors, x.errors]).toEqual([[], []]);
	}, 90_000);
});
