/**
 * The #3609 governance ratchet (slice S8, landed with S1 in #3611): no NEW
 * session state outside the session-scope store.
 *
 * The recurrence it prevents: every G2/G5/G10/G18/G21 defect was a piece of
 * session state at a residence that picks its own transition behaviour — a
 * module-level map in a conversation-scoped file, an activation-closure `let`
 * that dies on `/fork` (`pendingForkSnapshot`, #3521/#3589), a
 * `RuntimeCoordinator` field that `resetForSession` stops clearing, or a
 * sidecar writer outside one persistence path (design §0, §3.8). Each
 * population is pinned by NAME at today's value (never by count alone,
 * catalog shape 36), so a new member reds until its author places it — in a
 * store, in a reset, or here with a written reason — and each migration
 * slice shrinks a pin in its own PR.
 *
 * §3.8 item 1 (every registered store is declared, and back) and item 2.6
 * (every `spec.snapshot` is sync) landed with the first stores in S2 (#3612).
 *
 * Not here, and where it lands:
 * - §3.8 item 2.4 (every `pi.on` is wrapped) is
 *   `tests/clients/session-event-guard-sweep.test.ts`; the wrapper's `scope`
 *   option lands with the ambient lineage (S3/S4).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { createReadGuard } from "../../clients/read-guard.js";
import { READ_GUARD_CELL } from "../../clients/read-guard-branch.js";
import {
	beginScope,
	listSessionStores,
	scopeCell,
} from "../../clients/session-scope.js";
import { SESSION_STORE_REGISTRY } from "../support/session-state-registry.js";
import {
	clientSourceFiles,
	clientsRelative,
	containerDeclarationNames,
	moduleContainerNames,
	repoRoot,
} from "../support/session-state-scan.js";
import {
	assertNonEmptyScan,
	assertSortedRegistry,
	matchingCloseIndex,
	stripSource,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";
import { turnEndModules } from "../support/turn-end-modules.js";

/**
 * §3.8 item 2.1: module-level containers and `let`s in the
 * conversation-scoped files, by name. A new name reds; add it here only with
 * a comment saying why it is not a store.
 */
const CONVERSATION_MODULE_STATE: Readonly<Record<string, readonly string[]>> = {
	"clients/dispatch/pending-runner-findings.ts": [],
	"clients/mutation-bridge.ts": [],
	"clients/quiet-window.ts": ["_builtinsRegistered", "_inProgress"],
	"clients/read-guard-branch.ts": [],
	"clients/read-guard-logger.ts": ["generatedCorrelationCounter"],
	"clients/read-guard.ts": [],
	"clients/runtime-agent-end.ts": [],
	"clients/runtime-coordinator.ts": [],
	"clients/runtime-session.ts": [
		// #4780 review: the pending managed-tool refresh TIMER HANDLE. Not a store:
		// it holds no session data, only the one setTimeout a `/reload` must
		// cancel, and `resetSessionScopedState` (the same function that re-arms
		// every other session latch) clears it. A store here would have to
		// survive a reload, which is exactly the defect.
		"managedToolRefreshTimer",
	],
	"clients/runtime-tool-call.ts": [],
	"clients/runtime-tool-result.ts": [
		"GIT_GLOBAL_OPTIONS_WITH_VALUE",
		"GIT_INTEGRATION_SUBCOMMANDS",
		"inFlightPipelines",
		"lastAnalyzedStateByFile",
	],
	"clients/runtime-turn.ts": ["lspIdleResetTimeout", "pendingSweepRearm"],
	// The declared stores (#3612): one entry per `defineSessionStore` call at
	// module load, never per session; item 1 below pins its members by name.
	"clients/session-scope.ts": ["sessionStores"],
	"clients/test-runner-delivery.ts": ["pending"],
	"clients/tool-set-policy.ts": [],
	"clients/turn-summary.ts": [],
	"clients/widget-state.ts": [
		// widget.hideWhenClean: the hide-delay timer handle and the time the widget
		// first read clean. Not a store: they hold no conversation facts, only
		// render timing, and `clearWidgetState` resets both.
		"clearHideTimer",
		"clearSinceMs",
		// #6884: keys of `files` that left because the file was deleted. Not a
		// store: it guards `files` against late answers, is bounded, and is
		// cleared wherever `files` is.
		"deletedFiles",
		"diagnosticsWriteGuard",
		"files",
		"lspServers",
		"nextInactivePruneSize",
		"renderedDependencyDriftFiles",
		"requestRenderFn",
		"runnerWriteGuard",
		"sessionLanguages",
		"staleReconcileTimer",
		// #5588: the activation-scoped store-change listener. Not a store: it
		// holds one callback and no conversation facts, and `clearWidgetState`
		// deliberately keeps it so a reset still reaches the projection.
		"widgetChangeFn",
		// widget.autoClearTurns: the turn counter rows age against. Not a store:
		// it holds no conversation facts, every record's `touchedTurn` is
		// relative to it, and `clearWidgetState` resets both together.
		"widgetTurn",
	],
	"index.ts": [
		"_bridgeGetFlag",
		"_lspConfigInitializedCwds",
		"_nextTestRunnerDeliveryOwnerId",
		"_testRunnerDeliveryRegistered",
		"_turnSummaryEmitCtxGetter",
		"_turnSummaryEmitRegistered",
		"cacheManager",
		"lastLoggedLoopWorstMs",
		"latestEventCtx",
		"loadedDispatchIntegration",
		"runtime",
		"sessionSuspectedStalls",
		"sessionWorstRealBlockMs",
	],
};

