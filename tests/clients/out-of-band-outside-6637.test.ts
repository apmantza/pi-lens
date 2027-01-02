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
import { pathToFileURL } from "node:url";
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
import { LSPService } from "../../clients/lsp/index.js";
import { resetWorkspaceDiagnosticsCacheSession } from "../../clients/lsp/workspace-diagnostics-session.js";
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
import { makeClientNotifyDouble } from "../support/lsp-client-notify-double.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { installLspService } from "../support/lsp-service-seam.js";
import { pinFixtureHome, setupTestEnvironment } from "./test-utils.js";

type Watcher = ReturnType<LSPService["closedFileWatchers"]>[number];

let env: { tmpDir: string; cleanup: () => void };
let project: string;
let dep: string;
let watchers: Watcher[] = [];
let synced: string[] = [];
let syncedWatchers: Watcher[][] = [];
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

type OutsideRootInput =
	| string
	| {
			readonly registeredDir?: string;
			readonly unreadable?: string;
			readonly configOnly?: boolean;
	  };

function watcherFor(
	root: string,
	outsideRoots: readonly OutsideRootInput[] = [],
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

function liveClient(
	root: string,
	serverId: string,
	notify: ReturnType<typeof makeClientNotifyDouble>,
	outsideRoots: readonly string[] | undefined,
): Record<string, unknown> {
	const client = Object.create(null) as Record<string, unknown>;
	client.serverId = serverId;
	client.root = normalizeMapKey(root);
	client.isAlive = () => true;
	client.isDocumentOpen = () => false;
	if (outsideRoots !== undefined) {
		client.watchedFileMatcher = () => () => true;
		client.watchedFileRoots = () =>
			outsideRoots.map((registeredDir) => ({
				registeredDir,
				matcher: Object.assign(() => true, {
					acceptsCreate: true,
					kinds: 7,
					catchAll: true,
				}),
			}));
	}
	client.notify = notify;
	client.shutdown = async () => {};
	client.getWorkspaceDiagnosticsSupport = () => ({
		advertised: false,
		mode: "push-only",
		diagnosticProviderKind: "none",
	});
	client.getOperationSupport = () => ({});
	client.diagnosticsVersion = 0;
	client.getDiagnostics = () => [];
	client.waitForDiagnostics = async () => undefined;
	return client;
}

function installService(): void {
	resetLSPService();
	installLspService(
		makeLspServiceDouble({
			closedFileWatchers: () => watchers,
			syncClosedFiles: async (
				_root: string,
				files: ReadonlyArray<{ filePath: string }>,
				recipients?: ReadonlyArray<Watcher>,
			) => {
				synced.push(...files.map((file) => file.filePath));
				syncedWatchers.push([...(recipients ?? [])]);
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

function spyRealpathWhen(dir: string): {
	reached: Promise<void>;
	arm: () => void;
	restore: () => void;
} {
	const realpath = fs.realpathSync as typeof fs.realpathSync & {
		native: typeof fs.realpathSync;
	};
	const original = realpath.native;
	const dirText = toPosix(normalizeMapKey(dir));
	let armed = false;
	let resolveReached!: () => void;
	const reached = new Promise<void>((resolve) => {
		resolveReached = resolve;
	});
	realpath.native = ((target: fs.PathLike, options?: unknown) => {
		const result = (
			original as unknown as (t: fs.PathLike, o?: unknown) => string
		)(target, options);
		if (armed && toPosix(String(target)) === dirText) {
			armed = false;
			resolveReached();
		}
		return result;
	}) as typeof fs.realpathSync;
	return {
		reached,
		arm: () => {
			armed = true;
		},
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
	syncedWatchers = [];
	setProjectTrustState("trusted");
	installService();
	process.env.PI_LENS_DECLARATION_LOOK_MS = "0";
	resetDegradationLedger();
	_setRecentPhasesForTest([]);
	clearLatencyLog();
});

afterEach(() => {
	vi.unstubAllEnvs();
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

	it("keeps a plain project confirmed and records never-checked folders once", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const home = pinFixtureHome("6637-outside-home");
		cleanups.push(home.restore);
		const parent = path.dirname(project);
		const nodeModules = path.join(env.tmpDir, "node_modules", "pkg", "lib");
		fs.mkdirSync(nodeModules, { recursive: true });
		const main = path.join(project, "src", "main.rs");
		watchers = [
			watcherFor(
				project,
				[home.home, parent, nodeModules, "/", "//server/share/dep"],
				Date.now() - 60_000,
			),
		];

		const answer = await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(answer.mayBeStale(main)).toBe(false);
		expect(answer.diskStamp).toBeDefined();
		const skipped = getDegradationSummary().filter(
			(entry) => entry.kind === "lsp-outside-root-look-skipped",
		);
		expect(skipped).toHaveLength(1);
		expect(skipped[0]?.count).toBe(5);
		await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-outside-root-look-skipped")
				.map((entry) => entry.count),
		).toEqual([5]);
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
				false,
			);
			expect(answer.diskStamp).toBeDefined();
			const skipped = getDegradationSummary().filter(
				(entry) => entry.kind === "lsp-outside-root-look-skipped",
			);
			expect(skipped.map((entry) => entry.count)).toEqual([1]);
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

	it("skips a user-settings or pi-lens data folder inside an admitted outside folder", async () => {
		const home = pinFixtureHome("6637-outside-nested");
		cleanups.push(home.restore);
		const settings = path.join(dep, "settings");
		const data = path.join(dep, "nested", "data");
		write(
			path.join(settings, "types.d.ts"),
			"declare const S: number;\n",
			true,
		);
		write(path.join(data, "types.d.ts"), "declare const D: number;\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		vi.stubEnv("XDG_CONFIG_HOME", settings);
		vi.stubEnv("PI_LENS_HOME", data);
		const skippedKeys = [normalizeMapKey(settings), normalizeMapKey(data)];
		const realReaddir = fsp.readdir;
		const walked: string[] = [];
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			const text = normalizeMapKey(String(target));
			if (skippedKeys.some((key) => text === key || text.startsWith(`${key}/`)))
				walked.push(String(target));
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		write(path.join(settings, "types.d.ts"), "declare const S2: number;\n");
		write(path.join(data, "types.d.ts"), "declare const D2: number;\n");
		write(path.join(dep, "src", "lib.rs"), "pub fn changed() {}\n");
		const seen = recordPublishes();
		const main = path.join(project, "src", "main.rs");
		const answer = await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(walked).toEqual([]);
		expect(changeTypes(seen[0])).toEqual([["dep/src/lib.rs", "changed"]]);
		expect(answer.mayBeStale(main)).toBe(false);
		expect(answer.diskStamp).toBeDefined();
		const skipped = getDegradationSummary()
			.filter((entry) => entry.kind === "lsp-outside-root-look-skipped")
			.flatMap((entry) => entry.latestReasons);
		expect(
			skipped.some((entry) => entry.subject.endsWith("/dep/nested/data")),
		).toBe(true);
		expect(
			skipped.some((entry) => entry.subject.endsWith("/dep/settings")),
		).toBe(false);
	}, 30_000);

	it("refuses an outside folder that contains the project and keeps master answers", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const parent = path.dirname(project);
		const main = path.join(project, "src", "main.rs");
		watchers = [watcherFor(project, [parent], Date.now() - 60_000)];
		const answer = await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(answer.mayBeStale(main)).toBe(false);
		expect(answer.diskStamp).toBeDefined();
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-outside-root-look-skipped")
				.map((entry) => entry.count),
		).toEqual([1]);
	}, 30_000);

	it("refuses a link to a refused folder by its real path", async () => {
		const home = pinFixtureHome("6637-outside-link-home");
		cleanups.push(home.restore);
		const link = path.join(env.tmpDir, "dep-link");
		fs.symlinkSync(home.home, link);
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const main = path.join(project, "src", "main.rs");
		watchers = [watcherFor(project, [link], Date.now() - 60_000)];
		const answer = await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(answer.mayBeStale(main)).toBe(false);
		expect(answer.diskStamp).toBeDefined();
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-outside-root-look-skipped")
				.map((entry) => entry.count),
		).toEqual([1]);
	}, 30_000);

	it("walks a relative glob whose registered text crosses .. beside the project", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		const parsed = readWatchRegistration(
			{
				watchers: [
					{
						globPattern: {
							baseUri: pathToFileURL(project).href,
							pattern: "../dep/**/*.rs",
						},
					},
				],
			},
			project,
			() => {},
		);
		expect(parsed.roots.map((root) => toPosix(root.registeredDir))).toEqual([
			`${toPosix(project)}/../dep`,
		]);
		watchers = [
			watcherFor(
				project,
				parsed.roots.map((root) => root.registeredDir),
				Date.now() - 60_000,
			),
		];
		await lookForOutOfBandChanges(project, "tool_result");
		write(path.join(dep, "src", "lib.rs"), "pub fn changed() {}\n");
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		const outside = seen.filter(
			(change) => change.root === normalizeMapKey(dep),
		);
		expect(outside).toHaveLength(1);
		expect(changeTypes(outside[0])).toEqual([["dep/src/lib.rs", "changed"]]);
	}, 30_000);

	it("walks an in-project symlink that points outside", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		const link = path.join(project, "dep-link");
		fs.symlinkSync(dep, link);
		watchers = [watcherFor(project, [link], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		write(path.join(dep, "src", "lib.rs"), "pub fn changed() {}\n");
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		const outside = seen.filter(
			(change) => change.root === normalizeMapKey(dep),
		);
		expect(outside).toHaveLength(1);
		expect(changeTypes(outside[0])).toEqual([["dep/src/lib.rs", "changed"]]);
	}, 30_000);

	it("never walks node_modules and records it once", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const nodeModules = path.join(env.tmpDir, "node_modules", "pkg", "lib");
		write(
			path.join(nodeModules, "types.d.ts"),
			"declare const X: number;\n",
			true,
		);
		const nodeKey = normalizeMapKey(nodeModules);
		const realReaddir = fsp.readdir;
		const walks: string[] = [];
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)).startsWith(nodeKey))
				walks.push(String(target));
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});
		const main = path.join(project, "src", "main.rs");
		watchers = [watcherFor(project, [nodeModules], Date.now() - 60_000)];
		const answer = await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(walks).toEqual([]);
		expect(answer.mayBeStale(main)).toBe(false);
		expect(answer.diskStamp).toBeDefined();
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-outside-root-look-skipped")
				.map((entry) => entry.count),
		).toEqual([1]);
	}, 30_000);

	it("marks it unconfirmed and records once for a malformed RelativePattern baseUri", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const parsed = readWatchRegistration(
			{
				watchers: [{ globPattern: { baseUri: "file://%zz", pattern: "*.rs" } }],
			},
			project,
			() => {},
		);
		expect(parsed.roots).toHaveLength(1);
		const main = path.join(project, "src", "main.rs");
		watchers = [
			watcherFor(
				project,
				parsed.roots.map((root) => ({
					registeredDir: root.registeredDir,
					unreadable: root.unreadable,
				})),
				Date.now() - 60_000,
			),
		];
		const answer = await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(answer.mayBeStale(main)).toBe(true);
		expect(answer.diskStamp).toBeUndefined();
		const skipped = getDegradationSummary().filter(
			(entry) => entry.kind === "lsp-outside-root-look-skipped",
		);
		expect(skipped.map((entry) => entry.count)).toEqual([1]);
	}, 30_000);

	it("refuses an outside folder whose path cannot be resolved", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const loop = path.join(env.tmpDir, "loop-dep");
		fs.symlinkSync("loop-dep", loop);
		watchers = [watcherFor(project, [loop], Date.now() - 60_000)];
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
		const main = path.join(project, "src", "main.rs");
		const degraded = await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(degraded.mayBeStale(main)).toBe(true);
		expect(degraded.diskStamp).toBeUndefined();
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

	it("walks outside folders before vendor so a large vendor folder does not starve a sibling dep", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		for (let index = 0; index < 4_900; index++)
			write(path.join(project, "vendor", `f${index}.rs`), "fn v() {}\n", true);
		for (let index = 0; index < 200; index++)
			write(path.join(dep, "src", `f${index}.rs`), "pub fn d() {}\n", true);
		const main = path.join(project, "src", "main.rs");
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		resetDegradationLedger();
		const answer = await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(answer.mayBeStale(main)).toBe(false);
		const summary = getDegradationSummary();
		expect(
			summary
				.filter((entry) => entry.kind === "lsp-outside-root-look-capped")
				.map((entry) => entry.count),
		).toEqual([]);
		expect(
			summary
				.filter((entry) => entry.kind === "lsp-vendored-look-capped")
				.map((entry) => entry.count),
		).toEqual([1]);
		const seen = recordPublishes();
		write(path.join(dep, "src", "f0.rs"), "pub fn changed() {}\n");
		await lookForOutOfBandChanges(project, "tool_result");
		const outside = seen.filter(
			(change) => change.root === normalizeMapKey(dep),
		);
		expect(outside).toHaveLength(1);
		expect(changeTypes(outside[0])).toEqual([["dep/src/f0.rs", "changed"]]);
	}, 60_000);

	it("walks a nested outside folder once under its admitted ancestor", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const deps = path.join(env.tmpDir, "deps");
		const sub = path.join(deps, "sub");
		write(path.join(sub, "x.ts"), "export const x = 1;\n", true);
		watchers = [watcherFor(project, [deps, sub], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		const realReaddir = fsp.readdir;
		let subReads = 0;
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)) === normalizeMapKey(sub))
				subReads += 1;
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});
		write(path.join(sub, "x.ts"), "export const x = 2;\n");
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		const file = normalizeMapKey(path.join(sub, "x.ts"));
		const publishes = seen.filter((change) =>
			(change.pathChanges ?? []).some(
				(entry) => normalizeMapKey(entry.filePath) === file,
			),
		);
		expect(publishes).toHaveLength(1);
		expect(subReads).toBe(1);
	}, 30_000);

	it("sends a nested outside change to the parent and nested watchers", async () => {
		const projectB = path.join(env.tmpDir, "app-b");
		fs.mkdirSync(projectB, { recursive: true });
		const deps = path.join(env.tmpDir, "deps");
		const sub = path.join(deps, "sub");
		const file = path.join(sub, "x.ts");
		write(path.join(project, "src", "main.ts"), "export const m = 1;\n", true);
		write(path.join(projectB, "src", "main.ts"), "export const b = 1;\n", true);
		write(file, "export const x = 1;\n", true);
		const a = watcherFor(project, [deps], Date.now() - 60_000);
		const b = watcherFor(projectB, [sub], Date.now() - 60_000);
		watchers = [a, b];
		await lookForOutOfBandChanges(project, "tool_result");
		write(file, "export const x = 2;\n");
		synced = [];
		syncedWatchers = [];
		await lookForOutOfBandChanges(project, "tool_result");
		const index = synced.findIndex(
			(entry) => normalizeMapKey(entry) === normalizeMapKey(file),
		);
		expect(index).toBeGreaterThanOrEqual(0);
		expect(syncedWatchers[index]).toContain(a);
		expect(syncedWatchers[index]).toContain(b);
	}, 30_000);

	it("does not report an existing file as deleted when watcher coverage narrows", async () => {
		write(path.join(project, "src", "main.ts"), "export const m = 1;\n", true);
		write(path.join(dep, "a.ts"), "export const a = 1;\n", true);
		write(path.join(dep, "b.tsx"), "export const b = 1;\n", true);
		let includeTsx = true;
		const watcher = {
			...watcherFor(project, [dep], Date.now() - 60_000),
			wants: (filePath: string) => includeTsx || !filePath.endsWith(".tsx"),
		} as Watcher;
		watchers = [watcher];
		await lookForOutOfBandChanges(project, "tool_result");
		includeTsx = false;
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(
			seen.flatMap((change) =>
				(change.pathChanges ?? []).filter((entry) => entry.type === "deleted"),
			),
		).toEqual([]);
	}, 30_000);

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
		expect(
			syncedWatchers.some(
				(recipients) => recipients.includes(a) && recipients.includes(b),
			),
		).toBe(true);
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

	it("announces a sibling file that returns once through the returned-path owner", async () => {
		write(path.join(project, "src", "main.ts"), "export const m = 1;\n", true);
		const depDir = path.join(env.tmpDir, "dep");
		const file = path.join(depDir, "src", "lib.ts");
		write(file, "export const a = 1;\n", true);
		resetLSPService();
		const service = new LSPService(undefined, project);
		installLspService(service);
		getLSPService();
		const notify = makeClientNotifyDouble();
		const client = Object.create(null) as Record<string, unknown>;
		client.serverId = "typescript";
		client.root = normalizeMapKey(project);
		client.isAlive = () => true;
		client.isDocumentOpen = () => false;
		client.watchedFileMatcher = () => () => true;
		client.watchedFileRoots = () => [
			{
				registeredDir: depDir,
				matcher: Object.assign(() => true, {
					acceptsCreate: true,
					kinds: 7,
					catchAll: true,
				}),
			},
		];
		client.notify = notify;
		client.shutdown = async () => {};
		client.getWorkspaceDiagnosticsSupport = () => ({
			advertised: false,
			mode: "push-only",
			diagnosticProviderKind: "none",
		});
		client.getOperationSupport = () => ({});
		client.diagnosticsVersion = 0;
		client.getDiagnostics = () => [];
		client.waitForDiagnostics = async () => undefined;
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set(`typescript:${normalizeMapKey(project)}`, client);
		cleanups.push(() => {
			resetLSPService();
			resetWorkspaceDiagnosticsCacheSession();
		});
		try {
			await lookForOutOfBandChanges(project, "tool_result");
			notify.watchedFileChange.mockClear();
			notify.announceReturned.mockClear();
			notify.announceCreated.mockClear();
			fs.rmSync(file);
			await lookForOutOfBandChanges(project, "tool_result");
			expect(
				notify.watchedFileChange.mock.calls.some(
					([target, type]) => target === file && type === 3,
				),
			).toBe(true);
			notify.watchedFileChange.mockClear();
			notify.announceReturned.mockClear();
			notify.announceCreated.mockClear();
			write(file, "export const a = 2;\n");
			await lookForOutOfBandChanges(project, "tool_result");
			expect(notify.announceReturned).toHaveBeenCalledTimes(1);
			expect(notify.announceReturned).toHaveBeenCalledWith([file]);
			expect(
				notify.watchedFileChange.mock.calls.filter(
					([target, type]) => target === file && (type === 1 || type === 2),
				),
			).toEqual([]);
			expect(
				notify.announceCreated.mock.calls.flatMap(([entries]) =>
					Array.isArray(entries)
						? entries.filter(
								(entry: { filePath?: string }) => entry.filePath === file,
							)
						: [],
				),
			).toEqual([]);
		} finally {
			await service.shutdown().catch(() => {});
		}
	}, 30_000);

	it("sends an outside change found by another client's look to a client rooted at that folder", async () => {
		const file = path.join(dep, "src", "x.ts");
		write(path.join(project, "src", "main.ts"), "export const m = 1;\n", true);
		write(path.join(dep, "src", "main.ts"), "export const d = 1;\n", true);
		write(file, "export const x = 1;\n", true);
		resetLSPService();
		const service = new LSPService(undefined, project);
		installLspService(service);
		getLSPService();
		const notifyA = makeClientNotifyDouble();
		const notifyB = makeClientNotifyDouble();
		const clientA = liveClient(project, "typescript", notifyA, [dep]);
		// B's own root is the dependency folder; it watches its own files.
		const clientB = liveClient(dep, "typescript", notifyB, [dep]);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set(`typescript:${normalizeMapKey(project)}`, clientA);
		state.clients.set(`typescript:${normalizeMapKey(dep)}`, clientB);
		cleanups.push(() => {
			resetLSPService();
			resetWorkspaceDiagnosticsCacheSession();
		});
		try {
			await lookForOutOfBandChanges(project, "tool_result");
			notifyA.watchedFileChange.mockClear();
			notifyB.watchedFileChange.mockClear();
			write(file, "export const x = 2;\n");
			await lookForOutOfBandChanges(project, "tool_result");
			const told = (notify: ReturnType<typeof makeClientNotifyDouble>) =>
				notify.watchedFileChange.mock.calls.some(
					([target, type]) => target === file && type === 2,
				);
			expect(told(notifyA)).toBe(true);
			expect(told(notifyB)).toBe(true);
		} finally {
			await service.shutdown().catch(() => {});
		}
	}, 30_000);

	it("reaches both clients rooted in sibling packages for an in-project write", async () => {
		const packageA = path.join(project, "packages", "a");
		const packageB = path.join(project, "packages", "b");
		const file = path.join(packageB, "src", "x.ts");
		write(path.join(packageA, "src", "a.ts"), "export const a = 1;\n", true);
		write(file, "export const x = 1;\n", true);
		write(path.join(dep, "src", "types.ts"), "export const d = 1;\n", true);
		resetLSPService();
		const service = new LSPService(undefined, project);
		installLspService(service);
		getLSPService();
		const notifyA = makeClientNotifyDouble();
		const notifyB = makeClientNotifyDouble();
		// A registers the outside folder; B registers only its own package root.
		const clientA = liveClient(packageA, "typescript", notifyA, [dep]);
		const clientB = liveClient(packageB, "typescript", notifyB, []);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set(`typescript:${normalizeMapKey(packageA)}`, clientA);
		state.clients.set(`typescript:${normalizeMapKey(packageB)}`, clientB);
		cleanups.push(() => {
			resetLSPService();
			resetWorkspaceDiagnosticsCacheSession();
		});
		try {
			service.notifyOutOfBandFileChanges([{ filePath: file, type: 2 }]);
			const told = (notify: ReturnType<typeof makeClientNotifyDouble>) =>
				notify.watchedFileChange.mock.calls.some(
					([target, type]) => target === file && type === 2,
				);
			expect(told(notifyA)).toBe(true);
			expect(told(notifyB)).toBe(true);
		} finally {
			await service.shutdown().catch(() => {});
		}
	}, 30_000);

	it("notifies both a parent-folder and a nested-folder watcher of one change", async () => {
		const projectB = path.join(env.tmpDir, "app-b");
		fs.mkdirSync(projectB, { recursive: true });
		const deps = path.join(env.tmpDir, "deps");
		const sub = path.join(deps, "sub");
		const file = path.join(sub, "x.ts");
		write(path.join(project, "src", "main.ts"), "export const m = 1;\n", true);
		write(path.join(projectB, "src", "main.ts"), "export const b = 1;\n", true);
		write(file, "export const x = 1;\n", true);
		resetLSPService();
		const service = new LSPService(undefined, project);
		installLspService(service);
		getLSPService();
		const notifyA = makeClientNotifyDouble();
		const notifyB = makeClientNotifyDouble();
		const clientA = liveClient(project, "typescript", notifyA, [deps]);
		const clientB = liveClient(projectB, "typescript", notifyB, [sub]);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set(`typescript:${normalizeMapKey(project)}`, clientA);
		state.clients.set(`typescript:${normalizeMapKey(projectB)}`, clientB);
		cleanups.push(() => {
			resetLSPService();
			resetWorkspaceDiagnosticsCacheSession();
		});
		try {
			await lookForOutOfBandChanges(project, "tool_result");
			notifyA.watchedFileChange.mockClear();
			notifyB.watchedFileChange.mockClear();
			write(file, "export const x = 2;\n");
			await lookForOutOfBandChanges(project, "tool_result");
			const told = (notify: ReturnType<typeof makeClientNotifyDouble>) =>
				notify.watchedFileChange.mock.calls.some(
					([target, type]) => target === file && type === 2,
				);
			expect(told(notifyA)).toBe(true);
			expect(told(notifyB)).toBe(true);
		} finally {
			await service.shutdown().catch(() => {});
		}
	}, 30_000);

	it("sends a change under one of a client's two registered subfolders when another client scans the parent", async () => {
		const projectB = path.join(env.tmpDir, "app-b");
		fs.mkdirSync(projectB, { recursive: true });
		const deps = path.join(env.tmpDir, "deps");
		const aDir = path.join(deps, "a");
		const bDir = path.join(deps, "b");
		const aliasA = path.join(env.tmpDir, "alias-a");
		const aliasB = path.join(env.tmpDir, "alias-b");
		fs.mkdirSync(aDir, { recursive: true });
		fs.mkdirSync(bDir, { recursive: true });
		fs.symlinkSync(aDir, aliasA);
		fs.symlinkSync(bDir, aliasB);
		const file = path.join(bDir, "x.ts");
		write(path.join(project, "src", "main.ts"), "export const m = 1;\n", true);
		write(path.join(projectB, "src", "main.ts"), "export const b = 1;\n", true);
		write(file, "export const x = 1;\n", true);
		resetLSPService();
		const service = new LSPService(undefined, projectB);
		installLspService(service);
		getLSPService();
		const notifyA = makeClientNotifyDouble();
		const notifyB = makeClientNotifyDouble();
		const clientA = liveClient(project, "typescript", notifyA, [
			aliasA,
			aliasB,
		]);
		const clientB = liveClient(projectB, "typescript", notifyB, [deps]);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set(`typescript:${normalizeMapKey(project)}`, clientA);
		state.clients.set(`typescript:${normalizeMapKey(projectB)}`, clientB);
		cleanups.push(() => {
			resetLSPService();
			resetWorkspaceDiagnosticsCacheSession();
		});
		try {
			await lookForOutOfBandChanges(projectB, "tool_result");
			notifyA.watchedFileChange.mockClear();
			notifyB.watchedFileChange.mockClear();
			write(file, "export const x = 2;\n");
			await lookForOutOfBandChanges(projectB, "tool_result");
			const aliasFile = path.join(aliasB, "x.ts");
			expect(
				notifyA.watchedFileChange.mock.calls.some(
					([target, type]) => target === aliasFile && type === 2,
				),
			).toBe(true);
			expect(
				notifyB.watchedFileChange.mock.calls.some(
					([target, type]) => target === file && type === 2,
				),
			).toBe(true);
			fs.rmSync(file);
			await lookForOutOfBandChanges(projectB, "tool_result");
			notifyA.announceReturned.mockClear();
			notifyB.announceReturned.mockClear();
			write(file, "export const x = 3;\n");
			await lookForOutOfBandChanges(projectB, "tool_result");
			expect(notifyA.announceReturned).toHaveBeenCalledWith([aliasFile]);
			expect(notifyB.announceReturned).toHaveBeenCalledWith([file]);
		} finally {
			await service.shutdown().catch(() => {});
		}
	}, 30_000);

	it("sends a deleted outside file and its return to every live client in its registered spelling", async () => {
		const projectC = path.join(env.tmpDir, "app-c");
		fs.mkdirSync(projectC, { recursive: true });
		const alias = path.join(env.tmpDir, "dep-alias");
		fs.symlinkSync(dep, alias);
		const file = path.join(dep, "src", "lib.ts");
		const aliasFile = path.join(alias, "src", "lib.ts");
		write(path.join(project, "src", "main.ts"), "export const m = 1;\n", true);
		write(path.join(dep, "src", "main.ts"), "export const d = 1;\n", true);
		write(file, "export const a = 1;\n", true);
		resetLSPService();
		const service = new LSPService(undefined, project);
		installLspService(service);
		getLSPService();
		const notifyA = makeClientNotifyDouble();
		const notifyB = makeClientNotifyDouble();
		const notifyC = makeClientNotifyDouble();
		const clientA = liveClient(project, "typescript", notifyA, [alias]);
		const clientB = liveClient(dep, "typescript", notifyB, [dep]);
		const clientC = liveClient(projectC, "typescript", notifyC, undefined);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set(`typescript:${normalizeMapKey(project)}`, clientA);
		state.clients.set(`typescript:${normalizeMapKey(dep)}`, clientB);
		state.clients.set(`typescript:${normalizeMapKey(projectC)}`, clientC);
		cleanups.push(() => {
			resetLSPService();
			resetWorkspaceDiagnosticsCacheSession();
		});
		try {
			await lookForOutOfBandChanges(project, "tool_result");
			notifyA.watchedFileChange.mockClear();
			notifyB.watchedFileChange.mockClear();
			notifyC.watchedFileChange.mockClear();
			fs.rmSync(file);
			await lookForOutOfBandChanges(project, "tool_result");
			const deleted = (
				notify: ReturnType<typeof makeClientNotifyDouble>,
				target: string,
			) =>
				notify.watchedFileChange.mock.calls.some(
					([pathArg, type]) => pathArg === target && type === 3,
				);
			expect(deleted(notifyA, aliasFile)).toBe(true);
			expect(deleted(notifyB, file)).toBe(true);
			expect(deleted(notifyC, file)).toBe(true);
			notifyA.announceReturned.mockClear();
			notifyB.announceReturned.mockClear();
			notifyC.announceReturned.mockClear();
			write(file, "export const a = 2;\n");
			await lookForOutOfBandChanges(project, "tool_result");
			expect(notifyA.announceReturned).toHaveBeenCalledWith([aliasFile]);
			expect(notifyB.announceReturned).toHaveBeenCalledWith([file]);
			expect(notifyC.announceReturned).toHaveBeenCalledWith([file]);
		} finally {
			await service.shutdown().catch(() => {});
		}
	}, 30_000);

	it("does not resolve a refused outside root when an ordinary event is delivered to another project", async () => {
		const projectB = path.join(env.tmpDir, "app-b");
		fs.mkdirSync(projectB, { recursive: true });
		const file = path.join(project, "src", "x.ts");
		write(file, "export const x = 1;\n", true);
		const parent = path.dirname(project);
		const refusedRoots = [parent, "//server/share/dep", "D:/"];
		resetLSPService();
		const service = new LSPService(undefined, project);
		installLspService(service);
		getLSPService();
		const notifyB = makeClientNotifyDouble();
		const clientB = liveClient(projectB, "typescript", notifyB, refusedRoots);
		const state = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		state.clients.set(`typescript:${normalizeMapKey(projectB)}`, clientB);
		cleanups.push(() => {
			resetLSPService();
			resetWorkspaceDiagnosticsCacheSession();
		});
		const realpaths = spyRealpathCalls();
		cleanups.push(realpaths.restore);
		try {
			service.notifyOutOfBandFileChanges([{ filePath: file, type: 2 }]);
			const touched = realpaths.calls.filter((call) => {
				const text = call.replace(/\\/g, "/");
				return (
					text === parent.replace(/\\/g, "/") ||
					text.includes("server/share") ||
					text === "D:/" ||
					text === "D:"
				);
			});
			expect(touched).toEqual([]);
			expect(notifyB.watchedFileChange).toHaveBeenCalledWith(file, 2);
		} finally {
			await service.shutdown().catch(() => {});
		}
	}, 30_000);

	it("does not resolve a refused outside root while syncing closed files", async () => {
		const main = path.join(project, "src", "main.ts");
		write(main, "export const m = 1;\n", true);
		const stat = fs.statSync(main);
		const service = new LSPService(undefined, project);
		const notify = makeClientNotifyDouble();
		const client = liveClient(project, "typescript", notify, [
			"//server/share/dep",
		]);
		const watcher = {
			...watcherFor(project, ["//server/share/dep"], 0),
			client: client as never,
		};
		const realpaths = spyRealpathCalls();
		cleanups.push(realpaths.restore);
		cleanups.push(() => {
			resetLSPService();
			resetWorkspaceDiagnosticsCacheSession();
		});
		try {
			await service.syncClosedFiles(
				normalizeMapKey(project),
				[
					{
						filePath: main,
						key: normalizeMapKey(main),
						size: stat.size,
						mtimeMs: stat.mtimeMs,
					},
				],
				[watcher as never],
			);
			expect(
				realpaths.calls.filter((call) => call.includes("server/share")),
			).toEqual([]);
		} finally {
			await service.shutdown().catch(() => {});
		}
	}, 30_000);

	it("keeps an admitted sibling folder when another project's parent registration would promote it", async () => {
		const monorepo = path.join(env.tmpDir, "monorepo");
		const projectA = path.join(monorepo, "pkg-a");
		const sibling = path.join(monorepo, "pkg-b");
		const otherBranch = path.join(monorepo, "other");
		const other = path.join(env.tmpDir, "other");
		write(path.join(projectA, "src", "main.ts"), "export const a = 1;\n", true);
		write(path.join(sibling, "src", "lib.ts"), "export const b = 1;\n", true);
		write(path.join(otherBranch, "secret.ts"), "export const s = 1;\n", true);
		fs.mkdirSync(other, { recursive: true });
		watchers = [
			watcherFor(projectA, [sibling], Date.now() - 60_000),
			watcherFor(other, [monorepo], Date.now() - 60_000),
		];
		await lookForOutOfBandChanges(projectA, "tool_result");
		const realReaddir = fsp.readdir;
		const listed: string[] = [];
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)) === normalizeMapKey(monorepo))
				listed.push(String(target));
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});
		write(path.join(sibling, "src", "lib.ts"), "export const b = 2;\n");
		write(path.join(otherBranch, "secret.ts"), "export const s = 2;\n");
		const seen = recordPublishes();
		await lookForOutOfBandChanges(projectA, "tool_result");
		expect(listed).toEqual([]);
		const outside = seen.filter(
			(change) => change.root === normalizeMapKey(sibling),
		);
		expect(outside).toHaveLength(1);
		expect(changeTypes(outside[0])).toEqual([
			["monorepo/pkg-b/src/lib.ts", "changed"],
		]);
		expect(
			seen.some((change) => change.root === normalizeMapKey(monorepo)),
		).toBe(false);
	}, 30_000);

	it("confirms a complete sibling look when another project's parent record is absent", async () => {
		const monorepo = path.join(env.tmpDir, "monorepo");
		const projectA = path.join(monorepo, "pkg-a");
		const sibling = path.join(monorepo, "pkg-b");
		const other = path.join(env.tmpDir, "other");
		write(path.join(projectA, ".git", "HEAD"), "ref: refs/heads/main\n", true);
		write(path.join(projectA, "src", "main.ts"), "export const a = 1;\n", true);
		write(path.join(sibling, "src", "lib.ts"), "export const b = 1;\n", true);
		fs.mkdirSync(other, { recursive: true });
		watchers = [
			watcherFor(projectA, [sibling], Date.now() - 60_000),
			watcherFor(other, [monorepo], Date.now() - 60_000),
		];
		const main = path.join(projectA, "src", "main.ts");
		const answer = await lookBeforeAnswer(projectA, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(answer.mayBeStale(main)).toBe(false);
		expect(answer.diskStamp).toBeDefined();
	}, 30_000);

	it("confirms a complete sibling look when another project's parent record is incomplete", async () => {
		const monorepo = path.join(env.tmpDir, "monorepo");
		const projectA = path.join(monorepo, "pkg-a");
		const sibling = path.join(monorepo, "pkg-b");
		const other = path.join(env.tmpDir, "other");
		write(path.join(projectA, ".git", "HEAD"), "ref: refs/heads/main\n", true);
		write(path.join(projectA, "src", "main.ts"), "export const a = 1;\n", true);
		write(path.join(sibling, "src", "lib.ts"), "export const b = 1;\n", true);
		fs.mkdirSync(other, { recursive: true });
		watchers = [
			watcherFor(projectA, [sibling], Date.now() - 60_000),
			watcherFor(other, [monorepo], Date.now() - 60_000),
		];
		denyListing(monorepo);
		await lookForOutOfBandChanges(other, "tool_result");
		const main = path.join(projectA, "src", "main.ts");
		const answer = await lookBeforeAnswer(projectA, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(answer.mayBeStale(main)).toBe(false);
		expect(answer.diskStamp).toBeDefined();
	}, 30_000);

	it("marks the project unconfirmed when its own incomplete sibling scan has a complete parent record", async () => {
		const monorepo = path.join(env.tmpDir, "monorepo");
		const projectA = path.join(monorepo, "pkg-a");
		const sibling = path.join(monorepo, "pkg-b");
		const other = path.join(env.tmpDir, "other");
		write(path.join(projectA, ".git", "HEAD"), "ref: refs/heads/main\n", true);
		write(path.join(projectA, "src", "main.ts"), "export const a = 1;\n", true);
		write(path.join(sibling, "src", "lib.ts"), "export const b = 1;\n", true);
		fs.mkdirSync(other, { recursive: true });
		watchers = [
			watcherFor(projectA, [sibling], Date.now() - 60_000),
			watcherFor(other, [monorepo], Date.now() - 60_000),
		];
		await lookForOutOfBandChanges(other, "tool_result");
		denyListing(sibling);
		const main = path.join(projectA, "src", "main.ts");
		const answer = await lookBeforeAnswer(projectA, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(answer.mayBeStale(main)).toBe(true);
		expect(answer.diskStamp).toBeUndefined();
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
		[
			"a node_modules folder name",
			"/work/node_modules/pkg",
			"matched by name as a node_modules or toolchain folder",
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

	// Recurrence: gopls's missing `vendor` read unconfirmed. Only a folder
	// that is not there holds nothing: one that cannot be resolved is not that.
	it("ignores a missing folder in the project, looks at a missing sibling as empty, refuses a link loop", () => {
		const env = setupTestEnvironment("pi-lens-outside-missing-");
		try {
			setProjectTrustState("trusted");
			const app = path.join(env.tmpDir, "app");
			fs.mkdirSync(app);
			fs.symlinkSync("loop", path.join(app, "loop"));
			const decide = (dir: string) => admitOutsideFolder(dir, app);
			const unresolved = { kind: "refuse", unconfirmed: true };
			expect(decide(path.join(app, "vendor"))).toEqual({ kind: "ignore" });
			expect(decide(path.join(app, "loop"))).toMatchObject(unresolved);
			expect(decide(path.join(env.tmpDir, "gone"))).toMatchObject({
				kind: "admit",
				missing: true,
			});
		} finally {
			resetProjectTrust();
			env.cleanup();
		}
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

	it("uses path-shape identity for temp and refuses when the home folder is unknown", () => {
		const win = bounds({
			projectRoot: "C:/work/app",
			homeDir: "C:/Users/jane",
			tempDir: "C:/Temp",
			dataDirs: ["C:/Users/jane/.pi-lens"],
			configDirs: ["C:/Users/jane/.config"],
		});
		expect(judgeOutsideFolderPath("c:/temp", win)).toEqual({
			kind: "refuse",
			reason: "a temp folder",
		});
		expect(judgeOutsideFolderPath("/etc", bounds({ homeDir: "" }))).toEqual({
			kind: "refuse",
			reason: "the home folder is unknown",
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

	it("builds a dot-segment outside wire path physically in syncClosedFiles", async () => {
		const workspace = path.join(env.tmpDir, "wire");
		const link = path.join(workspace, "link");
		const inner = path.join(workspace, "elsewhere", "inner");
		const depDir = path.join(workspace, "elsewhere", "dep");
		fs.mkdirSync(path.join(depDir, "src"), { recursive: true });
		if (process.platform !== "win32") {
			fs.mkdirSync(inner, { recursive: true });
			if (!fs.existsSync(link)) fs.symlinkSync(inner, link);
		}
		const file = path.join(depDir, "src", "lib.ts");
		write(file, "export const a = 1;\n", true);
		// Windows folds `..` lexically before reading a symlink, so link/../dep
		// names the missing workspace/dep there; keep a real dot-segment path
		// whose identity is depDir on every host and keep the symlink crossing
		// for the hosts whose kernel resolves it physically.
		const registered =
			process.platform === "win32"
				? `${toPosix(depDir)}/../dep`
				: `${toPosix(workspace)}/link/../dep`;
		const sent: Array<[string, number]> = [];
		const service = new LSPService(undefined, project);
		const notify = makeClientNotifyDouble();
		notify.watchedFileChange.mockImplementation(
			(wirePath: string, type: number) => {
				sent.push([wirePath, type]);
			},
		);
		const client = Object.create(null) as Record<string, unknown>;
		client.serverId = "wire-6637";
		client.root = normalizeMapKey(project);
		client.isAlive = () => true;
		client.isDocumentOpen = () => false;
		client.notify = notify;
		const watcher = {
			client,
			root: normalizeMapKey(project),
			launchedAt: 0,
			serves: () => true,
			wants: () => true,
			outsideRoots: [registered],
		};
		const stat = fs.statSync(file);
		try {
			const count = await service.syncClosedFiles(
				normalizeMapKey(depDir),
				[
					{
						filePath: file,
						key: `${normalizeMapKey(depDir)}/src/lib.ts`,
						size: stat.size,
						mtimeMs: stat.mtimeMs,
					},
				],
				[watcher as never],
			);
			expect(count).toBe(1);
			expect(sent).toEqual([[file, 2]]);
		} finally {
			await service.shutdown().catch(() => {});
			resetWorkspaceDiagnosticsCacheSession();
		}
	}, 30_000);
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

	it("keeps a symlink spelling from a drive-letter RelativePattern and carries a bad baseUri root", () => {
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
		expect(
			parsed.roots.map((root) => ({
				registeredDir: root.registeredDir,
				unreadable: root.unreadable,
			})),
		).toEqual([
			{ registeredDir: "C:/work/dep-link", unreadable: undefined },
			{ registeredDir: "file://%zz", unreadable: expect.any(String) },
		]);
		expect(unreadable).toHaveLength(1);
	});

	it("records the folder of a relative pattern its matcher declines and keeps the match-all fallback", () => {
		const unreadable: string[] = [];
		const parsed = readWatchRegistration(
			{
				watchers: [
					{
						globPattern: {
							baseUri: pathToFileURL(dep).href,
							pattern: "[ab].toml",
						},
					},
				],
			},
			project,
			(detail) => unreadable.push(detail),
		);
		expect(parsed.roots.map((root) => root.registeredDir)).toEqual([
			toPosix(dep),
		]);
		expect(parsed.matchers[0]?.("anything.txt")).toBe(true);
		expect(parsed.matchers[0]?.acceptsCreate).toBe(true);
		expect(unreadable).toHaveLength(1);
	});

	it("records an unconfirmed root for a malformed baseUri with a declined pattern", () => {
		const parsed = readWatchRegistration(
			{
				watchers: [
					{ globPattern: { baseUri: "file://%zz", pattern: "[ab].toml" } },
				],
			},
			project,
			() => {},
		);
		expect(parsed.roots).toHaveLength(1);
		expect(parsed.roots[0]?.unreadable).toBeDefined();
		expect(parsed.matchers[0]?.("anything.txt")).toBe(true);
	});

	it("walks the folder of a relative pattern its matcher declines", async () => {
		write(path.join(project, "src", "main.ts"), "export const m = 1;\n", true);
		write(path.join(dep, "src", "lib.ts"), "export const d = 1;\n", true);
		const parsed = readWatchRegistration(
			{
				watchers: [
					{
						globPattern: {
							baseUri: pathToFileURL(project).href,
							pattern: "../dep/[ab].toml",
						},
					},
				],
			},
			project,
			() => {},
		);
		expect(parsed.roots).toHaveLength(1);
		watchers = [
			watcherFor(
				project,
				parsed.roots.map((root) => root.registeredDir),
				Date.now() - 60_000,
			),
		];
		await lookForOutOfBandChanges(project, "tool_result");
		write(path.join(dep, "src", "lib.ts"), "export const d = 2;\n");
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		const outside = seen.filter(
			(change) => change.root === normalizeMapKey(dep),
		);
		expect(outside).toHaveLength(1);
		expect(changeTypes(outside[0])).toEqual([["dep/src/lib.ts", "changed"]]);
	}, 30_000);

	it("does not resolve network or settings folders before refusing them", async () => {
		const home = pinFixtureHome("6637-no-io");
		cleanups.push(home.restore);
		const configDir = path.join(home.home, ".config", "rust-analyzer");
		fs.mkdirSync(configDir, { recursive: true });
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		const configKey = normalizeMapKey(configDir);
		const realpaths = spyRealpathCalls();
		cleanups.push(realpaths.restore);
		const parsed = readWatchRegistration(
			{
				watchers: [
					{ globPattern: "//server/share/dep/**/*.rs" },
					{ globPattern: `${configDir}/**/*.rs` },
				],
			},
			project,
			() => {},
		);
		const touched = (calls: readonly string[]) =>
			calls.filter(
				(call) =>
					call.includes("server/share") ||
					call.replace(/\\/g, "/").startsWith(configKey),
			);
		expect(touched(realpaths.calls)).toEqual([]);
		watchers = [
			watcherFor(
				project,
				parsed.roots.map((root) => root.registeredDir),
				Date.now() - 60_000,
			),
		];
		await lookBeforeAnswer(project, [path.join(project, "src", "main.rs")], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(touched(realpaths.calls)).toEqual([]);
	}, 30_000);

	it("builds initiating bounds lazily for ignored, network, and untrusted folders", async () => {
		const home = pinFixtureHome("6637-lazy-bounds");
		cleanups.push(home.restore);
		const configDir = path.join(home.home, ".config");
		fs.mkdirSync(configDir, { recursive: true });
		write(path.join(project, "src", "main.ts"), "export const m = 1;\n", true);
		write(path.join(dep, "src", "lib.ts"), "export const d = 1;\n", true);
		const main = path.join(project, "src", "main.ts");
		const configDirText = toPosix(existingRealPath(configDir) ?? configDir);
		const depText = toPosix(existingRealPath(dep) ?? dep);
		const realpaths = spyRealpathCalls();
		cleanups.push(realpaths.restore);
		const realReaddir = fsp.readdir;
		const listedDirs: string[] = [];
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			listedDirs.push(toPosix(String(target)));
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});
		const under = (calls: readonly string[], dir: string) =>
			calls.filter((call) => {
				const text = toPosix(call);
				return text === dir || text.startsWith(`${dir}/`);
			});
		watchers = [watcherFor(project, [configDir], Date.now() - 60_000)];
		await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(under(realpaths.calls, configDirText)).toEqual([]);
		expect(under(listedDirs, configDirText)).toEqual([]);

		watchers = [
			watcherFor(project, ["//server/share/dep"], Date.now() - 60_000),
		];
		await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(
			realpaths.calls.filter((call) => call.includes("server/share")),
		).toEqual([]);
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		setProjectTrustState("untrusted");
		await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(under(realpaths.calls, depText)).toEqual([]);
		expect(under(listedDirs, depText)).toEqual([]);
	}, 30_000);

	it("keeps raw registration roots until admission resolves identity", () => {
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
		expect(parsed.roots.map((root) => root.registeredDir)).toEqual([
			"/work/app",
			"/work/app/src",
			"/work/dep",
		]);
	});

	it("keeps the registered root spelling for absolute and relative patterns", () => {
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
		).map((matcher) => matcher.registeredRoot);
		expect(roots).toEqual([
			vendor.split(path.sep).join("/"),
			`${base.split(path.sep).join("/")}/vendor`,
		]);
	});
});

describe("folder lifecycle outside the project (#6637)", () => {
	it("does not walk a nested client's folder the initiating project's own rule refuses", async () => {
		const projectA = path.join(env.tmpDir, "monorepo", "pkg-a");
		const nested = path.join(projectA, "sub");
		const inside = path.join(projectA, ".git");
		write(path.join(inside, "config"), "[core]\n", true);
		write(path.join(nested, "lib.ts"), "export const n = 1;\n", true);
		watchers = [
			watcherFor(projectA, [], Date.now() - 60_000),
			watcherFor(nested, [inside], Date.now() - 60_000),
		];
		const insideKey = normalizeMapKey(inside);
		const realReaddir = fsp.readdir;
		const walked: string[] = [];
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)).startsWith(insideKey))
				walked.push(String(target));
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});
		await lookForOutOfBandChanges(projectA, "tool_result");
		expect(walked).toEqual([]);
		const skipped = getDegradationSummary()
			.filter((entry) => entry.kind === "lsp-outside-root-look-skipped")
			.flatMap((entry) => entry.latestReasons);
		expect(skipped.some((entry) => entry.subject.endsWith("/.git"))).toBe(true);
	}, 30_000);

	it("reads a registered sibling package inside the initiating root in the own walk", async () => {
		const repo = path.join(env.tmpDir, "repo");
		const packageA = path.join(repo, "pkg-a");
		const packageB = path.join(repo, "pkg-b");
		const siblingFile = path.join(packageB, "src", "lib.ts");
		write(path.join(repo, "src", "root.ts"), "export const r = 1;\n", true);
		write(path.join(packageA, "src", "a.ts"), "export const a = 1;\n", true);
		write(siblingFile, "export const b = 1;\n", true);
		const watcher = watcherFor(packageA, [packageB], Date.now() - 60_000);
		watchers = [watcher];
		await lookForOutOfBandChanges(repo, "tool_result");
		const realReaddir = fsp.readdir;
		let siblingReads = 0;
		const siblingKey = normalizeMapKey(packageB);
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)) === siblingKey) siblingReads += 1;
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});
		write(siblingFile, "export const b = 2;\n");
		synced = [];
		syncedWatchers = [];
		await lookForOutOfBandChanges(repo, "tool_result");
		expect(siblingReads).toBe(1);
		expect(synced.map(normalizeMapKey)).toContain(normalizeMapKey(siblingFile));
		expect(
			syncedWatchers.some((recipients) => recipients.includes(watcher)),
		).toBe(true);
	}, 30_000);

	it("returns an outside watcher as unconfirmed when the root's walk is skipped", async () => {
		const home = pinFixtureHome("6637-outside-skipped-walk");
		cleanups.push(home.restore);
		watchers = [watcherFor(home.home, [dep], Date.now() - 60_000)];
		const report = await lookForOutOfBandChanges(home.home, "tool_result");
		expect(report.size).toBe(1);
	}, 30_000);

	it("sends a deleted folder's files as deleted and a returned one's as new, and stays confirmed", async () => {
		write(path.join(project, "src", "main.rs"), "fn main() {}\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		watchers = [watcherFor(project, [dep], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		const seen = recordPublishes();
		fs.rmSync(dep, { recursive: true, force: true });
		const gone = await lookBeforeAnswer(
			project,
			[path.join(project, "src", "main.rs")],
			{
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			},
		);
		expect(gone.mayBeStale(path.join(project, "src", "main.rs"))).toBe(false);

		write(path.join(dep, "src", "lib.rs"), "pub fn back() {}\n", true);
		await lookForOutOfBandChanges(project, "tool_result");
		await lookForOutOfBandChanges(project, "tool_result");
		expect(seen.map(changeTypes)).toEqual([
			[["dep/src/lib.rs", "deleted"]],
			[["dep/src/lib.rs", "created"]],
		]);
	}, 30_000);

	// Recurrence: a link's lost target read as an empty folder and confirmed.
	it("leaves the answer unconfirmed while a registered link has lost its target", async () => {
		const alias = path.join(env.tmpDir, "dep-alias");
		fs.symlinkSync(dep, alias, "junction");
		const main = path.join(project, "src", "main.rs");
		write(main, "fn main() {}\n", true);
		write(path.join(dep, "src", "lib.rs"), "pub fn old() {}\n", true);
		watchers = [watcherFor(project, [alias], Date.now() - 60_000)];
		await lookForOutOfBandChanges(project, "tool_result");
		fs.rmSync(dep, { recursive: true, force: true });
		const look = await lookBeforeAnswer(project, [main], {
			closedFileWatchers: () => watchers,
			livePrimaryClientRoots: () => [],
		});
		expect(look.mayBeStale(main)).toBe(true);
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
		expect(before.mayBeStale(path.join(project, "src", "main.rs"))).toBe(false);
		expect(before.diskStamp).toBeDefined();
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-outside-root-look-skipped")
				.map((entry) => entry.count),
		).toEqual([1]);
		setProjectTrustState("trusted");
		write(path.join(dep, "types.d.ts"), "declare const NEW: number;\n");
		const seen = recordPublishes();
		await lookForOutOfBandChanges(project, "tool_result");
		expect(changeTypes(seen[0])).toEqual([["dep/types.d.ts", "changed"]]);
	}, 30_000);
});

