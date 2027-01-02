/**
 * #2523 AC1: no NEW unbounded `await` on a pi hook path, and no NEW
 * hand-rolled timeout race anywhere in the shipped tree.
 *
 * ## The defect this guards
 *
 * `wrapSessionEventHandler` (`clients/session-event-guard.ts`) absorbs a
 * stale-ctx throw and adds NO deadline and NO abort. Every bound in the
 * codebase lived at a LEAF — a spawn timeout, an LSP wait — so a dependency
 * that wedged BEFORE reaching the leaf was unreachable by all of them.
 * #2523's probes against the real handlers measured the consequence: a wedged
 * dependency on `turn_end` never returned (400 000 ms harness ceiling), and
 * with the ambient abort fired at t=2 s exactly as `index.ts` wires it,
 * `still-blocked after 30011ms` — Escape does not release the hook.
 *
 * `bounded()` (`clients/deadline-utils.ts`) is the fix primitive: it takes
 * BOTH bounds and its type refuses one without the other. This sweep is what
 * makes the primitive load-bearing rather than optional.
 *
 * ## Two families, one table
 *
 * 1. **`hook-await`** — every `await` in `index.ts`, `clients/runtime-*.ts`,
 *    `mcp/server.ts` and `clients/mcp/session.ts`, the four places a
 *    registered hook handler and its direct deps live. Wrapped in
 *    `bounded()`, or written down here.
 * 2. **`hand-rolled-race`** — every `Promise.race` or `Promise.any`, every
 *    `new Promise` that arms a timer and is more than a plain delay, and
 *    every `Promise` or `setTimeout` reference the scan cannot classify
 *    (#6387), anywhere in `clients/`, `index.ts`, `mcp/` or `tools/`, outside `deadline-utils.ts`
 *    itself. `bounded()` must become THE one bound primitive rather than a
 *    new sibling of the scattered idioms, so a NEW hand-rolled race is
 *    forbidden from today even though the existing ones are not migrated in
 *    this slice.
 *
 * ## Why the await scan over-includes, deliberately
 *
 * Not every `await` in those four groups is hook-reachable: a slash command
 * in `index.ts` and an MCP tool-request handler in `mcp/server.ts` are not. A
 * real reachability walk was considered and rejected for slice 1.
 * `tests/support/session-state-scan.ts` already documents why an unrestricted
 * call-graph walk answers a different question ("walking EVERY call out of
 * `handleSessionStart` would drag in most of the codebase"), and a walk that
 * follows only SOME edges — bare calls but not methods, not callbacks, not
 * dynamic imports — produces false NEGATIVES, which for a guard is the
 * direction that fails silently.
 *
 * So the scan over-includes WITHIN the files it walks, and the table records
 * the judgement. Each entry names WHICH hook's budget the await spends, or
 * says that none applies and why. That is a fact a reviewer can check against
 * the source; a reachability heuristic's silence is not.
 *
 * ## The walked file set, and the widening slice 2 added
 *
 * Round 1's header claimed "over-inclusion is the safe direction for a guard"
 * without saying that the FILE SET was a partial walk of its own (#2530 review
 * F6): hook work reached through a helper MODULE left the scan's view
 * entirely. Slice 2's first attempt at closing that listed SIX module names by
 * hand — which is defect shape 34, a guard that enumerates spellings. The
 * reviewer planted 18 unbounded awaits in `clients/observed-mutation.ts` and
 * 148 in `clients/lsp/index.ts` — modules that same PR labelled hook-reached —
 * and the sweep stayed green (#2557 review F4).
 *
 * The set is now DERIVED from the import graph: {@link hookHelperModules}
 * resolves every relative specifier in the four hook-handler groups and
 * returns what they reach in ONE hop. That is **202** modules today, holding
 * **1255** unbounded awaits, against the six hand-picked modules' 100 — and
 * the hand-picked list included `clients/dispatch/dispatcher.ts`, which is not
 * even a one-hop import (it is reached through `clients/dispatch/
 * integration.ts`), so it was both under- and mis-inclusive.
 *
 * {@link HELPER_UNBOUNDED_MODULES} registers every one of those modules that
 * holds at least one, through the kit's own `auditRegistry`. Zero-count modules
 * are not listed and do not need to be: one gaining an await appears in the
 * measured set and fails as an unaccounted entry. The granularity is
 * per-MODULE rather than per-occurrence deliberately — 1255 `EXEMPT_SITES`
 * entries whose `reason` would all read "slice 3 owns bounding this" is the
 * hand-maintained mirror AGENTS.md's single-source rule exists to prevent.
 * The list holds no counts (#6207): a count cannot tell "bounded one, added
 * one" from "changed nothing", and re-pinning it was the cost of every change
 * that moved an await. The list shrinks to nothing as #2523 threads the hook
 * signal into the deps types, which is the structural answer a file list only
 * approximates.
 *
 * ## A third family: every `bounded()` call, and where its signal comes from
 *
 * `bounded()`'s `signal` is a REQUIRED property typed `AbortSignal |
 * undefined` — the key must be written, so a deadline-only call cannot
 * compile, but a seam holding an optional signal may pass it straight through
 * and then run on ONE live bound whenever the caller genuinely had none.
 * {@link BOUNDED_CALL_SITES} registers every shipped call with the provenance
 * of its signal, so that set cannot grow without someone writing down why. It
 * replaces round 1's `NEVER_ABORTED` sentinel, which enumerated the same fact
 * by making callers name a constant — a SECOND concept for behaviour
 * `bounded()` already had, on an issue whose premise is that one primitive
 * replaces the private copies (#2557 review F2).
 *
 * ## The table is a BASELINE, deliberately
 *
 * Every entry below is today's tree, owned by `#2523 slice 2` — the slice
 * that actually bounds these awaits and folds the hand-rolled races into
 * `bounded()` (AC3-AC8). Slice 1 changes no hook's behavior. The value
 * shipped here is the RATCHET: entry N+1 cannot be added silently. #2523 says
 * it in as many words — "slice 1's red output is the worklist".
 *
 * Keys are content-derived, never line numbers (#2487): a line inserted
 * elsewhere in `index.ts` must not re-key 29 exemptions, and a textual merge
 * of two such re-keys can land a WRONG number with no conflict marker. The
 * key IS `stableOccurrenceKey` — the kit's own function over the RAW lines —
 * with one neighbourhood suffix; see {@link awaitOccurrenceKey} for what that
 * suffix buys and what it costs.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	type HookBudgetKey,
	HOOK_WALL_BUDGET_MS,
	isHookBudgetKey,
} from "../../clients/hook-budgets.js";
import {
	awaitOccurrenceKey,
	DEFINITION_FILE,
	findBoundedCallLines,
	findBoundedReferenceLines,
	findBoundedCalls,
	findHandRolledRaceLines,
	findUnboundedAwaitLines,
	hookHelperModules,
	hookPathFiles,
	localImportTargets,
	scanBoundedCallForms,
	scanFiles,
	shippedSourceFiles,
} from "../support/hook-await-scan.js";
import {
	auditRegistry,
	auditSymbolCounts,
	assertSortedRegistry,
	codeMatches,
	relativePosix,
	stripSource,
} from "../support/sweep-kit.js";
import { turnEndModules } from "../support/turn-end-modules.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);

/**
 * Whose budget an unbounded await spends.
 *
 * A {@link HookBudgetKey} is the load-bearing case: it asserts the await runs
 * under that hook, and the assertion is checked — every value here must be a
 * key of `HOOK_WALL_BUDGET_MS`, so a renamed hook family breaks this table
 * instead of leaving it quietly wrong.
 *
 * The two non-hook cases are stated rather than smuggled in as an invented
 * budget:
 * - `"off-hook"` — not reachable from any registered hook handler at all: a
 *   slash-command body, an MCP tool-REQUEST handler, a CLI entry point. The
 *   await scan over-includes on purpose (see the header); this is where that
 *   shows. Every `hand-rolled-race` entry is `off-hook` unless the race sits
 *   on a hook path.
 * - `"unbudgeted-hook"` — reachable from a registered hook that #2523's
 *   contract gives no wall budget (`tool_call`, `resources_discover`,
 *   `message_end`). Recorded as a gap, not papered over with a number nobody
 *   agreed to.
 */
type AwaitSite = HookBudgetKey | "off-hook" | "unbudgeted-hook";

interface SweepExemption {
	/** Which scan flagged it. */
	family: "hook-await" | "hand-rolled-race";
	/** Which hook's budget it spends. */
	site: AwaitSite;
	/** Why it is still unbounded. Checked for length by `auditRegistry`. */
	reason: string;
	/** The issue that owns closing it. */
	owner: string;
}

/**
 * Known imprecision, stated rather than hidden — the
 * `SWEEP_HEURISTIC_LIMITS` convention from
 * `tests/support/session-state-scan.ts`.
 */
export const SWEEP_HEURISTIC_LIMITS = [
	"Line-granular, not expression-granular. A line carrying two awaits is ONE " +
		"flagged occurrence, and it counts as bounded only if EVERY await on it " +
		"is (the strict direction: `await bounded(a) + await raw()` stays red).",
	"No reachability walk. Every await in the four scanned file groups is a " +
		"candidate; whether a site is actually on a hook path is recorded in the " +
		"exemption table's `site` field, which a reviewer checks against the " +
		"source. Over-inclusion WITHIN those files is the safe direction.",
	"The helper walk is ONE import hop from the four hook-handler groups, not " +
		"the transitive closure. index.ts alone reaches most of clients/ " +
		"transitively, so the closure is 'the codebase' — a whole-repo " +
		"unbounded-await ratchet, a much larger promise than #2523's and one " +
		"whose numbers no reviewer could check. One hop is the set a hook " +
		"handler calls DIRECTLY, which is where the work a hook awaits lives. A " +
		"module reached only at two hops (clients/dispatch/dispatcher.ts, via " +
		"clients/dispatch/integration.ts) is therefore NOT counted here.",
	"The helper family is keyed per-MODULE COUNT, not per occurrence. A count " +
		"cannot tell 'bounded one, added one' from 'changed nothing' — only the " +
		"four hook-handler groups get per-line keys. The trade buys a table of " +
		"~75 numbers instead of ~1255 exemption entries whose reason would all " +
		"read 'slice 3 owns bounding this', which is the hand-maintained mirror " +
		"the single-source rule exists to prevent. #2523's deps-type threading " +
		"removes the need for the coarser half.",
	"A whole `import type …` / `export type …` DECLARATION is excluded from " +
		"the helper walk (#2557 review friction) — a type edge is not a call. " +
		'A MIXED clause (`import { type A, b } from "…"`) is NOT excluded: the ' +
		"declaration itself does not start with `type`, and `b` is a real value " +
		"import, so the module genuinely is called into. The detector does not " +
		"walk INSIDE a multi-line clause for a per-specifier `type` modifier — " +
		"only the declaration's own leading keyword decides it, which is the " +
		"same 'over-inclusion within a file is the safe direction' trade the " +
		"line-granular limit above states: a mixed clause with every named " +
		'specifier `type`-prefixed (`import { type A, type B } from "…"`, no ' +
		"plain specifier at all) still counts as reached, because nothing here " +
		"parses the specifier list.",
	"The `bounded()` call registry does NOT decide whether a call's `signal` " +
		"argument can be `undefined`. That is a type question, and a regex for " +
		"`??`/`||`/`undefined` would call `signal: options.signal` — the " +
		"bootstrap seam, whose parameter is optional and which is the single " +
		"most important site — clean, the false-negative direction a guard must " +
		"never take. EVERY call is registered instead, and its entry states " +
		"where its signal comes from.",
	"`bounded()` is recognised SYNTACTICALLY, by call shape. A helper that " +
		"wraps `bounded()` one level down reads as unbounded here and needs an " +
		"exemption naming the wrapper — mechanically visible, unlike a walk that " +
		"would silently call it clean.",
	"Exactly ONE call shape counts as bounded: `bounded(...)` (#2530 round 3 " +
		"F1). Round 1 also accepted a `withDeadline`/`withTimeout`/`withBudget`/" +
		"`withinRemaining` call whenever the word `signal` appeared anywhere in " +
		"its own parentheses — but none of those helpers takes a `signal` " +
		"parameter at all, so the match was pure text: `withBudget(sweep(cwd, " +
		"{ signal }), 500)` read as bounded because `signal` named the WRAPPED " +
		"work's argument, not anything reaching the race that decides how long " +
		"this await waits. That is the exact deadline-only hole #2523 exists to " +
		"close, reopened by substring. Zero sites in the scanned tree relied on " +
		"it (measured: the flagged set is identical with or without the " +
		"allowance). A bare `Promise.race`/`Promise.any` is NOT accepted even " +
		"when `signal` appears in it: a signal-only race is the mirror image " +
		"of the deadline-only defect this guard exists for, and a new race is " +
		"forbidden by the hand-rolled-race family anyway.",
	"A module reached only through ANOTHER helper is still outside both scans, " +
		"so a hook whose work moves two hops out leaves the guard's view until " +
		"someone widens the walk. #2523's deps-type threading is the structural " +
		"answer — it follows the work across module boundaries in a way an " +
		"import-graph radius cannot — and until it lands the one-hop set is the " +
		"screen.",
	"The hand-rolled-race scan flags every `Promise.race` and `Promise.any`, " +
		"timer in view or not, and every reference to `Promise` or `setTimeout` " +
		"it cannot classify (#6387). It admits a `new Promise` that names no " +
		"timer, so a race built from a settle function that leaves its executor, " +
		"or from a helper that arms the timer inside it, is not seen. It also " +
		"admits a plain delay: one `setTimeout` that alone can settle the " +
		"promise. `scripts/` is outside the scan, because it does not ship.",
	"Comments and string literals are blanked first (`stripSource`), so an " +
		"`await` or a `Promise.race` named in prose or inside a string is not a " +
		"call.",
] as const;

/**
 * {@link occurrenceKeys} output -> the judgement about that exact occurrence.
 *
 * When a genuine edit to a flagged line invalidates a key (not a line
 * inserted elsewhere — that churn is what content keying removes), the
 * failing test prints the key the scan now computes; paste it in with a
 * reason, or wrap the call in `bounded()` and delete the entry.
 *
 * A merge that shifts many keys at once (a line inserted near several
 * flagged sites) does not have to be re-keyed by hand: run
 * `node scripts/rekey-hook-await-exemptions.mjs` — it recomputes every
 * entry's key from the live scan and rewrites only keys whose
 * `rel[#symbol]:hash` head (everything before `~context`) still matches
 * exactly one current occurrence; anything else — a genuinely changed line,
 * a removed one, or an ambiguous duplicate — is refused and left for a
 * human (#2530 round 3 F6, tightened round 4 F1: a head match, not a
 * count-matched zip, is what makes a rewrite safe).
 */