/**
 * §3.8 item 2.2: one-tab `let`s and containers (`const x = new Map()`, a
 * `clients/` class) in `activateExtension`. They die with the activation,
 * which pi replaces on every transition except `/tree`. #3611 r2 F3 added
 * the containers: `astGrepClient` and `enabledLazyTools` joined the pin.
 */
const ACTIVATION_STATE: Readonly<Record<string, string>> = {
	admittedPrimary:
		"whether this activation ran a full admission; an unmatched leave of one that admitted none keeps the classifier's answer for the registration (#4106, #4704)",
	astGrepClient:
		"a per-activation AstGrepClient handle for the tools this factory registers; it holds no conversation facts",
	codemodeExposure:
		"the codemode decision of this activation's last session_start, read by its later model switches; recomputed at every start (#6443)",
	contextInjectionEnabled:
		"the /lens-context-toggle choice; D6 was not approved, so it resets per activation (N6 accepted)",
	enabledLazyTools:
		"the lazy tools the config enables, derived once per activation (design B6)",
	findingsShown:
		"the /lens-context-show-toggle choice; it starts from contextInjection.show at every activation (#5905)",
	issuesStatusPublished:
		"whether this activation has published the issues status, so a session reset republishes even identical text while a disabled flag stays silent (#5588)",
	lastIssuesStatus:
		"the last text this activation published to the issues status; the dedupe key for a host call that repaints the footer (#5588)",
	lensEnabled:
		"the /lens-toggle choice; D6 was not approved, so it resets per activation (N6 accepted)",
	lensWidgetCollapsed:
		"the header-click collapse choice; D6 was not approved, so it resets per activation (N6 accepted)",
	lensWidgetVisible:
		"the /lens-widget-toggle choice; D6 was not approved, so it resets per activation (N6 accepted)",
	mountedLensWidgetUi: "the UI this activation mounted its widget on",
	ownEventCtx: "the live ctx of this activation's own events",
	ownedSecondaryRoot:
		"the root this declined activation asked to hold under its own holder id, released by its own shutdown (#3849)",
	ownedSessionRole: "this activation's primary or secondary role (#1996)",
	renderInvalidator: "this activation's widget repaint callback",
	scope: "this activation's session scope (#3611)",
	startInFlight:
		"this activation's primary session_start until it returns, so a shutdown that lands before the start adopted hands on the slot left for it (#3881)",
	turnStartScope:
		"the session scope captured at turn_start so a sibling session cannot change the identity used by this turn's delayed delivery (#3613)",
	widgetMountFailureLogged: "a once-per-activation log latch for the mount",
};

/**
 * §3.8 item 2.3: every `RuntimeCoordinator` field and whether
 * `resetForSession` resets it. A new field reds until classified; a field
 * that stops being reset (or starts) reds too. `kept` fields carry a reason.
 */
