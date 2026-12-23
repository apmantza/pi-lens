/**
 * #6505: `ClientRegistry.analysisRootModeForFile` asked every registered
 * session root in turn, each at the price of a full classification: about 100 ms
 * of the time before one edit reached its server at 64 roots. It decides trust
 * (adopted roots), so the faster walk is compared with the plain loop over every
 * root, and no answer may outlive the disk it was read from.
 *
 * Real: the registry, the session-root store and the classifier, over real
 * directories and `.git` files. The only wrapper is a counting pass-through on
 * `node:fs`, the host boundary.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({ calls: 0, reads: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const counted = <T extends (...args: never[]) => unknown>(
		fn: T,
		onCall?: (args: never[]) => void,
	): T =>
		((...args: never[]) => {
			probe.calls++;
			onCall?.(args);
			return fn(...args);
		}) as T;
	const realpathSync = Object.assign(counted(real.realpathSync), {
		native: counted(real.realpathSync.native),
	});
	const wrapped = {
		...real,
		realpathSync,
		statSync: counted(real.statSync),
		lstatSync: counted(real.lstatSync),
		existsSync: counted(real.existsSync),
		readFileSync: counted(real.readFileSync, (args) => {
			probe.reads.push(String(args[0]));
		}),
		readdirSync: counted(real.readdirSync),
		readlinkSync: counted(real.readlinkSync),
	};
	return { ...wrapped, default: wrapped };
});

import { resolveAnalysisRoot } from "../../../clients/analysis-root.js";
import { ClientRegistry } from "../../../clients/lsp/client-registry.js";
import {
	getSessionRootsForTelemetry,
	registerSessionRoot,
	resetSessionRootsForTests,
} from "../../../clients/lsp/session-roots.js";
import { setupTestEnvironment, writeLinkedWorktree } from "../test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;

beforeEach(() => {
	env = setupTestEnvironment("root-lookup-6505-", { rootMarker: false });
	resetSessionRootsForTests();
});
afterEach(() => {
	resetSessionRootsForTests();
	env.cleanup();
});

function registryFor(cwd?: string): ClientRegistry {
	return new ClientRegistry(
		{
			releaseNotifyWrite: () => {},
			forgetReadiness: () => {},
			forgetNotifyBacklog: () => {},
			clearStallDemotion: () => {},
			rearmFirstContact: () => {},
			noteDiagnosticsPublished: () => {},
		},
		undefined,
		cwd,
	);
}

function file(dir: string, name = "src/a.ts"): string {
	const target = path.join(dir, name);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, "export {};\n");
	return target;
}

function project(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
	return dir;
}

function repository(dir: string): string {
	fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
	fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
	return dir;
}

/** `count` repositories sorted before every other fixture directory. */
function unrelatedRoots(count: number): string[] {
	return Array.from({ length: count }, (_, i) =>
		repository(
			path.join(env.tmpDir, "a-unrelated", String(i).padStart(2, "0")),
		),
	);
}

function lookupCalls(roots: string[], target: string): [string, number] {
	resetSessionRootsForTests();
	for (const root of roots) registerSessionRoot(root);
	const registry = registryFor();
	probe.calls = 0;
	const mode = registry.analysisRootModeForFile(target);
	return [mode, probe.calls];
}

describe("the cost of one lookup", () => {
	it("does not grow with unrelated roots for a file a session root holds", () => {
		const session = repository(path.join(env.tmpDir, "z-session"));
		const target = file(session);
		const others = unrelatedRoots(63);

		const [oneMode, one] = lookupCalls([session], target);
		const [manyMode, many] = lookupCalls([...others, session], target);

		expect(oneMode).toBe("session");
		expect(manyMode).toBe("session");
		expect(one).toBeGreaterThan(0);
		expect(many).toBe(one);
	});

	it("does not grow with unrelated roots for a registered linked worktree", () => {
		const { repo, worktree } = writeLinkedWorktree(path.join(env.tmpDir, "z"));
		const target = file(worktree);
		const others = unrelatedRoots(63);

		const [, one] = lookupCalls([repo, worktree], target);
		const [mode, many] = lookupCalls([...others, repo, worktree], target);

		expect(mode).toBe("session");
		expect(many).toBe(one);
	});

	it("reads little per extra root for an adopted file", () => {
		const session = repository(path.join(env.tmpDir, "z-session"));
		const target = file(project(path.join(env.tmpDir, "foreign")));
		const others = unrelatedRoots(63);

		const [, one] = lookupCalls([session], target);
		const [mode, many] = lookupCalls([...others, session], target);

		expect(mode).toBe("adopted");
		// A file no root holds still asks every root whether it is a writing
		// one: its real path and one `.git` walk, not a full classification.
		expect((many - one) / 63).toBeLessThan(15);
	});

	it("reads no outside project's .git file while no root is in a checkout", () => {
		const roots = [
			project(path.join(env.tmpDir, "a-root")),
			project(path.join(env.tmpDir, "b-root")),
		];
		const foreign = project(path.join(env.tmpDir, "foreign"));
		const gitFile = path.join(foreign, ".git");
		fs.writeFileSync(gitFile, "gitdir: ../elsewhere\n");
		const target = file(foreign);
		resetSessionRootsForTests();
		for (const root of roots) registerSessionRoot(root);
		probe.reads = [];

		const mode = registryFor().analysisRootModeForFile(target);

		// The first root adopts the file, so the write gate runs for the second.
		// Neither root is in a checkout, so the gate must not read the file's own
		// `.git` pointer: a hostile one cost 134 ms per lookup (#6505 round 1, F3).
		expect(mode).toBe("adopted");
		const gitReads = probe.reads.filter((read) => read === gitFile).length;
		expect(gitReads).toBe(0);
	});
});

