/**
 * #6547: a stored clean answer is replayed while the project's disk stamp is
 * the one it was computed from. Each row is a change that can turn a file's
 * answer wrong without touching the file or a direct import of it.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../../clients/latency-logger.js";
import { createWorkspaceDiagnosticsCacheContext } from "../../clients/lsp/workspace-diagnostics-cache.js";
import { resetWorkspaceDiagnosticsCacheSession } from "../../clients/lsp/workspace-diagnostics-session.js";
import {
	type ProjectDiskStamp,
	readProjectDiskStamp,
} from "../../clients/project-disk-stamp.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "./test-utils.js";

const PREFIX = "pi-lens-6547-stamp-";
const at = (file: string) => path.join(root, file);
let root: string;

function write(file: string, text: string): void {
	fs.mkdirSync(path.dirname(at(file)), { recursive: true });
	fs.writeFileSync(at(file), text);
}

/** The files of the generated rows below, written before the first look. */
const listed: string[] = [];

const digest = async (cwd = root) => (await readProjectDiskStamp(cwd))?.digest;

beforeEach(() => {
	root = setupTestEnvironment(PREFIX).tmpDir;
	for (const file of [
		".git/HEAD",
		"packages/app/main.ts",
		"packages/lib/dep.ts",
		"packages/lib/dist/index.d.ts",
		"tsconfig.json",
		"node_modules/.package-lock.json",
		".venv/pyvenv.cfg",
		".venv/lib/python3.12/site-packages/a.py",
		"Cargo.toml",
	])
		write(file, "one");
	// A whole second, which the "put back" row can restore exactly.
	fs.utimesSync(at("packages/lib/dep.ts"), 1_000, 1_000);
	resetDegradationLedger();
});
afterEach(() => vi.unstubAllEnvs());
afterEach(() => cleanupTestEnvironmentsDrained(PREFIX));

describe("the project disk stamp (#6547)", () => {
	it.each<[string, () => void]>([
		["a deleted file", () => fs.unlinkSync(at("packages/lib/dep.ts"))],
		[
			"a renamed file",
			() => fs.renameSync(at("packages/lib/dep.ts"), at("packages/lib/d.ts")),
		],
		["a new file", () => write("packages/app/dep.js", "")],
		["a changed tsconfig.json", () => write("tsconfig.json", "three")],
		["changed build output", () => write("packages/lib/dist/index.d.ts", "2")],
		["an npm install", () => write("node_modules/.package-lock.json", "2")],
		[
			"a pip install",
			() => write(".venv/lib/python3.12/site-packages/b/__init__.py", ""),
		],
		[
			"an edit of equal size with its old mtime put back",
			() => {
				write("packages/lib/dep.ts", "two");
				fs.utimesSync(at("packages/lib/dep.ts"), 1_000, 1_000);
			},
		],
		// Generated or hand-written files in a folder the scanners skip as noise.
		...[
			"node_modules/.gen/client/index.d.ts",
			"node_modules/.pnpm/@prisma+client@6/node_modules/.prisma/client/index.d.ts",
			".nuxt/types/imports.d.ts",
			".svelte-kit/types/index.d.ts",
			"coverage/helper.ts",
			"packages/lib/target/dep.ts",
			"packages/lib/venv/dep.ts",
			".nobody-knows-this-one/dep.ts",
		].map((file): [string, () => void] => {
			listed.push(file);
			return [`changed ${file}`, () => write(file, "2")];
		}),
	])("changes on %s, seen from one package", async (_change, apply) => {
		for (const file of listed) write(file, "one");
		const cwd = at("packages/app");
		const before = await digest(cwd);
		expect(before).toBeDefined();
		expect(await digest(cwd)).toBe(before);
		// Past one tick of the file clock, so the change gets a ctime of its own.
		const { ctimeMs } = fs.statSync(at("packages/lib/dep.ts"));
		do write(".git/tick", "");
		while (fs.statSync(at(".git/tick")).ctimeMs <= ctimeMs);
		apply();

		expect(await digest(cwd)).not.toBe(before);
	});

	// The control for the rows above. A check writes these itself, so a stamp
	// that counted them would never replay an answer; the last three are residuals.
	it.each([
		".git/index",
		".pi-lens/x.json",
		".ruff_cache/x",
		"node_modules/.vite/x.js",
		"node_modules/.bin/x",
		"target/debug/build/x/out/gen.rs",
		"node_modules/pkg/index.d.ts",
		"node_modules/.pnpm/pkg@1/node_modules/pkg/index.d.ts",
		"../outside.d.ts",
	])("does not change on %s", async (file) => {
		write(file, "one");
		const before = await digest();
		expect(before).toBeDefined();
		write(file, "changed");
		expect(await digest()).toBe(before);
	});

	// Fail closed: half a tree must not vouch for a whole one.
	// lane: every POSIX lane that is not root; win32 has no mode bits.
	it("is unknown, with one record, over a folder it cannot list", async (ctx) => {
		if (process.platform === "win32" || process.getuid?.() === 0)
			ctx.skip("chmod 000 leaves the folder readable here");
		fs.chmodSync(at("packages/lib"), 0o000);
		try {
			expect(await digest()).toBeUndefined();
			expect(await digest()).toBeUndefined();
		} finally {
			fs.chmodSync(at("packages/lib"), 0o755);
		}
		expect(
			getDegradationSummary().filter(
				(entry) => entry.kind === "lsp-project-stamp-unknown",
			),
		).toHaveLength(1);
	});

	it("walks a link to a parent folder once", async () => {
		fs.symlinkSync(root, at("packages/app/up"), "junction");
		expect(await digest()).toBeDefined();
	});

	it("is unknown for the home folder", async () => {
		for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, root);
		expect(await digest()).toBeUndefined();
	});

	it("is unknown past its directory cap", async () => {
		for (let i = 0; i <= 16_384; i++) fs.mkdirSync(at(`d${i}`));
		expect(await digest()).toBeUndefined();
	}, 30_000);
});