const EXEMPT_SITES: Readonly<Record<string, SweepExemption>> = {
	"clients/mcp/session.ts#getMcpSessionContext:3ab92062~01e3e700": {
		family: "hook-await",
		site: "session_start",
		reason:
			"MCP host parity (#2523 AC8): `getMcpSessionContext` awaits the " +
			"analyzer bootstrap that both `runSessionStart` and " +
			"`runTurnEnd` go through. The MCP adapter calls the same " +
			"handlers index.ts does and needs the same bounds.",
		owner: "#2523 slice 2",
	},
	"clients/mcp/session.ts#runSessionStartImpl:1304e7b3~e7e844f0": {
		family: "hook-await",
		site: "session_start",
		reason:
			"MCP host parity (AC8): the standalone MCP server's " +
			"session_start entry calls `handleSessionStart` with no " +
			"deadline and no signal, exactly like index.ts:2151.",
		owner: "#2523 slice 2",
	},
	"clients/mcp/session.ts#runSessionStartImpl:fceb216b~73c6239d": {
		family: "hook-await",
		site: "session_start",
		reason:
			"MCP host parity (AC8): the standalone MCP server's " +
			"session_start entry calls `handleSessionStart` with no " +
			"deadline and no signal, exactly like index.ts:2151.",
		owner: "#2523 slice 2",
	},
	"clients/mcp/session.ts#runTurnEnd:94e0a7e1~4be0ece0": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"MCP host parity (AC8): the queued `runTurnEnd` wrapper awaits " +
			"`runTurnEndNow`; the queue's wait bound is an admission bound, " +
			"not a work bound.",
		owner: "#2523 slice 2",
	},
	"clients/mcp/session.ts#runTurnEndForIpcNow:6bfa417c~ce21a427": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"MCP host parity (AC8): the IPC turn-end entry reached from " +
			"mcp/server.ts's socket handler; the same unbounded " +
			"`handleTurnEnd` sits beneath it.",
		owner: "#2523 slice 2",
	},
	"clients/mcp/session.ts#runTurnEndForIpcNow:fceb216b~daa7001c": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"MCP host parity (AC8): the IPC turn-end entry reached from " +
			"mcp/server.ts's socket handler; the same unbounded " +
			"`handleTurnEnd` sits beneath it.",
		owner: "#2523 slice 2",
	},
	"clients/mcp/session.ts#runTurnEndNowImpl:e40e5ae4~fa5d8081": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"MCP host parity (AC8): `runTurnEndNow` calls `handleTurnEnd` " +
			"unbounded. `TURN_END_QUEUE_WAIT_MS` bounds ADMISSION to the " +
			"queue, not the work it admits — #2523 says so explicitly.",
		owner: "#2523 slice 2",
	},
	"clients/mcp/session.ts#runTurnEndNowImpl:fceb216b~04fda1bd": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"MCP host parity (AC8): `runTurnEndNow` calls `handleTurnEnd` " +
			"unbounded. `TURN_END_QUEUE_WAIT_MS` bounds ADMISSION to the " +
			"queue, not the work it admits — #2523 says so explicitly.",
		owner: "#2523 slice 2",
	},
	"clients/mcp/session.ts#withMcpLspIdleWindow:ba6c63b2~539bb4dc": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"MCP LSP idle-window wrapper (#5700): awaits the unit its caller " +
			"passes, a `tools/call` request (off-hook) or the warm `analyze` route " +
			"(a hook client waits on it). Labelled with the stricter of the two, " +
			"`turn_end`, as the warm analyze await was before the wrapper.",
		owner: "#5700",
	},
	"clients/runtime-agent-end.ts#drainAgentEnd:0e5eaed5~b2556cb0": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"`resyncLspFile` after a deferred write: the LSP touch has its " +
			"own wait bound, the resync above it does not. #3528 r1 F1 and " +
			"#3576 run it through the drain's session and LSP-service guard " +
			"(`syncDrainWrite`, same await).",
		owner: "#2523 slice 2",
	},
	"clients/runtime-agent-end.ts#drainAgentEnd:1f35703b~52cc4490": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"`applyConservativeActionableWarningFixes` — #2523's " +
			"agent_settled list (runtime-agent-end.ts:871): count-capped at " +
			"5 fixes, with no time bound at all.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-agent-end.ts#drainAgentEnd:3595d62d~d453dc5f": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"`resyncLspFile` after a deferred write: the LSP touch has its " +
			"own wait bound, the resync above it does not. #3528 r1 F1 and " +
			"#3576 run it through the drain's session and LSP-service guard " +
			"(`syncDrainWrite`, same await).",
		owner: "#2523 slice 2",
	},
	"clients/runtime-agent-end.ts#drainAgentEnd:458b366b~893f7563": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"#3529's post-exit `resyncLspFile` of a fresh stamped read, run only " +
			"while the drain's session (#3528 r1 F1) and LSP service (#3576) " +
			"are current, inside a `void`-launched task the hook never awaits " +
			"(it starts after `agent_settled`'s `bounded()` gave up on the " +
			"phase). The resync races its own touch against the LSP sync " +
			"budget. #3576 re-keyed it: the same await, through `syncDrainWrite`.",
		owner: "#3529",
	},
	"clients/runtime-agent-end.ts#drainAgentEnd:70abab7e~0e2c385e": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"`getAutofixClients()` -> `loadBootstrapClients()` — #2523 " +
			"names this exact site (runtime-agent-end.ts:347) as " +
			"agent_settled's unbounded analyzer bootstrap.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-agent-end.ts#drainAgentEnd:846909f2~82252dcb": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"The format phase (`runFormatPhase` per file, joined by " +
			"`Promise.all`) — #2523 AC6's aggregate formatter budget lands " +
			"here. `runFormattersWithConcurrency` is a sequential loop with " +
			"per-item 30s timers, no aggregate cap and no signal in the " +
			"race; the 3-wedged-formatter probe measured `still-blocked " +
			"after 45011ms`.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-agent-end.ts#drainAgentEnd:b286e9d9~d7dca7aa": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"`runAutofix` through `runInFileProject` on the deferred drain: " +
			"per-runner spawn timeouts exist at the leaf, nothing bounds the " +
			"phase above them. #3506 hands it a hold on pi's per-file mutation " +
			"queue, which each fixer branch enters after its resolver (same " +
			"await, same key).",
		owner: "#2523 slice 2",
	},
	"clients/runtime-agent-end.ts#drainAgentEnd:b8100bef~7c97ebe3": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"#3576 R1: once the drain's session or LSP service was replaced, " +
			"`syncDrainWrite` resyncs only a document a live client of the " +
			"current service already holds (`resyncGitChangedFiles`): it never " +
			"builds a service or spawns, and each resync is one bounded notify " +
			"write, at most four per drift pass. The pass above it has no " +
			"aggregate bound, like the live resync it replaces.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-agent-end.ts#drainAgentEnd:f0b9e5ad~c7623832": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"The format phase (`runFormatPhase` per file, joined by " +
			"`Promise.all`) — #2523 AC6's aggregate formatter budget lands " +
			"here. `runFormattersWithConcurrency` is a sequential loop with " +
			"per-item 30s timers, no aggregate cap and no signal in the " +
			"race; the 3-wedged-formatter probe measured `still-blocked " +
			"after 45011ms`.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-coordinator.ts#RuntimeCoordinator:3c12c7a8~57154c42": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"The turn-end cascade settle wait: `withDeadline` at 5000ms with NO " +
			"abort arm — #2523's `bounded but no abort race` list. 5000ms " +
			"alone also exceeds turn_end's whole 3000ms budget.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#buildOrRefreshWordIndex:0ae65eec~ea7fbd17": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Word-index build/refresh on session_start (#162): a dynamic " +
			"import plus an O(project-files) build. `buildWordIndexAsync` " +
			"yields cooperatively (WORD_INDEX_BUILD_YIELD_BUDGET_MS 8ms) " +
			"but has no total bound.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#buildOrRefreshWordIndex:2ab50d76~c76a94fd": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Word-index build/refresh on session_start (#162): a dynamic " +
			"import plus an O(project-files) build. `buildWordIndexAsync` " +
			"yields cooperatively (WORD_INDEX_BUILD_YIELD_BUDGET_MS 8ms) " +
			"but has no total bound.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#buildOrRefreshWordIndex:9cf28eab~131af13f": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Word-index build/refresh on session_start (#162): a dynamic " +
			"import plus an O(project-files) build. `buildWordIndexAsync` " +
			"yields cooperatively (WORD_INDEX_BUILD_YIELD_BUDGET_MS 8ms) " +
			"but has no total bound.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#buildOrRefreshWordIndex:9cf28eab~ae5bd070": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Word-index build/refresh on session_start (#162): a dynamic " +
			"import plus an O(project-files) build. `buildWordIndexAsync` " +
			"yields cooperatively (WORD_INDEX_BUILD_YIELD_BUDGET_MS 8ms) " +
			"but has no total bound.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#buildOrRefreshWordIndex:b0d4d07b~184f95fd": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Word-index build/refresh on session_start (#162): a dynamic " +
			"import plus an O(project-files) build. `buildWordIndexAsync` " +
			"yields cooperatively (WORD_INDEX_BUILD_YIELD_BUDGET_MS 8ms) " +
			"but has no total bound.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#collectTodoBaselineItems:1662b38a~5fce0ef1": {
		family: "hook-await",
		site: "session_start",
		reason:
			"TODO-baseline collection on session_start. `yieldIfOverBudget` " +
			"yields the event loop so the host stays responsive; it does " +
			"not bound how long the scan takes.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#collectTodoBaselineItems:8f714b6e~2567c228": {
		family: "hook-await",
		site: "session_start",
		reason:
			"TODO-baseline collection on session_start. `yieldIfOverBudget` " +
			"yields the event loop so the host stays responsive; it does " +
			"not bound how long the scan takes.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#collectTodoBaselineItems:c41e7059~85944564": {
		family: "hook-await",
		site: "session_start",
		reason:
			"TODO-baseline collection on session_start. `yieldIfOverBudget` " +
			"yields the event loop so the host stays responsive; it does " +
			"not bound how long the scan takes.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#demandBootstrapDeps:87590bfa~8bddbc42": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`demandBootstrapDeps` — the analyzer-bootstrap request every " +
			"session_start scan goes through.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:00bf3cfe~e7dded71": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Deferred log/retention cleanup (#1019): the session-start sweep " +
			"runs inside a setImmediate whose async callback nothing in the " +
			"hook awaits, so the hook's wall budget never spends on it. Its " +
			"only failure path is a counted dbg record (#5702).",
		owner: "#5702",
	},
	"clients/runtime-session.ts#handleSessionStart:2a60d0e5~dbbbc4f4": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`handleSessionStart`'s own body: startup-scan context, " +
			"language profile, word index, LSP config load and the two warm " +
			"ignitions, awaited in sequence with no aggregate bound. This " +
			"IS the 5000ms budget's contents.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:2c3fa403~ec8628b8": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Session-start summary: go and rust availability probes, 3000ms " +
			"each and sequential, re-armed on every full session_start " +
			"(#2523's `bounded but no abort race` list).",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:41aec4d4~502541ac": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`handleSessionStart`'s own body: startup-scan context, " +
			"language profile, word index, LSP config load and the two warm " +
			"ignitions, awaited in sequence with no aggregate bound. This " +
			"IS the 5000ms budget's contents.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:54759b53~eacdc51d": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`handleSessionStart`'s own body: startup-scan context, " +
			"language profile, word index, LSP config load and the two warm " +
			"ignitions, awaited in sequence with no aggregate bound. This " +
			"IS the 5000ms budget's contents.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:55cb0cea~03812217": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`handleSessionStart`'s own body: startup-scan context, " +
			"language profile, word index, LSP config load and the two warm " +
			"ignitions, awaited in sequence with no aggregate bound. This " +
			"IS the 5000ms budget's contents.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:709d55d3~8ab15d67": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`handleSessionStart`'s own body: startup-scan context, " +
			"language profile, word index, LSP config load and the two warm " +
			"ignitions, awaited in sequence with no aggregate bound. This " +
			"IS the 5000ms budget's contents.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:76793e0f~10f7b86c": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`handleSessionStart`'s own body: startup-scan context, " +
			"language profile, word index, LSP config load and the two warm " +
			"ignitions, awaited in sequence with no aggregate bound. This " +
			"IS the 5000ms budget's contents.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:78322ab0~6c959e54": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`handleSessionStart`'s own body: startup-scan context, " +
			"language profile, word index, LSP config load and the two warm " +
			"ignitions, awaited in sequence with no aggregate bound. This " +
			"IS the 5000ms budget's contents.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:957b92e7~45615f2b": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`handleSessionStart`'s own body: startup-scan context, " +
			"language profile, word index, LSP config load and the two warm " +
			"ignitions, awaited in sequence with no aggregate bound. This " +
			"IS the 5000ms budget's contents.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:bbb6aaed~a993503c": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Session-start summary: go and rust availability probes, 3000ms " +
			"each and sequential, re-armed on every full session_start " +
			"(#2523's `bounded but no abort race` list).",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:cd0c710f~652f281b": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`readSequenceAndHydrateFreshSnapshot` from the full-mode path: its " +
			"only await, of `readSequenceWithBudget`, runs under `bounded()` " +
			"inside the helper (registered in BOUNDED_CALL_SITES); a wrapper " +
			"one level down reads as unbounded to this line scan.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:d7493ff5~a42f4a7e": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`readSequenceAndHydrateFreshSnapshot` from the quick-mode " +
			"snapshot-root path: its only await, of `readSequenceWithBudget`, " +
			"runs under `bounded()` inside the helper (registered in " +
			"BOUNDED_CALL_SITES); a wrapper one level down reads as unbounded " +
			"to this line scan.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#handleSessionStart:e20461cb~6148cbdf": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Session-start summary: go and rust availability probes, 3000ms " +
			"each and sequential, re-armed on every full session_start " +
			"(#2523's `bounded but no abort race` list).",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#igniteDominantLanguageWarm:4140740f~7a6aab16": {
		family: "hook-await",
		site: "session_start",
		reason:
			"LSP warm ignition on session_start (`igniteWarmFiles` / " +
			"`igniteDominantLanguageWarm`): file collection, dynamic " +
			"imports and per-file `touchFile` calls, none bounded above " +
			"their leaves.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#igniteDominantLanguageWarm:45016495~3dad128f": {
		family: "hook-await",
		site: "session_start",
		reason:
			"LSP warm ignition on session_start (`igniteWarmFiles` / " +
			"`igniteDominantLanguageWarm`): file collection, dynamic " +
			"imports and per-file `touchFile` calls, none bounded above " +
			"their leaves.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#igniteDominantLanguageWarm:65b03ede~e98aab9b": {
		family: "hook-await",
		site: "session_start",
		reason:
			"LSP warm ignition on session_start (`igniteWarmFiles` / " +
			"`igniteDominantLanguageWarm`): file collection, dynamic " +
			"imports and per-file `touchFile` calls, none bounded above " +
			"their leaves.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#igniteDominantLanguageWarm:82953f32~eca16c1c": {
		family: "hook-await",
		site: "session_start",
		reason:
			"LSP warm ignition on session_start (`igniteWarmFiles` / " +
			"`igniteDominantLanguageWarm`): file collection, dynamic " +
			"imports and per-file `touchFile` calls, none bounded above " +
			"their leaves.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#igniteDominantLanguageWarm:89bb48d4~29288f8c": {
		family: "hook-await",
		site: "session_start",
		reason:
			"LSP warm ignition on session_start (`igniteWarmFiles` / " +
			"`igniteDominantLanguageWarm`): file collection, dynamic " +
			"imports and per-file `touchFile` calls, none bounded above " +
			"their leaves.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#igniteDominantLanguageWarm:8e313ae2~487630d2": {
		family: "hook-await",
		site: "session_start",
		reason:
			"LSP warm ignition on session_start (`igniteWarmFiles` / " +
			"`igniteDominantLanguageWarm`): file collection, dynamic " +
			"imports and per-file `touchFile` calls, none bounded above " +
			"their leaves.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#igniteDominantLanguageWarm:bd07d2d4~f4ffd883": {
		family: "hook-await",
		site: "session_start",
		reason:
			"LSP warm ignition on session_start (`igniteWarmFiles` / " +
			"`igniteDominantLanguageWarm`): file collection, dynamic " +
			"imports and per-file `touchFile` calls, none bounded above " +
			"their leaves.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#igniteWarmFiles:4140740f~ebb30080": {
		family: "hook-await",
		site: "session_start",
		reason:
			"LSP warm ignition on session_start (`igniteWarmFiles` / " +
			"`igniteDominantLanguageWarm`): file collection, dynamic " +
			"imports and per-file `touchFile` calls, none bounded above " +
			"their leaves.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#igniteWarmFiles:65b03ede~d9e1b333": {
		family: "hook-await",
		site: "session_start",
		reason:
			"LSP warm ignition on session_start (`igniteWarmFiles` / " +
			"`igniteDominantLanguageWarm`): file collection, dynamic " +
			"imports and per-file `touchFile` calls, none bounded above " +
			"their leaves.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#igniteWarmFiles:f243aec9~487630d2": {
		family: "hook-await",
		site: "session_start",
		reason:
			"LSP warm ignition on session_start (`igniteWarmFiles` / " +
			"`igniteDominantLanguageWarm`): file collection, dynamic " +
			"imports and per-file `touchFile` calls, none bounded above " +
			"their leaves.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#probePrettierInstall:003d823f~c330dabd": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Managed-tool refresh and the prettier-install probe, scheduled " +
			"from session_start with no wall bound above the spawn.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#readSequenceWithBudget:6a41f834~db450158": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`readSequenceWithBudget`'s `withBudget` wait: a real budget with " +
			"NO abort arm. The caller's own `bounded()` at the same budget is " +
			"the abort backstop (see handleSessionStart); the hand-rolled " +
			"race itself is folded onto `withBudget`.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#scheduleDeferredToolProbes:ca89b6b8~8ef90162": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Deferred tool probes scheduled from session_start. The go/rust " +
			"availability probes are 3000ms each, sequential, and re-armed " +
			"on every full session_start — #2523's `bounded but no abort " +
			"race` list.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#scheduleDeferredToolProbesWithClients:4666a6c4~0bb843d4":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"Deferred tool probes scheduled from session_start. The go/rust " +
				"availability probes are 3000ms each, sequential, and re-armed " +
				"on every full session_start — #2523's `bounded but no abort " +
				"race` list.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleDeferredToolProbesWithClients:645f350d~bd859216":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"Deferred tool probes scheduled from session_start. The go/rust " +
				"availability probes are 3000ms each, sequential, and re-armed " +
				"on every full session_start — #2523's `bounded but no abort " +
				"race` list.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleManagedToolRefresh:2c87cafc~00391a5a": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Managed-tool refresh and the prettier-install probe, scheduled " +
			"from session_start with no wall bound above the spawn.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#scheduleManagedToolRefresh:8dbae112~49fd40bd": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Managed-tool refresh and the prettier-install probe, scheduled " +
			"from session_start with no wall bound above the spawn.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#scheduleStartupScans:3ca5dbcc~76bb3e52": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`scheduleStartupScans` / `scheduleStartupScansWithClients`: " +
			"the session_start scan fan-out and its bootstrap-dependency " +
			"resolution.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:0558e1b7~bc03be78":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:07db9a50~8a50c30d":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:156451e5~c3519908":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:19f6a911~bc03be78":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:2c64a178~b262f927":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:3373bfda~b262f927":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:3e1556d5~0401ab41":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:461c0d64~065b5322":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"The background task: the project-code admission, whose one wait is bounded in `readAdoptedProjectTrust` (500 ms), then the admitted analyzer. session_start does not await it.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:498f59ca~b262f927":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:4bdb1922~447b8e6b":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:5b570c81~8a50c30d":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:6059719b~a69fa0e5":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:79639cbb~7cf260f9":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:81d86b10~69884346":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:a7ab4c28~6ee68efd":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"`scheduleStartupScans` / `scheduleStartupScansWithClients`: " +
				"the session_start scan fan-out and its bootstrap-dependency " +
				"resolution.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:b29e379c~bc03be78":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:d6f3308b~7e7b1d10":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:dce32182~306f23d3":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:e28354af~0280fe82":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:e8384622~b262f927":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:f0b9e5ad~b7a44067":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:f1d60b5f~a664d1bb":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:f3178c48~b67d7877":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:f3e39dfa~b262f927":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:f67cf7ff~95882549":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-session.ts#scheduleStartupScansWithClients:f72b8c48~6555f454":
		{
			family: "hook-await",
			site: "session_start",
			reason:
				"One heavyweight startup analyzer per await (knip, jscpd, " +
				"govulncheck, gitleaks, opengrep, madge, trivy, ast-grep, " +
				"review graph, call graph, codebase model, word index). Each " +
				"has a spawn-level timeout at the leaf and none has a wall " +
				"bound above it; together they are session_start's 5000ms " +
				"budget many times over.",
			owner: "#2523 slice 2",
		},
	"clients/runtime-tool-call.ts#captureOpaqueBaseline:1b678fc6~4b38a38a": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no wall budget " +
			"for tool_call, so this await has no number to be measured against. It is " +
			"the pre-command opaque baseline: the command has not run yet, so the read " +
			"cannot be taken later, and each leaf bounds itself (`isGitWorktree` 3s, " +
			"`captureGitDirtyPaths` 5s, `readGitHead` 3s alongside it, the stat walk's own budget). An admitted " +
			"sibling worktree (#2050) takes the dirty set too (#5718), so a discard " +
			"run in it has its evidence.",
		owner: "#2050",
	},
	"clients/runtime-tool-call.ts#captureOpaqueBaseline:39656d5c~6f0651b7": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no wall budget " +
			"for tool_call, so this await has no number to be measured against. It is " +
			"the pre-command opaque baseline: the command has not run yet, so the read " +
			"cannot be taken later, and each leaf bounds itself (`isGitWorktree` 3s, " +
			"`captureGitDirtyPaths` 5s). The stat walk is bounded by its file cap and " +
			"entry budget, not by `budgetMs` (that only paces its yields, #4905); a " +
			"home root is refused, and an over-cap root answers from a memo after " +
			"its first walk. A root over the entry budget is not memoized and " +
			"still walks on every call.",
		owner: "#2050",
	},
	"clients/runtime-tool-call.ts#captureOpaqueBaseline:6751de38~f07e0dd7": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no wall budget " +
			"for tool_call, so this await has no number to be measured against. It is " +
			"the pre-command opaque baseline: the command has not run yet, so the read " +
			"cannot be taken later, and each leaf bounds itself (`isGitWorktree` 3s, " +
			"`captureGitDirtyPaths` 5s, marker-path queries 3s alongside it, the stat walk's own budget).",
		owner: "#2050",
	},
	"clients/runtime-tool-call.ts#handleToolCall:a2e5cf7a~cdd3d247": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no " +
			"wall budget for tool_call, so this await has no number to be " +
			"measured against yet; recorded as the gap rather than assigned " +
			"an invented one.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:0c4f0c61~51275360": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no " +
			"wall budget for tool_call, so this await has no number to be " +
			"measured against yet; recorded as the gap rather than assigned " +
			"an invented one.",
		owner: "#2523 slice 2",
	},
	// #5553: the staged-delta read before a commit. The bound is not at this
	// await: `gateStagedDelta` holds the whole read under one registered
	// `bounded()` call (`call:clients/staged-delta.ts#gateStagedDelta:...`) with
	// `ctx.signal` and its own 20 s wall budget, and turns a read that gave no
	// answer into a refusal. A second wrap here would spend the budget twice.
	"clients/runtime-tool-call.ts#handleToolCallImpl:1689e577~d75d4c82": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"`gateStagedDelta`, bounded inside by its registered bounded() call " +
			"with the tool_call's ctx.signal; a second wrap here would double-count " +
			"one budget, and a timeout would lose the degraded refusal the callee " +
			"records.",
		owner: "#5553",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:1f887b0e~7450a683": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no " +
			"wall budget for tool_call, so this await has no number to be " +
			"measured against yet; recorded as the gap rather than assigned " +
			"an invented one.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:2cf710b4~5396a863": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no wall budget " +
			"for tool_call. `captureWriterSeeds` (#5553) bounds each file's capture " +
			"itself, under PRE_EDIT_SPANLESS_CAPTURE_BUDGET_MS and the call's signal, so the " +
			"wait here is that many bounded captures in turn. This is the early " +
			"site: a bash command, `ast_grep_replace`, an LSP rename or an " +
			"unclassified tool, before the write starts and before the opaque " +
			"baselines are taken.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:2cf710b4~694b644b": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no wall budget " +
			"for tool_call. `captureWriterSeeds` (#4483) bounds the capture itself, " +
			"under PRE_EDIT_CAPTURE_BUDGET_MS and the call's signal. This is the " +
			"late site: a classified host `write` or `edit`, after every guard.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:3f848c4d~b3c7028c": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"`requestBootstrapClients` passing `getAmbientAbortSignal()` — " +
			"#2523 AC4's dead-signal site: `setAmbientAbortSignal` is only " +
			"ever called from tool_result, so the signal read here is " +
			"ALWAYS undefined. Fixing it is AC4's job, not slice 1's.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:58e74e03~28736675": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no " +
			"wall budget for tool_call, so this await has no number to be " +
			"measured against yet; recorded as the gap rather than assigned " +
			"an invented one.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:6845dabe~f3f89244": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no wall budget " +
			"for tool_call, so this await has no number to be measured against. It is " +
			"the pre-command opaque baseline: the command has not run yet, so the read " +
			"cannot be taken later, and each leaf bounds itself (`isGitWorktree` 3s, " +
			"`captureGitDirtyPaths` 5s, marker-path queries 3s alongside it, the stat walk's own budget).",
		owner: "#2050",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:750505ab~c899dd87": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no " +
			"wall budget for tool_call, so this await has no number to be " +
			"measured against yet; recorded as the gap rather than assigned " +
			"an invented one.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:909658e3~f13da445": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no " +
			"wall budget for tool_call, so this await has no number to be " +
			"measured against yet; recorded as the gap rather than assigned " +
			"an invented one.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:a693b602~c358482c": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no wall budget " +
			"for tool_call. `captureWriterSeeds` (#6625) bounds the capture itself, " +
			"under PRE_EDIT_CAPTURE_BUDGET_MS and the call's signal. This is the " +
			"missing-target site: a host `write` creating its file, which only " +
			"notes the absence.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:d02155c8~4f8893a8": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"`lookForGoneBlockedFiles` (#6746) is one `bounded()` call under the " +
			"read-only tool_result budget and the call's signal; it is a function " +
			"of its own so that its bound has its own key beside the HEAD look's.",
		owner: "#6746",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:d7b23cdc~630803e2": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no " +
			"wall budget for tool_call, so this await has no number to be " +
			"measured against yet; recorded as the gap rather than assigned " +
			"an invented one.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-call.ts#handleToolCallImpl:f0b9e5ad~cb45bd22": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"On the `tool_call` path. #2523's contract table declares no wall budget " +
			"for tool_call, so this await has no number to be measured against. It is " +
			"the HEAD baseline of each sibling worktree a bash command names (#5718 " +
			"review r1): it must land before the host runs the command, which the " +
			"bounded look after it cannot promise, and each leaf bounds itself " +
			"(`readGitHead` reads files, or spawns `git rev-parse` with a 3s timeout).",
		owner: "#5718",
	},
	"clients/runtime-tool-result.ts#dispatchPipelineAnalysis:52da0ba3~78ccd40a": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"`dispatchPipelineAnalysis` awaits the pipeline promise. Runner " +
			"timeouts are per-runner leaves (RUNNER_TIMEOUT_MS 30000), " +
			"which is 3x the edit budget on its own.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-result.ts#handleToolResult:2e039623~43e47802": {
		family: "hook-await",
		site: "unbudgeted-hook",
		reason:
			"The unchecked-commit notice (#5968) re-enters the same handler for the " +
			"call's own result; the awaits it reaches are this table's other rows, " +
			"and a release is named once, so it cannot recurse again.",
		owner: "#5968",
	},
	"clients/runtime-tool-result.ts#handleToolResult:3558e68d~2dc0b6be": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"Inside the edit `tool_result` body — the one path #2523 lets block the " +
			"host, under the 10000ms edit budget. It is the recovery this result's " +
			"dispatch consumes, and each leaf bounds itself (`git status` 5s, the stat " +
			"walk's own budget), so the aggregate is the dispatch's work, not a wait.",
		owner: "#2050",
	},
	"clients/runtime-tool-result.ts#handleToolResult:37a505ef~056d755d": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"One root's same-HEAD discard read (#4502, per root since #5718): a " +
			"`git status --porcelain` with its own 5s timeout, joined by the " +
			"Promise.all above it, which the same entry's reason covers.",
		owner: "#4502",
	},
	"clients/runtime-tool-result.ts#handleToolResult:39fdd082~e70743cd": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"Classified-mutation join and the second dispatch on the edit " +
			"path; same leaf-bounded, aggregate-unbounded shape as the " +
			"observed path above.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-result.ts#handleToolResult:3c46b254~67153899": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"Inside the edit `tool_result` body — the one path #2523 lets block the " +
			"host, under the 10000ms edit budget. It is the recovery this result's " +
			"dispatch consumes, and each leaf bounds itself (`git status` 5s, the stat " +
			"walk's own budget), so the aggregate is the dispatch's work, not a wait.",
		owner: "#2050",
	},
	"clients/runtime-tool-result.ts#handleToolResult:734a21b6~69a83146": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"Observed-mutation settle and dispatch on the edit path. " +
			"`OBSERVED_TURN_BUDGET_MS` (600ms) bounds the CAPTURE, not this " +
			"join.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-result.ts#handleToolResult:7553ced6~60e69ba8": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"The edit tool_result body — the ONE path #2523's contract " +
			"allows to block the host, and only for 10000ms. Measured write " +
			"p90 2614ms / edit p90 3199ms today, so the budget is a ceiling " +
			"rather than a change.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-tool-result.ts#handleToolResult:a8a6946a~c0d9adaf": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"Inside `handleToolResult`, the chunked bash-write publish (#4535 " +
			"slice 2, round 3). The `Promise.all` of per-root publishes IS the " +
			"`primaryPhase` the hook awaits under bounded() with the edit budget " +
			"and `deps.signal`, so this await is bounded one frame up; the " +
			"line-granular scan cannot see a caller's bound.",
		owner: "#4535",
	},
	"clients/runtime-tool-result.ts#handleToolResult:bf707aea~937f45e8": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"Inside the edit `tool_result` body — the one path #2523 lets block the " +
			"host, under the 10000ms edit budget. It is the recovery this result's " +
			"dispatch consumes, and each leaf bounds itself (`git status` 5s, the stat " +
			"walk's own budget), so the aggregate is the dispatch's work, not a wait.",
		owner: "#2050",
	},
	"clients/runtime-tool-result.ts#handleToolResult:e3ea8f2d~5f4c11fd": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"#5120: the partial-apply entry re-enters `handleToolResult` once " +
			"with the pending record taken, so the awaited body is this same " +
			"edit `tool_result` body under the same 10000ms edit budget; the " +
			"re-entry carries `_partialApply`, so it cannot recurse again.",
		owner: "#5120",
	},
	"clients/runtime-tool-result.ts#handleToolResult:f0b9e5ad~c68e401e": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"Inside `handleToolResult`, the same-HEAD discard comparison (#4502) " +
			"for every recovery root (#5718): one read per root, run together, " +
			"each a `git status --porcelain` with its own 5s timeout, compared " +
			"against the baseline `tool_call` recorded for that root. The publish " +
			"it feeds is awaited under `bounded(resyncHeadMovesAt(...))` with the " +
			"edit budget and `deps.signal` one statement below; this read is the " +
			"population that publish carries, so it stays outside the bound, " +
			"which then measures the look alone.",
		owner: "#4502",
	},
	"clients/runtime-tool-result.ts#lookAtHead:6c9224dd~45cd3f56": {
		family: "hook-await",
		site: "tool_result_read_only",
		reason:
			"Inside `lookAtHead`, the chunked publish of a HEAD move's delta " +
			"and its same-HEAD discard (#4535 slice 2, round 3). Both callers " +
			"await the whole look under bounded() with the read-only " +
			"tool_result budget and the hook's signal, so this await is " +
			"bounded one frame up; the line-granular scan cannot see a " +
			"caller's bound.",
		owner: "#4535",
	},
	"clients/runtime-tool-result.ts#lookAtHead:a910e0e6~bf56e184": {
		family: "hook-await",
		site: "tool_result_read_only",
		reason:
			"Inside `lookAtHead`, the delta listing of a move (#4493, #4502 " +
			"round 3 reads it only when HEAD moved). Both callers await the " +
			"whole look under bounded() with its own hook budget " +
			"and the hook's signal (the bash tool_result and the tool_call " +
			"look), so this await is bounded one frame up; the line-granular " +
			"scan cannot see a caller's bound.",
		owner: "#4493",
	},
	"clients/runtime-tool-result.ts#lookAtHead:ba45e194~865d8f07": {
		family: "hook-await",
		site: "tool_result_read_only",
		reason:
			"Inside `lookAtHead`, the body of `resyncHeadMove` (#4493). Both " +
			"callers await it under bounded() with its own hook " +
			"budget and the hook's signal (the bash tool_result and the " +
			"tool_call look), so this await is bounded one frame up; the " +
			"line-granular scan cannot see a caller's bound.",
		owner: "#4493",
	},
	"clients/runtime-tool-result.ts#lookAtHead:cf85f0b1~dfd2c795": {
		family: "hook-await",
		site: "tool_result_read_only",
		reason:
			"Inside `lookAtHead`, the body of `resyncHeadMove` (#4493). Both " +
			"callers await it under bounded() with its own hook " +
			"budget and the hook's signal (the bash tool_result and the " +
			"tool_call look), so this await is bounded one frame up; the " +
			"line-granular scan cannot see a caller's bound.",
		owner: "#4493",
	},
	"clients/runtime-tool-result.ts#publishDriftPass:02371281~d0ca4f7e": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"Inside `publishDriftPass` (#4535 slice 2, review round 2 F2, " +
			"round 3 p3-3; #4612 r4 moved its chunk loop onto " +
			"`publishDiskChangeChunked`; slice 3 runs the settled sweep's drift " +
			"through the same chain with `void` at `agent_settled`): the bash tool_result hands the recovered set to this " +
			"chain with `void`, after its own bounded primary phase, exactly as " +
			"the base branch `void`ed the detached `resyncGitChangedFiles` " +
			"pass. Nothing awaits the chain, so it holds no hook and must not be " +
			"cut by a hook budget or signal (the auxiliaries heal after the hook " +
			"returns); the hook's own awaits are the `bounded()` primary phase it " +
			"does await.",
		owner: "#4535",
	},
	"clients/runtime-tool-result.ts#publishDriftPass:832d990f~51c52f98": {
		family: "hook-await",
		site: "tool_result_edit",
		reason:
			"Inside `publishDriftPass` (#4535 slice 2, review round 2 F2, " +
			"round 3 p3-3): the same detached chain, awaiting one chunk's drift " +
			"pass before publishing the next chunk, so the chunks resync in " +
			"order instead of racing each other, and a rejection records the " +
			"chunk it drops and lets the next chunk run (#4612 r4). Detached " +
			"for the same reason as the publish above.",
		owner: "#4535",
	},
	"clients/runtime-tool-result.ts#resyncHeadMove:301d8f0a~1bf32683": {
		family: "hook-await",
		site: "tool_result_read_only",
		reason:
			"The body of `resyncHeadMove` (#4476, #4493): both callers (the " +
			"bash tool_result and the tool_call look) await it under bounded() " +
			"with its own hook budget and the hook's signal, so " +
			"this await is bounded one frame up; the line-granular scan cannot " +
			"see a caller's bound.",
		owner: "#4476",
	},
	"clients/runtime-tool-result.ts#resyncHeadMove:8bb2e300~91bdc897": {
		family: "hook-await",
		site: "tool_result_read_only",
		reason:
			"The body of `resyncHeadMove` (#4476, #4493, #4535): both callers " +
			"(the bash tool_result and the tool_call look) await it under bounded() " +
			"with its own hook budget and the hook's signal, so " +
			"this await is bounded one frame up; the line-granular scan cannot " +
			"see a caller's bound.",
		owner: "#4476",
	},
	"clients/runtime-tool-result.ts#resyncHeadMovesAt:2562a181~bbd514af": {
		family: "hook-await",
		site: "tool_result_read_only",
		reason:
			"One root's `resyncHeadMove` inside `resyncHeadMovesAt` (#5718), " +
			"joined by the Promise.all the entry above covers; both callers bound " +
			"the whole set one frame up.",
		owner: "#5718",
	},
	"clients/runtime-tool-result.ts#resyncHeadMovesAt:f0b9e5ad~fcdfb8ca": {
		family: "hook-await",
		site: "tool_result_read_only",
		reason:
			"The body of `resyncHeadMovesAt` (#5718): both callers (the bash " +
			"tool_result, and the tool_call look at a command's sibling " +
			"worktrees) await it under bounded() with their hook budget and the " +
			"hook's signal, so this join of the per-root looks is bounded one " +
			"frame up; the line-granular scan cannot see a caller's bound.",
		owner: "#5718",
	},
	"clients/runtime-turn.ts#composeTurnEnd:0a4efa1a~21452a66": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"madge dependency-check on turn_end behind a flag " +
			"(`clients/turn-end/lanes/madge.ts`): the project-code admission is " +
			"bounded as the knip lane's is and `ensureAvailable` is under " +
			"bounded(); the batch check is unbounded above its spawns.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-turn.ts#composeTurnEnd:0bd09d0c~4dec7e00": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"`settleTurnCascade` (`clients/turn-end/cascade.ts`). Its one wait is " +
			"the parked computes, bounded by CASCADE_SETTLE_TIMEOUT_MS capped by " +
			"the turn_end wall budget and deps.signal (#6758 moved it, unchanged).",
		owner: "#2523 slice 2",
	},
	"clients/runtime-turn.ts#composeTurnEnd:146d222a~cabf969c": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"The cascade's telling (`clients/turn-end/cascade.ts`). Its one read, " +
			"which dependents answered since, is bounded by the turn_end wall " +
			"budget and deps.signal (#6745, #6758 moved it, unchanged).",
		owner: "#2523 slice 2",
	},
	"clients/runtime-turn.ts#composeTurnEnd:156451e5~bf99fb9e": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"Dynamic import of the call-graph analyzer on the turn_end " +
			"path. Module load is unbounded, and #1974's 31.7s warmup was a " +
			"module-compilation cost of exactly this shape.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-turn.ts#composeTurnEnd:15b987ac~d3203259": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"The late linter runs (`clients/turn-end/late-runners.ts`). Its one " +
			"wait is the drain of settled runs, under bounded() there with " +
			"deps.signal (registered in BOUNDED_CALL_SITES).",
		owner: "#2523 slice 2",
	},
	"clients/runtime-turn.ts#composeTurnEnd:2cbb0df3~37faace0": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"The knip lane (`clients/turn-end/lanes/knip.ts`). Each scan runs under `awaitScan` (registered in BOUNDED_CALL_SITES). Its other wait is the project-code admission: the host SDK load in `readAdoptedProjectTrust`, under bounded() there (500 ms, registered in BOUNDED_CALL_SITES, refused when it fires), and the turn keeps the answer, so a root is asked once.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-turn.ts#composeTurnEnd:35bde13a~ebae68ae": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"`sweepRecordedBlockers` (`clients/turn-end/blockers.ts`): its wait is " +
			"`sweepInlineBlockerFreshness` — #2523's turn_end list: unconditional, " +
			"no `signal` parameter, uncapped population.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-turn.ts#composeTurnEnd:3bc6dd13~bff396df": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"`buildActionableWarningsReport` on turn_end. #2509 moved its " +
			"DELIVERY off-hook (`publishActionableWarningsReport`); the " +
			"build itself still runs inside the hook.",
		owner: "#2523 slice 2",
	},
	// #1892 + #3274: the composer awaits the govulncheck lane's `collect`.
	//
	// The SYNC-READ ADMISSION this entry carried (added by #3273's review,
	// H3273-1, after the first version claimed "no I/O" and was false) is GONE
	// because the property it admitted is gone: `collect` no longer runs
	// `CacheManager.readCache("govulncheck")` during argument evaluation. It
	// awaits `ctx.readScannerCache`, which is the composer's memo over
	// `readCacheAsync` under `bounded()` — registered as
	// `call:clients/runtime-turn.ts#2b57f8b9~67c7ff0d` with the turn_end budget
	// and `deps.signal`. The bound is one level down, which this syntactic scan
	// cannot see, so the await still needs an entry; what it says is now a
	// pointer to a real bound instead of an admission that none was possible.
	//
	// The `sync-hook-read` population below is what keeps that honest: a
	// regression to the synchronous read raises `clients/runtime-turn.ts` from
	// 11 to 12 and reds, so the removal of this admission cannot outlive the
	// change that earned it.
	"clients/runtime-turn.ts#composeTurnEnd:400606a9~53729fa2": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"The govulncheck lane's `collect` awaits the composer's memoized " +
			"scanner-store read, which IS bounded — `bounded()` inside " +
			"`readScannerCache` with `HOOK_WALL_BUDGET_MS.turn_end` and " +
			"`deps.signal`, registered in BOUNDED_CALL_SITES. Wrapping this await " +
			"in a second `bounded()` would spend the turn_end budget twice for one " +
			"read, the same double-count the secrets lane's entry below avoids.",
		owner: "#3274",
	},
	"clients/runtime-turn.ts#composeTurnEnd:6f4fcd37~7af7fbd7": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"The late-answer drain (`clients/turn-end/late-answers.ts`). Its reads " +
			"share one LATE_CONFIRM_BUDGET_MS deadline for the whole drain and " +
			"deps.signal (#6162, #6417), and its recovery send is bounded by the " +
			"turn-end deadline and deps.signal (#6369).",
		owner: "#2523 slice 2",
	},
	"clients/runtime-turn.ts#composeTurnEnd:7de9c262~03f2bd00": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"The dead-code lane (`clients/turn-end/lanes/dead-code.ts`). It waits on the project-code admission, bounded as the knip lane's is, and on each client's scan under `awaitScan` (registered in BOUNDED_CALL_SITES).",
		owner: "#2523 slice 2",
	},
	"clients/runtime-turn.ts#composeTurnEnd:9167ea7d~7f6889da": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"Dynamic import of the call-graph analyzer on the turn_end " +
			"path. Module load is unbounded, and #1974's 31.7s warmup was a " +
			"module-compilation cost of exactly this shape.",
		owner: "#2523 slice 2",
	},
	// #1892: the composer awaits the secrets lane's `collect`, which replaced an
	// inline `await bounded(classifyAndFilterFindings, …)` at this very position.
	// The bound did not move out of the turn: it moved INTO the lane, where it
	// is registered as
	// `call:clients/turn-end/lanes/secrets.ts#blockingGitleaksFindings:…` with
	// the same `HOOK_WALL_BUDGET_MS.turn_end` and the same signal, threaded
	// through `TurnEndLaneContext.signal`. Wrapping the composer's await in a
	// second `bounded()` would double-count the same budget. (#1892 govulncheck
	// round: the occurrence key's trailing hash moved `360b2af5` → `e4101d9d`
	// because the govulncheck lane's `collect` now precedes this await; the
	// site, the bound and the reason are unchanged.)
	"clients/runtime-turn.ts#composeTurnEnd:bfc0f48e~e4101d9d": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"The secrets lane's store read plus its gitleaks classification, " +
			"bounded inside the lane by the registered bounded() call that this " +
			"await's own predecessor was; no second wrap, or the turn_end budget " +
			"is spent twice for one pass.",
		owner: "#1892",
	},
	// #3274: the composer's OWN trivy read, for the CVE/license tiers and the
	// age label. It awaits the same memo the secrets lane does — one read, one
	// TTL boundary, one budget for the store both tiers report on.
	"clients/runtime-turn.ts#composeTurnEnd:c9ccb15a~f016e664": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"The start of the turn's tests. It awaits only the project-code admission of each target, same inner bound as the knip lane's; the batch it launches is never awaited and has its own wall budget (TEST_RUNNER_BATCH_BUDGET_MS) and abort signal.",
		owner: "#2523 slice 2",
	},
	"clients/runtime-turn.ts#composeTurnEnd:ddb4eaee~e99d3bf9": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"`readScannerCache('trivy')` — the composer awaiting its own memo. " +
			"Bounded inside that memo by the registered `bounded()` call " +
			"(`call:clients/runtime-turn.ts#2b57f8b9~67c7ff0d`), which holds the " +
			"turn_end budget and `deps.signal`; a second wrap here would " +
			"double-count one budget, and on the second consumer of a store it " +
			"would bound a promise that has already settled.",
		owner: "#3274",
	},
	"clients/runtime-turn.ts#handleTurnEnd:8d986f3f~de80458b": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"The whole turn_end body again, one frame below the `handleTurnEnd` " +
			"await registered for index.ts: #6225 put the exit cleanup in " +
			"`settleTurn`, which runs `composeTurnEnd` and returns. The waits " +
			"inside the body are registered one by one.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:1946ceb9~8beff560": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`ensureLSPConfigInitialized` — #2523's session_start list " +
			"(index.ts:2131).",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:1c47f42a~879e01ba": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"Slash-command body (`/lens-*`): the user typed the command and " +
			"is waiting for its answer, so no hook budget applies. Flagged " +
			"only because the await scan covers whole files rather than " +
			"walking reachability.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:2b868994~aa492d94": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"`runDeferredMutationDrain`, called from `onAgentSettled` " +
			"(index.ts:3138). Its `getAutofixClients` closure is the " +
			"`loadBootstrapClients()` #2523 names under agent_settled; " +
			"runtime-agent-end.ts:347 is the consumer.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:2c2d49c9~70299538": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"`onAgentSettled` awaits its three phases in sequence with no " +
			"aggregate bound; the 10000ms budget is a TOTAL, not a " +
			"per-phase allowance. #3521 re-keyed it: the drain now takes " +
			"the settle's branch epoch. #3620 re-keyed it: the sweep call " +
			"above it wraps. #3676 re-keyed it: the drain no longer takes " +
			"the settle's epoch (its quick fix credits its report's).",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:2ccc914e~d8df7429": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`configureWarmAttach` — one of the four unbounded " +
			"session_start awaits #2523 names (index.ts:2060).",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:2dc4f4e6~f95b2c48": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"Slash-command body (`/lens-*`): the user typed the command and " +
			"is waiting for its answer, so no hook budget applies. Flagged " +
			"only because the await scan covers whole files rather than " +
			"walking reachability.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:3465a224~27004a95": {
		family: "hook-await",
		site: "before_agent_start",
		reason:
			"`draftForPrompt` awaits one thing, the blocker reminder, and only " +
			"through the `bounded()` this same call hands it; the rest is " +
			"synchronous, and what already waits is told when the bound ends.",
		owner: "#5905",
	},
	"index.ts#activateExtension:38efb539~455b59f1": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"Reached from `onAgentSettled` (index.ts:3137/3143): the " +
			"observed-mutation settled sweep and its ledger refresh. " +
			"agent_settled is the designated place for settled-time work " +
			"and carries the widest non-edit budget (10000ms), but nothing " +
			"enforces it today.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:3e43f4ed~4e890232": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`adoptHandoff` (#3612): the session stores' hand-off, which " +
			"reads this session's or its parent's sidecar and reconciles the " +
			"widget with disk (`dropStaleFiles`, up to 1024 concurrent " +
			"`fs.stat`). The same sidecar I/O as #2523's session_start list " +
			"(`loadSessionState`, `dropStaleFiles`), moved here from the " +
			"read-guard and widget restore blocks, unbounded for the same reason.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:41d6e96f~455b59f1": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"Reached from `onAgentSettled` (index.ts:3137/3143): the " +
			"observed-mutation settled sweep and its ledger refresh. " +
			"agent_settled is the designated place for settled-time work " +
			"and carries the widest non-edit budget (10000ms), but nothing " +
			"enforces it today.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:4846f0dd~0f433171": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"`loadBootstrapClients()` on turn_end — the same analyzer " +
			"bootstrap the read-only tool_result path awaits, with the same " +
			"absence of a timeout and a signal.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:51210408~9af17d2e": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"Slash-command body (`/lens-*`): the user typed the command and " +
			"is waiting for its answer, so no hook budget applies. Flagged " +
			"only because the await scan covers whole files rather than " +
			"walking reachability.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:5e46a749~e2db26e6": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"`onAgentSettled` awaits its three phases in sequence with no " +
			"aggregate bound; the 10000ms budget is a TOTAL, not a " +
			"per-phase allowance. #3521 re-keyed it: the sweep now takes " +
			"the settle's branch epoch. #3620 re-keyed it: the sweep also " +
			"takes the settle's lineage handle.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:6222076d~12152939": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`readSessionHeaderId` (#3521, moved by #3612): the parent session " +
			"file's header line, read only when the hand-off falls back to the " +
			"parent's sidecar; the same file I/O as the `adoptHandoff` entry.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:6cb74f81~1f6fe236": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"`onAgentSettled` awaits its three phases in sequence with no " +
			"aggregate bound; the 10000ms budget is a TOTAL, not a " +
			"per-phase allowance. #3576 re-keyed the refresh: the same await, " +
			"through the settle's session guard.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:7cf4ec4b~c1d0dbef": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"/lens-health lazily loads lens-engine and reads the existing effective-config view inside one signal-less deadline; the command is not a lifecycle hook and has no host hook signal to thread",
		owner: "#1416",
	},
	"index.ts#activateExtension:889073a2~ebe0e096": {
		family: "hook-await",
		site: "session_start",
		reason:
			"Installer `ensureTool` for a managed tool during " +
			"session_start. The spawn has a leaf timeout; the dynamic " +
			"module load and resolution above it have none.",
		owner: "#2523 slice 2",
	},
	// #6895: a declined second session asks about its own folder once.
	"index.ts#activateExtension:be8531e2~fc630cd0": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`secondSessionMayRunItsCode`: its only await, of " +
			"`readAdoptedProjectTrust`, loads pi's trust reader under `bounded()` " +
			"inside the helper and answers untrusted when that is cut; a wrapper " +
			"one level down reads as unbounded to this line scan.",
		owner: "#6895",
	},
	"index.ts#activateExtension:c70fadbc~d53e4145": {
		family: "hook-await",
		site: "agent_settled",
		reason:
			"`runDeferredMutationDrain`, called from `onAgentSettled` " +
			"(index.ts:3138). Its `getAutofixClients` closure is the " +
			"`loadBootstrapClients()` #2523 names under agent_settled; " +
			"runtime-agent-end.ts:347 is the consumer.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:d628f09d~02fe26af": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"Slash-command body (`/lens-*`): the user typed the command and " +
			"is waiting for its answer, so no hook budget applies. Flagged " +
			"only because the await scan covers whole files rather than " +
			"walking reachability.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:e40e5ae4~44b2f503": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"`handleTurnEnd` itself: the entire turn_end body under one " +
			"await, measured p50 3687ms / p90 14246ms against a 3000ms " +
			"budget. Slice 2 bounds it at the registered handler.",
		owner: "#2523 slice 2",
	},
	"index.ts#activateExtension:ea09dcdf~609209be": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"Slash-command body (`/lens-*`): the user typed the command and " +
			"is waiting for its answer, so no hook budget applies. Flagged " +
			"only because the await scan covers whole files rather than " +
			"walking reachability.",
		owner: "#2523 slice 2",
	},
	// #2518 re-keyed this occurrence: the neighbourhood suffix hashes the
	// lines around the await, and the memo check above it became a
	// `shouldInitializeSessionRoot` call. Same await, same reason, new key.
	"index.ts#ensureLSPConfigInitialized:a10dd3b9~ad96a95f": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`initLSPConfig` inside `ensureLSPConfigInitialized`, reached " +
			"from session_start (index.ts:2131) and from tool_call. #2523 " +
			"names it in the session_start list of unbounded awaits.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:09e7e2f1~3e02ffec": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"`pilens_turn_end` tool request: the MCP mirror of the turn_end " +
			"hook (AC8), unbounded exactly like its index.ts twin.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:355aebb4~f9eb7744": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:5c4ca6a0~4f3f69c0": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:6d8e2d74~7661145d": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:73e6f55a~29980017": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-request handler (LSP navigation/diagnostics) and the " +
			"request dispatcher itself. An agent is waiting on its own " +
			"request; no pi hook budget applies.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:73e6f55a~f86001c7": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-request handler (LSP navigation/diagnostics) and the " +
			"request dispatcher itself. An agent is waiting on its own " +
			"request; no pi hook budget applies.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:8b574bae~59871217": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`pilens_session_start` tool request: the MCP mirror of the " +
			"session_start hook (AC8), unbounded exactly like its index.ts " +
			"twin.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:97fa6c9a~d4940394": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:b7d6cff5~6e3e2098": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:b81286d9~e49fada2": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	// #5104 and #5135 moved the surrounding handler text, so the occurrence key
	// moved with it; the awaited `symbolSearch` call is the same off-hook request.
	"mcp/server.ts#callTool:ba65d87e~d725cf58": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:c56f3208~1b9a2dec": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:d0096ea8~3ba64d0e": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-request handler (LSP navigation/diagnostics) and the " +
			"request dispatcher itself. An agent is waiting on its own " +
			"request; no pi hook budget applies.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:d0096ea8~47b872f7": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:d0096ea8~6d4f5f60": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"`pilens_turn_end` tool request: the MCP mirror of the turn_end " +
			"hook (AC8), unbounded exactly like its index.ts twin.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:d0096ea8~ba799d41": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:d0096ea8~bb0a0901": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:d0096ea8~cf386b8b": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`pilens_session_start` tool request: the MCP mirror of the " +
			"session_start hook (AC8), unbounded exactly like its index.ts " +
			"twin.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:d42985f0~048b6116": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:d5bcaa8e~be1a6327": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:d6342815~ca6c3c35": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:d7e00d53~dea419fd": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#callTool:e0f71170~52c6c9d7": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_symbol_search for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability. #5371 added it when " +
			"the shared `paths` reader became async to expand a glob entry " +
			"(clients/path-globs.ts) — the same await every pi-tool `paths` " +
			"reader now has, registered once here for the MCP mirror. Re-keyed " +
			"at #5393 r2: the same await, its call text gained `filterOnly`.",
		owner: "#5371",
	},
	"mcp/server.ts#callTool:e9d245b3~34f346ac": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-REQUEST handler (`callTool`): an agent asked a " +
			"pilens_* tool for an answer and is waiting for it. No pi hook " +
			"is involved, so no hook budget applies; the await scan covers " +
			"whole files rather than walking reachability.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#ensureReady:9d37dcc9~2d2d543a": {
		family: "hook-await",
		site: "session_start",
		reason:
			"`ensureLspConfig` inside `ensureReady`, the MCP server's lazy " +
			"init. Reached from the session_start and turn_end IPC entries " +
			"as well as from every tool request (AC8).",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#handleRequest:3543a7ce~154cbab1": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tool-request handler (LSP navigation/diagnostics) and the " +
			"request dispatcher itself. An agent is waiting on its own " +
			"request; no pi hook budget applies. " +
			"(Key re-derived on #2800 item 7: the callTool await's occurrence " +
			"hash moved when the stale-warning block was hoisted above it.)",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#handleRequest:6b60b979~a6d91027": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"MCP tools/call request: the standalone MCP server is serving an " +
			"agent request, not a pi hook handler; its idle-window wrapper keeps " +
			"the service lifecycle around the call (#5700).",
		owner: "#5700",
	},
	"mcp/server.ts#startIpcServer:5ab112f3~9d48088e": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"Server-start claim of the workspace socket (#5986): one dial of " +
			"a path another server holds, once per process, before this " +
			"server has a hook channel at all. No hook is waiting on it, and " +
			"`probeIpcSocketListener` bounds it with its own 250 ms timer.",
		owner: "#5986",
	},
	"mcp/server.ts#startIpcServer:69da6a7d~346d0967": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"MCP IPC socket handler: `ensureReady` plus `runTurnEndForIpc` " +
			"per inbound turn-end request. This is the MCP mirror of pi's " +
			"turn_end hook (AC8) and carries the same 3000ms contract.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#startIpcServer:6b60b979~ec860597": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"MCP warm `analyze` route: the `withMcpLspIdleWindow` await that now " +
			"holds the analyzer await above (#5700). Same route, same label.",
		owner: "#5700",
	},
	"mcp/server.ts#startIpcServer:8fc63658~fa9af389": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"MCP IPC socket handler: `ensureReady` plus `runTurnEndForIpc` " +
			"per inbound turn-end request. This is the MCP mirror of pi's " +
			"turn_end hook (AC8) and carries the same 3000ms contract.",
		owner: "#2523 slice 2",
	},
	"mcp/server.ts#startIpcServer:b662ad9d~4bc328d1": {
		family: "hook-await",
		site: "off-hook",
		reason:
			"Server-start claim of the workspace socket (#5995 F1): the first " +
			"listen, inside the claim lock, once per process and before this " +
			"server has a hook channel. A local bind settles on the next tick " +
			"with `listening` or its error, and no hook is waiting on it.",
		owner: "#5986",
	},
	"mcp/server.ts#startIpcServer:cdffbf92~804c9fe0": {
		family: "hook-await",
		site: "turn_end",
		reason:
			"MCP warm `analyze` route: the analyzer await a hook client's request " +
			"waits on, inside the #5700 idle-window wrapper. Same site label as " +
			"before the wrapper; the key moved when the call became " +
			"`analyzeForSession` (#6776).",
		owner: "#2523 slice 2",
	},
	"race:clients/child-unref.ts#spawnCollectStdoutResult:f3992055~b44c68e5": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Child-process adapter: `error`, `close` and the timeout all " +
			"settle one result, and the timeout settles only after the " +
			"child is verified gone. `withDeadline` would settle first and " +
			"abandon the child.",
		owner: "#6387",
	},
	"race:clients/installer/download.ts#downloadInstallerFile:f6dee65e~8016c95f":
		{
			family: "hand-rolled-race",
			site: "off-hook",
			reason:
				"HTTP download adapter. The timer is the socket's own " +
				"`request.setTimeout` idle bound, which re-arms on traffic and " +
				"destroys the request. A deadline race has no idle form.",
			owner: "#6387",
		},
	"race:clients/lsp/aggregation.ts#raceToCompletion:f3992055~e3d6cd00": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Quorum wait over many servers: it returns the partial results " +
			"on timeout and arms two grace windows after the first answers. " +
			"`withDeadline` would drop the partial results. The delay is " +
			"already capped with `timerDelay`.",
		owner: "#6387",
	},
	"race:clients/lsp/client.ts#clientWaitForDiagnostics:f7eb3a4a~c84199c2": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Push-diagnostics wait: publications, client death, abort, a " +
			"debounce and a spent budget each settle it with their own " +
			"verdict. `withDeadline` knows one timer and one outcome.",
		owner: "#6387",
	},
	"race:clients/lsp/client.ts#killProcessTree:0f222858~3628fba7": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Waits for the child's `exit` event for a fixed 1500 ms before " +
			"SIGKILL. The timer path also removes the `exit` listener, so " +
			"there is no promise to hand to `withDeadline`.",
		owner: "#6387",
	},
	"race:clients/lsp/client.ts#safeSendRequest:0dd7e956~2aa32b23": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"LSP request release. The timer has to stamp the wire outcome " +
			"and send `$/cancelRequest` before the caller is released, and " +
			"an abort releases it with a different sentinel. `withDeadline` " +
			"only abandons the request.",
		owner: "#6387",
	},
	"race:clients/lsp/client.ts#waitForQuiescence:0b99ad43~923a2179": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Event wait on the server-status emitter with an abort. The " +
			"timer, the status event and the abort all remove the same two " +
			"listeners, and there is no promise to hand to `withDeadline`.",
		owner: "#6387",
	},
	"race:clients/lsp/client.ts#waitForStoredFindings:b5396de5~cf337387": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Event wait on the diagnostics emitter whose timer re-arms " +
			"until `Date.now()` has reached the deadline (#6257). " +
			"`withDeadline` fires once and can end a millisecond early.",
		owner: "#6387",
	},
	"race:clients/lsp/index.ts#LSPService:d7953776~763e332c": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"The 3-way client-wait race (`withBudget()` acquisition, the " +
			"known-slow sentinel, a timer sentinel). It spells `Promise.race<` " +
			"with type arguments, which this scan did not read until the " +
			"detector learned the generic call head; the fold needs a boxed " +
			"`withDeadline` over the inner race and a cell through the real " +
			"client-wait path.",
		owner: "#2523 slice 2",
	},
	"race:clients/lsp/launch.ts#launchLSP:a884b570~2ff0d2a6": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Startup-failure window, not a bound: the timer means the " +
			"launch succeeded, and an `error` or `exit` event before it " +
			"means the launch failed.",
		owner: "#6387",
	},
	"race:clients/lsp/touch-wait.ts#TouchWait:41c0b191~3a67aa96": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"LSP wait race with a hand-rolled timer arm (the `maxWaitMs` " +
			"family #2523's inventory names). Slice 2's fold worklist.",
		owner: "#2523 slice 2",
	},
	"race:clients/mcp/ipc.ts#probeIpcSocketListener:f3992055~f51af630": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Socket probe adapter: `connect`, `error` and the timeout map " +
			"to three verdicts, and every exit destroys the socket.",
		owner: "#6387",
	},
	"race:clients/mcp/ipc.ts#requestOverWarmIpc:f3992055~3fc50eb9": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Warm IPC request adapter: socket events and the timeout settle " +
			"one typed outcome, and every exit destroys the socket.",
		owner: "#6387",
	},
	"race:clients/mcp/ipc.ts#requestWarmAnalyze:f3992055~2b5c9f6b": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Warm analyze request adapter: socket events and the timeout " +
			"settle one result, so there is no promise to hand to " +
			"`withDeadline`.",
		owner: "#6387",
	},
	"race:clients/mcp/session.ts#TurnEndQueue:26a234d4~6cb84534": {
		family: "hand-rolled-race",
		site: "turn_end",
		reason:
			"Queue admission wait: the timer removes the item from the " +
			"pending list, so a caller that timed out never runs. " +
			"`withDeadline` would leave the item queued.",
		owner: "#6387",
	},
	"race:clients/process-snapshot.ts#acquireSnapshot:cf2de529~67f30847": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Snapshot waiter with an abort. Its timer defers to the " +
			"scanner's own deadline when that one owns the teardown, so " +
			"firing does not always settle.",
		owner: "#6387",
	},
	"race:clients/runtime-session.ts#scheduleStartupScansWithClients:ccb3029f~4c787e61":
		{
			family: "hand-rolled-race",
			site: "off-hook",
			reason:
				"A delayed start, not a bound: the timer starts the scan and " +
				"the scan's end settles the promise. The scan flags it because " +
				"the settle call sits in the named `fire` callback.",
			owner: "#6387",
		},
	"race:clients/safe-spawn.ts#safeSpawnAsync:0159901c~bc267f6e": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"The spawn owner itself: child events, the timeout, the abort " +
			"and the kill escalation settle one classified result. The " +
			"timeout has to kill the process tree, not abandon it.",
		owner: "#6387",
	},
	"race:clients/safe-spawn.ts#safeSpawnAsync:90c1cec9~8316ebde": {
		family: "hand-rolled-race",
		site: "off-hook",
		reason:
			"Pipe-idle wait: a grace timer that re-arms on data, a hard cap " +
			"and the child's `close` event. Both timers let one poll run " +
			"before they settle (#6621).",
		owner: "#6387",
	},
	"race:clients/turn-end/test-runs.ts#runTestTargetsBounded:7307dda7~99843961":
		{
			family: "hand-rolled-race",
			site: "turn_end",
			reason:
				"Test-batch bound: the timer, the abort and the pool each " +
				"record their own `stopReason` and kill the batch before " +
				"settling. `bounded()` would lose `stopReason`, and the budget " +
				"is 30 times the turn-end wall.",
			owner: "#6387",
		},
};

