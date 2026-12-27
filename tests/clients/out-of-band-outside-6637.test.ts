/**
 * #6637: a dependency folder beside the project, named by a live language
 * server's `workspace/didChangeWatchedFiles` registration, is looked at with
 * the same out-of-band look as the project's own files. A change another
 * program makes there reaches the server and the project answer is not
 * confirmed from stale content.
 *
 * These cells drive the real `lookForOutOfBandChanges`, `lookBeforeAnswer`,
 * the real disk-change publisher and the real degradation ledger over real
 * files. Only the language-server service is seeded through its seam, so no
 * server process is needed; the registered spelling / wire URI cells live in
 * the LSP closed-change suite.
 */
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	type DiskChange,
	subscribeDiskChange,
} from "../../clients/disk-changes.js";
import {
	getLSPService,
	resetLSPService,
} from "../../clients/lsp/capabilities.js";
import type { LSPService } from "../../clients/lsp/index.js";
import {
	_setRecentPhasesForTest,
	clearLatencyLog,
} from "../../clients/latency-logger.js";
import {
	admitOutsideFolder,
	judgeOutsideFolderPath,
	lookBeforeAnswer,
	lookForOutOfBandChanges,
} from "../../clients/out-of-band-changes.js";
import {
	outsideWatchRootsForClient,
	readWatchMatchers,
	readWatchRegistration,
} from "../../clients/lsp/watch-queue.js";
import {
	existingRealPath,
	isUncPath,
	joinPathForShape,
	normalizeMapKey,
	toPosix,
} from "../../clients/path-utils.js";
import {
	getProjectTrustState,
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { installLspService } from "../support/lsp-service-seam.js";
import { pinFixtureHome, setupTestEnvironment } from "./test-utils.js";

type Watcher = ReturnType<LSPService["closedFileWatchers"]>[number];

let env: { tmpDir: string; cleanup: () => void };
let project: string;
let dep: string;
let watchers: Watcher[] = [];
let synced: string[] = [];
const cleanups: Array<() => void> = [];
const previousInterval = process.env.PI_LENS_DECLARATION_LOOK_MS;

function write(file: string, text: string, old = false): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
	if (old) {
		const past = new Date(Date.now() - 60_000);
		fs.utimesSync(file, past, past);
	}
}

function watcherFor(
	root: string,
	outsideRoots: readonly string[] = [],
	launchedAt = 0,
): Watcher {
	return {
		client: undefined as never,
		root: normalizeMapKey(root),
		launchedAt,
		serves: () => true,
		wants: () => true,
		outsideRoots,
	} as Watcher;
}

function installService(): void {
	resetLSPService();
	installLspService(
		makeLspServiceDouble({
			closedFileWatchers: () => watchers,
			syncClosedFiles: async (
				_root: string,
				files: ReadonlyArray<{ filePath: string }>,
			) => {
				synced.push(...files.map((file) => file.filePath));
				return files.length;
			},
			sendGoneDocuments: () => {},
			liveClients: () => [],
			livePrimaryClientRoots: () => [],
		}),
	);
	getLSPService();
}

function recordPublishes(): DiskChange[] {
	const seen: DiskChange[] = [];
	cleanups.push(
		subscribeDiskChange(
			"t6637-outside-observes-publish",
			(change) => {
				seen.push(change);
			},
			["out-of-band"],
		),
	);
	return seen;
}

function changeTypes(change: DiskChange | undefined): Array<[string, string]> {
	return (change?.pathChanges ?? [])
		.map(
			(entry) =>
				[toPosix(path.relative(env.tmpDir, entry.filePath)), entry.type] as [
					string,
					string,
				],
		)
		.sort(([a], [b]) => a.localeCompare(b));
}

function denyListing(dir: string): void {
	const real = fsp.readdir;
	const patched = (async (
		target: fs.PathLike,
		options?: unknown,
	): Promise<unknown> => {
		if (normalizeMapKey(String(target)) === normalizeMapKey(dir))
			throw Object.assign(new Error(`EACCES: permission denied, ${dir}`), {
				code: "EACCES",
			});
		// oxlint-disable-next-line typescript/no-explicit-any
		return (real as any)(target, options);
	}) as typeof fsp.readdir;
	fsp.readdir = patched;
	cleanups.push(() => {
		fsp.readdir = real;
	});
}

