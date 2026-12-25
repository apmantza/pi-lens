/**
 * Automatic test-runner delivery for the post-agent idle window (#2366).
 *
 * Test results remain in `test-runner-findings` for pull diagnostics and the
 * commit guard. This module stages an owner-qualified pointer and marks it
 * eligible for the next context build after the host proves that the agent is
 * idle. Provenance validation stays in `peekTestFindings`, the one shared
 * delivery gate for this cache. On pi, `turn-finding-entries.ts` delivers it.
 */

import type { CacheManager } from "./cache-manager.js";
import { BoundedFifoMap } from "./bounded-cache.js";
import { emitBounded } from "./bounded-telemetry.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { logLatency } from "./latency-logger.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import { hashText } from "./finding-identity.js";
import { peekTestFindings, renderTestFindings } from "./runtime-context.js";
import { commitTestRunRecord, contentGeneration } from "./test-run-record.js";
import type {
	DeferredTestTarget,
	TestRunnerFindingsCache,
} from "./project-diagnostics/runner-adapters/runner-findings.js";
import type { TestRunnerFileSequence } from "./project-diagnostics/runner-adapters/runner-findings.js";

const MAX_PENDING_DELIVERIES = 32;

interface PendingDelivery {
	cwd: string;
	sessionId: string;
	ownerId?: string;
	generation: number;
	targetCount: number;
	createdAt: number;
	eligible: boolean;
	rehydrated?: boolean;
	owner?: TestRunnerDeliveryOwner;
}

// Insertion-ordered, bounded by `set` itself (#4570: was a hand-rolled
// `while (pending.size > MAX) { pending.delete(pending.keys().next().value) }`).
const pending = new BoundedFifoMap<string, PendingDelivery>(
	MAX_PENDING_DELIVERIES,
);

interface StaleVerdict {
	file: string;
	sourceFile: string;
	/** The runner that produced the verdict, or `undefined` on a record written before it was carried. */
	runner: string | undefined;
	gap: number;
}

/**
 * One line per stale verdict, naming the file whose newer state invalidated the
 * run and the re-queue action taken for it. The `known`/`unknown` distinction
 * is already settled by the caller: an `unknown` sequence is never "current"
 * and never reaches here as stale.
 */
function staleVerdictNotice(stale: readonly StaleVerdict[]): string {
	return stale
		.map(
			(entry) =>
				`verdict for an older version of ${entry.sourceFile} (${entry.gap} edit${
					entry.gap === 1 ? "" : "s"
				} ago); ${entry.runner ? "re-running" : "re-run manually"}`,
		)
		.join("\n");
}

interface VerdictAges {
	stale: StaleVerdict[];
	knownCount: number;
	unknown: { sourceFile: string; reason: string }[];
}

/** How many edits each verdict of `data` is behind its source file, now. */
function verdictAges(
	data: TestRunnerFindingsCache,
	runtime: RuntimeCoordinator,
): VerdictAges {
	const ages: VerdictAges = { stale: [], knownCount: 0, unknown: [] };
	for (const verdict of data.verdicts ?? []) {
		const evidence: TestRunnerFileSequence = verdict.fileSeq ?? {
			state: "unknown",
			reason: "legacy-cache-record",
		};
		if (evidence.state === "unknown") {
			ages.unknown.push({
				sourceFile: verdict.sourceFile,
				reason: evidence.reason,
			});
			continue;
		}
		ages.knownCount += 1;
		const gap = runtime.getFileSeq(verdict.sourceFile) - evidence.value;
		if (gap > 0)
			ages.stale.push({
				file: verdict.file,
				sourceFile: verdict.sourceFile,
				runner: verdict.runner,
				gap,
			});
	}
	return ages;
}

/**
 * #2542 ask 3: a stale async verdict is delivered with its gap stated
 * (`staleVerdictNotice`), and a run is queued for the current file sequence.
 * Delivery stays information-preserving (#2523 deliver-never-drop). An
 * `unknown` sequence keeps its own state and queues nothing.
 *
 * The re-queue goes through the deferred-target set the turn-end selection
 * already dispatches first next turn (#2522), so the run for the current bytes
 * is the same mechanism as an unfinished batch, bounded and session-stamped.
 * The re-queue is skipped for a stale verdict with no carried runner (a cache
 * written between #2973 and this change); its gap is still stated.
 */