/**
 * The one reason every {@link HELPER_UNBOUNDED_MODULES} entry carries, written once.
 *
 * It is genuinely ONE fact for all 75 modules — none of them can be bounded
 * from here, because bounding a helper's await needs the hook's signal to have
 * been threaded into the deps type that reaches it, which is #2523 AC4 and has
 * not landed. Repeating that sentence 75 times with a module name substituted
 * in would be the hand-maintained mirror the single-source rule exists to
 * prevent, not 75 reasons.
 */
const HELPER_EXEMPTION_REASON =
	"Unbounded awaits in a module a registered hook handler imports directly. " +
	"None can be bounded without the hook's own signal reaching them, which is " +
	"#2523 AC4's deps-type threading (TurnEndDeps / AgentEndDeps / " +
	"SessionStartDeps gain a required `signal`, both hosts pass ctx.signal) and " +
	"is not in this PR. This list is the measured slice-3 worklist: a module " +
	"may join it only with a stated reason, so a hook-path module that gains " +
	"its first unbounded await fails loudly.";

/**
 * Every one-hop helper module that holds at least one unbounded await
 * (#2557 review F4).
 *
 * The SET of one-hop modules is derived by {@link hookHelperModules} from the
 * import graph, never spelled — see this file's header for what the
 * hand-written six-name list missed. This list is the registered half: a
 * module that is measured with an unbounded await and is not named here reds as
 * unaccounted. Modules measuring zero are not listed and do not need to be,
 * and a listed module that has since been fully bounded needs no edit (a
 * registered module the scan no longer flags is fine; the entry only goes when
 * the module leaves the one-hop set).
 *
 * The rows were per-module COUNTS until #6207: every change that added or
 * bounded one await in a helper re-pinned a number, 44 landings in a month,
 * and a count could not tell "bounded one, added one" from "changed nothing"
 * anyway. The cost of dropping them is that a registered module can gain
 * another unbounded await without a red: only the first one in a module is
 * caught. The per-site families above (EXEMPT_SITES, BOUNDED_CALL_SITES) still
 * key every hook-handler await by content, and #2523's deps-type threading is
 * the structural answer for the helpers.
 */
