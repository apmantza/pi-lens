/**
 * #6637: vendored source folders are looked at on every walk, after the
 * project's own files and with a budget of their own. A skipped vendored look
 * must never read as a clean look, and losing or recovering the vendored part
 * must not turn unchanged files into `deleted` or `created` events.
 *
 * State cells here are the out-of-band half of the round-2 state table:
 * own files under/over cap × vendored files under/over budget × an unreadable
 * folder, plus the registration lifecycle. The real-server transcripts live in
 * the PR body; these drive the real look and real publisher over real files.
 */
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type DiskChange,
	subscribeDiskChange,
} from "../../clients/disk-changes.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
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
	lookBeforeAnswer,
	lookForOutOfBandChanges,
} from "../../clients/out-of-band-changes.js";
import {
	isVendoredSourceDirName,
	isVendoredSourcePath,
	isVendorPath,
	normalizeMapKey,
} from "../../clients/path-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { installLspService } from "../support/lsp-service-seam.js";
import { setupTestEnvironment } from "./test-utils.js";

type Watcher = ReturnType<LSPService["closedFileWatchers"]>[number] & {
	/** Round-1 registration root kept so this test is red on the old head. */
	registrationRoots?: readonly string[];
};

let root: string;
let env: { tmpDir: string; cleanup: () => void };
const cleanups: Array<() => void> = [];
let watchers: Watcher[] = [];
let synced: string[] = [];
const previousInterval = process.env.PI_LENS_DECLARATION_LOOK_MS;

function at(file: string): string {
	return path.join(root, file);
}

function write(file: string, text: string): void {
	const target = at(file);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, text);
}

function watcherFor(
	projectRoot: string,
	registrationRoots: readonly string[] = [],
): Watcher {
	return {
		client: undefined as never,
		root: normalizeMapKey(projectRoot),
		launchedAt: 0,
		serves: () => true,
		wants: () => true,
		registrationRoots,
	};
}

function recordPublishes(): DiskChange[] {
	const seen: DiskChange[] = [];
	cleanups.push(
		subscribeDiskChange(
			"t6637-r2-observes-publish",
			(change) => {
				if (normalizeMapKey(change.root) === normalizeMapKey(root))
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
				[path.relative(root, entry.filePath), entry.type] as [string, string],
		)
		.sort((left, right) => left[0].localeCompare(right[0]));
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
				return 0;
			},
			sendGoneDocuments: () => {},
			liveClients: () => [],
			livePrimaryClientRoots: () => [],
		}),
	);
	// The look reads the live singleton through `peekLSPService`.
	getLSPService();
}

beforeEach(async () => {
	env = setupTestEnvironment("pi-lens-6637-r2-");
	root = env.tmpDir;
	watchers = [];
	synced = [];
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
	resetLSPService();
	env.cleanup();
});

describe("vendored source folder classification (#6637)", () => {
	it("keeps isVendorPath's answer while the four source names are one list", () => {
		for (const name of ["vendor", "vendors", "third_party", "third-party"]) {
			expect(isVendoredSourceDirName(name)).toBe(true);
			expect(isVendoredSourcePath(`/p/${name}/a.ts`)).toBe(true);
			expect(isVendorPath(`/p/${name}/a.ts`)).toBe(true);
		}
		for (const name of [
			"node_modules",
			".venv",
			"site-packages",
			"bower_components",
		]) {
			expect(isVendoredSourceDirName(name)).toBe(false);
			expect(isVendoredSourcePath(`/p/${name}/a.ts`)).toBe(false);
			expect(isVendorPath(`/p/${name}/a.ts`)).toBe(true);
		}
	});
});