function spyRealpathCalls(): { calls: string[]; restore: () => void } {
	const realpath = fs.realpathSync as typeof fs.realpathSync & {
		native: typeof fs.realpathSync;
	};
	const original = realpath.native;
	const calls: string[] = [];
	realpath.native = ((target: fs.PathLike, options?: unknown) => {
		calls.push(String(target));
		return (original as unknown as (t: fs.PathLike, o?: unknown) => string)(
			target,
			options,
		);
	}) as typeof fs.realpathSync;
	return {
		calls,
		restore: () => {
			realpath.native = original;
		},
	};
}

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-6637-outside-");
	project = path.join(env.tmpDir, "app");
	dep = path.join(env.tmpDir, "dep");
	fs.mkdirSync(path.join(project, ".git"), { recursive: true });
	fs.writeFileSync(
		path.join(project, ".git", "HEAD"),
		"ref: refs/heads/main\n",
	);
	fs.mkdirSync(dep, { recursive: true });
	watchers = [];
	synced = [];
	setProjectTrustState("trusted");
	installService();
	process.env.PI_LENS_DECLARATION_LOOK_MS = "0";
	resetDegradationLedger();
	_setRecentPhasesForTest([]);
	clearLatencyLog();
});

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	if (previousInterval === undefined)
		delete process.env.PI_LENS_DECLARATION_LOOK_MS;
	else process.env.PI_LENS_DECLARATION_LOOK_MS = previousInterval;
	resetProjectTrust();
	resetLSPService();
	env.cleanup();
});