const HELPER_UNBOUNDED_MODULES: readonly string[] = [
	"clients/actionable-warnings.ts",
	"clients/agent-delete.ts",
	"clients/ast-grep-client.ts",
	"clients/blocker-freshness.ts",
	"clients/blocker-recheck.ts",
	"clients/bootstrap.ts",
	"clients/bounded-file-read.ts",
	"clients/cache-manager.ts",
	"clients/cooperative-budget.ts",
	"clients/dead-code-client.ts",
	"clients/deadline-utils.ts",
	"clients/disk-change-subscribers.ts",
	"clients/disk-changes.ts",
	"clients/dispatch/integration.ts",
	"clients/dispatch/pending-runner-findings.ts",
	"clients/dispatch/runners/psscriptanalyzer.ts",
	"clients/dispatch/runners/utils/runner-helpers.ts",
	"clients/file-mutation-queue.ts",
	"clients/file-utils.ts",
	"clients/fix-run-restore.ts",
	"clients/format-service.ts",
	"clients/formatters.ts",
	"clients/gitleaks-client.ts",
	"clients/go-client.ts",
	"clients/govulncheck-client.ts",
	"clients/installer/index.ts",
	"clients/installer/managed-tool-refresh.ts",
	"clients/instance-reaper.ts",
	"clients/instance-registry.ts",
	"clients/json-cache-read.ts",
	"clients/language-profile.ts",
	"clients/late-answer-drain.ts",
	"clients/lens-engine.ts",
	"clients/log-cleanup.ts",
	"clients/lsp-budget.ts",
	"clients/lsp-document-symbols.ts",
	"clients/lsp/config.ts",
	"clients/lsp/server-launch.ts",
	"clients/lsp/server-roots.ts",
	// These clients/mcp/ modules were reached through lens-engine's re-exports,
	// which the one-hop walk does not follow. mcp/server.ts now imports them
	// directly (#6776); hook-edit.ts holds the await of analyzeFile that
	// server.ts held itself.
	// server.ts calls `analyzeFile` for `pilens_analyze` again (asking is no
	// edit), so analyze.ts is one hop too, for the same off-hook request.
	"clients/mcp/analyze.ts",
	"clients/mcp/hook-edit.ts",
	"clients/mcp/ipc.ts",
	"clients/mcp/review.ts",
	"clients/metrics/complexity-baseline.ts",
	"clients/ndjson-logger.ts",
	"clients/observed-mutation.ts",
	"clients/opaque-mutation-scan.ts",
	"clients/open-blockers.ts",
	"clients/out-of-band-changes.ts",
	"clients/package-manager.ts",
	"clients/path-utils.ts",
	"clients/performance-report.ts",
	"clients/pipeline.ts",
	"clients/project-changes.ts",
	"clients/project-code-admission.ts",
	"clients/project-snapshot.ts",
	"clients/quiet-window.ts",
	"clients/read-expansion.ts",
	"clients/read-guard-branch.ts",
	"clients/recent-touches.ts",
	"clients/review-graph/builder.ts",
	"clients/safe-spawn.ts",
	"clients/session-scope.ts",
	"clients/session-state-store.ts",
	"clients/shared-checkout-guard.ts",
	"clients/source-filter.ts",
	"clients/staged-delta.ts",
	"clients/startup-scan.ts",
	"clients/tool-definition.ts",
	"clients/tree-sitter-shared.ts",
	"clients/trivy-client.ts",
	"clients/turn-end/blockers.ts",
	"clients/turn-end/lanes/dead-code.ts",
	"clients/turn-end/lanes/govulncheck.ts",
	"clients/turn-end/lanes/knip.ts",
	"clients/turn-end/lanes/madge.ts",
	"clients/turn-end/lanes/secrets.ts",
	"clients/turn-end/late-answers.ts",
	"clients/turn-end/settle.ts",
	"clients/turn-end/test-runs.ts",
	"clients/turn-finding-entries.ts",
	"clients/warm-attach.ts",
	"clients/widget-state.ts",
	"clients/word-index.ts",
	"clients/zizmor-config.ts",
	"tools/ast-grep-outline.ts",
	"tools/ast-grep-replace.ts",
	"tools/ast-grep-search.ts",
	"tools/effective-config.ts",
	"tools/lens-diagnostic-mark.ts",
	"tools/lens-diagnostics.ts",
	"tools/lsp-navigation.ts",
	"tools/module-report.ts",
	"tools/project-report.ts",
	"tools/shared.ts",
	"tools/symbol-search.ts",
];

/**
 * One registered `bounded()` call (#5550): where its `signal` comes from and
 * what happens to the work when a bound fires.
 *
 * `work` is the closed vocabulary that replaces shape 91's judgment-only
 * status for a bound's work: `threaded` (the thunk form: the bound's signal is
 * the scope its work runs in, so it reaches every spawn and every request that
 * reads `getAmbientAbortSignal()`: the diagnostic pull and the clean-confirm
 * ping under `touchFile` and `getDiagnostics` read it, #5097; `openFile` sends
 * only a notification, which has no cancel), `pure-read` (a read or a wait:
 * nothing it holds or writes outlives the bound), `outlives:<owner>` (the work
 * must keep running and its owner writes the tail) or `migrate:#<n>` (a leak
 * known and filed). Checked by {@link auditBoundedWork} against the call's
 * actual form, so the word cannot drift from the code.
 */
