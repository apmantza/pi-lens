/**
 * Turn-boundary freshness gate for cached inline blockers (#1631).
 *
 * The live defect: a blocker recorded on a consumer file F re-served at every turn
 * end for the rest of the session after the CAUSE was fixed in a dependency G —
 * because every existing invalidation path keys on F alone. Two shapes:
 *   Case A — G was re-dispatched clean, F never re-verified.
 *   Case B — G was edited out-of-band (bash), never dispatched at all.
 * In both, F is untouched, so no same-path event fires and the stale verdict replays.
 *
 * The fix (fix direction 1 + 2 of #1631) is a READ-time freshness sweep before the
 * cached blocker is re-served: stat F and its forward imports; if any drifted since
 * the verdict, DEMOTE the entry (#1419 demote-not-drop) to a
 * `[stale — re-run to confirm]` advisory instead of re-asserting it at full authority.
 *
 * Red-first: every behavioral test here FAILS on the pre-fix code, where the sweep
 * does not exist / does not demote and the turn-end re-serves the blocker unchanged.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	extractForwardImportPaths,
	sweepInlineBlockerFreshness,
} from "../../clients/blocker-freshness.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";

const tempDirs: string[] = [];

function makeDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetDegradationLedger();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * Record a blocker on `consumer` then push `dep`'s mtime into the future so it is
 * strictly newer than the verdict's recordedAtMs baseline, regardless of filesystem
 * timestamp granularity. This simulates the dependency changing after the verdict —
 * the exact out-of-band / cross-file shape of #1631.
 */
function driftIntoFuture(filePath: string): void {
	const future = new Date(Date.now() + 60_000);
	fs.utimesSync(filePath, future, future);
}

function pushIntoPast(filePath: string): void {
	const past = new Date(Date.now() - 60_000);
	fs.utimesSync(filePath, past, past);
}

describe("blocker freshness — forward-import resolution (#1631)", () => {
	it("resolves a relative ESM import to the in-project dependency file", async () => {
		const dir = makeDir("pi-lens-fresh-resolve-");
		const consumer = path.join(dir, "consumer.test.ts");
		const dep = path.join(dir, "dep.ts");
		fs.writeFileSync(dep, "export const x = 1;\n");
		fs.writeFileSync(
			consumer,
			'import { x } from "./dep.js";\nexport const y = x;\n',
		);

		const imports = await extractForwardImportPaths(dir, consumer);
		expect(imports.map((p) => path.resolve(p))).toContain(path.resolve(dep));
	});

	// #4438: the import query also captures `import("x")` and `require("x")`.
	// The JavaScript grammar shares the TypeScript query, and one pattern a
	// grammar lacks fails the whole query, so a JS file proves the widened
	// query still compiles there: its static import must still resolve.
	it("resolves static, dynamic and require imports of a JavaScript file", async () => {
		const dir = makeDir("pi-lens-fresh-dynamic-");
		for (const name of ["stat", "dyn", "req"]) {
			fs.writeFileSync(path.join(dir, `${name}.js`), "export const x = 1;\n");
		}
		const consumer = path.join(dir, "consumer.js");
		fs.writeFileSync(
			consumer,
			'import { x } from "./stat.js";\nconst r = require("./req.js");\nexport const f = () => import("./dyn.js");\n',
		);

		const imports = await extractForwardImportPaths(dir, consumer);
		expect(imports.map((p) => path.basename(p)).sort()).toEqual([
			"dyn.js",
			"req.js",
			"stat.js",
		]);
	});

	it("returns empty for a file with no tree-sitter language", async () => {
		const dir = makeDir("pi-lens-fresh-nolang-");
		const file = path.join(dir, "notes.unknownext");
		fs.writeFileSync(file, "not code\n");
		expect(await extractForwardImportPaths(dir, file)).toEqual([]);
	});

	/**
	 * #2424 disclosed behavior change. This sweep resolves its language through
	 * `resolveTreeSitterLanguage`, which before #2424 answered only the twelve
	 * grammars `tree-sitter-shared.ts` hand-listed. `.java` was not one of them,
	 * so a Java blocker's forward imports were ALWAYS `[]` and only the blocker
	 * file's own drift could demote it — even though the java grammar, its
	 * `IMPORT_QUERIES` entry and `resolveJava` in import-resolvers.ts all
	 * shipped. Projecting the map from the registry's grammar column reconnects
	 * them, so cross-file demotion now works for the widened languages
	 * (.java/.kt/.kts/.swift/.dart/.lua/.zig/.ml/.mli/.ex/.exs/.sh/.bash).
	 *
	 * Red on pre-#2424 `clients/`: `expected [] to contain '<dir>/app/Helper.java'`.
	 */
	it("resolves a .java blocker's forward imports (#2424 ext->grammar widening)", async () => {
		const dir = makeDir("pi-lens-fresh-java-");
		fs.mkdirSync(path.join(dir, "app"));
		const dep = path.join(dir, "app", "Helper.java");
		fs.writeFileSync(dep, "package app;\nclass Helper { }\n");
		const consumer = path.join(dir, "Main.java");
		fs.writeFileSync(
			consumer,
			"import app.Helper;\nclass Main { Helper h; }\n",
		);

		const imports = await extractForwardImportPaths(dir, consumer);
		expect(imports.map((p) => path.resolve(p))).toContain(path.resolve(dep));
	});
});