/** The loop #6505 replaced: every root classified, in the registry's order. */
function everyRoot(filePath: string, sessionCwd: string | undefined) {
	const roots = getSessionRootsForTelemetry(128);
	if (sessionCwd) roots.push(sessionCwd);
	return [...new Set(roots)].map((root) => resolveAnalysisRoot(filePath, root));
}

function layout() {
	const base = path.join(env.tmpDir, "layout");
	const { repo, worktree } = writeLinkedWorktree(base);
	const nested = path.join(repo, "nested-wt");
	const nestedGit = path.join(repo, ".git", "worktrees", "nested-wt");
	fs.mkdirSync(nestedGit, { recursive: true });
	fs.mkdirSync(nested, { recursive: true });
	fs.writeFileSync(
		path.join(nested, ".git"),
		["gitdir:", nestedGit].join(" ") + "\n",
	);
	fs.writeFileSync(path.join(nestedGit, "commondir"), "../..\n");
	fs.writeFileSync(path.join(nestedGit, "HEAD"), "ref: refs/heads/n\n");
	const foreign = project(path.join(base, "foreign"));
	const other = repository(path.join(base, "other"));
	const plain = path.join(base, "plain");
	fs.mkdirSync(plain, { recursive: true });
	const linkToRepo = path.join(base, "link");
	fs.symlinkSync(repo, linkToRepo, "junction");
	const vendor = project(path.join(repo, "node_modules", "dep"));
	const roots = [
		repo,
		worktree,
		nested,
		path.join(repo, "src"),
		foreign,
		path.join(foreign, "sub"),
		other,
		plain,
		linkToRepo,
		vendor,
		base,
		path.join(base, "missing"),
	];
	fs.mkdirSync(path.join(foreign, "sub"), { recursive: true });
	const files = [
		file(repo),
		file(worktree),
		file(nested),
		file(foreign),
		file(foreign, "sub/b.ts"),
		file(other),
		file(plain),
		file(vendor),
		path.join(linkToRepo, "src", "a.ts"),
		path.join(worktree, "src", "not-yet-written.ts"),
	];
	return { roots, files };
}

describe("the answer", () => {
	it("is the one the loop over every root gave, over generated layouts", async () => {
		const { roots, files } = layout();
		const seen = new Set<string>();
		await fc.assert(
			fc.property(
				fc.shuffledSubarray(roots),
				fc.constantFrom(...files),
				fc.option(fc.constantFrom(...roots), { nil: undefined }),
				(registered, target, cwd) => {
					resetSessionRootsForTests();
					for (const root of registered) registerSessionRoot(root);
					const modes = everyRoot(target, cwd);
					const writing = modes.filter(
						(mode) => mode === "session" || mode === "linked-worktree",
					);
					const actual = registryFor(cwd).analysisRootModeForFile(target);
					seen.add(actual);
					if (writing.length > 0) expect(writing).toContain(actual);
					else
						expect(actual).toBe(modes.includes("adopted") ? "adopted" : "none");
					// Where only one writing class claims the file, it is exact.
					if (new Set(writing).size === 1) expect(actual).toBe(writing[0]);
				},
			),
			{ numRuns: 400, seed: 6505 },
		);
		expect([...seen].sort()).toEqual([
			"adopted",
			"linked-worktree",
			"none",
			"session",
		]);
	});

	it("follows a root that is removed, re-created or re-linked", () => {
		const { repo, worktree } = writeLinkedWorktree(path.join(env.tmpDir, "w"));
		const target = file(worktree);
		registerSessionRoot(repo);
		const registry = registryFor(repo);
		const pointer = fs.readFileSync(path.join(worktree, ".git"), "utf-8");
		expect(registry.analysisRootModeForFile(target)).toBe("linked-worktree");

		// The worktree's link is replaced by an ordinary project.
		fs.rmSync(path.join(worktree, ".git"));
		project(worktree);
		expect(registry.analysisRootModeForFile(target)).toBe("adopted");

		fs.writeFileSync(path.join(worktree, ".git"), pointer);
		expect(registry.analysisRootModeForFile(target)).toBe("linked-worktree");

		// The registered root is deleted, then comes back as another repository.
		const moved = repo + "-gone";
		fs.renameSync(repo, moved);
		expect(registry.analysisRootModeForFile(target)).not.toBe(
			"linked-worktree",
		);
		repository(repo);
		expect(registry.analysisRootModeForFile(target)).toBe("adopted");

		fs.rmSync(repo, { recursive: true });
		fs.renameSync(moved, repo);
		expect(registry.analysisRootModeForFile(target)).toBe("linked-worktree");
	});

	it("asks a root whose stored path no longer spells where it points", () => {
		const stored = repository(path.join(env.tmpDir, "z-stored"));
		registerSessionRoot(repository(path.join(env.tmpDir, "a-other")));
		registerSessionRoot(stored);
		// The registered directory becomes a link to the project's new home, so
		// no stored path holds the file, and an earlier root answers `adopted`.
		const moved = path.join(env.tmpDir, "moved");
		fs.renameSync(stored, moved);
		fs.symlinkSync(moved, stored, "junction");

		expect(registryFor().analysisRootModeForFile(file(moved))).toBe("session");
	});
});