interface BoundedSite {
	signal: string;
	work: string;
}

const BOUNDED_WORK_WORD =
	/^(?:threaded|pure-read|outlives:\S[^\n]{9,}|migrate:#[1-9]\d*)$/;

/**
 * Judge the registry's `work` column against the tree (#5550). A gate admits
 * a short list of known-good rows and refuses everything else:
 * - a row with no `work`, or one outside {@link BOUNDED_WORK_WORD}, refuses;
 * - `threaded` is admitted only for a call whose first argument is a function
 *   literal (the form the detector can read), and a function-literal call may
 *   register nothing else;
 * - a promise-form call (anything the detector cannot read as a literal,
 *   an alias or a value held in another binding included) may not claim
 *   `threaded`;
 * - a registered key the tree has no call for refuses (a stale row).
 */
function auditBoundedWork(
	sites: Readonly<Record<string, { signal?: string; work?: string }>>,
	forms: ReadonlyMap<string, "thunk" | "promise">,
): string[] {
	const problems: string[] = [];
	for (const [key, row] of Object.entries(sites)) {
		const work = row.work;
		if (typeof work !== "string" || !BOUNDED_WORK_WORD.test(work)) {
			problems.push(
				`${key}: \`work\` is ${JSON.stringify(work)}; it must be threaded, pure-read, ` +
					"outlives:<owner and reason> or migrate:#<issue>",
			);
			continue;
		}
		const form = forms.get(key);
		if (form === undefined) {
			problems.push(`${key}: registered, but the tree has no such call`);
		} else if (form === "thunk" && work !== "threaded") {
			problems.push(
				`${key}: the call passes a thunk, so its work IS threaded; register \`threaded\`, not \`${work}\``,
			);
		} else if (form === "promise" && work === "threaded") {
			problems.push(
				`${key}: \`threaded\` claims a thunk, but the call passes a promise ` +
					"(or a value the detector cannot read as a function literal)",
			);
		}
	}
	return problems;
}

/**
 * Every shipped `bounded()` CALL, and where its `signal` comes from (#2557
 * review F2).
 *
 * `bounded()` takes a REQUIRED `signal` whose type admits `undefined`: the key
 * must be written, so a deadline-only call cannot compile, but a seam holding
 * an optional signal passes it straight through and then runs on ONE live
 * bound whenever the caller genuinely had none. That is weaker than #2523's
 * contract, so it is not forbidden — it is written down, here, per call site.
 *
 * Keyed on the call's `signal` line (`findBoundedCallLines`), so changing WHICH
 * signal a call passes re-keys it and forces the claim below to be re-stated
 * rather than silently inherited.
 */
const BOUNDED_CALL_SITES: Readonly<Record<string, BoundedSite>> = {
	"call:clients/actionable-warnings.ts#boundedLspCall:2b57f8b9~9137fb1a": {
		work: "threaded",
		signal:
			"`LspEnrichmentDeps.signal`. ALWAYS live on the deferred loop (built " +
			"from the turn signal combined with the deferral controller's). Optional " +
			"for the in-band loop, which passes `args.signal` — present on every " +
			"turn_end path and absent only in a unit harness. Deadline half is live " +
			"either way, and is itself the per-trip minimum of the loop's remaining " +
			"budget and the per-pull timeout. The thunk's scope aborts with the bound, " +
			"and the real `getDiagnostics` pull reads it: it sends `$/cancelRequest` " +
			"(#5097, `request-sender-5097.test.ts`).",
	},
	"call:clients/blocker-freshness.ts#detectSelfDrift:31ccd4b2~6f51ea0e": {
		work: "pure-read",
		signal:
			"`BlockerFreshnessOptions.signal`, threaded from `TurnEndDeps.signal` by " +
			"`runtime-turn.ts`'s sweep call. Live on every turn_end path. Absent only " +
			"in unit harnesses that drive the sweep directly, where the wall-clock " +
			"half still applies; accepted because the self axis's failure direction " +
			"is `unverifiable` (change nothing), never a demotion (#2982).",
	},
	"call:clients/blocker-freshness.ts#detectSelfDrift:a28359f5~facb5902": {
		work: "pure-read",
		signal:
			"Same `BlockerFreshnessOptions.signal` as the stat above. This is the " +
			"hash tier's whole-file read, reached only when the size tier cannot " +
			"separate a same-length edit from a `touch`; it is additionally capped by " +
			"the per-sweep hash budget so the aggregate read is " +
			"bounded on the count axis too (#2982, defect shape 9).",
	},
	"call:clients/blocker-freshness.ts#sweepInlineBlockerFreshness:b262cffc~67c7ff0d":
		{
			work: "threaded",
			signal:
				"Same `BlockerFreshnessOptions.signal`. Wraps the whole per-entry " +
				"`detectSelfDrift` call so an expiry maps to `unverifiable` at one place " +
				"rather than leaving a half-finished verdict; the inner bounds above are " +
				"the leaf budgets (#2982).",
		},
	"call:clients/bootstrap.ts#requestBootstrapClients:076f54d7~878c680d": {
		work: "outlives:bootstrap singleton load",
		signal:
			"`options.signal`, GENUINELY absent for the three session-start demands: " +
			"`SessionBootstrapAccess.request` takes no signal on purpose (#1394 — a " +
			"session_start can land mid-turn, and binding the outgoing turn's signal " +
			"cancelled every startup scan with no retry). Two live bounds even then, " +
			"because this call supplies the seam's own `bootstrapShutdownController` " +
			"as `shutdownSignal`. The tool_call demand passes the ambient signal.",
	},
	"call:clients/edit-verdict.ts#dependentsForReply:8d9498e9~1416c6e4": {
		work: "outlives:cascade compute (ends on its own turn-end cap; a run that settles late is logged and dropped)",
		signal:
			"None: the reply to a hook's socket request (#6776) has no host signal. " +
			"The wall clock is the bound: 2 s after the edit's own checks, at most " +
			"27 s after the request.",
	},
	"call:clients/format-service.ts#FormatService:6ec6083f~f49a0718": {
		work: "outlives:FormatService hold (the formatter child owns a file mutation hold to its exit, #3506)",
		signal:
			"The formatter aggregate receives the edit pipeline's live signal. The " +
			"signal may be absent only in direct unit callers; the edit wall budget " +
			"and the per-formatter leaf timer remain active in that harness.",
	},
	"call:clients/installer/managed-tool-refresh.ts#executeManagedToolRefresh:8d9498e9~773eca34":
		{
			work: "outlives:executeManagedToolRefresh stamp write (lands after the bound)",
			signal:
				"`undefined` is intentional: the unref'd timer runs after session_start " +
				"returns, so no live turn signal belongs to this background refresh. The " +
				"session_start wall budget still bounds the best-effort alias stamp, and " +
				"the required signal field makes this absence an explicit decision.",
		},
	"call:clients/instance-registry.ts#settleRegistryWritesBeforeExit:8d9498e9~d9d299b0":
		{
			work: "outlives:registry mutation tail owns pending writes after the quit wait ends",
			signal:
				"`undefined` is intentional: pi quit has no caller abort signal. This join spends only the shared shutdown deadline; expiry retains recovery evidence and records the abandoned wait.",
		},
	"call:clients/late-answer-drain.ts#collectSettledLateAnswers:df18bffa~6296d202":
		{
			work: "pure-read",
			signal:
				"args.signal is the thunk signal of the agent_before_settle outer bounded call; it aborts at the hook deadline (pi 1.10.0 has no live ctx.signal there, so Escape and quit do not reach it). Standalone unit tests pass undefined and retain the measured inner deadline.",
		},
	"call:clients/late-answer-drain.ts#recoverLateAnswer:df18bffa~1c5be765": {
		work: "outlives:client notify queue; the original pending pair remains bounded by its caller",
		signal:
			"args.signal comes from the live hook ctx.signal, passed through the shared late-answer drain; absent only in MCP and standalone unit harnesses, where its deadline still bounds the send.",
	},
	"call:clients/lsp/index.ts#LSPService:55b587e6~3997fa51": {
		work: "outlives:ClientRegistry spawn (the in-flight spawn registers its client)",
		signal:
			"`signal` parameter, defaulting to `getAmbientAbortSignal()`. Caller-supplied " +
			"on the pre-dispatch resync path (passing the turn's ambient signal so Escape mid-turn " +
			"abandons auxiliary warmup without gating the edit hook) and defaulted to the " +
			"ambient signal on the touchFile with-auxiliary path. LSP_SPAWN_BUDGET_MS wall-clock " +
			"bound is live per server.",
	},
	"call:clients/lsp/server-roots.ts#NearestRoot:1969971c~30941cd1": {
		work: "pure-read",
		signal:
			"`undefined`, and that is the whole decision: `RootFunction` is " +
			"`(file: string) => Promise<string | undefined>`, so no hook signal reaches " +
			"the root detector at all until #2523 AC4 threads one through the LSP deps. " +
			"The wall clock is the live half, on the edit `tool_result` budget — the " +
			"hook the per-file touch path runs under, and the only one the contract " +
			"lets block the host. This is the memo's freshness read: a fired bound " +
			"resolves `undefined`, which the caller treats as NOT fresh, so the worst " +
			"case is the marker walk it was trying to skip (#3412 review round 1).",
	},
	"call:clients/lsp/server-roots.ts#NearestRoot:7cc367bc~c3bf473d": {
		work: "pure-read",
		signal:
			"Same `undefined` signal and the same edit `tool_result` budget as the " +
			"freshness read above, for the walk's own per-step directory-mtime " +
			"recording. A fired bound here records the step's directories as " +
			"unreadable rather than dropping them, so the walk still answers and its " +
			"answer is simply not memoized — never a partial signature that would hide " +
			"a later change in the missing directory (#3412 review round 1).",
	},
	"call:clients/lsp/servers/dotnet.ts#CSharpWorkspaceRoot:1969971c~fdacc8ec": {
		work: "pure-read",
		signal:
			"Same `undefined` signal and edit `tool_result` budget as `NearestRoot`: `RootFunction` receives no hook signal until #2523 AC4 threads one. One bound covers the whole solution climb (`csharpSolutionRoot`); a fired bound keeps the nearest `.csproj` root, so an unanswered probe never extends the root upward (#5937).",
	},
	"call:clients/lsp/servers/dotnet.ts#CSharpWorkspaceRoot:7c579b88~baf5023d": {
		work: "pure-read",
		signal:
			"Same `undefined` signal and edit `tool_result` budget as `NearestRoot`: `RootFunction` receives no hook signal until #2523 AC4 threads one. A fired bound returns `undefined` from the nearest-root lookup (#5937).",
	},
	"call:clients/lsp/touch-wait.ts#TouchWait:4da1e4ca~bfc7cb04": {
		work: "pure-read",
		signal:
			"`getAmbientAbortSignal()` carries the active turn abort when touchFile runs " +
			"inside a hook and is absent only in a bare unit harness. The LSP service's " +
			"shutdown signal supplies the second live bound for retired generations; the " +
			"hook budget remains live in either case.",
	},
	"call:clients/mcp/hook-edit.ts#analyzeForSession:8d9498e9~d14c7b96": {
		work: "outlives:refreshFileCaches (the server process keeps the graph and word index it writes)",
		signal:
			"None, and the same wall clock as the dependents beside it " +
			"(`dependentsForReply`): this MCP request has no host signal.",
	},
	"call:clients/mcp/session.ts#runSessionStart:8d9498e9~c78f4265": {
		work: "outlives:handleSessionStart handler (UNPROVEN leak; MCP has no host abort signal and the handler owns background scans and deferred delivery)",
		signal:
			"The public MCP session_start result fallback is also wall-bounded; " +
			"its signal is explicitly absent because MCP has no host abort signal.",
	},
	"call:clients/mcp/session.ts#runSessionStartImpl:8d9498e9~c78f4265": {
		work: "outlives:handleSessionStart handler (UNPROVEN leak; the handler owns its background scans and deferred delivery)",
		signal:
			"MCP session_start lifecycle wrapper. MCP has no host abort signal, so " +
			"the required signal key is explicitly undefined; the shared session_start " +
			"wall budget remains live and the same handler owns deferred delivery.",
	},
	"call:clients/mcp/session.ts#runTurnEndNow:8d9498e9~67c7ff0d": {
		work: "outlives:turn-end transaction (UNPROVEN leak; the transaction retains late findings for the next delivery)",
		signal:
			"MCP turn_end lifecycle wrapper. MCP has no host abort signal, so the " +
			"required signal key is explicitly undefined; the shared turn_end wall " +
			"budget remains live and the transaction retains late findings.",
	},
	"call:clients/observed-mutation.ts#withBounds:6ec6083f~67028b50": {
		work: "pure-read",
		signal:
			"`withBounds(work, ms, signal, site)`'s third parameter, threaded from " +
			"`ArmObservationArgs.signal` / `SettledSweepArgs.signal`. Optional in the " +
			"type; filled by every production hook path (tool_call arm, " +
			"tool_result_edit settle, agent_settled sweeps). The fallback is " +
			"fail-safe, not the normal case, and the wall budget is live regardless.",
	},
	"call:clients/persistent-reverify.ts#runPersistentReverify:df18bffa~29a3cc43":
		{
			work: "threaded",
			signal:
				"`deps.signal` — the turn-end abort signal, passed through the wiring " +
				"conditionally (#3176 round: `deps.signal === undefined ? {} : {signal}`). " +
				"OPTIONAL by design: the pass runs on the turn_end hook, and bounded() " +
				"reads a missing signal as one that never aborts — the wall budget " +
				"(budgetMs/REVERIFY_BUDGET_MS) and the per-touch floor (250ms) still " +
				"bound the wait on every call. The optionality is a written decision: the re-verify " +
				"is best-effort by contract (an unconfirmed touch is kept verbatim and " +
				"labeled, never a false clean), so a wall-clock-only run degrades " +
				"honestly rather than blocking the hook. The thunk's scope aborts with " +
				"the bound, and reaches only what reads it: the real `touchFile`'s " +
				"diagnostic pull and clean-confirm ping do, so a firing bound sends " +
				"`$/cancelRequest` for them (#5097, `request-sender-5097.test.ts`).",
		},
	"call:clients/persistent-reverify.ts#runPersistentReverify:df18bffa~a607d75c":
		{
			work: "threaded",
			signal:
				"`deps.signal` — the same turn-end abort signal as the touch site above; " +
				"this is the outer await around `enrichFileFromLsp` (the producer " +
				"pipeline's own internals are deadline-bounded). OPTIONAL by design, " +
				"same written decision as the touch site: the pass is best-effort by " +
				"contract, and the wall budget plus the per-touch floor still bound " +
				"every call.",
		},
	"call:clients/pipeline.ts#resyncLspFile:194d22cb~34c8c753": {
		work: "outlives:resyncLspFile notify queue (the abort is threaded into touch by hand; the abandoned write finishes on the queue)",
		signal:
			"The AMBIENT turn abort signal, set for the whole tool_result path and " +
			"absent only in a bare unit harness. PI_LENS_LSP_SYNC_BUDGET_MS is the " +
			"bound that is always live.",
	},
	"call:clients/pre-edit-capture.ts#captureWriterSeeds:2b57f8b9~21fd9eae": {
		work: "threaded",
		signal:
			"The pre-edit linter capture (#4483, #5553) takes the thunk's signal into " +
			"`capturePreEditLinterFindings`, which runs its linter spawns under it; that signal aborts on the " +
			"hook's signal (`deps.signal`: the tool_call's ctx.signal, or #5616's credited-seed bound at " +
			"tool_result; absent only in a harness) or when the bound fires. " +
			"#2523 gives tool_call no budget of its own, so each capture carries " +
			"PRE_EDIT_CAPTURE_BUDGET_MS (500 ms) or, for a writer that names no edit span, " +
			"PRE_EDIT_SPANLESS_CAPTURE_BUDGET_MS (1500 ms), both measured in the PR; " +
			"that wall bound is always live, and a capture it abandons installs nothing " +
			"once the writer has written.",
	},
	"call:clients/project-trust.ts#readAdoptedProjectTrust:8d9498e9~136c8ea4": {
		work: "pure-read",
		signal:
			"#5469 F1: no owning hook signal at registry; explicit undefined plus " +
			"registry retirement shutdownSignal and the read-only analysis wall bound host SDK loading.",
	},
	"call:clients/runtime-agent-end.ts#drainAgentEnd:6ec6083f~93eae0ad": {
		work: "outlives:fix-run restore (the restore keeps owning its writes and reports once on settle, #3915)",
		signal:
			"AgentEndDeps.signal is the agent_settled ctx.signal passed by index.ts; " +
			"it can be absent in a standalone harness. The shared agent_settled " +
			"wall budget remains live. Only the restore wait is bounded; the original " +
			"restore and its single loss-delivery continuation still settle later.",
	},
	"call:clients/runtime-agent-end.ts#drainAgentEnd:fc644b89~26fd2489": {
		work: "pure-read",
		signal:
			"The drain's post-exit resync of a formatter its own bound gave up on " +
			"runs OFF the hook (the `void`-launched task starts only after " +
			"`agent_settled`'s bound gave up), so it carries the same " +
			"`ambientSignal` the in-hook bound does: the hook's `ctx.signal`, or " +
			"the ambient slot in a standalone harness, absent only there. The " +
			"wall-clock half is always live, capped by `DEFERRED_FORMAT_BUDGET_MS`.",
	},
	"call:clients/runtime-agent-end.ts#drainAgentEnd:fc644b89~93eae0ad": {
		work: "outlives:deferred format phase (the formatter child holds the file; the late resync is chained to its settle)",
		signal:
			"The deferred formatter drain receives AgentEndDeps.signal, or the " +
			"ambient signal in a standalone harness; agent_settled bounds the wait.",
	},
	"call:clients/runtime-session.ts#buildOrRefreshWordIndex:8d9498e9~c78f4265": {
		work: "outlives:warmup word-index replay (the async read continues folding after the wait bound)",
		signal:
			"No signal: the warmup runs after session_start returned, so no live turn " +
			"signal belongs to this read. The bound spends the session_start wall clock " +
			"so the warmup never waits on a large fold; the async read continues in the " +
			"background to seed the runtime.",
	},
	"call:clients/runtime-session.ts#readSequenceAndHydrateFreshSnapshot:8d9498e9~c78f4265":
		{
			work: "pure-read",
			signal:
				"No signal: `SessionStartDeps` carries none, so the key is written as " +
				"`undefined` and this await runs on the wall clock alone, capped at " +
				"`HOOK_WALL_BUDGET_MS.session_start`. The signal half is held one frame up: " +
				"index.ts awaits the whole `handleSessionStart` under `bounded()` with the " +
				"hook's `ctx.signal`, so Escape releases the handler there. This bound is " +
				"the registered census site for this await and the backstop if the inner " +
				"cap regresses: `sequenceReadBudgetMs()` caps the inner race at the same " +
				"wall budget and its timer is armed first, so the inner arm ends the wait " +
				"and owns the recovery (the deferred reseed and the #1785 hydration).",
		},
	"call:clients/runtime-tool-call.ts#handleToolCallImpl:2dc2d1e2~37e44a1d": {
		work: "threaded",
		signal:
			"The document-symbol enrichment uses the tool_call's ctx.signal, absent " +
			"only in a harness. Its inner LSP budget and the outer EXPANSION_BUDGET_MS " +
			"wall bound are both live; the outer bound also releases the hook on Escape.",
	},
	"call:clients/runtime-tool-call.ts#handleToolCallImpl:6adbc98e~a6535d16": {
		work: "outlives:resyncHeadMove head record (the record update lives inside the work)",
		signal:
			"The HEAD record of each sibling worktree a bash command names, taken " +
			"before it runs (#5718, the #4493 look per #2050 recovery root): the " +
			"tool_call's ctx.signal, absent only in a harness, under the same " +
			"read-only tool_result budget (500 ms) the session root's look borrows; " +
			"that wall bound is always live.",
	},
	"call:clients/runtime-tool-call.ts#handleToolCallImpl:c06d5cf4~0c2beb6d": {
		work: "outlives:late-primary absorb recording (a cut absorb may still record; turn end still owns delivery)",
		signal:
			"The commit gate's late-primary absorb (#6094) uses the tool_call's " +
			"ctx.signal, absent only in a harness. #2523 gives tool_call no budget " +
			"of its own, so the absorb borrows the agent_end wall (1000 ms); the " +
			"probe is a read-only client-cache read, so the bound is almost always " +
			"live, and a cut absorb loses nothing turn end would not deliver.",
	},
	"call:clients/runtime-tool-call.ts#handleToolCallImpl:c06d5cf4~a6535d16": {
		work: "outlives:resyncHeadMove head record (the record update lives inside the work)",
		signal:
			"The HEAD-move look before a tool runs (#4493) uses the tool_call's " +
			"ctx.signal, absent only in a harness. #2523 gives tool_call no budget " +
			"of its own, so the look borrows the read-only tool_result budget " +
			"(500 ms); that wall bound is always live.",
	},
	"call:clients/runtime-tool-call.ts#lookForGoneBlockedFiles:6ec6083f~a6535d16":
		{
			work: "outlives:publishGoneBlockedFiles publish (a cut look still carries the record; the gate refuses once meanwhile)",
			signal:
				"The look for missing blocked files (#6746) takes the tool_call's " +
				"ctx.signal, absent only in a harness. #2523 gives tool_call no budget " +
				"of its own, so the look borrows the read-only tool_result budget " +
				"(500 ms); that wall bound is always live.",
		},
	"call:clients/runtime-tool-result.ts#ensureToolResultClients:2b57f8b9~b4f8a98d":
		{
			work: "outlives:bootstrap singleton load",
			signal:
				"The tool_result signal is threaded into the fail-open bootstrap demand; " +
				"the edit budget remains live when a caller has no signal.",
		},
	"call:clients/runtime-tool-result.ts#handleToolResult:19412575~b4f8a98d": {
		work: "pure-read",
		signal:
			"Observed tool analysis uses ToolResultDeps.signal and the edit budget; " +
			"a missing signal is an explicit standalone-harness case.",
	},
	"call:clients/runtime-tool-result.ts#handleToolResult:2b57f8b9~b4f8a98d": {
		work: "pure-read",
		signal:
			"The classified bootstrap demand uses ToolResultDeps.signal and the " +
			"edit budget; a missing signal is an explicit harness case.",
	},
	"call:clients/runtime-tool-result.ts#handleToolResult:2b57f8b9~baa4ea2a": {
		work: "threaded",
		signal:
			"The edit's complexity delta (#5087) uses the tool_result signal, " +
			"threaded from ctx.signal and absent only in a harness; the edit " +
			"budget (HOOK_WALL_BUDGET_MS.tool_result_edit) stays live without it, " +
			"and a delta it abandons appends nothing to the result.",
	},
	"call:clients/runtime-tool-result.ts#handleToolResult:464d2ad3~b4f8a98d": {
		work: "pure-read",
		signal:
			"Observed duplicate-claim joins use the same ToolResultDeps.signal and " +
			"edit budget; the local alias keeps this call site distinct for the sweep.",
	},
	"call:clients/runtime-tool-result.ts#handleToolResult:54f2f05e~b4f8a98d": {
		work: "outlives:publishAgentDeletes store writes (a cut publish still marks the importers, #6541)",
		signal:
			"ToolResultDeps.signal and the edit budget, as the bash-write primary " +
			"phase does; a missing signal is an explicit standalone-harness case.",
	},
	"call:clients/runtime-tool-result.ts#handleToolResult:861069ce~b4f8a98d": {
		work: "outlives:resyncHeadMove head record (the record update lives inside the work)",
		signal:
			"The HEAD-move look on a bash tool_result (#4493) uses " +
			"ToolResultDeps.signal and the edit budget, as the bash-write primary " +
			"phase does (#4528 r4: the read-only bound cut a slow primary " +
			"mid-send); a missing signal is an explicit standalone-harness case.",
	},
	"call:clients/runtime-tool-result.ts#handleToolResult:8f7626bd~b4f8a98d": {
		work: "outlives:observedDelivery late tail (publishInlineVerdict runs when the abandoned pipeline settles, #5165)",
		signal:
			"Each observed changed-file analysis uses ToolResultDeps.signal and the " +
			"edit budget; the local alias keeps this call site distinct for the sweep.",
	},
	"call:clients/runtime-tool-result.ts#handleToolResult:963700a0~b4f8a98d": {
		work: "threaded",
		signal:
			"#5616: the credited script write's HEAD-copy seed. The thunk's signal goes to " +
			"`captureWriterSeeds`, whose per-file captures (and their `git show`) run under it; it " +
			"aborts on the tool_result's own signal (`deps.signal`, absent only in a harness) or " +
			"when HOOK_WALL_BUDGET_MS.tool_result_edit lapses. Each file's capture also carries " +
			"PRE_EDIT_SPANLESS_CAPTURE_BUDGET_MS, so the wall bound is always live.",
	},
	"call:clients/runtime-tool-result.ts#handleToolResult:b9faf573~b4f8a98d": {
		work: "outlives:delivery.abandoned late tail (the classified pipeline publishes when it settles, #5165)",
		signal:
			"Classified pipeline analysis uses ToolResultDeps.signal and the edit " +
			"budget; a missing signal is an explicit standalone-harness case.",
	},
	"call:clients/runtime-tool-result.ts#handleToolResult:d0c1590a~b4f8a98d": {
		work: "outlives:lookForOutOfBandChanges single flight (the look finishes in its own flight)",
		signal:
			"`deps.signal` — the `tool_result` hook's own ctx signal, the same one the " +
			"head-move look beside it passes. Optional in the deps type: a host that " +
			"offers no signal leaves the wall-clock half live on its own, which is " +
			"weaker than #2523's contract and is the pre-existing shape of every " +
			"`tool_result` bound in this handler. The look's publish is never " +
			"cancelled by a cut, only this wait.",
	},
	"call:clients/runtime-tool-result.ts#handleToolResult:ef8fdef7~b4f8a98d": {
		work: "outlives:bash-write drift chain (publishDiskChange sends, joined by the detached drift pass)",
		signal:
			"The primary phase of a bash tool_result's written files (#4507) uses " +
			"ToolResultDeps.signal (aliased so this site keys apart from the HEAD " +
			"look's) and the edit budget, which its dispatches already run under " +
			"(#4528 r1 F1: a 500 ms cut let a dependent be checked before its " +
			"dependency was sent); a missing signal is an explicit " +
			"standalone-harness case.",
	},
	"call:clients/runtime-turn.ts#composeTurnEnd:29ba4977~67c7ff0d": {
		work: "pure-read",
		signal:
			"`storedPeekSignal` is the live `turn_end` ctx.signal from " +
			"`TurnEndDeps.signal`, aliased so this site keys apart; optional " +
			"only in direct unit harnesses, where the turn_end wall budget still " +
			"bounds the #6162 read of stored late answers.",
	},
	"call:clients/runtime-turn.ts#composeTurnEnd:2b57f8b9~67c7ff0d": {
		work: "pure-read",
		signal:
			"`deps.signal` — the live `turn_end` ctx.signal in the pi host, threaded " +
			"through `TurnEndDeps`, and the SAME optionality as the secrets lane's " +
			"registered call below (absent only in the standalone MCP adapter and " +
			"unit harnesses, where the turn_end wall budget is still live). This is " +
			"#3274's scanner-store read: `readScannerCache` memoizes the bounded " +
			"promise per store, so the three turn-end stores spend one budget each " +
			"per delivery however many lanes await them, and an abandoned read " +
			"yields null — a cold cache to every lane — never a stale envelope.",
	},
	"call:clients/runtime-turn.ts#composeTurnEnd:4da1e4ca~67c7ff0d": {
		work: "threaded",
		signal:
			"`getAmbientAbortSignal(): AbortSignal | undefined` (clients/safe-spawn.ts) " +
			"— the turn's registered abort signal, set from the host's `ctx.signal` " +
			"when the turn_end hook fires (index.ts:3068). ABSENT when the host " +
			"supplies no signal there, and in a bare unit harness; the bound is then " +
			"wall-clock only. Either way the wall budget is live: the hook's " +
			"HOOK_WALL_BUDGET_MS.turn_end caps the whole pass and composes with the " +
			"pass's own internal deadline (3s) and the per-touch floor.",
	},
	"call:clients/runtime-turn.ts#composeTurnEnd:87d282e4~3c1dbdc5": {
		work: "outlives:pending runner store (a linter run still going settles there, for a later turn end or the commit gate; its blockers stay recorded)",
		signal:
			"`recheckSignal` is the live turn_end abort signal from " +
			"`TurnEndDeps.signal`; it is optional only in direct unit harnesses, " +
			"where the 1.5 s wall half still bounds the #6560 import re-check.",
	},

	"call:clients/session-event-guard.ts#guardSessionEvent:04249a13~4951798b": {
		work: "outlives:registered session handler (the guard walls the host's wait, the handler owns its own tail)",
		signal:
			"The registered pi handler receives its live ctx.signal through the " +
			"shared session-event wrapper. The agent_settled handler installs its " +
			"own ambient abort signal before the signal-less outer bound, so aborted " +
			"work requeues before release (#2939 F6). Its budget is selected from the one hook " +
			"registry, including the read-only versus edit tool_result split.",
	},
	"call:clients/staged-delta.ts#gateStagedDelta:13ecf2f5~0ba92689": {
		work: "threaded",
		signal:
			"The tool_call's `ctx.signal`, passed by `handleToolCallImpl`, absent " +
			"only in a harness; the wall half (`STAGED_DELTA_BUDGET_MS`, 20 s) is " +
			"always live. The thunk threads its own work signal into every git " +
			"spawn, so a timeout or an abort cancels those; a per-file lane run does " +
			"not read it yet and ends on its own runner timeouts. Either way the " +
			"commit refuses, and only `gateStagedDelta` records " +
			"`staged-delta-degraded`, so abandoned work records nothing.",
	},
	"call:clients/turn-end/blockers.ts#sweepRecordedBlockers:cce1d054~67c7ff0d": {
		work: "outlives:late-primary absorb recording (a cut absorb may still record blockers, retire rows and clear pairs after the bound releases; the drain re-probe does not make it read-only)",
		signal:
			"`absorbSignal` is the live `turn_end` ctx.signal from " +
			"`TurnEndDeps.signal`, aliased so this site keys apart from the " +
			"scanner-cache read's registered site; optional only in direct " +
			"unit harnesses, where the turn_end wall budget still bounds the " +
			"#6094 late-primary absorb. The lane re-probes at drain if the " +
			"absorb is abandoned, so an expiry here loses no answer.",
	},
	"call:clients/turn-end/cascade.ts#settleTurnCascade:9256e1fe~67c7ff0d": {
		work: "outlives:parked cascade computes (taken at the call, written back fenced)",
		signal:
			"`cascadeSettleSignal` is the live turn_end abort signal from " +
			"`TurnEndDeps.signal`; direct harnesses may omit it, leaving the " +
			"explicit turn_end wall cap as the remaining bound for parked computes.",
	},
	"call:clients/turn-end/cascade.ts#tellUnconfirmed:d1943a12~67c7ff0d": {
		work: "pure-read",
		signal:
			"`answeredSignal` is the live `turn_end` ctx.signal from " +
			"`TurnEndDeps.signal`, aliased so this site keys apart; optional " +
			"only in direct unit harnesses, where the turn_end wall budget still " +
			"bounds the #6745 read of which dependents answered.",
	},
	"call:clients/turn-end/lanes/madge.ts#checkTurnEndCircularImports:deca3270~67c7ff0d":
		{
			work: "outlives:DependencyChecker.ensureFlight (a shared single flight whose install must run to completion; off by default, #766)",
			signal:
				"`turn.signal` is the live turn_end abort signal from " +
				"`TurnEndDeps.signal`; it may be absent only in direct harnesses, while " +
				"the madge availability probe remains wall-bounded and best effort.",
		},
	"call:clients/turn-end/lanes/secrets.ts#blockingGitleaksFindings:c06d5cf4~67c7ff0d":
		{
			work: "pure-read",
			signal:
				"#1892 moved this call, unchanged, from `runtime-turn.ts` into the secrets " +
				"lane (the key it held there was " +
				"`call:clients/runtime-turn.ts#2b57f8b9~67c7ff0d`). `ctx.signal` is " +
				"`TurnEndLaneContext.signal`, which the composer fills from `deps.signal` " +
				"— the live `turn_end` ctx.signal in the pi host, optional only for the " +
				"standalone MCP adapter and unit harnesses. The turn_end wall budget is " +
				"always live, and timeout falls back to raw findings so security findings " +
				"remain blockers.",
		},
	"call:clients/turn-end/late-runners.ts#tellLateRunners:c900b7a9~67c7ff0d": {
		work: "pure-read",
		signal:
			"`runnerDrainSignal` is the live turn_end abort signal from " +
			"`TurnEndDeps.signal`; it is optional only in direct unit harnesses, " +
			"where the wall-clock half still bounds the drain. The drain is the " +
			"session-partitioned runner delivery seam and must not wait indefinitely.",
	},
	"call:clients/turn-end/project-scan.ts#awaitScan:8c835868~161dd2eb": {
		work: "outlives:the scan client's single flight (its own 30 s child; knip's late scan warms its cache, a late dead-code scan writes its row in parkLateDeadCodeScan)",
		signal:
			"`turn.signal` is `deps.signal` — the live `turn_end` ctx.signal in the pi " +
			"host, optional only in the standalone MCP adapter and unit harnesses, " +
			"where the turn_end wall budget is still live. #3872, #4117: the knip and " +
			"dead-code scans, awaited under the budget LEFT after the phases before " +
			"them (not a fresh 3000 ms), so a slow scan releases the handler instead " +
			"of holding it past `hook-await-exceeded`; a knip root whose last scan " +
			"outlasted that budget is awaited for one timer tick only (a memo hit " +
			"still answers). It replaces the #2523 exemptions for the same awaits; the " +
			"scan is abandoned, not cancelled, and finishes off-hook. #4154: a failed " +
			"scan's re-read of the row on disk (`withRowForFailureWrite`, " +
			"`readCacheAsync`) runs inside this same bound.",
	},
	"call:index.ts#activateExtension:8d9498e9~f95394bd": {
		work: "outlives:registry mutation tail and NDJSON writers own their pending writes after the shared quit deadline",
		signal:
			"`undefined` is intentional: pi provides no caller abort signal for " +
			"session_shutdown. The handler returns this promise to pi, which awaits " +
			"the extension shutdown event before closing stdin or exiting. The " +
			"quit-only session_shutdown_quit wall bound is 500ms; replacement " +
			"reasons use the zero session_shutdown budget to preserve successor " +
			"ordering, and a wedged quit sink records one hook-await-exceeded row.",
	},
	"call:index.ts#activateExtension:c06d5cf4~9aff879d": {
		work: "threaded",
		signal:
			"before_agent_start (#5905): pi has no live ctx.signal there yet, so the deadline aborts. The thunk passes its signal to the freshness sweep of the reminder, and an answer past it is refused.",
	},
	"call:index.ts#activateExtension:c06d5cf4~a7f40027": {
		work: "outlives:handleToolResult late advisory (withheldNotices queues it, #5108)",
		signal:
			"The tool_result handler receives the live pi ctx.signal and the selected " +
			"read-only or edit budget; the nested handler bound is deliberate. It " +
			"ends on the registration bound's deadline (#5108 G2).",
	},
	"call:index.ts#activateExtension:c06d5cf4~b4f8a98d": {
		work: "outlives:bootstrap singleton load",
		signal:
			"The tool_result edit bootstrap receives the live pi ctx.signal and the " +
			"edit budget; read-only calls use only resident clients.",
	},
	"call:index.ts#activateExtension:c06d5cf4~c78f4265": {
		work: "outlives:session_start handler (the handler continues and records its own row)",
		signal:
			"The session_start handler receives the live pi ctx.signal; the shared " +
			"session_start budget bounds the handler await.",
	},
	"call:index.ts#activateExtension:c06d5cf4~ef3dc985": {
		work: "threaded",
		signal:
			"pi 1.10.0 has cleared ctx.signal by agent_before_settle, so only the deadline aborts. The bounded thunk passes its child signal to the shared drain so the deadline cancels polling and refuses later delivery.",
	},
};

/**
 * A THIRD population: synchronous scanner-cache reads on a hook path (#3274).
 *
 * ## The recurrence this prevents
 *
 * `CacheManager.readCache` is synchronous — two `existsSync` plus two
 * `readFileSync`+`JSON.parse` — and `turn_end` ran three of them per delivery.
 * Nothing above could bound it: `bounded()` takes a PROMISE, and the read
 * completes during ARGUMENT EVALUATION, so a wrapper registered a turn_end
 * budget that could never be spent (#3274 probed it against the built seam
 * with an already-aborted signal and `ms: 0`: `bounded()` returned `undefined`
 * and the read had already parsed its JSON). The two populations above scan
 * `await` and `Promise.race` — ASYNC constructs — so a bare synchronous
 * blocking read on a hook path was invisible to the one mechanism built to
 * enumerate turn-end stalls, and #3273's review (H3273-1) found it only by
 * reading the code. That blindness is what this population closes.
 *
 * ## A RATCHET, not an admission table
 *
 * Unlike {@link EXEMPT_SITES} there is no per-site reason text and no way to
 * register a new one: the pin is a COUNT per file, and {@link
 * SYNC_HOOK_READ_CEILING} is the total those counts may never exceed. A new
 * synchronous read on a hook path reds twice — its file's pin and the ceiling
 * — and the only green fix is the async seam (`CacheManager.readCacheAsync`).
 * Migrating one lowers a pin, which also reds, on purpose: the number is the
 * worklist, and #3300 is the umbrella that walks it down to zero and then
 * deletes the synchronous method. Slice 1 (#3274) moved the three turn-end
 * SCANNER stores; every other caller is counted here and unchanged.
 *
 * ## What the detector matches, and what it deliberately does not
 *
 * The member ACCESS `.readCache`, on any receiver, over
 * comment-and-string-blanked source. Three deliberate choices:
 *
 * - Not `cacheManager.readCache`: a guard that enumerates one receiver
 *   spelling is AGENTS.md defect shape 34, and the shipped tree already holds
 *   `args.cacheManager.readCache` beside `cacheManager.readCache`, so renaming
 *   the local would have walked the count DOWN — the direction this ratchet
 *   reads as progress.
 * - Not the call PARENTHESES either. The first version required `(` or a
 *   generic before it and measured 10 reads in `runtime-turn.ts` where there
 *   are 12: `readCache<{ testRunGeneration?: number; }>(…)` puts a `;` inside
 *   the type argument, and three of the four in `test-runner-delivery.ts` hid
 *   the same way. A member access needs no balanced-generic parser to find,
 *   and a bare reference that is not called (`const read = cm.readCache`) is a
 *   use of the synchronous seam too.
 * - `readCacheAsync` does not match: the lookahead refuses an identifier
 *   character after `readCache`, so the remedy is never counted as the defect.
 */
const SYNC_HOOK_READ_FILES = [
	...hookPathFiles(REPO_ROOT),
	...hookHelperModules(REPO_ROOT),
	// Two hops from the handler, through the knip and dead-code lanes: listed so
	// that moving their reads there did not take them out of the count (#6165).
	// From disk, so a read moved into a new turn-end module stays counted.
	...turnEndModules(REPO_ROOT).map((rel) => path.join(REPO_ROOT, rel)),
];

/** `.readCache` on any receiver, never `.readCacheAsync`. */
const SYNC_CACHE_READ = /\.readCache(?![A-Za-z0-9_$])/;

/**
 * `codeMatches` is what makes this a CODE scan: it blanks comments and string
 * contents and drops every match that lands in them. The population
 * measurement and the mutation cases below both go through this one function,
 * so the fixtures prove the property the population actually has. An explicit
 * `stripSource` here was measured to be redundant — deleting it left every
 * case green, because `codeMatches` had already done it — and a guard nobody
 * can red is one more thing to keep true for nothing.
 */
function countSyncCacheReads(source: string): number {
	return codeMatches(source, SYNC_CACHE_READ).length;
}

/** rel -> synchronous `readCache` calls in it RIGHT NOW. */
function measureSyncHookReads(): Record<string, number> {
	const out: Record<string, number> = {};
	for (const absolute of new Set(SYNC_HOOK_READ_FILES)) {
		const rel = relativePosix(REPO_ROOT, absolute);
		const count = countSyncCacheReads(fs.readFileSync(absolute, "utf8"));
		if (count > 0) out[rel] = count;
	}
	return out;
}

/**
 * file -> synchronous `readCache` uses, pinned exactly. Down only; see the
 * header. `clients/runtime-turn.ts` is 11 rather than the 12 on
 * `origin/master`: #3274 moved the scanner-store memo to `readCacheAsync`
 * under `bounded()`. #4725 lowered it to 9 and `clients/git-guard.ts` from 2
 * to 1 by FOLDING, not migrating: the turn end's two `turn-end-findings`
 * reads and git-guard's two now share one synchronous read
 * (`storedRecord`), so one site is left to move to `readCacheAsync`. #4738
 * folded two more the same way, 9 to 7: the turn-end composer's dedupe and
 * main writes read the record through `readTurnEndGuardRecord`, which is
 * that same `storedRecord` read. #5999 S1: `clients/runtime-context.ts` 8 to
 * 6, its three turn-end reads fold onto `waitingTurnEnd`, and
 * `clients/runtime-turn.ts` 7 to 6, the last-delivery record moved to the
 * addressee's slot. That slot read is synchronous too (`readDurableStore`),
 * so the 1 is a move out of this scan, not a migration. #6208 folded three
 * more onto one: the live reads behind the turn-end list merge
 * (`clients/runtime-turn.ts` 6 to 5), the retire (`clients/runtime-context.ts`
 * 6 to 5) and the eligible mark (`clients/test-runner-delivery.ts` 4 to 3) are
 * now the one read inside `commitTestRunRecord` (`clients/test-run-record.ts`,
 * 1), which reads the live record in the same synchronous step as its write.
 * #6165 moved the turn end's two `test-runner-findings` reads to
 * `clients/turn-end/test-runs.ts` and folded them onto one: runtime-turn 5 to
 * 3, 1 there. It then folded the knip and dead-code lanes' two baseline reads
 * onto `readScanBaseline` (`clients/turn-end/project-scan.ts`, 1), runtime-turn
 * 3 to 1.
 *
 * One of `runtime-agent-end.ts`'s two is `typeof cacheManager.readCache ===
 * "function"` — a capability probe, not a read. It is counted on purpose:
 * #3300's last slice deletes the method, and deletion sweeps dependents
 * first, so a use that would break is exactly what this table must show.
 */
const SYNC_HOOK_READS: Readonly<Record<string, number>> = {
	"clients/actionable-warnings.ts": 1,
	"clients/git-guard.ts": 1,
	"clients/runtime-agent-end.ts": 2,
	"clients/runtime-context.ts": 5,
	"clients/runtime-session.ts": 8,
	"clients/runtime-turn.ts": 1,
	"clients/test-run-record.ts": 1,
	"clients/test-runner-delivery.ts": 3,
	"clients/turn-end/project-scan.ts": 1,
	"clients/turn-end/test-runs.ts": 1,
	"tools/lens-diagnostics.ts": 2,
};

/**
 * The total the pins above may never exceed — the ratchet's one number, 39 on
 * `origin/master` before this slice. #3300 lowers it per migrated population;
 * nothing raises it.
 */
const SYNC_HOOK_READ_CEILING = 26;

/** `auditRegistry` takes flat strings; the structure is folded in here. */
function exemptionReasons(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, entry] of Object.entries(EXEMPT_SITES)) {
		const budget = isHookBudgetKey(entry.site)
			? `${HOOK_WALL_BUDGET_MS[entry.site]}ms budget`
			: "no declared budget";
		out[key] =
			`[${entry.family}, ${entry.site}, ${budget}, owner ${entry.owner}] ${entry.reason}`;
	}
	return out;
}