function settleDeliveredVerdicts(
	cacheManager: CacheManager,
	cwd: string,
	runtime: RuntimeCoordinator,
	delivery: PendingDelivery,
	data: TestRunnerFindingsCache,
): void {
	const { stale, knownCount, unknown } = verdictAges(data, runtime);
	for (const { sourceFile, reason } of unknown)
		recordDegradationOnce({
			kind: "test-runner-delivery",
			subject: `${delivery.sessionId}:${sourceFile}`,
			reason: `missing file sequence evidence (${reason})`,
		});
	if (knownCount === 0 && unknown.length === 0) return;

	const rerunEntries: DeferredTestTarget[] = [];
	for (const entry of stale) {
		if (!entry.runner) continue;
		rerunEntries.push({
			testFile: entry.file,
			sourceFile: entry.sourceFile,
			runner: entry.runner,
			attempts: 0,
			sessionId: delivery.sessionId,
		});
	}

	if (rerunEntries.length > 0)
		commitTestRunRecord(cacheManager, cwd, {
			kind: "requeue-stale",
			sessionId: delivery.sessionId,
			rerun: rerunEntries,
		});

	logLatency({
		type: "phase",
		phase: "test_runner_verdict_delivery",
		filePath: cwd,
		durationMs: 0,
		metadata: {
			sessionId: delivery.sessionId,
			generation: delivery.generation,
			verdictCount: knownCount,
			staleCount: stale.length,
			unknownCount: unknown.length,
			// Bounded so one pathological session cannot grow the row without
			// limit; the full count is `staleCount` beside it.
			staleGaps: stale.map((entry) => entry.gap).slice(0, 32),
			rerunQueued: rerunEntries.length,
		},
	});
}

export interface TestRunnerDeliveryOwner {
	ownerId: string;
	cacheManager: CacheManager;
	runtime: RuntimeCoordinator;
	getCtx: () => {
		cwd?: string;
		isIdle?: () => boolean;
	};
}

function key(cwd: string, sessionId: string, ownerId?: string): string {
	// `cwd` comes from the same host session field at turn_end and settle. Keep
	// that canonical value unchanged so cache reads use the identical workspace
	// identity; dispatch contexts already normalize their own path fields.
	return `${ownerId ?? "direct"}\u0000${cwd}\u0000${sessionId}`;
}

function record(
	identity: string,
	outcome:
		| "staged"
		| "eligible"
		| "delivered"
		| "superseded"
		| "carried"
		| "foreign-session"
		| "delivery-failed",
	delivery: PendingDelivery,
	metadata: Record<string, unknown> = {},
): void {
	emitBounded(
		"test_runner_delivery",
		identity,
		{
			filePath: delivery.cwd,
			durationMs: 0,
			metadata: {
				outcome,
				sessionId: delivery.sessionId,
				generation: delivery.generation,
				targetCount: delivery.targetCount,
				deliveryBoundary: "agent_settled",
				ownership: "pi",
				droppedDetailCount: 0,
				...metadata,
			},
		},
		{
			capPerTurn: { limit: 8, turnIndex: delivery.generation },
			ledgerKind:
				outcome === "delivery-failed" ? "test-runner-delivery" : undefined,
			reason: `test runner delivery ${outcome}`,
		},
	);
}