describe("outside look flights (#6637)", () => {
	it("runs one trailing outside look for a second root that joins after an edit", async () => {
		const projectB = path.join(env.tmpDir, "app-b");
		fs.mkdirSync(path.join(projectB, ".git"), { recursive: true });
		write(path.join(projectB, ".git", "HEAD"), "ref: refs/heads/main\n", true);
		write(path.join(project, "src", "main.ts"), "export const a = 1;\n", true);
		write(path.join(projectB, "src", "main.ts"), "export const b = 1;\n", true);
		const target = path.join(dep, "types.d.ts");
		write(target, "declare const OLD: number;\n", true);
		const a = watcherFor(project, [dep], Date.now() - 60_000);
		const b = watcherFor(projectB, [dep], Date.now() - 60_000);
		watchers = [a, b];
		await Promise.all([
			lookForOutOfBandChanges(project, "tool_result"),
			lookForOutOfBandChanges(projectB, "tool_result"),
		]);

		let releaseStat!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseStat = resolve;
		});
		let reachedStat!: () => void;
		const paused = new Promise<void>((resolve) => {
			reachedStat = resolve;
		});
		const realStat = fsp.stat;
		let pausedOnce = false;
		fsp.stat = (async (input: fs.PathLike, options?: unknown) => {
			// oxlint-disable-next-line typescript/no-explicit-any
			const result = await (realStat as any)(input, options);
			if (
				!pausedOnce &&
				normalizeMapKey(String(input)) === normalizeMapKey(target)
			) {
				pausedOnce = true;
				reachedStat();
				await gate;
			}
			return result;
		}) as typeof fsp.stat;
		cleanups.push(() => {
			fsp.stat = realStat;
		});

		const realpath = fs.realpathSync as typeof fs.realpathSync & {
			native: typeof fs.realpathSync;
		};
		const originalNative = realpath.native;
		let bResolved!: () => void;
		const bPlan = new Promise<void>((resolve) => {
			bResolved = resolve;
		});
		const depKey = normalizeMapKey(dep);
		let armed = false;
		realpath.native = ((input: fs.PathLike, options?: unknown) => {
			const result = (
				originalNative as unknown as (t: fs.PathLike, o?: unknown) => string
			)(input, options);
			if (armed && String(input).replace(/\\/g, "/") === depKey) bResolved();
			return result;
		}) as typeof fs.realpathSync;
		cleanups.push(() => {
			realpath.native = originalNative;
		});

		const seen = recordPublishes();
		const lookA = lookForOutOfBandChanges(project, "tool_result");
		await paused;
		write(target, "declare const NEW: number;\n");
		armed = true;
		const lookB = lookForOutOfBandChanges(projectB, "tool_result");
		await bPlan;
		releaseStat();
		await Promise.all([lookA, lookB]);
		const outside = seen.filter(
			(change) =>
				change.root === normalizeMapKey(dep) &&
				(change.pathChanges ?? []).some(
					(entry) =>
						normalizeMapKey(entry.filePath) === normalizeMapKey(target),
				),
		);
		expect(outside).toHaveLength(1);
	}, 30_000);
});