/**
 * Unbounded awaits per turn-end module (#6758). The helper registry accepts a
 * whole module and misses `project-scan.ts`, two hops from any handler, so the
 * count is pinned here over the files on disk: an added await or a new module
 * reds. Bound the await, or raise the number in the diff that says why.
 */
const TURN_END_UNBOUNDED_AWAITS: Readonly<Record<string, number>> = {
	"clients/turn-end/blockers.ts": 1,
	"clients/turn-end/lanes/dead-code.ts": 4,
	"clients/turn-end/lanes/govulncheck.ts": 1,
	"clients/turn-end/lanes/knip.ts": 3,
	"clients/turn-end/lanes/madge.ts": 2,
	"clients/turn-end/lanes/secrets.ts": 2,
	// The late drain: its reads, its one recovery send and `tell` itself.
	"clients/turn-end/late-answers.ts": 3,
	"clients/turn-end/settle.ts": 1,
	"clients/turn-end/test-runs.ts": 7,
};

// The detector, the key derivation and this file-listing/scan driver are all
// imported from `tests/support/hook-await-scan.ts` — the ONE home shared
// with `scripts/rekey-hook-await-exemptions.mjs` (see that file's header,
// and the usage note above `EXEMPT_SITES`). A vitest test file cannot be
// `import()`ed by a plain Node script, so a second, hand-copied detector in
// the script would be the single-source-of-truth violation AGENTS.md flags.
const awaits = scanFiles(
	REPO_ROOT,
	hookPathFiles(REPO_ROOT),
	findUnboundedAwaitLines,
	"",
);
const races = scanFiles(
	REPO_ROOT,
	shippedSourceFiles(REPO_ROOT),
	findHandRolledRaceLines,
	"race:",
	(rel) => rel === DEFINITION_FILE,
);
const boundedCalls = scanFiles(
	REPO_ROOT,
	shippedSourceFiles(REPO_ROOT),
	findBoundedCallLines,
	"call:",
	(rel) => rel === DEFINITION_FILE,
);

