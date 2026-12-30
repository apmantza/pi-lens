/**
 * The #1754 ratchet: no NEW hand-rolled generation guard.
 *
 * ## What this can and cannot see
 *
 * Detecting a MISSING guard statically is not possible here. "This write
 * follows an await and the store it writes carries a generation" needs
 * type-level knowledge of every store, and the four historical sites wrote
 * through four different shapes (a module Map, a closure-captured cache, a
 * per-key Map on a state object, a sweep-local Set). Any regex claiming to
 * find those is a regex that lies.
 *
 * So the sweep is built the other way round, per #1741's charter direction:
 *
 * 1. **Declaration by construction.** A store that guards through the
 *    primitive appears in `listDeclaredGenerationSources()` because
 *    `createGenerationSource`/`createGenerationMap` register it. There is no
 *    way to use the primitive without declaring.
 * 2. **A closed list of the hand-rolled remainder.** The scanner below finds
 *    the syntactic signature every hand-rolled version shares — a `===`/`!==`
 *    against an identifier named for a generation, epoch, or sequence — and
 *    requires every file it flags to carry an explicit reason here. A new
 *    hand-rolled guard is therefore red until someone writes down why it is
 *    not using the primitive.
 * 3. **A reverse lock.** A file listed here that the scanner NO LONGER flags
 *    is also red, so a migration must delete its own entry and the list can
 *    only shrink.
 *
 * Known blind spots, stated rather than papered over:
 *
 * - Naming. A generation spelled `stamp`, `token`, `revision`, or `version` is
 *   invisible to the scanner. Declaration (1) is what actually covers new
 *   code; this list covers the code that predates the primitive.
 * - Cross-module generations passed as bare `number` parameters are seen only
 *   where the comparison itself lives.
 * - It flags guards that EXIST. A post-await write with no guard at all — the
 *   #1674 and #1669-N4 defect — is invisible to it, and is caught by the
 *   sites' own regression tests instead.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { listDeclaredGenerationSources } from "../../clients/generation-guard.js";
import { repoRoot } from "../support/session-state-scan.js";
import {
	assertNonEmptyScan,
	auditRegistry,
	listSourceFiles,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

/**
 * Every `clients/` file that still compares a generation/epoch/sequence by
 * hand instead of going through `clients/generation-guard.ts`, with the reason
 * it has not migrated.
 *
 * Adding a file here is a deliberate act with a written justification.
 * Removing one is what a migration does. Both directions are enforced below.
 */