describe("blocker freshness sweep — drift demotion (#1631)", () => {
	it("Case B: demotes a blocker whose dependency drifted out-of-band", async () => {
		// The strongest live shape: the dependency was edited out-of-band (bash), so
		// it was never dispatched and no same-path invalidation could ever fire.
		const dir = makeDir("pi-lens-fresh-caseb-");
		const consumer = path.join(dir, "git-env.test.ts");
		const dep = path.join(dir, "worktree.ts");
		fs.writeFileSync(dep, "export const other = 1;\n");
		fs.writeFileSync(
			consumer,
			'import { gitEnv } from "./worktree.js";\nexport const t = gitEnv;\n',
		);

		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(
			consumer,
			"🔴 L1 No exported member 'gitEnv' on './worktree.js'",
			1,
			["lsp"],
		);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);

		// The out-of-band fix lands in the dependency after the verdict.
		driftIntoFuture(dep);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.revalidated).toBe(1);
		expect(counts.kept).toBe(0);

		const entry = runtime.blockers.getInlineBlockersSnapshot()[0];
		expect(entry?.stale).toBe(true);
	});

	it("Case A: demotes a blocker whose dependency was re-dispatched clean", async () => {
		// Same outcome when the dependency change came through a normal edit: the gate
		// keys on disk mtime vs the verdict baseline, not on HOW the dependency changed.
		const dir = makeDir("pi-lens-fresh-casea-");
		const consumer = path.join(dir, "project-path.test.ts");
		const dep = path.join(dir, "project-router.ts");
		fs.writeFileSync(dep, "export const a = 1;\n");
		fs.writeFileSync(
			consumer,
			'import { projectPathFromUrl } from "./project-router.js";\nexport const p = projectPathFromUrl;\n',
		);

		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(
			consumer,
			"🔴 L1 No exported member 'projectPathFromUrl'",
			1,
			["lsp"],
		);

		// The edit-tool fix rewrites the dependency (content + mtime advance).
		fs.writeFileSync(
			dep,
			"export const a = 1;\nexport const projectPathFromUrl = () => '';\n",
		);
		driftIntoFuture(dep);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.revalidated).toBe(1);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(true);
	});

	it("keeps a blocker whose file and imports did not drift", async () => {
		const dir = makeDir("pi-lens-fresh-keep-");
		const consumer = path.join(dir, "consumer.ts");
		const dep = path.join(dir, "dep.ts");
		fs.writeFileSync(dep, "export const x = 1;\n");
		fs.writeFileSync(
			consumer,
			'import { x } from "./dep.js";\nexport const y = x;\n',
		);

		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(consumer, "🔴 real blocker", 1, [
			"lsp",
		]);
		// Pin the dependency firmly in the past so it cannot read as drifted.
		pushIntoPast(dep);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.kept).toBe(1);
		expect(counts.revalidated).toBe(0);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);
	});

	it("demotes when the blocker's own file drifted out-of-band", async () => {
		const dir = makeDir("pi-lens-fresh-self-");
		const consumer = path.join(dir, "consumer.ts");
		fs.writeFileSync(consumer, "export const y = 1;\n");

		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(consumer, "🔴 blocker", 1, ["lsp"]);
		driftIntoFuture(consumer);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.revalidated).toBe(1);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(true);
	});

	it("counts an already-stale entry once and does not reprocess it", async () => {
		const dir = makeDir("pi-lens-fresh-already-");
		const consumer = path.join(dir, "consumer.ts");
		const dep = path.join(dir, "dep.ts");
		fs.writeFileSync(dep, "export const x = 1;\n");
		fs.writeFileSync(
			consumer,
			'import { x } from "./dep.js";\nexport const y = x;\n',
		);

		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(consumer, "🔴 blocker", 1, ["lsp"]);
		driftIntoFuture(dep);

		const first = await sweepInlineBlockerFreshness(runtime, dir);
		expect(first.revalidated).toBe(1);
		expect(first.alreadyStale).toBe(0);

		// Second turn: the entry is already stale; it must not be revalidated again.
		const second = await sweepInlineBlockerFreshness(runtime, dir);
		expect(second.revalidated).toBe(0);
		expect(second.alreadyStale).toBe(1);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(true);
	});

	it("a re-record of the blocker resets the stale flag and baseline", async () => {
		const dir = makeDir("pi-lens-fresh-rerecord-");
		const consumer = path.join(dir, "consumer.ts");
		const dep = path.join(dir, "dep.ts");
		fs.writeFileSync(dep, "export const x = 1;\n");
		fs.writeFileSync(
			consumer,
			'import { x } from "./dep.js";\nexport const y = x;\n',
		);

		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(consumer, "🔴 blocker", 1, ["lsp"]);
		driftIntoFuture(dep);
		await sweepInlineBlockerFreshness(runtime, dir);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(true);

		// A fresh dispatch re-records the blocker (new verdict, new baseline) and the
		// dependency is pinned back in the past — the entry is authoritative again.
		runtime.blockers.recordInlineBlockers(consumer, "🔴 blocker v2", 2, [
			"lsp",
		]);
		pushIntoPast(dep);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.kept).toBe(1);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);
	});

	it("leaves an unstamped (legacy) record untouched", async () => {
		const dir = makeDir("pi-lens-fresh-legacy-");
		const consumer = path.join(dir, "consumer.ts");
		fs.writeFileSync(consumer, "export const y = 1;\n");

		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(consumer, "🔴 blocker", 1, ["lsp"]);
		driftIntoFuture(consumer);
		// Strip the timestamp baseline to model a pre-fix/legacy record.
		const key = path.resolve(consumer);
		const map = (
			runtime.blockers as unknown as {
				_pendingInlineBlockers: {
					get(p: string): { recordedAtMs?: number } | undefined;
					set(p: string, v: unknown): void;
				};
			}
		)._pendingInlineBlockers;
		const existing = map.get(key);
		expect(existing).toBeDefined();
		map.set(key, { ...existing, recordedAtMs: undefined });

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.kept).toBe(1);
		expect(counts.revalidated).toBe(0);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);
	});

	// #1631 review F2: on Windows a file's mtime can LEAD the `Date.now()` baseline
	// by a measurable margin (reviewer measurement: up to ~11.4ms across 200 writes),
	// not just sub-millisecond rounding. A +1ms tolerance falsely demoted a blocker
	// with zero real drift; +50ms must absorb that lead without absorbing an actual
	// edit gap.
	it("does not demote for a small mtime lead within host-clock skew tolerance (#1631 review F2)", async () => {
		const dir = makeDir("pi-lens-fresh-skew-");
		const consumer = path.join(dir, "consumer.ts");
		const dep = path.join(dir, "dep.ts");
		fs.writeFileSync(dep, "export const x = 1;\n");
		fs.writeFileSync(
			consumer,
			'import { x } from "./dep.js";\nexport const y = x;\n',
		);

		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(consumer, "🔴 blocker", 1, ["lsp"]);
		const recordedAtMs =
			runtime.blockers.getInlineBlockersSnapshot()[0]?.recordedAtMs;
		expect(recordedAtMs).toBeDefined();

		// Simulate the host-clock skew directly rather than depending on real OS
		// timing: the dependency's mtime leads the verdict baseline by 10ms — beyond
		// the old +1ms tolerance, comfortably inside the measured Windows skew.
		const skewed = new Date((recordedAtMs as number) + 10);
		fs.utimesSync(dep, skewed, skewed);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.kept).toBe(1);
		expect(counts.revalidated).toBe(0);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);
	});

	// #1631 review F4: an inline blocker whose recorded `sources` are NOT (all)
	// `"lsp"` — an ast-grep secret, a CVE, any non-language-server verdict — must
	// not demote on import drift. Its truth doesn't depend on what the file imports.
	it("does not demote a non-LSP-sourced blocker on dependency drift (#1631 review F4)", async () => {
		const dir = makeDir("pi-lens-fresh-nonlsp-");
		const consumer = path.join(dir, "consumer.ts");
		const dep = path.join(dir, "dep.ts");
		fs.writeFileSync(dep, "export const x = 1;\n");
		fs.writeFileSync(
			consumer,
			'import { x } from "./dep.js";\nexport const y = x;\n',
		);

		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(consumer, "🔴 hardcoded secret", 1, [
			"ast-grep",
		]);
		driftIntoFuture(dep);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.kept).toBe(1);
		expect(counts.revalidated).toBe(0);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);
	});

	// A blocker with MIXED sources (some lsp, some not) is provenance the sweep
	// cannot fully vouch for either — same fail-closed shape as
	// `retireInlineBlockerOnConfirmedClean`'s coverage gate.
	it("does not demote a mixed-sources blocker on dependency drift (#1631 review F4)", async () => {
		const dir = makeDir("pi-lens-fresh-mixed-");
		const consumer = path.join(dir, "consumer.ts");
		const dep = path.join(dir, "dep.ts");
		fs.writeFileSync(dep, "export const x = 1;\n");
		fs.writeFileSync(
			consumer,
			'import { x } from "./dep.js";\nexport const y = x;\n',
		);

		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(consumer, "🔴 mixed blocker", 1, [
			"lsp",
			"ast-grep",
		]);
		driftIntoFuture(dep);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.kept).toBe(1);
		expect(counts.revalidated).toBe(0);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);
	});
});