describe("the freshness rule on the stamp (#6547)", () => {
	const lookup = (
		recorded: ProjectDiskStamp | undefined,
		current: ProjectDiskStamp | undefined,
		file = at("packages/app/main.ts"),
	) => {
		const { mtimeMs } = fs.statSync(file);
		resetWorkspaceDiagnosticsCacheSession();
		const writer = createWorkspaceDiagnosticsCacheContext(root, recorded);
		writer.record(file, "all|", [], mtimeMs);
		writer.persist();
		const reader = createWorkspaceDiagnosticsCacheContext(root, current);
		const hit = reader.lookup(file, "all|") !== undefined;
		reader.persist();
		return hit;
	};
	const stamp = (digestNow: string, under = root) => ({
		root: under,
		digest: digestNow,
	});

	it.each([
		["replays under the same stamp", "now", "now", true],
		["refuses under another stamp", "then", "now", false],
		["refuses an entry from before stamps", undefined, "now", false],
		["refuses while the stamp is unknown", "now", undefined, false],
		["refuses two unknown stamps", undefined, undefined, false],
	])("%s", (_name, recorded, current, served) => {
		expect(
			lookup(
				recorded === undefined ? undefined : stamp(recorded),
				current === undefined ? undefined : stamp(current),
			),
		).toBe(served);
	});

	// A neighbour of such a file can change with the stamp unchanged.
	it.each([
		[
			"outside the tree the stamp covers",
			"packages/app/main.ts",
			"packages/lib",
		],
		["in a folder the walk leaves out", ".pi/extensions/main.ts", ""],
		["in a package", "node_modules/pkg/main.ts", ""],
	])("refuses a file %s", (_name, file, under) => {
		write(file, "one");
		const now = stamp("now", at(under));
		expect(lookup(now, now, at(file))).toBe(false);
	});

	it("counts the entries it drops in the cache's session row", async () => {
		vi.stubEnv("PI_LENS_TEST_MODE", "0");
		lookup(stamp("then"), stamp("now"));
		await flushLatencyLog();
		const { rows } = readNdjsonRows<{
			phase?: string;
			filePath?: string;
			metadata?: { projectChanged?: number };
		}>(getLatencyLogPath());
		expect(
			rows
				.filter(
					(row) =>
						row.phase === "lsp_workspace_diagnostics_cache_expiry" &&
						row.filePath?.includes(path.basename(root)),
				)
				.map((row) => row.metadata?.projectChanged),
		).toEqual([1]);
	});
});