const HAND_ROLLED_GENERATION_GUARDS: Readonly<Record<string, string>> = {
	"lsp/service-singleton.ts":
		"the generation handoff compares PROMISE IDENTITY to decide whether the singleton owner is clearing its own pending teardown; this is an ownership identity, not a stale guarded write, so a GenerationSource would add a second identity without changing the lifecycle contract",
	// --- Migration backlog: these ARE the capture-before-await/check-before-
	// write shape the primitive models. Each is a real candidate, deferred for
	// a stated reason, not exempted on principle. ---
	"lsp/client.ts":
		"#1682's per-(path, identifier) pull sequences: claimed at request time, re-checked at write time. A GenerationMap candidate, deferred because client.ts is the highest-traffic file in the repo and a behavior-identical proof there needs its own round",
	// #6234: the evidence store's half of the same #1682 pull sequences and
	// pull generations (claimed and bumped there, re-checked in client.ts),
	// moved out of client.ts; deferred with it.
	"lsp/diagnostic-evidence.ts":
		"#1682's per-(path, identifier) pull sequences and per-path pull generations, moved out of client.ts with the evidence store (#6234): claimed and bumped here, re-checked at write time in client.ts. A GenerationMap candidate, deferred with lsp/client.ts above so the two halves migrate in one behavior-identical round",
	"lsp/config.ts":
		"the unknown-trust notice compares the degradation ledger's session generation only to re-arm a bounded log latch; the ledger owns the counter and reset, so replacing this scalar comparison with a second GenerationSource would duplicate session identity rather than guard a stale write",
	"formatters.ts":
		"#4530 (#4776 review H1): a per-directory formatter selection carries the project-trust generation of the lookup that created it, and a read under another generation drops it. The counter is project-trust.ts's own (getProjectTrustGeneration), the same one every availability latch reads; a GenerationSource here would mint a second trust identity mirroring it",
	"lsp/jvm-runtime.ts":
		"#4530: the resolved Java environment carries the project-trust generation captured before its PATH probe awaits, and a read under another generation resolves again. The counter is project-trust.ts's own (getProjectTrustGeneration), the same one every availability latch reads; a GenerationSource here would mint a second trust identity mirroring it",
	"lsp/launch.ts":
		"the unknown-trust project-local binary notice compares the degradation ledger's session generation only to re-arm a bounded launch warning; the ledger owns the counter and reset, so a second GenerationSource would duplicate the same session identity",
	"review-graph/builder.ts":
		"the workspace-cache epoch this primitive was modelled on, plus checkpoint and persist generations that gate post-await promotions (see the `_persistGenerations.get(key) !== result.generation` guard). A GenerationMap candidate; migrating a file this size is real work, not a rider on #1754's proof-of-two",
	"project-snapshot.ts":
		"per-key snapshot generations gating a post-await stage promotion and the exit-hook drain — a superseded save must not promote over a fresher body. Same GenerationMap shape as review-graph/builder.ts, deferred with it",
	"turn-end/test-runs.ts":
		"the turn_end test-runner path captures testRunGeneration before awaiting the runners and re-reads the persisted generation before writing failures, so this IS the guarded-write shape. Deferred because the generation lives in a persisted cache entry rather than an in-process counter, which the primitive does not model yet",
	"runtime-coordinator.ts":
		"clearStartupScanInFlight guards a DELETE on the in-flight map with the generation that owns the entry — the eviction direction, the same guard #1674's F5 round added by hand. A GenerationSource candidate, deferred so #1754 lands with two migrations rather than five",
	"test-run-record.ts":
		"#6208: the record owner's eligible mark compares the persisted content generation of the test-runner-findings record with the delivery's generation, the comparison test-runner-delivery.ts made before the write moved here. The generation is the durable record's, so an in-process GenerationSource cannot replace it, for the reason given for test-runner-delivery.ts",
	"test-runner-delivery.ts":
		"the persisted test-runner-findings cache owns the generation high-water mark across asynchronous runner completion and session restarts. The delivery map compares that durable generation before appending, so an in-process GenerationSource cannot replace the persisted ordering contract; the provenance and generation integration tests cover the drop-before-append path",
	"mcp/analyze.ts":
		"the warm word-index idle eviction captures a per-entry generation before its timer fires and re-checks it in the callback, alongside an entry-identity compare. The eviction direction again, on a per-entry counter rather than a keyed map; a migration candidate once GenerationMap gains an entry-scoped form",
	"observed-mutation.ts":
		"the settle rejects a baseline whose sessionGeneration no longer matches the one the tool_result carries. This IS the capture-before/check-after shape, but the counter is RuntimeCoordinator.sessionGeneration — captured at tool_call, handed back at tool_result, and owned by runtime-coordinator.ts, whose own migration is deferred above. Declaring a GenerationSource here would mint a SECOND counter mirroring the session's, which is the single-source-of-truth defect the ratchet exists to prevent. Since #3499 that counter IS a GenerationSource (RuntimeCoordinator.captureSessionGeneration), but this file carries the captured value as a plain number on the pending baseline across tool_call -> tool_result and compares it there; moving that record to a handle is its own migration, not yet filed",

	"read-guard.ts":
		"#3521's branch epoch: retainBranch bumps it, the agent_settled writers capture it before they await, and recordWritten refuses a write whose captured epoch is stale, with a counted read-guard-write-after-branch-move record. This IS the capture-before/check-after shape. The captured value travels as a plain number on BridgeMutationEntry.readGuardBranchEpoch (a field of the versioned cross-extension mutation bridge) and on DeferredMutationRecord (queued in one settle, drained in a later one), so a GenerationSource handle cannot carry it; the same position as observed-mutation.ts above. Moving the in-process writers to a handle is its own migration",

	// --- Not the shape: a generation is compared, but no post-await write
	// hangs on the answer. ---
	"dispatch/runners/utils/runner-helpers.ts":
		"#1754 migrated this file's guarded WRITES (the managed-verify verdict memo, both in-flight evictions). What is left is ensureCurrentGeneration and the ast-grep latch, which clear a cache on a staleness transition rather than guard a write — a different shape the primitive deliberately does not model",
	"dispatch/runners/utils/availability-policy.ts":
		"syncInstallGeneration folds in any resetInstallRetryLatches() since the last touch by clearing the attempt count and cooldown on a mismatch. Clear-on-transition, the same shape as runner-helpers' ensureCurrentGeneration, not a guarded write",
	"tree-sitter-client.ts":
		"the trust-notification set is cleared on a trust-generation transition before the set is consulted (lazy clear-on-transition, #1363). Clear-on-transition again: the generation decides whether to reset state, not whether a pending write may land",
	"ast-grep-client.ts":
		"#2636 review F3: ensureRulesHealthReported compares the CURRENT degradation-ledger generation against the last one it reported under, to decide whether to re-run an observational report (clear-on-transition, same shape as tree-sitter-client.ts's trust-notification set above) — not a write racing an await. The ledger's own onceKeys/tallies already re-arm on resetDegradationLedger(); this compare only decides WHETHER to call reportAstGrepRulesHealth again, never guards a pending write against a stale generation.",
	"tree-sitter-query-loader.ts":
		"#2636 review round 2, F3: getBundledQueriesRootHealth compares the CURRENT degradation-ledger generation against the one its memo was computed under, to decide whether to re-probe the bundled root's health (clear-on-transition, same shape as ast-grep-client.ts's ensureRulesHealthReported and tree-sitter-client.ts's trust-notification set above) — not a write racing an await. The compare only decides whether to recompute a READ-side memo; nothing downstream is a pending write that could land stale.",
	"dispatch/integration.ts":
		"reverse-dependency reuse eligibility compares a PERSISTED graph build generation read off disk against a cached index's, to decide whether a one-step import delta is contiguous. A read-side eligibility test, and the primitive has no persisted form — see workspace-diagnostics-cache.ts's #1669 review R2 note on why an inert persisted generation was reverted there",
	"dispatch/pending-runner-findings.ts":
		"the deferred runner store compares the producer's existing GenerationHandle before admitting a settled result; the new session id is an orthogonal delivery partition, not a second generation source. Migrating this persisted/in-flight handoff to a new primitive would duplicate the producer scope already owned by the handle",
	"session-scope.ts":
		"#3611 r2 F1: recordDroppedRead compares a dropped write's queue-time branch epoch with the epoch its drop's lineage captured, to decide whether the drop is COUNTED as a false block (session-scope-read-dropped). The write itself was already dropped by the handle's own GenerationSource; this compare only chooses between two records, so no write hangs on it. The scope's liveness and branch fences themselves go through createGenerationSource",
	"review-graph-logger.ts":
		"copies a persisted graph build generation into log metadata. Nothing is guarded; the value is a field in a record",
	// #2372 slice 3: the handoff wait moved with ensureClientForServer.
	"lsp/client-registry.ts":
		"the generation handoff compares PROMISE IDENTITY to decide whether the slot it is clearing is still its own. That is the eviction direction, but keyed on object identity rather than a counter, which is what the primitive models; a counter would add state where an identity compare already answers exactly",

	// --- Permanent: migrating would be circular. ---
	"single-flight.ts":
		"the #1753 singleFlight primitive OWNS its generation compare. It is GenerationGuard's sibling, not its caller: routing singleFlight's own share-branch check through GenerationGuard would make two primitives depend on each other for the property each exists to provide. Permanent, not backlog. Listed at FILE level so it survives #1762's restructuring of that comparison",
	"generation-lock.ts":
		"#3515's ownsTopGeneration compares a directory LISTING (topGeneration(entries)) against the held file generation number — a cross-process, filesystem-backed generation the bounded/quarantine/installer locks share, not an in-process value createGenerationSource/createGenerationMap could hold instead. generation-lock.ts is GenerationGuard's peer primitive for cross-process mutual exclusion, not one of its callers, the same circularity single-flight.ts states above. Permanent, not backlog.",
};