describe("a look into vendored source folders (#6637)", () => {
	it("reads vendored manifests and declarations at any depth and skips other exclusions", async () => {
		write("src/own.d.ts", "declare const OWN: number;\n");
		write("vendor/Cargo.toml", 'name = "dep"\nversion = "0.1.0"\n');
		write("vendor/go.mod", "module dep\n\ngo 1.21\n");
		write("vendor/types.d.ts", "declare const OLD: number;\n");
		write("vendor/src/lib.rs", "pub fn old() {}\n");
		write("vendor/sub/vendors/nested.pyi", "old: int\n");
		write("nested/third_party/pkg/types.pyi", "old: int\n");
		write("node_modules/pkg/types.d.ts", "declare const IGNORED: number;\n");
		write("target/types.d.ts", "declare const TARGET: number;\n");
		write(
			"vendor/node_modules/pkg/types.d.ts",
			"declare const VENDOR_IGNORED: number;\n",
		);
		await lookForOutOfBandChanges(root, "tool_result");

		write("vendor/Cargo.toml", 'name = "dep"\nversion = "0.2.0"\n');
		write("vendor/go.mod", "module dep\n\ngo 1.22\n");
		write("vendor/types.d.ts", "declare const NEW: number;\n");
		write("vendor/sub/vendors/nested.pyi", "new: str\n");
		write("nested/third_party/pkg/types.pyi", "new: str\n");
		write("node_modules/pkg/types.d.ts", "declare const IGNORED: string;\n");
		write("target/types.d.ts", "declare const TARGET: string;\n");
		write(
			"vendor/node_modules/pkg/types.d.ts",
			"declare const VENDOR_IGNORED: string;\n",
		);
		const seen = recordPublishes();
		await lookForOutOfBandChanges(root, "tool_result");

		expect(changeTypes(seen[0])).toEqual([
			["nested/third_party/pkg/types.pyi", "changed"],
			["vendor/Cargo.toml", "changed"],
			["vendor/go.mod", "changed"],
			["vendor/sub/vendors/nested.pyi", "changed"],
			["vendor/types.d.ts", "changed"],
		]);
	}, 30_000);

	it("keeps own events and its confirmed answer when the vendored budget is exceeded", async () => {
		write("src/own.d.ts", "declare const OWN: number;\n");
		write("src/own.ts", "export const own = 1;\n");
		write("vendor/Cargo.toml", 'name = "dep"\n');
		write("vendor/types.d.ts", "declare const OLD: number;\n");
		watchers = [watcherFor(root)];
		await lookForOutOfBandChanges(root, "tool_result");

		// 5,001 extra regular files under vendor takes the vendored walk past
		// its 5,000-file budget; own files stay comfortably under their caps.
		const cap = at("vendor/cap");
		for (let dir = 0; dir < 50; dir++) {
			const folder = path.join(cap, `d${dir}`);
			fs.mkdirSync(folder, { recursive: true });
			for (let file = 0; file < 100; file++)
				fs.writeFileSync(path.join(folder, `f${file}.rs`), "");
		}
		fs.writeFileSync(path.join(cap, "d0", "extra.rs"), "");
		write("src/own.d.ts", "declare const OWN: string;\n");
		write("src/own.ts", "export const own = 2;\n");
		write("vendor/types.d.ts", "declare const NEW: number;\n");
		resetDegradationLedger();
		synced = [];
		const seen = recordPublishes();
		await lookForOutOfBandChanges(root, "tool_result");

		expect(changeTypes(seen[0])).toEqual([["src/own.d.ts", "changed"]]);
		expect(synced).toContain(at("src/own.ts"));
		expect(synced.some((file) => file.startsWith(at("vendor")))).toBe(false);
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-vendored-look-capped")
				.map((entry) => entry.count),
		).toEqual([1]);
		const evidence = await lookBeforeAnswer(
			root,
			[at("src/own.d.ts"), at("vendor/types.d.ts")],
			{
				closedFileWatchers: () => [watcherFor(root)],
				livePrimaryClientRoots: () => [],
			},
		);
		expect(evidence.mayBeStale(at("src/own.d.ts"))).toBe(false);
		expect(evidence.mayBeStale(at("vendor/types.d.ts"))).toBe(true);
		expect(evidence.diskStamp).toBeDefined();

		// Still over budget: another own edit still publishes and the bounded
		// record stays one per root.
		write("src/own.d.ts", "declare const OWN: boolean;\n");
		const seenAgain = recordPublishes();
		await lookForOutOfBandChanges(root, "tool_result");
		expect(changeTypes(seenAgain[0])).toEqual([["src/own.d.ts", "changed"]]);
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-vendored-look-capped")
				.map((entry) => entry.count),
		).toEqual([1]);

		// Back under budget: the unchanged manifest is not created, and the file
		// edited while over budget is reported as changed, not created.
		fs.rmSync(cap, { recursive: true, force: true });
		const recovered = recordPublishes();
		await lookForOutOfBandChanges(root, "tool_result");
		expect(changeTypes(recovered[0])).toEqual([
			["vendor/types.d.ts", "changed"],
		]);
	}, 60_000);

	it("keeps the vendored baseline when a vendored folder cannot be read", async () => {
		write("src/own.d.ts", "declare const OWN: number;\n");
		write("vendor/Cargo.toml", 'name = "dep"\n');
		write("vendor/types.d.ts", "declare const OLD: number;\n");
		watchers = [watcherFor(root)];
		await lookForOutOfBandChanges(root, "tool_result");

		denyListing(at("vendor"));
		write("src/own.d.ts", "declare const OWN: string;\n");
		resetDegradationLedger();
		const seen = recordPublishes();
		await lookForOutOfBandChanges(root, "tool_result");
		expect(changeTypes(seen[0])).toEqual([["src/own.d.ts", "changed"]]);
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-declaration-walk-unreadable")
				.map((entry) => entry.count),
		).toEqual([1]);

		for (const cleanup of cleanups.splice(0)) cleanup();
		write("vendor/types.d.ts", "declare const NEW: number;\n");
		const recovered = recordPublishes();
		await lookForOutOfBandChanges(root, "tool_result");
		expect(changeTypes(recovered[0])).toEqual([
			["vendor/types.d.ts", "changed"],
		]);
	}, 30_000);

	it("does not emit deleted or created events when a watch registration drops", async () => {
		write("vendor/Cargo.toml", 'name = "dep"\n');
		write("vendor/types.d.ts", "declare const OLD: number;\n");
		watchers = [watcherFor(root, [at("vendor")])];
		await lookForOutOfBandChanges(root, "tool_result");

		watchers = [];
		const seen = recordPublishes();
		await lookForOutOfBandChanges(root, "tool_result");
		expect(seen).toEqual([]);
	}, 30_000);

	// lane: POSIX lane that is not root; win32 has no mode bits.
	it("marks vendored files unconfirmed when a vendored folder is sealed", async (ctx) => {
		if (process.platform === "win32" || process.getuid?.() === 0)
			ctx.skip("chmod 000 leaves the folder readable here");
		write("src/own.d.ts", "declare const OWN: number;\n");
		write("vendor/types.d.ts", "declare const OLD: number;\n");
		await lookForOutOfBandChanges(root, "tool_result");
		fs.chmodSync(at("vendor"), 0o000);
		try {
			const evidence = await lookBeforeAnswer(
				root,
				[at("vendor/types.d.ts"), at("src/own.d.ts")],
				{
					closedFileWatchers: () => [watcherFor(root)],
					livePrimaryClientRoots: () => [],
				},
			);
			expect(evidence.mayBeStale(at("vendor/types.d.ts"))).toBe(true);
			expect(evidence.mayBeStale(at("src/own.d.ts"))).toBe(false);
		} finally {
			fs.chmodSync(at("vendor"), 0o755);
		}
	}, 30_000);

	it("establishes the baseline without Created when the first readable look follows an over-budget look", async () => {
		write("vendor/Cargo.toml", 'name = "dep"\n');
		write("vendor/types.d.ts", "declare const OLD: number;\n");
		const cap = at("vendor/cap");
		for (let dir = 0; dir < 50; dir++) {
			const folder = path.join(cap, `d${dir}`);
			fs.mkdirSync(folder, { recursive: true });
			for (let file = 0; file < 100; file++)
				fs.writeFileSync(path.join(folder, `f${file}.rs`), "");
		}
		// Over budget on the very first look: no vendor baseline is recorded.
		await lookForOutOfBandChanges(root, "tool_result");
		fs.rmSync(cap, { recursive: true, force: true });
		const seen = recordPublishes();
		await lookForOutOfBandChanges(root, "tool_result");
		expect(seen).toEqual([]);
		write("vendor/types.d.ts", "declare const NEW: number;\n");
		const recovered = recordPublishes();
		await lookForOutOfBandChanges(root, "tool_result");
		expect(changeTypes(recovered[0])).toEqual([
			["vendor/types.d.ts", "changed"],
		]);
	}, 30_000);

	it("keeps the vendored baseline when the own walk is over its cap", async () => {
		write("src/own.d.ts", "declare const OWN: number;\n");
		write("vendor/types.d.ts", "declare const OLD: number;\n");
		watchers = [watcherFor(root)];
		await lookForOutOfBandChanges(root, "tool_result");

		const dirs = at("many");
		for (let index = 0; index < 4100; index++)
			fs.mkdirSync(path.join(dirs, `d${index}`), { recursive: true });
		write("vendor/types.d.ts", "declare const NEW: number;\n");
		resetDegradationLedger();
		const seen = recordPublishes();
		await lookForOutOfBandChanges(root, "tool_result");
		expect(seen).toEqual([]);
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-declaration-look-capped")
				.map((entry) => entry.count),
		).toEqual([1]);

		fs.rmSync(dirs, { recursive: true, force: true });
		const recovered = recordPublishes();
		await lookForOutOfBandChanges(root, "tool_result");
		expect(changeTypes(recovered[0])).toEqual([
			["vendor/types.d.ts", "changed"],
		]);
	}, 60_000);
});