const COORDINATOR_FIELDS: Readonly<Record<string, "reset" | string>> = {
	_cachedExports: "reset",
	_callWrites: "reset",
	_cascadeSessionStats: "reset",
	_complexityBaselines: "reset",
	_coordinatorId:
		"kept: the construction scope's ticket names this coordinator on every session_scope_transition row (#3611)",
	_droppedMutationReceipts: "reset",
	_errorDebtBaseline:
		"kept: a project baseline (design A14), re-derived by its own producer",
	_fileLastProjectSeq: "reset",
	_fileSeq: "reset",
	_fixedThisTurn: "reset",
	_foreignReadGuards: "reset",
	_foreignTurnKeys:
		"kept: a live concurrent session's turn key outlives the primary's replacement; its own shutdown removes it (forgetTurnSession, #3613)",
	_foreignTurns:
		"kept: a count that only orders concurrent sessions' turn keys, which stay distinct across a reset (#3613)",
	_gitGuardCacheUnknown: "reset",
	_gitGuardMemo: "reset",
	_gitGuardUnansweredDispatches: "reset",
	_hasStableSessionId: "reset",
	_lifecycleReason:
		"kept: setSessionLifecycle sets it right after resetForSession at every primary start",
	_lspReadWarmState: "reset",
	_mutationReceipts: "reset",
	_nextCascadeSettleToken:
		"kept: a monotonic token source; restarting it would let an old settle's token match a new one",
	_partialApplies:
		"kept: keyed by one call's own input object, so an entry dies with that call and no session can read another's; a call in flight across a reset still reports what its host edit wrote (#5120)",
	_pendingDeferredMutations: "reset",
	_pipelineCrashCounts: "reset",
	_projectRoot: "kept: the project, not the conversation (design A14)",
	_projectRootBound:
		"kept: whether a session start bound _projectRoot, which is kept (#6192)",
	_projectRulesScan:
		"kept: a project scan result with its own refresh (design A14)",
	_projectSeq: "reset",
	_readGuard: "reset",
	_readWidenings: "reset",
	_scope: "reset",
	_sessionStartedAt: "reset",
	_startupScansInFlight: "reset",
	_telemetryModel: "reset",
	_telemetryModelId: "reset",
	_telemetryProvider: "reset",
	_telemetryProviderIsExplicit: "reset",
	_telemetrySessionId: "reset",
	_toolCallAttributions: "reset",
	_turnEndCascadeSettleStarts: "reset",
	_turnIndex: "reset",
	_turnStartProjectSeq: "reset",
	_turnStarts: "reset",
	_turnSummary: "reset",
	_viewLogEntries: "reset",
	_viewMissingThrough: "reset",
	_writeIndex: "reset",
	_writeOrderTurn:
		"kept: drawn from the process counter at every beginTurn (#3540 r2, #3611 N3)",
	blockers: "reset",
	callGraph: "kept: a project graph with its own freshness (design A14)",
	partialApplyRecords: "reset",
	wordIndex: "reset",
};

/**
 * #5999: the blocker store moved out of `RuntimeCoordinator` into
 * `BlockerLedger`, which the coordinator clears through `blockers.clear()` at
 * every `resetForSession`. Item 2.3 holds for its fields too: a field `clear`
 * stops resetting (or starts) reds, as a coordinator field would.
 */
const LEDGER_FIELDS: Readonly<Record<string, "reset" | string>> = {
	_checkedBytes: "reset",
	_inlineBlockerWriteOrder: "reset",
	_owedAnchors: "reset",
	_owedRunners: "reset",
	_ownWritesRunning:
		"kept: a running writer releases its own count when it ends, and a reset under it would leave the next session's record open to its late bytes (#5998)",
	_pendingInlineBlockers: "reset",
	_released: "reset",
	_resolvedBlockerFilesDropped: "reset",
	_resolvedBlockerFilesThisTurn: "reset",
	_storedRefusals: "reset",
	ctx: "kept: the owning coordinator's session rule and turn, fixed at construction",
};

/**
 * §3.8 item 2.5: sidecar writers in the conversation-scoped files, by callee
 * and count. Since S2 (#3612) the one persistence path is `persistScope`
 * (`clients/session-state-store.ts`), so none remains here.
 */
const SIDECAR_WRITERS: Readonly<Record<string, readonly string[]>> = {};

/**
 * Turn-end modules come from disk and pin no state unless listed above: code
 * that left `runtime-turn.ts` stays in view (#6758).
 */
function conversationFiles(): Record<string, readonly string[]> {
	return {
		...Object.fromEntries(turnEndModules(repoRoot).map((file) => [file, []])),
		...CONVERSATION_MODULE_STATE,
	};
}

function read(relative: string): string {
	return fs.readFileSync(path.join(repoRoot, relative), "utf8");
}