// #1561 remainder: the self axis. #1631 review F4 correctly excluded a non-LSP
// record from IMPORT drift, but excluded it from its OWN file's drift with it —
// and no other path could clear such a record, because
// `retireInlineBlockerOnConfirmedClean` needs `coveredSources` to cover
// `"tree-sitter"` and `coveredSourcesForCheck` can only ever name registered LSP
// servers. Live shape: a `ts-incomplete-assertion` blocker re-served every turn
// for a whole session against a file proven clean by grep, LSP, and a passing test.
/**
 * #2982: the self axis. #1631 review F4 excluded a non-`"lsp"` record from the
 * sweep entirely, reasoning that an ast-grep secret match does not stop being
 * true because a file it IMPORTS changed. True of the import axis, and it
 * discarded the self axis with it: a tree-sitter verdict about a file's own
 * syntax is invalidated by that file's own bytes changing, and nothing else
 * could clear such a record.
 *
 * Demotion here is CONTENT-confirmed (mtime moving is not evidence a byte
 * moved) and RE-ARMING (bytes that come back un-demote it), which is why it
 * carries `"self-drift"` rather than `"dependency-drift"`. The re-arm covers
 * the healing shape only; a rewrite that never returns to the recorded bytes is
 * capped by `SELF_DRIFT_MAX_DELIVERIES` at the turn end (#4990).
 */
