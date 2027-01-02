/**
 * #3259 synonym-retirement sweep.
 *
 * The glossary is the source of truth. This census reads it at test time,
 * blanks comments and strings, and counts only whole TypeScript identifier
 * tokens in the runtime source population. A retired synonym in prose, a
 * string (including template text), or a larger identifier such as
 * `blockerCount` is not a code-vocabulary use. `${...}` remains code because
 * the shared stripper lexes template interpolations as ordinary source.
 *
 * Multi-word retired phrases and hyphenated phrases are deliberately listed
 * below as non-identifiers. They cannot be declaration/member identifiers;
 * any evidence for them is prose or a string literal and is therefore outside
 * this lexical sweep. There are no identifier needles with string-only
 * evidence in this population, so no `codeMatches` exception is needed.
 *
 * The pins are the rename inventory for #3259, held as one-sided CEILINGS per
 * `(term, file)` (#6207): a use above its pin, or in a file with no pin, reds
 * as `UNPINNED live uses`; a count that falls needs no edit, because the
 * recurrence the pin guards is a retired spelling spreading, and a removal
 * cannot spread it. Round 2 of #3279 once shipped the opposite hole (five
 * live `warning` identifiers deleted, suite green, G-3279-4), which is the
 * cost this design accepts: after a removal the ceiling is stale-high, so up
 * to the old count can regrow unseen. A pin for a file the scan no longer
 * measures at all still reds (`STALE`), so a deleted or moved file cannot keep
 * pre-admitting its old count.
 *
 * `error`, `filter`, `path` and `status` are not counted at all
 * ({@link UNCOUNTED_TERMS}): each is also a JavaScript or Node API name
 * (`.filter(`, `path.join`, `err.status`), so a lexical count cannot tell the
 * retired sense from the platform one and the pin only recorded how much code
 * there is. Three rounds rewrote working `.filter` calls as loops to stay under
 * it (#6085, #6034, #5616).
 *
 * Glossary retirement grammar: each declaration is a bullet whose bold term
 * is followed by `retires` plus one or more backtick-delimited synonyms,
 * ending at the declaration's period. A bullet mentioning `retires` that
 * does not match this grammar is malformed and must fail loudly.
 *
 * A spelling can be BOTH canonical for its own concept and retired by another
 * concept (`finding` retires `diagnostic`, while `diagnostic` is canonical at
 * `clients/dispatch/types.ts`). Those `retired-in-one-sense` terms are
 * excluded from the global census — a lexical spelling count cannot tell the
 * two senses apart — so the exclusion itself is pinned as a DERIVED list of
 * `term -> owning module -> retiring concept`, read out of the glossary's own
 * `owned by` clause. Every per-concept rename slice under #3259 works from
 * that list, and a new collision reds it instead of vanishing silently
 * (#3279 G-3279-2).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	assertNonEmptyScan,
	auditSymbolCounts,
	listSourceFiles,
	readWalkedFile,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function agentsText(): string {
	return fs.readFileSync(
		process.env.PI_LENS_AGENTS_PATH ?? path.join(REPO_ROOT, "AGENTS.md"),
		"utf8",
	);
}

/** One parsed glossary declaration: the module that owns it, and what it retires. */
interface GlossaryEntry {
	/** The module named by the bullet's `owned by` clause. */
	owner: string;
	retires: string[];
}

function parseGlossary(source = agentsText()): Map<string, GlossaryEntry> {
	const glossary = source
		.split("## Glossary", 2)[1]
		?.split("Where two spellings", 2)[0];
	if (!glossary) throw new Error("AGENTS.md glossary is missing");

	const parsed = new Map<string, GlossaryEntry>();
	for (const line of glossary.split("\n")) {
		const match = /^- \*\*([^*]+)\*\* .*?\bretires\s+(.+?)(?=\.\s|$)/.exec(
			line,
		);
		if (!match) {
			if (/\bretires\b/.test(line)) {
				throw new Error(`malformed glossary retirement declaration: ${line}`);
			}
			continue;
		}
		const synonyms = [...match[2].matchAll(/`([^`]+)`/g)].map(
			([, synonym]) => synonym,
		);
		if (synonyms.length === 0) {
			throw new Error(
				`glossary term has no parsed retired synonyms: ${match[1]}`,
			);
		}
		// An absent `owned by` clause needs no guard of its own: the owner lands
		// in the pinned `retired-in-one-sense` list, so it reds there.
		parsed.set(match[1], {
			owner: /\bowned by `([^`]+)`/.exec(line)?.[1] ?? "",
			retires: synonyms,
		});
	}
	return parsed;
}

function identifierTerms(glossary: Map<string, GlossaryEntry>): string[] {
	const canonicalTerms = new Set(glossary.keys());
	return [
		...new Set(
			[...glossary.values()]
				.flatMap((entry) => entry.retires)
				.filter((term) => IDENTIFIER.test(term) && !canonicalTerms.has(term)),
		),
	].sort();
}

/** A spelling that is canonical for one concept and retired by another. */
interface OneSenseRow {
	term: string;
	/** The module the glossary says owns the CANONICAL sense. */
	owner: string;
	/** The canonical concept(s) whose declaration retires this spelling. */
	retiredBy: string[];
}

/**
 * The exclusion the global census applies, as a machine-derived report.
 *
 * `identifierTerms` drops these spellings because one lexical count cannot
 * separate the canonical sense from the retired one. That exclusion is the
 * widest hole in the sweep, so it is enumerated from the glossary rather than
 * described in prose: each row names the module that owns the canonical sense
 * and the concept that retires the other sense, which is what a per-concept
 * rename slice needs to do the work the census cannot.
 */