// The identifier must END at the generation-named word. Letting the match run
// on through `?.`/`.` accessors made `beforeFirstSequence?.truncated ===` look
// like a generation compare — noise that would have made this list unusable.
// A generation-named identifier on the LEFT of the comparison.
const GENERATION_LHS =
	/[\w$]*(?:generation|epoch|sequence)[\w$]*\s*(?:===|!==)/i;
// ...or on the RIGHT, where the left side is often a `map.get(key) ?? 0`.
const GENERATION_RHS =
	/(?:===|!==)\s*(?:[\w$]+[?.]+)*[\w$]*(?:generation|epoch|sequence)[\w$]*\s*(?:[;)&|,]|$)/im;

function comparesGenerationByHand(source: string): boolean {
	return GENERATION_LHS.test(source) || GENERATION_RHS.test(source);
}

const CLIENTS_ROOT = path.join(repoRoot, "clients");

/**
 * `clients/`-relative paths that compare a generation by hand, and how many
 * files were looked at to find them.
 *
 * Built on `tests/support/sweep-kit.ts` (#1755) rather than re-implementing
 * the walk, the stripper and the registry semantics — this repo has paid for
 * those four times. `strings: "blank"` is the right policy here: several of
 * these files carry doc comments and log strings that NAME the pattern, and
 * matching those would make the exemption list unmaintainable noise.
 */