describe("blocker freshness sweep — self-drift on non-LSP provenance", () => {
	/**
	 * Record a verdict AND attach its content baseline, which is what production
	 * does across two steps: `recordInlineBlockers` synchronously in the dispatch
	 * handler with the pipeline's already-read content baseline. A test that skips
	 * that evidence is testing the no-baseline path, not the demotion path.
	 */
	function recordWithBaseline(
		runtime: RuntimeCoordinator,
		filePath: string,
		summary: string,
		sources: string[],
	): void {
		runtime.blockers.recordInlineBlockers(
			filePath,
			summary,
			1,
			sources,
			undefined,
			{
				size: fs.statSync(filePath).size,
				sha256: createHash("sha256")
					.update(fs.readFileSync(filePath))
					.digest("hex"),
			},
		);
	}

	/** Record the verdict against `before`, then land a real byte change. */
	function recordThenEdit(
		runtime: RuntimeCoordinator,
		filePath: string,
		summary: string,
		sources: string[],
		before: string,
		after: string,
	): void {
		fs.writeFileSync(filePath, before);
		recordWithBaseline(runtime, filePath, summary, sources);
		fs.writeFileSync(filePath, after);
		driftIntoFuture(filePath);
	}

	it("demotes a tree-sitter blocker when its own file changed", async () => {
		const dir = makeDir("pi-lens-fresh-selfts-");
		const target = path.join(dir, "consult.test.ts");
		const runtime = new RuntimeCoordinator();
		recordThenEdit(
			runtime,
			target,
			"🔴 L153: Incomplete assertion",
			["tree-sitter"],
			"expect(foo).toBe;\n",
			"expect(foo).toBe(true);\n",
		);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.revalidated).toBe(1);
		const entry = runtime.blockers.getInlineBlockersSnapshot()[0];
		expect(entry?.stale).toBe(true);
		expect(entry?.staleReason).toBe("self-drift");
	});

	it("demotes an ast-grep blocker when its own file changed", async () => {
		const dir = makeDir("pi-lens-fresh-selfsg-");
		const target = path.join(dir, "consumer.ts");
		const runtime = new RuntimeCoordinator();
		recordThenEdit(
			runtime,
			target,
			"🔴 hardcoded secret",
			["ast-grep"],
			"const token = 'aaa';\n",
			"const token = process.env.TOKEN;\n",
		);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.revalidated).toBe(1);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(true);
	});

	it('demotes an "unknown"-tagged blocker when its own file changed', async () => {
		const dir = makeDir("pi-lens-fresh-selfunk-");
		const target = path.join(dir, "consumer.ts");
		const runtime = new RuntimeCoordinator();
		recordThenEdit(
			runtime,
			target,
			"🔴 untagged blocker",
			["unknown"],
			"export const y = 1;\n",
			"export const y = 1234567;\n",
		);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.revalidated).toBe(1);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(true);
	});

	// #2982 review round 2, the blocking finding of that round. A same-length
	// edit is the common shape, not an exotic one: a renamed identifier of equal
	// length, a flipped comparison operator, a changed digit. The size tier
	// cannot separate it from a `touch`, so the hash tier has to.
	it("demotes on a same-LENGTH content change (one character swapped)", async () => {
		const dir = makeDir("pi-lens-fresh-samesize-");
		const target = path.join(dir, "config.ts");
		const runtime = new RuntimeCoordinator();
		recordThenEdit(
			runtime,
			target,
			"🔴 L1 incomplete assertion",
			["tree-sitter"],
			"const limit = 10;\n",
			"const limit = 99;\n",
		);
		const before = fs.statSync(target).size;
		expect(before).toBe(18);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.revalidated).toBe(1);
		expect(counts.selfUnverifiable).toBe(0);
		const entry = runtime.blockers.getInlineBlockersSnapshot()[0];
		expect(entry?.stale).toBe(true);
		expect(entry?.staleReason).toBe("self-drift");
	});

	// #2982 review, the blocking finding. mtime moving is not a byte moving. A
	// `touch`, a checkout restoring identical bytes, or a no-op formatter pass
	// must not walk a finding out of the authoritative channel.
	it("does NOT demote when mtime moved but the content did not", async () => {
		const dir = makeDir("pi-lens-fresh-selftouch-");
		const target = path.join(dir, "config.ts");
		fs.writeFileSync(target, "const token = 'aaa';\n");

		const runtime = new RuntimeCoordinator();
		recordWithBaseline(runtime, target, "🔴 hardcoded secret", ["ast-grep"]);
		// `touch`: mtime forward, every byte where it was.
		driftIntoFuture(target);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.revalidated).toBe(0);
		expect(counts.kept).toBe(1);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);
	});

	// The re-arm. This is what lets the axis skip the #1950 cap: a record that
	// heals on its own needs no bounded-noise retirement.
	it("heals a self-drift demotion when the content comes back", async () => {
		const dir = makeDir("pi-lens-fresh-selfheal-");
		const target = path.join(dir, "consumer.ts");
		const runtime = new RuntimeCoordinator();
		recordThenEdit(
			runtime,
			target,
			"🔴 hardcoded secret",
			["ast-grep"],
			"const token = 'aaa';\n",
			"const token = process.env.TOKEN;\n",
		);

		const first = await sweepInlineBlockerFreshness(runtime, dir);
		expect(first.revalidated).toBe(1);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(true);

		// The edit is reverted: the bytes are the recorded ones again.
		fs.writeFileSync(target, "const token = 'aaa';\n");
		driftIntoFuture(target);

		const second = await sweepInlineBlockerFreshness(runtime, dir);
		expect(second.selfHealed).toBe(1);
		const entry = runtime.blockers.getInlineBlockersSnapshot()[0];
		expect(entry?.stale).toBe(false);
		expect(entry?.staleReason).toBeUndefined();
	});

	// No size baseline means the tier cannot decide, so the record's state is
	// left exactly as it is rather than demoted on the mtime signal alone.
	it("leaves a record whose content tier cannot decide untouched", async () => {
		const dir = makeDir("pi-lens-fresh-selfunver-");
		const target = path.join(dir, "consumer.ts");
		fs.writeFileSync(target, "export const y = 1;\n");

		const runtime = new RuntimeCoordinator();
		// No pipeline content baseline: the record has no tier to compare against.
		runtime.blockers.recordInlineBlockers(target, "🔴 blocker", 1, [
			"ast-grep",
		]);
		fs.writeFileSync(target, "export const y = 987654321;\n");
		driftIntoFuture(target);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.selfUnverifiable).toBe(1);
		expect(counts.revalidated).toBe(0);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);
		expect(getDegradationSummary()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "self-drift-unverifiable",
					latestReasons: [
						expect.objectContaining({
							subject: `inline-blocker:${path.relative(dir, target)}#missing-baseline`,
						}),
					],
				}),
			]),
		);
	});

	// #3504 makes every hashed record read its file, not only all-LSP ones, so
	// the per-sweep byte budget is now spent by non-LSP records too. A record
	// past it must stay exactly as it is (unverifiable), never demoted and
	// never confirmed, whatever its bytes.
	it("leaves a same-size non-LSP record past the sweep's hash budget untouched (#3504)", async () => {
		const dir = makeDir("pi-lens-fresh-budget-");
		const runtime = new RuntimeCoordinator();
		// Five 2 MiB files, the pipeline's largest baseline, against the 8 MiB
		// budget: the first four are hashed, the fifth is past it.
		const bytes = "a".repeat(2 * 1024 * 1024);
		const targets = Array.from({ length: 5 }, (_, i) =>
			path.join(dir, `consumer-${i}.ts`),
		);
		for (const target of targets) {
			fs.writeFileSync(target, bytes);
			recordWithBaseline(runtime, target, `🔴 ${target}`, ["ast-grep"]);
			// A same-size rewrite: only the hash could see it.
			fs.writeFileSync(target, `b${bytes.slice(1)}`);
		}

		const counts = await sweepInlineBlockerFreshness(runtime, dir, {
			resolveForwardImports: () => [],
		});
		expect(counts).toMatchObject({
			revalidated: 4,
			selfUnverifiable: 1,
			hashBudgetExhausted: 1,
		});
		const stale = runtime.blockers
			.getInlineBlockersSnapshot()
			.filter((entry) => entry.stale)
			.map((entry) => path.basename(entry.filePath));
		expect(stale).toHaveLength(4);
		expect(stale).not.toContain(path.basename(targets[4]!));
		expect(getDegradationSummary()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "self-drift-hash-budget-exhausted" }),
			]),
		);
	});

	// Recurrence (#5550 r1, B2): the sweep runs `detectSelfDrift` as
	// `bounded((signal) => detectSelfDrift({... signal}))`, and replacing that
	// `signal` with `undefined` left every test green: the abandoned run's own
	// stat and hash-read bounds then ran on, reading the whole file for a
	// verdict nobody takes. The host's `stat` is the one double (it is the
	// pending request); Esc lands while it is pending and the outer bound
	// fires. The abandoned run's inner stat bound must then have given up, so
	// the answer, once it arrives, starts no hash read.
	it("hands the abandoned self-drift run the bound's abort, so it starts no hash read (#5550)", async () => {
		const dir = makeDir("pi-lens-fresh-abandoned-");
		const target = path.join(dir, "consumer.ts");
		fs.writeFileSync(target, "export const y = 1;\n");
		const runtime = new RuntimeCoordinator();
		const content = fs.readFileSync(target);
		runtime.blockers.recordInlineBlockers(
			target,
			"🔴 blocker",
			1,
			["ast-grep"],
			undefined,
			{
				size: content.byteLength,
				sha256: createHash("sha256").update(content).digest("hex"),
			},
		);
		const realStat = await fs.promises.stat(target);
		const escape = new AbortController();
		let answerStat!: () => void;
		const realStatFn = fs.promises.stat.bind(fs.promises);
		vi.spyOn(fs.promises, "stat").mockImplementation(((
			...args: Parameters<typeof fs.promises.stat>
		) => {
			if (args[0] !== target) return realStatFn(...args);
			queueMicrotask(() => escape.abort());
			return new Promise((resolve) => {
				answerStat = () => resolve(realStat);
			});
		}) as typeof fs.promises.stat);
		const readFile = vi.spyOn(fs.promises, "readFile");
		try {
			const counts = await sweepInlineBlockerFreshness(runtime, dir, {
				signal: escape.signal,
			});
			expect(counts.selfUnverifiable).toBe(1);
			answerStat();
			await new Promise((resolve) => setImmediate(resolve));
			await new Promise((resolve) => setImmediate(resolve));
			expect(readFile.mock.calls.map((call) => call[0])).not.toContain(target);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("records a distinct bounded record when the self-drift bound expires", async () => {
		const dir = makeDir("pi-lens-fresh-bound-");
		const target = path.join(dir, "consumer.ts");
		fs.writeFileSync(target, "export const y = 1;\n");
		const runtime = new RuntimeCoordinator();
		const content = fs.readFileSync(target);
		runtime.blockers.recordInlineBlockers(
			target,
			"🔴 blocker",
			1,
			["ast-grep"],
			undefined,
			{
				size: content.byteLength,
				sha256: createHash("sha256").update(content).digest("hex"),
			},
		);
		const signal = AbortSignal.abort();

		const counts = await sweepInlineBlockerFreshness(runtime, dir, { signal });
		expect(counts.selfUnverifiable).toBe(1);
		expect(counts.revalidated).toBe(0);
		expect(getDegradationSummary()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "self-drift-unverifiable",
					latestReasons: [
						expect.objectContaining({
							subject: `inline-blocker:${path.relative(dir, target)}#bound-expired`,
						}),
					],
				}),
			]),
		);
	});

	// The import axis stays excluded for non-LSP provenance, which is #1631
	// review F4's actual claim.
	it("still keeps a tree-sitter blocker when only a dependency drifted", async () => {
		const dir = makeDir("pi-lens-fresh-selftsdep-");
		const consumer = path.join(dir, "consumer.ts");
		const dep = path.join(dir, "dep.ts");
		fs.writeFileSync(dep, "export const x = 1;\n");
		fs.writeFileSync(
			consumer,
			'import { x } from "./dep.js";\nexport const y = x;\n',
		);

		const runtime = new RuntimeCoordinator();
		recordWithBaseline(runtime, consumer, "🔴 tree-sitter blocker", [
			"tree-sitter",
		]);
		driftIntoFuture(dep);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.kept).toBe(1);
		expect(counts.revalidated).toBe(0);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);
	});

	it("leaves a record with no recorded sources untouched on own-file change", async () => {
		const dir = makeDir("pi-lens-fresh-selfnoprov-");
		const target = path.join(dir, "consumer.ts");
		fs.writeFileSync(target, "export const y = 1;\n");

		const runtime = new RuntimeCoordinator();
		runtime.blockers.recordInlineBlockers(target, "🔴 unknown provenance", 1);
		fs.writeFileSync(target, "export const y = 987654321;\n");
		driftIntoFuture(target);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.kept).toBe(1);
		expect(counts.revalidated).toBe(0);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(false);
	});

	// SAFETY PIN. Demotion must not open the commit gate. updateGitGuardStatus
	// counts getInlineBlockersSnapshot().length with no `stale` filter, so a
	// demoted record still gates a commit. If a later change teaches the guard
	// to honor `stale`, it must exclude security-category sources first.
	// #5932 does not honor `stale`: the commit gate retires a record only once
	// its own file's bytes changed, and a blocking row still on a line the
	// commit adds is refused by the staged-delta read (#5553, seeded lanes).
	it("a self-drift demotion does NOT open the git-guard commit gate", async () => {
		const dir = makeDir("pi-lens-fresh-guardpin-");
		const target = path.join(dir, "config.ts");
		const runtime = new RuntimeCoordinator();
		recordThenEdit(
			runtime,
			target,
			"🔴 hardcoded secret",
			["ast-grep"],
			"const token = 'aaa';\n",
			"const token = 'aaa'; // still here, line moved\n",
		);
		runtime.updateGitGuardStatus(true, "🔴 hardcoded secret");
		expect(runtime.gitGuardHasBlockers).toBe(true);

		const counts = await sweepInlineBlockerFreshness(runtime, dir);
		expect(counts.revalidated).toBe(1);
		expect(runtime.blockers.getInlineBlockersSnapshot()[0]?.stale).toBe(true);

		runtime.updateGitGuardStatus(false, "");
		expect(runtime.gitGuardHasBlockers).toBe(true);
	});
});