describe("a dependency folder beside the project (#6637)", () => {
	it("walks the folder a live server registered and publishes a source change there", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		write(path.join(dep, "src", "lib.rs"), "pub fn changed() {}\n");

		const seen = recordPublishes();
		synced = [];
		await lookForOutOfBandChanges(project, "tool_result");

		const outsidePublishes = seen.filter(
			(change) => change.root === normalizeMapKey(dep),
		);
		expect(outsidePublishes).toHaveLength(1);
		expect(changeTypes(outsidePublishes[0])).toEqual([
			["dep/src/lib.rs", "changed"],
		]);
		expect(
			synced.some(
				(file) =>
					normalizeMapKey(file) ===
					normalizeMapKey(path.join(dep, "src", "lib.rs")),
			),
		).toBe(true);
	}, 30_000);

	it("admits a sibling folder that is its own git repository", async () => {
		write(path.join(dep, ".git", "HEAD"), "ref: refs/heads/main\n", true);
		write(path.join(dep, "Cargo.toml"), '[package]\nname = "dep"\n', true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		write(
			path.join(dep, "Cargo.toml"),
			'[package]\nname = "dep"\nversion = "0.2.0"\n',
		);

		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		const outside = seen.filter(
			(change) => change.root === normalizeMapKey(dep),
		);
		expect(outside).toHaveLength(1);
		expect(outside[0]?.sources).toEqual(["config"]);
		expect(changeTypes(outside[0])).toEqual([["dep/Cargo.toml", "changed"]]);
	}, 30_000);

	it("marks project files unconfirmed and replays no cache when an outside folder is refused", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const home = pinFixtureHome("6637-outside-home");
		cleanups.push(home.restore);
		const refused = path.join(env.tmpDir, "outside-parent");
		fs.mkdirSync(refused);
		watchers = [watcherFor(project, [home.home, refused], Date.now() - 60_000)];

		const answer = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		expect(answer.mayBeStale(path.join(project, "src", "main.rs"))).toBe(true);
		expect(answer.diskStamp).toBeUndefined();
		const skipped = getDegradationSummary().filter(
			(entry) => entry.kind === "lsp-outside-root-look-skipped",
		);
		expect(skipped.length).toBeGreaterThan(0);
		expect(skipped.every((entry) => entry.count === 1)).toBe(true);
	}, 30_000);

	it("never reads an outside folder when the project is not trusted", async () => {
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		setProjectTrustState("untrusted");
		expect(getProjectTrustState()).toBe("untrusted");
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		const depKey = normalizeMapKey(dep);
		const realReaddir = fsp.readdir;
		const realReadFile = fsp.readFile;
		const realpaths = spyRealpathCalls();
		cleanups.push(realpaths.restore);
		const touched: string[] = [];
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)).startsWith(depKey))
				touched.push(String(target));
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		fsp.readFile = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)).startsWith(depKey))
				touched.push(String(target));
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReadFile as any)(target, options);
		}) as typeof fsp.readFile;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
			fsp.readFile = realReadFile;
		});
		try {
			const answer = await lookBeforeAnswer(
				project,
				[path.join(project, "src", "main.rs")],
				{
					closedFileWatchers: () => watchers,
					livePrimaryClientRoots: () => [],
				},
			);
			expect(touched).toEqual([]);
			expect(
				realpaths.calls.filter((entry) =>
					entry.replace(/\\/g, "/").startsWith(depKey),
				),
			).toEqual([]);
			expect(answer.mayBeStale(path.join(project, "src", "main.rs"))).toBe(
				true,
			);
			expect(answer.diskStamp).toBeUndefined();
		} finally {
			fsp.readdir = realReaddir;
			fsp.readFile = realReadFile;
		}
	}, 30_000);

	it("ignores a user-settings folder without marking project files unconfirmed", async () => {
		const home = pinFixtureHome("6637-outside-config");
		cleanups.push(home.restore);
		const configDir = path.join(home.home, ".config", "rust-analyzer");
		write(path.join(configDir, "settings.json"), "{}\n", true);
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		watchers = [watcherFor(project, [configDir], Date.now() - 60_000)];
		const configKey = normalizeMapKey(configDir);
		const realReaddir = fsp.readdir;
		const realpaths = spyRealpathCalls();
		cleanups.push(realpaths.restore);
		const touchedConfig: string[] = [];
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)).startsWith(configKey))
				touchedConfig.push(String(target));
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});

		const answer = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		const file = path.join(project, "src", "main.rs");
		// The project's own look confirmed it (or reports only the project walk's
		// normal state), never the ignored config folder as an outside gap.
		expect(
			getDegradationSummary().filter(
				(entry) =>
					entry.kind === "lsp-outside-root-look-skipped" ||
					entry.kind === "lsp-outside-root-look-capped",
			),
		).toEqual([]);
		expect(answer.mayBeStale(file)).toBe(false);
		expect(touchedConfig).toEqual([]);
		expect(
			realpaths.calls.filter((entry) =>
				entry.replace(/\\/g, "/").startsWith(configKey),
			),
		).toEqual([]);
	}, 30_000);

	it("refuses an outside folder that contains the project", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const parent = path.dirname(project);
		watchers = [watcherFor(project, [parent], Date.now() - 60_000)];
		const answer = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		expect(answer.mayBeStale(path.join(project, "src", "main.rs"))).toBe(true);
		expect(answer.diskStamp).toBeUndefined();
	}, 30_000);

	it("refuses a link to a refused folder by its real path", async () => {
		const home = pinFixtureHome("6637-outside-link-home");
		cleanups.push(home.restore);
		const link = path.join(env.tmpDir, "dep-link");
		fs.symlinkSync(home.home, link);
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		watchers = [watcherFor(project, [link], Date.now() - 60_000)];
		const answer = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		expect(answer.mayBeStale(path.join(project, "src", "main.rs"))).toBe(true);
	}, 30_000);

	it("refuses an outside folder whose path cannot be resolved", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const missing = path.join(env.tmpDir, "missing-dep");
		watchers = [watcherFor(project, [missing], Date.now() - 60_000)];
		const answer = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		expect(answer.mayBeStale(path.join(project, "src", "main.rs"))).toBe(true);
		expect(answer.diskStamp).toBeUndefined();
		expect(
			getDegradationSummary().filter(
				(entry) => entry.kind === "lsp-outside-root-look-skipped",
			).length,
		).toBe(1);
	}, 30_000);

	it("refuses more than 8 outside folders for one client and never walks the ninth", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const roots: string[] = [];
		for (let i = 0; i < 9; i++) {
			const dir = path.join(env.tmpDir, `dep${i}`);
			write(path.join(dir, "src", "lib.rs"), "pub fn x() {}\n", true);
			roots.push(dir);
		}
		watchers = [watcherFor(project, roots, Date.now() - 60_000)];
		const dep8Key = normalizeMapKey(path.join(env.tmpDir, "dep8"));
		const realReaddir = fsp.readdir;
		const dep8Reads: string[] = [];
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)).startsWith(dep8Key))
				dep8Reads.push(String(target));
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});
		await lookForOutOfBandChanges(project, "tool_result");
		expect(dep8Reads).toEqual([]);
		const answer = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		expect(answer.mayBeStale(path.join(project, "src", "main.rs"))).toBe(true);
		expect(answer.diskStamp).toBeUndefined();
		const skipped = getDegradationSummary().filter(
			(entry) => entry.kind === "lsp-outside-root-look-skipped",
		);
		expect(skipped.length).toBe(1);
	}, 60_000);

	it("keeps the baseline with no false deletions when an outside look is over budget, and recovers", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		const extra = path.join(dep, "extra");
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");

		// 5,001 small files take the shared vendored/outside budget past 5,000.
		for (let dir = 0; dir < 50; dir++) {
			const folder = path.join(extra, `d${dir}`);
			fs.mkdirSync(folder, { recursive: true });
			for (let file = 0; file < 100; file++)
				fs.writeFileSync(path.join(folder, `f${file}.rs`), "");
		}
		fs.writeFileSync(path.join(extra, "d0", "extra.rs"), "");
		write(path.join(dep, "src", "lib.rs"), "pub fn overBudget() {}\n");
		resetDegradationLedger();
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(
			seen.filter(
				(change) =>
					(change.pathChanges ?? []).some(
						(entry) => entry.type === "deleted",
					) && change.root === normalizeMapKey(dep),
			),
		).toEqual([]);
		const capped = getDegradationSummary().filter(
			(entry) => entry.kind === "lsp-outside-root-look-capped",
		);
		expect(capped.map((entry) => entry.count)).toEqual([1]);
		const evidence = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		expect(evidence.mayBeStale(path.join(project, "src", "main.rs"))).toBe(
			true,
		);
		expect(evidence.diskStamp).toBeUndefined();

		fs.rmSync(extra, { recursive: true, force: true });
		const recovered = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(changeTypes(recovered[0])).toEqual([["dep/src/lib.rs", "changed"]]);
	}, 60_000);

	it("keeps the outside baseline when the folder cannot be listed and reports recovery", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		denyListing(dep);
		write(path.join(dep, "src", "lib.rs"), "pub fn changed() {}\n");
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(seen).toEqual([]);
		expect(
			getDegradationSummary()
				.filter(
					(entry) =>
						entry.kind === "lsp-outside-root-look-skipped" ||
						entry.kind === "lsp-outside-root-look-capped",
				)
				.map((entry) => entry.count),
		).toContain(1);
		for (const cleanup of cleanups.splice(0)) cleanup();
		write(path.join(dep, "src", "lib.rs"), "pub fn recovered() {}\n");
		const recovered = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(changeTypes(recovered[0])).toEqual([["dep/src/lib.rs", "changed"]]);
	}, 30_000);

	it("announces a vendored config or declaration edited before the first complete recovery", async () => {
		write(path.join(project, "vendor", "Cargo.toml"), 'name = "dep"\n', true);
		write(
			path.join(project, "vendor", "types.d.ts"),
			"declare const OLD: number;\n",
			true,
		);
		write(path.join(project, "src", "main.ts"), "export const x = 1;\n", true);
		const cap = path.join(project, "vendor", "cap");
		for (let dir = 0; dir < 50; dir++) {
			const folder = path.join(cap, `d${dir}`);
			fs.mkdirSync(folder, { recursive: true });
			for (let file = 0; file < 100; file++)
				fs.writeFileSync(path.join(folder, `f${file}.rs`), "");
		}
		fs.writeFileSync(path.join(cap, "d0", "extra.rs"), "");
		const launchedAt = Date.now() - 10_000;
		watchers = [watcherFor(project, [], launchedAt)];
		// Over budget on the first look: no vendored baseline.
		await lookForOutOfBandChanges(project, "tool_result");
		fs.rmSync(cap, { recursive: true, force: true });
		write(
			path.join(project, "vendor", "Cargo.toml"),
			'name = "dep"\nversion = "0.2.0"\n',
		);
		write(
			path.join(project, "vendor", "types.d.ts"),
			"declare const NEW: number;\n",
		);
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(changeTypes(seen[0])).toEqual([
			["app/vendor/Cargo.toml", "changed"],
			["app/vendor/types.d.ts", "changed"],
		]);
	}, 60_000);

	it("skips ignored files inside the outside folder", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(dep, ".gitignore"), "ignored/\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		write(path.join(dep, "ignored", "lib.rs"), "pub fn old() {}\n", true);
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		write(path.join(dep, "ignored", "lib.rs"), "pub fn changed() {}\n");
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(seen).toEqual([]);
	}, 30_000);

	it("shares the 5,000-file budget with vendored folders", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		for (let index = 0; index < 5_001; index++)
			write(path.join(project, "vendor", `f${index}.rs`), "fn v() {}\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		resetDegradationLedger();
		const answer = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		expect(answer.mayBeStale(path.join(project, "src", "main.rs"))).toBe(true);
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-outside-root-look-capped")
				.map((entry) => entry.count),
		).toEqual([1]);
	}, 60_000);

	it("shares one folder record and sends one change to each of two sessions", async () => {
		const projectB = path.join(env.tmpDir, "app-b");
		fs.mkdirSync(projectB, { recursive: true });
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(projectB, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		const a = watcherFor(project, [dep], Date.now() - 60_000);
		const b = watcherFor(projectB, [dep], Date.now() - 60_000);
		watchers = [a, b];
		await lookForOutOfBandChanges(project, "tool_result");
		await lookForOutOfBandChanges(projectB, "tool_result");
		write(path.join(dep, "src", "lib.rs"), "pub fn changed() {}\n");

		const seen = recordPublishes();
		synced = [];
		await Promise.all([
			lookForOutOfBandChanges(project, "tool_result"),
			lookForOutOfBandChanges(projectB, "tool_result"),
		]);
		const outside = seen.filter(
			(change) => change.root === normalizeMapKey(dep),
		);
		expect(outside).toHaveLength(1);
		expect(
			synced.filter(
				(file) =>
					normalizeMapKey(file) ===
					normalizeMapKey(path.join(dep, "src", "lib.rs")),
			).length,
		).toBeGreaterThanOrEqual(1);
	}, 30_000);

	it("announces an outside declaration edited before the first complete recovery", async () => {
		write(path.join(dep, "types.d.ts"), "declare const OLD: number;\n", true);
		write(path.join(project, "src", "main.ts"), "export const x = 1;\n", true);
		const cap = path.join(dep, "cap");
		for (let dir = 0; dir < 50; dir++) {
			const folder = path.join(cap, `d${dir}`);
			fs.mkdirSync(folder, { recursive: true });
			for (let file = 0; file < 100; file++)
				fs.writeFileSync(path.join(folder, `f${file}.rs`), "");
		}
		fs.writeFileSync(path.join(cap, "d0", "extra.rs"), "");
		watchers = [watcherFor(project, [dep], Date.now() - 10_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		fs.rmSync(cap, { recursive: true, force: true });
		write(path.join(dep, "types.d.ts"), "declare const NEW: number;\n");
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(changeTypes(seen[0])).toEqual([["dep/types.d.ts", "changed"]]);
	}, 60_000);

	it("withdraws outside coverage when the registration is withdrawn", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		watchers = [];
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(seen).toEqual([]);
		const answer = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		expect(answer.mayBeStale(path.join(project, "src", "main.rs"))).toBe(false);
	}, 30_000);
});