describe("outside folder serialization and answer snapshot (#6637)", () => {
	it("runs a joining caller's own watcher scope at the same outside folder", async () => {
		const projectB = path.join(env.tmpDir, "app-b");
		write(path.join(project, "src", "main.ts"), "export const a = 1;\n", true);
		write(path.join(projectB, "src", "main.ts"), "export const b = 1;\n", true);
		write(path.join(dep, "types.d.ts"), "declare const D: number;\n", true);
		write(path.join(dep, "src", "lib.ts"), "export const l = 1;\n", true);
		const a = {
			...watcherFor(project, [dep], Date.now() - 60_000),
			wants: (filePath: string) => filePath.endsWith(".ts"),
		};
		const b = {
			...watcherFor(projectB, [dep], Date.now() - 60_000),
			wants: (filePath: string) => filePath.endsWith(".tsx"),
		};
		watchers = [a];
		await lookForOutOfBandChanges(project, "tool_result");

		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached!: () => void;
		const paused = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const realStat = fsp.stat;
		let pausedOnce = false;
		const target = normalizeMapKey(path.join(dep, "types.d.ts"));
		fsp.stat = (async (input: fs.PathLike, options?: unknown) => {
			// oxlint-disable-next-line typescript/no-explicit-any
			const result = await (realStat as any)(input, options);
			if (!pausedOnce && normalizeMapKey(String(input)) === target) {
				pausedOnce = true;
				reached();
				await gate;
			}
			return result;
		}) as typeof fsp.stat;
		cleanups.push(() => {
			fsp.stat = realStat;
		});

		const seen = recordPublishes();
		const lookA = lookForOutOfBandChanges(project, "tool_result");
		await paused;
		const newFile = path.join(dep, "src", "new.tsx");
		write(newFile, "export const n = 1;\n");
		watchers = [a, b];
		const bPlan = spyRealpathWhen(dep);
		cleanups.push(bPlan.restore);
		bPlan.arm();
		const lookB = lookForOutOfBandChanges(projectB, "tool_result");
		await bPlan.reached;
		release();
		await Promise.all([lookA, lookB]);
		const created = seen
			.filter((change) => change.root === normalizeMapKey(dep))
			.flatMap((change) => change.pathChanges ?? []);
		expect(
			created.some(
				(entry) =>
					normalizeMapKey(entry.filePath) === normalizeMapKey(newFile) &&
					entry.type === "created",
			),
		).toBe(true);
	}, 30_000);

	it("charges a joining caller's own budget at the same outside folder", async () => {
		const projectB = path.join(env.tmpDir, "app-b");
		const big = path.join(env.tmpDir, "aaa-big");
		fs.mkdirSync(big, { recursive: true });
		for (let index = 0; index < 1022; index++)
			fs.mkdirSync(path.join(big, `d${index}`));
		write(path.join(project, "src", "main.ts"), "export const a = 1;\n", true);
		write(path.join(projectB, "src", "main.ts"), "export const b = 1;\n", true);
		write(path.join(dep, "src", "lib.ts"), "export const l = 1;\n", true);
		const a = watcherFor(project, [big, dep], Date.now() - 60_000);
		const b = watcherFor(projectB, [dep], Date.now() - 60_000);
		watchers = [a];

		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached!: () => void;
		const paused = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const realReaddir = fsp.readdir;
		let pausedOnce = false;
		const depKey = normalizeMapKey(dep);
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (!pausedOnce && normalizeMapKey(String(target)) === depKey) {
				pausedOnce = true;
				reached();
				await gate;
			}
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});

		const lookA = lookForOutOfBandChanges(project, "tool_result");
		await paused;
		watchers = [a, b];
		const bPlan = spyRealpathWhen(dep);
		cleanups.push(bPlan.restore);
		bPlan.arm();
		const lookB = lookForOutOfBandChanges(projectB, "tool_result");
		await bPlan.reached;
		release();
		const [reportA, reportB] = await Promise.all([lookA, lookB]);
		expect(reportA.size).toBe(1);
		expect(reportB.size).toBe(0);
	}, 60_000);

	it("runs the same watchers' second closure with its own look options", async () => {
		const monorepo = path.join(env.tmpDir, "monorepo");
		const projectA = path.join(monorepo, "pkg-a");
		const projectB = path.join(monorepo, "pkg-b");
		write(path.join(projectA, "src", "main.ts"), "export const a = 1;\n", true);
		write(path.join(projectB, "src", "main.ts"), "export const b = 1;\n", true);
		write(path.join(dep, "types.d.ts"), "declare const D: number;\n", true);
		const watcher = watcherFor(monorepo, [dep], Date.now() - 60_000);
		watchers = [watcher];

		const depKey = normalizeMapKey(dep);
		const realReaddir = fsp.readdir;
		let mode: "deny" | "gate" | "pass" = "deny";
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached!: () => void;
		const paused = new Promise<void>((resolve) => {
			reached = resolve;
		});
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)) === depKey) {
				if (mode === "deny")
					throw Object.assign(new Error("EACCES: permission denied"), {
						code: "EACCES",
					});
				if (mode === "gate") {
					mode = "pass";
					reached();
					await gate;
					throw Object.assign(new Error("EACCES: permission denied"), {
						code: "EACCES",
					});
				}
			}
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});

		try {
			await lookForOutOfBandChanges(projectA, "tool_result");
			mode = "gate";
			const seen = recordPublishes();
			const lookA = lookForOutOfBandChanges(
				projectA,
				"tool_result",
				undefined,
				{
					walk: "always",
					liveClients: () => [
						{ root: normalizeMapKey(projectA), spawnedAt: Date.now() },
					],
				},
			);
			await paused;
			const bPlan = spyRealpathWhen(dep);
			cleanups.push(bPlan.restore);
			bPlan.arm();
			const lookB = lookForOutOfBandChanges(
				projectB,
				"tool_result",
				undefined,
				{
					walk: "always",
					liveClients: () => [
						{
							root: normalizeMapKey(projectB),
							spawnedAt: Date.now() - 120_000,
						},
					],
				},
			);
			await bPlan.reached;
			release();
			await Promise.all([lookA, lookB]);
			const changed = seen
				.filter((change) => change.root === normalizeMapKey(dep))
				.flatMap((change) => change.pathChanges ?? []);
			expect(
				changed.some(
					(entry) =>
						normalizeMapKey(entry.filePath) ===
							normalizeMapKey(path.join(dep, "types.d.ts")) &&
						entry.type === "changed",
				),
			).toBe(true);
		} finally {
			release();
		}
	}, 30_000);

	it("runs queued looks one after another and continues after a failed pass", async () => {
		const projectB = path.join(env.tmpDir, "app-b");
		const projectC = path.join(env.tmpDir, "app-c");
		write(path.join(project, "src", "main.ts"), "export const a = 1;\n", true);
		write(path.join(projectB, "src", "main.ts"), "export const b = 1;\n", true);
		write(path.join(projectC, "src", "main.ts"), "export const c = 1;\n", true);
		write(path.join(dep, "base.ts"), "export const base = 1;\n", true);
		const a = watcherFor(project, [dep], Date.now() - 60_000);
		const b = watcherFor(projectB, [dep], Date.now() - 60_000);
		const c = watcherFor(projectC, [dep], Date.now() - 60_000);
		watchers = [a, b, c];
		let watcherCalls = 0;
		let bQueued!: () => void;
		const bReady = new Promise<void>((resolve) => {
			bQueued = resolve;
		});
		let cQueued!: () => void;
		const cReady = new Promise<void>((resolve) => {
			cQueued = resolve;
		});
		let syncCalls = 0;
		resetLSPService();
		installLspService(
			makeLspServiceDouble({
				closedFileWatchers: () => {
					watcherCalls += 1;
					if (watcherCalls === 4) bQueued();
					if (watcherCalls === 6) cQueued();
					return watchers;
				},
				syncClosedFiles: async (
					_root: string,
					files: ReadonlyArray<{ filePath: string }>,
				) => {
					syncCalls += 1;
					if (syncCalls === 1) throw new Error("outside sync failed");
					return files.length;
				},
				sendGoneDocuments: () => {},
				liveClients: () => [],
				livePrimaryClientRoots: () => [],
			}),
		);
		getLSPService();
		const depKey = normalizeMapKey(dep);
		const realReaddir = fsp.readdir;
		let depListings = 0;
		let cStarted = false;
		let reachedA!: () => void;
		const aPaused = new Promise<void>((resolve) => {
			reachedA = resolve;
		});
		let releaseA!: () => void;
		const gateA = new Promise<void>((resolve) => {
			releaseA = resolve;
		});
		let reachedB!: () => void;
		const bPaused = new Promise<void>((resolve) => {
			reachedB = resolve;
		});
		let releaseB!: () => void;
		const gateB = new Promise<void>((resolve) => {
			releaseB = resolve;
		});
		cleanups.push(() => releaseA());
		cleanups.push(() => releaseB());
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)) === depKey) {
				depListings += 1;
				if (depListings === 1) {
					reachedA();
					await gateA;
				} else if (depListings === 2) {
					reachedB();
					await gateB;
				} else if (depListings === 3) {
					cStarted = true;
				}
			}
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});

		const lookA = lookForOutOfBandChanges(project, "tool_result");
		const aFailed = expect(lookA).rejects.toThrow("outside sync failed");
		await aPaused;
		const lookB = lookForOutOfBandChanges(projectB, "tool_result");
		await bReady;
		releaseA();
		await aFailed;
		await bPaused;
		const lookC = lookForOutOfBandChanges(projectC, "tool_result");
		await cReady;
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(cStarted).toBe(false);
		expect(depListings).toBe(2);
		releaseB();
		await expect(lookB).resolves.toBeDefined();
		await expect(lookC).resolves.toBeDefined();
	}, 30_000);

	it("skips an aborted queued caller without blocking the next look", async () => {
		const projectB = path.join(env.tmpDir, "app-b");
		const projectC = path.join(env.tmpDir, "app-c");
		write(path.join(project, "src", "main.ts"), "export const a = 1;\n", true);
		write(path.join(projectB, "src", "main.ts"), "export const b = 1;\n", true);
		write(path.join(projectC, "src", "main.ts"), "export const c = 1;\n", true);
		write(path.join(dep, "base.ts"), "export const base = 1;\n", true);
		const a = {
			...watcherFor(project, [dep], Date.now() - 60_000),
			wants: (filePath: string) => filePath.endsWith("base.ts"),
		};
		const b = {
			...watcherFor(projectB, [dep], Date.now() - 60_000),
			wants: (filePath: string) => filePath.endsWith(".aborted"),
		};
		const c = {
			...watcherFor(projectC, [dep], Date.now() - 60_000),
			wants: (filePath: string) => filePath.endsWith(".mjs"),
		};
		watchers = [a];
		await lookForOutOfBandChanges(project, "tool_result");

		const depKey = normalizeMapKey(dep);
		const realReaddir = fsp.readdir;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached!: () => void;
		const paused = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let pausedOnce = false;
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (!pausedOnce && normalizeMapKey(String(target)) === depKey) {
				pausedOnce = true;
				reached();
				await gate;
			}
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});

		try {
			const seen = recordPublishes();
			const lookA = lookForOutOfBandChanges(project, "tool_result");
			await paused;
			write(path.join(dep, "x.aborted"), "export const x = 1;\n");
			write(path.join(dep, "new.mjs"), "export const n = 1;\n");
			watchers = [a, b, c];
			const bPlan = spyRealpathWhen(dep);
			cleanups.push(bPlan.restore);
			bPlan.arm();
			const controller = new AbortController();
			const lookB = lookForOutOfBandChanges(
				projectB,
				"tool_result",
				undefined,
				{ walk: "always", signal: controller.signal },
			);
			await bPlan.reached;
			controller.abort();
			await lookB;
			watchers = [a, c];
			const cPlan = spyRealpathWhen(dep);
			cleanups.push(cPlan.restore);
			cPlan.arm();
			const lookC = lookForOutOfBandChanges(
				projectC,
				"tool_result",
				undefined,
				{
					walk: "always",
				},
			);
			await cPlan.reached;
			release();
			await Promise.all([lookA, lookC]);
			await lookForOutOfBandChanges(projectB, "tool_result");
			const changed = seen
				.filter((change) => change.root === normalizeMapKey(dep))
				.flatMap((change) => change.pathChanges ?? []);
			expect(
				changed.some(
					(entry) =>
						normalizeMapKey(entry.filePath) ===
						normalizeMapKey(path.join(dep, "x.aborted")),
				),
			).toBe(false);
			expect(
				changed.some(
					(entry) =>
						normalizeMapKey(entry.filePath) ===
						normalizeMapKey(path.join(dep, "new.mjs")),
				),
			).toBe(true);
		} finally {
			release();
		}
	}, 30_000);

	it("reads the answer's watcher list after the look when a client is replaced", async () => {
		const main = path.join(project, "src", "main.ts");
		write(main, "export const m = 1;\n", true);
		const loop = path.join(env.tmpDir, "loop-outside");
		fs.symlinkSync("loop-outside", loop);
		const clientA = watcherFor(project, [], 1);
		const clientA2 = watcherFor(project, [loop], 2);
		watchers = [clientA];
		await lookForOutOfBandChanges(project, "tool_result");
		write(path.join(project, "package-lock.json"), "{}\n");

		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached!: () => void;
		const publishStarted = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let holding = true;
		cleanups.push(
			subscribeDiskChange(
				"t6671-c-holds-install",
				async (change) => {
					if (
						holding &&
						change.root === normalizeMapKey(project) &&
						change.sources.includes("install")
					) {
						holding = false;
						reached();
						await gate;
					}
				},
				["out-of-band"],
			),
		);
		cleanups.push(() => release());
		try {
			const answer = lookBeforeAnswer(project, [main], {
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			});
			await publishStarted;
			const join = lookForOutOfBandChanges(project, "tool_result");
			watchers = [clientA2];
			release();
			const [evidence] = await Promise.all([answer, join]);
			expect(evidence.mayBeStale(main)).toBe(true);
			expect(evidence.diskStamp).toBeUndefined();
		} finally {
			release();
		}
	}, 30_000);
});