function retiredInOneSense(
	glossary: Map<string, GlossaryEntry>,
): OneSenseRow[] {
	const rows: OneSenseRow[] = [];
	for (const [term, entry] of glossary) {
		const retiredBy = [...glossary]
			.filter(([, other]) => other.retires.includes(term))
			.map(([canonical]) => canonical);
		if (retiredBy.length > 0)
			rows.push({ term, owner: entry.owner, retiredBy });
	}
	return rows.sort((a, b) => a.term.localeCompare(b.term));
}

function sourceFiles(): string[] {
	const files: string[] = [];
	for (const dir of ["clients", "tools", "mcp"]) {
		const found = listSourceFiles(path.join(REPO_ROOT, dir), {
			extensions: [".ts"],
			skipDeclarations: true,
		});
		assertNonEmptyScan(`${dir}/ source population`, found.length, 1);
		files.push(...found);
	}
	files.push(path.join(REPO_ROOT, "index.ts"));
	return files;
}

function countIdentifier(source: string, term: string): number {
	const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return [
		...source.matchAll(
			new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, "g"),
		),
	].length;
}

function census(
	terms: readonly string[],
	pins: Readonly<Record<string, Readonly<Record<string, number>>>> = {},
): Record<string, Record<string, number>> {
	const counts: Record<string, Record<string, number>> = {};
	const files = sourceFiles();
	assertNonEmptyScan(
		"clients/tools/mcp/index.ts source population",
		files.length,
		400,
	);
	for (const file of files) {
		const raw = readWalkedFile(file);
		if (raw === undefined) continue;
		const stripped = stripSource(raw, { strings: "blank" });
		const relative = relativePosix(REPO_ROOT, file);
		for (const term of terms) {
			const count = countIdentifier(stripped, term);
			// A pinned file the scan read and found clean keeps a zero row, so a
			// ceiling that fell to nothing is "measured", not a stale pin.
			if (count > 0 || Object.hasOwn(pins[term] ?? {}, relative))
				(counts[term] ??= {})[relative] = count;
		}
	}
	return counts;
}

/**
 * Spellings the glossary retires that are also JavaScript or Node API names, so
 * no lexical count separates the retired sense from the platform one (#6207).
 * They are parsed and listed like every other retired term, but never counted.
 */
const UNCOUNTED_TERMS: readonly string[] = [
	"error",
	"filter",
	"path",
	"status",
];

// A parsed-term pin makes a glossary format or spelling edit red before it
// can silently change the governed population.
const EXPECTED_IDENTIFIER_TERMS = [
	"age",
	"allowlist",
	"baseline",
	"cache",
	"channel",
	"consumer",
	"epoch",
	"error",
	"exception",
	"filter",
	"helper",
	"ignore",
	"log",
	"mark",
	"path",
	"record",
	"replica",
	"shadow",
	"snapshot",
	"status",
	"telemetry",
	"validity",
	"version",
	"warning",
] as const;

const EXPECTED_GLOSSARY_TERMS = [
	"finding",
	"diagnostic",
	"blocker",
	"advisory",
	"disposition",
	"strict anchor",
	"weak anchor",
	"freshness",
	"delivery surface",
	"delivery gate",
	"lane",
	"seam",
	"store",
	"mirror",
	"path spelling",
	"path key",
	"path identity",
	"rendezvous id",
	"generation",
	"degradation record",
	"ratchet",
	"sweep",
	"pin",
	"admission",
	"exemption",
	"runner outcome",
] as const;

/**
 * The census's canonical-collision exclusions, pinned with their owners.
 *
 * Derived by {@link retiredInOneSense}; this pin is the executable form of the
 * hand-written table round 2 put in the PR body (#3279 G-3279-2), which had
 * both the wrong owner for `exemption` and no row for `canonical path`. A new
 * collision, a removed one, or a moved `owned by` module reds here.
 */
const EXPECTED_RETIRED_IN_ONE_SENSE: readonly OneSenseRow[] = [
	{
		term: "advisory",
		owner: "clients/finding-delivery-gate.ts",
		retiredBy: ["finding"],
	},
	{
		term: "blocker",
		owner: "clients/dispatch/types.ts",
		retiredBy: ["finding"],
	},
	{
		term: "diagnostic",
		owner: "clients/dispatch/types.ts",
		retiredBy: ["finding"],
	},
	{
		term: "exemption",
		owner: "tests/support/sweep-kit.ts",
		retiredBy: ["admission"],
	},
	{
		term: "finding",
		owner: "clients/finding-delivery-gate.ts",
		retiredBy: ["diagnostic"],
	},
];

/**
 * Population at the synonym-retirement sweep's authoring head. Each nested
 * row is `retired identifier -> file -> count`; update only when a rename or
 * an intentional source change changes the live population.
 */