describe("outside folder admission by path shape (#6637)", () => {
	const bounds = (
		over: Partial<Parameters<typeof judgeOutsideFolderPath>[1]> = {},
	) => ({
		projectRoot: "/work/app",
		homeDir: "/home/u",
		tempDir: "/tmp",
		dataDirs: ["/home/u/.pi-lens", "/work/app/.pi-lens"],
		configDirs: ["/home/u/.config"],
		trusted: true,
		...over,
	});

	it("admits a sibling folder and its own git checkout", () => {
		expect(judgeOutsideFolderPath("/work/dep", bounds())).toEqual({
			kind: "admit",
		});
	});

	it("refuses a network path before resolving it", () => {
		expect(admitOutsideFolder("//server/share/dep", project)).toMatchObject({
			kind: "refuse",
			reason: "network path",
		});
		expect(admitOutsideFolder("\\\\server\\share\\dep", project)).toMatchObject(
			{
				kind: "refuse",
				reason: "network path",
			},
		);
	});

	it.each([
		["the home folder", "/home/u", "the home folder or above it"],
		["an ancestor of home", "/home", "the home folder or above it"],
		["a filesystem root", "/", "filesystem or drive root"],
		["a parent of the project", "/work", "a parent of the project"],
		["the temp folder itself", "/tmp", "a temp folder"],
		[
			"the global pi-lens data folder",
			"/home/u/.pi-lens",
			"a pi-lens data folder",
		],
		["a network UNC path", "//server/share/dep", "network path"],
		["a backslash UNC path", "\\\\server\\share\\dep", "network path"],
	])("refuses %s", (_label, dir, reason) => {
		expect(judgeOutsideFolderPath(dir, bounds())).toEqual({
			kind: "refuse",
			reason,
		});
	});

	it("ignores user-settings folders and anything inside the project", () => {
		expect(
			judgeOutsideFolderPath("/home/u/.config/rust-analyzer", bounds()),
		).toEqual({ kind: "ignore", reason: "user-settings" });
		expect(judgeOutsideFolderPath("/work/app/src", bounds())).toEqual({
			kind: "inside",
		});
	});

	it("refuses everything when trust is absent", () => {
		expect(
			judgeOutsideFolderPath("/work/dep", bounds({ trusted: false })),
		).toEqual({
			kind: "refuse",
			reason: "project is not trusted",
		});
	});

	it("admits a second Windows drive, refuses its root and home, case-folded", () => {
		const win = bounds({
			projectRoot: "C:/work/app",
			homeDir: "C:/Users/jane",
			tempDir: "C:/Temp",
			dataDirs: ["C:/Users/jane/.pi-lens"],
			configDirs: ["C:/Users/jane/.config"],
		});
		expect(judgeOutsideFolderPath("D:/libs/dep", win)).toEqual({
			kind: "admit",
		});
		expect(judgeOutsideFolderPath("D:/", win)).toEqual({
			kind: "refuse",
			reason: "filesystem or drive root",
		});
		expect(judgeOutsideFolderPath("c:/users/JANE", win)).toEqual({
			kind: "refuse",
			reason: "the home folder or above it",
		});
		expect(
			judgeOutsideFolderPath("C:/Users/Jane/.config/rust-analyzer", win),
		).toEqual({ kind: "ignore", reason: "user-settings" });
		expect(judgeOutsideFolderPath("//server/share/dep", win)).toEqual({
			kind: "refuse",
			reason: "network path",
		});
	});

	it("keys a refused outside folder the same as its admitted Windows-shaped identity", () => {
		const native = vi
			.spyOn(fs.realpathSync, "native")
			.mockImplementation((target) => {
				const text = String(target);
				if (text === "C:/Work/Dep" || text === "C:\\Work\\Dep")
					return "C:\\Work\\Dep";
				throw Object.assign(new Error(`missing ${text}`), { code: "ENOENT" });
			});
		try {
			const bounds = {
				projectRoot: "/work/app",
				homeDir: "/home/u",
				tempDir: "/tmp",
				dataDirs: ["/home/u/.pi-lens"],
				configDirs: ["/home/u/.config"],
				trusted: true,
			};
			setProjectTrustState("untrusted");
			const refused = admitOutsideFolder("C:/Work/Dep", "/work/app", {
				value: bounds,
			});
			setProjectTrustState("trusted");
			const admitted = admitOutsideFolder("C:/Work/Dep", "/work/app", {
				value: bounds,
			});
			expect(refused.kind).toBe("refuse");
			expect(admitted.kind).toBe("admit");
			expect(refused.kind === "refuse" ? refused.key : "").toBe(
				admitted.kind === "admit" ? admitted.key : "",
			);
			expect(admitted.kind === "admit" ? admitted.key : "").toBe("c:/work/dep");
		} finally {
			native.mockRestore();
		}
	}, 30_000);

	it("admits a macOS sibling by its /private/var identity", () => {
		const mac = bounds({
			projectRoot: "/private/var/folders/x/app",
			homeDir: "/Users/jane",
			tempDir: "/private/var/folders",
			dataDirs: ["/Users/jane/.pi-lens"],
			configDirs: ["/Users/jane/.config"],
		});
		expect(judgeOutsideFolderPath("/private/var/folders/x/dep", mac)).toEqual({
			kind: "admit",
		});
	});
});