/** The balanced body after the first match of `opener`, in stripped source. */
function bodyAfter(source: string, opener: RegExp): string {
	const match = opener.exec(source);
	if (!match) throw new Error(`no ${opener} in source`);
	const open = source.indexOf("{", match.index + match[0].length - 1);
	const close = matchingCloseIndex(source, open, "{", "}");
	if (close === -1) throw new Error(`unbalanced body after ${opener}`);
	return source.slice(open + 1, close);
}

function liveModuleState(relative: string): string[] {
	const lets = [
		...stripSource(read(relative)).matchAll(
			/^(?:export\s+)?let\s+([A-Za-z_$][\w$]*)/gm,
		),
	].map((match) => match[1]);
	return [
		...moduleContainerNames(path.join(repoRoot, relative)),
		...lets,
	].sort();
}

/** One-tab `let`s and containers (`const x = new Map()`) in the factory. */
function liveActivationState(): string[] {
	const activation = bodyAfter(
		stripSource(read("index.ts")),
		/function activateExtension\s*\(/,
	);
	return [
		...[...activation.matchAll(/^\tlet\s+([A-Za-z_$][\w$]*)/gm)].map(
			(match) => match[1],
		),
		...containerDeclarationNames(activation, "\t"),
	].sort();
}

function liveClassFields(
	file: string,
	classOpener: RegExp,
	resetOpener: RegExp,
): Record<string, "reset" | "kept"> {
	const cls = bodyAfter(stripSource(read(file)), classOpener);
	const reset = bodyAfter(cls, resetOpener);
	const fields = [
		...cls.matchAll(
			/^\t(?:(?:private|public|protected|readonly|static)\s+)*(#?[A-Za-z_$][\w$]*)\s*[:=?!]/gm,
		),
		// A constructor parameter property is a field too.
		...cls.matchAll(
			/\bconstructor\s*\(\s*(?:private|public|protected)\s+(?:readonly\s+)?([A-Za-z_$][\w$]*)\s*:/g,
		),
	].map((match) => match[1]);
	return Object.fromEntries(
		fields.map((field) => [
			field,
			// Assigned, or cleared through a method call, inside resetForSession.
			new RegExp(`this\\.${field}\\s*(?:=(?!=)|\\.\\w+\\s*\\()`).test(reset)
				? "reset"
				: "kept",
		]),
	);
}

function liveSidecarWriters(relative: string): string[] {
	return [
		...stripSource(read(relative)).matchAll(
			/\b(saveSessionState|writeFileAtomic\w*)\s*\(/g,
		),
	]
		.map((match) => match[1])
		.sort();
}

/** Both directions: a live name nobody pinned, and a pin nothing matches. */
function diffNames(
	label: string,
	live: readonly string[],
	pinned: readonly string[],
): string[] {
	const problems: string[] = [];
	const remaining = [...pinned];
	for (const name of live) {
		const at = remaining.indexOf(name);
		if (at === -1) problems.push(`UNPINNED ${label}: ${name}`);
		else remaining.splice(at, 1);
	}
	for (const name of remaining) problems.push(`STALE ${label}: ${name}`);
	return problems;
}

describe("session-scope ratchet (#3609 S8)", () => {
	it("keeps its pin tables sorted", () => {
		assertSortedRegistry(
			"CONVERSATION_MODULE_STATE",
			Object.keys(CONVERSATION_MODULE_STATE),
		);
		assertSortedRegistry("ACTIVATION_STATE", Object.keys(ACTIVATION_STATE));
		assertSortedRegistry("COORDINATOR_FIELDS", Object.keys(COORDINATOR_FIELDS));
		assertSortedRegistry("LEDGER_FIELDS", Object.keys(LEDGER_FIELDS));
	});

	it(
		"admits no new module-level state in a conversation-scoped file (item 2.1)",
		() => {
			const problems: string[] = [];
			let scanned = 0;
			for (const [file, pinned] of Object.entries(conversationFiles())) {
				const live = liveModuleState(file);
				scanned += live.length;
				problems.push(...diffNames(file, live, [...pinned].sort()));
			}
			assertNonEmptyScan("conversation module state", scanned, 35);
			expect(problems).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"admits no new activation-closure let or container without a reason (item 2.2)",
		() => {
			const live = liveActivationState();
			assertNonEmptyScan("activation-closure state", live.length, 12);
			expect(
				diffNames(
					"activateExtension state",
					live,
					Object.keys(ACTIVATION_STATE).sort(),
				),
			).toEqual([]);
			for (const [name, reason] of Object.entries(ACTIVATION_STATE))
				expect(reason.length, `${name} needs a reason`).toBeGreaterThan(20);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it.each([
		{
			name: "RuntimeCoordinator",
			file: "clients/runtime-coordinator.ts",
			classOpener: /export class RuntimeCoordinator\b/,
			resetOpener: /^\tresetForSession\s*\(/m,
			pins: COORDINATOR_FIELDS,
			floor: 47,
		},
		{
			name: "BlockerLedger",
			file: "clients/blocker-ledger.ts",
			classOpener: /export class BlockerLedger\b/,
			resetOpener: /^\tclear\s*\(/m,
			pins: LEDGER_FIELDS,
			floor: 8,
		},
	])(
		"classifies every $name field by whether its session reset resets it (item 2.3)",
		({ name, file, classOpener, resetOpener, pins, floor }) => {
			const live = liveClassFields(file, classOpener, resetOpener);
			assertNonEmptyScan(`${name} fields`, Object.keys(live).length, floor);
			const problems = diffNames(
				`${name} field`,
				Object.keys(live).sort(),
				Object.keys(pins).sort(),
			);
			for (const [field, verdict] of Object.entries(live)) {
				const pinned = pins[field];
				if (pinned === undefined) continue;
				const pinnedVerdict = pinned === "reset" ? "reset" : "kept";
				if (pinnedVerdict !== verdict)
					problems.push(
						`${field}: pinned ${pinnedVerdict}, the reset has it ${verdict}`,
					);
				if (pinnedVerdict === "kept" && pinned.length < 20)
					problems.push(`${field}: a kept field needs a reason`);
			}
			expect(problems).toEqual([]);
		},
	);

	it("admits no new sidecar writer in a conversation-scoped file (item 2.5)", () => {
		const problems: string[] = [];
		for (const file of Object.keys(conversationFiles()))
			problems.push(
				...diffNames(
					`${file} sidecar writer`,
					liveSidecarWriters(file),
					SIDECAR_WRITERS[file] ?? [],
				),
			);
		expect(problems).toEqual([]);
	});
});

/** A `defineSessionStore` call (not its declaration), in stripped source. */
const STORE_DECLARATION =
	/(?<!function\s)\bdefineSessionStore\s*(?:<[^>()]*>)?\s*\(/g;

describe("session stores (#3609 §3.8, #3612)", () => {
	/**
	 * The recurrence: a store whose transition behaviour nobody reviewed. A
	 * `defineSessionStore` call with no registry row, or a row whose store was
	 * deleted, reds by name.
	 */
	it(
		"registers every declared session store, and declares every registered one (item 1)",
		async () => {
			const declaring = new Map<string, number>();
			for (const file of clientSourceFiles()) {
				const calls = [
					...stripSource(fs.readFileSync(file, "utf8")).matchAll(
						STORE_DECLARATION,
					),
				].length;
				if (calls > 0) declaring.set(clientsRelative(file), calls);
			}
			for (const file of declaring.keys())
				await import(`../../clients/${file.replace(/\.ts$/, ".js")}`);
			const declared = listSessionStores().map((spec) => spec.name);
			assertNonEmptyScan("declared session stores", declared.length, 4);

			expect(
				diffNames(
					"session store",
					[...declared].sort(),
					Object.keys(SESSION_STORE_REGISTRY).sort(),
				),
			).toEqual([]);
			// Every call site registered one store: none hides in a loop or branch.
			expect([...declaring.values()].reduce((a, b) => a + b, 0)).toBe(
				declared.length,
			);
			for (const [name, row] of Object.entries(SESSION_STORE_REGISTRY))
				expect(declaring.has(row.module), `${name}: ${row.module}`).toBe(true);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	/**
	 * The recurrence: an async snapshot. The hand-off snapshots every store in
	 * the synchronous portion of `session_shutdown`, which does not await; a promise there would
	 * reach the successor as an empty payload.
	 */
	it("snapshots every store synchronously, as JSON (item 2.6)", () => {
		const scope = beginScope({ role: "primary" });
		scopeCell(scope, READ_GUARD_CELL, () => createReadGuard("sweep-2-6", {}));
		for (const spec of listSessionStores()) {
			const payload = spec.snapshot(scope);
			expect(
				typeof (payload as { then?: unknown } | undefined)?.then,
				`${spec.name} snapshot is a thenable`,
			).not.toBe("function");
			expect(payload, `${spec.name} snapshot`).not.toBeUndefined();
			expect(JSON.parse(JSON.stringify(payload)), spec.name).toEqual(payload);
		}
	});
});