// Recurrence (#6896 review): a folder the project's config named, and pi-lens
// could not watch, left every answer unconfirmed.
describe("a folder only the config names (#6637)", () => {
	const main = () => path.join(project, "src", "main.rs");
	const config = (registeredDir: string) => ({
		registeredDir,
		configOnly: true,
	});
	const watch = (...roots: OutsideRootInput[]) => {
		write(main(), "fn main() {}\n", true);
		watchers = [watcherFor(project, roots, Date.now() - 60_000)];
	};
	const stale = async () =>
		(
			await lookBeforeAnswer(project, [main()], {
				closedFileWatchers: () => watchers,
				livePrimaryClientRoots: () => [],
			})
		).mayBeStale(main());
	/** A folder past the 1,024-folder limit; its name sorts before `dep`. */
	const tooLarge = (name = "big") => {
		const dir = path.join(env.tmpDir, name);
		for (let i = 0; i < 1030; i++)
			fs.mkdirSync(path.join(dir, `d${i}`), { recursive: true });
		return dir;
	};
	const skips = () =>
		getDegradationSummary()
			.filter((entry) => entry.kind.startsWith("lsp-outside-root-look-"))
			.flatMap((entry) => entry.latestReasons.map((row) => row.reason));

	it("keeps a server's folder confirmed and watched beside one over the limit", async () => {
		write(path.join(dep, "lib.rs"), "pub fn old() {}\n", true);
		watch(dep, config(tooLarge()));
		expect(await stale()).toBe(false);
		write(path.join(dep, "lib.rs"), "pub fn newer() {}\n");
		const seen = recordPublishes();
		expect(await stale()).toBe(false);
		expect(seen.map(changeTypes)).toEqual([[["dep/lib.rs", "changed"]]]);
	}, 30_000);

	it("does not walk it again once it was over the limit", async () => {
		const big = tooLarge();
		watch(config(big));
		expect(await stale()).toBe(false);
		const realReaddir = fsp.readdir;
		let reads = 0;
		fsp.readdir = (async (target: fs.PathLike, options?: unknown) => {
			if (normalizeMapKey(String(target)).startsWith(normalizeMapKey(big)))
				reads += 1;
			// oxlint-disable-next-line typescript/no-explicit-any
			return (realReaddir as any)(target, options);
		}) as typeof fsp.readdir;
		cleanups.push(() => {
			fsp.readdir = realReaddir;
		});
		expect(await stale()).toBe(false);
		expect(reads).toBe(0);
		expect(skips()).toEqual([
			expect.stringContaining("only the project's config names it"),
		]);
	}, 30_000);

	it.each([
		["under the same spelling", false],
		["through a link", true],
	])(
		"keeps the server's rule when both name it %s",
		async (_label, link) => {
			const big = tooLarge();
			const other = link ? path.join(env.tmpDir, "big-alias") : big;
			if (link) fs.symlinkSync(big, other);
			watch(big, config(other));
			expect(await stale()).toBe(true);
		},
		30_000,
	);

	it("does not walk a server's folder as part of an over-limit parent", async () => {
		const big = tooLarge();
		const child = path.join(big, "child");
		write(path.join(child, "lib.rs"), "pub fn old() {}\n", true);
		watch(child, config(big));
		expect(await stale()).toBe(false);
		write(path.join(child, "lib.rs"), "pub fn newer() {}\n");
		const seen = recordPublishes();
		expect(await stale()).toBe(false);
		expect(seen.map(changeTypes)).toEqual([[["big/child/lib.rs", "changed"]]]);
	}, 30_000);

	it("stays confirmed past the eight-folder limit and on an unresolvable path", async () => {
		const loop = path.join(env.tmpDir, "loop");
		fs.symlinkSync("loop", loop);
		const dirs = Array.from({ length: 9 }, (_, i) =>
			path.join(env.tmpDir, `dep${i}`),
		);
		for (const dir of dirs) write(path.join(dir, "lib.rs"), "\n", true);
		watch(config(loop), ...dirs.map(config));
		expect(await stale()).toBe(false);
		expect(skips().join("\n")).toContain("more than 8 outside folders");
		expect(skips().join("\n")).toContain("the path cannot be resolved");
	}, 30_000);

	// Recurrence: the lookup below a plain file threw and ended the whole look.
	it("stays confirmed for a config folder named below a plain file", async () => {
		const file = path.join(env.tmpDir, "plain");
		write(file, "text\n", true);
		watch(config(path.join(file, "child")), config(path.join(file, "a", "b")));
		expect(await stale()).toBe(false);
		expect(skips()).toEqual([]);
	}, 30_000);

	it("records an unread config once per file and reason, in words for a file", async () => {
		const file = path.join(project, "pyproject.toml");
		watch(
			{ ...config(file), unreadable: "first form" },
			{ ...config(file), unreadable: "second form" },
		);
		expect(await stale()).toBe(false);
		expect(await stale()).toBe(false);
		expect(skips()).toHaveLength(2);
		for (const reason of skips()) {
			expect(reason).toMatch(/^config file .*pyproject\.toml was not read/);
		}
	}, 30_000);

	it("sends a folder that appears as new, once, and as deleted when it goes", async () => {
		const later = path.join(env.tmpDir, "later");
		watch(config(later));
		expect(await stale()).toBe(false);
		write(path.join(later, "lib.rs"), "pub fn x() {}\n", true);
		const seen = recordPublishes();
		expect(await stale()).toBe(false);
		expect(await stale()).toBe(false);
		expect(synced.map(normalizeMapKey)).toContain(
			normalizeMapKey(path.join(later, "lib.rs")),
		);
		fs.rmSync(later, { recursive: true, force: true });
		expect(await stale()).toBe(false);
		expect(seen.map(changeTypes)).toEqual([
			[["later/lib.rs", "created"]],
			[["later/lib.rs", "deleted"]],
		]);
		expect(skips()).toEqual([]);
	}, 30_000);

	it("does not count a missing folder that follows eight real ones", async () => {
		const dirs = Array.from({ length: 8 }, (_, i) =>
			path.join(env.tmpDir, `dep${i}`),
		);
		for (const dir of dirs) write(path.join(dir, "lib.rs"), "\n", true);
		watch(...dirs, path.join(env.tmpDir, "absent"));
		expect(await stale()).toBe(false);
	}, 30_000);

	// Another client's config folder holds the one this client's server names.
	it("does not report a server's client for another's over-limit parent", async () => {
		const big = tooLarge();
		const child = path.join(big, "child");
		write(path.join(child, "lib.rs"), "pub fn old() {}\n", true);
		watch(child);
		watchers.push(watcherFor(project, [config(big)], Date.now() - 30_000));
		expect(await stale()).toBe(false);
	}, 30_000);

	it("does not count a missing folder toward the eight", async () => {
		write(path.join(dep, "lib.rs"), "pub fn old() {}\n", true);
		const missing = Array.from({ length: 8 }, (_, i) =>
			path.join(env.tmpDir, `absent${i}`),
		);
		watch(...missing, dep);
		expect(await stale()).toBe(false);
		write(path.join(dep, "lib.rs"), "pub fn newer() {}\n");
		const seen = recordPublishes();
		expect(await stale()).toBe(false);
		expect(seen.map(changeTypes)).toEqual([[["dep/lib.rs", "changed"]]]);
	}, 30_000);
});