describe("path helpers used by outside admission (#6637)", () => {
	it("recognises UNC network shapes and refuses a path that cannot resolve", () => {
		expect(isUncPath("//server/share/dep")).toBe(true);
		expect(isUncPath("\\\\server\\share\\dep")).toBe(true);
		expect(isUncPath("/work/dep")).toBe(false);
		expect(isUncPath("\\foo")).toBe(false);
		expect(existingRealPath(path.join(env.tmpDir, "absent"))).toBeUndefined();
		expect(existingRealPath("//server/share/dep")).toBeUndefined();
	});

	it("joins a relative path under a Windows-shaped base with win32 rules", () => {
		expect(joinPathForShape("C:/dep-link", "src/lib.rs")).toBe(
			"C:\\dep-link\\src\\lib.rs",
		);
	});

	it("joins a relative path under a POSIX-shaped base with posix rules", () => {
		expect(joinPathForShape("/work/dep", "src/lib.rs")).toBe(
			"/work/dep/src/lib.rs",
		);
	});
});

describe("watcher registration outside roots (#6637)", () => {
	it("extracts absolute glob folders with registered spelling", () => {
		const parsed = readWatchRegistration(
			{
				watchers: [
					{ globPattern: "/work/app/**/*.rs" },
					{ globPattern: "/work/dep/**/*.rs" },
					{ globPattern: "/home/u/.config/rust-analyzer" },
				],
			},
			"/work/app",
			() => {},
		);
		expect(parsed.roots.map((root) => root.registeredDir)).toEqual([
			"/work/app",
			"/work/dep",
		]);
	});

	it("keeps a symlink spelling from a drive-letter RelativePattern and reports a bad baseUri", () => {
		const unreadable: string[] = [];
		const parsed = readWatchRegistration(
			{
				watchers: [
					{
						globPattern: {
							baseUri: "file:///C:/work/dep-link",
							pattern: "**/*.rs",
						},
					},
					{ globPattern: { baseUri: "file://%zz", pattern: "*.rs" } },
				],
			},
			"C:/work/app",
			(detail) => unreadable.push(detail),
		);
		expect(parsed.roots.map((root) => root.registeredDir)).toEqual([
			"C:/work/dep-link",
		]);
		expect(unreadable).toHaveLength(1);
	});

	it("drops watcher roots inside the client project at registration", () => {
		const parsed = readWatchRegistration(
			{
				watchers: [
					{ globPattern: "/work/app/**/*.ts" },
					{ globPattern: "/work/app/src/**/*.ts" },
					{ globPattern: "/work/dep/**/*.ts" },
				],
			},
			"/work/app",
			() => {},
		);
		expect(
			outsideWatchRootsForClient(parsed.roots, "/work/app").map(
				(root) => root.registeredDir,
			),
		).toEqual(["/work/dep"]);
	});

	it("keeps the legacy matcher root for absolute and relative patterns", () => {
		const base = path.resolve("work", "proj");
		const vendor = path.join(base, "vendor");
		const roots = readWatchMatchers(
			{
				watchers: [
					{ globPattern: `${vendor.split(path.sep).join("/")}/**/*.rs` },
					{ globPattern: "vendor/**/*.rs" },
				],
			},
			() => {},
			base,
		).map((matcher) => matcher.root);
		expect(roots).toEqual([normalizeMapKey(vendor), normalizeMapKey(vendor)]);
	});
});

describe("folder lifecycle outside the project (#6637)", () => {
	it("marks unconfirmed when the folder is deleted and reports changes when it returns", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		fs.rmSync(dep, { recursive: true, force: true });
		const gone = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		expect(gone.mayBeStale(path.join(project, "src", "main.rs"))).toBe(true);
		expect(gone.diskStamp).toBeUndefined();

		write(path.join(dep, "src", "lib.rs"), "pub fn back() {}\n");
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(changeTypes(seen[0])).toEqual([["dep/src/lib.rs", "changed"]]);
	}, 30_000);

	it("never reads when trust is absent, then recovers and announces fresh files", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(dep, "types.d.ts"), "declare const OLD: number;\n", true);
		setProjectTrustState("untrusted");
		watchers = [watcherFor(project, [dep], Date.now() - 10_000)];
		const before = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		expect(before.mayBeStale(path.join(project, "src", "main.rs"))).toBe(true);
		setProjectTrustState("trusted");
		write(path.join(dep, "types.d.ts"), "declare const NEW: number;\n");
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(changeTypes(seen[0])).toEqual([["dep/types.d.ts", "changed"]]);
	}, 30_000);
});