const PINS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
	age: {
		// 10 -> 16 (#3274): `readCacheAsync` beside `readCache` and the shared
		// `freshAgeMs` they both apply the TTL through. Every use is the literal
		// elapsed-time sense (`maxAgeMs`, the envelope's `age`), which the
		// glossary does NOT retire — `freshness` retires `age` only where
		// REFERENCE DRIFT is meant, and none of these compare evidence against a
		// reference. Renaming them would spell a TTL as a freshness verdict,
		// which is the confusion the glossary exists to prevent. 16 -> 15
		// (#5997): `inspectCacheDetail` reads the stamp once.
		"clients/cache-manager.ts": 15,
		"clients/project-diagnostics/extractors.ts": 3,
		"clients/runtime-coordinator.ts": 2,
	},
	baseline: {
		// 3 -> 10 (#4718): the prompt-cache read every shortfall is measured
		// against, named once in `nextCacheBaseline` and carried on the record as
		// `cacheBaseline`. This is the cached-prefix sense, not the governance
		// sense `ratchet` retires (`baseline` as an admitted population), and no
		// use here admits, exempts or caps anything.
		"clients/cache-observability.ts": 10,
		"clients/lsp/diagnostic-binding.ts": 4,
		"clients/lsp/index.ts": 4,
		// #6758: moved with the wait from lsp/index.ts (the pre-send baseline of
		// one file, the diagnostics sense, not the governance one).
		"clients/lsp/touch-wait.ts": 9,
		"clients/lsp/servers/auxiliary.ts": 3,
		"clients/mcp/session.ts": 4,
		"clients/observed-mutation.ts": 7,
		// 12 -> 11 (#2050): the prescan's `let baseline` local moved into
		// `captureOpaqueBaseline`'s returned `state`, so one identifier use is
		// gone. Every remaining use is the pending opaque baseline, which the
		// glossary does not retire (it retires `baseline` where a freshness
		// reference is meant). 11 -> 3 (#5087): the complexity baseline block's
		// `baseline` local (the analyzer result, 8 uses) is gone; the delta's
		// first-touch value is named `firstTouch`.
		"clients/runtime-tool-call.ts": 3,
		"clients/sgconfig.ts": 6,
		"clients/widget-state.ts": 2,
	},
	cache: {
		"clients/diagnostic-line-freshness.ts": 5,
		"clients/dispatch/runners/tree-sitter.ts": 3,
		// 21 -> 22 (#5492 r2): `noteDecision` stores the rejected probe's output
		// on the same per-cwd availability entry as the rest of the verdict
		// (`rejectedOutput`); the entry is the checker's own state, not a cache of
		// a derived answer.
		// 22 -> 17 (#5595 r2): the flight's seven `noteDecision(cache, ...)` calls
		// go through one `note`, and its two command writes ride the verdict.
		// 17 -> 23 (#5891 r7): the same entry records the PATH binary its flight
		// probed (`probedPath`) and resets itself when PATH names another; the
		// cwd-keyed memo that held this outside the checker is gone.
		// 23 -> 24 (#6118): the flight's first-use budget reads the entry's latch
		// outcome (`cache.latch.getOutcome()`) at flight start — the same
		// per-cwd availability state the entry already owns.
		// 24 -> 25 (#6794): the same entry keeps the rejected probe's exit status.
		"clients/dispatch/runners/utils/runner-helpers.ts": 25,
		"clients/dispatch/runners/yaml-rule-parser.ts": 6,
		"clients/installer/index.ts": 8,
		"clients/lsp/inferred-project.ts": 4,
		"clients/lsp/server-roots.ts": 3,
		"clients/lsp/workspace-diagnostics-cache.ts": 13,
		"clients/project-diagnostics/runner-adapters/runner-findings.ts": 8,
		"clients/review-graph/builder.ts": 4,
		"clients/review-graph/tsconfig-paths.ts": 6,
		"clients/source-filter.ts": 4,
		"clients/tree-sitter-cache.ts": 16,
		// #4129 adds cache terminology for the persist-owned serialized view.
		"clients/word-index.ts": 15,
	},
	channel: {
		"clients/agent-nudge.ts": 1,
		"clients/host-ports.ts": 1,
		"clients/live-bus-emitter.ts": 1,
		"clients/widget-state.ts": 1,
		"index.ts": 2,
	},
	consumer: {
		// #3654: the unified bridge's frozen `BridgeEntry.consumer` field (RFC §3)
		// and the v1 shim reads that forward it (D14). Caller-identity sense; the
		// lexical census cannot tell it apart from the retired delivery-surface
		// sense. New internal code in `clients/io-bridge.ts` says `caller`; only
		// the frozen public/RFC field reads remain.
		"clients/ast-grep-client.ts": 1,
		"clients/io-bridge-contract.ts": 1,
		"clients/lsp-mutation.ts": 1,
		// 0 -> 1 (#5551): `recordPiLensWrite` names a drain's or the pipeline's
		// write in the frozen field; the drain's own use moved here with it.
		"clients/mutation-bridge.ts": 1,
		"clients/mutating-tool.ts": 2,
		"clients/observed-mutation.ts": 3,
		"tools/lens-diagnostic-mark.ts": 1,
		"clients/read-bridge.ts": 5,
		"clients/zizmor-config.ts": 13,
	},
	epoch: {
		"clients/lsp/workspace-diagnostics-cache.ts": 3,
		"clients/review-graph/builder.ts": 5,
	},
	ignore: {
		"clients/config-schema.ts": 1,
		// 2 -> 1 (#5871): the matcher takes the loader's per-file scopes, not the
		// merged `ignore` list.
		"clients/file-utils.ts": 1,
		// 0 -> 2 (#4117): jscpd's own config key, read (`config.ignore`) and typed
		// (`{ ignore?: unknown }`) to merge the project's list with the worktree
		// exclusion; the name is jscpd's, not one this tree coined.
		"clients/jscpd-client.ts": 2,
		"clients/lens-config.ts": 9,
		// 6 -> 7 (#5871): the `ignore` key's own parse beside `ignoreScopes`.
		"clients/project-lens-config.ts": 7,
	},
	log: {
		"clients/actionable-warnings-logger.ts": 1,
		"clients/ast-grep-client.ts": 5,
		"clients/ast-grep-rule-manager.ts": 4,
		"clients/ast-grep-tool-logger.ts": 1,
		"clients/biome-client.ts": 4,
		"clients/live-bus-emitter.ts": 1,
		// 1 (#6247): vscode-jsonrpc's `Tracer` interface names its one method
		// `log`; the conformance wire tap has to supply it under that name.
		"clients/lsp/client.ts": 1,
		// 10 -> 12 (#3274): `readCacheAsync` and the shared `freshAgeMs` each log
		// their own verdict through the manager's existing verbose logger. Same
		// sense as the ten beside them; no new logging concept.
		"clients/cache-manager.ts": 12,
		"clients/cascade-logger.ts": 1,
		"clients/complexity-client.ts": 5,
		"clients/dead-code-client.ts": 7,
		"clients/dead-code-logger.ts": 1,
		"clients/debug-handles.ts": 1,
		"clients/debug-heap.ts": 1,
		// 9 -> 8 (#3436): the `this.log(...)` line that reported madge's
		// (always-zero) local skip count is deleted with the skip channel.
		"clients/dependency-checker.ts": 8,
		"clients/diagnostic-logger.ts": 4,
		"clients/dispatch/runner-context.ts": 1,
		"clients/dispatch/dispatcher.ts": 4,
		"clients/dispatch/runners/ast-grep-napi.ts": 6,
		"clients/dispatch/runners/javac.ts": 1,
		"clients/dispatch/runners/spotbugs.ts": 1,
		"clients/dispatch/runners/utils/toolchain-availability.ts": 2,
		"clients/dispatch/types.ts": 1,
		"clients/disposition-logger.ts": 1,
		"clients/extension-log.ts": 1,
		"clients/go-client.ts": 4,
		"clients/govulncheck-client.ts": 12,
		"clients/host-ports.ts": 2,
		// 7 -> 6 (#5411): the lifecycle's own `Scan error:` log left with its copy of
		// the spawn handling.
		"clients/jscpd-client.ts": 6,
		"clients/knip-client.ts": 14,
		"clients/latency-logger.ts": 1,
		"clients/mcp/session.ts": 1,
		// 18 -> 19 (#5138): the callback-handle kind refusal logs its miss too.
		// 17 -> 18 (#5138): the kind-mismatch refusal logs its miss through the
		// same `read_symbol` phase as every other miss in this file.
		"clients/module-report.ts": 19,
		"clients/ndjson-logger.ts": 2,
		// 1 -> 2 (#5411): the spec's `log` binding, plus the spawn-error log the
		// lifecycle now takes as an input instead of writing inline.
		"clients/opengrep-client.ts": 2,
		"clients/process-singletons.ts": 4,
		"clients/read-guard-logger.ts": 1,
		// #5411: the one report lifecycle's `log` input, which the four
		// report-scanning clients used to call from their own bodies.
		"clients/report-scan.ts": 4,
		"clients/review-graph-logger.ts": 1,
		"clients/review-graph/builder.ts": 1,
		"clients/ruff-client.ts": 4,
		"clients/runtime-session.ts": 4,
		"clients/rust-client.ts": 4,
		// 9 -> 10 (#5411): the delegate keeps its own `this.log` uses and adds the
		// `log: this.log` binding it hands the shared lifecycle.
		"clients/security-scan-client.ts": 10,
		"clients/sg-runner.ts": 5,
		"clients/test-runner-client.ts": 17,
		"clients/tool-cwd.ts": 2,
		"clients/tree-sitter-logger.ts": 1,
		"clients/word-index-logger.ts": 1,
		"clients/word-index.ts": 2,
		"mcp/analyze-cli.ts": 1,
		"mcp/server.ts": 1,
		"index.ts": 3,
	},
	mark: {
		"mcp/server.ts": 3,
	},
	record: {
		// 14 -> 16 (#5258): the code-action enrichment pushes the warning record it
		// built onto `unanswered` when the lookup never answered or threw.
		"clients/actionable-warnings.ts": 16,
		// 8 -> 9 (#4617): the well-formed check reads the new `filelessParts`
		// flag on the record it validates, so one more `record.` use exists.
		"clients/advisory-provenance.ts": 9,
		"clients/ast-grep-client.ts": 1,
		// #5999 (S2): the store moved from `runtime-coordinator.ts` with its
		// eight `record` uses (`noteResolvedBlockerFile` and the retire verbs
		// that hand it the removed record); no use is new.
		"clients/blocker-ledger.ts": 8,
		"clients/cache-observability.ts": 2,
		"clients/config-core/merge.ts": 3,
		"clients/config-core/normalize.ts": 14,
		"clients/config-core/records.ts": 6,
		"clients/config-resolve.ts": 16,
		// 12 -> 11 (#5359 round 2): `incrementDegradationCount` now binds
		// `record.kind`/`record.subject` once into `rawKind`/`rawSubject` so its
		// tally key and the retained fields share one read.
		"clients/degradation-ledger.ts": 11,
		// #3968 PR 2: +1 — `redactServerSpec` reads `record.covers` (the
		// rendered claim beside the existing redacted fields).
		// 11 -> 10 (#5127): `redactServerSpec` reads `record.command` once into
		// `rawCommand` instead of twice in the string-only test.
		"clients/effective-config.ts": 10,
		// 44 -> 59 (#4725): the any-age read, the retire and the refusal's
		// remedy each name the `turn-end-findings` row, the durable cache row the
		// glossary keeps `record` for. 53 -> 65 (#4738): the partition reads, the
		// carried-blocker shape check and the gate's owner check name the same
		// `turn-end-findings` row. 65 -> 67 (#4750): the top partition's write
		// stamp and its shape check read the same row. 67 -> 69 (#5790 r3): the
		// own-session remedy and the final refusal pass the same row to
		// `unattributedRecordRemedy`. 69 -> 76 (#5905): `recordedBlockerText`
		// reads the same row for the blocker reminder. 76 -> 80 (#5968): each
		// section's own hashes are checked and read from the same row.
		"clients/git-guard.ts": 80,
		"clients/govulncheck-client.ts": 4,
		"clients/inline-blocker-dispositions.ts": 3,
		// #3654: the unified bridge's own `record()` API (RFC §3) — a method
		// name, not the retired finding-record noun; the lexical census cannot
		// tell the two senses apart.
		"clients/io-bridge-contract.ts": 2,
		"clients/io-bridge.ts": 2,
		// #6235: moved with the pacer from index.ts (36 -> 1): its per-server
		// inflight `record` and the drain barrier's record identity checks.
		"clients/lsp/aux-notify-pacer.ts": 35,
		// #6104: two compares of a `SyncedDocumentRecord` by identity.
		"clients/lsp/document-drift.ts": 21,
		"clients/lsp/edits.ts": 1,
		"clients/lsp/index.ts": 1,
		// #2416: migration records are the public config diagnostic rows; the
		// glossary's retired noun is intentional in this record-owning module.
		"clients/lsp/resolved-config.ts": 4,
		"clients/lsp/workspace-diagnostics-cache.ts": 2,
		// #6236: moved with the workspace sweep from index.ts (`workspaceDiagnosticsCacheCtx.record`).
		"clients/lsp/workspace-sweep.ts": 1,
		"clients/mcp/analyze.ts": 2,
		"clients/observed-mutation.ts": 4,
		"clients/opaque-mutation-scan.ts": 1,
		"clients/partial-edit-apply.ts": 4,
		"clients/project-diagnostics/fresh-fetch.ts": 12,
		"clients/project-lens-config.ts": 8,
		"clients/project-snapshot.ts": 10,
		"clients/read-guard-tool-lines.ts": 4,
		"clients/read-guard.ts": 23,
		"clients/runtime-agent-end.ts": 55,
		"clients/runtime-context.ts": 2,
		// 17 -> 23 (#3218): `noteResolvedBlockerFile` reads the removed
		// `InlineBlockerRecord` (param, path, count, write index).
		// 23 -> 29 (#4213): the deferred lifecycle identity reads its queued
		// record and returns its ownership fields.
		// 29 -> 31 (#4921): `noteResolvedBlockerFile` carries the removed
		// record's owning session onto its Resolved note.
		// 31 -> 33 (#4943): a secondary's owned-only claim reads the queued
		// record's owner and leaves another session's record queued.
		// 33 -> 35 (#5549): the deferred formatter retry cap reads its queued record.
		// 35 -> 27 (#5999 S2): the blocker store's eight uses moved to
		// `blocker-ledger.ts`.
		"clients/runtime-coordinator.ts": 27,
		"clients/runtime-tool-call.ts": 1,
		"clients/runtime-tool-result.ts": 5,
		// 6 -> 8 (#3218): the resolved-blocker filter keys each current blocker
		// record.
		// 8 -> 9 (#4990): the demoted channel names the mark's demoted record.
		// 9 -> 7 (#6208): the turn-end writer's `record` parameter moved to the
		// record owner, clients/test-run-record.ts, as `base`.
		// 7 -> 8 (#5905): a live replay hands its ledger entry on whole.
		"clients/runtime-turn.ts": 9, // +1 (#5905): the same row, handed to its settle
		"clients/search-read-registration.ts": 1,
		"clients/test-runner-client.ts": 4,
		// 15 -> 16 (#5259): the stage-time idle read writes its failure through
		// the module's existing `record` helper.
		"clients/test-runner-delivery.ts": 16,
		"clients/turn-summary.ts": 4,
		"clients/warm-attach.ts": 9,
		"clients/write-source-file.ts": 2,
		"tools/lens-diagnostic-mark.ts": 1,
		"tools/lsp-diagnostics.ts": 1,
		"tools/lsp-navigation.ts": 12,
		"tools/lsp-structured-output.ts": 13,
		"mcp/analyze-cli.ts": 1,
		"index.ts": 3,
	},
	snapshot: {
		// #6358 slices 3+4: the shared process-table observation owner.
		"clients/process-snapshot.ts": 37,
		// 1 -> 2 (#6471): the told-servers store's `snapshot` field.
		"clients/agent-nudge.ts": 2,
		"clients/dispatch/runners/tree-sitter.ts": 5,
		"clients/file-utils.ts": 3,
		// +2 (#6911): the notice reads the snapshot's too-large count.
		"clients/lens-engine.ts": 14,
		// 2 -> 3 (#4485): the command-pull tier reads the primary's capability
		// `snapshot` for the tsserver request command.
		// 3 -> 4 (#6709): the askability gate reads the serving server's
		// `snapshot`, the field `resolvePrimaryServerForWaitPolicy` returns.
		"clients/lsp/cascade-tier.ts": 4,
		// #6709: the run keeps a capability read once that `snapshot` is live.
		"clients/dispatch/integration.ts": 1,
		// #6758: 6 -> 2, the wait took its capability snapshots to touch-wait.ts.
		"clients/lsp/index.ts": 2,
		"clients/lsp/touch-wait.ts": 4,
		"clients/lsp/wait-policy/classification.ts": 11,
		"clients/mcp/analyze.ts": 2,
		"clients/metrics-history.ts": 11,
		"clients/observed-mutation.ts": 7,
		"clients/opaque-mutation-scan.ts": 8,
		// #5905: the open-blockers store's `snapshot` field.
		"clients/open-blockers.ts": 1,
		"clients/pipeline.ts": 6,
		"clients/project-diagnostics/cache.ts": 16,
		"clients/project-diagnostics/scanner.ts": 12,
		"clients/project-report.ts": 3,
		// #4129 adds the word-index splice and worker heap slot's snapshot uses.
		"clients/project-snapshot.ts": 130,
		"clients/read-guard-branch.ts": 2,
		"clients/read-guard-tool-lines.ts": 2,
		"clients/read-guard.ts": 2,
		"clients/reverse-deps.ts": 14,
		"clients/runtime-session.ts": 38,
		"clients/runtime-tool-call.ts": 2,
		"clients/runtime-tool-result.ts": 2,
		"clients/session-scope.ts": 2,
		"clients/sgconfig.ts": 3,
		"clients/tool-policy.ts": 2,
		"clients/tool-set-policy.ts": 1,
		"clients/widget-state.ts": 1,
		// #6776: the persisted-index load, moved from clients/mcp/analyze.ts.
		"clients/word-index-live.ts": 2,
		"clients/word-index.ts": 8,
		"tools/lens-diagnostics.ts": 12,
		// #6776: moved unchanged out of lens-diagnostics.ts.
		"tools/lens-diagnostics-scope.ts": 4,
		"tools/lens-diagnostics-snapshot.ts": 6,
		"tools/lsp-navigation.ts": 9,
		// 22 -> 23 (#1634): `pilens_project_scan` reads the policy's suppressed
		// count off the scan result its handler already names `snapshot`.
		"mcp/server.ts": 25,
	},
	telemetry: {
		"clients/lsp-mutation.ts": 11,
		"clients/lsp/client.ts": 2,
		// #3506: the re-token rewrites `ctx.telemetry` (22 -> 26); the field
		// is the context's own name, so it is routed, not renamed, here.
		// #3540 r2: 26 -> 27, the cascade reads `ctx.telemetry?.orderTurn`
		// beside the `turnSeq`/`writeSeq` it already reads from the same field.
		// 27 -> 28 (#4250): runner provenance carries the session id through
		// the existing telemetry context.
		// 28 -> 29 (#6745): the cascade is told which session asks, the same
		// `telemetry` field the edit report names.
		"clients/pipeline.ts": 29,
		"clients/edit-check.ts": 1,
	},
	version: {
		"clients/build-identity.ts": 5,
		"clients/cache-observability.ts": 2,
		"clients/cache/rule-cache.ts": 3,
		"clients/call-graph.ts": 4,
		"clients/codebase-model.ts": 3,
		// #6772: govulncheck's own trace-frame field (a module's release).
		"clients/govulncheck-client.ts": 5,
		"clients/grammar-source.ts": 5,
		// #6362: reads the host package manifest's literal version field and its
		// host-floor release string; not a pi-lens generation identity.
		// 8 -> 9 (#6443): the manifest's version is also kept for `isHostAtLeast`.
		"clients/host-version.ts": 9,
		"clients/install-diagnostics.ts": 3,
		// 60 -> 54 (#5624): vale's asset names drop their pinned `version` constant.
		"clients/installer/index.ts": 54,
		// 24 -> 29 (#4765): the pack refresh stamps the cached pack with a digest
		// `version` in the refresh-state entry (the stamp's existing field) and passes
		// `--disable-version-check` to the validate spawn: stamp/CLI vocabulary.
		"clients/installer/managed-tool-refresh.ts": 29,
		// #3654: the unified bridge protocol's own `version` field (RFC §3) — a
		// protocol name that cannot be renamed.
		"clients/io-bridge-contract.ts": 1,
		"clients/io-bridge.ts": 1,
		"clients/knip-client.ts": 8,
		"clients/lens-events.ts": 4,
		// #3505 (b): the workspace pull binds an item by the LSP report's own
		// `version` field (35 -> 38), a protocol name that cannot be renamed.
		// 38 -> 37 (#4907): the folded didChange send names its parameter
		// `documentVersion` and keeps `version` only as the wire field.
		// 37 -> 39 (#6050): `fsharp/documentAnalyzed` names the document it checked
		// by the same wire field, declared once and read once.
		// 39 -> 40 (#6218): a held save is released by the publish stamped with
		// the sent document's existing `version` field, read once.
		// 40 -> 41 (#6222 r4): the didChange sender marks its own record in
		// flight only when that record carries the version it sent.
		// 41 -> 39 (#6234): the push binding's two reads of the `version` field
		// moved to the evidence store with the write that makes them.
		// 39 -> 41 (#6233 r2): the sent-content record is matched to the
		// answered push/workspace-pull version before converting positions.
		// 41 -> 47 (#6233 r3): the stored-row reference and the sent-content
		// binding carry the LSP document version field those positions used.
		// #6506: the LSP document `version`, a protocol name, for a version no
		// publish will answer.
		// #6758: 53 -> 26: the open documents moved to their owner.
		"clients/lsp/client.ts": 26,
		// #6758: the same `version`, on the owner of what a server was sent.
		// 12 -> 19: the open documents' own versions moved there too.
		"clients/lsp/open-documents.ts": 19,
		// #6758: the sent-content binding's LSP document `version`, moved with
		// the range conversions from client.ts.
		"clients/lsp/position-encoding.ts": 8,
		// #6506: the LSP document `version` each private copy is made for.
		"clients/lsp/opengrep-private-root.ts": 10,
		// #6722: an analysis notice's `textDocument.version`, the wire field, read
		// in one place (moved from client.ts) and returned as `documentVersion`.
		"clients/lsp/wait-policy/strategies.ts": 2,
		"clients/lsp/diagnostic-binding.ts": 1,
		// #6234: the stored binding's own `version` field, written and compared
		// once where the push answer is stored (moved from client.ts).
		"clients/lsp/diagnostic-evidence.ts": 2,
		"clients/lsp/edits.ts": 24,
		"clients/lsp/index.ts": 6,
		"clients/lsp/lombok.ts": 6,
		// #4299: 16 -> 18; two reads of the external TypeScript package
		// manifest's literal version field, not a pi-lens generation identity.
		// 18 -> 20 (#4914): the same read of `@effect/tsgo`'s manifest field, and
		// the session-start line that prints the TypeScript package version.
		// 20 -> 27 (#5504): the external `@typescript/native` manifest's version
		// field (read, type-checked, major-parsed), the `NativeTypeScriptLsp` and
		// alias result `version` members, and the native launch's session-start
		// line; none is a pi-lens generation identity.
		// 27 -> 26 (#5980): the two manifest reads drop their `let version`
		// declarations; `findTsserverPath`'s `{ version?: unknown }` type adds one.
		"clients/lsp/servers/typescript.ts": 26,
		"clients/lsp/workspace-diagnostics-cache.ts": 6,
		"clients/mcp/ipc.ts": 15,
		"clients/metrics-history.ts": 3,
		"clients/module-report.ts": 1,
		"clients/mutation-attribution.ts": 5,
		"clients/mutation-bridge.ts": 2,
		"clients/ndjson-logger.ts": 7,
		// #4169: 4 -> 6. The rebind helper adds a `version` parameter and its
		// `getProcessSingleton(family, version, …)` argument — the singleton
		// family's shape version, not a monotonic generation.
		"clients/process-bridge.ts": 6,
		"clients/process-singletons.ts": 10,
		// #5258: the stored snapshot field is named `version`.
		"clients/project-diagnostics/cache.ts": 3,
		"clients/project-diagnostics/runner-adapters/trivy.ts": 2,
		"clients/project-diagnostics/scanner.ts": 2,
		"clients/project-diagnostics/types.ts": 2,
		// #5984: 17 -> 19. The sequence-index meta writer checks the existing
		// meta's schema version and writes the current version field.
		"clients/project-snapshot.ts": 19,
		"clients/read-bridge.ts": 2,
		// #3873: the persisted read-set's own schema `version` on the
		// `read_guard_branch_retained` row (`payloadVersion`), not a generation.
		"clients/read-guard-branch.ts": 5,
		"clients/read-guard.ts": 3,
		"clients/review-graph/builder.ts": 27,
		"clients/review-graph/types.ts": 1,
		"clients/runtime-session.ts": 8,
		"clients/runtime-turn.ts": 1,
		// #3873: the sidecar envelope's schema `version` (and the version a
		// migrated file was written at) on `session_handoff_adopt`, not a
		// generation.
		"clients/session-scope.ts": 5,
		"clients/session-state-store.ts": 6,
		// 19 -> 52 (#3655): the pnpm/yarn lockfile readers thread each
		// supplier's resolved `version` (params, `.version` fields, and the
		// shared version verdict) through the same agreement comparison.
		// Same sense — lockfile resolved versions, not generations.
		// 52 -> 64 (#3656 review): `stripPnpmPeerSuffix` scans a lockfile
		// resolved version string for its peer-context suffix; same sense.
		"clients/tool-agreement.ts": 64,
		"clients/turn-summary.ts": 2,
		"clients/warm-attach.ts": 4,
		"clients/widget-state.ts": 5,
		"clients/word-index.ts": 5,
		"tools/lens-diagnostics.ts": 1,
		"tools/lens-diagnostics-snapshot.ts": 1,
		"mcp/server.ts": 7,
		"index.ts": 4,
	},
	warning: {
		// #3576: 63 -> 65. The quickfix pass's session check skips the loop's
		// `warning` like its sibling skips (its id and its file as the ledger
		// subject); the loop variable is not this fix's to rename.
		// #3541: 65 -> 69. The actionable fix keys its expected content by
		// `warning.filePath`, and reports a stale fix, a multi-file fix and a
		// resource-operation fix under `warning.id`; all four read the loop's
		// actionable-warning record, which the file names throughout.
		"clients/actionable-warnings.ts": 69,
		"clients/ast-grep-client.ts": 4,
		"clients/code-quality-warnings.ts": 32,
		// #6680: the severity-rank table's `warning` key — the literal LSP
		// severity tier name (AuxiliarySeverityName), unavoidable as a Record
		// key over that tier union; the string-literal tier uses are blanked
		// and uncounted.
		"clients/dispatch/auxiliary-summary.ts": 1,
		"clients/dispatch/runners/rubocop.ts": 1,
		"clients/dispatch/runners/shellcheck.ts": 1,
		"clients/dispatch/runners/swiftlint.ts": 1,
		"clients/dispatch/runners/vale.ts": 1,
		"clients/dispatch/utils/format-utils.ts": 2,
		"clients/module-report.ts": 2,
		"clients/pipeline.ts": 6,
		"clients/project-diagnostics/runner-adapters/call-graph-impact.ts": 1,
		"clients/runtime-agent-end.ts": 6,
		// 16 -> 18 (#4617): the code-quality advisory cites the `filePath` of each
		// kept `warning` the report was built from, so the loop variable is read
		// twice more.
		"clients/runtime-turn.ts": 18,
		"clients/secret-findings.ts": 3,
		"clients/widget-state.ts": 1,
		"tools/ast-grep-search.ts": 6,
		"tools/lens-diagnostics.ts": 7,
		"tools/lsp-diagnostics-rows.ts": 1,
		"tools/lsp-diagnostics.ts": 1,
	},
};