/** Stage the newest result for this session. Clean results supersede failures. */
export function stageTestRunnerDelivery(args: {
	cwd: string;
	sessionId: string;
	owner?: TestRunnerDeliveryOwner;
	generation: number;
	targetCount: number;
	hasFindings: boolean;
}): void {
	const deliveryKey = key(args.cwd, args.sessionId, args.owner?.ownerId);
	const prior = pending.get(deliveryKey);
	if (prior && prior.generation > args.generation) {
		const superseded: PendingDelivery = {
			cwd: args.cwd,
			sessionId: args.sessionId,
			ownerId: args.owner?.ownerId,
			generation: args.generation,
			targetCount: args.targetCount,
			createdAt: Date.now(),
			eligible: false,
			owner: args.owner,
		};
		record(deliveryKey, "superseded", superseded, {
			currentGeneration: prior.generation,
		});
		return;
	}
	if (!args.hasFindings) {
		if (prior) {
			pending.delete(deliveryKey);
			record(deliveryKey, "superseded", {
				...prior,
				targetCount: args.targetCount,
				generation: args.generation,
			});
		}
		return;
	}
	const delivery: PendingDelivery = {
		cwd: args.cwd,
		sessionId: args.sessionId,
		ownerId: args.owner?.ownerId,
		generation: args.generation,
		targetCount: args.targetCount,
		createdAt: Date.now(),
		eligible: false,
		owner: args.owner,
	};
	pending.set(deliveryKey, delivery);
	record(deliveryKey, "staged", delivery);
	// #5259: a delivery becomes eligible the first time its host reports idle at
	// or after the stage. pi's `isIdle()` is false from a prompt until
	// `agent_settled`, so during a run the settle is where that happens. A result
	// that publishes after the settle has missed it; the host is idle now, the
	// next context build starts the next prompt, and it is eligible at once.
	const owner = args.owner;
	if (!owner) return;
	const ctx = owner.getCtx();
	try {
		if (ctx.isIdle?.() !== true) return;
	} catch (cause) {
		record(deliveryKey, "delivery-failed", delivery, {
			error: String(cause).slice(0, 500),
			deliveryBoundary: "published-idle",
		});
		return;
	}
	deliverTestRunnerFindings({
		ctx,
		cacheManager: owner.cacheManager,
		runtime: owner.runtime,
		sessionId: args.sessionId,
		ownerId: owner.ownerId,
		boundary: "published-idle",
	});
}

/**
 * Mark the latest staged result eligible during a host-confirmed idle window:
 * the `agent_settled` quiet window, or a publish that finds the host idle.
 */
export function deliverTestRunnerFindings(args: {
	ctx: {
		cwd?: string;
		isIdle?: () => boolean;
	};
	cacheManager: CacheManager;
	runtime: RuntimeCoordinator;
	sessionId: string;
	ownerId?: string;
	/** Where the host reported idle (#5259): the settle, or a publish after it. */
	boundary?: "agent_settled" | "published-idle";
}): void {
	const cwd = args.ctx.cwd ?? process.cwd();
	const deliveryKey = key(cwd, args.sessionId, args.ownerId);
	const delivery = pending.get(deliveryKey);
	if (!delivery) return;
	const currentGeneration = contentGeneration(
		args.cacheManager.readCache<TestRunnerFindingsCache>(
			"test-runner-findings",
			cwd,
		)?.data,
	);
	if (
		currentGeneration !== undefined &&
		currentGeneration > delivery.generation
	) {
		pending.delete(deliveryKey);
		record(deliveryKey, "superseded", delivery, { currentGeneration });
		return;
	}
	if (typeof args.ctx.isIdle !== "function") {
		pending.delete(deliveryKey);
		return;
	}
	try {
		if (!args.ctx.isIdle()) {
			record(deliveryKey, "carried", delivery);
			return;
		}
	} catch (error) {
		record(deliveryKey, "delivery-failed", delivery, {
			error: String(error).slice(0, 500),
		});
		return;
	}
	if (!peekTestFindings(args.cacheManager, cwd, args.runtime, true)) {
		pending.delete(deliveryKey);
		record(deliveryKey, "superseded", delivery);
		return;
	}
	// Recheck immediately before marking eligible. The host may accept a prompt
	// between the first check and this synchronous call.
	try {
		if (!args.ctx.isIdle()) {
			record(deliveryKey, "carried", delivery);
			return;
		}
	} catch (error) {
		record(deliveryKey, "delivery-failed", delivery, {
			error: String(error).slice(0, 500),
		});
		return;
	}
	delivery.eligible = true;
	// The owner writes the marker only over this generation's own content.
	const marked = commitTestRunRecord(args.cacheManager, cwd, {
		kind: "mark-eligible",
		sessionId: delivery.sessionId,
		generation: delivery.generation,
		eligibleAt: Date.now(),
	});
	if (!marked) {
		pending.delete(deliveryKey);
		return;
	}
	record(deliveryKey, "eligible", delivery, {
		ageMs: Math.max(0, Date.now() - delivery.createdAt),
		deliveryBoundary: args.boundary ?? "agent_settled",
	});
}