const boundedForms = scanBoundedCallForms(
	REPO_ROOT,
	shippedSourceFiles(REPO_ROOT),
	(rel) => rel === DEFINITION_FILE,
);
/** Every shipped file's `bounded` references the call detector cannot see. */
const boundedReferences = shippedSourceFiles(REPO_ROOT).flatMap((absolute) => {
	const rel = relativePosix(REPO_ROOT, absolute);
	if (rel === DEFINITION_FILE) return [];
	return findBoundedReferenceLines(fs.readFileSync(absolute, "utf8")).map(
		(line) => `${rel}:${line}`,
	);
});

/** rel -> unbounded-await count for every one-hop helper that has any. */
function measureHelperModules(): Record<string, number> {
	const out: Record<string, number> = {};
	for (const absolute of hookHelperModules(REPO_ROOT)) {
		const rel = relativePosix(REPO_ROOT, absolute);
		const count = findUnboundedAwaitLines(
			stripSource(fs.readFileSync(absolute, "utf8")),
		).length;
		if (count > 0) out[rel] = count;
	}
	return out;
}

describe("#2523 AC1 every hook-path await is bounded, and no new hand-rolled race", () => {
	it("keeps hook admission registries sorted", () => {
		// #2671 recurrence: an unsorted admission is a merge-conflict magnet.
		expect(() => assertSortedRegistry("fixture", ["b", "a"])).toThrow(
			"entries must be sorted",
		);
		assertSortedRegistry("EXEMPT_SITES", Object.keys(EXEMPT_SITES));
		assertSortedRegistry("BOUNDED_CALL_SITES", Object.keys(BOUNDED_CALL_SITES));
		assertSortedRegistry("SYNC_HOOK_READS", Object.keys(SYNC_HOOK_READS));
	});
	it(
		"scans both file groups and finds both families (a dead scan is not a clean one)",
		() => {
			// Two floors, two failure modes (#1755 review F4): a broken walk and a
			// broken detector must not share a message.
			expect(awaits.scanned).toBeGreaterThanOrEqual(8);
			expect(races.scanned).toBeGreaterThanOrEqual(200);
			expect(awaits.occurrences.length).toBeGreaterThanOrEqual(1);
			expect(races.occurrences.length).toBeGreaterThanOrEqual(1);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("recognises a real bound and nothing else", () => {
		// Mutation guard on the DETECTOR (defect shape 10): each fixture is a
		// shape that appears in the scanned files today, or the shape slice 2
		// will replace it with.
		expect(findUnboundedAwaitLines("await loadBootstrapClients();")).toEqual([
			1,
		]);
		expect(
			findUnboundedAwaitLines(
				'await bounded(loadBootstrapClients(), { ms: 500, signal, hook: "tool_result", label: "bootstrap" });',
			),
		).toEqual([]);
		// A deadline with no signal is HALF a bound, which is the defect.
		expect(findUnboundedAwaitLines("await withBudget(sweep(), 500);")).toEqual([
			1,
		]);
		// #2530 round 3 F2: round 1 accepted this because the word `signal`
		// appeared ANYWHERE in the call's own parentheses — even here, where it
		// names an argument of the WRAPPED work (`sweep`), not anything reaching
		// `withDeadline`'s own race. None of `withDeadline`/`withTimeout`/
		// `withBudget`/`withinRemaining` takes a `signal` parameter at all
		// (`DeadlineOptions` has none), so the match was pure substring — the
		// exact deadline-only hole #2523 exists to close, reopened by text
		// instead of semantics. `bounded()` is the only accepted shape now.
		expect(
			findUnboundedAwaitLines(
				"await withDeadline(sweep(), { ms: 500, signal });",
			),
		).toEqual([1]);
		expect(
			findUnboundedAwaitLines(
				"await withTimeout(sweep(cwd, { signal }), 500);",
			),
		).toEqual([1]);
		expect(
			findUnboundedAwaitLines(
				"await withinRemaining(sweep(cwd, { signal }), deadlineAt);",
			),
		).toEqual([1]);
		// Review round 2 (F3): a bare `Promise.race` is NEVER a bound here,
		// even when the word `signal` appears in it. A signal-only race is the
		// mirror image of the deadline-only defect — the shape
		// `clients/project-diagnostics/fresh-fetch.ts:670` already has, and the
		// one this file's own inventory names as "signal only, no deadline" —
		// so accepting it let a half-bound pass BOTH families at once. Round 1
		// pinned that hole as correct. A new race is forbidden by the
		// `hand-rolled-race` family anyway, which leaves `bounded()` as the only
		// accepted form.
		expect(
			findUnboundedAwaitLines(
				"await Promise.race([sweep(), aborted(signal)]);",
			),
		).toEqual([1]);
		// #2530 round 3 F3: `Promise.any` is the same first-settlement-wins
		// shape as `Promise.race` with a timer arm.
		expect(
			findUnboundedAwaitLines("await Promise.any([sweep(), aborted(signal)]);"),
		).toEqual([1]);
		// Including the timer-bearing spelling: the race family forbids it, and
		// the await family must not quietly call it bounded on the way past.
		expect(
			findUnboundedAwaitLines(
				"await Promise.race([sweep(), timeout(AbortSignal.timeout(5), signal)]);",
			),
		).toEqual([1]);
		// A line is bounded only if EVERY await on it is.
		expect(
			findUnboundedAwaitLines(
				'await bounded(a(), { ms: 1, signal, hook: "h", label: "l" }) + await raw();',
			),
		).toEqual([1]);
		// Not a keyword: a property named `await`, an identifier tail.
		expect(findUnboundedAwaitLines("queue.await(job);")).toEqual([]);
		expect(findUnboundedAwaitLines("const awaited = value;")).toEqual([]);
		// Comments and strings are blanked before the scan reaches them.
		expect(
			findUnboundedAwaitLines(stripSource("// await loadBootstrapClients();")),
		).toEqual([]);
		expect(
			findUnboundedAwaitLines(stripSource('const s = "await sweep();";')),
		).toEqual([]);
	});

	it("recognises a hand-rolled timeout race and nothing else", () => {
		expect(
			findHandRolledRaceLines(
				[
					"const winner = await Promise.race([",
					"\twork(),",
					"\tnew Promise((resolve) => setTimeout(resolve, 5000)),",
					"]);",
				].join("\n"),
			),
		).toEqual([1]);
		expect(
			findHandRolledRaceLines(
				"await Promise.race([work(), abortPromise(AbortSignal.timeout(500))]);",
			),
		).toEqual([1]);
		// #2530 round 3 F3: `Promise.any` is the same first-settlement-wins
		// shape as `Promise.race` with a timer arm, and round 1 matched only
		// `race`.
		expect(
			findHandRolledRaceLines(
				"await Promise.any([work(), new Promise((r) => setTimeout(r, 500))]);",
			),
		).toEqual([1]);
		// The dominant spelling: the timer arm hoisted into a named local a few
		// lines above the race. An inline-only detector called this clean.
		expect(
			findHandRolledRaceLines(
				[
					"const timeoutPromise = new Promise((resolve) => {",
					"\ttimeoutHandle = setTimeout(() => resolve(TIMED_OUT), budgetMs);",
					"});",
					"const raced = await Promise.race([work(), timeoutPromise]);",
				].join("\n"),
			),
		).toEqual([4]);
		// No timer in view is not proof of none: either arm may be built in a
		// helper, so a new race needs a row that says what its arms are (#6387).
		expect(
			findHandRolledRaceLines("await Promise.race([primary(), secondary()]);"),
		).toEqual([1]);
		expect(
			findHandRolledRaceLines(
				stripSource("// Promise.race([work(), setTimeout(done, 5)])"),
			),
		).toEqual([]);
	});

	// Recurrence (#6387): the scan looked for a timer in the 25 lines above a
	// race, so `safeSendRequest`'s, armed 50 lines up, was never flagged.
	it("flags a race whose timer is armed far above it", () => {
		const filler = Array.from({ length: 50 }, (_, i) => `const f${i} = ${i};`);
		expect(
			findHandRolledRaceLines(
				[
					"const timer = setTimeout(() => release(TIMED_OUT), ms);",
					...filler,
					"const reply = await Promise.race([sent, released]);",
				].join("\n"),
			),
		).toEqual([52]);
	});

	it.each([
		[
			"work and a timer settling one executor",
			"new Promise((resolve) => { setTimeout(resolve, ms); work.then(resolve); });",
		],
		[
			"a settle function handed out beside the timer",
			"new Promise((r) => { release = r; setTimeout(() => r(LATE), ms); });",
		],
		[
			"a second timer",
			"new Promise((r) => { setTimeout(r, a); setTimeout(r, b); });",
		],
		[
			"a renamed or injected timer",
			"new Promise((r) => { deps.setTimeoutFn(r, ms); });",
		],
		[
			"an interval",
			"new Promise((r) => { setInterval(() => done() && r(), 10); });",
		],
		[
			"an abort timeout",
			"new Promise((r) => { AbortSignal.timeout(ms).onabort = r; });",
		],
		[
			"parameters the scan cannot name",
			"new Promise((...settle) => setTimeout(settle[0], ms));",
		],
		[
			"an executor with no parameter list",
			"new Promise(function () { setTimeout(arguments[0], ms); });",
		],
		[
			"type arguments that hold parentheses",
			"new Promise<() => void>((r) => { setTimeout(r, ms); work.then(r); });",
		],
		["a constructor with no call", "const p = new Promise;"],
		["an aliased Promise", "const P = Promise; await P.race([a, b]);"],
		["a cast Promise", "await (Promise as any).race([a, b]);"],
		["an optional race", "await Promise?.race([a, b]);"],
		["a race off the global object", "await globalThis.Promise.race([a, b]);"],
		["withResolvers", "const d = Promise.withResolvers<void>();"],
		["an aliased setTimeout", "const later = setTimeout; later(done, ms);"],
		[
			"a renamed setTimeout import",
			'import { setTimeout as delay } from "node:timers/promises";',
		],
	])("refuses %s", (_name, source) => {
		expect(findHandRolledRaceLines(stripSource(source))).toEqual([1]);
	});

	it.each([
		["a one-line delay", "await new Promise((r) => setTimeout(r, 10));"],
		[
			"a delay with an unref'd timer",
			"await new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });",
		],
		[
			"a delay that settles with a value",
			"new Promise((_, reject) => { t = setTimeout(() => reject(new Error(why)), ms); });",
		],
		[
			"a delay whose type arguments hold an arrow",
			"new Promise<() => void>((r) => setTimeout(() => r(done), ms));",
		],
		["an executor with no timer", "new Promise((r) => child.once(name, r));"],
		["a type", "let p: Promise<void> | undefined;"],
		["an instanceof check", "if (value instanceof Promise) await value;"],
		["a combinator", "await Promise.all([Promise.resolve(1)]);"],
		["a timer outside a promise", "timer = setTimeout(flush, ms);"],
		["a timer type", "let t: ReturnType<typeof setTimeout>;"],
	])("admits %s", (_name, source) => {
		expect(findHandRolledRaceLines(stripSource(source))).toEqual([]);
	});

	// Recurrence (AGENTS.md shape 69, spelling enumerator): the call head was
	// `Promise.race(` and nothing else, so `clients/lsp/index.ts`'s
	// `Promise.race<…>(` client-wait race read as no race at all.
	it("refuses a race reached through type arguments, an alias, a binding or a computed access", () => {
		const filler = Array.from({ length: 30 }, (_, i) => `const f${i} = ${i};`);
		// Type arguments: the timer arm is in the call's own parentheses.
		expect(
			findHandRolledRaceLines(
				[
					"const r = await Promise.race<string | undefined>([",
					"\twork(),",
					"\tnew Promise<undefined>((resolve) => setTimeout(resolve, 5)),",
					"]);",
				].join("\n"),
			),
		).toEqual([1]);
		// An alias: the call site is far from the reference and names no timer.
		expect(
			findHandRolledRaceLines(
				[
					"const race = Promise.race.bind(Promise);",
					...filler,
					"const r = await race([work(), sleepArm()]);",
				].join("\n"),
			),
		).toEqual([1]);
		// A value reached through another binding.
		expect(
			findHandRolledRaceLines(
				[
					"const { race } = Promise;",
					...filler,
					"const r = await race([work(), sleepArm()]);",
				].join("\n"),
			),
		).toEqual([1]);
		// A computed access (string contents are blanked before the scan).
		expect(
			findHandRolledRaceLines(
				stripSource('const r = await Promise["race"]([work(), sleepArm()]);'),
			),
		).toEqual([1]);
	});

	it("MUTATION: a bare await planted on a hook path goes red, and bounded() makes it green", () => {
		// The end-to-end proof, through the REAL detector and the REAL audit —
		// not a hand-typed key. Planting the await must fail the guard even
		// though its file is full of already-exempted siblings.
		const rel = "clients/runtime-probe-hook.ts";
		const planted = [
			"export async function onProbeTurnEnd(deps: ProbeDeps): Promise<void> {",
			"\tawait sweepInlineBlockerFreshness(deps);",
			"}",
		].join("\n");
		const plantedRawLines = planted.split("\n");
		const plantedHits = findUnboundedAwaitLines(stripSource(planted));
		expect(plantedHits).toEqual([2]);
		const plantedAudit = auditRegistry({
			sweepName: "hook-await-bounds sweep",
			flagged: plantedHits.map((line) => ({
				key: awaitOccurrenceKey(rel, plantedRawLines, line - 1),
				detail: `${rel}:${line}`,
			})),
			registered: [],
			exemptions: exemptionReasons(),
			minFlagged: 1,
		});
		expect(plantedAudit.unaccounted).toHaveLength(1);
		expect(plantedAudit.problems.join("\n")).toContain("neither");

		// The same await wrapped in bounded() is not flagged at all, so there is
		// nothing left for an exemption to excuse.
		const wrapped = [
			"export async function onProbeTurnEnd(deps: ProbeDeps): Promise<void> {",
			"\tawait bounded(sweepInlineBlockerFreshness(deps), {",
			"\t\tms: HOOK_WALL_BUDGET_MS.turn_end,",
			"\t\tsignal: deps.signal,",
			'\t\thook: "turn_end",',
			'\t\tlabel: "sweepInlineBlockerFreshness",',
			"\t});",
			"}",
		].join("\n");
		expect(findUnboundedAwaitLines(stripSource(wrapped))).toEqual([]);
	});

	it("every exemption names a declared hook budget or a stated non-hook reason", () => {
		const entries = Object.entries(EXEMPT_SITES);
		for (const [key, entry] of entries) {
			expect(
				isHookBudgetKey(entry.site) ||
					entry.site === "off-hook" ||
					entry.site === "unbudgeted-hook",
				`${key}: site "${entry.site}" is not a declared hook budget key`,
			).toBe(true);
			expect(entry.owner, `${key}: no owning issue`).toMatch(/#\d+/);
			expect(
				key.startsWith("race:") === (entry.family === "hand-rolled-race"),
				`${key}: family "${entry.family}" does not match the key namespace`,
			).toBe(true);
		}
		// The binding to clients/hook-budgets.ts must not be vacuous: if every
		// entry were "off-hook" the table would assert nothing about any hook.
		const hookOwned = entries.filter(([, entry]) =>
			isHookBudgetKey(entry.site),
		);
		expect(hookOwned.length).toBeGreaterThanOrEqual(
			Math.max(1, Math.floor(entries.length / 4)),
		);
	});

	it(
		"derives the helper set from the import graph, not from a list of names",
		() => {
			// #2557 review F4. The round-1 shape was six hand-written module names,
			// which is defect shape 34: it could not see `clients/observed-mutation.ts`
			// or `clients/lsp/index.ts` — modules this PR itself labels hook-reached.
			const helpers = hookHelperModules(REPO_ROOT).map((absolute) =>
				relativePosix(REPO_ROOT, absolute),
			);
			// A dead walk is not a clean one: the resolver returning [] (a stray
			// `strings: "blank"` erases every specifier, which it did on the first
			// cut) would make every count below vacuously correct.
			expect(helpers.length).toBeGreaterThanOrEqual(100);
			// The facade is now the one-hop LSP boundary; its implementation module
			// remains behind that adapter and is covered by the LSP population.
			expect(helpers).toContain("clients/observed-mutation.ts");
			expect(helpers).toContain("clients/lsp/capabilities.ts");
			expect(helpers).toContain("clients/formatters.ts");
			// ...and one it WRONGLY included: `clients/dispatch/dispatcher.ts` is
			// two hops out, through `clients/dispatch/integration.ts`.
			expect(helpers).not.toContain("clients/dispatch/dispatcher.ts");
			expect(
				localImportTargets(
					path.join(REPO_ROOT, "clients/dispatch/integration.ts"),
				).map((absolute) => relativePosix(REPO_ROOT, absolute)),
			).toContain("clients/dispatch/dispatcher.ts");
			// ...and one the TYPE-ONLY exclusion above wrongly included before this
			// PR: `clients/lsp/client.ts` is reached from a hook handler only for
			// its exported TYPES (`LSPDiagnostic`/`LSPCodeAction` in signatures);
			// the actual value-level LSP client is `clients/lsp/index.ts`'s
			// `getLSPService()`.
			expect(helpers).not.toContain("clients/lsp/client.ts");
			// A hook handler is not its own helper.
			for (const handler of hookPathFiles(REPO_ROOT)) {
				expect(helpers).not.toContain(relativePosix(REPO_ROOT, handler));
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// #2557 review friction: 9 modules / 128 awaits (`clients/lsp/client.ts`
	// alone contributing 75) reached the one-hop set ONLY through an
	// `import type` clause, never a value import — a hook handler that
	// imports a TYPE from a helper never actually calls into it, so counting
	// it as a hook-reached module is a false positive the reviewer measured
	// tripping 22% of recently merged PRs. A type edge is not a call.
	it("does not count a module reached only through import type / export type", () => {
		const dir = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-hook-await-type-only-"),
		);
		try {
			fs.writeFileSync(
				path.join(dir, "type-only-target.ts"),
				"export interface A {}\n",
			);
			fs.writeFileSync(
				path.join(dir, "value-target.ts"),
				"export const B = 1;\n",
			);
			fs.writeFileSync(
				path.join(dir, "mixed-target.ts"),
				"export interface C {}\nexport const D = 1;\n",
			);
			fs.writeFileSync(
				path.join(dir, "importer.ts"),
				[
					'import type { A } from "./type-only-target.js";',
					'import { B } from "./value-target.js";',
					// A mixed clause: an inline `type` specifier alongside a real
					// value one. The whole DECLARATION does not start with `type`,
					// so this stays a real edge (the module IS called into).
					'import { type C, D } from "./mixed-target.js";',
					'export type { A as AReExport } from "./type-only-target.js";',
					"",
					"export function use(): void {",
					"  void B;",
					"  void D;",
					"}",
					"",
				].join("\n"),
			);
			const targets = localImportTargets(path.join(dir, "importer.ts")).map(
				(absolute) => path.basename(absolute),
			);
			expect(targets).not.toContain("type-only-target.ts");
			expect(targets).toContain("value-target.ts");
			expect(targets).toContain("mixed-target.ts");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it(
		"registers every one-hop helper module that holds an unbounded await",
		() => {
			// Recurrence (#2557 review F4): 18 planted unbounded awaits in
			// `clients/observed-mutation.ts` and 148 in `clients/lsp/index.ts` left
			// the sweep green because a six-name hand list never reached them. The
			// registered list names modules, not counts (#6207), so a module that
			// gains its first unbounded await reds as unaccounted.
			const measured = measureHelperModules();
			const audit = auditRegistry({
				sweepName:
					"hook helper unbounded-await modules (#2523 slice 3 worklist)",
				flagged: Object.keys(measured),
				registered: HELPER_UNBOUNDED_MODULES,
				// Vacuity floor: an empty measurement would make the audit below pass on
				// nothing at all.
				minFlagged: 50,
				remediation:
					"A module a registered hook handler imports DIRECTLY holds an " +
					"unbounded await and is not registered. Wrap the await in bounded() " +
					"(clients/deadline-utils.ts), or add the module to " +
					"HELPER_UNBOUNDED_MODULES and say why it cannot be bounded. " +
					HELPER_EXEMPTION_REASON,
			});
			expect(audit.problems, audit.problems.join("\n\n")).toEqual([]);
			// A registered module that left the one-hop set (deleted, renamed, or no
			// longer imported by a handler) pre-admits its old name if it returns.
			const oneHop = new Set(
				hookHelperModules(REPO_ROOT).map((absolute) =>
					relativePosix(REPO_ROOT, absolute),
				),
			);
			expect(
				HELPER_UNBOUNDED_MODULES.filter((module) => !oneHop.has(module)),
				"registered modules no longer in the one-hop set",
			).toEqual([]);
			assertSortedRegistry(
				"HELPER_UNBOUNDED_MODULES",
				HELPER_UNBOUNDED_MODULES,
			);
			expect(HELPER_EXEMPTION_REASON.length).toBeGreaterThan(120);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"pins every hook-path file's synchronous readCache count",
		() => {
			// Recurrence prevented (#3274): `turn_end` ran three synchronous
			// `CacheManager.readCache` calls per delivery — 2 existsSync + 2
			// readFileSync/JSON.parse each — that NO population here could see,
			// because both scan async constructs. `bounded()` cannot bound one: the
			// read finishes during argument evaluation, before bounded() receives a
			// promise. A new one must red, and a migrated one must lower a number.
			const measured = measureSyncHookReads();
			// Vacuity floor: an empty measurement would make the audit pass on
			// nothing at all, which is how #1718 read clean for months.
			expect(Object.keys(measured).length).toBeGreaterThanOrEqual(5);
			const audit = auditSymbolCounts({
				sweepName: "sync-hook-read ratchet (#3274, umbrella #3300)",
				counts: measured,
				pinned: SYNC_HOOK_READS,
				remediation:
					"A hook-path file gained or lost a synchronous CacheManager.readCache " +
					"call. A NEW one is refused: it cannot be bounded (bounded() takes a " +
					"promise; the read completes during argument evaluation), so use " +
					"`readCacheAsync` and await it under bounded() with the hook's budget " +
					"and ctx.signal — the shape `readScannerCache` in clients/runtime-turn.ts " +
					"uses. A MIGRATED one lowers its file's pin and SYNC_HOOK_READ_CEILING " +
					"in the same PR; #3300 is the umbrella that walks this table to zero " +
					"and then deletes the synchronous method.",
			});
			expect(audit.problems, audit.problems.join("\n\n")).toEqual([]);
			// The ratchet itself: the total only ever goes down.
			const total = Object.values(measured).reduce((sum, n) => sum + n, 0);
			expect(total).toBeLessThanOrEqual(SYNC_HOOK_READ_CEILING);
			expect(
				Object.values(SYNC_HOOK_READS).reduce((sum, n) => sum + n, 0),
			).toBeLessThanOrEqual(SYNC_HOOK_READ_CEILING);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("MUTATION: the sync-read detector sees calls, not prose or spellings", () => {
		// The self-excuse direction is the dangerous one for a ratchet that
		// counts DOWN: a real call the detector stops seeing reads as progress.
		// So the receiver is not part of the match, and a comment or a string
		// mentioning the call cannot change the number either way.
		expect(countSyncCacheReads("cacheManager.readCache(a, b);")).toBe(1);
		expect(countSyncCacheReads("args.cacheManager.readCache<Foo>(a, b);")).toBe(
			1,
		);
		expect(countSyncCacheReads("cm.readCache(a, b);")).toBe(1);
		// A type argument holding a `;` is the shape the first version of this
		// detector missed — three of four in `test-runner-delivery.ts` and two in
		// `runtime-turn.ts` — reading 10 where there were 12.
		expect(
			countSyncCacheReads("cm.readCache<{\n  gen?: number;\n}>('x', cwd);"),
		).toBe(1);
		// The async seam is the remedy, never a member of the population.
		expect(countSyncCacheReads("await cm.readCacheAsync(a, b);")).toBe(0);
		// A comment and a string naming the call satisfy nothing (F7).
		expect(countSyncCacheReads("// cacheManager.readCache(a, b);")).toBe(0);
		expect(
			countSyncCacheReads('const s = "cacheManager.readCache(a, b)";'),
		).toBe(0);
		expect(
			countSyncCacheReads("/** cacheManager.readCache(a, b) */ noop();"),
		).toBe(0);
	});

	it(
		"registers every shipped bounded() call with the provenance of its signal",
		() => {
			// #2557 review F2. `bounded()` reads a missing signal as one that never
			// aborts, so a seam with an optional signal runs on ONE live bound
			// whenever its caller had none. Round 1 made that greppable with a
			// `NEVER_ABORTED` sentinel — a second concept for behaviour bounded()
			// already had. Registering the CALLS instead covers the same seams
			// without one, and covers sites that would never have named a sentinel.
			const audit = auditRegistry({
				sweepName: "bounded() call-site registry (#2523)",
				flagged: boundedCalls.occurrences,
				registered: [],
				exemptions: Object.fromEntries(
					Object.entries(BOUNDED_CALL_SITES).map(([key, row]) => [
						key,
						row.signal,
					]),
				),
				scannedCount: boundedCalls.scanned,
				minScanned: 200,
				minFlagged: 1,
				remediation:
					"A new bounded() call site. Add an entry here keyed by the printed " +
					"occurrence key: `signal` says WHERE its signal comes from and whether " +
					"that source can be undefined (if it can, this call runs on the wall " +
					"clock alone whenever it is, which is weaker than #2523's contract and " +
					"has to be a written decision rather than a default), and `work` says " +
					"what happens to the work when a bound fires: `threaded` (pass a thunk, " +
					"`bounded((signal) => work, opts)`), `pure-read`, `outlives:<owner>` or " +
					"`migrate:#<issue>` (#5550).",
			});
			expect(audit.problems, audit.problems.join("\n\n")).toEqual([]);
			for (const [key, row] of Object.entries(BOUNDED_CALL_SITES)) {
				expect(
					row.signal.length,
					`${key}: provenance too thin`,
				).toBeGreaterThan(80);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// Recurrence prevented (#5550, shape 91's `bounded` half): a bound added
	// with no statement of what happens to its work left the work running
	// after the bound gave up (the deadline audit's 8 sites). The `work` column
	// is read against the call's own form, so a row cannot say `threaded` over
	// a promise or `pure-read` over a thunk, and a new call cannot register
	// without the column at all.
	it(
		"every registered bounded() call states what happens to its work, and the word matches the call",
		() => {
			expect(
				auditBoundedWork(BOUNDED_CALL_SITES, boundedForms),
				"BOUNDED_CALL_SITES `work` column",
			).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// Recurrence prevented (#5550): the call detector reads `bounded(` only, so
	// an alias, a value passed on, a re-export or a namespace member would call
	// the primitive where no row could name it (AGENTS.md shape 69: a gate
	// admits the known-good form and refuses the rest).
	it(
		"no module reaches bounded() by any spelling the call detector cannot see",
		() => {
			expect(boundedReferences).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("MUTATION: auditBoundedWork refuses every row it must", () => {
		const forms = new Map<string, "thunk" | "promise">([
			["call:a#f:1", "thunk"],
			["call:b#f:2", "promise"],
		]);
		const ok = { signal: "s", work: "threaded" };
		// The clean pair passes.
		expect(
			auditBoundedWork(
				{ "call:a#f:1": ok, "call:b#f:2": { signal: "s", work: "pure-read" } },
				forms,
			),
		).toEqual([]);
		// A new bounded() with no `work` field (the acceptance case).
		expect(
			auditBoundedWork(
				{ "call:a#f:1": { signal: "s" }, "call:b#f:2": ok },
				forms,
			),
		).toHaveLength(2);
		// Unknown word, empty owner, issue-less migrate.
		for (const work of [
			"detached",
			"outlives:",
			"outlives:x",
			"migrate:#",
			"migrate:5550",
			"",
		]) {
			expect(
				auditBoundedWork({ "call:b#f:2": { signal: "s", work } }, forms),
				work,
			).toHaveLength(1);
		}
		// `threaded` over a promise (a value held in another binding), and a
		// non-threaded word over a thunk.
		expect(auditBoundedWork({ "call:b#f:2": ok }, forms)).toHaveLength(1);
		expect(
			auditBoundedWork(
				{ "call:a#f:1": { signal: "s", work: "pure-read" } },
				forms,
			),
		).toHaveLength(1);
		// A stale row.
		expect(auditBoundedWork({ "call:gone#f:9": ok }, forms)).toHaveLength(1);
	});

	it("MUTATION: the call-form and reference detectors fail closed on spellings nobody planned", () => {
		const form = (src: string) => findBoundedCalls(stripSource(src))[0]?.form;
		// The admitted thunk literals.
		for (const first of [
			"(signal) => work(signal)",
			"() => work()",
			"async (signal: AbortSignal): Promise<number> => work(signal)",
			"signal => work(signal)",
			"async signal => work(signal)",
			"function (signal) { return work(signal); }",
		]) {
			expect(form(`await bounded(${first}, { ms: 1 });`), first).toBe("thunk");
		}
		// Planted spelling 3: the value reached through another binding. A name
		// the detector cannot read is the promise form, so it cannot claim
		// `threaded`.
		for (const first of [
			"w",
			"makeWork()",
			"deps.work",
			"cond ? a : b",
			"await w",
			"(w)",
			"(a, b)",
		]) {
			expect(form(`await bounded(${first}, { ms: 1 });`), first).toBe(
				"promise",
			);
		}
		// The `signal` key is read AFTER the first argument, so a thunk body
		// spelling `signal` cannot stand in for the options' own.
		const keyed = findBoundedCallLines(
			stripSource(
				[
					"await bounded(",
					"\t(signal) =>",
					"\t\twork(signal),",
					"\t{",
					"\t\tms: 1,",
					"\t\tsignal: hookSignal,",
					"\t},",
					");",
				].join("\n"),
			),
		);
		expect(keyed).toEqual([6]);
		// Planted spellings 1 and 2: an alias, and the primitive handed on as a
		// value. Plus the namespace member and the dynamic import. Each is a
		// reference, never a call the table could name.
		const imp = 'import { bounded } from "./deadline-utils.js";\n';
		for (const body of [
			"const b = bounded;\nawait b(p, o);",
			"await run(bounded, p, o);",
			"const [f] = [bounded];",
			"export { bounded };",
		]) {
			expect(findBoundedReferenceLines(imp + body), body).not.toEqual([]);
		}
		expect(
			findBoundedReferenceLines(
				'import { bounded as b } from "./deadline-utils.js";\nawait b(p, o);',
			),
		).not.toEqual([]);
		expect(
			findBoundedReferenceLines(
				'import * as du from "./deadline-utils.js";\nawait du.bounded(p, o);',
			),
		).not.toEqual([]);
		expect(
			findBoundedReferenceLines(
				'const du = await import("./deadline-utils.js");\nawait du.bounded(p, o);',
			),
		).not.toEqual([]);
		// Plant 3, a value reached through another binding: a barrel that
		// re-exports everything, `export * from`, lets a consumer import
		// `bounded` under another name from the barrel (the F2 plant of #5586,
		// which passed the registry test). The barrel line itself is the hit.
		for (const barrel of [
			'export * from "./deadline-utils.js";',
			'export*from"./deadline-utils";',
			'export type * from "../clients/deadline-utils.ts";',
		]) {
			expect(findBoundedReferenceLines(barrel), barrel).toEqual([1]);
		}
		// The plain import, the call, a type-position `typeof`, a comment and a
		// string are not references; nor is a module that never imports bounded.
		expect(
			findBoundedReferenceLines(
				imp +
					"// bounded(x)\nconst s = 'bounded';\ntype T = Parameters<typeof bounded>[1];\nawait bounded(p, o);",
			),
		).toEqual([]);
		expect(
			findBoundedReferenceLines(
				'import { withDeadline } from "./deadline-utils.js";\nconst bounded = 1;\nuse(bounded);',
			),
		).toEqual([]);
	});

	it("MUTATION: the bounded() call detector sees calls and nothing that merely looks like one", () => {
		expect(
			findBoundedCallLines(
				[
					"const settled = await bounded(work(), {",
					"\tms: 5,",
					"\tsignal: deps.signal,",
					'\thook: "turn_end",',
					'\tlabel: "l",',
					"});",
				].join("\n"),
			),
		).toEqual([3]);
		// Shorthand `signal` keys on the same line the value comes from.
		expect(
			findBoundedCallLines(
				[
					'await bounded(w(), { ms, signal, hook: "turn_end", label: "l" });',
				].join("\n"),
			),
		).toEqual([1]);
		// No `signal` property at all (a JS caller): keyed at the call head, so
		// it is still registered rather than invisible.
		expect(findBoundedCallLines("await bounded(w(), { ms: 5 });")).toEqual([1]);
		// The neighbours that must NOT match.
		expect(findBoundedCallLines("await boundedLspCall(call, deps);")).toEqual(
			[],
		);
		expect(findBoundedCallLines("const n = boundedNumber(v, 5);")).toEqual([]);
		expect(findBoundedCallLines("await deps.bounded(work(), opts);")).toEqual(
			[],
		);
		expect(findBoundedCallLines("const c = new BoundedFifoMap(10);")).toEqual(
			[],
		);
		expect(findBoundedCallLines(stripSource("// bounded(w(), o);"))).toEqual(
			[],
		);
	});

	it("documents the heuristic's limits", () => {
		expect(SWEEP_HEURISTIC_LIMITS.length).toBeGreaterThanOrEqual(4);
		for (const limit of SWEEP_HEURISTIC_LIMITS) {
			expect(limit.length).toBeGreaterThan(40);
		}
	});

	it("adds no unbounded await to a turn-end module", () => {
		const counts: Record<string, number> = {};
		for (const rel of turnEndModules(REPO_ROOT)) {
			const source = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
			const found = findUnboundedAwaitLines(stripSource(source)).length;
			if (found > 0) counts[rel] = found;
		}
		expect(counts).toEqual(TURN_END_UNBOUNDED_AWAITS);
	});

	it(
		"every hook-path await and every hand-rolled race is bounded or exempted",
		() => {
			const audit = auditRegistry({
				sweepName: "hook-await-bounds sweep (#2523 AC1)",
				flagged: [...awaits.occurrences, ...races.occurrences],
				registered: [],
				exemptions: exemptionReasons(),
				scannedCount: awaits.scanned + races.scanned,
				// index.ts + mcp/server.ts + clients/mcp/session.ts + eight
				// clients/runtime-*.ts, plus ~450 shipped files for the race scan.
				minScanned: 208,
				minFlagged: 1,
				remediation:
					"An await: wrap it in bounded() from clients/deadline-utils.ts — it " +
					"takes the hook's budget from HOOK_WALL_BUDGET_MS " +
					"(clients/hook-budgets.ts) AND the hook's ctx.signal, and its type " +
					"refuses one without the other. A `race:` key: use bounded() (or " +
					"withDeadline for a signal-less leaf) instead of hand-rolling the " +
					"timer arm. Otherwise add an EXEMPT_SITES entry here keyed by the " +
					"printed occurrence key, with its family, the hook whose budget it " +
					"spends, a real reason, and the issue that owns closing it.",
			});
			expect(audit.problems, audit.problems.join("\n\n")).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("#3938 a harmless insertion inside a long hook handler does not re-key its await", () => {
		// The REAL detector over the built seam: a compile-valid handler whose
		// flagged await starts 397 lines below its declaration, then six
		// harmless lines push it past the old 400-line window. Pre-#3938 the
		// key lost its `#onProbeLongHook:` component; now it is stable.
		const filler = Array.from(
			{ length: 396 },
			(_, i) => `\tconst filler${i} = ${i};`,
		);
		const flagged = "\tawait sweepInlineBlockerFreshness(deps);";
		const before = [
			"export async function onProbeLongHook(deps: ProbeDeps): Promise<void> {",
			...filler,
			flagged,
			"}",
		].join("\n");
		const beforeHits = findUnboundedAwaitLines(stripSource(before));
		expect(beforeHits).toEqual([filler.length + 2]);
		const beforeLines = before.split("\n");
		const beforeKey = awaitOccurrenceKey(
			"clients/runtime-probe-long.ts",
			beforeLines,
			beforeHits[0] - 1,
		);
		expect(beforeKey).toMatch(
			/^clients\/runtime-probe-long\.ts#onProbeLongHook:[0-9a-f]{8}~/,
		);

		const padding = Array.from(
			{ length: 6 },
			(_, i) => `\t// harmless padding line ${i}`,
		).join("\n");
		// Padding lands directly after the DECLARATION, far from the flagged
		// await, so only the owner derivation is under test: the await's own
		// neighbours (its `~context` suffix) are unchanged.
		const after = [
			"export async function onProbeLongHook(deps: ProbeDeps): Promise<void> {",
			padding,
			...filler,
			flagged,
			"}",
		].join("\n");
		const afterHits = findUnboundedAwaitLines(stripSource(after));
		expect(afterHits).toEqual([filler.length + 6 + 2]);
		const afterLines = after.split("\n");
		const afterKey = awaitOccurrenceKey(
			"clients/runtime-probe-long.ts",
			afterLines,
			afterHits[0] - 1,
		);
		expect(afterKey).toBe(beforeKey);
	});

	it(
		"#3938 comment/template padding does not re-key the registered runtime-tool-result await",
		() => {
			// The REAL scan (module-level `awaits`) already keyed every hook-path
			// await. Take the live registered occurrence from it, not a hand-typed
			// hash, and prove below that it is a real exemption.
			const rel = "clients/runtime-tool-result.ts";
			const registeredKey = `${rel}#handleToolResult:7553ced6~60e69ba8`;
			const registered = awaits.occurrences.find(
				(o) => o.key === registeredKey,
			);
			expect(
				registered,
				"the real scan no longer derives the registered #handleToolResult await",
			).toBeDefined();
			expect(Object.hasOwn(EXEMPT_SITES, registered!.key)).toBe(true);

			const rawLines = fs
				.readFileSync(path.join(REPO_ROOT, rel), "utf8")
				.split("\n");
			const flaggedIndex =
				Number(registered!.detail.match(/:(\d+)\s/)?.[1]) - 1;
			expect(awaitOccurrenceKey(rel, rawLines, flaggedIndex)).toBe(
				registered!.key,
			);

			// Insert far from the await (right after handleToolResult's own
			// `} = deps;`) so the flagged line's `~context` neighbours are untouched.
			const declIndex = rawLines.findIndex((l) =>
				/^(?:export\s+)?(?:async\s+)?function\s+handleToolResult\b/.test(l),
			);
			let insertAt = -1;
			for (let i = declIndex; i < flaggedIndex; i++) {
				if (rawLines[i].trim() === "} = deps;") {
					insertAt = i + 1;
					break;
				}
			}
			expect(declIndex).toBeGreaterThanOrEqual(0);
			expect(insertAt).toBeGreaterThan(declIndex);

			// Both shapes were verified byte-identical under `oxfmt` (#3938 r2):
			// the column-0 interior line is stable, so the formatter would not move
			// the fixture that triggers the re-key.
			const paddings: Record<string, string[]> = {
				"template-literal interior": [
					"\tconst noise = `",
					"function fakeFromString() {",
					"`;",
				],
				"block-comment interior": ["/*", "function fakeFromComment() {", "*/"],
			};
			for (const [label, padding] of Object.entries(paddings)) {
				const padded = [
					...rawLines.slice(0, insertAt),
					...padding,
					...rawLines.slice(insertAt),
				];
				const paddedIndex = flaggedIndex + padding.length;
				// The flagged line's own hash and neighbourhood are byte-identical;
				// only the owner derivation could re-key it.
				expect(padded[paddedIndex]).toBe(rawLines[flaggedIndex]);
				expect(
					awaitOccurrenceKey(rel, padded, paddedIndex),
					`${label} must not re-key the registered await`,
				).toBe(registered!.key);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);
});