describe("glossary synonym-retirement sweep (#3259)", () => {
	it(
		"parses the complete glossary and pins its identifier population",
		() => {
			const glossary = parseGlossary();
			expect([...glossary.keys()]).toEqual(EXPECTED_GLOSSARY_TERMS);
			const terms = identifierTerms(glossary);
			expect(terms).toEqual(EXPECTED_IDENTIFIER_TERMS);
			// An exemption for a spelling the glossary no longer retires is stale.
			for (const term of UNCOUNTED_TERMS) expect(terms, term).toContain(term);
			const counted = terms.filter((term) => !UNCOUNTED_TERMS.includes(term));
			const counts = census(counted, PINS);
			// Vacuity floor (#1718): the ceilings below are one-sided, so a census
			// whose counter broke would read zero everywhere and pass every term.
			assertNonEmptyScan(
				"glossary census live identifier uses",
				Object.values(counts)
					.flatMap((files) => Object.values(files))
					.reduce((sum, count) => sum + count, 0),
				500,
			);
			for (const term of counted) {
				const audit = auditSymbolCounts({
					sweepName: `glossary retired identifier ${term} (#3259)`,
					counts: counts[term] ?? {},
					pinned: PINS[term] ?? {},
					oneSided: true,
					remediation: `A new or changed use of retired glossary identifier ${term} is not pinned. Rename or route it; only then raise its per-file pin. A pin for a file the scan no longer reads is stale: delete the row. Refs #3259.`,
				});
				expect(audit.problems, term).toEqual([]);
			}
			// Every pinned term is a counted one: a table for an uncounted or
			// unknown spelling would be a dead pin.
			expect(
				Object.keys(PINS).filter((term) => !counted.includes(term)),
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("pins the retired-in-one-sense terms with their glossary owners", () => {
		// Prevents #3279 G-3279-2: the canonical-collision exclusion is the
		// census's widest hole, so it must be a derived, pinned list with an
		// owning module per term — not a prose table in a PR body that can
		// carry a wrong owner or miss a row.
		expect(retiredInOneSense(parseGlossary())).toEqual(
			EXPECTED_RETIRED_IN_ONE_SENSE,
		);
		// That every pinned row is actually excluded from the census is asserted
		// once, by `excludes canonical spellings from the global retirement
		// census`, which loops this same pin.
	});

	it("derives a new canonical collision and its owner from the glossary", () => {
		// The derivation is real logic, not a restatement of the pin: a scratch
		// glossary that promotes a currently retired-only spelling to a
		// canonical bullet must appear in the report with that bullet's owner.
		const scratch = [
			"## Glossary",
			"- **advisory** — tier; owned by `clients/finding-delivery-gate.ts`; retires `warning`.",
			"- **warning** — promoted; owned by `clients/actionable-warnings.ts`; retires `note`.",
			"Where two spellings",
		].join("\n");
		expect(retiredInOneSense(parseGlossary(scratch))).toEqual([
			{
				term: "warning",
				owner: "clients/actionable-warnings.ts",
				retiredBy: ["advisory"],
			},
		]);
	});

	it("rejects malformed retirement declarations loudly", () => {
		// Prevents #3279 G-3279-1: a typo such as `retires:` must not
		// self-excuse a glossary family from the governed population.
		const malformed =
			"## Glossary\n- **scratch** — probe; retires: `phantom`.\nWhere two spellings";
		expect(() => parseGlossary(malformed)).toThrow(
			/malformed glossary retirement declaration/,
		);
		// The sibling direction: a declaration that matches the grammar but
		// names no backticked synonym would contribute an empty family.
		const synonymless =
			"## Glossary\n- **scratch** — probe; retires nothing at all.\nWhere two spellings";
		expect(() => parseGlossary(synonymless)).toThrow(
			/no parsed retired synonyms/,
		);
	});

	it("excludes canonical spellings from the global retirement census", () => {
		// Prevents #3279 G-3279-2: a canonical `diagnostic` identifier must
		// remain valid even when another concept retires that spelling. The
		// control below proves the counter itself still sees such a token, so
		// the exclusion is a policy choice and not a broken detector.
		const glossary = parseGlossary();
		const terms = identifierTerms(glossary);
		for (const { term } of EXPECTED_RETIRED_IN_ONE_SENSE) {
			expect(terms, term).not.toContain(term);
		}
		expect(countIdentifier("const diagnostic = 1;", "diagnostic")).toBe(1);
	});

	it("uses identifier boundaries, not substring matching", () => {
		const source = stripSource(
			"const blockerCount = 1; const blocker = blockerCount; obj.blocker;",
			{ strings: "blank" },
		);
		expect(countIdentifier(source, "blocker")).toBe(2);
	});

	it("ignores comments, strings, and template text but counts interpolation code", () => {
		const source = stripSource(
			"// warning\n/* warning */ const a = 'warning'; const b = `warning`; const c = `\${warning}`;",
			{ strings: "blank" },
		);
		expect(countIdentifier(source, "warning")).toBe(1);
	});
});