/**
 * Exemptions split by whether the file is in THIS tree.
 *
 * The kit's stale-exemption rule is right for a settled tree: an exemption
 * that excuses no live hit is a screen that stopped screening (#1735). It
 * cannot know that `clients/single-flight.ts` arrives with #1762. So the audit
 * sees only exemptions whose file exists, and the absent ones are checked
 * separately — they must name the issue that brings the file, and they resume
 * normal stale-detection the moment it lands.
 */
function partitionExemptions(): {
	present: Record<string, string>;
	absent: string[];
} {
	const present: Record<string, string> = {};
	const absent: string[] = [];
	for (const [file, reason] of Object.entries(HAND_ROLLED_GENERATION_GUARDS)) {
		if (fs.existsSync(path.join(CLIENTS_ROOT, file))) present[file] = reason;
		else absent.push(file);
	}
	return { present, absent };
}

function scanHandRolledGuards(): { flagged: string[]; scanned: number } {
	const files = listSourceFiles(CLIENTS_ROOT, { skipTests: true });
	const flagged: string[] = [];
	for (const file of files) {
		const relative = relativePosix(CLIENTS_ROOT, file);
		if (relative === "generation-guard.ts") continue;
		const source = stripSource(fs.readFileSync(file, "utf8"), {
			strings: "blank",
		});
		if (comparesGenerationByHand(source)) flagged.push(relative);
	}
	return { flagged: flagged.sort(), scanned: files.length };
}

describe("generation-guard ratchet (#1754)", () => {
	const { flagged, scanned } = scanHandRolledGuards();

	it(
		"actually walked clients/ and matched something",
		() => {
			// Defect shape 10, #1718: a sweep that scanned nothing, or matched
			// nothing, must FAIL rather than read as clean. Two separate floors,
			// because "walked 0 files" and "walked 400 and matched 0" are different
			// bugs with different fixes.
			assertNonEmptyScan("generation-guard sweep: files walked", scanned, 200);
			assertNonEmptyScan(
				"generation-guard sweep: files flagged",
				flagged.length,
				8,
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"every hand-rolled generation guard is accounted for",
		() => {
			const audit = auditRegistry({
				sweepName: "generation-guard ratchet (#1754)",
				flagged,
				// Nothing is "registered" here: a file either guards through the
				// primitive, in which case the scan does not flag it, or it carries
				// an exemption reason. There is no third state to declare.
				registered: [],
				exemptions: partitionExemptions().present,
				minReasonLength: 60,
				minFlagged: 8,
				scannedCount: scanned,
				minScanned: 200,
				remediation:
					"Use clients/generation-guard.ts (createGenerationSource / " +
					"createGenerationMap), or add the file to " +
					"HAND_ROLLED_GENERATION_GUARDS with the reason it cannot.",
			});
			// `auditRegistry` reports unaccounted files, reasonless exemptions AND
			// stale ones in a single pass, so the reverse lock comes from the kit
			// rather than from a second hand-written check.
			expect(audit.problems.join("\n")).toBe("");
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("does not treat a file absent from the tree as a stale exemption", () => {
		// clients/single-flight.ts arrives with #1762. Its exemption is written
		// now, deliberately, and must not red the sweep before that branch
		// lands. This is the one place the kit's stale-entry rule is relaxed,
		// and it is relaxed only for files that do not exist.
		const { absent } = partitionExemptions();
		for (const file of absent) {
			expect(
				HAND_ROLLED_GENERATION_GUARDS[file],
				`${file}: an exemption for a file not in the tree must say which branch brings it`,
			).toMatch(/#\d{3,}/);
		}
	});
});

describe("generation-guard declaration registry (#1741 charter direction)", () => {
	it("all migrated guarded-write sources declare themselves", async () => {
		await import("../../clients/dispatch/runners/utils/runner-helpers.js");
		await import("../../clients/lsp/workspace-diagnostics-cache.js");
		await import("../../clients/package-manager.js");
		expect(listDeclaredGenerationSources()).toEqual(
			expect.arrayContaining([
				"dispatch-availability",
				"package-manager-global-bin",
				"workspace-diagnostics-cache",
			]),
		);
	});

	it(
		"a migrated file drops out of the hand-rolled list",
		() => {
			// The reverse lock in action: workspace-diagnostics-cache.ts was flagged
			// before #1754 and must not be flagged after.
			expect(scanHandRolledGuards()).not.toContain(
				"lsp/workspace-diagnostics-cache.ts",
			);
		},
		TREE_WALK_TIMEOUT_MS,
	);
});