/** Deliver only the result staged by this activation and settled session. */
export function deliverStagedTestRunnerFindings(args?: {
	cwd?: string;
	sessionId?: string;
	ownerId?: string;
}): void {
	if (!args?.cwd || !args.ownerId) return;
	const delivery = args.sessionId
		? pending.get(key(args.cwd, args.sessionId, args.ownerId))
		: [...pending.values()]
				.reverse()
				.find(
					(candidate) =>
						candidate.cwd === args.cwd && candidate.ownerId === args.ownerId,
				);
	if (!delivery?.owner) return;
	deliverTestRunnerFindings({
		ctx: delivery.owner.getCtx(),
		cacheManager: delivery.owner.cacheManager,
		runtime: delivery.owner.runtime,
		sessionId: delivery.sessionId,
		ownerId: delivery.ownerId,
	});
}

/** A batch from before `deliveryId` is named by what marked it eligible. */
const batchId = (batch: TestRunnerFindingsCache): string =>
	batch.deliveryId ??
	hashText(
		`${batch.deliveryEligible?.sessionId}\0${batch.testRunGeneration}\0${batch.deliveryEligible?.eligibleAt}`,
	);

/**
 * The published batch, eligible or not: a turn end that already holds the same
 * text (the commit gate's record repeats it) delivers it under this id.
 */
export function publishedTestBatch(
	cacheManager: CacheManager,
	cwd: string,
): { id: string; content: string } | undefined {
	const batch = cacheManager.readCache<TestRunnerFindingsCache>(
		"test-runner-findings",
		cwd,
	)?.data;
	return batch?.content
		? { id: batchId(batch), content: batch.content }
		: undefined;
}

/**
 * The result an idle boundary made eligible for this session, until `settle`
 * says the agent has it. Reading it changes no record, so a delivery pi did
 * not take is offered again (#5905).
 */
export function waitingTestRunnerFindings(args: {
	cwd: string;
	sessionId: string;
	ownerId?: string | undefined;
	cacheManager: CacheManager;
	runtime: RuntimeCoordinator;
}): { id: string; render(): string | undefined; settle(): void } | undefined {
	const { cwd, sessionId, ownerId, cacheManager, runtime } = args;
	const deliveryKey = key(cwd, sessionId, ownerId);
	const batch = cacheManager.readCache<TestRunnerFindingsCache>(
		"test-runner-findings",
		cwd,
	)?.data;
	const eligible = batch?.content ? batch.deliveryEligible : undefined;
	const rehydrate = (from: NonNullable<typeof eligible>): PendingDelivery => ({
		cwd,
		sessionId: from.sessionId,
		ownerId,
		generation: from.generation,
		targetCount: 0,
		createdAt: from.eligibleAt,
		eligible: true,
		rehydrated: true,
	});
	let delivery = pending.get(deliveryKey);
	if (!delivery) {
		if (!eligible) return undefined;
		delivery = rehydrate(eligible);
		if (eligible.sessionId !== sessionId) {
			record(deliveryKey, "foreign-session", delivery, {
				currentSessionId: sessionId,
				currentOwnerId: ownerId,
				reason: "session-mismatch",
			});
			return undefined;
		}
		pending.set(deliveryKey, delivery);
	}
	if (!delivery.eligible) return undefined;
	const mine = delivery;
	const supersede = () => {
		pending.delete(deliveryKey);
		record(deliveryKey, "superseded", mine, {
			currentGeneration: contentGeneration(batch),
		});
		return undefined;
	};
	if (
		!batch ||
		eligible?.sessionId !== sessionId ||
		contentGeneration(batch) !== mine.generation
	)
		return supersede();
	return {
		id: batchId(batch),
		render: () => {
			const { stale } = verdictAges(batch, runtime);
			const content =
				stale.length === 0
					? batch.content
					: `${staleVerdictNotice(stale)}\n${batch.content}`;
			return (
				renderTestFindings({ ...batch, content }, cwd, runtime, true) ??
				supersede()
			);
		},
		settle: () => {
			settleDeliveredVerdicts(cacheManager, cwd, runtime, mine, batch);
			commitTestRunRecord(cacheManager, cwd, { kind: "retire" });
			pending.delete(deliveryKey);
			record(deliveryKey, "delivered", mine, {
				ageMs: Math.max(0, Date.now() - mine.createdAt),
				rehydrated: mine.rehydrated === true,
			});
		},
	};
}

/** Test-only reset; session ownership prevents cross-session consumption. */
export function _resetTestRunnerDeliveryForTests(): void {
	pending.clear();
}

/** Clear staged results when a primary session replaces the owning runtime. */
export function resetTestRunnerDelivery(): void {
	pending.clear();
}
