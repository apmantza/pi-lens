/**
 * LSP Service Layer for pi-lens
 *
 * Manages multiple LSP clients per workspace with:
 * - Auto-spawning based on file type
 * - Effect-TS service composition
 * - Bus event integration
 * - Resource cleanup
 */

import { pathBirthtimeMs } from "../path-birth.js";
import { CASCADE_DIAGNOSTICS_TTL_MS } from "../cascade-types.js";
import * as nodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { mapWithConcurrency } from "../map-with-concurrency.js";
import { compareOrdinal } from "../string-utils.js";
import { URL } from "node:url";
import { BoundedFifoMap } from "../bounded-cache.js";
import {
	CONTENT_HASH_MAX_BYTES,
	type ContentStamp,
	stampContentBytes,
} from "../content-stamp.js";
import {
	FILE_CHANGED,
	FILE_CREATED,
	FILE_DELETED,
	registeredOutsideRoots,
	type OutsideWatchRoot,
	watchedTypeForOpen,
} from "./watch-queue.js";
export type { OutsideWatchRoot };
import {
	noteWorkspaceFileCreated,
	noteWorkspaceFilesChangedOnDisk,
	watchedEventSentAt,
	workspaceFileCreatedAtFor,
	type FileCreation,
} from "./workspace-diagnostics-session.js";
import { emitCreatedImportScanRollupAtSessionEnd } from "./created-import-targets.js";
import {
	findAuxiliaryProfileForSource,
	isOptInAuxiliaryServerId,
	dropExcludedServers,
} from "../dispatch/auxiliary-lsp.js";
import {
	convertLspDiagnostics,
	lateFindingKey,
} from "../dispatch/utils/lsp-diagnostics.js";
import { publishDiskChangeChunked } from "../disk-changes.js";
import { emitBounded } from "../bounded-telemetry.js";
import { logLatency } from "../latency-logger.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "../degradation-ledger.js";
import { shouldPreferPullOnlyDiagnostics } from "../lsp-budget.js";
import { RUNTIME_CONFIG } from "../runtime-config.js";
import {
	bounded,
	combineAbortSignals,
	untilAborted,
	withDeadline,
} from "../deadline-utils.js";
import { HOOK_WALL_BUDGET_MS } from "../hook-budgets.js";
import {
	MAX_TIMER_DELAY_MS,
	nonNegativeIntEnv,
	positiveIntEnv,
	timerDelay,
} from "../env-utils.js";
import type { LedgerHookKey } from "../hook-budgets.js";
import { getAmbientAbortSignal } from "../safe-spawn.js";
import { abortDeferredLspWork } from "../deferred-lsp-work.js";
import { clearWorkspaceSweepHoldForSessionStart } from "./workspace-sweep-hold.js";
import {
	DocumentDriftTracker,
	fingerprintDocumentContent,
	type DriftDisposition,
	type DriftSweepOptions,
	type DriftSweepResult,
} from "./document-drift.js";
import { exceedsLspSyncLimits } from "./content-limits.js";
import {
	type PendingAuxCoverageEntry,
	captureAuxPublicationBacklog,
	giveUpPendingLatePrimaryPair,
	hasDeliveredAnswer,
	hasPendingAuxiliaryCoverage,
	markUnpublishedScan,
	markPendingAuxiliaryCoverage,
	markPendingLatePrimaryCoverage,
	markPendingLatePrimaryServed,
	napiFallbackCoveredSince,
	owedOpenIntent,
	pendingPairGivenUpReason,
	pendingPairServed,
	peekLatePrimaryPairsToSettle,
} from "./pending-aux-coverage.js";
import { readBoundedFileAsync } from "../bounded-file-read.js";
import {
	isGone,
	isUnderDir,
	normalizeEphemeralMapKey,
	normalizeMapKey,
	outsideWirePath,
	pathToUri,
	rootsOverlap,
	toPosix,
	uriToPath,
} from "../path-utils.js";
import {
	admitOutsideFolder,
	type OutsideFolderBounds,
} from "../out-of-band-changes.js";
export { isGone };
import type {
	LSPClientInfo,
	LSPOperationSupport,
	LSPShutdownOptions,
} from "./client.js";
import {
	notifyContentDelivered,
	notifySaveOutcome,
} from "./notify-delivery.js";
import { recordLspMutation, type LspMutationContext } from "../lsp-mutation.js";
import {
	auxiliaryCoverageGap,
	auxiliaryPublicationEvidence,
	type AuxiliaryWaitOutcome,
	type StoredAuxiliaryAnswer,
	bindingStateLabel,
	composeBoundToCurrentDisk,
	createDiskBindingCache,
	hashDiagnosticContent,
	primaryUnavailableCause,
	resolveTouchVerdict,
	type BoundToCurrentDisk,
	type PrimaryUnavailableCause,
	type DiagnosticBinding,
	type DiskBindingCache,
	type StoredDiagnosticBinding,
	type TouchFileResult,
} from "./diagnostic-binding.js";
import { getServersForFileWithConfig } from "./config.js";
import { lspLanguageIdForFile } from "./language-id.js";
import { serverIdsForConfigFile } from "./server-config-files.js";
import {
	isLspRequestTimeoutError,
	type LspRequestTimeoutError,
} from "./request-timeout-error.js";
// #2052: deliberately NOT taken from `config.js`. This module's import surface
// from `config.js` is mirrored by explicit `vi.mock` factories in ~58 test
// files, so every new symbol taken from there breaks all of them.
import { isFileKind } from "../file-kinds.js";
import {
	disabledPrimaries,
	getSessionRootsForTelemetry,
} from "./session-roots.js";

import {
	configureLspServiceLifecycle,
	getOwnedLspService,
	peekOwnedLspService,
	resetOwnedLspService,
} from "./service-singleton.js";
import { aggregateServersForFile } from "./grouping.js";
export { groupFilesByPrimaryServer, runPerServerGroups } from "./grouping.js";
import { AuxNotifyPacer, notifyWriteBudgetMs } from "./aux-notify-pacer.js";
export type { NotifyStallDemotionReason } from "./aux-notify-pacer.js";
import {
	WorkspaceSweep,
	collectWorkspaceDiagnosticFiles,
	getMaxWorkspaceDiagnosticFiles,
	type LSPWorkspaceDiagnosticResult,
	type SweepIndexGate,
	type WorkspaceSweepOptions,
	type WorkspaceWarmupOptions,
	type WorkspaceWarmupResult,
} from "./workspace-sweep.js";
export {
	createSweepIndexGate,
	type LSPWorkspaceDiagnosticResult,
	type LSPWorkspaceUnconfirmedReason,
	type SweepIndexGate,
} from "./workspace-sweep.js";
import {
	ClientRegistry,
	type LSPClientAcquisitionOutcome,
	type SpawnedServer,
} from "./client-registry.js";
export {
	getLspClientCeiling,
	getLspIdleEvictMs,
	getLspIdleEvictMsForRoot,
	mergeInitializationOptions,
} from "./client-registry.js";
export type {
	LSPClientAcquisitionOutcome,
	SpawnedServer,
} from "./client-registry.js";
import {
	getReverseDepsFromIndex,
	loadReverseDependencyIndexFromSnapshot,
	type ReverseDependencyIndex,
} from "../reverse-deps.js";
import type { LSPServerInfo } from "./server.js";
import {
	declinesLooseFileRoot,
	getServerById,
	resetClassicTsRepairGuard,
	resetLspLaunchAvailabilityGeneration,
} from "./server.js";
import {
	answersUnchangedResend,
	isAuxiliary,
	type LspLaunchVariant,
	serverTraits,
} from "./server-traits.js";
import {
	auxWaitBudgetMs,
	readEnvAuxGraceMs,
	DEFAULT_AUX_GRACE_CEILING_MS,
} from "./auxiliary-lifecycle.js";
import { classifyCascadeWaitTier } from "./wait-policy/classification.js";
import { serverReportsNoDiagnostics } from "./wait-policy/no-diagnostics.js";
import {
	classifyServerWaitTier,
	getStrategy,
	judgeSilence,
	measuredQuietWindowMs,
	type LSPCapabilitySnapshot,
	type SilentServer,
} from "./wait-policy/index.js";
import {
	classifyCascadeWaitTier as classifyCascadeLaneTier,
	isTierAwareCascadeEnabled,
} from "./cascade-tier.js";
export type { LSPCapabilitySnapshot } from "./wait-policy/index.js";

/**
 * #3407: the capability inventory's view of `textDocumentSync.save`. Undefined
 * only for a client without the accessor (a test double), never for "declared
 * no save", which is `none`.
 */
function textDocumentSaveOf(client: {
	getSaveOptions?: () => { includeText: boolean } | undefined;
}): LSPCapabilitySnapshot["textDocumentSave"] {
	if (typeof client.getSaveOptions !== "function") return undefined;
	const save = client.getSaveOptions();
	if (!save) return "none";
	return save.includeText ? "save+text" : "save";
}

const WORKSPACE_ATTRIBUTION_CLIENT_CAP = 16;

/**
 * Request-local attribution for no-filePath workspace queries. The fixed site
 * and capability keys plus the capped client list keep the caller's existing
 * latency record bounded. Callers create one collector per request; the
 * service never stores shared "last client" state that concurrent calls could
 * overwrite.
 */
export interface LSPWorkspaceScopeAttribution {
	workspaceSymbol?: string;
	getAdvertisedCommands?: string;
	executeCommand?: string;
	getOperationSupport?: {
		baseClientId: string;
		contributors: Partial<Record<keyof LSPOperationSupport, string>>;
	};
	getCapabilitySnapshots?: { clientIds: string[]; clientCount: number };
	getWorkspaceDiagnosticsSupport?: string;
}
import { raceToCompletion, type PromiseDescriptor } from "./aggregation.js";
import {
	applyWorkspaceEdit,
	captureRenameExpectedContent,
	mergeWorkspaceTextEditsByPriority,
	type RenameTrackedSend,
	summarizeWorkspaceEdit,
	validateWorkspaceEdit,
} from "./edits.js";
import { publicationLeavesErrorsOpen } from "./diagnostic-evidence.js";
import {
	attemptTsserverSyncDiagnostics,
	TSSERVER_REQUEST_COMMAND,
	canAskTsserver,
	type TsserverHeldSend,
} from "./tsserver-sync.js";
import { getSuccessfulLspSpawnDurationMs } from "./spawn-history.js";

function destinationUriPreservingSpelling(
	oldUri: string,
	oldFilePath: string,
	newFilePath: string,
): string {
	const canonical = new URL(pathToUri(newFilePath));
	try {
		const original = new URL(oldUri);
		const authority = /^file:\/\/([^/]*)/i.exec(oldUri)?.[1] ?? "";
		if (
			original.protocol !== "file:" ||
			(original.host !== "" && original.hostname !== "localhost")
		) {
			return canonical.href;
		}
		const canonicalDestination = () =>
			`${original.protocol}//${authority}${canonical.pathname}`;
		const oldParent = path.resolve(path.dirname(oldFilePath));
		const newParent = path.resolve(path.dirname(newFilePath));
		if (normalizeMapKey(oldParent) !== normalizeMapKey(newParent)) {
			return canonicalDestination();
		}
		const slash = original.pathname.lastIndexOf("/");
		if (slash < 0) return canonicalDestination();
		let rawName = canonical.pathname.slice(
			canonical.pathname.lastIndexOf("/") + 1,
		);
		const oldRawName = original.pathname.slice(slash + 1);
		const oldName = decodeURIComponent(oldRawName);
		const expectedOldName = path.basename(oldFilePath);
		if (oldName.toLowerCase() !== expectedOldName.toLowerCase()) {
			return canonicalDestination();
		}
		// Keep non-canonical percent-encoding choices from the URI that was
		// opened (for example `%2E` instead of `.`) while using the new path's
		// exact basename. The authority and directory spelling are preserved too.
		for (const match of oldRawName.matchAll(/%([0-9a-f]{2})/gi)) {
			const encoded = match[0];
			const decoded = String.fromCharCode(Number.parseInt(match[1], 16));
			rawName = rawName.split(decoded).join(encoded);
		}
		return `${original.protocol}//${authority}${original.pathname.slice(0, slash + 1)}${rawName}`;
	} catch {
		return canonical.href;
	}
}

// --- Types ---

export interface LSPState {
	/**
	 * `clients`, `broken`, `inFlight` and `clientSpawnedAt` are the
	 * ClientRegistry's own Map objects, held here for the service's readers;
	 * only `client-registry.ts` writes them.
	 */
	clients: Map<string, LSPClientInfo>; // key: "serverId:root"
	servers: Map<string, LSPServerInfo>;
	broken: Map<string, number>; // servers that failed to initialize with retry-at timestamp
	inFlight: Map<string, Promise<SpawnedServer | undefined>>; // prevent duplicate spawns
	clientSpawnedAt: Map<string, number>; // key: "serverId:root" → epoch ms of last successful spawn
	/**
	 * #667: key "serverId:root" of every client that has already answered at
	 * least one diagnostics-mode `touchFile` (not `.inconclusive`) this
	 * session. Deliberately a STRONGER bar than `isAlive()`/spawned/
	 * initialize-handshake-complete (all already true at `serverCountReady:1`
	 * while the server was still uselessly timing out on real requests — see
	 * `ensureWarmForSweep`): only a confirmed round trip counts as "warm".
	 */
	demonstratedReady: Set<string>;
	/**
	 * #799: key "serverId:root" (same identity as {@link demonstratedReady})
	 * of every server whose `ensureWarmForSweep` warm-up ended inconclusive
	 * this session (initial attempt + retry both left it without a confirmed
	 * round trip — the same condition that populates `failedServerIds`). A
	 * later sweep in the SAME session sees this and skips straight to the
	 * caller's group-skip accounting instead of re-paying the warm-up
	 * round trip (and its retry) all over again. Session-scoped like
	 * `demonstratedReady`: a fresh `LSPService` (created by
	 * `resetLSPService`) starts with an empty set, so a new session always
	 * retries fresh. A key is removed the moment that server demonstrates
	 * readiness through ANY path (see `markDemonstratedReadyKey`), so a
	 * server that recovers later in the same session is never stuck cold.
	 */
	demonstratedCold: Set<string>;
	/** Server ids that have published diagnostics in this LSP session. */
	diagnosticsPublished: Set<string>;
	/** Custom servers silent through their first bounded contact; a publish clears the entry (#5128). */
	diagnosticsUnsupported: Set<string>;
}

// #5419 F1: positive-or-default, not "0 means no wait". A 0 budget reaches
// getClientForFile as maxWaitMs 0, its no-timeout branch, so a server that never
// initializes would block the navigation call without a bound. runtime-tool-call.ts
// reads the same knob with the same `|| 1500`.
export const NAV_CLIENT_WAIT_TIMEOUT_MS = Math.min(
	nonNegativeIntEnv("PI_LENS_LSP_NAV_CLIENT_WAIT_MS", 1500) || 1500,
	MAX_TIMER_DELAY_MS,
);
/**
 * #4532 gap 9: the touch debounce's ONLY remaining job is to switch the skip
 * off (`0` disables it). It no longer bounds how long an entry stays useful,
 * because the gate decides by the client's content record, not by elapsed
 * time — see `shouldSkipNotify`. Kept as one identity for the switch and the
 * container bound so a deployment that turns the feature off gets no skips at
 * all.
 */
export const TOUCH_DEBOUNCE_MS = nonNegativeIntEnv(
	"PI_LENS_LSP_TOUCH_DEBOUNCE_MS",
	1500,
);
/**
 * #4532 gap 9 F4: the per-server touch-record cap. Entries are per
 * (file, server), so the cap is per ENTRY; 800 keeps the file capacity the
 * file-level key gave a multi-server scope.
 */
const RECENT_TOUCH_CAP = 800;
// #1621: the rename-propagation notifies (`didClose` ahead of the rename,
// `workspace/didRenameFiles` after) share the exit-notify defect #1620 fixed —
// a notify write on a pipe that is not draining neither resolves nor rejects,
// so the bare `await` was unbounded. Rename propagation is best-effort advice
// to servers, not a correctness gate, so a wedged client's notify gets its own
// ceiling and a recorded disposition rather than stalling the `Promise.all`
// for every healthy client alongside it.
// #1621 F3: floor at 50ms, not 0 — a negative env value (e.g. "-100") is
// truthy after `Number.parseInt`, so it survives the `|| 1500` fallback and
// would otherwise reach `withDeadline`'s `ms <= 0` branch. That branch treats
// the budget as already expired and settles without ever really attempting
// the notify — a negative override would silently disable rename propagation
// instead of merely shortening its budget.
// #4907: capped at the timer ceiling, which Node arms any longer delay as 1 ms.
const RENAME_NOTIFY_TIMEOUT_MS = Math.max(
	50,
	positiveIntEnv(
		"PI_LENS_LSP_RENAME_NOTIFY_TIMEOUT_MS",
		1500,
		MAX_TIMER_DELAY_MS,
	),
);

/**
 * One contributor's answer, as the touch returns it: frozen in the merge tick,
 * or the tsserver confirm's answer in its place.
 */
interface AnswerAtMerge {
	readonly diags: import("./client.js").LSPDiagnostic[];
	readonly pathVersion?: number | undefined;
	/** When the client stored it, or when the confirm answered. */
	readonly publishedAt?: number | undefined;
}

// #1621: bound a single rename-propagation notify call and classify how it
// failed. `withDeadline` rejects with the deterministic `"Timeout after Nms"`
// message on the timer branch (see deadline-utils.ts) — the same signal
// `navRequest`/`clientPingLiveness` in clients/lsp/client.ts already match on
// to tell a timeout from a genuine rejection, reused here rather than forking
// a second convention.
type RenameNotifyResult =
	| { ok: true }
	| { ok: false; error: string; disposition: RenameNotifyDisposition };

async function runRenameNotify(
	send: () => Promise<unknown>,
	timeoutMs: number,
): Promise<RenameNotifyResult> {
	try {
		await withDeadline(send(), { ms: timeoutMs });
		return { ok: true };
	} catch (err) {
		const timedOut =
			err instanceof Error && err.message.startsWith("Timeout after");
		return {
			ok: false,
			error: err instanceof Error ? err.message : String(err),
			disposition: timedOut ? "timedOut" : "rejected",
		};
	}
}
/**
 * #1783: does this client hold the document open? Tolerates a client that does
 * not implement `isDocumentOpen` (a test double, or a future client shape) by
 * answering "no" — the drift backstop then drops the record rather than
 * resyncing a view it cannot confirm exists.
 */
/**
 * #4535 CR1/CR2: whether the last push of `filePath` that landed on `client`
 * carried a save of those bytes. clangd and Pyrefly re-check a file's
 * dependents on a save and never on a bare change, so only then did the
 * client learn the change from its open-document sync. A closed document has
 * no record, so this is false for it.
 */
function lastPushSavedOn(client: LSPClientInfo, filePath: string): boolean {
	const sent = client.getSentContent?.(filePath);
	return sent !== undefined && sent.savedHash === sent.hash;
}

function documentIsOpenOn(client: LSPClientInfo, filePath: string): boolean {
	const probe = (client as { isDocumentOpen?: (path: string) => boolean })
		.isDocumentOpen;
	if (typeof probe !== "function") return false;
	try {
		return probe.call(client, filePath) === true;
	} catch {
		return false;
	}
}

/**
 * #6597: which connections last replied `null` to the tsserver ask. vtsls 0.3.0
 * advertises the command and replies so to every ask, so its publication is all
 * there will be. Written by {@link tsserverSyncChannel} only, which carries the
 * asks of a touch and of {@link LSPService.confirmCachedAnswer}. The ask of
 * `lsp_diagnostics` goes through {@link LSPService.executeCommand} and is not
 * recorded. An ask with no reply says nothing and leaves it. Keyed by the client, so a restart or a
 * reconnect starts with none.
 */
const repliedNullToAsk = new WeakMap<LSPClientInfo, boolean>();

/**
 * #3501: the #707 tsserver sync confirm, asked of ONE client instance: the one
 * the touch wrote to. Routed through the service, the question went to whatever
 * client the registry held for the file by then; after a mid-wait crash that was
 * a replacement never sent this touch's content, answering from the file on
 * disk. A dead client does not execute (`runReadOnlyServerCommand`), so the
 * confirm then finds no answer and the touch stays inconclusive.
 *
 * #6015: the read-only channel. The confirm runs on every default-path TS
 * edit, and the mutation channel opened the `workspace/applyEdit` window for
 * it and held it on a 30 s backstop with no abort. Each request ends at the
 * touch's `deadlineAt` (the read-only probe ceiling when undefined) or on its
 * abort, is cancelled on the wire, and none goes out once the deadline passed.
 *
 * #6015 r3 (CodeRabbit CMzPW): the channel names the settings this client
 * sent, so the sync answer leaves out what the operator excluded, as the
 * publication it replaces did (#6043: the seam applies them).
 *
 * #6549: and the send this client holds, so the seam refuses an answer for
 * another text.
 */
function tsserverSyncChannel(
	client: LSPClientInfo,
	deadlineAt: number | undefined,
	abortSignal: AbortSignal | undefined,
) {
	return {
		getAdvertisedCommands: async () => client.getAdvertisedCommands(),
		executeCommand: async (
			_filePath: string | undefined,
			command: string,
			args?: unknown[],
		) => {
			const timeoutMs =
				deadlineAt === undefined ? undefined : deadlineAt - Date.now();
			if (timeoutMs !== undefined && timeoutMs <= 0) {
				return { executed: false, reason: "touch deadline passed" };
			}
			const reply = await client.executeReadOnlyCommand(command, args, {
				timeoutMs,
				abortSignal,
			});
			if (reply.result !== undefined)
				repliedNullToAsk.set(client, reply.result === null);
			return reply;
		},
		getSentSettings: () => client.getSentSettings?.(),
		getDocumentUri: (filePath: string) => client.getDocumentUri?.(filePath),
		getHeldSend: (filePath: string) => heldSendOn(client, filePath),
	};
}

/**
 * #6549: the send whose text `client`'s server holds for the file. The ordinal
 * moves before the write and the hash after it, so the two name one send only
 * while none is in flight; `undefined` then, and from a client that cannot say.
 */
function heldSendOn(
	client: LSPClientInfo | undefined,
	filePath: string,
): TsserverHeldSend | undefined {
	const hash = client?.getSentContent?.(filePath)?.hash;
	const ordinal = client?.getPublicationCountsForPath?.(filePath).sent;
	return hash !== undefined &&
		ordinal !== undefined &&
		client?.hasNotifyInFlight?.(filePath) === false
		? { hash, ordinal }
		: undefined;
}

/**
 * Read the `PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS` env override at call time
 * (process.env mutations in tests stay live). Returns undefined when unset,
 * non-numeric, or negative — callers fall back through the explicit option
 * chain in {@link LSPService.touchFile}.
 */
function readEnvDiagnosticsWaitMs(): number | undefined {
	return positiveIntEnv(
		"PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS",
		undefined,
		MAX_TIMER_DELAY_MS,
	);
}

/** Servers named in one no-client `lsp_touch_file` row (#3873 O9). */
const MAX_TOUCH_CANDIDATES = 8;
export const DIAGNOSTICS_SEMANTIC_SETTLE_THRESHOLD_MS = nonNegativeIntEnv(
	"PI_LENS_LSP_DIAGNOSTICS_SEMANTIC_THRESHOLD_MS",
	250,
);
export const DIAGNOSTICS_SEMANTIC_SETTLE_WAIT_MS = Math.min(
	nonNegativeIntEnv("PI_LENS_LSP_DIAGNOSTICS_SEMANTIC_SETTLE_MS", 400),
	MAX_TIMER_DELAY_MS,
);
// Once the fastest client has diagnostics, remaining clients get this window before
// we proceed with whatever results are ready. 0 disables early-unblock.
export const EARLY_UNBLOCK_GRACE_MS = Math.min(
	nonNegativeIntEnv("PI_LENS_LSP_EARLY_UNBLOCK_GRACE_MS", 400),
	MAX_TIMER_DELAY_MS,
);

// #1621: a rename-propagation notify failure now records WHY it failed —
// `timedOut` (the notify write never settled inside its budget) is distinct
// from `rejected` (the send itself errored) — so an empty failure list still
// means clean, and a timeout doesn't read as an indistinguishable rejection.
export type RenameNotifyDisposition = "timedOut" | "rejected";
export interface RenameNotifyFailure {
	serverId: string;
	error: string;
	disposition: RenameNotifyDisposition;
}

export interface LSPRenameFileResult {
	applied: boolean;
	serverIds: string[];
	willRenameFailures: Array<{
		serverId: string;
		error: string;
	}>;
	didRenameFailures: RenameNotifyFailure[];
	droppedConflicts: number;
	inputEditCount: number;
	summary: string[];
	descriptions?: string[];
	files?: string[];
}

export interface LSPDiagnosticsHealth {
	health: "ok" | "ok_empty" | "no_clients" | "no_clients_stale" | "destroyed";
	failureKind: string;
	partialTimeout?: boolean;
	serverCountAttempted: number;
	serverCountReady: number;
	candidateServerIds: string[];
	mergedCount: number;
	dedupDroppedCount: number;
	checkedAt: string;
	/**
	 * #4322: the primaries that resolved a root for this file but were not
	 * acquired, when the clients this read acquired hold no primary at all (see
	 * {@link UnansweredPrimaries}). A non-empty list means no primary
	 * answered: either only auxiliaries did, or no client was acquired and the
	 * read fell back to the last known answer. Either way the result says
	 * nothing current about the language itself.
	 */
	unavailablePrimaryServerIds?: string[];
	/**
	 * #4403: the subset of `unavailablePrimaryServerIds` the operator turned off
	 * in `lsp.disabledServers`, so a reader can say why without asking config.
	 */
	disabledPrimaryServerIds?: string[];
	/** #4403: why `unavailablePrimaryServerIds` did not answer. */
	primaryUnavailableCause?: PrimaryUnavailableCause;
}

/**
 * #4322: the one rule both collecting reads (`touchFile` and `getDiagnostics`)
 * use to name the language servers that did not answer. An auxiliary speaks
 * for its own scanner only, so when the acquired set holds no primary, every
 * primary that resolved a root for this file (`resolvedPrimaryRoots`, filled by
 * `ensureClientForServer` before it spawns) was tried and not acquired. A file
 * with no rootable primary (an auxiliary-only language) has none; a touch that
 * acquired a primary has none either. #5014: a `fallbackFor` alternate is not
 * its owner. It counts as the primary only when its owner never resolved a root
 * or the operator turned the owner off; otherwise the owner is named here, so a
 * fallback's answer never reads as the owner's "confirmed clean".
 * #4403: a primary the operator disabled for this file did not answer either
 * (`disabledPrimaryServerIds`, clients/lsp/session-roots.ts), so it is
 * named too, and listed apart so a reader can say why.
 */
export interface UnansweredPrimaries {
	serverIds: string[];
	disabledServerIds: string[];
	/**
	 * #4403: why, computed here once (`primaryUnavailableCause`), so every
	 * reader renders the same cause. An enabled `fallbackFor` alternate that
	 * stands in for a disabled owner and did not answer keeps the denial as
	 * the cause (`disabledFallback`, round 4 N1).
	 */
	cause: PrimaryUnavailableCause;
}

export function unansweredPrimaries(
	spawned: readonly SpawnedServer[],
	resolvedPrimaryRoots: ReadonlyMap<string, string>,
	filePath: string,
	/**
	 * #6098: the primaries whose acquisition this read saw end as `trust-refused`
	 * (the registry's own outcome, `ClientRegistry.spawnClient`). The cause reads
	 * this record and never re-derives a refusal from the trust state.
	 */
	trustRefusedServerIds: ReadonlySet<string> = new Set(),
): UnansweredPrimaries {
	const { disabledServerIds, fallbackServerIds } = disabledPrimaries(filePath);
	// #5014 (shape 10): a primary answered only when the acquired server is not
	// a `fallbackFor` alternate, or is one standing in for an owner the operator
	// turned off. An alternate beside an owner that resolved a root and was not
	// acquired (trust-refused, spawn failed, breaker open, not installed, any
	// cause not listed here) answers for itself, never for the owner.
	const standIns = new Set(fallbackServerIds);
	const acquired = new Set<string>();
	for (const entry of spawned) {
		if (isAuxiliary(entry.info)) continue;
		if (entry.info.fallbackFor === undefined || standIns.has(entry.info.id))
			return { serverIds: [], disabledServerIds: [], cause: "unstarted" };
		acquired.add(entry.info.id);
	}
	// An alternate acquired while its owner never resolved a root (deno beside
	// an unrooted typescript) leaves nothing here: it is the file's only candidate.
	const missing = new Set<string>();
	for (const id of resolvedPrimaryRoots.keys())
		if (!acquired.has(id)) missing.add(id);
	for (const id of disabledServerIds) missing.add(id);
	const serverIds = [...missing];
	return {
		serverIds,
		disabledServerIds,
		cause: primaryUnavailableCause(
			serverIds,
			disabledServerIds,
			fallbackServerIds,
			trustRefusedServerIds,
		),
	};
}

function mergeLspDiagnostics(
	diagnostics: import("./client.js").LSPDiagnostic[],
): import("./client.js").LSPDiagnostic[] {
	const merged: import("./client.js").LSPDiagnostic[] = [];
	const seen = new Set<string>();
	for (const diagnostic of diagnostics) {
		const key = [
			diagnostic.range.start.line,
			diagnostic.range.start.character,
			diagnostic.message,
		].join(":");
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(diagnostic);
	}
	return merged;
}

function attributeDiagnostics(
	serverId: string,
	diagnostics: import("./client.js").LSPDiagnostic[],
): import("./client.js").LSPDiagnostic[] {
	return diagnostics.map((diagnostic) => ({ ...diagnostic, serverId }));
}

export type LSPDiagnosticsMode = "none" | "document" | "full";
export type LSPTouchClientScope = "primary" | "all" | "with-auxiliary";

export interface LSPTouchFileOptions {
	diagnostics?: LSPDiagnosticsMode;
	source?: string;
	clientScope?: LSPTouchClientScope;
	/**
	 * For clientScope "with-auxiliary": the auxiliary server ids (e.g. "opengrep")
	 * to attach alongside the primary. The caller (lsp runner) computes which are
	 * enabled (it owns flag access); the service just spawns + collects them.
	 */
	auxiliaryServerIds?: readonly string[];
	/**
	 * For clientScope "all": server ids to skip even though they match the
	 * file's extension. Used by `runWorkspaceDiagnostics` (#584) to keep
	 * opengrep off the per-file bulk-sweep touch loop — its findings now come
	 * from a dedicated CLI project-diagnostics extractor (`opengrep-client.ts`)
	 * that runs once per project instead of once per file, so re-touching it
	 * here would be redundant AND (per #584/#387) the slow auxiliary that
	 * dominates the per-file wait during a full workspace sweep.
	 */
	excludeServerIds?: ReadonlySet<string>;
	/** Budget for waiting on the LSP client to spawn / become ready. */
	maxClientWaitMs?: number;
	/**
	 * #4403 round 4 (N2): a collecting touch that acquired no client returns
	 * the `primary-unavailable` verdict for a missing primary too, instead of
	 * `undefined`. The cascade neighbour read sets it, so a missing and a
	 * disabled primary read the same there; other callers keep `undefined`,
	 * which their clientless fallbacks rely on.
	 */
	nameUnansweredPrimaries?: boolean;
	/**
	 * #5675: send this content again even though the server already holds it.
	 * The notify debounce (`shouldSkipNotify`) exists so a second touch of the
	 * same bytes does not clear a cache the server is still filling; a caller
	 * that holds a cached answer it cannot trust asks for the opposite. The one
	 * reader is the cascade's re-touch of a push-only dependent whose only
	 * answer predates the edit: such a server republishes a dependent when its
	 * own model changes, not when asked, and a re-sent document is the only
	 * request it takes. Honoured per server, and only for a server declared
	 * `resendRecheck` `rechecks` or `when-forced` (#4782, #6708): another may publish nothing for
	 * unchanged bytes, and would lose its cached answer with none coming.
	 * Honoured by a touch that waits for diagnostics only; the whole-call skip of a
	 * `diagnostics: "none"` touch does not read it.
	 */
	resendUnchanged?: boolean;
	/** Hook identity for bounded abandonment attribution (defaults to tool_result_edit). */
	hook?: LedgerHookKey;
	/**
	 * #6015 r3 (CodeRabbit CMzPf): the `Date.now()` instant after which the
	 * caller no longer reads this touch's answer, for a caller with a clock of
	 * its own (the warm-attach incumbent's IPC reply window, the full sweep's
	 * per-file budget). It bounds the tsserver sync requests the way a hook's wall budget does; the waits keep
	 * the caller's relative caps.
	 */
	replyDeadlineAt?: number;
	/**
	 * Budget for waiting on `textDocument/publishDiagnostics` after the notify
	 * lands. The dispatch-lsp-runner sets this to a tighter value so a slow
	 * LSP on one file doesn't dominate the per-edit pipeline budget (#117).
	 *
	 * Resolution order (first wins):
	 *   1. `PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS` env var (user override)
	 *   2. this option
	 *   3. `maxClientWaitMs` (legacy fallback)
	 *   4. built-in defaults (3000 ms for `full`, 1200 ms for `document`)
	 */
	maxDiagnosticsWaitMs?: number;
	/** Return merged diagnostics from the clients touched by this call. */
	collectDiagnostics?: boolean;
	/** Skip workspace/didChangeWatchedFiles — use for cascade reads, not real fs changes */
	silent?: boolean;
	/**
	 * #3405: this touch's content IS the file's saved on-disk state and the
	 * caller wants that file diagnosed now, so each server whose
	 * `textDocumentSync.save` asked for it gets a `textDocument/didSave` after
	 * its content notification lands. Six callers set it, each for a file
	 * whose bytes changed: the post-write sync (`clients/pipeline.ts`
	 * `resyncLspFile`), the held-only resync of a file the deferred drain wrote
	 * (`resyncHeldLspDocument`, #3828 r3: through the drift queue, for that one
	 * path only), the explicit `lsp_diagnostics` query
	 * (`tools/lsp-diagnostics.ts`), the MCP analysis's first touch
	 * (`clients/mcp/analyze.ts` `warmLspForFile`, the route of the MCP hosts'
	 * post-write hooks and `pilens_analyze`) and the drift backstop's heal of a
	 * held file changed outside pi-lens (#4535: clangd and Pyrefly re-check a
	 * dependent on the save, never on the bare didChange; the pass sends only
	 * bytes whose fingerprint moved), with the disk-change resyncs of the
	 * same kind of change (#4535 F2: the HEAD move's primary push and the
	 * changed paths of the head-move, settled-sweep and recovered-drift
	 * resyncs). A save that really leaves the client notes a `holders` record at
	 * the client's one didSave send point (#4535 F1, #6676 r4), so the cache
	 * refuses the file's dependents' entries. When a recent unsaved push of the
	 * same bytes debounces a saved touch, the save goes alone
	 * (`saveDebouncedPush`). Sweep warm-ups, cascade neighbour reads, the
	 * importers a Git-change resync adds and the
	 * workspace sweep deliberately leave it unset — a save is a
	 * recompile trigger on a save-triggered server (Expert schedules a whole
	 * project compile), so one per background read would be a storm, and none of
	 * those callers is answering "is this file clean right now".
	 */
	saved?: boolean;
	/**
	 * #3481: `performance.now()` taken just before the caller read `content`.
	 * The notify queue sends the latest READ of a path rather than the latest
	 * enqueued, so a caller that read, awaited and then touched (the cascade)
	 * cannot land older bytes after a newer write's touch. A touch whose read
	 * was superseded sends nothing and claims nothing. Unset keeps
	 * last-enqueued-wins for that touch.
	 */
	readStamp?: number | undefined;
	/**
	 * #6094 CR: the producing pi session for a late-primary pair this touch
	 * marks, so turn end delivers and records it for that session.
	 */
	sessionId?: string | undefined;
	/**
	 * #645: per-sweep gate (see `createSweepIndexGate`/`SweepIndexGate`) that
	 * lets a `workspaceIndexing`-strategy server (e.g. marksman) pay its full
	 * `aggregateWaitMs` wait only once per `runWorkspaceDiagnostics` sweep
	 * instead of once per swept file. Only `runWorkspaceDiagnostics` passes
	 * this; every other caller (per-edit dispatch, cascade touches) omits it,
	 * so `perServerTimeout` below always falls back to the pre-#645 full-wait
	 * behavior for them.
	 */
	sweepIndexGate?: SweepIndexGate;
	/**
	 * #669: `perServerTimeout`'s caller-cap is a CEILING by design (#242) for
	 * the normal per-edit/steady-state dispatch path — a slow strategy must
	 * never blow past the pipeline's cap. `ensureWarmForSweep`'s cold-server
	 * warm-up call is the inverse case: it deliberately asks for a budget
	 * LARGER than the server's normal warm-state `aggregateWaitMs`, precisely
	 * because the server hasn't finished its cold launch/indexing yet. Without
	 * this flag, `Math.min(callerCap, strategyWait)` silently shrinks that
	 * request back down to `strategyWait` (e.g. 1000ms for typescript)
	 * regardless of the 20000ms actually requested, defeating the warm-up
	 * entirely. When true, the caller's cap is treated as a FLOOR instead —
	 * `Math.max(callerCap, strategyWait)` — never shrunk below what was asked.
	 * #832: the first warm-up touch is exempt from this floor when the live
	 * capability classification identifies a workspace-indexing push-only
	 * server as silent-on-clean; that server uses its configured strategy wait.
	 * Only `ensureWarmForSweep` sets this; every other caller leaves it unset
	 * and keeps the pre-existing ceiling-only semantics exactly as-is.
	 */
	warmupOverride?: boolean;
	/**
	 * #5306: this touch is the explicit single-file `lens_diagnostics
	 * source=lsp` query, whose caller-chosen `maxClientWaitMs` is the budget the
	 * caller asked for. `perServerTimeout` resolves `Math.min(callerCap,
	 * strategyWait)` for every other caller, which silently shrank a `waitMs` of
	 * 120000 back to clangd's 1500 ms aggregate while the server needed ~5.6 s.
	 * With this flag the wait is a FLOOR over the aggregate: `max(callerCap,
	 * strategyWait)`, capped at `RUNTIME_CONFIG.pipeline.lspExplicitQueryMaxWaitMs`.
	 * A cap below the aggregate does not shorten it: a push-only `silentOnClean`
	 * server (lua) that publishes after a short cap would otherwise read as
	 * confirmed clean. Only `tools/lsp-diagnostics.ts`'s single-file route
	 * sets it: per-edit, dispatch, batch and sweep touches keep their
	 * budgets (#5306: a batch query's `waitMs` never widens its touch).
	 */
	explicitQuery?: boolean;
	/**
	 * #6094 r5: this touch is a diagnostic query that asked for an answer
	 * now, so when an empty answer lands inside a trait primary's
	 * progress-begin window the touch waits out the window remainder
	 * (bounded by what is left of `maxClientWaitMs`, counted from the touch
	 * start, when set) before the verdict is taken,
	 * instead of reading the warm empty answer as timed out. Kept separate
	 * from `explicitQuery`: that flag also floors the per-server wait at
	 * the caller's `waitMs` (#5306), which only the single-file route may
	 * do, while every route of `tools/lsp-diagnostics.ts` needs the window
	 * wait-out. Per-edit and dispatch touches leave it unset and keep the
	 * no-inline-wait warm rule. An `explicitQuery` touch waits the window
	 * out too.
	 */
	waitOutProgressBeginWindow?: boolean;
	/**
	 * #799: which `warmupOverride` attempt this touch is (1 = the first
	 * round trip against a cold server, 2 = `ensureWarmForSweep`'s single
	 * retry). Normally only the FIRST attempt gets the full cold-start floor
	 * (`Math.max(callerCap, strategyWait)`) — a genuinely slow-to-index
	 * server (tsserver-style) deserves that full window once. #832's
	 * workspace-indexing push-only silent-on-clean exception uses the shorter
	 * configured strategy wait on both attempts. A retry
	 * attempt already got that window and re-flooring it to another 20s
	 * would silently double-pay the ceiling for a server whose real issue
	 * is that it's `silentOnClean` and simply never publishes (marksman) —
	 * that retry instead respects the server's own (much shorter) strategy
	 * budget, same as a normal steady-state touch. For non-exempt servers,
	 * undefined/1 keeps today's floor-every-attempt behavior; only
	 * `ensureWarmForSweep`'s retry sets this to 2.
	 */
	warmupAttempt?: number;
}

// #2239: the SAME effective per-server wait floor `getClientForFile` uses to
// size its own acquisition race — the caller's declared budget, raised to
// whatever the file's primary server(s) configure via `clientWaitTimeoutMs`
// (Ruby 30s, and the Bash/JSON/Vue/Svelte/Prisma overrides #2233 added). A
// cold primary spawn is allowed to run this long, so anything downstream that
// charges itself against `maxWaitMs` alone — rather than this floor — sees an
// already-elapsed time it never budgeted for and clamps to zero.
function primaryServerWaitFloorMs(
	filePath: string,
	maxWaitMs?: number,
): number {
	const serverWaitOverrideMs = getServersForFileWithConfig(filePath)
		.filter((s) => !isAuxiliary(s))
		.reduce((max, server) => Math.max(max, server.clientWaitTimeoutMs ?? 0), 0);
	return Math.max(maxWaitMs ?? 0, serverWaitOverrideMs);
}

// --- Service ---

/** A closed file a walk found, by the key its stamp is recorded under. */
export interface ClosedFile {
	filePath: string;
	key: string;
	size: number;
	mtimeMs: number;
}

/**
 * The record of a path this service saw go. No stat equals it, so the path is
 * announced when it returns, however old its mtime: a move keeps it (#4535).
 */
const GONE_STAMP: ContentStamp = { size: -1, mtimeMs: 0 };

/** A live primary client that asked to be told of closed files' changes. */
export interface ClosedFileWatcher {
	client: LSPClientInfo;
	/** The client's root, as `normalizeMapKey` spells it. */
	root: string;
	launchedAt: number;
	/** Whether its server handles files of this type. */
	serves(filePath: string): boolean;
	/**
	 * Whether it is told of `filePath` ({@link LSPService.clientIsTold}); `type`
	 * narrows a watched-only file by the registration's `WatchKind`.
	 */
	wants(filePath: string, type?: number): boolean;
	/**
	 * #6637: outside folders the server registered to watch, in the spelling
	 * the server used. A registration names the folder; only folders outside
	 * the project reach the outside look.
	 */
	outsideRoots?: readonly OutsideWatchRoot[];
	/** Older doubles/tests spell the same list `registrationRoots`. */
	registrationRoots?: readonly string[];
}

/**
 * #6706: the newest time the disk gives for `filePath`: a write (mtime), any
 * change of the entry (ctime: a copy or move keeps an old mtime) or its path's
 * birth. `undefined` when it cannot be statted.
 */
function latestChangeMs(filePath: string): number | undefined {
	try {
		const stat = nodeFs.statSync(filePath);
		return Math.max(
			stat.mtimeMs,
			stat.ctimeMs,
			pathBirthtimeMs(stat, filePath) ?? 0,
		);
	} catch {
		// none: a time that cannot be read is not proof the server saw the file.
		return undefined;
	}
}

/** A path spelled the way `client` registered the outside folder it is under. */
function outsideSpellingFor(
	client: LSPClientInfo,
	filePath: string,
): { filePath: string; outside: boolean } {
	const roots = registeredOutsideRoots({
		outsideRoots: client.watchedFileRoots?.() ?? [],
	}).filter((root) => root.unreadable === undefined);
	if (roots.length === 0) return { filePath, outside: false };
	const clientKey = normalizeMapKey(client.root);
	const key = normalizeMapKey(filePath);
	if (key === clientKey || key.startsWith(`${clientKey}/`))
		return { filePath, outside: false };
	let best: { key: string; registeredDir: string } | undefined;
	const boundsCache: { value?: OutsideFolderBounds } = {};
	for (const root of roots) {
		const decision = admitOutsideFolder(
			root.registeredDir,
			client.root,
			boundsCache,
		);
		if (decision.kind !== "admit") continue;
		const rootKey = normalizeMapKey(decision.realDir);
		if (key !== rootKey && !key.startsWith(`${rootKey}/`)) continue;
		if (best === undefined || rootKey.length > best.key.length)
			best = { key: rootKey, registeredDir: root.registeredDir };
	}
	if (best === undefined) return { filePath, outside: false };
	const relative = key === best.key ? "" : key.slice(best.key.length + 1);
	return {
		filePath: outsideWirePath(best.registeredDir, best.key, relative),
		outside: true,
	};
}

export class LSPService {
	private static readonly MAX_SIBLING_ANNOUNCEMENTS = 1024;
	/** Four roots at the closed-file look's own cap (`SOURCE_WALK_MAX_FILES`). */
	private static readonly MAX_UNHELD_STAMPS = 80_000;
	private static readonly MAX_GONE_RUST_MODULES = 256;
	/** File reads in flight while closed files are compared by their bytes. */
	private static readonly CLOSED_FILE_READS = 16;
	/** Bytes one closed-file pass reads; the rest is compared by stat alone. */
	private static readonly CLOSED_FILE_READ_BUDGET = 64 * 1024 * 1024;
	private state: LSPState;
	/**
	 * #4532 gap 13: per path no live client holds open, the content stamp it
	 * had when this service last brought its live servers' view up to date.
	 * Three writers, one meaning: the check of named paths (`unheldBytesMoved`),
	 * the look at a whole root (`syncClosedFiles`, #4535) and every
	 * watched-files event this service sends (`noteUnheldSent`). Dropped with
	 * the service; an evicted path is read as one seen for the first time.
	 */
	private readonly unheldStamps = new BoundedFifoMap<string, ContentStamp>(
		LSPService.MAX_UNHELD_STAMPS,
	);
	/**
	 * #6541: the paths of {@link unheldStamps} that are gone and may be a Rust
	 * module, kept apart so an answer does not walk every stamp to find them.
	 */
	private readonly goneRustModules = new BoundedFifoMap<string, true>(
		LSPService.MAX_GONE_RUST_MODULES,
	);
	/** The folder over every path {@link goneRustModules} dropped; "" is all. */
	private forgottenRustModules: string | undefined;
	/** Content hashes already announced to a sibling root in this service. */
	private readonly siblingAnnouncementHashes = new BoundedFifoMap<
		string,
		string
	>(LSPService.MAX_SIBLING_ANNOUNCEMENTS);
	/**
	 * #6706: the content a save last announced to the servers that only watch a
	 * path. Every other route that tells them of the path drops it.
	 * `unheldStamps` cannot stand in: a look stamps a path it sends nothing for.
	 */
	private readonly watchedAnnouncementHashes = new BoundedFifoMap<
		string,
		string
	>(LSPService.MAX_SIBLING_ANNOUNCEMENTS);
	/**
	 * One first-contact diagnostic wait per custom server in this service
	 * generation. Concurrent touches share the probe; a hook cutoff never arms
	 * the diagnostics-unsupported latch, so the next touch can try again.
	 */
	private readonly firstContactWaits = new Map<
		string,
		{
			result: Promise<"answered" | "silent" | "errored" | "unmeasured">;
			controller: AbortController;
			readers: number;
		}
	>();
	/**
	 * Last non-empty diagnostic result per normalized file path.
	 * Returned as a fallback when no live LSP clients are available so the
	 * widget keeps showing the last known issues rather than going blank.
	 */
	private readonly lastKnownDiagnostics = new Map<
		string,
		import("./client.js").LSPDiagnostic[]
	>();
	/**
	 * SHA-256 of the file content that produced the matching {@link
	 * lastKnownDiagnostics} entry, when that content is known (set by
	 * {@link touchFile}). Lets a hot-path consumer verify a cached entry is for
	 * the *current* bytes before trusting it as fresh — see
	 * {@link getLastKnownDiagnostics}. Absent for entries written without content
	 * (the service-level {@link getDiagnostics} merge), so a hash-guarded read of
	 * those falls through to a fresh check rather than serving a stale result.
	 */
	private readonly lastKnownContentHash = new Map<string, string>();
	/**
	 * #1783: what content actually landed on a language server, per document.
	 * The drift sweep compares disk (size, mtime) against these records and
	 * resynchronizes anything an untracked edit moved behind the server's back.
	 * See `document-drift.ts` for the key design and the pacing rules.
	 *
	 * #4503: the tracker is told which documents a live server still holds, so
	 * its cap never evicts the record of one — that record is the only thing
	 * comparing the server's stale view against disk. The same answer feeds the
	 * per-pass drop, from this one wiring point, so eviction and the sweep can
	 * never disagree.
	 */
	private readonly documentDrift = new DocumentDriftTracker({
		holdsDocument: (filePath) => this.hasLiveClientHoldingDocument(filePath),
		onCapOverflow: ({ tracked, cap }) => {
			// Bounded: at most one row per session, emitted when the tracked set
			// first stands above the cap because every record is still held.
			logLatency({
				type: "phase",
				phase: "lsp_document_drift_cap",
				filePath: "",
				durationMs: 0,
				metadata: { tracked, cap },
			});
		},
	});
	/**
	 * #1095: lazily verifies a stored {@link DiagnosticBinding} against current
	 * disk bytes, memoizing the disk fingerprint per (file, mtime) so repeated
	 * binding reads across `touchFile`/`getAllDiagnostics` within a session don't
	 * re-hash unchanged files. Owned by the service so the memo is shared.
	 */
	private readonly diskBindingCache: DiskBindingCache =
		createDiskBindingCache();
	private readonly lastDiagnosticsHealth = new Map<
		string,
		LSPDiagnosticsHealth
	>();
	/**
	 * Touch-debounce record of "this server already has this content", keyed
	 * "normalizedFilePath:serverId".
	 *
	 * #743/#1253: the serverId component is load-bearing. #1253 requires that a
	 * server whose notify write never landed does NOT get an entry (otherwise the
	 * next touch debounces the re-push and the silent-clean gates read its silence
	 * as a confirmed clean). #743 requires that one wedged server must not degrade
	 * its healthy siblings. A file-level key can only satisfy one of those at a
	 * time — per-server, both hold: the stalled server simply has no entry and is
	 * re-pushed, while every sibling whose write landed keeps its own debounce.
	 *
	 * #3501: an entry speaks only for the client instance whose write marked it.
	 * A client that crashes or is evicted inside the window leaves an entry its
	 * respawned replacement must not inherit: the replacement was never sent the
	 * content. (A client already dead at the write resolves `false` since #3543,
	 * so it marks no entry.)
	 * Weak, so an entry never pins a retired client's state.
	 *
	 * #3405 r2: no client-scope component. What a server holds does not depend
	 * on which scope pushed it, and the scope in the key (a leftover from the
	 * file-level key #1253 replaced) let the dispatch runner's "with-auxiliary"
	 * touch re-push the bytes the post-write sync or the MCP analysis had just
	 * pushed as "primary", clearing the diagnostics of every edit.
	 *
	 * #4532 gap 9: an entry is EVIDENCE the gate keeps using, whatever its age
	 * — the verdict reads the client's record, not the clock. Trimming one
	 * therefore costs a redundant didChange (no entry means the gate pushes),
	 * which is why the trim drops the oldest entries first.
	 */
	private readonly recentTouches = new Map<
		string,
		{
			touchedAt: number;
			client: WeakRef<LSPClientInfo>;
		}
	>();
	/** Aborts bounded in-flight service work when this generation is retired. */
	private readonly shutdownController = new AbortController();

	/** Client identity and lifecycle (#2372 slice 3): one per service generation. */
	private readonly clientRegistry: ClientRegistry;
	/** Auxiliary notify pacing and the notify-stall breaker (#6235). */
	private readonly notifyPacer: AuxNotifyPacer;
	/** Workspace diagnostics sweep behind its narrow host interface (#6236). */
	private readonly workspaceSweep: WorkspaceSweep;

	constructor(generationHandoff?: Promise<void>, sessionCwd?: string) {
		this.clientRegistry = new ClientRegistry(
			{
				releaseNotifyWrite: (key) => this.notifyPacer.releaseWrite(key),
				forgetReadiness: (key) => this.forgetReadiness(key),
				forgetNotifyBacklog: (key) => this.notifyPacer.forgetBacklog(key),
				clearStallDemotion: (key) => this.notifyPacer.clearStallDemotion(key),
				rearmFirstContact: (serverId) => {
					this.state.diagnosticsPublished.delete(serverId);
					this.state.diagnosticsUnsupported.delete(serverId);
					this.firstContactWaits.delete(serverId);
				},
				noteDiagnosticsPublished: (serverId) => {
					this.state.diagnosticsPublished.add(serverId);
					// #5128: a server that publishes is not diagnostics-unsupported, so a
					// publish after the first-contact latch retires it. `published`
					// implies `!unsupported`, which keeps every reader of either set
					// (the wait skip, the eligibility gates, the capability snapshots)
					// agreeing without a second check at each.
					this.state.diagnosticsUnsupported.delete(serverId);
				},
				onClientReady: (key, client, server) => {
					// #6644: detached from spawnClient; an error is recorded, never
					// surfaced as an unhandled rejection or a spawn delay.
					void this.reconcilePendingPrimaryOpen(undefined, server.id, {
						key,
						client,
						server,
					}).catch((cause: unknown) => {
						incrementDegradationCount({
							kind: "lsp-late-primary-open",
							subject: `${server.id}:${normalizeMapKey(key)}`,
							reason: `late primary ready hook failed: ${cause instanceof Error ? cause.message : String(cause)}`,
						});
					});
				},
			},
			generationHandoff,
			sessionCwd,
		);
		this.notifyPacer = new AuxNotifyPacer(this.clientRegistry);
		this.state = {
			clients: this.clientRegistry.clients,
			servers: new Map(),
			broken: this.clientRegistry.broken,
			inFlight: this.clientRegistry.inFlight,
			clientSpawnedAt: this.clientRegistry.clientSpawnedAt,
			demonstratedReady: new Set(),
			demonstratedCold: new Set(),
			diagnosticsPublished: new Set(),
			diagnosticsUnsupported: new Set(),
		};
		this.workspaceSweep = new WorkspaceSweep({
			checkDestroyed: () => this.checkDestroyed(),
			demonstratedReadyKeyFor: (server, filePath) =>
				this.demonstratedReadyKeyFor(server, filePath),
			isDemonstratedReady: (key) => this.state.demonstratedReady.has(key),
			isDemonstratedCold: (key) => this.state.demonstratedCold.has(key),
			markDemonstratedCold: (key) => {
				this.state.demonstratedCold.add(key);
			},
			getRegisteredClient: (key) => this.state.clients.get(key),
			touchFile: (filePath, content, options) =>
				this.touchFile(filePath, content, options),
			getClientForFile: (filePath, maxWaitMs) =>
				this.getClientForFile(filePath, maxWaitMs),
			getClientsForFile: (filePath, excludeServerIds) =>
				this.getClientsForFile(filePath, excludeServerIds),
			shouldSkipNotify: (filePath, contentHash, serverId, client) =>
				this.shouldSkipNotify(filePath, contentHash, serverId, client),
			preOpenNotify: (key, entry, send) =>
				this.notifyPacer.preOpen(key, entry, send),
			sweepDocumentDrift: async () => {
				await this.sweepDocumentDrift();
			},
			hasLiveClientHoldingDocument: (filePath) =>
				this.hasLiveClientHoldingDocument(filePath),
			serverIdsNotHoldingDocument: (filePath) =>
				this.serverIdsNotHoldingDocument(filePath),
			announceCreatedFiles: (filePaths, extraFiles) =>
				this.announceCreatedFiles(filePaths, extraFiles),
			ensureWarmForSweep: (representativeFile, options) =>
				this.ensureWarmForSweep(representativeFile, options),
		});
	}

	/**
	 * Latch a custom push-only server diagnostics-unsupported after silence
	 * through its first-contact wait. The one writer of the latch, so `published`
	 * implies `!unsupported` holds at the add as well as at the publish (#5128):
	 * a publish for another file that landed during this file's wait proves the
	 * server pushes, so the silence is a timeout and no latch is set. Returns
	 * whether the server is now latched.
	 */
	private latchDiagnosticsUnsupported(serverId: string): boolean {
		if (this.state.diagnosticsPublished.has(serverId)) return false;
		this.state.diagnosticsUnsupported.add(serverId);
		recordDegradationOnce({
			kind: "lsp-diagnostics-unsupported",
			subject: serverId,
			reason:
				"custom server has no pull provider and no publish evidence after first contact wait",
		});
		return true;
	}

	/** Guard: return true if service is shutting down or shut down. Public so a
	 *  caller holding this generation can tell a reset from "no client" (#3483). */
	checkDestroyed(): boolean {
		return this.clientRegistry.checkDestroyed();
	}

	/**
	 * Keep live same-server clients in sibling package roots current. A
	 * didOpen/didChange only updates the client that owns the touched root, but
	 * TypeScript importers in another package can retain the old module graph.
	 * The notification uses each client's existing #271 watch queue.
	 */
	private announceToSiblings(
		filePath: string,
		content: string,
		contentHash = this.hashContent(content),
		saved = false,
	): Promise<void> {
		const normalizedPath = normalizeMapKey(filePath);
		// #6706: the servers that only watch the file hear of a write (a save),
		// before this call's first await, so the next document send follows it.
		// Asked apart from the siblings below: a silent touch of the same bytes
		// announced to them and told no watcher.
		if (
			saved &&
			this.watchedAnnouncementHashes.get(normalizedPath) !== contentHash
		) {
			this.announceCreatedFiles([filePath]);
			if (this.tellWatchers(filePath, FILE_CHANGED)) {
				this.watchedAnnouncementHashes.set(normalizedPath, contentHash);
				this.noteUnheldSent(filePath);
			}
		}
		if (this.siblingAnnouncementHashes.get(normalizedPath) === contentHash) {
			return Promise.resolve();
		}
		// #4320: a file new to a sibling's server must reach it as Created, as
		// it does its owner; Pyrefly keeps a failed lookup through Changed.
		this.announceCreatedFiles([filePath]);
		return Promise.all(
			this.serversWithLiveReaderRoots(filePath).map((server) =>
				this.clientRegistry.resolveServerRoot(server, filePath).then((root) => {
					if (!root) return false;
					const ownKey = `${server.id}:${normalizeMapKey(root)}`;
					return this.notifyLiveClientsForServer(
						server.id,
						filePath,
						2,
						ownKey,
						false,
					);
				}),
			),
		).then(() => {
			// Record attempted content even when every sibling is absent. A respawned
			// client must receive a later A→B→A edit (#4156 M1).
			this.siblingAnnouncementHashes.set(normalizedPath, contentHash);
		});
	}

	/**
	 * #4956 F1: the servers a per-file reader that acts only on LIVE clients (or
	 * on a root decision a session already made) walks. An opt-in auxiliary
	 * (`enabledByDefault: false`) joins every JS/TS candidate list whether or not
	 * the operator turned it on, and each reader below resolves a root per
	 * server (a `NearestRoot` walk; negatives are never cached), so a server
	 * nobody started would add that walk to every touch of every file. It is
	 * walked only while this service holds a client for it, which is the only
	 * state in which these readers can find anything to act on.
	 */
	private serversWithLiveReaderRoots(filePath: string): LSPServerInfo[] {
		return getServersForFileWithConfig(filePath).flatMap((server) =>
			!isOptInAuxiliaryServerId(server.id) ||
			this.holdsClientForServer(server.id)
				? [server]
				: [],
		);
	}

	private holdsClientForServer(serverId: string): boolean {
		const prefix = `${serverId}:`;
		for (const key of this.state.clients.keys())
			if (key.startsWith(prefix)) return true;
		return false;
	}

	/** #6706: the servers that handle `filePath`, by its type or config name. */
	private servingServerIds(filePath: string): ReadonlySet<string> {
		// #4532 gap 12: a config file a server reads once is routed by name
		// (its extension names a JSON or TOML server, never pyright), and still
		// reaches the servers its extension names (format clients, auxiliaries).
		return new Set([
			...(serverIdsForConfigFile(filePath) ?? []),
			...getServersForFileWithConfig(filePath).map((server) => server.id),
		]);
	}

	/**
	 * #6706: the one question every changed-file route asks: is this client told
	 * of `filePath`? Yes when its server handles the file (`serving`), or when a
	 * primary's registered watcher that is not a catch-all covers it. Liveness
	 * is the caller's check; nothing here spawns.
	 */
	private clientIsTold(
		key: string,
		client: LSPClientInfo,
		filePath: string,
		serving: ReadonlySet<string>,
		type?: number,
	): boolean {
		for (const serverId of serving)
			if (key.startsWith(`${serverId}:`)) return true;
		return this.watcherIsOwed(client, filePath, type);
	}

	/** #6706: the watched half of {@link clientIsTold}. */
	private watcherIsOwed(
		client: LSPClientInfo,
		filePath: string,
		type?: number,
	): boolean {
		return (
			client.watchedFileOwes?.(filePath, type) === true &&
			!isAuxiliary(getServerById(client.serverId))
		);
	}

	/**
	 * #6706: {@link clientIsTold} for a file that appeared, born or returned: its
	 * handler, or a watcher that accepts Created or Changed.
	 */
	private clientIsToldOfAppeared(
		key: string,
		client: LSPClientInfo,
		filePath: string,
		serving: ReadonlySet<string>,
	): boolean {
		return (
			this.clientIsTold(key, client, filePath, serving, FILE_CREATED) ||
			this.clientIsTold(key, client, filePath, serving, FILE_CHANGED)
		);
	}

	/**
	 * #6706: queue the notice on each live client that watches `filePath` without
	 * handling it. Such a server can answer differently for its own files now, so
	 * its stored answers are asked again. Answers whether any client was told.
	 */
	private tellWatchers(filePath: string, type: number): boolean {
		this.watchedAnnouncementHashes.delete(normalizeMapKey(filePath));
		const serving = this.servingServerIds(filePath);
		let told = false;
		for (const [key, client] of this.state.clients) {
			if (!client.isAlive()) continue;
			if ([...serving].some((id) => key.startsWith(`${id}:`))) continue;
			if (!this.watcherIsOwed(client, filePath, type)) continue;
			client.notify.watchedFileChange(
				outsideSpellingFor(client, filePath).filePath,
				type,
				true,
			);
			noteWorkspaceFileCreated(client.serverId, client.root, [
				normalizeMapKey(filePath),
			]);
			told = true;
		}
		return told;
	}

	private notifyLiveClientsForServer(
		serverId: string,
		filePath: string,
		type: number,
		ownKey: string,
		includeOwn: boolean,
	): boolean {
		let notified = false;
		const prefix = `${serverId}:`;
		for (const [key, client] of this.state.clients) {
			if (
				!key.startsWith(prefix) ||
				(!includeOwn && key === ownKey) ||
				!client.isAlive()
			) {
				continue;
			}
			const spelled = outsideSpellingFor(client, filePath);
			client.notify.watchedFileChange(spelled.filePath, type);
			// A change under an outside folder can alter any project file the
			// server answers for: refuse the root's stored answers as the
			// root-walk path does.
			if (spelled.outside)
				noteWorkspaceFilesChangedOnDisk(client.root, [client.root], Date.now());
			notified = true;
		}
		return notified;
	}

	private async withClientForFileUse<T>(
		filePath: string,
		maxWaitMs: number | undefined,
		hardCapMs: number | undefined,
		use: (entry: SpawnedServer) => Promise<T> | T,
	): Promise<T | undefined> {
		while (!this.checkDestroyed()) {
			const entry = await this.getClientForFile(filePath, maxWaitMs, hardCapMs);
			if (!entry) return undefined;
			const leaseKey = await this.clientRegistry.acquireClientLease(
				entry,
				filePath,
			);
			if (!leaseKey) continue;
			try {
				return await use(entry);
			} finally {
				this.clientRegistry.releaseClientLease(leaseKey, entry.info);
			}
		}
		return undefined;
	}

	/**
	 * Should the whole touchFile call short-circuit? Only when the caller does
	 * NOT need diagnostics — those callers still need to wait for the LSP to
	 * publish, even if the notify itself is a no-op.
	 */
	private shouldSkipTouch(
		filePath: string,
		sentContentHash: string,
		waitForDiagnostics: boolean,
		spawned: readonly SpawnedServer[],
	): boolean {
		if (waitForDiagnostics) return false;
		// #743: only short-circuit the whole call when EVERY spawned server already
		// has this content. If even one still needs the push, fall through — the
		// write loop skips the servers that are covered and pushes only the rest.
		if (spawned.length === 0) return false;
		return spawned.every((entry) =>
			this.shouldSkipNotify(
				filePath,
				sentContentHash,
				entry.info.id,
				entry.client,
			),
		);
	}

	/**
	 * Should the didOpen/didChange notify be skipped while keeping the
	 * waitForDiagnostics step? True when the server already holds exactly these
	 * bytes. Skipping the notify avoids the diagnostic-cache clear that
	 * notify.open does, so the LSP doesn't restart computation it already
	 * finished for the first push.
	 *
	 * Concretely: the post-write tool_result fires touchFile with
	 * diagnosticsMode="none" first; the dispatch-lsp-runner fires it again
	 * with diagnosticsMode="document" moments later. Without this check the
	 * second call's notify clears in-progress diagnostics and the LSP has to
	 * start over — observed as multi-second waits on slow TS projects.
	 *
	 * ONE RULE (#4532 gap 9): skip only when the bytes the server will hold once
	 * this document's notify queue drains are exactly this touch's content. The
	 * elapsed window is not evidence about content, so it never decides.
	 *
	 * Three facts answer that one question, and only two of them are read here:
	 *
	 * - the client's record of the payload it last sent (`getSentContent`). A
	 *   document with no record (never opened, closed since, or a replacement
	 *   instance) holds nothing, so it is always pushed;
	 * - the path's notify queue (`hasNotifyInFlight`). The record reports what
	 *   LANDED; while a CONTENT send for this path is running or queued, that
	 *   send is what the server ends on, so the record is not yet the answer. A
	 *   skip taken then loses the race and leaves the server holding the other
	 *   bytes (F1). A save-only send (round 4) writes no content and closes
	 *   nothing, so it is not one of these: the record is already the final
	 *   state, and counting the save would re-push identical bytes and clear the
	 *   cached diagnostics;
	 * - the save mark (`getSentContent().savedHash`), read by `saveDebouncedPush`
	 *   rather than here: a skip sends no content, so it owes the save its own
	 *   content identity requires (F2).
	 *
	 * A client that cannot answer the first two fails CLOSED. An unknown record
	 * or an unknown queue is an unknown final state, and the pre-#4532 gate that
	 * used to decide here is one `GateWindowReopen` proves can leave a server
	 * holding no document at all for a file on disk (`formal/lsp-server-content`).
	 *
	 * Decided PER SERVER (#743): a sibling's stalled write must not cost this
	 * server its debounce. See {@link recentTouches}.
	 */
	private shouldSkipNotify(
		filePath: string,
		sentContentHash: string,
		serverId: string,
		client: LSPClientInfo,
	): boolean {
		if (TOUCH_DEBOUNCE_MS <= 0) return false;
		const previous = this.recentTouches.get(
			this.recentTouchKey(filePath, serverId),
		);
		if (!previous) return false;
		// #3501: another client instance (a respawn, a replacement after an
		// eviction) was never sent this content, whatever its predecessor held.
		if (previous.client.deref() !== client) return false;
		// #6524: the server cleared this file without being sent it, so the
		// stored answer is unproven either way. Ask again.
		if (client.owesRecheck?.(filePath)) return false;
		if (this.createdSince(client, filePath, previous.touchedAt)) return false;
		// F3: `getSentContent` is optional only so a client shape that cannot
		// report a record can exist at all. Such a client, and one that reports
		// no record for this document, are both "not known to hold these bytes".
		const sentContent = client.getSentContent?.(filePath);
		if (sentContent === undefined || sentContent.hash !== sentContentHash) {
			return false;
		}
		// F1: the record is final only with no content send left to come. Absent
		// `hasNotifyInFlight` is not "idle" — it is an unanswerable question.
		// Round 4: that answer counts content sends only; a running save leaves
		// the record final, so it still skips here.
		return client.hasNotifyInFlight?.(filePath) === false;
	}

	/**
	 * #4320: a Created this client sent since `at` can change the answer
	 * for the same bytes (an import that failed now resolves), and the stored
	 * diagnostics predate it. Push again so the server re-checks the file.
	 * Three records are not such a change. One of `filePath` itself (#6582): a
	 * document's own first open queues a Created for it, and the bytes the server
	 * was sent then are the ones it has. A holders record (`FileCreation.
	 * sentTo`): its sender told this client (a drift heal's, #4535 r3 F1:
	 * counting it re-sent every held file in the root and cleared each
	 * client's answer; or a landed save's). And a record of a path whose
	 * last push to this client carried a save: clangd and Pyrefly re-check
	 * the dependents on that save, so the identical re-send only cleared
	 * the answer, and clangd never publishes for it (#4535, a gap-13 record
	 * after an announced edit; #6289 r2, a HEAD move's record after its
	 * saved push). An unsaved push re-checks no dependent, so the record
	 * counts for it (CR1/CR2).
	 * #6574: a `silent` server answers no re-send of a clean text, but checks
	 * its open files after a watched-file event. So one more record is passed
	 * over for it, and only while the stored answer of `filePath` is clean: a
	 * change it was sent the event for (`watchedEventSentAt`). A deletion, an
	 * event no pattern covers or whose write did not land, and a file it is never
	 * told of all count, as does everything beside a finding or no answer.
	 */
	private createdSince(
		client: LSPClientInfo,
		filePath: string,
		at: number,
	): boolean {
		const silentClean =
			client.resendRecheck === "silent" &&
			client.getDiagnosticsVersionForPath(filePath) > 0 &&
			client.getDiagnostics(filePath).length === 0;
		const { serverId, root } = client;
		const checkedByServer = (change: FileCreation): boolean =>
			// `syncClosedFiles` notes each path beside the record of its root.
			(change.serverId === serverId && change.path === root) ||
			watchedEventSentAt(serverId, root, change.path) >= change.at;
		// #6541: a disk change names its root as `normalizeMapKey` spells it, a
		// client's own record as the client spells it. Both are this root.
		// Spelled only for a record that the client's own spelling does not match.
		let rootKey: string | undefined;
		const ownKey = normalizeMapKey(filePath);
		return (
			workspaceFileCreatedAtFor(
				(id) => id === serverId,
				(held) => held === root || held === (rootKey ??= normalizeMapKey(root)),
				(creation) =>
					creation.path !== ownKey &&
					creation.sentTo !== "holders" &&
					!lastPushSavedOn(client, creation.path) &&
					!(silentClean && checkedByServer(creation)),
			) >= at
		);
	}

	/**
	 * #6508, #6582: does the send of these same bytes at `sentAtMs` still stand,
	 * so that they need not go again? It does unless the server owes the file a
	 * re-check or something else changed after it.
	 */
	private heldSendStands(
		client: LSPClientInfo,
		filePath: string,
		sentAtMs: number,
	): boolean {
		return (
			!client.owesRecheck?.(filePath) &&
			!this.createdSince(client, filePath, sentAtMs)
		);
	}

	/**
	 * When a save of another file last landed on `client` (a `holders` record:
	 * the client's sent didSave or the drift heal), 0 when none did. Clangd and Pyrefly
	 * re-check a saved file's dependents, so an older stored answer of
	 * `filePath` may be about to change. Its own save is not one (#6299).
	 */
	private otherFileSavedAt(client: LSPClientInfo, filePath: string): number {
		const ownKey = normalizeMapKey(filePath);
		return workspaceFileCreatedAtFor(
			(id) => id === client.serverId,
			(root) => root === client.root || root === normalizeMapKey(client.root),
			(creation) => creation.sentTo === "holders" && creation.path !== ownKey,
		);
	}

	/**
	 * #6582: was `client` sent a new text of another open file at or after
	 * `at`, by any sender? A server that takes no `didSave` leaves no save to
	 * read. Open paths are map keys already.
	 */
	private otherTextChangedSince(
		client: LSPClientInfo,
		filePath: string,
		at: number,
	): boolean {
		const ownKey = normalizeMapKey(filePath);
		return (client.openDocumentPaths?.() ?? []).some(
			(openPath) =>
				openPath !== ownKey &&
				(client.getSentContent?.(openPath)?.changedAtMs ?? 0) >= at,
		);
	}

	/**
	 * #3405: a save rides on its push, so a debounced push drops the save with
	 * it. Measured with clangd 22.1.0: a cold `lsp_diagnostics` query's unsaved
	 * sweep warm-up pushed the bytes 6 ms before the query's saved touch, which
	 * was debounced, and the server never received didSave; a save-triggered
	 * server (Expert) then answers nothing. Re-pushing is no fix: clangd does not
	 * republish for identical bytes, so the cleared cache left the query
	 * inconclusive. The server already holds the bytes, so only the save goes,
	 * through the client's own queue and gate (`notify.save`), when the landed
	 * push carried none and the server declared `save`. Not awaited: a
	 * notification has no answer, and the path's queue may hold a running push.
	 * Returns the server id when a save was queued.
	 *
	 * #4532 gap 9 round 7: only the client's send continuation records a landed
	 * save. Pending saves carry no evidence; queued duplicates check that same
	 * record when they run. A failed standalone save gets one bounded retry.
	 */
	private saveDebouncedPush(
		filePath: string,
		entry: SpawnedServer,
		saved: boolean,
		sentContentHash: string,
		retryOnFailure = true,
		text?: string,
	): string | undefined {
		if (!saved) return undefined;
		const previous = this.recentTouches.get(
			this.recentTouchKey(filePath, entry.info.id),
		);
		// F2: the mark names the content its save went out for. A save the server
		// already received for THESE bytes owes none; a save it received for
		// other bytes does not count, whichever writer advanced the record.
		if (
			!previous ||
			entry.client.getSentContent?.(filePath)?.savedHash === sentContentHash
		)
			return undefined;
		if (entry.client.getSaveOptions?.() === undefined) return undefined;
		const save = entry.client.notify.save;
		if (!save) return undefined;
		const recover = () => {
			if (retryOnFailure) {
				this.saveDebouncedPush(
					filePath,
					entry,
					true,
					sentContentHash,
					false,
					text,
				);
				return;
			}
			// The bound is spent: no later attempt is made for these bytes, so the
			// save a save-triggered server needed is not coming from this touch.
			recordDegradationOnce({
				kind: "lsp-did-save-recovery-exhausted",
				subject: entry.info.id,
				reason: "a standalone didSave and its one retry both sent nothing",
				metadata: { filePath },
			});
		};
		void save.call(entry.client.notify, filePath, true, text).then((sent) => {
			if (notifySaveOutcome(sent) === "refused") recover();
		}, recover);
		return entry.info.id;
	}

	private recentTouchKey(filePath: string, serverId: string): string {
		return `${normalizeMapKey(filePath)}:${serverId}`;
	}

	private markTouched(
		filePath: string,
		serverId: string,
		client: LSPClientInfo,
	): void {
		const key = this.recentTouchKey(filePath, serverId);
		// Re-inserted, so Map order is recency order and the trim below is
		// oldest-first. A key that stays put would read as old and be trimmed
		// while its entry is the freshest.
		this.recentTouches.delete(key);
		this.recentTouches.set(key, {
			touchedAt: Date.now(),
			client: new WeakRef(client),
		});
		// F4: trim by COUNT, oldest first. Age decides nothing about whether an
		// entry is useful now, and a trimmed entry costs exactly one redundant
		// didChange — the re-push this gate exists to avoid. Only sweep above the
		// cap, so the hot path does not iterate per touch.
		while (this.recentTouches.size > RECENT_TOUCH_CAP) {
			const oldest = this.recentTouches.keys().next();
			if (oldest.done) break;
			this.recentTouches.delete(oldest.value);
		}
	}

	/**
	 * Key `demonstratedReady`/`clientSpawnedAt`/`state.clients` all share:
	 * "serverId:normalizedRoot" — the same identity `ensureClientForServer`
	 * uses to store/look up a client. Deliberately resolved from the
	 * `LSPServerInfo.root()` config resolver (NOT `LSPClientInfo.root`):
	 * `touchFile`'s spawned entries carry both `{ client, info }`, and
	 * resolving from `info.root()` guarantees this lines up with
	 * `ensureWarmForSweep`'s own key derivation (also via `server.root()`)
	 * even for a not-fully-real client (test fixture, or any future client
	 * implementation that doesn't independently stamp `.root`).
	 */
	private async demonstratedReadyKeyFor(
		server: LSPServerInfo,
		filePath: string,
	): Promise<string | undefined> {
		const root = await this.clientRegistry.resolveServerRoot(server, filePath);
		if (!root) return undefined;
		return `${server.id}:${normalizeMapKey(root)}`;
	}

	/**
	 * #3502: a retired client's readiness verdicts (ready, or cached cold) do
	 * not describe its replacement. Every retirement path (capacity eviction,
	 * idle eviction, notify-stall demotion, the dead-client respawn) forgets
	 * both, so the next client earns its own.
	 */
	private forgetReadiness(key: string): void {
		this.state.demonstratedReady.delete(key);
		this.state.demonstratedCold.delete(key);
		// #3537: the consecutive-timeout streak is the retired client's too; a
		// replacement that inherited it was demoted on its first timeout.
		this.notifyPacer.forgetStreak(key);
	}

	private markDemonstratedReadyKey(key: string): void {
		this.state.demonstratedReady.add(key);
		// #799: readiness through ANY path supersedes an earlier cold verdict —
		// a server that recovers later in the session must not stay stuck in
		// the negative cache.
		this.state.demonstratedCold.delete(key);
	}

	/**
	 * #1459: the auxiliary scanners that WOULD have attached to this touch but got
	 * no client because their circuit breaker is open (cooldown or permanent).
	 *
	 * A skipped scanner said nothing about the file. Until now it also left no
	 * trace on the result: it simply dropped out of `spawned`, and the touch
	 * resolved `confirmation: "confirmed"` on the strength of whoever was left —
	 * so a 15 s opengrep cooldown read as "scanned, clean" for every file swept
	 * inside it. Naming the scanners here narrows the touch to `"partial"` instead,
	 * which every coverage consumer already fails closed on (#1470).
	 *
	 * Deliberately AUXILIARY-only. A broken primary is already visible through the
	 * `no_clients` failure kind and the demonstrated-cold path; the false-clean
	 * hazard this addresses is the scanner lane, where an empty result is the
	 * normal, expected answer.
	 *
	 * SCOPE, stated so the next reader does not assume the room is closed: this
	 * covers the BREAKER doors only (cooldown + permanent), plus the #4760
	 * root-policy decline, which is a PERMANENT policy answer (the resolved
	 * root is at or above `$HOME`) and never retries in this session.
	 * `ensureClientForServer` also drops a scanner for a temporarily-unavailable
	 * command (the #1496 latch), `optionalDisabled`, a spawn failure, or capacity
	 * eviction. Those are the same defect class in the same lane, but they are
	 * persistent-absence states rather than a transient blackout, so flagging
	 * every touch partial for them is a broader behavior change than #1459 is
	 * scoped to make. Tracked separately.
	 */
	private async skippedAuxiliaryServerIds(
		filePath: string,
		clientScope: LSPTouchClientScope,
		options: LSPTouchFileOptions,
		spawned: SpawnedServer[],
	): Promise<{
		brokenSkippedServerIds: string[];
		policySkippedServerIds: string[];
	}> {
		// "primary" scope attaches no auxiliaries at all, so nothing was skipped.
		if (clientScope === "primary")
			return { brokenSkippedServerIds: [], policySkippedServerIds: [] };
		const enabledAuxiliaries =
			clientScope === "with-auxiliary"
				? new Set(options.auxiliaryServerIds ?? [])
				: undefined;
		const attached = new Set(spawned.map((entry) => entry.info.id));
		const brokenSkippedServerIds: string[] = [];
		const policySkippedServerIds: string[] = [];
		// #4956 F5: an opt-in auxiliary is a gap only for the door that names it.
		// The all-server door never admits one to a collecting touch, so it lists
		// what it may admit and never walks an opt-in root per file.
		const candidates = enabledAuxiliaries
			? getServersForFileWithConfig(filePath)
			: aggregateServersForFile(filePath);
		for (const server of candidates) {
			if (!isAuxiliary(server)) continue;
			if (attached.has(server.id)) continue;
			// An explicitly excluded server (the #584 workspace-sweep exclusion) was
			// never asked, and its findings come from its own CLI extractor — that is
			// a routing decision, not a coverage gap.
			if (options.excludeServerIds?.has(server.id)) continue;
			if (enabledAuxiliaries && !enabledAuxiliaries.has(server.id)) continue;
			const root = await this.clientRegistry.resolveServerRoot(
				server,
				filePath,
			);
			if (!root) continue;
			if (declinesLooseFileRoot(server, root)) {
				policySkippedServerIds.push(server.id);
				continue;
			}
			const key = `${server.id}:${normalizeMapKey(root)}`;
			const brokenUntil = this.state.broken.get(key);
			if (
				this.clientRegistry.permanentlyBroken.has(key) ||
				(typeof brokenUntil === "number" && brokenUntil > Date.now())
			) {
				brokenSkippedServerIds.push(server.id);
			}
		}
		return { brokenSkippedServerIds, policySkippedServerIds };
	}

	private activeClientsForCwd(
		cwd: string,
		priorityServerIds: string[] = [],
	): Array<{ clientKey: string; serverId: string; client: LSPClientInfo }> {
		const normalizedCwd = normalizeMapKey(cwd);
		const priority = new Map(
			priorityServerIds.map((serverId, index) => [serverId, index]),
		);
		const entries: Array<{
			clientKey: string;
			serverId: string;
			client: LSPClientInfo;
		}> = [];
		for (const [key, client] of this.state.clients) {
			if (!client.isAlive()) continue;
			const separator = key.indexOf(":");
			const serverId = separator >= 0 ? key.slice(0, separator) : key;
			const root = normalizeMapKey(client.root);
			const sameOrNested = rootsOverlap(root, normalizedCwd);
			if (!sameOrNested) continue;
			entries.push({ clientKey: key, serverId, client });
		}
		return entries.sort(
			(a, b) =>
				(priority.get(a.serverId) ?? Number.MAX_SAFE_INTEGER) -
				(priority.get(b.serverId) ?? Number.MAX_SAFE_INTEGER),
		);
	}

	/**
	 * Documents currently open on any live client rooted at or under `cwd`
	 * (#2430), as normalized path keys.
	 *
	 * The third contributor to the observational mutation net's tracked-file
	 * set, alongside the read-guard's read/write set and the widget's diagnostic
	 * files. It is pure in-memory enumeration — no spawn, no open, no stat —
	 * and it is deliberately capped by the caller rather than here, because the
	 * cap belongs to the sweep's budget, not to the pool's bookkeeping.
	 */
	getOpenDocumentPaths(cwd: string): string[] {
		const paths = new Set<string>();
		for (const { client } of this.activeClientsForCwd(cwd)) {
			try {
				for (const filePath of client.openDocumentPaths?.() ?? [])
					paths.add(filePath);
			} catch {
				// A client torn down mid-enumeration contributes nothing; the sweep
				// is advisory and must never break on a dying server.
			}
		}
		return [...paths];
	}

	/**
	 * #6541: the closed files a look has stamped and not seen gone, as
	 * normalized path keys: what a deleted folder held beside the open documents.
	 */
	getStampedPaths(): string[] {
		const stamped: string[] = [];
		for (const key of this.unheldStamps.keys())
			if (this.unheldStamps.get(key) !== GONE_STAMP) stamped.push(key);
		return stamped;
	}

	/**
	 * #3601: the fingerprint of the content a live client last sent for
	 * `filePath`, and when a send last changed it. With source client keys,
	 * returns the record of every contributing client that holds one, tagged
	 * with its key so the caller can name a contributor that holds none; without
	 * them, preserves the original first-live-client lookup. In-memory only: it
	 * spawns, opens and stats nothing.
	 */
	getTrackedContent(
		filePath: string,
		cwd: string,
	): RenameTrackedSend | undefined;
	getTrackedContent(
		filePath: string,
		cwd: string,
		sourceClientKeys: readonly string[],
	): readonly RenameTrackedSend[];
	getTrackedContent(
		filePath: string,
		cwd: string,
		sourceClientKeys?: readonly string[],
	): RenameTrackedSend | readonly RenameTrackedSend[] | undefined {
		const priorityServerIds = getServersForFileWithConfig(filePath).map(
			(server) => server.id,
		);
		const clients = this.activeClientsForCwd(cwd, priorityServerIds);
		if (sourceClientKeys !== undefined) {
			const sourceSet = new Set(sourceClientKeys);
			const sends = clients
				.filter(({ clientKey }) => sourceSet.has(clientKey))
				.flatMap(({ clientKey, client }) => {
					const sent = client.getSentContent?.(filePath);
					return sent === undefined ? [] : [{ ...sent, clientKey }];
				});
			return sends;
		}
		for (const { client } of clients) {
			const sent = client.getSentContent?.(filePath);
			if (sent !== undefined) return sent;
		}
		return undefined;
	}

	/**
	 * Get or create LSP client for a file
	 * Prevents duplicate client creation via in-flight promise tracking
	 */
	async getClientForFile(
		filePath: string,
		maxWaitMs?: number,
		hardCapMs?: number,
		resolvedRoots?: Map<string, string>,
		waitSkipReasons?: Set<string>,
		/**
		 * #6098: collects the servers whose acquisition ended `trust-refused`, the
		 * registry's own outcome for the attempt this call just made.
		 */
		trustRefusedServerIds?: Set<string>,
		/**
		 * Receives the served client's acquisition outcome, so a touch can tell
		 * a spawn it started itself (`cold-spawn`, #6172) from one that joined a
		 * spawn an earlier touch started (`cold-spawn-joined`, #6161).
		 */
		onAcquisitionOutcome?: (
			serverId: string,
			outcome: LSPClientAcquisitionOutcome,
		) => void,
	): Promise<SpawnedServer | undefined> {
		if (this.checkDestroyed()) return undefined;
		// Primary selection considers language servers only — auxiliary servers
		// (opengrep, …) attach alongside the primary and are never chosen as it.
		const servers = getServersForFileWithConfig(filePath).filter(
			(s) => !isAuxiliary(s),
		);
		// #2525: candidate roots are resolved LAZILY, and at most once per call.
		// They are deliberately NOT hoisted: `NearestRoot` (clients/lsp/server.ts)
		// caches successful hits but never negatives, so a fallback that cannot
		// root here — DenoServer (`fallbackFor: "typescript"`, gated on
		// deno.json(c)) in a project with no deno.json — re-walks to the
		// filesystem root on EVERY call, by design, so that a deno.json
		// scaffolded mid-session is picked up without a restart. Hoisting would
		// charge that walk to every touch of every .ts file in every non-Deno
		// project. The sequential trial loop below needs no roots of its own
		// (`ensureClientForServer` resolves and bails at `!root` before any spawn
		// work), so a served touch — the hot path — resolves nothing extra at
		// all. Only the branches that EMIT a candidate list ask, and all of them
		// are cold paths.
		const rootMemo = new Map<string, Promise<string | undefined>>();
		/**
		 * Split the candidates into the ones that could actually have been waited
		 * on and the ones that never had a spawn slot. A record's subject must be
		 * its producer (#1550) — the #2524 shape.
		 *
		 * #2525 round 3 (F3): no SHIPPED `server.root` rejects today — every one
		 * bottoms out in `markerExists`, which only ever resolves `false` on a
		 * miss — so this was reasoned "removed by construction". A reviewer probe
		 * disproved that: a `root()` that rejects makes this `Promise.all` reject,
		 * which throws out of `getClientForFile` itself (the caller never gets
		 * `undefined` back, and `lsp_client_wait_timeout` is never emitted). A
		 * per-server catch degrades that candidate to unrooted instead of taking
		 * the whole partition down — the same "producer" the memo already knows
		 * (a failed root resolution never got a client either), now WITH the
		 * failure reason so the record says why, not just that.
		 */
		const partitionCandidates = async (): Promise<{
			rooted: { server: LSPServerInfo; root: string }[];
			unrootedIds: string[];
			unrootedReasons: Record<string, string>;
		}> => {
			const resolved = await Promise.all(
				servers.map(async (server) => {
					let rootFailureReason: string | undefined;
					try {
						return {
							server,
							root: await this.clientRegistry.resolveServerRootOnce(
								server,
								filePath,
								rootMemo,
								(reason) => {
									rootFailureReason = reason;
								},
							),
							reason: rootFailureReason,
						};
					} catch (error) {
						return {
							server,
							root: undefined as string | undefined,
							reason: error instanceof Error ? error.message : String(error),
						};
					}
				}),
			);
			const unrootedReasons: Record<string, string> = {};
			for (const entry of resolved) {
				if (entry.root === undefined && entry.reason !== undefined) {
					unrootedReasons[entry.server.id] = entry.reason;
				}
			}
			return {
				rooted: resolved
					.filter(
						(
							entry,
						): entry is {
							server: LSPServerInfo;
							root: string;
							reason: string | undefined;
						} => entry.root !== undefined,
					)
					.map(({ server, root }) => ({ server, root })),
				unrootedIds: resolved
					.filter((entry) => entry.root === undefined)
					.map((entry) => entry.server.id),
				unrootedReasons,
			};
		};
		// hardCapMs is a caller-imposed ceiling (e.g. pipeline budget) that
		// prevents tool_result from blocking the TUI for the full LSP cold-start
		// window. When no server config sets a wait (serverWaitOverrideMs = 0),
		// hardCapMs is used directly — Math.min(0, cap) = 0 would otherwise
		// take the no-timeout branch and block indefinitely (e.g. pyright, which
		// has no clientWaitTimeoutMs but can take 30s to initialize on cold start).
		const serverBaseMs = primaryServerWaitFloorMs(filePath, maxWaitMs);
		const effectiveMaxWaitMs =
			hardCapMs !== undefined
				? serverBaseMs > 0
					? Math.min(serverBaseMs, hardCapMs)
					: hardCapMs
				: serverBaseMs;

		let knownSlowResolve: (() => void) | undefined;
		const knownSlowSentinel = Symbol("lsp-client-wait-known-slow");
		const knownSlow = new Promise<typeof knownSlowSentinel>((resolve) => {
			knownSlowResolve = () => resolve(knownSlowSentinel);
		});
		const noteSpawnInFlight = (serverId: string): void => {
			const knownDurationMs = getSuccessfulLspSpawnDurationMs(serverId);
			if (
				knownDurationMs !== undefined &&
				knownDurationMs > effectiveMaxWaitMs * 2
			) {
				// Let a completion microtask already queued by the acquisition win
				// before the shortcut decision is observed by Promise.race.
				queueMicrotask(() => knownSlowResolve?.());
			}
		};

		const withBudget = async (): Promise<SpawnedServer | undefined> => {
			if (servers.length === 0) return undefined;

			// #1934: the first server whose acquisition ERRORED, as opposed to
			// cleanly declining. Kept so a selection that served nobody still
			// says which server the pool actually tried and failed to spawn.
			// #2064 carries the errored outcome VALUE with it, so the record
			// below reports whether this caller started the failed spawn or
			// joined it, instead of pinning a starter label on every joiner.
			let erroredServerId: string | undefined;
			let erroredOutcome: LSPClientAcquisitionOutcome | undefined;

			// Try each matching server in registration order.
			// `ensureClientForServer` resolves the root itself and returns before
			// any spawn work when there is none, so an unrooted fallback costs
			// this loop one already-memoized resolution and no spawn slot.
			for (const server of servers) {
				// A box, not a `let`: control-flow analysis cannot see the callback
				// write and would narrow a plain local to its initializer.
				const acquisition: { outcome: LSPClientAcquisitionOutcome } = {
					outcome: "declined",
				};
				const spawned = await this.clientRegistry.ensureClientForServer(
					filePath,
					server,
					resolvedRoots,
					noteSpawnInFlight,
					(reported) => {
						acquisition.outcome = reported;
					},
					rootMemo,
				);
				if (spawned) {
					onAcquisitionOutcome?.(server.id, acquisition.outcome);
					logLatency({
						type: "phase",
						phase: "lsp_client_selected",
						filePath,
						durationMs: 0,
						metadata: {
							serverId: server.id,
							candidateCount: servers.length,
							// Emitted RAW, never coerced to a "safe" value: a served
							// client always reports `warm-reuse` or `cold-spawn`, so a
							// `declined` here would be a real reporting bug and must be
							// visible in the log rather than laundered into a lie.
							outcome: acquisition.outcome,
						},
					});
					return spawned;
				}
				if (acquisition.outcome === "trust-refused")
					trustRefusedServerIds?.add(server.id);
				if (
					acquisition.outcome === "spawn-failure" ||
					acquisition.outcome === "spawn-failure-joined"
				) {
					if (erroredServerId === undefined) {
						erroredServerId = server.id;
						erroredOutcome = acquisition.outcome;
					}
				}
			}

			if (erroredServerId !== undefined) {
				// Same record, same denominator as the two served outcomes. Bounded
				// by the LSP breaker, not by a latch: a spawn failure always cools
				// the (server, root) key down, so the next touch takes the
				// `lsp_client_skipped_broken` early return and reports `declined`
				// instead of reaching here again until the cooldown expires.
				logLatency({
					type: "phase",
					phase: "lsp_client_selected",
					filePath,
					durationMs: 0,
					metadata: {
						serverId: erroredServerId,
						candidateCount: servers.length,
						outcome: (erroredOutcome ??
							"spawn-failure") satisfies LSPClientAcquisitionOutcome,
					},
				});
			}

			// #2525: reuse the roots the trial loop above already resolved rather
			// than re-walking with the RAW `server.root`. Two reasons: the raw
			// call skips the ceiling/session-root gates, so this dedupe key could
			// disagree with the identity the acquisition path actually used; and
			// on the unserved path — the only path that reaches here — every
			// unrooted candidate would pay a second full walk to the filesystem
			// root, on every touch, before the `unavailableLogged` dedupe even
			// looked at it.
			const unavailable = (
				await Promise.all(
					servers.map(async (server) => {
						const root = await this.clientRegistry.resolveServerRootOnce(
							server,
							filePath,
							rootMemo,
						);
						return {
							server,
							key: `${server.id}:${root ? normalizeMapKey(root) : "<unresolved>"}`,
						};
					}),
				)
			).filter(({ key }) => !this.clientRegistry.unavailableLogged.has(key));
			for (const { key } of unavailable)
				this.clientRegistry.unavailableLogged.add(key);
			if (unavailable.length === 0) return undefined;
			logLatency({
				type: "phase",
				phase: "lsp_client_unavailable",
				filePath,
				durationMs: 0,
				metadata: {
					candidateCount: unavailable.length,
					servers: unavailable.map(({ server }) => server.id),
				},
			});

			return undefined;
		};

		if (!effectiveMaxWaitMs || effectiveMaxWaitMs <= 0) {
			return withBudget();
		}

		const timeoutSentinel = Symbol("lsp-client-wait-timeout");
		// #1097: store the timer and clear it once the race settles. Without this,
		// when `withBudget()` wins (the common case: the client is ready well before
		// the budget), the losing `setTimeout` stays a REF'D pending timer for the
		// full remaining `effectiveMaxWaitMs`. In a long-lived interactive session
		// that is invisible (it fires later, resolves an orphan promise, is GC'd).
		// In a one-shot `pi --print --no-session` process it is fatal: the timer
		// keeps the event loop alive for up to `effectiveMaxWaitMs` after
		// `agent_settled`/`session_shutdown`, so the completed process never exits
		// (issue #1097 — a recurrence of the #22 symptom via a different handle, and
		// a member of the uncleared-race-timeout class the shared `withDeadline`
		// helper already guards against elsewhere).
		let waitTimer: ReturnType<typeof setTimeout> | undefined;
		let waitResult:
			| SpawnedServer
			| undefined
			| typeof timeoutSentinel
			| typeof knownSlowSentinel;
		try {
			waitResult = await Promise.race<
				| SpawnedServer
				| undefined
				| typeof timeoutSentinel
				| typeof knownSlowSentinel
			>([
				withBudget(),
				knownSlow,
				new Promise<typeof timeoutSentinel>((resolve) => {
					waitTimer = setTimeout(
						() => resolve(timeoutSentinel),
						timerDelay(effectiveMaxWaitMs),
					);
				}),
			]);
		} finally {
			if (waitTimer) clearTimeout(waitTimer);
		}

		if (waitResult === knownSlowSentinel) {
			// `inFlight` is cleared in ensureClientForServer's finally block, so a
			// settled acquisition can still be present here. Re-read the published
			// clients at the decision point; a usable client outranks the sentinel.
			// #2525: this is a cold path, so it is where the roots get resolved —
			// once, memoized with the trial loop's own resolutions. An unrooted
			// fallback can never have a client keyed under its (non-existent)
			// root, so it is neither probed here nor named in the record below.
			const { rooted, unrootedIds, unrootedReasons } =
				await partitionCandidates();
			for (const { server, root } of rooted) {
				const client = this.state.clients.get(
					`${server.id}:${normalizeMapKey(root)}`,
				);
				if (client?.isAlive()) {
					const acquired = await this.clientRegistry.ensureClientForServer(
						filePath,
						server,
						resolvedRoots,
						undefined,
						undefined,
						rootMemo,
					);
					if (acquired) return acquired;
				}
			}
			waitSkipReasons?.add("budget_skipped_known_slow");
			logLatency({
				type: "phase",
				phase: "lsp_client_wait_skipped",
				filePath,
				durationMs: 0,
				metadata: {
					maxWaitMs: effectiveMaxWaitMs,
					serverIds: rooted.map(({ server }) => server.id),
					unrootedCandidates: {
						count: unrootedIds.length,
						ids: unrootedIds,
						...(Object.keys(unrootedReasons).length > 0
							? { reasons: unrootedReasons }
							: {}),
					},
					reason: "budget_skipped_known_slow",
				},
			});
			return undefined;
		}

		if (waitResult === timeoutSentinel) {
			// #2525: likewise a cold path — resolve here, not up front.
			//
			// #2525 round 3 (L2): `partitionCandidates` does UNCACHED negative
			// root walks (`NearestRoot` never caches misses, by design — see the
			// comment above `rootMemo`) and this branch only reaches it AFTER
			// `effectiveMaxWaitMs` has already elapsed. Measured by the reviewer:
			// 2.06ms native, ~150ms on the #462 slow-FS profile — unbounded on top
			// of a budget whose entire contract is "return within the cap". Bound
			// it with a small ceiling of its own (a quarter of the caller's hard
			// cap when one was given, capped at 250ms) rather than leaving it the
			// one piece of async work in this function with no bound at all
			// (the "async work needs both bounds" shape — here there is no
			// per-call abort signal to race, only the timer bound applies).
			const partitionBudgetMs =
				hardCapMs !== undefined ? Math.min(250, hardCapMs / 4) : 250;
			const partitioned = await withDeadline(partitionCandidates(), {
				ms: partitionBudgetMs,
				onTimeout: "undefined",
			});
			const { rooted, unrootedIds, unrootedReasons } = partitioned ?? {
				rooted: [],
				unrootedIds: [],
				unrootedReasons: {},
			};
			// Snapshot known client health — scan by serverId prefix (no root needed)
			const knownHealth = [...this.state.clients.entries()]
				.filter(([k]) =>
					rooted.some(({ server }) => k.startsWith(`${server.id}:`)),
				)
				.map(([k, c]) => ({
					serverId: k.split(":")[0],
					alive: c.isAlive(),
					spawnedAt: this.state.clientSpawnedAt.get(k) ?? null,
				}));
			logLatency({
				type: "phase",
				phase: "lsp_client_wait_timeout",
				filePath,
				durationMs: effectiveMaxWaitMs,
				metadata: {
					maxWaitMs: effectiveMaxWaitMs,
					// `serverIds` names the ROOTED pool the timeout record reports
					// against, not "servers this call actually waited on" — the
					// sequential trial loop can time out having reached only the
					// first of several rooted candidates (case 2 in the regression
					// test pins both `["typescript","deno"]` even though the loop
					// never got past `typescript`).
					serverIds: rooted.map(({ server }) => server.id),
					unrootedCandidates: {
						count: unrootedIds.length,
						ids: unrootedIds,
						...(Object.keys(unrootedReasons).length > 0
							? { reasons: unrootedReasons }
							: {}),
					},
					// servers absent from knownHealth were never spawned or are still spawning
					knownClientHealth: knownHealth,
					...(partitioned === undefined ? { partition: "timed-out" } : {}),
				},
			});
			return undefined;
		}

		return waitResult;
	}

	/**
	 * Get or create all complementary LSP clients that can serve a file. Alternate
	 * language servers marked with `fallbackFor` remain sequential fallbacks: an
	 * aggregate diagnostics pass must not launch them beside a working preferred
	 * server merely because it requested `clientScope: "all"`.
	 */
	async getClientsForFile(
		filePath: string,
		excludeServerIds?: ReadonlySet<string>,
		resolvedRoots?: Map<string, string>,
		/**
		 * The roots of the auxiliary servers this call attempted (#3873 G1). Kept
		 * apart from `resolvedRoots`, which `isSpawnInFlight` reads as the
		 * PRIMARY servers' roots: an auxiliary spawn in flight must not read as
		 * the primary's.
		 */
		auxiliaryRoots?: Map<string, string>,
		/**
		 * #4956 F6: the touch only syncs content (`diagnostics: "none"`). This door
		 * never names an opt-in auxiliary, so it never starts one; a sync still
		 * reaches one whose live client already holds this file's root, or the
		 * drift resync would leave that view stale for good. A collecting touch
		 * never consults an opt-in server it did not name.
		 */
		syncOnly = false,
		/** #6098: see `getClientForFile`'s `trustRefusedServerIds`. */
		trustRefusedServerIds?: Set<string>,
	): Promise<{ clients: SpawnedServer[]; serverCountAttempted: number }> {
		const allServers = syncOnly
			? this.serversWithLiveReaderRoots(filePath)
			: aggregateServersForFile(filePath);
		const servers =
			excludeServerIds && excludeServerIds.size > 0
				? allServers.filter((s) => !excludeServerIds.has(s.id))
				: allServers;
		if (servers.length === 0) return { clients: [], serverCountAttempted: 0 };

		// Resolve once to keep the attempted count tied to servers with a real root.
		// An opt-in auxiliary stays only where a live client already holds its
		// root, so the acquisition below is that client's warm reuse.
		const rootedServers = (
			await Promise.all(
				servers.map(async (server) => ({
					server,
					root: await this.clientRegistry.resolveServerRoot(server, filePath),
				})),
			)
		).filter(
			(entry): entry is { server: LSPServerInfo; root: string } =>
				entry.root !== undefined &&
				(!isOptInAuxiliaryServerId(entry.server.id) ||
					this.state.clients
						.get(`${entry.server.id}:${normalizeMapKey(entry.root)}`)
						?.isAlive() === true),
		);

		for (const { server, root } of rootedServers)
			if (isAuxiliary(server))
				auxiliaryRoots?.set(server.id, normalizeMapKey(root));

		let serverCountAttempted = 0;
		const acquisitions = new Map<string, Promise<SpawnedServer | undefined>>();
		const acquire = (server: LSPServerInfo) => {
			serverCountAttempted += 1;
			return this.clientRegistry.ensureClientForServer(
				filePath,
				server,
				resolvedRoots,
				undefined,
				(outcome) => {
					if (outcome === "trust-refused")
						trustRefusedServerIds?.add(server.id);
				},
			);
		};

		// Start complementary servers immediately. An alternate waits only for its
		// own preferred server, not for unrelated scanners, and starts if that server
		// declines. Registry order makes chained fallbacks deterministic.
		for (const { server } of rootedServers) {
			const preferred = server.fallbackFor
				? acquisitions.get(server.fallbackFor)
				: undefined;
			const acquisition = preferred
				? preferred.then((entry) =>
						entry === undefined ? acquire(server) : undefined,
					)
				: acquire(server);
			acquisitions.set(server.id, acquisition);
		}

		const results = await Promise.all(acquisitions.values());
		const clients = results.filter(
			(entry): entry is SpawnedServer => entry !== undefined,
		);
		return { clients, serverCountAttempted };
	}

	/**
	 * Spawn/get the AUXILIARY clients for a file (role:"auxiliary") restricted to
	 * the enabled set. These attach alongside the primary on the with-auxiliary
	 * diagnostics path (cross-cutting scanners like opengrep).
	 */
	async getAuxiliaryClientsForFile(
		filePath: string,
		enabledIds: ReadonlySet<string>,
		onOutcome?: (
			serverId: string,
			outcome: LSPClientAcquisitionOutcome,
		) => void,
		maxWaitMs?: number,
		signal?: AbortSignal,
		hook?: LedgerHookKey,
	): Promise<SpawnedServer[]> {
		if (this.checkDestroyed() || enabledIds.size === 0) return [];
		const servers = getServersForFileWithConfig(filePath).filter(
			(s) => isAuxiliary(s) && enabledIds.has(s.id),
		);
		if (servers.length === 0) return [];
		const rootMemo = new Map<string, Promise<string | undefined>>();
		const effectiveSignal = signal ?? getAmbientAbortSignal();
		const effectiveHook = hook ?? "tool_result_edit";
		const spawned = await Promise.all(
			servers.map(async (server) => {
				const acquisition = this.clientRegistry.ensureClientForServer(
					filePath,
					server,
					undefined,
					undefined,
					(reported) => onOutcome?.(server.id, reported),
					rootMemo,
				);
				if (!maxWaitMs || maxWaitMs <= 0) {
					return acquisition;
				}
				return bounded(acquisition, {
					ms: maxWaitMs,
					signal: effectiveSignal,
					hook: effectiveHook,
					label: `auxiliary-spawn:${server.id}`,
				});
			}),
		);
		return spawned.filter((entry): entry is SpawnedServer => Boolean(entry));
	}

	/**
	 * Get a warm LSP client for a file without spawning.
	 * Returns undefined if no matching client is already connected and alive.
	 */
	async getWarmClientForFile(
		filePath: string,
	): Promise<SpawnedServer | undefined> {
		if (this.checkDestroyed()) return undefined;
		const servers = this.serversWithLiveReaderRoots(filePath);
		// #1934: the (server, root) pairs that COULD have served this file and
		// were cold. A server with no resolvable root is not a pool miss — it
		// never had a slot to miss — so it stays out of this list.
		const missed: string[] = [];
		for (const server of servers) {
			const root = await this.clientRegistry.resolveServerRoot(
				server,
				filePath,
			);
			if (!root) continue;
			const key = `${server.id}:${normalizeMapKey(root)}`;
			const existing = this.state.clients.get(key);
			if (
				existing?.isAlive() &&
				this.clientRegistry.servesDocument(server, filePath, existing)
			) {
				return { client: existing, info: server };
			}
			missed.push(key);
		}
		// #1934: an empty `missed` means "this file has no language server here",
		// which is the normal answer for most reads and must not be logged as a
		// pool miss. Callers run per file in the cascade quiet window and on the
		// read-expansion path, so a raw record would be a per-file log storm:
		// the ledger counts every miss exactly and only the FIRST per candidate
		// set also writes the detailed record.
		if (missed.length > 0) {
			emitBounded(
				"lsp_warm_client_missing",
				missed.join(","),
				{
					filePath,
					durationMs: 0,
					metadata: {
						serverIds: missed.map((key) => key.slice(0, key.indexOf(":"))),
						roots: missed.map((key) => key.slice(key.indexOf(":") + 1)),
					},
				},
				{
					ledgerKind: "lsp-warm-client-missing",
					risingEdgePer: "identity",
					reason: `no warm client for ${missed.join(",")}`,
				},
			);
		}
		return undefined;
	}

	/**
	 * Read-only Gate-B readiness check for one auxiliary server/root. A connected
	 * process is not yet a diagnostic producer: only its first publication proves
	 * that this root's client can supersede an in-process fallback runner.
	 */
	async hasServerPublishedForFileRoot(
		serverId: string,
		filePath: string,
	): Promise<boolean> {
		if (this.checkDestroyed()) return false;
		for (const server of getServersForFileWithConfig(filePath)) {
			if (server.id !== serverId) continue;
			const root = await this.clientRegistry.resolveServerRoot(
				server,
				filePath,
			);
			if (!root) continue;
			const key = `${server.id}:${normalizeMapKey(root)}`;
			const client = this.state.clients.get(key);
			// #2324 F1: per-file grain. `diagnosticsVersion` is client-global —
			// any sibling path's publication bumps it, so it cannot answer "did
			// THIS server publish for THIS file?" (client.ts:339-341). A file
			// this server never touched would otherwise read as gated-open the
			// moment any other file on the same client got a publication.
			if (
				client?.isAlive() &&
				client.getDiagnosticsVersionForPath(filePath) > 0
			) {
				return true;
			}
		}
		return false;
	}

	/**
	 * #6644: a collecting touch that leaves a primary spawn in flight marks a
	 * late-answer pair for each such primary, so the first answer that arrives
	 * after the edit wait is collected instead of lost with the touch.
	 */
	private markInFlightPrimaries(
		filePath: string,
		resolvedPrimaryRoots: ReadonlyMap<string, string>,
		spawned: readonly SpawnedServer[],
		startedAt: number,
		options: LSPTouchFileOptions,
	): void {
		if (options.collectDiagnostics !== true) return;
		const ready = new Set(spawned.map((entry) => entry.info.id));
		const serverIds: string[] = [];
		const live: Array<{
			serverId: string;
			root: string;
			client: LSPClientInfo;
		}> = [];
		for (const [serverId, root] of resolvedPrimaryRoots) {
			if (ready.has(serverId)) continue;
			const key = `${serverId}:${root}`;
			const client = this.state.clients.get(key);
			if (client?.isAlive()) {
				serverIds.push(serverId);
				live.push({ serverId, root, client });
			} else if (this.clientRegistry.isKeyInFlight(key)) {
				serverIds.push(serverId);
			}
		}
		if (serverIds.length === 0) return;
		markPendingLatePrimaryCoverage(
			filePath,
			serverIds,
			startedAt,
			undefined,
			options.sessionId,
			undefined,
			undefined,
			undefined,
			{
				saved: options.saved === true,
				silent: options.silent === true,
			},
		);
		if (live.length === 0) return;
		const servers = getServersForFileWithConfig(filePath);
		for (const { serverId, root, client } of live) {
			const server = servers.find(
				(entry) => entry.id === serverId && !isAuxiliary(entry),
			);
			if (!server) continue;
			void this.openPendingPrimaryFile(
				`${serverId}:${root}`,
				client,
				server,
				filePath,
			);
		}
	}

	/** #6645: the primary pairs of this file and server still owed an answer. */
	private pendingPrimaryPairs(
		filePath: string,
		serverId: string,
	): ReturnType<typeof peekLatePrimaryPairsToSettle> {
		const fileKey = normalizeEphemeralMapKey(filePath);
		return peekLatePrimaryPairsToSettle().filter(
			(pair) =>
				pair.role === "primary" &&
				!hasDeliveredAnswer(pair) &&
				pendingPairGivenUpReason(pair) === undefined &&
				pair.serverId === serverId &&
				normalizeEphemeralMapKey(pair.filePath) === fileKey,
		);
	}

	/**
	 * #6645 r6/r8: the pairs a give-up outcome applies to: those that authorised
	 * this read, plus every pair owed now for the same file and server. Every
	 * caller has just checked the document is not open on the live server, so a
	 * previously served pair is owed again after a restart or crash.
	 */
	private latePrimaryGiveUpTargets(
		filePath: string,
		serverId: string,
		authorised: readonly PendingAuxCoverageEntry[] = [],
	): PendingAuxCoverageEntry[] {
		const targets = new Set<PendingAuxCoverageEntry>(authorised);
		for (const pair of this.pendingPrimaryPairs(filePath, serverId))
			targets.add(pair);
		return [...targets];
	}

	/**
	 * #6645 r4: mark a primary pair given up; turn end or settle records its
	 * gap and tells the agent. Pairs held by a drain or settle claim are marked
	 * on the snapshot as well as the stored entry.
	 */
	private endPrimaryPairsAsGap(
		pairs: readonly PendingAuxCoverageEntry[],
		reason: string,
	): void {
		for (const pair of pairs) giveUpPendingLatePrimaryPair(pair, reason);
	}

	/**
	 * #6653/#6676: the one owner for a late primary open's delivery to its
	 * leased client. The client's notify queue sends the text first and follows
	 * it with the save only when the server registered `textDocumentSync.save`;
	 * the pull is asked only when the server supports it and only after the text
	 * and any owed save were delivered. Resolves true only when this client
	 * received the text in its present lifetime and every owed save landed or
	 * was already satisfied, so a refusal, rejection, timeout, held save or a
	 * newer read superseding it leaves the pair owed for the next reconcile.
	 * #6676 r5: once the text landed on the live client, a later reconcile takes
	 * the save-only branch and never pushes the same text again for a held save;
	 * the client holding it owns its release, and a refused save is retried
	 * alone.
	 */
	private async deliverPendingPrimaryOpen(
		client: LSPClientInfo,
		server: LSPServerInfo,
		filePath: string,
		text: string,
		readStartedAt: number,
		readStamp: number,
		intent: { saved: boolean; silent: boolean },
	): Promise<boolean> {
		const contentHash = this.hashContent(text);
		const saveSatisfied = (outcome: string) =>
			outcome === "sent" || outcome === "satisfied";
		// #6676 r5: text landed and save owed are two facts. A save held for a
		// version-matched publication is the client's to release; pushing the
		// same text again moves the version and strands the held save.
		const textHeld =
			documentIsOpenOn(client, filePath) &&
			client.getSentContent?.(filePath)?.hash === contentHash &&
			client.hasNotifyInFlight?.(filePath) === false &&
			client.owesRecheck?.(filePath) !== true;
		let delivered: boolean;
		if (
			this.shouldSkipNotify(filePath, contentHash, server.id, client) ||
			textHeld
		) {
			// The server already holds these bytes: no content push, only the
			// save it registered (when owed) and the pull it supports.
			delivered = !this.checkDestroyed() && client.isAlive();
			if (
				delivered &&
				intent.saved &&
				client.getSaveOptions?.() !== undefined
			) {
				const saved = await withDeadline(
					client.notify.save!(filePath, true, text),
					{ ms: notifyWriteBudgetMs() },
				);
				if (!saveSatisfied(notifySaveOutcome(saved))) delivered = false;
			}
		} else {
			const sent = await withDeadline(
				client.notify.open(
					filePath,
					text,
					lspLanguageIdForFile(filePath),
					undefined,
					intent.silent,
					intent.saved,
					readStamp,
				),
				{ ms: notifyWriteBudgetMs() },
			);
			delivered =
				notifyContentDelivered(sent) &&
				!this.checkDestroyed() &&
				client.isAlive();
			if (
				delivered &&
				intent.saved &&
				client.getSaveOptions?.() !== undefined
			) {
				if (!saveSatisfied(notifySaveOutcome(sent))) delivered = false;
			}
		}
		this.recordFullyCoveredSync(
			filePath,
			text,
			[{ client, info: server }],
			delivered,
			readStartedAt,
		);
		if (
			delivered &&
			client.getWorkspaceDiagnosticsSupport().mode === "pull" &&
			!this.checkDestroyed() &&
			client.isAlive()
		) {
			await client.waitForDiagnostics(filePath, undefined, {
				pullOnly: true,
				abortSignal: this.shutdownController.signal,
			});
		}
		return delivered;
	}

	/**
	 * #6645 r3: the one idempotent reconcile: open an owed, unopened file on a
	 * live primary, reading current disk bytes, checking the sync limits,
	 * recording full coverage and pulling once for a pull server. With no
	 * `filePath` it takes every owed file of the ready server; `ready` carries
	 * the spawn's key, client and server directly.
	 */
	private async openPendingPrimaryFile(
		key: string,
		client: LSPClientInfo,
		server: LSPServerInfo,
		filePath: string,
	): Promise<void> {
		try {
			if (this.checkDestroyed() || !client.isAlive()) return;
			const initialPairs = this.pendingPrimaryPairs(filePath, server.id);
			if (initialPairs.length === 0) return;
			// #6653: an open document another session opened read-only is an edit
			// still owed its saved text, save notice and answer. A served pair
			// means another touch already routed this open document, so this one
			// leaves it to that send.
			const openRoutedElsewhere = () =>
				documentIsOpenOn(client, filePath) &&
				this.pendingPrimaryPairs(filePath, server.id).some((pair) =>
					pendingPairServed(pair),
				);
			if (openRoutedElsewhere()) return;
			const root = await this.clientRegistry.resolveServerRoot(
				server,
				filePath,
			);
			if (!root) return;
			if (
				`${server.id}:${normalizeMapKey(root)}` !== key ||
				normalizeMapKey(client.root) !== normalizeMapKey(root)
			)
				return;
			if (this.checkDestroyed() || !client.isAlive() || openRoutedElsewhere())
				return;
			// #5957: the launch is known only now, so a server may turn out not to
			// serve this document (plugin-less TypeScript and Vue).
			if (!this.clientRegistry.servesDocument(server, filePath, client)) {
				this.endPrimaryPairsAsGap(
					this.latePrimaryGiveUpTargets(filePath, server.id, initialPairs),
					"late-primary-document-declined",
				);
				return;
			}
			const leaseKey = await this.clientRegistry.acquireClientLease(
				{ client, info: server },
				filePath,
			);
			if (!leaseKey) return;
			try {
				if (this.checkDestroyed() || !client.isAlive() || openRoutedElsewhere())
					return;
				// Pairs owed when the read starts, kept for the give-up targets even
				// if a drain empties the store before the read returns.
				const readPairs = this.pendingPrimaryPairs(filePath, server.id);
				const readStartedAt = Date.now();
				const readStamp = performance.now();
				const read = await readBoundedFileAsync(filePath, { ownRecord: true });
				if (this.checkDestroyed() || !client.isAlive() || openRoutedElsewhere())
					return;
				const giveUp = (reason: string) =>
					this.endPrimaryPairsAsGap(
						this.latePrimaryGiveUpTargets(filePath, server.id, [
							...initialPairs,
							...readPairs,
						]),
						reason,
					);
				if (read.kind === "too-large") {
					giveUp("late-primary-sync-limit");
					return;
				}
				if (read.kind !== "ok") {
					if (read.kind !== "missing") {
						incrementDegradationCount({
							kind: "lsp-late-primary-open",
							subject: `${server.id}:${normalizeMapKey(filePath)}`,
							reason: `late primary document read ${read.kind}: ${read.error instanceof Error ? read.error.message : String(read.error)}`,
						});
					}
					return;
				}
				if (exceedsLspSyncLimits(read.text).tooLarge) {
					giveUp("late-primary-sync-limit");
					return;
				}
				// #6645 r6: everything this send does uses the pairs owed now, in
				// one synchronous turn from the read result to notify.open. A newer
				// touch or a re-arm clone supplies its own merged intent; drained or
				// consumed pairs send nothing here (an existing reconcile covers a
				// re-armed drain).
				const owedNow = this.pendingPrimaryPairs(filePath, server.id);
				if (owedNow.length === 0) return;
				const { saved, silent } = owedOpenIntent(owedNow);
				const delivered = await this.deliverPendingPrimaryOpen(
					client,
					server,
					filePath,
					read.text,
					readStartedAt,
					readStamp,
					{ saved, silent },
				);
				if (delivered) markPendingLatePrimaryServed(owedNow);
				return;
			} finally {
				this.clientRegistry.releaseClientLease(leaseKey, server);
			}
		} catch (cause) {
			incrementDegradationCount({
				kind: "lsp-late-primary-open",
				subject: `${server.id}:${normalizeMapKey(filePath)}`,
				reason: `late primary open failed: ${cause instanceof Error ? cause.message : String(cause)}`,
			});
		}
	}

	async reconcilePendingPrimaryOpen(
		filePath: string | undefined,
		serverId: string,
		ready?: { key: string; client: LSPClientInfo; server: LSPServerInfo },
	): Promise<void> {
		if (this.checkDestroyed()) return;
		if (ready && isAuxiliary(ready.server)) return;
		const pairs =
			filePath === undefined
				? peekLatePrimaryPairsToSettle().filter(
						(pair) =>
							pair.role === "primary" &&
							pair.serverId === serverId &&
							!hasDeliveredAnswer(pair) &&
							pendingPairGivenUpReason(pair) === undefined,
					)
				: this.pendingPrimaryPairs(filePath, serverId);
		if (pairs.length === 0) return;
		const paths = new Map<string, string>();
		for (const pair of pairs)
			paths.set(normalizeEphemeralMapKey(pair.filePath), pair.filePath);
		for (const path of paths.values()) {
			try {
				let key = ready?.key;
				let client = ready?.client;
				let server = ready?.server;
				if (!key || !client || !server) {
					server = getServersForFileWithConfig(path).find(
						(entry) => entry.id === serverId && !isAuxiliary(entry),
					);
					if (!server) continue;
					const root = await this.clientRegistry.resolveServerRoot(
						server,
						path,
					);
					if (!root) continue;
					key = `${serverId}:${normalizeMapKey(root)}`;
					client = this.state.clients.get(key);
					if (!client?.isAlive()) continue;
				}
				await this.openPendingPrimaryFile(key, client, server, path);
			} catch (cause) {
				incrementDegradationCount({
					kind: "lsp-late-primary-open",
					subject: `${serverId}:${normalizeMapKey(path)}`,
					reason: `late primary reconcile failed: ${cause instanceof Error ? cause.message : String(cause)}`,
				});
			}
		}
	}

	/**
	 * #2001/#2002 collect-later: read-only cached-diagnostics probe for the
	 * turn-end late-auxiliary delivery (`clients/runtime-turn.ts`). Like
	 * the Gate-B readiness check, this NEVER creates or warms a client — it only
	 * resolves each requested server's root and reads the already-connected
	 * client's cached diagnostics for `filePath`. Servers with no live client
	 * are absent unless notify-stall teardown marked that generation as
	 * replaceable; that status carries the demotion timestamp so turn-end late
	 * coverage can correlate each pair to the removed generation. A live
	 * client is present even when its per-file cache entry is empty; its
	 * timestamp distinguishes a published clean result from no publication.
	 */
	async readCachedDiagnosticsForServers(
		filePath: string,
		serverIds: ReadonlySet<string>,
	): Promise<
		Map<
			string,
			{
				diags: import("./client.js").LSPDiagnostic[];
				publishedAt?: number;
				/** CR Jh: the entry was answered while deferred-check progress was active. */
				progressActive?: boolean;
				/** #6094 r13 (Db3): a newer publish waits in the client's quiet window. */
				publishPending?: boolean;
				/** #6506: the scan ended with nothing to say. */
				notCovered?: boolean;
				/** #6230: an ambiguous version-less burst has no owed sends left,
				 *  so one fresh send of the latest content is owed. */
				answerRecoveryOwed: boolean;
				unattributed?: boolean;
				/** #6417: the hash of the bytes the answer is proven to be about. */
				aboutHash?: string | undefined;
				/** #6417: {@link confirmCachedAnswer} can prove it. */
				confirmable?: boolean;
				/** #6162: {@link confirmCachedAnswer} can request the answer,
				 *  about the held bytes with this hash. */
				requestableHash?: string | undefined;
				/** #6162: {@link LSPClientInfo.getAnswerSerial}. */
				answerSerial?: number | undefined;
				/** #6369: when the content the server holds was sent; absent while
				 *  a send is queued or running, or with no record. */
				sentAtMs?: number | undefined;
				/** #6094: false until the server first published, answered a pull or
				 *  reported progress. */
				hasSpoken?: boolean;
				/** The client was removed by notify-stall teardown and may be replaced. */
				notifyStallDemoted?: boolean;
				/** When the demoted client generation was removed. */
				demotedAt?: number;
			}
		>
	> {
		const out = new Map<
			string,
			{
				diags: import("./client.js").LSPDiagnostic[];
				publishedAt?: number;
				progressActive?: boolean;
				publishPending?: boolean;
				notCovered?: boolean;
				answerRecoveryOwed: boolean;
				unattributed?: boolean;
				aboutHash?: string | undefined;
				confirmable?: boolean;
				requestableHash?: string | undefined;
				answerSerial?: number | undefined;
				sentAtMs?: number | undefined;
				hasSpoken?: boolean;
				notifyStallDemoted?: boolean;
				demotedAt?: number;
			}
		>();
		if (this.checkDestroyed() || serverIds.size === 0) return out;
		for (const server of getServersForFileWithConfig(filePath)) {
			if (!serverIds.has(server.id) || out.has(server.id)) continue;
			// The one client that holds the document is the one that was sent it.
			// Resolving the root reads the disk for each file, on every pass (#6094).
			let key = this.clientHolding(filePath, server.id)?.[0];
			if (key === undefined) {
				const root = await this.clientRegistry.resolveServerRoot(
					server,
					filePath,
				);
				if (!root) continue;
				key = `${server.id}:${normalizeMapKey(root)}`;
			}
			const client = this.state.clients.get(key);
			if (!client?.isAlive()) {
				const demotedAt = this.notifyPacer.stallDemotedAt(key);
				if (demotedAt !== undefined) {
					out.set(server.id, {
						diags: [],
						answerRecoveryOwed: false,
						notifyStallDemoted: true,
						demotedAt,
					});
				} else if (
					!isAuxiliary(server) &&
					this.clientRegistry.isKeyInFlight(key)
				) {
					// #6644: still starting; the ready hook opens the file on it.
					out.set(server.id, {
						diags: [],
						answerRecoveryOwed: false,
						hasSpoken: false,
					});
				}
				continue;
			}
			// A replacement is live again. The old generation's marker no longer
			// describes this client and must not make a later absence look transient.
			this.notifyPacer.clearStallDemotion(key);
			// #6644: deleted before its primary was up, so nothing opens it there.
			if (
				!isAuxiliary(server) &&
				!documentIsOpenOn(client, filePath) &&
				isGone(filePath)
			)
				continue;
			const path = normalizeMapKey(filePath);
			const entry = client.getAllDiagnostics(path).get(path);
			// #6041: a publication the client could not attribute may be an
			// earlier send's answer, so it is no answer for the marked bytes: the
			// pair reads as still waiting (#6060 review F9).
			const backlog = client.getAnswerBacklogForPath?.(filePath);
			const sent = client.hasNotifyInFlight?.(filePath)
				? undefined
				: client.getSentContent?.(filePath);
			// #6417: the server named the bytes (a version, a pull), or it left no
			// send unanswered. tsserver publishes its syntax verdict before its
			// semantic one and names neither, so a count proves nothing there.
			const namedHash = client.getDiagnosticBinding?.(filePath)?.contentHash;
			// #6597: so under any id, unless it replied to the ask with nothing. The
			// id stays for a typescript-language-server without the command: it
			// publishes in the same order, and nothing can confirm it.
			const confirmable =
				namedHash === undefined &&
				repliedNullToAsk.get(client) !== true &&
				(server.id === "typescript" ||
					canAskTsserver(
						client.getAdvertisedCommands?.(),
						client.getLaunchVariant?.(),
					));
			// #6549: a server that can be asked settles an unattributed answer by
			// the ask, so its reader has to see there is one to ask about.
			const unattributed = backlog?.unattributed === true && !confirmable;
			out.set(server.id, {
				diags: unattributed ? [] : (entry?.diags ?? []),
				publishedAt: unattributed
					? undefined
					: (entry?.ts ?? (confirmable ? backlog?.unattributedAt : undefined)),
				// CR: an empty entry under active progress is the provisional
				// native pull, not the deferred check's completion.
				progressActive: client.hasActiveProgress?.() === true,
				// #6094 r13 (Db3): the stored answer is about to be replaced. Only
				// under progress: that server's stored empty answer is the pull from
				// before its check.
				publishPending:
					getStrategy(server.id, client.getLaunchVariant?.())
						.workDoneProgress === true &&
					client.hasPendingPublication?.(filePath) === true,
				...(client.isNotCovered?.(filePath) && { notCovered: true }),
				// #6230: the verdict is derived once by answerBacklogForPath;
				// this read only carries it to the drain.
				answerRecoveryOwed: backlog?.recoveryOwed === true,
				unattributed,
				...(confirmable && { confirmable }),
				// #6162: by negotiated capability, never by server id.
				...(client.getWorkspaceDiagnosticsSupport?.().mode === "pull" && {
					requestableHash: sent?.hash,
					answerSerial: client.getAnswerSerial?.(filePath),
				}),
				aboutHash:
					backlog?.currentAnswer !== true || confirmable
						? undefined
						: (namedHash ?? (backlog.owedSends === 0 ? sent?.hash : undefined)),
				sentAtMs: sent?.sentAtMs,
				hasSpoken: client.hasSpoken?.(),
			});
		}
		return out;
	}

	/** The one live client of a server that holds the document open. */
	private clientHolding(
		filePath: string,
		serverId: string,
	): [string, LSPClientInfo] | undefined {
		const holding = [...this.state.clients].filter(
			([, held]) =>
				held.serverId === serverId &&
				held.isAlive() &&
				documentIsOpenOn(held, filePath),
		);
		return holding.length === 1 ? holding[0] : undefined;
	}

	getDocumentUri(filePath: string): string | undefined {
		for (const server of getServersForFileWithConfig(filePath)) {
			if (isAuxiliary(server)) continue;
			const held = this.clientHolding(filePath, server.id)?.[1];
			const uri = held?.getDocumentUri?.(filePath);
			if (uri !== undefined) return uri;
		}
		return undefined;
	}

	/**
	 * Ask the client that holds the document for its server's verdict on the
	 * bytes it holds. Never spawns, never sends the document, and asks nothing
	 * while a send is queued or running.
	 *
	 * #6162: a server with document pull gets one `textDocument/diagnostic`.
	 * The answer is stored by the client's own pull path, so the caller reads it
	 * from the cache; `"requested"` says a request went out.
	 *
	 * #6417: otherwise tsserver is asked, where its publication names neither the
	 * bytes nor what was checked, and its findings are returned. `undefined`
	 * when it did not answer, or when the text it holds may have changed around
	 * the ask. The caller compares `aboutHash` with the disk after this returns,
	 * so a file that changed meanwhile keeps its rows.
	 */
	async confirmCachedAnswer(
		filePath: string,
		serverId: string,
		deadlineAt: number,
		abortSignal?: AbortSignal,
	): Promise<
		| {
				diags: import("./client.js").LSPDiagnostic[];
				aboutHash: string;
		  }
		| "requested"
		| undefined
	> {
		if (this.checkDestroyed()) return undefined;
		const client = this.clientHolding(filePath, serverId)?.[1];
		const aboutHash = heldSendOn(client, filePath)?.hash;
		if (!client || aboutHash === undefined) return undefined;
		if (client.getWorkspaceDiagnosticsSupport?.().mode === "pull") {
			const sent = await client.requestDocumentPull?.(
				filePath,
				deadlineAt - Date.now(),
				abortSignal,
			);
			return sent ? "requested" : undefined;
		}
		const diags = await attemptTsserverSyncDiagnostics(
			filePath,
			tsserverSyncChannel(client, deadlineAt, abortSignal),
			aboutHash,
		);
		return diags && { diags, aboutHash };
	}

	/**
	 * #6230: one fresh send of the latest content after an ambiguous
	 * version-less burst's answer debt reached zero. The client's ordinary
	 * notify seam sends the bytes and clears the ambiguous mark because a send
	 * with zero prior debt restarts pairing; the answer debtor self-caps the
	 * recovery at one outstanding send. Read-only readers never call this.
	 */
	async recoverUnattributedAnswer(
		filePath: string,
		serverId: string,
		content: string,
		readStamp: number,
	): Promise<boolean> {
		if (this.checkDestroyed()) return false;
		for (const server of getServersForFileWithConfig(filePath)) {
			if (server.id !== serverId) continue;
			const root = await this.clientRegistry.resolveServerRoot(
				server,
				filePath,
			);
			if (!root) return false;
			const key = `${server.id}:${normalizeMapKey(root)}`;
			const client = this.state.clients.get(key);
			if (!client?.isAlive()) return false;
			const result = await client.notify.open(
				filePath,
				content,
				lspLanguageIdForFile(filePath),
				false,
				true,
				true,
				readStamp,
			);
			const sent =
				result === true ||
				(typeof result === "object" &&
					result !== null &&
					notifyContentDelivered(result));
			logLatency({
				type: "phase",
				phase: "lsp_aux_pair_recovery",
				filePath,
				durationMs: 0,
				metadata: { serverId: server.id, sent },
			});
			return sent;
		}
		return false;
	}

	/**
	 * #1668: deliver a `workspace/didChangeWatchedFiles` event for a disk
	 * change the client did not author through open-document sync — a bash
	 * write/delete, or any other external change. `type` is the LSP
	 * `FileChangeType` (1 Created, 2 Changed, 3 Deleted).
	 *
	 * Only reaches ALREADY-ACTIVE clients for this file's servers — a server
	 * that hasn't been spawned yet has no stale cache to correct, so this
	 * never spawns one just to deliver the notification. Each affected
	 * client enqueues into its own #271 debounced queue, so a burst of
	 * external changes still coalesces into one notification per server.
	 */
	async notifyExternalFileChange(
		filePath: string,
		type: number,
	): Promise<void> {
		if (this.checkDestroyed()) return;
		if (type !== FILE_DELETED && this.takeReturned(filePath) === "returned") {
			this.deliverReturnedPaths([filePath]);
			return;
		}
		for (const server of this.serversWithLiveReaderRoots(filePath)) {
			const root = await this.clientRegistry.resolveServerRoot(
				server,
				filePath,
			);
			if (!root) continue;
			this.notifyLiveClientsForServer(
				server.id,
				filePath,
				type,
				`${server.id}:${normalizeMapKey(root)}`,
				true,
			);
		}
		this.tellWatchers(filePath, type);
		// #4535: this event is the one its servers get, so the next look has
		// nothing left to send.
		if (type === FILE_DELETED) {
			this.refuseAnswersOver([filePath], Date.now());
			this.noteUnheldSent(filePath);
		}
	}

	/**
	 * #4535: refuse every stored answer of the servers that may have read one of
	 * `filePaths`. Its importers are not known, so the whole root is named, once
	 * per client however many files went (#6541).
	 */
	private refuseAnswersOver(filePaths: readonly string[], at: number): void {
		const roots = new Set<string>();
		for (const filePath of filePaths)
			for (const { root } of this.liveClientsOf(
				getServersForFileWithConfig(filePath),
				filePath,
			))
				if (!roots.has(root) && isUnderDir(filePath, root)) roots.add(root);
		for (const root of roots) noteWorkspaceFilesChangedOnDisk(root, [root], at);
	}

	/**
	 * Tell the live servers that `filePaths` are gone, now: each open document
	 * is closed there (#6538) and the stored answers that may have read one are
	 * refused. One notification per client for a folder of any size, and no root
	 * walk per file: that walk made a folder of 5,000 files cost 63 s (#6541).
	 */
	sendDeletedFiles(filePaths: readonly string[]): void {
		if (this.checkDestroyed() || filePaths.length === 0) return;
		this.refuseAnswersOver(filePaths, Date.now());
		this.notifyOutOfBandFileChanges(
			filePaths.map((filePath) => ({ filePath, type: FILE_DELETED })),
		);
	}

	/**
	 * #4535: tell the live servers of each open document under `root` whose file
	 * is gone from disk, which closes it there (#6538). An open document wins
	 * over the disk, so a server that watches the disk itself needs this too. A
	 * document with a send or a close still on its way waits for the next look.
	 */
	sendGoneDocuments(root: string): void {
		const at = Date.now();
		const gone = new Set<string>();
		for (const { client } of this.activeClientsForCwd(root))
			for (const filePath of client.openDocumentPaths?.() ?? [])
				if (!client.hasNotifyInFlight?.(filePath) && isGone(filePath))
					gone.add(filePath);
		if (gone.size === 0) return;
		this.sendDeletedFiles([...gone]);
		logLatency({
			type: "phase",
			phase: "lsp_unheld_dependency_changed",
			filePath: root,
			durationMs: Date.now() - at,
			result: `changed:${gone.size}`,
			metadata: {
				root,
				changed: gone.size,
				deleted: gone.size,
				open: true,
				paths: [...gone].slice(0, 5),
			},
		});
	}

	/**
	 * #4476: deliver changes pi-lens found on disk by looking (a declaration
	 * file created, edited or deleted outside it) to every live client of the
	 * files' servers, as exact-URI watched-files events, and send them now
	 * rather than after the debounce window: the look runs right before the
	 * next check. A server that registered client watchers (TypeScript 7's
	 * native server registers `<root>/**\/*`) re-reads a closed file only on
	 * such an event. Never spawns.
	 */
	notifyOutOfBandFileChanges(
		changes: ReadonlyArray<{ filePath: string; type: number }>,
	): void {
		if (this.checkDestroyed() || changes.length === 0) return;
		const at = Date.now();
		const returned: string[] = [];
		for (const { filePath, type } of changes) {
			if (type !== FILE_DELETED) {
				const outcome = this.takeReturned(filePath);
				if (outcome === "returned") {
					returned.push(filePath);
					continue;
				}
				if (outcome === "unreadable") continue;
			}
			for (const serverId of this.servingServerIds(filePath))
				this.notifyLiveClientsForServer(serverId, filePath, type, "", true);
			this.tellWatchers(filePath, type);
			this.noteUnheldSent(filePath);
		}
		if (returned.length > 0) this.deliverReturnedPaths(returned, at);
		for (const client of this.state.clients.values())
			if (client.isAlive()) client.notify.flushWatched?.();
	}

	/**
	 * #6660: record a path's present stat in {@link unheldStamps}. Answers
	 * whether the record was {@link GONE_STAMP}: that caller delivers the
	 * return once directly, without reading the appearance cache or any
	 * client's announced memory.
	 */
	private noteUnheldPresent(key: string, stamp: ContentStamp): boolean {
		const reappeared = this.unheldStamps.get(key) === GONE_STAMP;
		this.unheldStamps.set(key, stamp);
		return reappeared;
	}

	/**
	 * #6660: a path recorded {@link GONE_STAMP} whose stat now answers delivers
	 * it once as returned. A path that cannot be statted (EACCES, EIO, ELOOP)
	 * keeps GONE_STAMP for the next look. `unreadable` lets
	 * {@link notifyOutOfBandFileChanges} skip that hole while the other callers
	 * continue their normal flow.
	 */
	private takeReturned(filePath: string): "returned" | "unreadable" | "none" {
		const key = normalizeMapKey(filePath);
		if (this.unheldStamps.get(key) !== GONE_STAMP) return "none";
		let stat: nodeFs.Stats | undefined;
		try {
			stat = nodeFs.statSync(filePath, { throwIfNoEntry: false });
		} catch {
			// none: an unstattable path keeps GONE_STAMP for the next look.
			return "unreadable";
		}
		if (!stat) return "none";
		this.noteUnheldPresent(key, {
			size: stat.size,
			mtimeMs: stat.mtimeMs,
		});
		return "returned";
	}

	/**
	 * #6660: send one watched-files return event per live client for paths
	 * whose {@link unheldStamps} record just left {@link GONE_STAMP}. Each
	 * client clears its old announced mark and queues Created (or Changed for
	 * a watcher that does not accept Create). Also records the disk change for
	 * every live root and the phase row a changed path records.
	 */
	private deliverReturnedPaths(
		filePaths: readonly string[],
		at = Date.now(),
	): Set<LSPClientInfo> {
		const delivered = new Set<LSPClientInfo>();
		const unique = new Map<string, string>();
		for (const filePath of filePaths) {
			const key = normalizeMapKey(filePath);
			if (!unique.has(key)) unique.set(key, filePath);
		}
		const paths = [...unique.values()];
		const byClient = new Map<LSPClientInfo, string[]>();
		const byRoot = new Map<string, string[]>();
		for (const filePath of paths) {
			const key = normalizeMapKey(filePath);
			const serving = this.servingServerIds(filePath);
			for (const [clientKey, client] of this.state.clients) {
				if (!client.isAlive()) continue;
				if (!this.clientIsToldOfAppeared(clientKey, client, filePath, serving))
					continue;
				const roots = byRoot.get(client.root) ?? [];
				roots.push(key);
				byRoot.set(client.root, roots);
				const list = byClient.get(client) ?? [];
				list.push(outsideSpellingFor(client, filePath).filePath);
				byClient.set(client, list);
			}
		}
		for (const [root, keys] of byRoot)
			noteWorkspaceFilesChangedOnDisk(root, keys, at);
		for (const [client, clientPaths] of byClient) {
			delivered.add(client);
			client.notify.announceReturned(clientPaths);
		}
		logLatency({
			type: "phase",
			phase: "lsp_unheld_dependency_changed",
			filePath: paths[0] ?? "",
			durationMs: Date.now() - at,
			result: `changed:${paths.length}`,
			metadata: {
				changed: paths.length,
				paths: paths.slice(0, 5),
			},
		});
		return delivered;
	}

	private stampGone(key: string): void {
		this.unheldStamps.set(key, GONE_STAMP);
		// A Rust module is a file or a folder.
		if (![".rs", ""].includes(path.extname(key).toLowerCase())) return;
		const [oldest] = this.goneRustModules.keys();
		if (
			oldest !== undefined &&
			!this.goneRustModules.has(key) &&
			this.goneRustModules.size >= LSPService.MAX_GONE_RUST_MODULES
		) {
			const known = this.forgottenRustModules ?? path.dirname(oldest);
			const parts = oldest.split("/");
			const from = known.split("/").findIndex((part, i) => part !== parts[i]);
			this.forgottenRustModules =
				from === -1 ? known : parts.slice(0, from).join("/");
		}
		this.goneRustModules.set(key, true);
	}

	/**
	 * #6541: the primaries of `spawned` whose empty answer for a Rust file
	 * leaves out what follows from a deleted module (`missing-modules.ts`).
	 */
	private async primariesSilentOnMissingModule(
		filePath: string,
		spawned: readonly SpawnedServer[],
	): Promise<{ ids: string[]; path?: string }> {
		if (this.goneRustModules.size === 0 || !isFileKind(filePath, "rust"))
			return { ids: [] };
		// Loaded when a Rust file is judged: it brings the tree-sitter runtime.
		const { findMissingRustModule, goneUnder } =
			await import("./missing-modules.js");
		const silent: { ids: string[]; path?: string } = { ids: [] };
		for (const { client, info } of spawned) {
			if (isAuxiliary(info)) continue;
			if ((client.getDiagnostics?.(filePath)?.length ?? 0) > 0) continue;
			const root = normalizeMapKey(client.root);
			const forgotten = this.forgottenRustModules;
			// A module this service no longer remembers may still be declared.
			const missing =
				(await findMissingRustModule(
					goneUnder(this.goneRustModules.keys(), client.root),
				)) ??
				(forgotten !== undefined &&
				(forgotten === "" || rootsOverlap(forgotten, root))
					? forgotten
					: undefined);
			if (missing === undefined) continue;
			silent.ids.push(info.id);
			silent.path = path.relative(root, missing) || ".";
		}
		return silent;
	}

	/**
	 * #4532 gap 13: an event sent for `filePath` brought its live servers' view
	 * up to date, so its {@link unheldStamps} record moves to the stat now (the
	 * bytes hash is kept when the stat is the one already recorded), becomes
	 * {@link GONE_STAMP} for a path that is gone, or is dropped for one that
	 * cannot be statted. Without this, a sender that announces after it notifies
	 * (#4742's head-move phase) had each path sent twice.
	 */
	private noteUnheldSent(filePath: string): void {
		const key = normalizeMapKey(filePath);
		let stat: nodeFs.Stats | undefined;
		try {
			stat = nodeFs.statSync(filePath, { throwIfNoEntry: false });
		} catch {
			// none: an unstattable path drops its record, and its next sighting
			// takes the first-sighting rule, which errs toward sending.
			this.unheldStamps.delete(key);
			return;
		}
		if (stat === undefined) {
			this.stampGone(key);
			return;
		}
		const seen = this.unheldStamps.get(key);
		if (seen?.size === stat.size && seen.mtimeMs === stat.mtimeMs) return;
		this.noteUnheldPresent(key, {
			size: stat.size,
			mtimeMs: stat.mtimeMs,
		});
	}

	/**
	 * #4476: restart the live primary clients whose root overlaps `root` after
	 * a dependency install there (see `ClientRegistry.restartPrimaryClientsUnder`).
	 * Answers how many.
	 */
	async restartPrimaryClientsUnder(root: string): Promise<number> {
		if (this.checkDestroyed()) return 0;
		return (await this.clientRegistry.restartPrimaryClientsUnder(root)).length;
	}

	/**
	 * #4532: the roots of the live PRIMARY clients, each with the epoch ms its
	 * earliest live client at that root spawned. The `tool_result` install look
	 * runs at each of these roots as well as the session's cwd, so an install in
	 * a LINKED WORKTREE restarts that worktree's server; before this, the look
	 * only ever ran at the session cwd, and a worktree install reached no server
	 * for 14 minutes (issue #4532 gap 7). Read-only: spawns nothing.
	 */
	livePrimaryClientRoots(): Array<{ root: string; spawnedAt: number }> {
		if (this.checkDestroyed()) return [];
		return this.clientRegistry.livePrimaryClientRoots();
	}

	/** #4535: the clients a watched-files event sent now can reach. */
	liveClients(): readonly object[] {
		return [...this.state.clients.values()].filter((client) =>
			client.isAlive(),
		);
	}

	/**
	 * #4320: before a batch serves any cached answer, tell every live client the
	 * batch's files that are new to its server and not yet announced to it, and
	 * send each client's waiting Created now (`notify.announceCreated`). Without
	 * this, an importer listed before its new module, or any file of a
	 * workspace sweep (which looks every file up before it touches any), is
	 * answered from cache, or by a server that has not heard of the module yet.
	 * Each client decides which entries are new to it (`watchedTypeForExisting`).
	 *
	 * #4532 gap 13: `importTargets`, the files the caller's targets import
	 * directly (`importTargetsToAnnounce`), are announced too, and first each
	 * one whose bytes moved since its servers last saw them goes out as Changed
	 * (`sendUnheldChanges`), so a module changed outside pi is re-read before
	 * the importer's answer. Only import targets are checked: a sweep's own
	 * file list (up to 5000) would churn the check's record (#4926 review F2).
	 */
	announceCreatedFiles(
		filePaths: readonly string[],
		importTargets: readonly string[] = [],
	): void {
		if (this.checkDestroyed()) return;
		const at = Date.now();
		const returned = new Map<string, string>();
		this.sendUnheldChanges(importTargets, returned);
		const present: Array<{
			filePath: string;
			stat: nodeFs.Stats;
			serving: ReadonlySet<string>;
		}> = [];
		for (const filePath of [...filePaths, ...importTargets]) {
			let stat: nodeFs.Stats;
			try {
				stat = nodeFs.statSync(filePath);
			} catch {
				continue; // absent: its open announces Created
			}
			const key = normalizeMapKey(filePath);
			if (this.unheldStamps.get(key) === GONE_STAMP) {
				this.noteUnheldPresent(key, {
					size: stat.size,
					mtimeMs: stat.mtimeMs,
				});
				returned.set(key, filePath);
				continue;
			}
			present.push({
				filePath,
				stat,
				serving: new Set(
					getServersForFileWithConfig(filePath).map((server) => server.id),
				),
			});
		}
		if (returned.size > 0)
			this.deliverReturnedPaths([...returned.values()], at);
		for (const [key, client] of this.state.clients) {
			if (!client.isAlive()) continue;
			const entries = present.flatMap((entry) => {
				const { filePath, serving } = entry;
				if (!this.clientIsToldOfAppeared(key, client, filePath, serving))
					return [];
				// A watcher that takes no Created hears of a born file as Changed.
				return this.clientIsTold(key, client, filePath, serving, FILE_CREATED)
					? [entry]
					: [{ ...entry, bornAs: FILE_CHANGED }];
			});
			// Called with no entries too: the client still sends a waiting Created.
			client.notify.announceCreated(entries);
		}
	}

	/**
	 * #4532 gap 13: send Changed, now, for each of `filePaths` that no live
	 * client holds open and whose bytes moved since its live servers last saw
	 * them ({@link unheldBytesMoved}), before the caller's read. Each such path
	 * is also noted as changed on disk under the root of every live client of
	 * its servers, the record #4476 writes for a change seen on disk: a cached
	 * answer whose dependency scope holds the path is refused, and a touch
	 * debounced before the change pushes again, except on a client whose last
	 * push of the path carried a save (#4535, see `shouldSkipNotify`).
	 */
	private sendUnheldChanges(
		filePaths: readonly string[],
		returned: Map<string, string>,
	): void {
		const changed: Array<{ filePath: string; type: number }> = [];
		const at = Date.now();
		for (const filePath of filePaths) {
			let stat: nodeFs.Stats;
			try {
				stat = nodeFs.statSync(filePath);
			} catch {
				// none: an absent path has no bytes to compare, and a module
				// deleted outside pi is an accepted residual of #4532 gap 13.
				continue;
			}
			const servers = getServersForFileWithConfig(filePath);
			const outcome = this.unheldBytesMoved(filePath, stat, servers);
			if (outcome === "none") continue;
			const key = normalizeMapKey(filePath);
			if (outcome === "returned") {
				returned.set(key, filePath);
				continue;
			}
			changed.push({ filePath, type: FILE_CHANGED });
			for (const client of this.liveClientsOf(servers, filePath))
				noteWorkspaceFilesChangedOnDisk(client.root, [key], at);
		}
		if (changed.length === 0) return;
		this.notifyOutOfBandFileChanges(changed);
		logLatency({
			type: "phase",
			phase: "lsp_unheld_dependency_changed",
			filePath: changed[0]?.filePath ?? "",
			durationMs: Date.now() - at,
			result: `changed:${changed.length}`,
			metadata: {
				changed: changed.length,
				paths: changed.slice(0, 5).map((change) => change.filePath),
			},
		});
	}

	/**
	 * #4532 gap 13: whether `filePath`, which no live client holds open, has
	 * bytes a live server of its may not have read. A server keeps the bytes of
	 * a closed module it read for an importer and re-reads them only when a
	 * watched-files event names the file (pyright 1.1.414, measured), so a
	 * module changed outside pi left its importer's answer stale for the
	 * server's life, on the first call and every call after it.
	 *
	 * The record ({@link unheldStamps}) is the content stamp the path had when
	 * this service last brought its live servers' view up to date. An equal
	 * stat is unchanged; a moved stat is read and compared by its bytes, so a
	 * rewrite of the same bytes sends nothing. A path seen for the first time
	 * has no record to compare, so its bytes take the client-start rule a
	 * birth takes ({@link watchedTypeForOpen}, #4320): bytes written at or
	 * after a live server of the path started (less the margin) may be newer
	 * than the bytes that server read, and older ones are what it read. A path every
	 * live client holds is skipped: the open-document sync keeps those views
	 * current. One that some client reads closed is compared and sent, and a
	 * holder's copy of the event is redundant, since its open document wins.
	 */
	private unheldBytesMoved(
		filePath: string,
		stat: nodeFs.Stats,
		servers: ReadonlyArray<{ id: string }>,
	): "none" | "changed" | "returned" {
		// #4926 review F3: held-ness is per client. Skip only when every live
		// client of the path holds it (or none is live: nothing to tell); one
		// that reads it closed needs the event.
		const live = this.liveClientsOf(servers, filePath);
		if (live.every((client) => client.holds)) return "none";
		const key = normalizeMapKey(filePath);
		const seen = this.unheldStamps.get(key);
		if (seen?.size === stat.size && seen.mtimeMs === stat.mtimeMs)
			return "none";
		let stamp: ContentStamp = { size: stat.size, mtimeMs: stat.mtimeMs };
		if (stat.size <= CONTENT_HASH_MAX_BYTES) {
			try {
				stamp = stampContentBytes(nodeFs.readFileSync(filePath), stat.mtimeMs);
			} catch (cause) {
				// The stat alone is compared: a read that failed is no proof the
				// bytes are unchanged, so a moved stat sends the event.
				recordDegradationOnce({
					kind: "lsp-unheld-dependency-unreadable",
					subject: key,
					reason: `could not read a closed module to compare its bytes; a change of its stat is sent as a change: ${cause instanceof Error ? cause.message : String(cause)}`,
				});
			}
		}
		const reappeared = this.noteUnheldPresent(key, stamp);
		if (reappeared) return "returned";
		// A first sighting has nothing to compare: the client-start rule (#4320).
		if (seen === undefined)
			return live.some(
				(client) =>
					watchedTypeForOpen(stat.mtimeMs, client.launchedAt) === FILE_CREATED,
			)
				? "changed"
				: "none";
		return seen.sha256 === undefined || seen.sha256 !== stamp.sha256
			? "changed"
			: "none";
	}

	/**
	 * #4535: the live primary clients whose server registered watched-files
	 * patterns: the ones pi-lens owes an event for a closed file another program
	 * changed. A server that registered none watches the disk itself.
	 */
	closedFileWatchers(): ClosedFileWatcher[] {
		if (this.checkDestroyed()) return [];
		const watchers: ClosedFileWatcher[] = [];
		for (const [key, client] of this.state.clients) {
			if (!client.isAlive()) continue;
			const serverId = client.serverId;
			if (isAuxiliary(getServerById(serverId))) continue;
			const covers = client.watchedFileMatcher?.();
			if (!covers) continue;
			// A pattern may cover every file (pyright registers `**`), so the
			// server's own file types bound it. Asked once per extension.
			const served = new Map<string, boolean>();
			const serves = (filePath: string) => {
				const name = path.basename(filePath);
				const type = path.extname(name).toLowerCase() || name;
				let known = served.get(type);
				if (known === undefined) {
					known = getServersForFileWithConfig(filePath).some(
						(server) => server.id === serverId,
					);
					served.set(type, known);
				}
				return known;
			};
			const outsideRoots: OutsideWatchRoot[] = registeredOutsideRoots({
				outsideRoots: client.watchedFileRoots?.() ?? [],
			}).map(({ registeredDir, unreadable }) =>
				unreadable === undefined
					? registeredDir
					: { registeredDir, unreadable },
			);
			watchers.push({
				client,
				root: normalizeMapKey(client.root),
				launchedAt: this.clientRegistry.clientLaunchStartedAt.get(key) ?? 0,
				serves,
				wants: (filePath, type) =>
					serves(filePath)
						? covers(path.basename(filePath))
						: this.watcherIsOwed(client, filePath, type),
				...(outsideRoots.length > 0 ? { outsideRoots } : {}),
			});
		}
		return watchers;
	}

	/**
	 * #4535: bring each watcher's view of the closed files under `root` up to
	 * date with `files`, what a complete walk of the root just found. Every file
	 * whose bytes moved since its {@link unheldStamps} record goes to its
	 * watchers in one watched-files notification per client, and so does every
	 * recorded file that is gone. A file seen for the first time takes the rule
	 * of {@link unheldBytesMoved}. The importers of a changed file are not known,
	 * so each client told of one has every answer under its root refused and
	 * every document it holds pushed again on its next touch. Unchanged files
	 * cost a map lookup each. Answers how many files changed.
	 */
	async syncClosedFiles(
		root: string,
		files: readonly ClosedFile[],
		watchers: readonly ClosedFileWatcher[],
	): Promise<number> {
		if (this.checkDestroyed()) return 0;
		const at = Date.now();
		const outsideCoverage = new Map<
			ClosedFileWatcher,
			Array<{ registeredDir: string; key: string }>
		>();
		for (const watcher of watchers) {
			const entries: Array<{ registeredDir: string; key: string }> = [];
			const boundsCache: { value?: OutsideFolderBounds } = {};
			for (const { registeredDir, unreadable } of registeredOutsideRoots(
				watcher,
			)) {
				if (unreadable !== undefined) continue;
				const decision = admitOutsideFolder(
					registeredDir,
					watcher.root,
					boundsCache,
				);
				if (decision.kind !== "admit") continue;
				const key = normalizeMapKey(decision.realDir);
				if (!entries.some((entry) => entry.key === key))
					entries.push({ registeredDir, key });
			}
			entries.sort((left, right) => right.key.length - left.key.length);
			outsideCoverage.set(watcher, entries);
		}
		const coveringOutside = (watcher: ClosedFileWatcher, fileKey: string) =>
			(outsideCoverage.get(watcher) ?? []).find(
				(entry) => fileKey === entry.key || fileKey.startsWith(`${entry.key}/`),
			);
		const coversFile = (watcher: ClosedFileWatcher, fileKey: string) =>
			fileKey.startsWith(`${watcher.root}/`) ||
			coveringOutside(watcher, fileKey) !== undefined;
		const wirePathFor = (
			watcher: ClosedFileWatcher,
			file: { filePath: string; key: string },
		): string => {
			if (file.key === watcher.root || file.key.startsWith(`${watcher.root}/`))
				return file.filePath;
			const entry = coveringOutside(watcher, file.key);
			if (!entry) return file.filePath;
			const relative =
				file.key === entry.key ? "" : file.key.slice(entry.key.length + 1);
			return outsideWirePath(entry.registeredDir, entry.key, relative);
		};
		const readClosed = (file: { filePath: string; key: string }) =>
			watchers.filter(
				(watcher) =>
					coversFile(watcher, file.key) &&
					watcher.wants(file.filePath) &&
					watcher.client.isAlive() &&
					!documentIsOpenOn(watcher.client, file.filePath),
			);
		const sameStat = (seen: ContentStamp | undefined, file: ClosedFile) =>
			seen?.size === file.size && seen.mtimeMs === file.mtimeMs;
		const present = new Set<string>();
		const toRead: Array<{ file: ClosedFile; seen: ContentStamp | undefined }> =
			[];
		for (const file of files) {
			present.add(file.key);
			const seen = this.unheldStamps.get(file.key);
			if (
				sameStat(seen, file) &&
				(seen?.sha256 !== undefined || file.size > CONTENT_HASH_MAX_BYTES)
			)
				continue;
			if (readClosed(file).length > 0) toRead.push({ file, seen });
		}
		// A recorded file's bytes decide whether an event goes out; a first
		// sighting's only save a later one. So the budget goes to the first kind.
		toRead.sort(
			(a, b) =>
				Number(a.seen === undefined) - Number(b.seen === undefined) ||
				compareOrdinal(a.file.key, b.file.key),
		);
		let budget = LSPService.CLOSED_FILE_READ_BUDGET;
		const changes: Array<{
			file: ClosedFile;
			type: number;
			born: boolean;
			/** For a born file: its mtime is new to some watcher (served rule). */
			mtimeNew: boolean;
		}> = [];
		// #6706: a server that only watches a file has nothing to re-read unless
		// the file changed after that server's launch started. A first look is not
		// an event; a time equal to the launch, or unreadable, is told. No clock
		// grain: a harness writes a project and launches within 20 ms, and a
		// server cannot have read a file in the first milliseconds of its launch.
		const changedSinceLaunch = (
			watcher: ClosedFileWatcher,
			filePath: string,
		) => {
			const latest = latestChangeMs(filePath);
			return latest === undefined || latest >= watcher.launchedAt;
		};
		const returned: string[] = [];
		await mapWithConcurrency(
			toRead,
			LSPService.CLOSED_FILE_READS,
			async ({ file, seen }) => {
				let stamp: ContentStamp = { size: file.size, mtimeMs: file.mtimeMs };
				if (file.size <= CONTENT_HASH_MAX_BYTES && file.size <= budget) {
					budget -= file.size;
					try {
						const bytes = await fs.readFile(file.filePath);
						const after = await fs.stat(file.filePath);
						// Written during the read: the stat alone is kept, so the next
						// look compares again.
						if (after.size === file.size && after.mtimeMs === file.mtimeMs)
							stamp = stampContentBytes(bytes, file.mtimeMs);
					} catch (cause) {
						// The stat alone is kept, and a moved stat is sent as a change.
						if (!isGone(file.filePath))
							recordDegradationOnce({
								kind: "lsp-unheld-dependency-unreadable",
								subject: root,
								reason: `could not read a closed file to compare its bytes; a change of its stat is sent as a change: ${cause instanceof Error ? cause.message : String(cause)}`,
							});
					}
				}
				// Another sender brought this path up to date during the read.
				if (this.unheldStamps.get(file.key) !== seen) return;
				if (this.noteUnheldPresent(file.key, stamp)) {
					returned.push(file.filePath);
					return;
				}
				const mtimeNew =
					seen === undefined &&
					readClosed(file).some(
						(watcher) =>
							watchedTypeForOpen(file.mtimeMs, watcher.launchedAt) ===
							FILE_CREATED,
					);
				const moved =
					seen === undefined
						? readClosed(file).some((watcher) =>
								watcher.serves(file.filePath)
									? mtimeNew
									: changedSinceLaunch(watcher, file.filePath),
							)
						: !sameStat(seen, file) &&
							(seen.sha256 === undefined || seen.sha256 !== stamp.sha256);
				if (moved)
					changes.push({
						file,
						type: FILE_CHANGED,
						born: seen === undefined,
						mtimeNew,
					});
			},
		);
		for (const key of this.unheldStamps.keys()) {
			if (!key.startsWith(`${root}/`) || present.has(key)) continue;
			// Told once already.
			if (this.unheldStamps.get(key) === GONE_STAMP) continue;
			const file = { filePath: key, key, size: 0, mtimeMs: 0 };
			if (readClosed(file).length === 0 || !isGone(key)) continue;
			this.stampGone(key);
			changes.push({
				file,
				type: FILE_DELETED,
				born: false,
				mtimeNew: false,
			});
		}
		if (returned.length > 0) this.deliverReturnedPaths(returned, at);
		if (changes.length === 0 || this.checkDestroyed()) return returned.length;
		const told = new Map<ClosedFileWatcher, typeof changes>();
		for (const change of changes) {
			this.watchedAnnouncementHashes.delete(change.file.key);
			for (const watcher of readClosed(change.file)) {
				const { filePath } = change.file;
				// A born file is told as Created (`announceCreated` below).
				if (!watcher.wants(filePath, change.born ? undefined : change.type))
					continue;
				// Decided per watcher: two servers may launch at different times.
				if (
					change.born &&
					!(watcher.serves(filePath)
						? change.mtimeNew
						: changedSinceLaunch(watcher, filePath))
				)
					continue;
				const list = told.get(watcher) ?? [];
				list.push(change);
				told.set(watcher, list);
			}
		}
		for (const [watcher, list] of told) {
			const { client } = watcher;
			noteWorkspaceFileCreated(client.serverId, client.root, [client.root], at);
			// #6574: a `silent` server's re-send is decided per path (`createdSince`).
			// An edit is dated now, the time of its own event. An older event can
			// share that millisecond, so a deletion is dated one later.
			if (client.resendRecheck === "silent")
				for (const { file, type } of list)
					noteWorkspaceFileCreated(
						client.serverId,
						client.root,
						[file.key],
						Date.now() + (type === FILE_DELETED ? 1 : 0),
					);
			for (const { file, type, born } of list) {
				// A born file's watcher may take only Created (below).
				if (born && !watcher.wants(file.filePath, type)) continue;
				client.notify.watchedFileChange(
					wirePathFor(watcher, file),
					type,
					!watcher.serves(file.filePath),
				);
			}
			client.notify.flushWatched?.();
			// One no look had seen may be new to the server: only Created clears a
			// cached failed import (#4320), and the client knows which are new to it.
			const created = list.flatMap(({ file, born }) => {
				if (!born || !watcher.wants(file.filePath, FILE_CREATED)) return [];
				const wirePath = wirePathFor(watcher, file);
				const stat = nodeFs.statSync(wirePath, { throwIfNoEntry: false });
				return stat ? [{ filePath: wirePath, stat }] : [];
			});
			if (created.length > 0) client.notify.announceCreated(created);
		}
		logLatency({
			type: "phase",
			phase: "lsp_unheld_dependency_changed",
			filePath: changes[0]?.file.filePath ?? root,
			durationMs: Date.now() - at,
			result: `changed:${changes.length}`,
			metadata: {
				root,
				changed: changes.length,
				deleted: changes.filter(({ type }) => type === FILE_DELETED).length,
				paths: changes.slice(0, 5).map(({ file }) => file.filePath),
			},
		});
		return changes.length + returned.length;
	}

	/**
	 * The live clients of `servers`, each with its root, the launch epoch from
	 * which that server could read a project file, and whether it holds
	 * `filePath` open.
	 */
	private liveClientsOf(
		servers: ReadonlyArray<{ id: string }>,
		filePath: string,
	): Array<{ root: string; launchedAt: number; holds: boolean }> {
		const serving = new Set(servers.map((server) => server.id));
		const live: Array<{ root: string; launchedAt: number; holds: boolean }> =
			[];
		for (const [key, client] of this.state.clients) {
			if (!client.isAlive()) continue;
			if (!this.clientIsTold(key, client, filePath, serving)) continue;
			live.push({
				root: client.root,
				launchedAt: this.clientRegistry.clientLaunchStartedAt.get(key) ?? 0,
				holds: documentIsOpenOn(client, filePath),
			});
		}
		return live;
	}

	/**
	 * #4493 r2: push the disk bytes of `filePaths` to the PRIMARY servers that
	 * already hold them, and to no auxiliary. A HEAD move's resync runs this
	 * first: the primary's view is the one the next read or edit's dispatch
	 * reads, and an auxiliary's #1714 pacing barrier, waiting out a scanner
	 * still busy with earlier changes, held the primary's later didChanges back
	 * past the hook bound when every server went per file (review r1 F1).
	 * Primaries are not gated, so this costs one write per document. The
	 * auxiliaries, the importers and the drift records are left to
	 * {@link resyncGitChangedFiles}, which the caller runs after this. Never
	 * spawns: a server not holding the document is excluded.
	 *
	 * #4528 r1 F1: each client that took a send then answers one request (its
	 * liveness probe, waited up to `drainMs`). The writes resolve once the
	 * bytes are in the pipe, not once the server read them; a server still
	 * working through earlier changes kept publishing checks computed against
	 * a dependency's old bytes, and a check read right after the sends took
	 * one. A reply proves every send before it was processed
	 * (for a server whose replies are `threaded` it proves only liveness).
	 * `drained` requires measured single-task ordering and a successful probe;
	 * threaded/unmeasured servers and timeouts are undrained.
	 *
	 * #4782: a server may check a document as soon as it reads its change, so a
	 * dependent sent before its rewritten dependency is checked against the
	 * dependency's old bytes, and its re-check after the dependency arrives is
	 * the server's own timer, which can answer after the drain reply. No answer
	 * carries the dependency's version, so no read can tell. A client whose
	 * server `rechecks` unchanged bytes is therefore sent each document again,
	 * after the last one it was sent, before the drain: the server's latest check
	 * of each follows every change of this pass, and the re-send's version bump
	 * lets a versioned server's older answer be dropped as superseded. The
	 * re-send clears the path's stored answer, so the dispatch read waits for
	 * the answer to it; the drain below runs only for `single-task-ordered`
	 * clients, and no row declared `rechecks` is one. Both sends carry the stamp
	 * taken before the read (#3481): a parallel tool's newer read of the same
	 * path, sent in between, makes the queue drop this pass's older bytes.
	 */
	async resyncHeldPrimaries(
		filePaths: readonly string[],
		drainMs: number,
	): Promise<{ sent: number; drained: boolean }> {
		let sent = 0;
		const sentTo = new Map<
			string,
			{
				client: LSPClientInfo;
				ordered: boolean;
				rechecks: boolean;
				documents: Array<{
					filePath: string;
					content: string;
					readStamp: number;
				}>;
			}
		>();
		for (const filePath of filePaths) {
			if (this.checkDestroyed()) break;
			const servers = getServersForFileWithConfig(filePath);
			const exclude = await this.serverIdsNotHoldingDocument(filePath);
			for (const server of servers)
				if (isAuxiliary(server)) exclude.add(server.id);
			if (servers.every((server) => exclude.has(server.id))) continue;
			const readStamp = performance.now();
			let content: string;
			try {
				content = await fs.readFile(filePath, "utf8");
			} catch {
				// Gone or unreadable: the drift resync after this reports it vanished.
				continue;
			}
			await this.touchFile(filePath, content, {
				diagnostics: "none",
				source: "head_move_primary",
				// #4535 F2: disk bytes that changed outside pi-lens are a save;
				// clangd and Pyrefly re-check a dependent only on didSave.
				saved: true,
				clientScope: "all",
				excludeServerIds: exclude,
				readStamp,
			});
			sent += 1;
			for (const server of servers) {
				if (exclude.has(server.id)) continue;
				const root = await this.clientRegistry.resolveServerRoot(
					server,
					filePath,
				);
				const key = root ? `${server.id}:${normalizeMapKey(root)}` : undefined;
				const client = key ? this.state.clients.get(key) : undefined;
				if (key && client) {
					const traits = serverTraits(server);
					const documents = sentTo.get(key)?.documents ?? [];
					documents.push({ filePath, content, readStamp });
					sentTo.set(key, {
						client,
						ordered: traits.replyOrdering === "single-task-ordered",
						rechecks: traits.resendRecheck === "rechecks",
						documents,
					});
				}
			}
		}
		if (sentTo.size === 0) return { sent, drained: true };
		await Promise.all(
			[...sentTo.values()].flatMap(({ client, rechecks, documents }) =>
				(rechecks ? documents : [])
					.slice(0, -1)
					.map(({ filePath, content, readStamp }) =>
						client.notify.open(
							filePath,
							content,
							lspLanguageIdForFile(filePath),
							undefined,
							undefined,
							undefined,
							readStamp,
						),
					),
			),
		);
		const answers = await Promise.all(
			[...sentTo.values()].map(async ({ client, ordered }) => {
				// #4528 r2: a threaded or unmeasured reply proves only liveness.
				if (!ordered) return false;
				try {
					return (await client.pingLiveness?.(drainMs)) ?? true;
				} catch {
					return false;
				}
			}),
		);
		return { sent, drained: answers.every(Boolean) };
	}

	/**
	 * Re-sync the open views affected by one recovered Git tree change. The
	 * recovery seam already owns the changed-path set, so this deliberately
	 * reads only the cached reverse-import index and never runs another diff.
	 *
	 * #3828 r3: `saved` makes the push of each changed path a save (the caller
	 * wrote it); the importers added here are never saves. The answer names
	 * what this pass did to each changed path, keyed as given: `unheld` when no
	 * live client holds it, `deferred` when the pass did not reach it (it stays
	 * queued, with its save), else the pass's own disposition.
	 */
	async resyncGitChangedFiles(
		changedPaths: readonly string[],
		/**
		 * #4493 `maxPasses`: forced passes this call may run, serially, while a
		 * target it queued is still waiting; each pass keeps the per-pass cap. A
		 * HEAD move passes more than one so its held documents heal before its
		 * tool_result returns; the default is the one paced pass (#2817 r2 F1).
		 */
		options: { saved?: boolean; maxPasses?: number } = {},
	): Promise<ReadonlyMap<string, DriftDisposition>> {
		const dispositions = new Map<string, DriftDisposition>();
		if (this.checkDestroyed() || changedPaths.length === 0) {
			return dispositions;
		}
		const targets = new Set<string>();
		/** Each changed path as given, to the target it resolves to. */
		const changed = new Map<string, string>();
		/** Loading an index parses the whole project snapshot, so once per root. */
		const indexes = new Map<string, ReverseDependencyIndex | null>();
		for (const changedPath of changedPaths) {
			const resolved = path.resolve(changedPath);
			for (const server of this.serversWithLiveReaderRoots(resolved)) {
				const root = await this.clientRegistry.resolveServerRoot(
					server,
					resolved,
				);
				if (!root) continue;
				const rootKey = normalizeMapKey(root);
				let index = indexes.get(rootKey);
				if (index === undefined) {
					index = loadReverseDependencyIndexFromSnapshot({ cwd: root });
					indexes.set(rootKey, index);
				}
				for (const importer of index
					? getReverseDepsFromIndex(index, resolved)
					: []) {
					targets.add(importer);
				}
			}
			targets.add(resolved);
			changed.set(changedPath, resolved);
		}
		const openTargets = [...targets].filter((filePath) =>
			this.hasLiveClientHoldingDocument(filePath),
		);
		const written = new Set(changed.values());
		this.documentDrift.enqueueResync(
			openTargets.filter((filePath) => !written.has(filePath)),
		);
		this.documentDrift.enqueueResync(
			openTargets.filter((filePath) => written.has(filePath)),
			{ saved: options.saved === true },
		);
		let pass: DriftSweepResult | undefined;
		let passes = 0;
		/** What the passes did to each queued target, the latest pass winning. */
		const reached = new Map<string, DriftDisposition>();
		const waiting = (filePath: string): boolean => {
			const disposition = reached.get(normalizeMapKey(filePath));
			return disposition === undefined || disposition === "deferred";
		};
		for (let n = 0; n < Math.max(1, options.maxPasses ?? 1); n++) {
			pass = await this.sweepDocumentDrift({ force: true });
			passes += 1;
			for (const [key, disposition] of pass?.queued ?? [])
				reached.set(key, disposition);
			if (!pass || !openTargets.some(waiting)) break;
		}
		logLatency({
			type: "phase",
			phase: "lsp_external_change_resync",
			filePath: changedPaths[0] ?? "",
			durationMs: 0,
			metadata: {
				changedCount: changedPaths.length,
				enqueued: openTargets.length,
				deferred: pass?.deferred ?? this.documentDrift.pendingResyncCount,
				// #4493 r2 F3: the forced passes this call ran (it stops once no
				// queued target is waiting).
				passes,
			},
		});
		for (const [changedPath, resolved] of changed) {
			dispositions.set(
				changedPath,
				openTargets.includes(resolved)
					? (reached.get(normalizeMapKey(resolved)) ?? "deferred")
					: "unheld",
			);
		}
		return dispositions;
	}

	/**
	 * #1783: disk-drift backstop. Stat one batch of the documents a language
	 * server currently holds, and re-push any whose bytes on disk no longer
	 * match what the server was last given.
	 *
	 * Why this exists: an edit made outside the tracked write/edit path (a
	 * bash-tool bulk edit) sends no `didChange`, so the server keeps publishing
	 * pre-edit diagnostics with nothing to correct it. The resync-on-read path
	 * only fires for a file the session reads again; a file that is edited and
	 * never re-read stayed stale for the life of the server.
	 *
	 * Hot-path contract: callers fire this WITHOUT awaiting it. It is
	 * rate-limited to one pass per drift-check interval (10s default),
	 * stats at most 64 documents per pass, reads only the ones whose stat
	 * already diverged, and issues at most 4 resyncs per pass serially. So the
	 * steady-state cost on the touch path is zero, and the worst-case cost of a
	 * pass is 64 stats plus up to 4 reads, off the caller's critical path.
	 *
	 * Never spawns: a document with no live client already holding it open has
	 * no stale view to correct, so its record is dropped instead of resynced.
	 */
	async sweepDocumentDrift(
		options: DriftSweepOptions = {},
	): Promise<DriftSweepResult | undefined> {
		if (this.checkDestroyed()) return undefined;
		return this.documentDrift.sweep(
			{
				resync: async (filePath, content, _driftAgeMs, readStamp, saved) => {
					// A file past the sync bound is never framed to a server (every other
					// writer skips it). Returning false keeps the old record, so the pass
					// reports a failed resync and retries once the file is small again.
					if (exceedsLspSyncLimits(content).tooLarge) return false;
					// Reuse the normal touch path so the resync inherits the existing
					// per-server notify-write budget, the #743 backpressure demotion and
					// the client-lease machinery. diagnostics:"none" keeps it a pure
					// content push — the next genuine query gets correct diagnostics
					// because the server's view is now right, not because this call
					// waited for them.
					//
					// Scope "all" MINUS the servers that are not holding this document:
					// the resync must cover every view that is actually stale, primary
					// and auxiliary alike, and the exclusion set is what keeps that from
					// spawning anything (see serverIdsNotHoldingDocument). The write is
					// still one per held server through the same bounded notify path, so
					// the per-pass resync cap continues to bound the total writes.
					await this.touchFile(filePath, content, {
						diagnostics: "none",
						source: "drift_resync",
						clientScope: "all",
						excludeServerIds: await this.serverIdsNotHoldingDocument(filePath),
						readStamp,
						// #3828 r3: a target its caller queued as a save; #4535: every
						// changed file the stat backstop heals.
						saved: saved === true,
					});
					// touchFile swallows a rejected or timed-out notify write so the
					// caller's edit keeps moving, so its return proves nothing about
					// whether the heal landed. The drift record is stamped in exactly
					// one place — recordFullyCoveredSync, and only on full coverage —
					// so "did the record advance to this content" IS the answer.
					// #6582: a touch that had nothing to send stamps nothing, so the
					// servers' own records answer for it. A save it owes counts too:
					// nothing but this recovery sends it again.
					return (
						this.documentDrift.peek(filePath)?.fingerprint ===
							fingerprintDocumentContent(content) ||
						this.everyHolderHas(
							filePath,
							this.hashContent(content),
							saved === true,
						)
					);
				},
				// #4503: the tracker's own `holdsDocument` answers this same question
				// (wired once, where the tracker is built), so the pass does not repeat
				// the wiring here.
				onChangedOnDisk: (filePaths) => this.publishDriftHeartbeat(filePaths),
				onDrift: (event) => {
					// A clean re-stamp, a deleted file and a closed document are all
					// normal bookkeeping, not degradations. Only a real resync — or a
					// heal the pacing had to defer — earns a record.
					if (
						event.disposition === "unchanged" ||
						event.disposition === "vanished" ||
						event.disposition === "unheld"
					) {
						return;
					}
					// Bounded record, per-file so the identity of the stuck document
					// survives aggregation. `incrementDegradationCount` keeps one entry
					// per file with an exact repeat tally instead of N entries.
					incrementDegradationCount({
						kind: "lsp-document-drift",
						subject: event.filePath,
						reason:
							event.disposition === "deferred"
								? `disk drift deferred by resync pacing after ${event.driftAgeMs}ms`
								: event.disposition === "failed"
									? `resync FAILED after ${event.driftAgeMs}ms of untracked disk drift; view still stale (${event.syncedSize}->${event.diskSize} bytes)`
									: `resynced after ${event.driftAgeMs}ms of untracked disk drift (${event.syncedSize}->${event.diskSize} bytes)`,
					});
					logLatency({
						type: "phase",
						phase: "lsp_document_drift",
						filePath: event.filePath,
						// An AGE (now minus the document's last sync), not a span (#5379).
						ageMs: event.driftAgeMs,
						metadata: {
							disposition: event.disposition,
							driftAgeMs: event.driftAgeMs,
							syncedSize: event.syncedSize,
							diskSize: event.diskSize,
						},
					});
				},
			},
			options,
		);
	}

	/**
	 * #4535 D5: the drift heartbeat's publish. A pass found these held
	 * documents changed on disk and resynced them, a change pi-lens did not
	 * author, so it goes out as one `drift-heartbeat` change per root of the
	 * live clients holding it. The LSP consumer is not delivered this origin
	 * (the pass IS the resync); the diagnostics cache is, and refuses the
	 * entries scanned before the publish whose dependency scope holds a
	 * changed path.
	 *
	 * The subscribers module is imported lazily: a static edge would close the
	 * cycle `lsp/index -> disk-change-subscribers -> lsp/capabilities ->
	 * lsp/index`. Registering here keeps one registration path
	 * (`ensureDiskChangeSubscribers`) for the pi host and the MCP host alike,
	 * and a pass that runs before any other detector still reaches the cache.
	 * No runtime: the service holds none, so the publish allocates no sequence.
	 *
	 * The pass awaits this, so a caller that awaits the sweep before it reads
	 * (the MCP route's forced full pass) reads a cache that already refused the
	 * stale entries. It never rejects: a publish that fails costs the cache its
	 * refusal, never the pass its result (a HEAD move's drift answer awaits the
	 * same pass), and is recorded once.
	 */
	private async publishDriftHeartbeat(
		filePaths: readonly string[],
	): Promise<void> {
		const byRoot = new Map<string, Set<string>>();
		for (const filePath of filePaths) {
			for (const client of this.state.clients.values()) {
				if (!client.isAlive() || !documentIsOpenOn(client, filePath)) continue;
				const paths = byRoot.get(client.root) ?? new Set<string>();
				paths.add(filePath);
				byRoot.set(client.root, paths);
			}
		}
		try {
			const { ensureDiskChangeSubscribers } =
				await import("../disk-change-subscribers.js");
			ensureDiskChangeSubscribers();
			for (const [root, paths] of byRoot)
				await publishDiskChangeChunked({
					root,
					origin: "drift-heartbeat",
					kind: "observed",
					paths: [...paths],
				});
		} catch (cause) {
			recordDegradationOnce({
				kind: "disk-change-heartbeat-publish-failed",
				subject: "drift-heartbeat",
				reason: `a drift pass found ${filePaths.length} document(s) changed on disk and could not publish them, so the diagnostics cache was not told: ${cause instanceof Error ? cause.message : String(cause)}`,
			});
		}
	}

	/** #1783: tracked drift-record count. Test seam for the reset conformance. */
	_driftTrackedCountForTests(): number {
		return this.documentDrift.size;
	}

	/**
	 * #1783: does any LIVE client already hold this document open? A record for
	 * a document no server holds is dropped rather than resynced, so the drift
	 * backstop can never spawn a server just to correct a view nobody has.
	 */
	private hasLiveClientHoldingDocument(filePath: string): boolean {
		return this.liveHolders(filePath).length > 0;
	}

	private liveHolders(filePath: string): LSPClientInfo[] {
		return [...this.state.clients.values()].filter(
			(client) => client.isAlive() && documentIsOpenOn(client, filePath),
		);
	}

	/** #6582: does every live client that holds the document end on this text,
	 *  with no other send on its way, and with the save if the caller asked for
	 *  one and the server takes saves? */
	private everyHolderHas(
		filePath: string,
		contentHash: string,
		saved: boolean,
	): boolean {
		const holders = this.liveHolders(filePath);
		return (
			holders.length > 0 &&
			holders.every(
				(client) =>
					client.getSentContent?.(filePath)?.hash === contentHash &&
					client.hasNotifyInFlight?.(filePath) === false &&
					(!saved ||
						client.getSaveOptions?.() === undefined ||
						lastPushSavedOn(client, filePath)),
			)
		);
	}

	/**
	 * #1783: server ids for this file whose client is NOT currently holding the
	 * document open — the exclusion set the drift resync passes to
	 * `clientScope:"all"`.
	 *
	 * This is what keeps "resync every server that holds it" and "never spawn"
	 * compatible. `getClientsForFile` filters by this set BEFORE
	 * `ensureClientForServer`, so an excluded server is never reached, and every
	 * remaining server already has a live client that returns from the cache.
	 * Without it, `clientScope:"all"` would spawn the file's other servers, and
	 * `clientScope:"primary"` would leave an auxiliary's view stale while the
	 * record claimed the file was back in sync.
	 */
	private async serverIdsNotHoldingDocument(
		filePath: string,
	): Promise<Set<string>> {
		const exclude = new Set<string>();
		for (const server of this.serversWithLiveReaderRoots(filePath)) {
			const root = await this.clientRegistry.resolveServerRoot(
				server,
				filePath,
			);
			const existing = root
				? this.state.clients.get(`${server.id}:${normalizeMapKey(root)}`)
				: undefined;
			if (existing?.isAlive() && documentIsOpenOn(existing, filePath)) continue;
			exclude.add(server.id);
		}
		return exclude;
	}

	/**
	 * #1783: stamp the drift record only when this touch reached EVERY server
	 * that currently holds the document, and every one of those writes landed.
	 *
	 * `at` is the touch's START time, not the moment the write landed. The write
	 * can take up to the notify budget, and an untracked edit inside that window
	 * would otherwise be stamped as already-synchronized and become invisible
	 * (the mtime half of the key compares against this timestamp). Starting the
	 * clock at the touch — within a millisecond or two of the caller's read —
	 * narrows that blind window to the caller's own read-to-touch gap.
	 */
	private recordFullyCoveredSync(
		filePath: string,
		content: string,
		targeted: readonly SpawnedServer[],
		allWritesLanded: boolean,
		at: number,
		contentFingerprint?: () => string,
	): void {
		if (!allWritesLanded || targeted.length === 0) return;
		const targetedClients = new Set(targeted.map((entry) => entry.client));
		for (const client of this.state.clients.values()) {
			if (targetedClients.has(client)) continue;
			if (!client.isAlive()) continue;
			// A live client outside this touch's scope still holds the document, so
			// its view is NOT covered by this content. Recording here would claim it.
			if (documentIsOpenOn(client, filePath)) return;
		}
		this.documentDrift.recordSynced(
			filePath,
			content,
			at,
			contentFingerprint?.() ?? fingerprintDocumentContent(content),
		);
	}

	/**
	 * Open a file in LSP (sends textDocument/didOpen). Text the server already
	 * holds is not sent again (#6582), unless another file changed after it or
	 * `resendUnchanged` asks for it to make the server check again.
	 */
	async openFile(
		filePath: string,
		content: string,
		options?: {
			preserveDiagnostics?: boolean;
			spawnBudgetMs?: number;
			resendUnchanged?: boolean;
		},
	): Promise<void> {
		if (this.checkDestroyed()) return;
		// #1783: anchored before the client acquisition, for the same reason
		// touchFile anchors on its own start — see recordFullyCoveredSync.
		const startedAt = Date.now();
		await this.withClientForFileUse(
			filePath,
			undefined,
			options?.spawnBudgetMs,
			async (spawned) => {
				const languageId = lspLanguageIdForFile(filePath);
				const sent = await spawned.client.notify.open(
					filePath,
					content,
					languageId,
					options?.preserveDiagnostics,
					undefined,
					undefined,
					undefined,
					this.hashContent(content),
					(sentAtMs) =>
						options?.resendUnchanged !== true &&
						this.heldSendStands(spawned.client, filePath, sentAtMs) &&
						// The caller reads the stored answer next and waits for no
						// re-check, so an answer another file's change may renew
						// does not stand.
						this.otherFileSavedAt(spawned.client, filePath) < sentAtMs &&
						!this.otherTextChangedSince(spawned.client, filePath, sentAtMs),
				);
				// #1783: openFile is a real sync path — actionable-warnings and the
				// diagnostic-freshness callers reach a server through here and never
				// through touchFile. Without this, those documents were invisible to
				// the drift backstop. The same full-coverage gate applies, so an
				// auxiliary holding the document keeps the record unwritten rather
				// than letting one client's push claim every view is current.
				// #3564: and only for content that went on the wire (#3543), the
				// same `!== false` reading touchFile gives the result.
				this.recordFullyCoveredSync(
					filePath,
					content,
					[spawned],
					sent !== false,
					startedAt,
				);
			},
		);
	}

	/**
	 * Update file content (sends textDocument/didChange)
	 */
	async updateFile(filePath: string, content: string): Promise<void> {
		if (this.checkDestroyed()) return;
		await this.withClientForFileUse(filePath, undefined, undefined, (spawned) =>
			spawned.client.notify.change(filePath, content),
		);
	}

	/**
	 * Touch a file like OpenCode's LSP flow: ensure document is open/synced,
	 * and optionally collect diagnostics with explicit scope.
	 */
	async touchFile(
		filePath: string,
		content: string,
		options: LSPTouchFileOptions = {},
	): Promise<
		// #1179 (shape-5 structural fix): a WRAPPER, not the bare array. `.diags`
		// carries the diagnostics; `.inconclusive` (#570/#1093) and `.binding`
		// (#1095) are EXPLICIT ENUMERABLE fields, so a `[...]`/`.map`/`.filter`/
		// `JSON` copy of `.diags` cannot silently drop them (was the #1094/#1096
		// copy-loss class — the flags used to ride the array as non-enumerable
		// side-channels). See `TouchFileResult` for the field-presence contract.
		TouchFileResult | undefined
	> {
		if (this.checkDestroyed()) {
			// #1618: a destroyed service never reaches the language server — this
			// early return used to log nothing at all, so a workspace sweep whose
			// idle-reset timer fired mid-run left every remaining file with zero
			// trace, indistinguishable from budget exhaustion. Cheap and local: no
			// server round trip, matching the `no_clients`/`success` sibling
			// records this phase already emits below.
			const destroyedDiagnosticsMode = options.collectDiagnostics
				? (options.diagnostics ?? "document")
				: (options.diagnostics ?? "none");
			logLatency({
				type: "phase",
				phase: "lsp_touch_file",
				filePath: normalizeMapKey(filePath),
				durationMs: 0,
				metadata: {
					serverCountAttempted: 0,
					serverCountReady: 0,
					clientScope:
						options.clientScope ??
						(destroyedDiagnosticsMode === "full" ? "all" : "primary"),
					diagnosticsMode: destroyedDiagnosticsMode,
					source: options.source ?? "unknown",
					failureKind: "destroyed",
				},
			});
			return;
		}
		const contentHash = this.hashContent(content);
		const normalizedPath = normalizeMapKey(filePath);
		let returnedClients: ReadonlySet<LSPClientInfo> | undefined;
		if (this.takeReturned(filePath) === "returned") {
			returnedClients = this.deliverReturnedPaths([filePath]);
		}
		if (typeof content === "string" && !returnedClients) {
			void this.announceToSiblings(
				filePath,
				content,
				contentHash,
				options.saved === true && options.silent !== true,
			).catch((cause: unknown) => {
				incrementDegradationCount({
					kind: "lsp-sibling-announcement",
					subject: normalizeMapKey(filePath),
					reason: `sibling notification failed: ${String(cause)}`,
				});
			});
		} else if (returnedClients) {
			this.siblingAnnouncementHashes.set(normalizedPath, contentHash);
		}
		const startedAt = Date.now();
		// #5895 r12 (CodeRabbit AMXYW): the caller's abort as this touch received
		// it, read once. The tool_result hook clears the ambient slot in its
		// `finally` once an Escape resolves, so a read at a gate after the push
		// wait can see undefined for a caller that did abort.
		const touchAbortSignal = getAmbientAbortSignal();
		// #3480: the whole-content fingerprint (a sha256 past 96 chars), computed
		// at most once per touch however many servers it checks and marks.
		let fingerprintMemo: string | undefined;
		const contentFingerprint = (): string =>
			(fingerprintMemo ??= fingerprintDocumentContent(content));
		const hookDeadlineAt =
			options.hook !== undefined &&
			Object.hasOwn(HOOK_WALL_BUDGET_MS, options.hook)
				? startedAt +
					HOOK_WALL_BUDGET_MS[options.hook as keyof typeof HOOK_WALL_BUDGET_MS]
				: undefined;
		// #6015 r3: the tsserver sync requests end at the earlier of the hook's
		// budget and the caller's own reply deadline.
		const syncDeadlineAt =
			options.replyDeadlineAt === undefined
				? hookDeadlineAt
				: Math.min(options.replyDeadlineAt, hookDeadlineAt ?? Infinity);
		const outsideRoot = await this.findOutsideProjectRoot(filePath);
		if (outsideRoot) {
			this.recordOutsideRootDecline(filePath, outsideRoot, "touchFile");
			return { diags: [], skipReason: "outside-project-root" };
		}
		// #1783: every path that asks a language server anything comes through
		// here, so this is where the disk-drift backstop gets its heartbeat.
		// Deliberately NOT awaited: the sweep is rate-limited to one pass per
		// 10s and runs alongside this touch's own client acquisition and
		// diagnostics wait, so it adds nothing to this call's latency. The
		// resync it may issue re-enters touchFile; every such re-entry happens
		// while the pass is still running, so the tracker's single-flight guard
		// returns the running pass and no recursion occurs. That guard is the
		// single mechanism — there is deliberately no second source-based check
		// here, which would be an unprovable duplicate of it.
		void this.sweepDocumentDrift().catch(() => {});
		const diagnosticsMode = options.collectDiagnostics
			? (options.diagnostics ?? "document")
			: (options.diagnostics ?? "none");
		const source = options.source ?? "unknown";
		const clientScope: LSPTouchClientScope =
			options.clientScope ?? (diagnosticsMode === "full" ? "all" : "primary");
		const useAllClients = clientScope === "all";
		const resolvedPrimaryRoots = new Map<string, string>();
		const attemptedAuxiliaryRoots = new Map<string, string>();
		const waitSkipReasons = new Set<string>();
		const trustRefusedServerIds = new Set<string>();
		const coldAuxiliaryServerIds = new Set<string>();
		// The live clients this touch INHERITED, by identity (#silent-clean). A server
		// this touch had to start is not evidence for the gate below: its own
		// handshake runs ahead of the document (marksman answers `initialize` after
		// ~2 s on a project tree), so the finding lands after the wait budget for
		// reasons that have nothing to do with whether the file is clean. Measured,
		// cold spawn then `didOpen`: p50 2.07 s, 8/8 over the 1500 ms budget; the
		// same server already up: p50 0.33 s.
		const clientsInheritedByTouch = new Set(this.state.clients.values());
		const noteColdAuxiliary = (
			serverId: string,
			outcome: LSPClientAcquisitionOutcome,
		): void => {
			if (outcome === "cold-spawn" || outcome === "cold-spawn-joined") {
				coldAuxiliaryServerIds.add(serverId);
			}
		};
		// #6172: primaries THIS touch spawned itself (`cold-spawn`). Only these
		// get the racing tsserver sync confirm's extended cold-start deadline
		// below; a joined or warm client keeps the push budget.
		const spawnedByThisTouchServerIds = new Set<string>();
		// #6161 bullet 2: primaries whose spawn an earlier touch (the tool_call
		// auto-touch) started and this touch merely joined. Their initialize
		// predates this touch, so the wait clock — which starts after the
		// notify, post-initialize — sees warm publish latency, and the cold
		// start is not charged to this touch's silence verdict.
		const joinedSpawnServerIds = new Set<string>();
		const noteAcquisitionOutcome = (
			serverId: string,
			outcome: LSPClientAcquisitionOutcome,
		): void => {
			if (outcome === "cold-spawn") spawnedByThisTouchServerIds.add(serverId);
			else if (outcome === "cold-spawn-joined")
				joinedSpawnServerIds.add(serverId);
		};
		let spawned: SpawnedServer[];
		let serverCountAttempted: number;
		if (useAllClients) {
			const result = await this.getClientsForFile(
				filePath,
				options.excludeServerIds,
				resolvedPrimaryRoots,
				attemptedAuxiliaryRoots,
				diagnosticsMode === "none",
				trustRefusedServerIds,
			);
			spawned = result.clients;
			serverCountAttempted = result.serverCountAttempted;
		} else if (clientScope === "with-auxiliary") {
			// Primary language server + the enabled cross-cutting auxiliaries
			// (opengrep, …). The aggregation layer merges/dedups their diagnostics.
			const auxStartedAt = Date.now();
			const [entry, aux] = await Promise.all([
				this.getClientForFile(
					filePath,
					options.maxClientWaitMs,
					undefined,
					resolvedPrimaryRoots,
					waitSkipReasons,
					trustRefusedServerIds,
					noteAcquisitionOutcome,
				),
				this.getAuxiliaryClientsForFile(
					filePath,
					new Set(options.auxiliaryServerIds ?? []),
					noteColdAuxiliary,
					options.maxClientWaitMs,
					undefined,
					options.hook,
				),
			]);
			const auxDurationMs = Date.now() - auxStartedAt;
			if (options.auxiliaryServerIds && options.auxiliaryServerIds.length > 0) {
				logLatency({
					type: "phase",
					phase: "auxiliary_readiness",
					filePath: normalizedPath,
					durationMs: auxDurationMs,
					metadata: {
						serverIds: aux.map((s) => s.info.id),
						attemptedCount: options.auxiliaryServerIds.length,
						readyCount: aux.length,
						coldServerIds: [...coldAuxiliaryServerIds],
						source,
					},
				});
			}
			spawned = entry ? [entry, ...aux] : aux;
			serverCountAttempted = spawned.length;
		} else {
			const entry = await this.getClientForFile(
				filePath,
				options.maxClientWaitMs,
				undefined,
				resolvedPrimaryRoots,
				waitSkipReasons,
				trustRefusedServerIds,
				noteAcquisitionOutcome,
			);
			spawned = entry ? [entry] : [];
			serverCountAttempted =
				spawned.length > 0
					? 1
					: getServersForFileWithConfig(filePath).length > 0
						? 1
						: 0;
		}
		if (spawned.length === 0) {
			this.markInFlightPrimaries(
				filePath,
				resolvedPrimaryRoots,
				spawned,
				startedAt,
				options,
			);
			// A bounded caller can lose the client race while the single-flight spawn
			// it started is still progressing. Preserve that lifecycle evidence in the
			// touch verdict instead of reclassifying an empty ready set as absence.
			// `isSpawnInFlight` reads the spawn coordinator's own state and filters to
			// primary candidates, so this stays coupled to the dedupe mechanism.
			const failureKind = this.isSpawnInFlight(filePath, resolvedPrimaryRoots)
				? "spawn_in_flight_budget_elapsed"
				: "no_clients_none_spawning";
			// #4403: a primary the operator disabled will not answer however long
			// a caller waits, so a collecting touch says so instead of "no client
			// yet". Only then; a file with nothing disabled keeps `undefined`.
			const unanswered =
				diagnosticsMode === "none"
					? undefined
					: unansweredPrimaries(
							spawned,
							resolvedPrimaryRoots,
							filePath,
							trustRefusedServerIds,
						);
			const disabledPrimaryServerIds = unanswered?.disabledServerIds ?? [];
			logLatency({
				type: "phase",
				phase: "lsp_touch_file",
				filePath: normalizedPath,
				durationMs: Date.now() - startedAt,
				metadata: {
					serverCountAttempted,
					serverCountReady: 0,
					clientScope,
					diagnosticsMode,
					source,
					maxClientWaitMs: options.maxClientWaitMs,
					failureKind,
					...(waitSkipReasons.size > 0
						? { reason: [...waitSkipReasons][0] }
						: {}),
					...(disabledPrimaryServerIds.length > 0 && {
						disabledPrimaryServerIds,
					}),
					// #3873 O9: part of the touch's one row, so no extra record per touch.
					candidates: this.describeTouchCandidates(
						filePath,
						resolvedPrimaryRoots,
						attemptedAuxiliaryRoots,
					),
				},
			});
			// #6098: a primary the registry refused for project trust will not answer
			// however long a caller waits either, so the touch says so.
			if (
				unanswered !== undefined &&
				(disabledPrimaryServerIds.length > 0 ||
					trustRefusedServerIds.size > 0 ||
					(options.nameUnansweredPrimaries === true &&
						unanswered.serverIds.length > 0))
			) {
				return {
					diags: [],
					...resolveTouchVerdict({
						unavailablePrimaryServerIds: unanswered.serverIds,
						disabledPrimaryServerIds,
						primaryUnavailableCause: unanswered.cause,
						primaryNotifyWriteTimedOutServerIds: [],
						diagnosticsTimedOut: false,
						diagnosticsUnansweredServerIds: [],
					}),
				};
			}
			return;
		}
		// #4322: auxiliaries answered but no language server was acquired; a
		// primary that resolved a root for this file and was not acquired makes
		// the touch inconclusive (`resolveTouchVerdict`).
		const unanswered = unansweredPrimaries(
			spawned,
			resolvedPrimaryRoots,
			filePath,
			trustRefusedServerIds,
		);
		const unavailablePrimaryServerIds = unanswered.serverIds;
		const leaseKeys = await this.clientRegistry.acquireClientLeases(
			spawned,
			filePath,
		);
		if (!leaseKeys) {
			// An idle eviction won between selection and lease admission. Resolve the
			// now-current client set and replay; no notification targets the retiree.
			if (this.checkDestroyed()) {
				const primaryServerIds = spawned
					.filter((entry) => !isAuxiliary(entry.info))
					.map((entry) => entry.info.id);
				return {
					diags: [],
					inconclusive: true,
					...(primaryServerIds.length > 0 && {
						inconclusiveServerIds: primaryServerIds,
					}),
					inconclusiveReason: "diagnostics-wait",
				};
			}
			return this.touchFile(filePath, content, options);
		}
		try {
			if (
				this.shouldSkipTouch(
					filePath,
					contentHash,
					diagnosticsMode !== "none",
					spawned,
				)
			) {
				const savedServerIds = spawned.flatMap(
					(entry) =>
						this.saveDebouncedPush(
							filePath,
							entry,
							options.saved === true,
							contentHash,
							true,
							content,
						) ?? [],
				);
				logLatency({
					type: "phase",
					phase: "lsp_touch_file",
					filePath: normalizedPath,
					durationMs: Date.now() - startedAt,
					metadata: {
						serverCountReady: spawned.length,
						// #6172: name the servers this touch waited on, as the
						// `lsp_diagnostics_timeout` row does, so per-server touch
						// latency is readable from the field log.
						serverIds: spawned.map((e) => e.info.id),
						clientScope,
						diagnosticsMode,
						source,
						failureKind: "success",
						skipped: true,
						reason: "debounced_unchanged_content",
						...(savedServerIds.length > 0 && { savedServerIds }),
					},
				});
				// #1179: a debounced skip collected nothing — resolve the wrapper's
				// `.diags` as empty with neither flag (exactly the pre-wrapper `[]`).
				return { diags: [] };
			}

			const languageId = lspLanguageIdForFile(filePath);
			const silent = options.silent ?? false;
			// When the same content was already pushed to the LSP within the touch
			// debounce window, skip the notify — pushing again clears the LSP's
			// diagnostic cache (via notify.open) and forces it to restart work it
			// already did. This is what makes the post-write touch + dispatch-lsp-
			// runner touch sequence expensive on slow TS projects.
			//
			// #743: resolved PER SERVER. A server whose sibling's write stalled last
			// touch still holds its own debounce entry, so it is skipped here while the
			// stalled server (which has no entry) gets re-pushed. `notifySkipped` stays
			// as the file-level "every server was skipped" summary for the logs and the
			// no-new-version baseline below.
			const sendDecidedAt = Date.now();
			const wantsResend = (entry: (typeof spawned)[number]): boolean =>
				options.resendUnchanged === true &&
				answersUnchangedResend(serverTraits(entry.info).resendRecheck);
			const sendsUnderWay = new Set(
				spawned
					.map((entry) => entry.client)
					.filter((client) => client.hasNotifyInFlight?.(filePath) === true),
			);
			const notifySkippedServerIds = new Set(
				spawned
					.filter(
						(entry) =>
							!wantsResend(entry) &&
							this.shouldSkipNotify(
								filePath,
								contentHash,
								entry.info.id,
								entry.client,
							),
					)
					.map((entry) => entry.info.id),
			);
			const notifySkipped =
				spawned.length > 0 && notifySkippedServerIds.size === spawned.length;
			// #6294: a skipped server's stored answer may predate the re-check that
			// another file's save starts (replayed at once, it kept the finding a
			// header's restore had removed), so it waits for its next answer until
			// its budget, counted from that save (`otherFileSavedAt`), runs out.
			// Read when an answer is judged due, not before the send: a save that
			// lands during this touch counts (#6495).
			const lastSaveAt = (entry: (typeof spawned)[number]): number =>
				notifySkippedServerIds.has(entry.info.id)
					? this.otherFileSavedAt(entry.client, filePath)
					: 0;
			// #3405: a debounced server keeps the bytes it holds; a save it is owed
			// goes alone (`saveDebouncedPush`).
			const savedServerIds = spawned.flatMap((entry) =>
				notifySkippedServerIds.has(entry.info.id)
					? (this.saveDebouncedPush(
							filePath,
							entry,
							options.saved === true,
							contentHash,
							true,
							content,
						) ?? [])
					: [],
			);
			// #1531: the pre-notify diagnostics baseline for THIS file on each client.
			// It used to be `client.diagnosticsVersion`, a client-GLOBAL counter that also
			// advances for files this touch never mentions — which let a sibling file's
			// publication both end this file's wait early and read as an answer for it.
			// `getDiagnosticsVersionForPath` returns that same counter's value as of this
			// file's last publication, so every comparison downstream stays on one axis
			// while ignoring sibling paths. Captured here because the notify below clears
			// each client's cache for the file.
			//
			// The accessor is REQUIRED on `LSPClient`, so a real client always answers
			// with a number. The optional call is only so a hand-written test double that
			// predates it fails CLOSED — `undefined` keeps the existing "no usable
			// baseline" branch below and can never satisfy the evidence check — instead of
			// quietly reverting to the global counter, which is the defect itself.
			const readPathVersion = (
				client: (typeof spawned)[number]["client"],
			): number | undefined => client.getDiagnosticsVersionForPath?.(filePath);
			const diagnosticBaselines = new Map(
				spawned.map((entry) => [entry.client, readPathVersion(entry.client)]),
			);
			// #6041: a version-less publication names no send, and opengrep answers
			// out of order, so the client attributes each one when it stores it
			// (`answerBacklogForPath`): it is no answer for this touch's bytes when a
			// send of other bytes was still owed. Read live by the evidence
			// predicate and the merge, which then drops the cached findings unless
			// a content binding covers them. `owedSends` is the backlog at this
			// touch's entry, for the outcome rows.
			const auxAnswerBacklog = (serverId: string) => {
				const entry = spawned.find((e) => e.info.id === serverId);
				return entry && isAuxiliary(entry.info)
					? entry.client.getAnswerBacklogForPath?.(filePath)
					: undefined;
			};
			const auxOwedAtEntry = new Map(
				spawned.map((entry) => [
					entry.info.id,
					auxAnswerBacklog(entry.info.id)?.owedSends,
				]),
			);
			const auxEarlierSendMayAnswer = (serverId: string): boolean =>
				auxAnswerBacklog(serverId)?.unattributed === true;
			const auxOwedSends = (serverId: string): number | undefined =>
				auxOwedAtEntry.get(serverId);
			// #1458: read a late auxiliary publication BEFORE the ordinary resync
			// clears its client cache. Carry it only when the publication's exact
			// sent-content fingerprint matches this touch's content. A changed edit,
			// version-less publication, or malformed binding fails closed and is not
			// replayed. The fresh notify still runs below, so scanners continue toward
			// a publication for this touch while the prior late result reaches the read.
			// #1586: THE content-match atom. Every content-bound question in this touch
			// — the carry-over below, #1493's pre-notify snapshot, and the merge-time
			// coverage predicate — asks it here and nowhere else, so a door cannot
			// acquire a rule of its own by writing the comparison inline. A binding with
			// no `contentHash` (version-less publish) fails closed: `undefined` never
			// equals a hash.
			const touchContentHash = contentHash;
			const bindingMatchesTouchContent = (
				binding: StoredDiagnosticBinding | undefined,
			): boolean => binding?.contentHash === touchContentHash;
			const carriedAuxiliary = options.collectDiagnostics
				? spawned.flatMap((entry) => {
						if (!isAuxiliary(entry.info)) return [];
						const binding = entry.client.getDiagnosticBinding?.(filePath);
						if (!bindingMatchesTouchContent(binding)) return [];
						const diags = entry.client.getDiagnostics(filePath);
						return diags.length > 0
							? [{ serverId: entry.info.id, diags, binding }]
							: [];
					})
				: [];
			// #1493: auxiliaries whose STORED publication already covers exactly the
			// bytes this touch carries. Read BEFORE the notify below, which clears each
			// client's cache for the file. Unlike `carriedAuxiliary` this does not
			// require findings: an empty publication bound to this content is evidence
			// the scanner reported, which is what keeps a genuinely clean file clean
			// when its wait produces nothing new (a debounce-skipped notify, or a late
			// publication carried in from the previous touch).
			const auxPublishedThisContent = new Set(
				spawned.flatMap((entry) =>
					isAuxiliary(entry.info) &&
					bindingMatchesTouchContent(
						entry.client.getDiagnosticBinding?.(filePath),
					)
						? [entry.info.id]
						: [],
				),
			);
			const spawnedByServerId = new Map(
				spawned.map((entry) => [entry.info.id, entry]),
			);
			// #1549/#1586: does this auxiliary's publication describe exactly the bytes
			// this touch carries? THE coverage predicate — every door reads it, so a
			// scanner can never be named uncovered while its findings ride along in
			// `.diags`, or the reverse.
			//
			// It UNIONS two content-bound reads rather than replacing one with the other,
			// because they answer different questions:
			//
			//   - `auxPublishedThisContent` was captured BEFORE the notify (#1493), because
			//     a landed write clears the cache and would erase the evidence that the
			//     scanner had already reported on these bytes.
			//   - the read below is LIVE, and it catches the opposite race — #1459's own
			//     documented signature: a write charged as timed out, or one the fan-out
			//     gate deferred behind, that LANDS LATE, after which the scanner publishes
			//     for this touch's content. Judging that auxiliary on the pre-notify
			//     snapshot alone drops its CURRENT findings and names it uncovered — an
			//     underclaim about a scanner that answered.
			//
			// Either match means covered; both are content-bound, so neither can pass off
			// another revision's findings as this touch's answer.
			//
			// WHEN it is asked is part of the rule. The live half moves over the life of
			// a touch, so two doors that ask at two instants can disagree — and the merge
			// ACTS on its answer by dropping findings, which a later answer cannot undo.
			// Every door that shares the merge's consequences therefore reads ONE frozen
			// evaluation (`auxCoveredAtMerge`, below), taken immediately before the merge
			// and never re-asked afterwards. The only callers of this function are that
			// freeze and the two aux wait-outcome producers, whose rows describe their own
			// instant and are reconciled against the freeze before anything is claimed.
			//
			// Everything it cannot speak for fails CLOSED — an id that never reached
			// `spawned` (a breaker-skipped scanner, which never attached) and any
			// primary-role server, whose findings are governed by #570's
			// timeout-preserves-last-known semantics rather than by this exemption.
			// #6495: a server this touch sent nothing has no new answer to give, so
			// its stored answer is asked about instead (and nothing waits for it).
			const storedAuxAnswer = (
				serverId: string,
			): StoredAuxiliaryAnswer | undefined => {
				const entry = spawnedByServerId.get(serverId);
				if (!entry || !notifySkippedServerIds.has(serverId)) return undefined;
				const backlog = auxAnswerBacklog(serverId);
				const sent = entry.client.getSentContent?.(filePath);
				return {
					sentContentHash: sent?.hash,
					contentHash,
					currentAnswer: backlog?.currentAnswer === true,
					owedSends: backlog?.owedSends,
					rulesModifiedAt: entry.info.rulesModifiedAt?.(
						entry.client.root,
						entry.client.initialization,
					),
					serverStartedAt: sent?.clientStartedAtMs,
				};
			};
			const auxCoversThisContent = (serverId: string): boolean => {
				const entry = spawnedByServerId.get(serverId);
				if (!entry || !isAuxiliary(entry.info)) return false;
				return (
					auxPublishedThisContent.has(serverId) ||
					bindingMatchesTouchContent(
						entry.client.getDiagnosticBinding?.(filePath),
					) ||
					auxiliaryPublicationEvidence({
						bindingMatchesContent: false,
						baseline: undefined,
						currentPathVersion: undefined,
						stored: storedAuxAnswer(serverId),
					})
				);
			};
			// #4763: how many diagnostics an auxiliary's publication for this touch
			// holds, recorded on `lsp_aux_wait_outcome` so a field query can tell an
			// auxiliary that answered "clean" (0) from one that answered with findings
			// (n) and from one that published nothing (also 0, but outcome `silent`).
			// `published` is the caller's own evidence verdict (the stamp, the binding
			// or both), so a cache entry left by an earlier revision never counts.
			const auxPublishedCount = (
				client: (typeof spawned)[number]["client"],
				published: boolean,
			): number =>
				published ? (client.getDiagnostics?.(filePath)?.length ?? 0) : 0;
			// #743: PER-SERVER notify-write deadlines. Each server's didOpen/didChange
			// write gets its OWN notifyWriteBudgetMs budget rather than one shared
			// deadline over a single Promise.all — otherwise one backpressured server
			// (stalled stdin) times out the write for the ENTIRE file, flipping every
			// co-touched healthy server to inconclusive and zeroing its diagnostics.
			// Bounded so a backpressured write can't hang the caller; on timeout we
			// proceed — the diagnostics wait below is separately bounded and simply
			// returns no fresh diagnostics for the server(s) that stalled.
			//
			// Holds the serverId of every server whose write did NOT land in time.
			// The file-level `notifyWriteTimedOut` (logged below) means "at least one
			// server timed out"; this list carries the per-server detail the
			// demonstratedReady gate reads so a healthy sibling stays eligible.
			const notifyWriteTimedOutServerIds: string[] = [];
			// #1459: auxiliaries whose resync was DEFERRED because the gate already had
			// one outstanding write for that server. They carry no evidence about this
			// content, so they join the coverage gap below.
			const notifyDeferredServerIds: string[] = [];
			// #3481: servers whose queue did not send this touch's content: a later
			// read was sent instead, or the path is closing or was renamed away
			// (#3477), or the client died or its transport refused the write
			// (#3543). The touch must not stamp the drift record, and its
			// lsp_touch_file row names them.
			const supersededServerIds: string[] = [];
			if (!notifySkipped) {
				const budget = notifyWriteBudgetMs();
				// #1459: how long a queued auxiliary may wait for its resync slot. Bounded
				// by the write budget and by the effective primary wait floor, minus what
				// which includes the caller's `maxClientWaitMs` and any primary
				// server `clientWaitTimeoutMs` override. The elapsed client wait is
				// subtracted below.
				// A flat write-budget wait would tax a caller that asked for less than one
				// budget in total. Non-positive means "no time left to queue": the server
				// is reported as uncovered immediately.
				//
				// #2239: "what the caller already declared" is `primaryServerWaitFloorMs`,
				// not the raw `options.maxClientWaitMs` — the SAME floor `getClientForFile`
				// races the primary spawn against. A cold primary configured with its own
				// `clientWaitTimeoutMs` (Ruby 30s, and the #2233 Bash/JSON/Vue/Svelte/Prisma
				// overrides) is allowed to run past the caller's flat budget, and did just
				// that by the time this line runs — charging the subtraction against the
				// flat value alone always went negative and clamped to zero. The outer
				// `Math.min(budget, …)` is unchanged, so this raises what "already spent"
				// is measured against without widening the wait beyond one write budget.
				const queueWaitMs =
					options.maxClientWaitMs !== undefined
						? Math.min(
								budget,
								Math.max(
									0,
									primaryServerWaitFloorMs(filePath, options.maxClientWaitMs) -
										(Date.now() - startedAt),
								),
							)
						: budget;
				await Promise.all(
					spawned.map(async (entry) => {
						// #743: this server already has this content from a recent touch
						// that landed. Pushing again would clear its diagnostic cache for
						// nothing — leave its debounce entry (and its original timestamp)
						// alone so the window still expires naturally.
						if (notifySkippedServerIds.has(entry.info.id)) return;
						// Same identity as the broken/demonstratedReady maps.
						const clientKey = await this.demonstratedReadyKeyFor(
							entry.info,
							filePath,
						);
						// #6235: the pacer runs the barrier, the slot, the backlog count,
						// the late-landing retract and the timeout streak in its order.
						const write = await this.notifyPacer.write(
							{
								key: clientKey,
								entry,
								filePath,
								queueWaitMs,
								budgetMs: budget,
								context: { source, clientScope },
							},
							() =>
								entry.client.notify
									.open(
										filePath,
										content,
										languageId,
										undefined,
										silent,
										options.saved === true,
										options.readStamp,
										// #2066: the #1095 fingerprint `touchFile` already computed for
										// these exact bytes (`contentHash` above). Without it the send
										// walks the document again for the same sha256.
										contentHash,
										// #6508: a drift sweep or another touch may land the same
										// bytes first; its send stands unless a file was created since
										// or the caller wants these bytes sent again.
										// #6582: so does a send this touch found under way. An older
										// one stands for the drift pass alone: it wants the server to
										// hold the disk's bytes, not an answer of its own.
										(sentAtMs) =>
											!wantsResend(entry) &&
											(sentAtMs >= sendDecidedAt ||
												sendsUnderWay.has(entry.client) ||
												source === "drift_resync") &&
											this.heldSendStands(entry.client, filePath, sentAtMs),
										...(returnedClients?.has(entry.client) ? [true] : []),
									)
									.then((sent) => sent !== false),
						);
						if (write.outcome === "deferred") {
							// #1459: the auxiliary's resync slot stayed taken, so this
							// touch reports the scanner as uncovered.
							notifyDeferredServerIds.push(entry.info.id);
							return;
						}
						if (write.outcome === "landed") {
							// #1253: record the debounce entry for THIS server only, and only
							// because its own write landed. A server whose write timed out or
							// rejected falls through without an entry, so the next touch
							// re-pushes it instead of laundering the failure into a later
							// touch that looks fully delivered (which the silent-clean gates
							// would then read as a confirmed clean).
							this.markTouched(filePath, entry.info.id, entry.client);
						} else if (write.outcome === "superseded") {
							// #3481: the server does not hold `content` (a later read, a
							// closing/closed path, or a dead client, #3543), so no debounce
							// entry either: a revert to `content` must be sent.
							supersededServerIds.push(entry.info.id);
						} else {
							notifyWriteTimedOutServerIds.push(entry.info.id);
						}
					}),
				);
				// #1783: stamp the disk-drift record only when the touch achieved FULL
				// coverage — every targeted server's write landed AND no other live
				// client holds this document. The debounce entry above is per-server, so
				// stamping a per-FILE record inside that loop claimed a coverage the
				// touch may not have had: a primary-scoped touch leaves an auxiliary's
				// view untouched, and a touch where one server times out leaves that
				// server behind. Either way the sweep would then read "in sync" and stop
				// looking. On a partial touch the PREVIOUS record is deliberately kept:
				// its older `syncedAt` and older fingerprint keep the document eligible,
				// so the next sweep re-pushes it at full scope instead of going blind.
				//
				// BOTH exit lists, not just the timed-out one. The #1459 gate defers an
				// auxiliary whose previous write is still outstanding, and that server
				// leaves the write loop early without ever joining
				// `notifyWriteTimedOutServerIds`. Reading only that list let a deferred
				// scanner's untouched view be stamped as covered — the same laundering
				// through a different door.
				this.recordFullyCoveredSync(
					filePath,
					content,
					spawned,
					notifyWriteTimedOutServerIds.length === 0 &&
						notifyDeferredServerIds.length === 0 &&
						supersededServerIds.length === 0,
					startedAt,
					contentFingerprint,
				);
				if (notifyWriteTimedOutServerIds.length > 0) {
					logLatency({
						type: "phase",
						phase: "lsp_notify_timeout",
						filePath: normalizedPath,
						durationMs: Date.now() - startedAt,
						metadata: {
							source,
							clientScope,
							serverCount: spawned.length,
							timedOutServerIds: notifyWriteTimedOutServerIds,
						},
					});
				}
			}
			// File-level flag: at least one server's write timed out. Kept as the
			// observability summary (`lsp_touch_file.notifyWriteTimedOut`); the
			// `inconclusive` verdict reads the PRIMARY-scoped flag below (#1549).
			const notifyWriteTimedOut = notifyWriteTimedOutServerIds.length > 0;
			// #1549: the honesty verdict is decided from the PRIMARY population only.
			// An auxiliary that missed a deadline is a named coverage gap, never an
			// inconclusive touch — see `resolveTouchVerdict` (diagnostic-binding.ts).
			const primaryEntries = spawned.filter(
				(entry) => !isAuxiliary(entry.info),
			);
			const primaryServerIds = new Set(primaryEntries.map((e) => e.info.id));
			const primaryNotifyWriteTimedOutServerIds =
				notifyWriteTimedOutServerIds.filter((id) => primaryServerIds.has(id));
			const primaryNotifyWriteTimedOut =
				primaryNotifyWriteTimedOutServerIds.length > 0;
			// #1459: read by the diagnostics wait and the merge below — a deferred
			// server is neither waited on nor read from.
			const deferredResyncServerIds = new Set(notifyDeferredServerIds);

			let diagnosticsTimedOut = false;
			// #1549: every server (any role) that produced no publication evidence when
			// the diagnostics wait lapsed. Read three ways: the primary members decide
			// `diagnosticsTimedOut` and are the `inconclusiveServerIds` attribution, the
			// auxiliary members join the coverage gap, and no member may be marked
			// `demonstratedReady`. Empty when the wait did not lapse.
			let diagnosticsUnansweredServerIds: string[] = [];
			// #1549: the primary subset of the list above, captured when the wait lapsed
			// so the attribution survives the silent-clean/sync gates clearing the flag.
			let diagnosticsUnansweredPrimaryServerIds: string[] = [];
			// #6094 slice 3: every primary whose wait ended with no publication,
			// kept when a clean-confirm gate retracts it below: its late answer is
			// still collected.
			let missedWaitPrimaryIds: string[] = [];
			// #5487: the primaries whose wait lapsed while they still announced they
			// were loading (a subset of the lapsed waits).
			const loadingExpiredServerIds = new Set<string>();
			// #5487: and those whose workspace failed to load, with the first message.
			const loadFailedExpiredServerIds = new Set<string>();
			let loadFailureDetail: string | undefined;
			// #1549: a gate that certifies silence AS the answer (the tsserver sync
			// confirm, either silent-clean gate) retracts the primary attribution with it —
			// those servers answered, in the only way their capabilities allow, so they
			// stay eligible for `demonstratedReady` exactly as before this change.
			// Auxiliary members are left in place: nothing certified them, and they are
			// what the coverage gap reports.
			const retractPrimaryTimeoutAttribution = (): void => {
				diagnosticsUnansweredPrimaryServerIds = [];
				diagnosticsUnansweredServerIds = diagnosticsUnansweredServerIds.filter(
					(id) => !primaryServerIds.has(id),
				);
			};
			// #6055: the facts `judgeSilence` reads for one outstanding primary, the
			// same for every clean-confirm gate below. Each gate decides only the tier.
			const silentServerOf = (
				entry: SpawnedServer,
				tier3Silent: boolean,
				capabilities: LSPCapabilitySnapshot | undefined,
			): SilentServer => ({
				tier3Silent,
				// #6161: a joined spawn (started by an earlier touch, joined by
				// this one) also counts as held — but only on a strategy row with
				// a MEASURED quiet window, whose post-initialize publish latency
				// is the warm one. A spawn this touch started itself does not.
				heldBeforeTouch:
					clientsInheritedByTouch.has(entry.client) ||
					options.collectDiagnostics !== true ||
					(joinedSpawnServerIds.has(entry.info.id) &&
						measuredQuietWindowMs(
							getStrategy(
								entry.client.serverId,
								entry.client.getLaunchVariant?.(),
							),
						) !== undefined),
				// #5775 review F8: with no probeable method the probe answers from
				// process state alone (#1969), which is not proof.
				probeable:
					capabilities?.operationSupport?.workspaceSymbol === true ||
					capabilities?.operationSupport?.documentSymbol === true ||
					capabilities?.operationSupport?.hover === true,
				// #5775 review F1: the CLIENT's own wire record, not the service's
				// last-known cache, which skips every partial touch.
				unwithdrawn: () => entry.client.hasUnwithdrawnPushFindings?.(filePath),
				ping: async () => {
					try {
						// A client with no probe is unknown, and unknown is never clean.
						return (
							(await entry.client.pingLiveness?.(
								undefined,
								touchAbortSignal,
							)) ?? false
						);
					} catch (livenessError) {
						// A probe that THREW is a wedged server: the verdict is a dead
						// server's, and the record says the probe itself failed.
						incrementDegradationCount({
							kind: "lsp-liveness-probe-failed",
							subject: entry.info.id,
							reason: `liveness probe threw: ${livenessError instanceof Error ? livenessError.message : String(livenessError)}`,
						});
						return false;
					}
				},
				// #6061 r2 F3: which check refused, counted per server and check, so
				// the cost of each refusal is visible without instrumenting the build.
				refused: (check) => {
					incrementDegradationCount({
						kind: "lsp-silence-refused",
						subject: `${entry.info.id}:${check}`,
						reason: `silence not read clean: the ${check} check refused (${clientScope} scope)`,
					});
				},
			});
			// R8 (#714): server ids of aux-role servers whose push wait was cut off by
			// the aux grace window. Undefined when no aux was cut off (primary-only
			// paths never set this). Logged in lsp_touch_file metadata.
			let auxCutOffServerIds: string[] | undefined;
			// #1493: aux-role servers this touch carries NO evidence from — the cut-off
			// set above PLUS the ones that stayed silent through their own budget with
			// no stored publication for this content. This is what narrows the
			// confirmation; `auxCutOffServerIds` stays cut_off-only so the R8 latency
			// field keeps its original meaning.
			let auxUnconfirmedServerIds: string[] | undefined;
			// #2810: the auxiliaries this touch handed to the collect-later store —
			// exactly the servers whose findings a turn-end drain can still deliver.
			// Written by the ONE producer that marks them, from the same array it
			// marks, so the promise the agent is shown cannot drift from the store.
			let lateDeliveryServerIds: string[] | undefined;
			// #707: tsserver sync clean-confirm state. `tsserverSyncEligible` is the
			// full gate (evaluated once, before the wait); `tsserverSyncConfirmed`
			// holds the sync commands' answer when the racing confirm won the wait
			// (undefined = the race didn't produce an answer; the end-of-wait
			// fallback below may still fill it in on a timed-out empty result).
			let tsserverSyncEligible = false;
			// #6581: the raced ask got vtsls's `null`; not asked again.
			let unreadableReply = false;
			// #1639/#3187: `ensureWarmForSweep`'s readiness probe (`source:
			// "lsp_sweep_warmup"`) is the one touch that is single-server,
			// `clientScope: "primary"` and NON-collecting at the same time. Both
			// sync-confirm gates below and the per-server wait's settle-source tag
			// read the same fact, so it is derived once, here.
			const isWarmupTouch = source === "lsp_sweep_warmup";
			let tsserverSyncConfirmed: AnswerAtMerge | undefined;
			// #6547: the race asked the primary and got no answer. What the server
			// published, or did not, is then no proof of a clean file.
			let askUnanswered = false;
			let diagnosticsUnsupportedServerIds: string[] = [];
			let noDiagnosticsServerIds: string[] = [];
			if (diagnosticsMode !== "none") {
				// #6175: ask each server's declaration once, after its negotiated
				// capabilities: a pull provider or an observed publish keeps the wait.
				noDiagnosticsServerIds = spawned
					.filter((entry) => {
						try {
							return serverReportsNoDiagnostics(entry.info, {
								workspaceDiagnosticsSupport:
									entry.client.getWorkspaceDiagnosticsSupport(),
								diagnosticsPublished: this.state.diagnosticsPublished.has(
									entry.info.id,
								),
								rawCapabilityKeys: entry.client.getRawCapabilityKeys?.() ?? [],
							});
						} catch {
							// none: capability uncertainty keeps the ordinary wait.
							return false;
						}
					})
					.map((entry) => entry.info.id);
				// Resolution: env wins so users can tune the cap without rebuilding.
				// Otherwise, on the single-server hot path (primary scope), use that
				// server's own strategy budget (wait-policy/strategies.ts) so a fast server
				// (TypeScript ~1s) isn't held to a flat multi-second wait while a slow
				// one (rust-analyzer 3s) gets the time it needs — bounded by any caller
				// ceiling that exists to protect the per-edit pipeline budget (#203).
				// #573: clientScope "all" (lsp_diagnostics, lens_diagnostics_full) now
				// gets the same per-server treatment as "with-auxiliary" — each spawned
				// server (primary + any auxiliaries) is bounded by ITS OWN strategy
				// budget instead of one flat number shared by every server. This was
				// never a deliberate "all means wait for the group ceiling" semantic:
				// #203 introduced perServerTimeout only for the single-server primary
				// path and left "full"/"all" on the pre-existing flat resolution
				// ("full/cascade path unchanged"); #242 later added "with-auxiliary"
				// without revisiting "all". The one property "all" genuinely needs —
				// the touch's overall detection deadline is the SLOWEST spawned
				// server's budget, not the fastest — is unaffected: `timeoutMs` below
				// is always `Math.max(...spawned.map(timeoutFor))` regardless of which
				// timeoutFor is selected, so a slow auxiliary still gets to run to its
				// own budget before the touch is logged as timed out. What changes is
				// only that a fast server's *individual* `waitForDiagnostics` call
				// (further below) now resolves/times out against its own budget
				// instead of blocking to the flat multi-server number.
				const envWait = readEnvDiagnosticsWaitMs();
				const callerCap =
					options.maxDiagnosticsWaitMs ?? options.maxClientWaitMs;
				const modeFloor = diagnosticsMode === "full" ? 3000 : 1200;
				// #645: resolve each spawned server's "is this the first same-sweep
				// touch for it" verdict EXACTLY ONCE up front, before `perServerTimeout`
				// is defined. `SweepIndexGate.consumeFirstTouch` is side-effecting
				// (it marks the server seen), and `perServerTimeout` below is invoked
				// twice per server in this call (once to compute the overall
				// `timeoutMs` deadline, again inside the wait `Promise.all`) — calling
				// the gate directly from inside `perServerTimeout` would consume the
				// "first touch" slot on the first of those two calls and read as
				// already-warm on the second, silently shortchanging the very touch
				// that was supposed to get the full budget.
				const sweepFirstTouch = new Map<string, boolean>();
				if (options.sweepIndexGate) {
					for (const entry of spawned) {
						const strategy = getStrategy(
							entry.client.serverId,
							entry.client.getLaunchVariant?.(),
						);
						if (strategy.workspaceIndexing) {
							sweepFirstTouch.set(
								entry.client.serverId,
								options.sweepIndexGate.consumeFirstTouch(entry.client.serverId),
							);
						}
					}
				}
				// #832: workspace-indexing servers that are classified as silent on
				// clean do not benefit from the generic cold-indexing floor. Their
				// configured strategy already gives the first sweep touch a bounded
				// workspace-index budget (marksman: 1500ms), while the capability
				// classification proves that a clean push has no affirmative signal to
				// wait for. Keep this restricted to the workspace-indexing strategy:
				// TypeScript is also a silent-on-clean push server, but its cold project
				// load still needs the longer 20s floor.
				//
				// Build this from the live spawned client's capabilities rather than
				// server id alone. Missing/throwing capability data fails closed, so a
				// new or ambiguous server keeps the existing generous warm-up budget.
				const isSilentOnCleanServer = (
					entry: (typeof spawned)[number],
				): boolean => {
					try {
						const snapshot: LSPCapabilitySnapshot = {
							serverId: entry.client.serverId,
							root: entry.client.root,
							operationSupport: entry.client.getOperationSupport(),
							workspaceDiagnosticsSupport:
								entry.client.getWorkspaceDiagnosticsSupport(),
							customServer: entry.info.custom,
							diagnosticsPublished: this.state.diagnosticsPublished.has(
								entry.info.id,
							),
							diagnosticsUnsupported: this.state.diagnosticsUnsupported.has(
								entry.info.id,
							),
							advertisedCommands: entry.client.getAdvertisedCommands(),
							rawCapabilityKeys: entry.client.getRawCapabilityKeys?.() ?? [],
							launchVariant: entry.client.getLaunchVariant?.(),
						};
						return (
							classifyServerWaitTier(entry.client.serverId, snapshot) ===
							"tier3-silent"
						);
					} catch {
						// none: capability uncertainty fails closed to "not silent-on-clean":
						// the warm-up keeps its cold floor and an expired wait stays a
						// timeout, which `lsp_diagnostics_timeout` records.
						return false;
					}
				};
				const silentCleanWarmupServers = new Set<string>();
				if (options.warmupOverride && (options.warmupAttempt ?? 1) <= 1) {
					for (const entry of spawned) {
						const strategy = getStrategy(
							entry.client.serverId,
							entry.client.getLaunchVariant?.(),
						);
						if (strategy.workspaceIndexing !== true) continue;
						if (isSilentOnCleanServer(entry)) {
							silentCleanWarmupServers.add(entry.client.serverId);
						}
					}
				}
				// Each server gets its OWN deadline, bounded by the caller cap as a
				// CEILING (never a floor) — so a clean push-silent primary (typescript
				// ~1s) can't hold the whole touch to a slow auxiliary's budget, and a
				// slow aux (opengrep) can't override the per-edit cap. Resolves as soon
				// as a server publishes; this is just its individual deadline. (#242)
				const perServerTimeout = (serverId: string): number => {
					const launchVariant = spawned
						.find((entry) => entry.client.serverId === serverId)
						?.client.getLaunchVariant?.();
					const strategy = getStrategy(serverId, launchVariant);
					let strategyWait = strategy.aggregateWaitMs;
					// #645: a `workspaceIndexing` server (marksman) only needs the
					// full budget for the FIRST same-sweep touch to it — every
					// subsequent touch in this sweep uses the much shorter warm-wait
					// instead, since the one-time index build only needs to finish
					// once. `sweepFirstTouch` only has entries when a sweep gate was
					// passed in AND the strategy is marked, so a per-edit touch
					// (no gate) or an unmarked server is completely unaffected.
					const isFirstTouch = sweepFirstTouch.get(serverId);
					if (isFirstTouch === false && strategy.workspaceIndexing) {
						strategyWait =
							strategy.workspaceIndexingWarmWaitMs ??
							Math.min(300, strategyWait);
					}
					// #6161 bullet 1: a silent-on-clean server with a MEASURED
					// quiet window (`silentQuietWindowMs` in its strategy row)
					// ends a warm touch's wait at that window instead of the
					// full aggregate: on an inherited client (or one whose
					// spawn this touch joined, bullet 2) a publish that exists
					// lands inside the window for the measured population
					// (MEASUREMENT.md) — and silence past it is read by
					// `judgeSilence` rather than paid for at full budget. A
					// client this touch started itself keeps the full
					// aggregate: its silence is not yet evidence.
					const quietWindowMs = measuredQuietWindowMs(strategy);
					if (quietWindowMs !== undefined) {
						const entry = spawned.find((e) => e.client.serverId === serverId);
						if (
							entry !== undefined &&
							(clientsInheritedByTouch.has(entry.client) ||
								joinedSpawnServerIds.has(serverId))
						) {
							strategyWait = Math.min(strategyWait, quietWindowMs);
						}
					}
					if (callerCap !== undefined) {
						if (options.explicitQuery) {
							return Math.min(
								Math.max(callerCap, strategyWait > 0 ? strategyWait : 0),
								RUNTIME_CONFIG.pipeline.lspExplicitQueryMaxWaitMs,
							);
						}
						// #669: `ensureWarmForSweep`'s cold-server warm-up wants its cap
						// to act as a FLOOR (give it at least this much, possibly more
						// if the strategy already wants more) rather than the normal
						// ceiling — see `warmupOverride` doc on `LSPTouchFileOptions`.
						if (options.warmupOverride) {
							// #832: a workspace-indexing server already classified as
							// silent-on-clean uses its strategy's bounded wait on the first
							// attempt; the generic cold floor is for servers whose cold work
							// can eventually produce a push answer (notably TypeScript).
							if (silentCleanWarmupServers.has(serverId)) {
								return Math.min(
									callerCap,
									strategyWait > 0 ? strategyWait : callerCap,
								);
							}
							// #799: only the FIRST warm-up attempt for a cold server gets the
							// floor — see the `warmupAttempt` doc on `LSPTouchFileOptions`.
							if ((options.warmupAttempt ?? 1) > 1) {
								return Math.min(
									callerCap,
									strategyWait > 0 ? strategyWait : callerCap,
								);
							}
							return Math.max(callerCap, strategyWait > 0 ? strategyWait : 0);
						}
						return Math.min(
							callerCap,
							strategyWait > 0 ? strategyWait : callerCap,
						);
					}
					return strategyWait > 0 ? strategyWait : modeFloor;
				};
				let timeoutFor: (serverId: string) => number;
				if (envWait !== undefined) {
					// Env override is a single flat cap so users can tune without rebuilding.
					timeoutFor = () => envWait;
				} else if (
					(!useAllClients && spawned.length === 1) ||
					clientScope === "with-auxiliary" ||
					clientScope === "all"
				) {
					timeoutFor = perServerTimeout;
				} else {
					// Fail-safe for any future clientScope this branch hasn't been
					// taught about yet — keep the old flat resolution rather than
					// silently mis-budgeting an unrecognized scope.
					timeoutFor = () => callerCap ?? modeFloor;
				}
				// Detection deadline = the slowest individual server's budget.
				// #1459: computed over the servers actually WAITED ON. A deferred server
				// contributes no wait, so including its (typically longest) scanner budget
				// here would raise the aggregate threshold above anything that can elapse
				// and mask a real timeout on the servers that did wait.
				const timeoutMs = Math.max(
					0,
					...spawned
						.filter((e) => !deferredResyncServerIds.has(e.info.id))
						.map((e) => timeoutFor(e.client.serverId)),
				);

				// #707: evaluate the tsserver sync clean-confirm gate BEFORE the wait
				// starts. Cheap synchronous gates first (notify succeeded, collecting,
				// primary scope), then `canAskTsserver` (#6581: the advertised command,
				// never the server id, so a custom or overridden launch is asked too;
				// native TS7 is not) and the push-only mode, since a pull primary
				// answers this version through its pull. Every other server fails this
				// gate and pays nothing.
				// #3187: the warm-up touch is eligible too, though it collects
				// nothing. `collectDiagnostics` is here because a touch that discards
				// its diagnostics has nothing to carry a confirm INTO — but the warm-up
				// is not after diagnostics at all, it is after a VERDICT, and the sync
				// commands are the only thing that can hand a tier3-silent server one
				// before its whole cold-start budget lapses (measured: 6,972 ms of a
				// 20,000 ms warm-up budget, then the sweep touched the same file again
				// in 113 ms). It stays non-collecting on purpose: a collecting warm-up
				// would write this file's `lastKnownDiagnostics` from primary-scope-only
				// evidence — and an empty confirm would DELETE a previously confirmed
				// record — which is the #1470/#1493 prime hazard from a new direction.
				// #6015: the with-auxiliary scope races too. The dispatch runner uses
				// it whenever an auxiliary is enabled, which is the default, so a clean
				// edit read 1000 ms of silence as its confirm. The confirm answers for
				// the touch's one primary (`primaryEntries[0]`); the auxiliaries keep
				// their own waits and grace. #6547: so does the "all" scope, the full
				// sweep's: it read each clean file from 1000 ms of silence, which made
				// a sweep of 597 files take 435 s. Its auxiliaries are still awaited
				// in full (`pushWait` below).
				try {
					if (
						!notifyWriteTimedOut &&
						(options.collectDiagnostics === true || isWarmupTouch) &&
						(clientScope === "primary"
							? spawned.length === 1
							: clientScope === "with-auxiliary" || clientScope === "all") &&
						primaryEntries.length === 1 &&
						canAskTsserver(
							primaryEntries[0].client.getAdvertisedCommands?.(),
							primaryEntries[0].client.getLaunchVariant?.(),
						) &&
						primaryEntries[0].client.getWorkspaceDiagnosticsSupport().mode ===
							"push-only"
					) {
						tsserverSyncEligible = true;
					}
				} catch {
					// A client whose capability read throws is not asked: the touch stays
					// unconfirmed, as before the question existed.
				}

				const waitStartedAt = Date.now();
				// R8 (#714): on the with-auxiliary path, apply a bounded aux grace so a
				// slow auxiliary no longer holds the push wait to its own deadline.
				// Primary waits resolve on their own per-server budget; once ALL primaries
				// have settled the auxiliaries get at most auxGraceMs before we proceed.
				// The "all" and "primary" scopes have no grace: they await every wait.
				//
				// "Primary" here = a server whose LSPServerInfo.role is not "auxiliary".
				// In the with-auxiliary spawn list, `getClientForFile` returns the
				// language-primary entry first and `getAuxiliaryClientsForFile` appends
				// the rest — but we use info.role rather than position so the logic is
				// correct even if ordering shifts in the future.
				//
				// #6015: the #707 tsserver sync confirm decides the primaries' phase
				// (`primaryDecided` below); this grace starts once that phase is
				// decided, by the confirm or, when it failed, the primaries' waits.
				// #1458 S4: also gated on `collectDiagnostics` — a non-collecting
				// with-auxiliary touch has nothing to carry the aux wait's result
				// INTO (its diagnostics are discarded either way), so paying up to
				// `auxCeilingMs` of extra latency for it buys nothing. Both current
				// callers (`getDiagnostics`'s with-auxiliary path and the cascade's
				// collecting touch) already pass `collectDiagnostics: true`, so this
				// is latent-today defense, not a behavior change — but a future
				// non-collecting with-auxiliary caller must not silently inherit the
				// full aux-grace cost for diagnostics it's about to throw away.
				const hasTouchAuxiliaries =
					clientScope === "with-auxiliary" &&
					options.collectDiagnostics === true &&
					spawned.some((e) => isAuxiliary(e.info));
				if (spawned.some((entry) => entry.info.custom === true)) {
					try {
						const snapshotHook = options.hook ?? "tool_result_edit";
						const snapshotBudget =
							hookDeadlineAt === undefined
								? HOOK_WALL_BUDGET_MS.tool_result_edit
								: Math.max(0, hookDeadlineAt - Date.now());
						const snapshots = await bounded(
							this.getCapabilitySnapshots(filePath),
							{
								ms: snapshotBudget,
								signal: getAmbientAbortSignal(),
								shutdownSignal: this.shutdownController.signal,
								hook: snapshotHook,
								label: `getCapabilitySnapshots:${filePath}`,
							},
						);
						if (snapshots !== undefined) {
							diagnosticsUnsupportedServerIds = spawned
								.filter(
									(entry) =>
										classifyServerWaitTier(
											entry.info.id,
											snapshots.find((s) => s.serverId === entry.info.id),
										) === "diagnostics-unsupported",
								)
								.map((entry) => entry.info.id);
						}
					} catch {
						// Capability uncertainty fails closed and retains the wait.
					}
				}

				// Per-server wait promises (each already bounded by its own
				// perServerTimeout — unchanged from before R8).
				let pressureSnapshots: LSPCapabilitySnapshot[] = [];
				if (shouldPreferPullOnlyDiagnostics()) {
					try {
						pressureSnapshots = await this.getCapabilitySnapshots(filePath);
					} catch {
						// Fail-open: missing capability state keeps today's push fallback.
					}
				}
				const configuredAuxCeilingMs = readEnvAuxGraceMs();
				const perServerDeclaredTimeouts = spawned.map((entry) =>
					timeoutFor(entry.client.serverId),
				);
				const perServerWaitTimeouts = spawned.map((entry, entryIndex) => {
					const declaredServerTimeout = perServerDeclaredTimeouts[entryIndex];
					const observedSpawnMs = getSuccessfulLspSpawnDurationMs(
						entry.client.serverId,
					);
					return hasTouchAuxiliaries &&
						isAuxiliary(entry.info) &&
						coldAuxiliaryServerIds.has(entry.client.serverId) &&
						(configuredAuxCeilingMs !== undefined ||
							(observedSpawnMs !== undefined && observedSpawnMs > 0))
						? auxWaitBudgetMs(
								entry.client.serverId,
								true,
								configuredAuxCeilingMs,
								declaredServerTimeout,
							)
						: perServerDeclaredTimeouts[entryIndex];
				});
				const firstContactCutOffServerIds = new Set<string>();
				const firstContactErroredServerIds = new Set<string>();
				// #5306: PRIMARIES whose client wait RETURNED "deadline-expired" and
				// whose silence is not a clean answer. The verdict below reads this
				// outcome, not only the elapsed time, which misses a lapse that ends
				// before the slowest server's budget: a pull stops at its own 10 s cap
				// inside a 30 s `waitMs` or after a failed pull, and a push primary
				// lapses its own budget while opengrep's larger one still runs.
				// A silent-on-clean (`tier3-silent`) primary is left out: its silence
				// within its budget is its clean answer, and scope "with-auxiliary" has
				// no silent-clean gate to restore it. An auxiliary is left out: its
				// lapse is a named coverage gap (#1549), never the touch's timeout.
				const expiredWaitServerIds = new Set<string>();
				// #5895 r9: the primaries among them whose wait ended without a
				// lapse: the client died ("client-died"), or (r10) a shared
				// first-contact probe ended unmeasured. Unanswered like a lapse,
				// silent-on-clean included (a dead server's silence answers nothing),
				// but nothing timed out: they write no timeout record. A death has its
				// own (`lsp_server_unexpected_exit`, the #1969 close entry, or the
				// `lsp_client_shutdown` row of a teardown we asked for).
				const unlapsedWaitServerIds = new Set<string>();
				// #5911 r2 (F3): every server, auxiliaries included, whose own wait
				// settled "client-died". It is unlapsed too, so a dead auxiliary is
				// never charged a timeout, and both auxiliary outcome rows label it
				// "died", never "silent" (a scanner that had the bytes and said nothing).
				const diedWaitServerIds = new Set<string>();
				// #5911 r3 (G2): every server whose own wait settled "aborted", the
				// caller's abort ending it before its budget. Both auxiliary outcome
				// rows read it, so an aborted wait is never labelled "silent" (which
				// means the server's own budget lapsed with nothing published).
				const abortedWaitServerIds = new Set<string>();
				// #6506: the server has nothing to say about these bytes.
				const notCoveredWaitServerIds = new Set<string>();
				// #5895 r10 (CodeRabbit AKf0K): custom servers whose first-contact
				// probe ended without measuring the server's silence (a death, a
				// race loser's cancel, a caller abort, or a value the probe does not
				// know). The primary path's latch reads this set; the touch-level
				// latch loop can run before a cut first-contact AUXILIARY's probe
				// ends, so that auxiliary is still latched as on master (#5911 state
				// table row 9, R-auxlatch).
				const firstContactUnmeasuredServerIds = new Set<string>();
				/** #6547: the primary was asked, did not answer, and published no error. */
				const onlyAskSettles = (entry: (typeof spawned)[number]): boolean =>
					askUnanswered &&
					entry === primaryEntries[0] &&
					publicationLeavesErrorsOpen(entry.client.getDiagnostics(filePath));
				const answeredForThisTouch = (
					entry: (typeof spawned)[number],
				): boolean => {
					if (onlyAskSettles(entry)) return false;
					// #6015: the sync confirm answered for the primary it raced, which
					// published nothing.
					if (
						tsserverSyncConfirmed !== undefined &&
						entry === primaryEntries[0]
					)
						return true;
					const baseline = diagnosticBaselines.get(entry.client);
					const currentPathVersion = readPathVersion(entry.client);
					if (
						auxiliaryPublicationEvidence({
							bindingMatchesContent: false,
							baseline,
							currentPathVersion,
						})
					) {
						return true;
					}
					try {
						return (
							entry.client.getAllDiagnostics?.().has(normalizedPath) === true
						);
					} catch {
						return false;
					}
				};
				/**
				 * The one answer to "what did this auxiliary say about these bytes?"
				 * once its wait is over (#6512 V1). The grace row, the aggregate row and
				 * the lapse below all read it; each used to decide for itself, and they
				 * disagreed about a file the scanner skips. `raced` is false when our
				 * grace timer ended the wait.
				 */
				const auxWaitRow = (serverId: string, raced = true) => {
					const { client } = spawned.find((e) => e.info.id === serverId)!;
					const stampEvidence = {
						bindingMatchesContent: false,
						baseline: diagnosticBaselines.get(client),
						currentPathVersion: readPathVersion(client),
						raced,
					};
					const covers = auxCoversThisContent(serverId);
					const published = auxiliaryPublicationEvidence({
						...stampEvidence,
						earlierSendMayAnswer: auxEarlierSendMayAnswer(serverId),
						stored: storedAuxAnswer(serverId),
					});
					const outcome = (): AuxiliaryWaitOutcome => {
						// #1459: never sent these bytes and not waited on, so not "silent".
						if (deferredResyncServerIds.has(serverId)) return "deferred";
						if (!raced) return "cut_off";
						if (published) return "answered";
						// #6041: the stamp moved while an earlier send was still owed, so it
						// may be that send's late answer. Only a content binding then ties
						// the publication to this send.
						if (auxiliaryPublicationEvidence(stampEvidence))
							return covers ? "answered" : "unbound";
						if (diedWaitServerIds.has(serverId)) return "died";
						if (abortedWaitServerIds.has(serverId)) return "aborted";
						if (notCoveredWaitServerIds.has(serverId)) return "not_covered";
						return "silent";
					};
					return {
						serverId,
						outcome: outcome(),
						// #1493, #2914: binding only. The stamp already decided the outcome
						// and must not re-admit the row here.
						publishedThisContent: covers,
						publishedCount: auxPublishedCount(client, published || covers),
						// #6060 review F3: the backlog at the send, so a path whose backlog
						// stays is told from one that drains.
						owedSends: auxOwedSends(serverId),
					};
				};
				const perServerRaceBudgets = spawned.map((entry, entryIndex) => {
					return hasTouchAuxiliaries && isAuxiliary(entry.info)
						? auxWaitBudgetMs(
								entry.client.serverId,
								coldAuxiliaryServerIds.has(entry.client.serverId),
								configuredAuxCeilingMs,
								perServerDeclaredTimeouts[entryIndex],
							)
						: perServerDeclaredTimeouts[entryIndex];
				});
				// #5895 r6: when the #707 sync confirm answers this touch, its signal
				// cancels the primary's push wait. Before the ceiling clamp an
				// over-ceiling wait budget armed as 1 ms and died at once; clamped, an
				// uncleared wait holds a referenced deadline timer (and its listeners)
				// for up to 24.8 days. When the sync confirm fails the push wait
				// decides on its own budget, and the signal is aborted only once it
				// has, so the settled wait takes it as a no-op. #6015: only the raced
				// primary (`primaryEntries[0]`) takes it; on the with-auxiliary scope
				// an auxiliary's wait keeps running into its grace.
				const syncRaceCancel = tsserverSyncEligible
					? new AbortController()
					: undefined;
				const syncRaceSignalOptions = syncRaceCancel && {
					cancelSignal: syncRaceCancel.signal,
				};
				// R8's aux-grace race has the same loser shape (#5895 r6): an aux cut
				// off at the grace keeps its own clamped deadline timer armed. Each
				// auxiliary gets its own cancel handle, aborted only when the grace
				// decides cut_off (a settled wait takes it as a no-op).
				const auxRaceCancels = hasTouchAuxiliaries
					? new Map<number, AbortController>()
					: undefined;
				if (auxRaceCancels) {
					for (let auxIndex = 0; auxIndex < spawned.length; auxIndex++) {
						if (isAuxiliary(spawned[auxIndex]!.info)) {
							auxRaceCancels.set(auxIndex, new AbortController());
						}
					}
				}
				// Primary confirmation deadlines start when the waits arm.
				const waitArmedAt = Date.now();
				// #6508: one look at the held documents for all of this touch's waits.
				// The full pass, not the one this touch started: that one reads 64
				// documents, sends 4 changes, and runs at most every 10 s.
				let heldDocumentsSynced: Promise<boolean> | undefined;
				const syncHeldDocuments = (): Promise<boolean> =>
					(heldDocumentsSynced ??= this.sweepDocumentDrift({
						force: true,
						full: true,
					}).then(
						(pass) => pass?.failed === 0,
						// none: the wait keeps its whole budget, as before #6508.
						() => false,
					));
				const perServerWaits = spawned.map((entry, entryIndex) => {
					if (
						this.state.diagnosticsUnsupported.has(entry.info.id) ||
						diagnosticsUnsupportedServerIds.includes(entry.info.id)
					) {
						return Promise.resolve(undefined);
					}
					// #6175: a declared no-diagnostics primary is not waited on, and its
					// outcome is the one a timed-out primary produces on master. Mark it
					// expired+unlapsed so the wait-outcome block derives that outcome
					// without recording a timeout it did not have.
					if (noDiagnosticsServerIds.includes(entry.info.id)) {
						if (!isAuxiliary(entry.info)) {
							expiredWaitServerIds.add(entry.info.id);
							unlapsedWaitServerIds.add(entry.info.id);
						}
						return Promise.resolve(undefined);
					}
					// #1459: a DEFERRED server never received this content, so its version
					// can never advance past the baseline — waiting on it burns its whole
					// budget and would flip the touch to `inconclusive`, discarding a
					// primary answer that IS trustworthy. It contributes no wait; the
					// coverage gap below is what reports its absence.
					if (deferredResyncServerIds.has(entry.info.id)) {
						return Promise.resolve(undefined);
					}
					const serverTimeout = perServerWaitTimeouts[entryIndex];
					// #1531: a per-path baseline. `clientWaitForDiagnostics` compares it
					// against this path's own publication stamp, so a sibling file's
					// publication on a shared client can no longer end this wait before the
					// server's own budget lapses — which is what kept the outcome labels
					// honest (`cut_off` means our grace won, `silent` means the server's own
					// budget lapsed with nothing published).
					const baseline = diagnosticBaselines.get(entry.client);
					const waitCancelSignal =
						(entry === primaryEntries[0]
							? syncRaceSignalOptions?.cancelSignal
							: undefined) ?? auxRaceCancels?.get(entryIndex)?.signal;
					// #5911: the caller's abort as this touch captured it at entry,
					// handed to the wait so a hook that cleared the ambient slot before
					// the arm cannot leave it on its full deadline.
					const waitCancelOptions = (waitCancelSignal || touchAbortSignal) && {
						...(waitCancelSignal && { cancelSignal: waitCancelSignal }),
						...(touchAbortSignal && { abortSignal: touchAbortSignal }),
					};
					const pullOnly =
						classifyServerWaitTier(
							entry.client.serverId,
							pressureSnapshots.find(
								(snapshot) => snapshot.serverId === entry.client.serverId,
							),
						) === "pull-capable";
					// #1639: `ensureWarmForSweep`'s readiness probe (`source:
					// "lsp_sweep_warmup"`, `collectDiagnostics: false`) runs a real pull
					// round trip on this same file, then the sweep's real touch follows
					// immediately after — two legitimate settle observations for one
					// file, not a duplicate. Tag the warm-up one distinctly so a
					// consumer can tell them apart instead of double-counting. Omitted
					// (rather than passed as "pull") on the common path — the client
					// already defaults to "pull", and existing tests assert the exact
					// argument list `waitForDiagnostics` is called with. #3187: derived
					// once above, next to the sync-confirm gate that reads the same fact.
					// #743: per-server — a server we DID push to still gets the
					// version-baseline wait even when a sibling was debounced away.
					const waitForDiagnostics = (
						cancelOptions = waitCancelOptions,
						timeoutMs = serverTimeout,
					): ReturnType<typeof entry.client.waitForDiagnostics> => {
						// #5940 F12/F13: every wait names the touch's own abort,
						// undefined included, so the client never falls back to the
						// ambient slot another hook may have set since entry. A probe's
						// own `abortSignal` in `cancelOptions` still wins.
						const signalOptions = {
							abortSignal: touchAbortSignal,
							...(notifySkippedServerIds.has(entry.info.id) && {
								syncHeldDocuments,
							}),
							...cancelOptions,
						};
						// #6627: a server that is asked owes its answer from the ask, not
						// from that save, so it keeps the whole budget.
						const asked =
							entry.client.getWorkspaceDiagnosticsSupport().mode === "pull";
						const answerDueMs =
							timeoutMs === undefined
								? 0
								: Math.min(
										timeoutMs,
										lastSaveAt(entry) + timeoutMs - Date.now(),
									);
						// #6495: a helper whose stored answer covers these bytes, and
						// which was sent nothing, has nothing to wait for, unless a
						// later save of another file may still change it (#6294).
						return (
							notifySkippedServerIds.has(entry.info.id) &&
							answerDueMs <= 0 &&
							auxCoversThisContent(entry.info.id)
								? Promise.resolve(undefined)
								: (!notifySkippedServerIds.has(entry.info.id) ||
											answerDueMs > 0) &&
									  Number.isFinite(baseline)
									? entry.client.waitForDiagnostics(
											filePath,
											answerDueMs > 0 && !asked ? answerDueMs : timeoutMs,
											{
												minVersion: baseline,
												...(pullOnly && { pullOnly: true }),
												...(isWarmupTouch && {
													pullSettleSource: "pull-warmup",
												}),
												...signalOptions,
											},
										)
									: pullOnly
										? entry.client.waitForDiagnostics(filePath, timeoutMs, {
												pullOnly: true,
												...(isWarmupTouch && {
													pullSettleSource: "pull-warmup",
												}),
												...signalOptions,
											})
										: isWarmupTouch
											? entry.client.waitForDiagnostics(filePath, timeoutMs, {
													pullSettleSource: "pull-warmup",
													...signalOptions,
												})
											: // #5940 F13: a debounced push-only touch lands here
												// too, so it names the touch's abort like every branch.
												entry.client.waitForDiagnostics(
													filePath,
													timeoutMs,
													signalOptions,
												)
						).then((outcome) => {
							// #5895 r9: fail closed. Only an answer and a race loser's
							// "cancelled" (another answer won) skip the mark; a void from a
							// client that reports no outcome keeps the elapsed-time verdict
							// below. "client-died" and any value not listed here read as
							// unanswered; only a lapse can be a silent-on-clean answer.
							const unanswered =
								outcome !== undefined &&
								outcome !== "answered" &&
								outcome !== "cancelled";
							// #5911 r3 (G4): a wait the grace cancelled, or the caller's
							// abort ended, never lapsed, so it writes no timeout count. Its
							// coverage gap is unchanged: the auxiliary outcome row is decided
							// from evidence, not from here.
							if (outcome === "cancelled" || outcome === "aborted") {
								unlapsedWaitServerIds.add(entry.info.id);
							}
							if (outcome === "aborted") {
								abortedWaitServerIds.add(entry.info.id);
							}
							if (
								entry.client.readinessBlock?.()?.reason === "server-load-failed"
							) {
								unlapsedWaitServerIds.add(entry.info.id);
							}
							if (outcome === "client-died") {
								unlapsedWaitServerIds.add(entry.info.id);
								diedWaitServerIds.add(entry.info.id);
							}
							if (outcome === "not-covered") {
								unlapsedWaitServerIds.add(entry.info.id);
								notCoveredWaitServerIds.add(entry.info.id);
							}
							// #6055: a silent-on-clean primary's lapse is recorded like any
							// other. Whether its silence is clean is `judgeSilence`'s question,
							// asked by the clean-confirm gates; skipping the record here (#5306)
							// read an edit that kept its error clean whenever an auxiliary's
							// budget outlasted the primary's.
							if (unanswered && !isAuxiliary(entry.info)) {
								expiredWaitServerIds.add(entry.info.id);
								// #5487: it lapsed while the server still announced it was
								// loading, so the verdict names that, not a silent server.
								const block = entry.client.readinessBlock?.(filePath);
								if (block?.reason === "server-loading") {
									loadingExpiredServerIds.add(entry.info.id);
								} else if (block?.reason === "server-load-failed") {
									loadFailedExpiredServerIds.add(entry.info.id);
									loadFailureDetail ??= block.detail;
								}
							}
							return outcome;
						});
					};
					const firstContact =
						entry.info.custom === true &&
						!this.state.diagnosticsPublished.has(entry.info.id) &&
						!this.state.diagnosticsUnsupported.has(entry.info.id) &&
						entry.client.getWorkspaceDiagnosticsSupport().mode !== "pull";
					if (!firstContact) return waitForDiagnostics().catch(() => undefined);

					let shared = this.firstContactWaits.get(entry.info.id);
					if (!shared) {
						const controller = new AbortController();
						// Both inputs are present: combineAbortSignals returns a signal.
						const probeSignal = combineAbortSignals(
							controller.signal,
							this.shutdownController.signal,
						) as AbortSignal;
						const probe = {
							controller,
							readers: 0,
							// The shared wait never reads its creator's Escape or hook race.
							result: withDeadline(
								untilAborted(
									waitForDiagnostics({
										abortSignal: probeSignal,
									}),
									probeSignal,
									"aborted" as const,
								),
								{ ms: serverTimeout, onTimeout: "undefined" },
							)
								.then((outcome) => {
									logLatency({
										type: "phase",
										phase: "lsp_first_contact_probe_end",
										filePath: normalizedPath,
										durationMs: 0,
										metadata: {
											serverId: entry.info.id,
											outcome:
												outcome ??
												(answeredForThisTouch(entry)
													? "answered"
													: "deadline-expired"),
										},
									});
									if (
										outcome !== undefined &&
										outcome !== "answered" &&
										outcome !== "deadline-expired"
									)
										return "unmeasured" as const;
									if (answeredForThisTouch(entry)) return "answered" as const;
									// #5940 (F16): a failed workspace load measured nothing about
									// publishing, so it latches nothing.
									if (
										entry.client.readinessBlock?.()?.reason ===
										"server-load-failed"
									)
										return "unmeasured" as const;
									// #6073: a server that registered its pull during the probe has
									// a pull provider. Its lapse is a slow pull, not a server
									// without diagnostics.
									if (
										entry.client.getWorkspaceDiagnosticsSupport().mode ===
										"pull"
									)
										return "unmeasured" as const;
									// #5940 (F10): a replacement process re-armed first contact
									// while this probe ran. Its silence measured the process it
									// replaced, so it latches nothing for the new one.
									if (this.firstContactWaits.get(entry.info.id) !== probe)
										return "unmeasured" as const;
									// #5940 (F18): a declined latch means the server publishes
									// (another file's publication), so the probe answers for the
									// server and each reader runs its own per-file check.
									return this.latchDiagnosticsUnsupported(entry.info.id)
										? ("silent" as const)
										: ("answered" as const);
								})
								.catch(() => {
									logLatency({
										type: "phase",
										phase: "lsp_first_contact_probe_end",
										filePath: normalizedPath,
										durationMs: 0,
										metadata: { serverId: entry.info.id, outcome: "errored" },
									});
									return "errored" as const;
								})
								.finally(() => {
									if (this.firstContactWaits.get(entry.info.id) === probe)
										this.firstContactWaits.delete(entry.info.id);
								}),
						};
						shared = probe;
						this.firstContactWaits.set(entry.info.id, probe);
					}
					shared.readers++;
					const reader = shared;
					const callerDone = new AbortController();
					const readStartedAt = Date.now();
					const reading = untilAborted(
						reader.result,
						combineAbortSignals(
							touchAbortSignal,
							waitCancelSignal,
							callerDone.signal,
						),
						"unmeasured" as const,
					).then((outcome) =>
						// #5940 (F6): the probe answers whether the server publishes at
						// all, never whether this file is clean. A sharer whose own file
						// has no publication yet waits for it on its own wait, for the
						// rest of its budget, and the per-file evidence decides.
						outcome === "answered" && !answeredForThisTouch(entry)
							? waitForDiagnostics(
									{
										...waitCancelOptions,
										// Both inputs are present: a signal comes back.
										cancelSignal: combineAbortSignals(
											waitCancelSignal,
											callerDone.signal,
										) as AbortSignal,
									},
									Math.max(
										0,
										(serverTimeout ?? 0) - (Date.now() - readStartedAt),
									),
								).then(
									() => outcome,
									() => {
										// none: read as errored, the touch names this server
										// unanswered and stays inconclusive, with no timeout row.
										return "errored" as const;
									},
								)
							: outcome,
					);
					const callerWait =
						hookDeadlineAt === undefined
							? reading
							: withDeadline(reading, {
									ms: Math.max(0, hookDeadlineAt - Date.now()),
									onTimeout: "undefined",
								});
					return callerWait
						.then((outcome) => {
							if (outcome === undefined) {
								firstContactCutOffServerIds.add(entry.info.id);
								if (!isAuxiliary(entry.info)) {
									expiredWaitServerIds.add(entry.info.id);
									unlapsedWaitServerIds.add(entry.info.id);
								}
							} else if (outcome === "errored") {
								firstContactErroredServerIds.add(entry.info.id);
								// #5940 (F9): an error is no lapse: no timeout record.
								unlapsedWaitServerIds.add(entry.info.id);
							} else if (outcome === "unmeasured") {
								firstContactUnmeasuredServerIds.add(entry.info.id);
								// Every touch sharing the probe reads it as the touch that
								// started it does: unanswered, and no timeout to record.
								if (!isAuxiliary(entry.info)) {
									expiredWaitServerIds.add(entry.info.id);
									unlapsedWaitServerIds.add(entry.info.id);
								}
							}
							return undefined;
						})
						.finally(() => {
							callerDone.abort();
							if (--reader.readers === 0) {
								if (this.firstContactWaits.get(entry.info.id) === reader)
									this.firstContactWaits.delete(entry.info.id);
								reader.controller.abort();
							}
						});
				});

				// #6015: the primaries' phase: every non-auxiliary wait. The #707 sync
				// confirm decides it on every scope, and the auxiliary grace starts
				// once it is decided.
				const primaryPhase: Promise<void> = Promise.all(
					perServerWaits.filter((_, i) => !isAuxiliary(spawned[i].info)),
				).then(() => {});
				const primaryDecided: Promise<void> = tsserverSyncEligible
					? (async () => {
							// #707: a silent-on-clean server never answers a clean file, so
							// rather than burning the push wait's whole budget, the raced
							// primary is asked through tsserver's sync commands. They return
							// the file's real syntactic and semantic state, so a dirty answer
							// is surfaced, never discarded.
							//
							// #6015 r2, the identity rule: the sync's answer is the raced
							// primary's whenever the sync answers, and the push decides only
							// after the sync failed. The request is sent after this touch's
							// didChange on the one ordered channel, and the seam refuses the
							// answer once another text was sent (#6549). A publish carries
							// no version, and tsserver's publish for an earlier edit can
							// land after this touch's didChange (the sync answered that
							// edit and cancelled its wait, so nothing consumed it): it
							// settled this push wait as the answer, a dirty edit read clean and a clean edit read the old
							// error. So the push no longer wins a race.
							//
							// #6175: so the request goes out at once, right behind the
							// didChange. The push wait runs beside it and decides only if
							// the sync fails.
							const primaryClient = primaryEntries[0].client;
							try {
								// Bounded by the raced primary's own budget (the touch takes no
								// longer than it would have waited) and the hook's or the
								// caller's reply deadline. #6172: when THIS touch spawned the
								// primary, a cold tsserver program build cannot answer inside
								// that push budget (field: 1,000 ms timeout, then the
								// end-of-wait retry confirmed at 1.6-3.7 s), so the race runs
								// to its measured bound (the typescript row's
								// `coldSpawnSyncConfirmMs`); the push wait still lapses at its
								// own budget. Warm and joined touches keep the
								// budget-to-budget bound above.
								const primaryBudgetMs =
									perServerWaitTimeouts[spawned.indexOf(primaryEntries[0]!)]!;
								const coldSyncBoundMs = spawnedByThisTouchServerIds.has(
									primaryClient.serverId,
								)
									? getStrategy(
											primaryClient.serverId,
											primaryClient.getLaunchVariant?.(),
										).coldSpawnSyncConfirmMs
									: undefined;
								const primaryDeadlineAt =
									waitArmedAt + Math.max(primaryBudgetMs, coldSyncBoundMs ?? 0);
								const answer =
									touchAbortSignal?.aborted === true
										? undefined
										: await attemptTsserverSyncDiagnostics(
												filePath,
												tsserverSyncChannel(
													primaryClient,
													syncDeadlineAt === undefined
														? primaryDeadlineAt
														: Math.min(primaryDeadlineAt, syncDeadlineAt),
													touchAbortSignal,
												),
												contentHash,
												() => {
													unreadableReply = true;
												},
											);
								if (answer === undefined) {
									// Unavailable, failed, cut at the deadline or aborted. A server
									// that cannot be asked is decided by the push wait on its own
									// budget. For one that can (#6547), the push wait ends, and
									// without a published error the end-of-wait fallback below asks
									// once more. #6581: a reply this module cannot read (vtsls)
									// is a server that cannot be asked.
									askUnanswered =
										!unreadableReply &&
										primaryClient
											.getAdvertisedCommands()
											.includes(TSSERVER_REQUEST_COMMAND);
									await primaryPhase;
									return;
								}
								tsserverSyncConfirmed = {
									diags: answer,
									publishedAt: Date.now(),
								};
								// #707: a definitive answer well under the push-wait budget.
								// Not a timeout, not inconclusive. #6015: written when it
								// answers, before any auxiliary grace, against the raced
								// primary's own budget.
								const syncWaitedMs = Date.now() - waitStartedAt;
								const syncBudgetMs = timeoutFor(primaryClient.serverId);
								logLatency({
									type: "phase",
									phase: "lsp_tsserver_sync_confirm",
									filePath: normalizedPath,
									durationMs: syncWaitedMs,
									metadata: {
										source,
										serverId: primaryClient.serverId,
										clientScope,
										diagnosticsMode,
										mode: "race",
										confirmedDiagnosticCount: answer.length,
										budgetMs: syncBudgetMs,
										savedVsBudgetMs: Math.max(0, syncBudgetMs - syncWaitedMs),
									},
								});
							} finally {
								// #5895 r6: the primary's wait is cancelled once the confirm
								// decided, so its deadline timer and listeners go with it. After
								// a failed sync it has settled already; the wait's own listener
								// removal makes the abort a no-op on a settled wait.
								syncRaceCancel?.abort();
							}
						})()
					: primaryPhase;

				// The push wait — same per-server budget composition as before #707.
				const pushWait: Promise<void> = hasTouchAuxiliaries
					? (() => {
							// Aux waits: auxiliary servers (advisory).
							const auxWaits = perServerWaits
								.map((p, i) =>
									isAuxiliary(spawned[i].info)
										? {
												promise: p,
												serverId: spawned[i].info.id,
												client: spawned[i].client,
												budgetMs: perServerRaceBudgets[i],
												root: spawned[i].client.root ?? filePath,
												// #5895 r6: the grace-cut cancel for this aux's loser wait.
												cancel: auxRaceCancels?.get(i),
											}
										: null,
								)
								.filter(
									(
										x,
									): x is {
										promise: Promise<void | undefined>;
										serverId: string;
										root: string;
										client: (typeof spawned)[number]["client"];
										budgetMs: number;
										cancel: AbortController | undefined;
									} => x !== null,
								);
							// After all primaries settle, use the same per-auxiliary budget
							// that bounded its own diagnostic wait. Warm acquisitions retain
							// the 2000ms ceiling; cold acquisitions include observed startup.
							// Late aux results are dropped from this wait. A later unchanged-
							// content read may carry a SHA-256-bound cache publication before its
							// resync clears the cache; changed or unknown content never replays.
							// Aux servers that answer within the grace are included automatically since
							// their waitForDiagnostics already resolved. The cut-off server ids
							// are logged in the latency metadata (lsp_touch_file phase, field
							// `auxCutOffServerIds`).
							return primaryDecided.then(async () => {
								if (auxWaits.length === 0) return;
								const auxWaitStartedAt = Date.now();
								const outcomes = await Promise.all(
									auxWaits.map(async (aux) => {
										const { budgetMs } = aux;

										let timer: ReturnType<typeof setTimeout> | undefined;
										const timeout = new Promise<false>((resolve) => {
											timer = setTimeout(() => resolve(false), budgetMs);
											if (typeof timer === "object" && "unref" in timer) {
												timer.unref?.();
											}
										});
										const raced = await Promise.race([
											aux.promise.then(() => true as const),
											timeout,
										]);
										if (timer) clearTimeout(timer);
										// #5895 r6: when the grace cut this aux off, its own wait is
										// the race's loser — cancelled like the #707 sync loser. A
										// settled wait takes the abort as a no-op.
										if (!raced) aux.cancel?.abort();
										// #1458 S1: `waitForDiagnostics` RESOLVES on its own timeout
										// (client.ts) — it never rejects, and a silent scanner that
										// published nothing looks identical, promise-wise, to one
										// that answered. `raced === true` only means "the promise
										// settled before our timer fired"; it is not proof anything
										// was published. `auxWaitRow` decides from evidence instead:
										// did this aux's `diagnosticsVersion` advance past the
										// pre-notify baseline captured before the wait started?
										//   - raced === false            → "cut_off" (our timer won;
										//     the aux's own wait never got to answer for itself).
										//   - raced === true, no evidence → "silent" (the aux's own
										//     wait gave up within its budget with nothing to report —
										//     NOT the same as having answered).
										//   - raced === true, evidence   → "answered" (a fresh
										//     publication actually landed for this touch).
										//
										// #1531: the evidence is read PER PATH. The global
										// `diagnosticsVersion` advances for every file this client
										// publishes, so a concurrent touch of an unrelated file used to
										// hand this one an unearned "answered" row. The per-path stamp
										// carries the global counter's value at store time, so the
										// comparison stays monotonic across cache evictions while
										// ignoring sibling paths.
										const elapsedMs = Date.now() - auxWaitStartedAt;

										return {
											...auxWaitRow(aux.serverId, raced),
											budgetMs,
											elapsedMs,
											// #1458 S3: elapsed measured from BEFORE the primary wait
											// (waitStartedAt), not just from auxWaitStartedAt — this is
											// what lets a latency row validate the ~1.3s warm-scanner
											// figure the 2000ms ceiling was set from; `elapsedMs` alone
											// only covers the POST-primary aux phase.
											elapsedSinceNotifyMs: Date.now() - waitStartedAt,
										};
									}),
								);
								const unfinished = outcomes
									.filter((outcome) => outcome.outcome === "cut_off")
									.map((outcome) => outcome.serverId);
								if (unfinished.length > 0) auxCutOffServerIds = unfinished;
								// #1493: one policy over both no-answer shapes. Lives in
								// diagnostic-binding.ts so no consumer re-derives the rule from
								// an outcome string.
								const uncovered = auxiliaryCoverageGap(outcomes);
								if (uncovered.length > 0) auxUnconfirmedServerIds = uncovered;
								// #2001/#2002 collect-later: an auxiliary with NO publication
								// evidence for this content (`cut_off` — our grace timer won; or
								// `silent` — its own budget lapsed with nothing published) may still
								// publish into its client cache seconds later. Mark the pair so the
								// NEXT turn_end can probe the cache and deliver the late findings
								// instead of dropping them on the floor. Exclusions mirror the
								// coverage-gap policy: `answered` already rode along, a #1493-exempt
								// scanner's stored findings are bound to exactly these bytes (its
								// answer is already carried), and DEFERRED servers never received
								// this content at all (#1459) — their cache describes the PREVIOUS
								// revision and probing it would replay stale findings.
								const collectLaterServerIds = outcomes
									.filter(
										(o) =>
											!o.publishedThisContent &&
											(o.outcome === "cut_off" ||
												o.outcome === "silent" ||
												// #5911 r2: was labelled silent, and keeps its mark.
												o.outcome === "died" ||
												// #5911 r3: labelled aborted, and keeps the silent mark.
												o.outcome === "aborted") &&
											// #2324 R2-A/R3-A: ast-grep's napi fallback is a
											// SECOND producer of coverage for this exact pair,
											// dispatched CONCURRENTLY with this whole touch
											// (dispatcher.ts's Promise.all groups) — not just
											// concurrently with this wait. On a COLD touch,
											// getClientsForFile's spawn+handshake (above, before
											// waitStartedAt is ever captured) can itself take
											// long enough that napi's near-instant Gate-B check
											// records coverage BEFORE waitStartedAt — the
											// issue's own 68ms race shape. Baseline on startedAt
											// instead: stamped at touchFile's own entry, before
											// ANY spawn work, so it is the earliest instant this
											// touch's own napi run could possibly predate. Still
											// excludes a stale record from an EARLIER touch,
											// which is all the staleness guard needs.
											!(
												o.serverId === "ast-grep" &&
												napiFallbackCoveredSince(filePath, startedAt)
											),
									)
									.map((o) => o.serverId);
								if (collectLaterServerIds.length > 0) {
									lateDeliveryServerIds = collectLaterServerIds;
									// #3482: the baseline is this touch's entry, before any
									// spawn or notify, not the end of this wait (an edit
									// inside the wait would predate it); the scanner was
									// sent `content`, so any later disk edit is stale. Each
									// pair is also bound to the backlog its scanner still
									// had to publish.
									for (const serverId of collectLaterServerIds) {
										markPendingAuxiliaryCoverage(
											filePath,
											[serverId],
											startedAt,
											undefined,
											undefined,
											captureAuxPublicationBacklog(
												auxWaits.find((aux) => aux.serverId === serverId)
													?.client,
												filePath,
											),
											undefined,
											options.sessionId,
										);
									}
								}
								for (const { serverId, outcome } of outcomes) {
									if (outcome === "not_covered")
										markUnpublishedScan(
											filePath,
											serverId,
											startedAt,
											options.sessionId,
										);
								}
								logLatency({
									type: "phase",
									phase: "lsp_aux_wait_outcome",
									filePath: normalizedPath,
									durationMs: Date.now() - auxWaitStartedAt,
									// #1533: `waitShape` names the producer, because the aggregate
									// path emits the same row with the same outcome vocabulary
									// minus `cut_off`. A field query that sees only `silent` rows
									// must be able to tell "our ceiling was in play" from "the
									// auxiliary's own full budget lapsed".
									metadata: { clientScope, waitShape: "aux_grace", outcomes },
								});
							});
						})()
					: // #6547: no grace on this scope: the auxiliaries run to their own
						// budgets, beside or after the primaries' phase.
						primaryDecided.then(async () => {
							await Promise.all(
								perServerWaits.filter((_, i) => isAuxiliary(spawned[i].info)),
							);
						});
				await pushWait;
				const waitedMs = Date.now() - waitStartedAt;
				const firstContactCustomServerIds = spawned
					.filter(
						(entry) =>
							entry.info.custom === true &&
							!this.state.diagnosticsPublished.has(entry.info.id) &&
							!this.state.diagnosticsUnsupported.has(entry.info.id) &&
							!firstContactCutOffServerIds.has(entry.info.id) &&
							!firstContactErroredServerIds.has(entry.info.id) &&
							!firstContactUnmeasuredServerIds.has(entry.info.id) &&
							entry.client.getWorkspaceDiagnosticsSupport().mode !== "pull",
					)
					.map((entry) => entry.info.id);
				for (const serverId of firstContactCustomServerIds) {
					const entry = spawned.find(
						(candidate) => candidate.info.id === serverId,
					);
					if (!entry || answeredForThisTouch(entry)) continue;
					if (!this.latchDiagnosticsUnsupported(serverId)) continue;
					diagnosticsUnsupportedServerIds.push(serverId);
				}
				for (const entry of spawned) {
					if (
						entry.info.custom === true &&
						this.state.diagnosticsUnsupported.has(entry.info.id)
					) {
						diagnosticsUnsupportedServerIds.push(entry.info.id);
					}
				}
				diagnosticsUnsupportedServerIds = [
					...new Set(diagnosticsUnsupportedServerIds),
				];
				// #1533: the same auxiliary coverage evidence for a collecting touch that
				// did NOT enter the aux-grace wait — in practice `clientScope: "all"`, the
				// batch/directory scan surface. Auxiliaries ARE spawned on that scope
				// (`getClientsForFile` returns every matching server, #573) and each one is
				// waited on inside `Promise.all(perServerWaits)` on its own per-server
				// budget, but `hasTouchAuxiliaries` is `with-auxiliary`-only, so no evidence
				// was ever derived and a silent scanner aggregated as an unqualified
				// `"confirmed"` — the #1493 false clean surviving on a different scope.
				//
				// NO SECOND WAIT. Every aux promise here has already settled (the
				// `Promise.all` above awaited it), so this reads post-wait state only. That
				// is deliberate: #1459's resync gate exists to ABSORB the aux fan-out of an
				// "all"-scope sweep into deferrals, and entering a per-neighbour aux grace
				// here would pay back the latency that gate just recovered. The evidence is
				// free; only the verdict changes.
				//
				// WHICH verdicts change, stated without overreach. Where the auxiliary's
				// budget is the MAX over waited servers (`perServerTimeout` is
				// `min(callerCap, strategyWait)` per server, `timeoutMs` is the max across
				// them), a silent auxiliary already tripped `diagnosticsTimedOut` and the
				// touch was already `inconclusive` — which is decided BEFORE the coverage
				// gap, so those results are unchanged. That covers opengrep on every current
				// per-edit path, whose 3500 exceeds either cap. But a FASTER auxiliary beside
				// a slower primary (typos 1500 or ast-grep 1800 next to rust-analyzer 3000
				// under a 2000 cap) settles inside `timeoutMs`, so nothing timed out and this
				// block genuinely narrows a result that used to read `confirmed`. That is the
				// fix working: the scanner said nothing about these bytes. It is fail-safe —
				// the primary's findings still ride along and only the coverage claim is
				// withdrawn — and the cost is a skipped cache seed for that file. Both cases
				// are pinned in `tests/clients/lsp/service-aux-grace.test.ts`.
				//
				// `cut_off` cannot arise on this path — there is no grace timer to end a
				// wait early — so the shapes are `answered` / `silent` / `died` / `deferred`, decided
				// by exactly the rules the grace path uses (#1458 S1: a settled promise is
				// not proof of a publication; only a `diagnosticsVersion` advance past the
				// pre-notify baseline is). `waitShape` distinguishes the two producers in
				// field data, since a `silent` row here means the auxiliary's own full
				// per-server budget lapsed rather than our ceiling cutting it short.
				//
				// A server the caller EXCLUDED (`WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS`, #584)
				// never reaches `spawned`, so it cannot be reported here — an excluded-by-
				// design scanner is a routing decision, not a coverage gap, exactly as
				// `brokenSkippedAuxiliaryServerIds` already treats it.
				//
				// Written as `!hasTouchAuxiliaries` rather than `clientScope === "all"` so a
				// future scope that spawns auxiliaries without entering the grace wait fails
				// closed here by default instead of needing to be remembered. #6015: an
				// answered #707 tsserver sync confirm cancels the raced primary's wait,
				// and every other wait has settled by here: the confirm only decides
				// the primaries' phase that `pushWait` awaits.
				//
				// `elapsedMs` and `elapsedSinceNotifyMs` are equal by construction here:
				// there is no separate post-primary aux phase to measure, so both describe
				// the one aggregate wait. Both fields are kept so a query can read either
				// producer's rows without special-casing the schema.
				//
				// The evidence is read PER PATH, through the same `readPathVersion` accessor
				// the grace path uses (#1531, landed on master while this was in review).
				// This is NOT interchangeable with `client.diagnosticsVersion`: that global
				// counter also advances for files this touch never mentions, so two
				// CONCURRENT touches sharing one auxiliary client cross-satisfy — a
				// publication for a.ts hands b.ts an unearned `answered`. That matters
				// especially here, because the highest-frequency `"all"` caller (the cascade
				// neighbour fan-out in `clients/dispatch/integration.ts`) is a
				// `Promise.allSettled` and its touches are always concurrent. Reading the
				// per-path stamp keeps this comparison on the SAME axis `baseline` was
				// captured on, and `undefined` from a double that predates the accessor fails
				// CLOSED rather than silently reverting to the global counter.
				if (!hasTouchAuxiliaries && options.collectDiagnostics === true) {
					const auxEntries = spawned.filter((entry) => isAuxiliary(entry.info));
					if (auxEntries.length > 0) {
						const outcomes = auxEntries.map((entry) => ({
							...auxWaitRow(entry.info.id),
							budgetMs: timeoutFor(entry.client.serverId),
							elapsedMs: waitedMs,
							elapsedSinceNotifyMs: waitedMs,
						}));
						const uncovered = auxiliaryCoverageGap(outcomes);
						if (uncovered.length > 0) auxUnconfirmedServerIds = uncovered;
						logLatency({
							type: "phase",
							phase: "lsp_aux_wait_outcome",
							filePath: normalizedPath,
							durationMs: waitedMs,
							metadata: { clientScope, waitShape: "aggregate", outcomes },
						});
					}
				}
				// #6015: a won sync confirm (its row is written in the race) does not
				// skip this. On the with-auxiliary scope an auxiliary can still lapse
				// beside it; its timeout is recorded as before, and the confirmed
				// primary reads answered (`answeredForThisTouch`).
				if (
					waitedMs + 20 >= timeoutMs ||
					firstContactErroredServerIds.size > 0 ||
					expiredWaitServerIds.size > 0 ||
					primaryEntries.some(onlyAskSettles)
				) {
					// #5895 r9: something lapsed besides a dead client's wait. Only
					// then are the timeout records below true.
					const lapsed =
						waitedMs + 20 >= timeoutMs ||
						[...expiredWaitServerIds].some(
							(serverId) => !unlapsedWaitServerIds.has(serverId),
						);
					// Within ~20 ms of the configured budget we treat it as a timeout;
					// the LSP didn't beat the cap. Diagnostics that arrive late still
					// land in the client's cache and surface on the next edit.
					//
					// #5306: a primary's client wait that RETURNED "deadline-expired" is
					// a lapsed wait whatever the clock says (`expiredWaitServerIds`, which
					// excludes auxiliaries; #6055 dropped its silent-on-clean exclusion). Elapsed time
					// alone read it as a confirmed clean whenever another server's budget
					// was larger. Whether the server still answered is decided below from
					// evidence, as for any other lapse.
					//
					// #1549: WHOSE budget lapsed decides the verdict. `timeoutMs` is the MAX
					// over the servers waited on, so a slow auxiliary (opengrep declares
					// 3500ms) sets the aggregate deadline for the whole touch — and a
					// touch-wide `diagnosticsTimedOut = true` then discarded a primary answer
					// that landed in 100ms. Attribute the lapse per server instead: the
					// touch is inconclusive only when a PRIMARY produced no evidence; an
					// auxiliary that produced none becomes a named coverage gap below.
					//
					// Evidence, not promise settlement (#1458 S1): `waitForDiagnostics`
					// resolves on its own timeout, so a settled wait proves nothing. The
					// per-path publication stamp advancing past this touch's pre-notify
					// baseline (#1531) is the primary signal; a present per-file cache entry
					// is the second, because the notify this touch just sent cleared that
					// entry (`clearDiagnosticsForPath`), so a present one can only be a fresh
					// answer — the same signal #814's aggregate gate already trusts.
					//
					// Every unknown fails CLOSED: a client that exposes neither accessor
					// reads as unanswered, which for a primary is exactly the pre-#1549
					// verdict. This block can therefore only ever NARROW an inconclusive
					// touch, never create one.
					// A deferred server was never sent this content and is not waited on, so
					// it cannot have "timed out" — it is already reported as a coverage gap.
					const waited = spawned.filter(
						(entry) =>
							!deferredResyncServerIds.has(entry.info.id) &&
							!diagnosticsUnsupportedServerIds.includes(entry.info.id),
					);
					const unanswered = waited.filter((entry) =>
						isAuxiliary(entry.info)
							? auxiliaryCoverageGap([auxWaitRow(entry.info.id)]).length > 0
							: !answeredForThisTouch(entry),
					);
					diagnosticsUnansweredServerIds = unanswered.map((e) => e.info.id);
					diagnosticsUnansweredPrimaryServerIds = unanswered
						.filter((entry) => !isAuxiliary(entry.info))
						.map((e) => e.info.id);
					missedWaitPrimaryIds = [...diagnosticsUnansweredPrimaryServerIds];
					// Fail-safe: a touch with no waited-on primary has no primary answer to
					// preserve, so it keeps the pre-#1549 touch-wide verdict rather than
					// absolving itself on an auxiliary's evidence.
					const hasWaitedPrimary = waited.some(
						(entry) => !isAuxiliary(entry.info),
					);
					const hasUnsupportedPrimary = diagnosticsUnsupportedServerIds.some(
						(serverId) =>
							spawned.some(
								(entry) =>
									entry.info.id === serverId && !isAuxiliary(entry.info),
							),
					);
					diagnosticsTimedOut =
						(!hasWaitedPrimary && !hasUnsupportedPrimary) ||
						diagnosticsUnansweredPrimaryServerIds.length > 0;
					// #5097: a wait the caller's Esc ended is no budget that lapsed. The
					// verdict above stays what it is (no answer, so inconclusive), and
					// the budget rows below are for lapses only: written for an abort
					// they would charge the server a timeout it never had. #5895 r9: the
					// same holds for a wait its client's death ended. #5911: so a touch
					// whose only unanswered servers died writes no row at all, even
					// when a death inside the last 20 ms made the clock read a lapse.
					const anyUnansweredLapsed = unanswered.some(
						(entry) => !unlapsedWaitServerIds.has(entry.info.id),
					);
					if (
						touchAbortSignal?.aborted !== true &&
						lapsed &&
						anyUnansweredLapsed
					) {
						for (const entry of unanswered) {
							if (unlapsedWaitServerIds.has(entry.info.id)) continue;
							incrementDegradationCount({
								kind: "lsp-diagnostics-timeout",
								// `info.id` is the authoritative server identity carried by
								// every spawned entry. The client test doubles (and some
								// lightweight clients) need not expose a serverId property;
								// ledger recording must never abort the touch or alter #570's
								// timeout-preserves-last-known-diagnostics semantics.
								subject: entry.info.id,
								reason: "diagnostics wait timed out",
							});
						}
						logLatency({
							type: "phase",
							phase: "lsp_diagnostics_timeout",
							filePath: normalizedPath,
							durationMs: waitedMs,
							metadata: {
								source,
								// #1444: WHICH server(s) burned the budget — without this the
								// ~221/day timeout rows can't be attributed to a server at all.
								// `info.id` (not `client.serverId`) for the same reason the
								// degradation ledger above uses it: test doubles and lightweight
								// clients need not expose `serverId`.
								serverIds: spawned.map((e) => e.info.id),
								clientScope,
								diagnosticsMode,
								timeoutMs,
								// #1549: which of those servers actually produced no evidence, and
								// whether the lapse is attributable to a primary (the touch is
								// inconclusive) or only to auxiliaries (a named coverage gap, with
								// the primary's findings intact). Without these two fields a
								// forensic sweep cannot tell the two apart at all.
								unansweredServerIds: diagnosticsUnansweredServerIds,
								attributedToPrimary: diagnosticsTimedOut,
							},
						});
					}
				}

				// #814: capability-aware AGGREGATE wait — generalize #799's
				// single-server (`clientScope === "primary" && spawned.length === 1`)
				// silent-clean confirm to multi-server `clientScope: "all"` touches
				// (`lens_diagnostics` mode=full per-file sweep, `lsp_diagnostics`
				// `serverScope: "all"`). #799's gate never fires here (it's scoped to
				// the primary hot path), so a scope-"all" touch where every OTHER
				// spawned server already answered but one push-only `silentOnClean`
				// server (marksman on a clean markdown file) never publishes still
				// reported the WHOLE touch `inconclusive`/`diagnosticsTimedOut` even
				// though the "silence" is exactly what that server's own known
				// clean-behavior predicts — not an unresolved question.
				//
				// A spawned server counts as "still outstanding" when nothing landed
				// in its per-file diagnostics cache for THIS touch — `getAllDiagnostics`
				// is keyed by file and `clearDiagnosticsForPath` (`client.ts`) deletes
				// that file's entry as part of the didOpen/didChange this touch just
				// sent, so a present entry can only be a FRESH answer (found or a real
				// confirmed-empty push/pull), never a stale one bleeding through from
				// an earlier touch. This is the same "did anything publish for this
				// file since we asked" signal `cascade-tier.ts`'s Tier-3 reconcile
				// already trusts (#240 doctrine) — reused here, not reinvented.
				//
				// The touch stays inconclusive unless EVERY still-outstanding server
				// is classified `tier3-silent` (push-only + `silentOnClean`, the same
				// `classifyServerWaitTier` rule the single-server gate below and the
				// cascade lane use) — one ordinary push-only straggler (still
				// genuinely analyzing) or a pull-capable server that never answered
				// keeps the touch cautious, matching #799's "err toward caution"
				// posture for partial timeouts. `!notifyWriteTimedOut` (touch-wide)
				// plus the per-server re-check below are the same "the notify write
				// must have actually landed" conservatism #799 established — a
				// server's silence is only evidence of "clean" when we know it saw
				// the new content.
				//
				// #1549: both the gate and its "still outstanding" set are PRIMARY-scoped.
				// An auxiliary is never asked to prove itself tier3-silent here, because an
				// auxiliary that never reported is already named as a coverage gap — and
				// requiring it to was the second half of the touch-wide conflation: a clean
				// markdown file whose marksman silence IS the answer stayed inconclusive
				// purely because an opengrep scan beside it had not finished. The auxiliary's
				// absence still costs the touch its full confirmation (`partial`); what it no
				// longer does is erase the primary's answer.
				if (
					diagnosticsTimedOut &&
					!primaryNotifyWriteTimedOut &&
					clientScope === "all"
				) {
					try {
						const outstanding = primaryEntries.filter(
							(entry) =>
								!notifyWriteTimedOutServerIds.includes(entry.info.id) &&
								!entry.client.getAllDiagnostics().has(normalizedPath),
						);
						if (outstanding.length > 0) {
							const snapshots = await this.getCapabilitySnapshots(filePath);
							// Each outstanding server is classified on its own capabilities;
							// `judgeSilence` (#6055) decides whether the silence is clean.
							const silent = outstanding.map((entry) => {
								const capabilities = snapshots.find(
									(s) => s.serverId === entry.client.serverId,
								);
								return silentServerOf(
									entry,
									// #6547: a primary that can be asked is never read from its
									// silence; the end-of-wait request below asks once more.
									!onlyAskSettles(entry) &&
										classifyServerWaitTier(
											entry.client.serverId,
											capabilities,
										) === "tier3-silent",
									capabilities,
								);
							});
							if (await judgeSilence(silent)) {
								diagnosticsTimedOut = false;
								retractPrimaryTimeoutAttribution(); // #1549
								logLatency({
									type: "phase",
									phase: "lsp_silent_clean_confirm",
									filePath: normalizedPath,
									durationMs: Date.now() - startedAt,
									metadata: {
										source,
										clientScope,
										diagnosticsMode,
										aggregate: true,
										serverIds: outstanding.map(
											(entry) => entry.client.serverId,
										),
									},
								});
							}
						}
					} catch {
						// Fail-safe: leave `diagnosticsTimedOut` as-is — today's
						// inconclusive behavior, exactly like the single-server gate.
					}
				}

				// The with-auxiliary PER-EDIT path, kept separate from the `all` sweep gate
				// above so neither contract is restated by the other.
				//
				// `clients/dispatch`'s lsp runner runs every edit as
				// `clientScope: "with-auxiliary"` as soon as any auxiliary is enabled for
				// the language, and #799's gate wants `primary` while #814's wants `all` —
				// so neither ever applied here. Markdown always has an auxiliary (typos),
				// which is why a clean markdown edit on 4.5.2 logged
				// `lsp_diagnostics_timeout unansweredServerIds ["marksman"]
				// attributedToPrimary true` and `inconclusiveReason "diagnostics-wait"`
				// with no `lsp_silent_clean_confirm` row, then reported the file to the
				// agent as "not fully checked (a language tool is missing, timed out, or
				// failed to run)".
				//
				// The verdict here comes from the CASCADE class, not from the capability
				// tier the sweep gate reads. `silentOnClean` is only a capability fact
				// ("publishes nothing on a clean transition"); typescript carries it too,
				// and its cold project load can outlast any per-edit budget — which is why
				// #707/#1095 gave it a sync round-trip and the cascade calls it
				// `command-pull` rather than `tier3-silent`. Confirming on the capability
				// tier alone would certify a still-loading TypeScript project clean on
				// every edit, so this path asks the class that already encodes "can this
				// server still be asked?" — and only `tier3-silent` (serve a file, reply
				// to a liveness ping, publish nothing: the whole answer is silence) is
				// confirmed.
				if (
					diagnosticsTimedOut &&
					!primaryNotifyWriteTimedOut &&
					clientScope === "with-auxiliary"
				) {
					try {
						const outstanding = primaryEntries.filter(
							(entry) =>
								!notifyWriteTimedOutServerIds.includes(entry.info.id) &&
								// #5775 review F7: a write that resolved `false` was SUPERSEDED (#3481),
								// so the server does not hold this content and its silence answers a
								// question it was never asked. An unchanged-content skip is not in this
								// list: the server already holds those bytes.
								!supersededServerIds.includes(entry.info.id) &&
								!entry.client.getAllDiagnostics().has(normalizedPath),
						);
						if (outstanding.length > 0) {
							const snapshots = await this.getCapabilitySnapshots(filePath);
							const primaryClass = classifyCascadeLaneTier(
								this,
								filePath,
								snapshots,
							);
							// `classifyCascadeLaneTier` answers about the server serving
							// the file (`resolvePrimaryServerForWaitPolicy`, #6709), so the
							// verdict describes that one server. This path was measured to spawn
							// exactly one non-auxiliary server per file, so the id check below is
							// defensive rather than load-bearing — but a second outstanding server
							// would otherwise have its silence confirmed by a verdict about a
							// different server, which is the unsound direction this gate exists to
							// avoid, and failing closed costs only today's inconclusive verdict.
							const classifiedServerId = getServersForFileWithConfig(
								filePath,
							).find((server) => !isAuxiliary(server))?.id;
							// #6055: `judgeSilence` holds the rest of this gate's soundness (a
							// client inherited by the touch, no unwithdrawn push finding read
							// before and after the probe, a probeable server that answers).
							// No await sits between its last read and the commit below: its
							// return resumes this frame as a microtask, before any publish.
							const silent = outstanding.map((entry) =>
								silentServerOf(
									entry,
									classifiedServerId !== undefined &&
										primaryClass === "tier3-silent",
									snapshots.find((s) => s.serverId === entry.client.serverId),
								),
							);
							if (await judgeSilence(silent)) {
								diagnosticsTimedOut = false;
								retractPrimaryTimeoutAttribution(); // #1549
								logLatency({
									type: "phase",
									phase: "lsp_silent_clean_confirm",
									filePath: normalizedPath,
									durationMs: Date.now() - startedAt,
									metadata: {
										source,
										clientScope,
										diagnosticsMode,
										aggregate: true,
										serverIds: outstanding.map(
											(entry) => entry.client.serverId,
										),
									},
								});
							}
						}
					} catch {
						// none: this gate can only narrow a touch that is already inconclusive, so
						// leaving `diagnosticsTimedOut` as it stands IS the pre-existing verdict
						// and there is no second decision to report.
					}
				}
			}

			// #6094 r4/r5: a diagnostic query (`explicitQuery`, or
			// `waitOutProgressBeginWindow` on a route that must not take the
			// #5306 floor) asked for an answer inside the caller's own wait
			// budget, so it waits out the remainder of a trait primary's
			// progress-begin window (bounded by what is left of that budget)
			// before the merge below reads the caches. The pipeline touch keeps
			// the no-inline-wait rule.
			// #6094 r13 (R13-WIN): the wait sits HERE, before the one-tick
			// merge snapshot (#1586, #5040, #6015), and ends on the first
			// stored finding, so a check that publishes inside the window is
			// the touch's answer. It slept blind after the merge before, and
			// the tool printed "confirmed clean" with the error stored. An
			// empty publication does not end it (the r3 grace rule reads an
			// empty answer inside the window as unsettled); progress begun in
			// the window reads inconclusive through the active-token arm of the
			// verdict, a receipt still in the quiet window at the exit through
			// its pending-publication arm, and an expired window settles clean
			// instead of timing the query out.
			if (
				options.explicitQuery === true ||
				options.waitOutProgressBeginWindow === true
			) {
				// #6174 CR FS: the caller's budget runs from the touch start, so
				// the window wait gets only what the pull and the earlier waits
				// left of it. One deadline for every primary, never a fresh
				// `maxClientWaitMs` per wait.
				const budgetEndsAt =
					options.maxClientWaitMs !== undefined
						? startedAt + options.maxClientWaitMs
						: Infinity;
				for (const entry of spawned) {
					if (isAuxiliary(entry.info)) continue;
					const strategy = getStrategy(
						entry.info.id,
						entry.client.getLaunchVariant?.(),
					);
					const grace = strategy.progressBeginGraceMs;
					if (grace === undefined || strategy.workDoneProgress !== true)
						continue;
					const changedAtMs =
						entry.client.getDocumentChangedAtMs?.(filePath) ??
						entry.client.getSentContent?.(filePath)?.changedAtMs;
					if (changedAtMs === undefined) continue;
					const stored = entry.client.waitForStoredFindings?.(
						filePath,
						Math.min(changedAtMs + grace, budgetEndsAt),
					);
					// CR fW: Escape ends this wait, not the window expiry
					// (`untilAborted`, the file's abort-aware race). The primitive
					// returns at once when the cache already holds a finding or
					// the deadline has passed.
					if (stored) await untilAborted(stored, touchAbortSignal);
					if (touchAbortSignal?.aborted === true) break;
				}
			}

			// #1586: THE coverage evaluation, taken ONCE, here — the last statement before
			// the merge, with no `await` between it and the drop it authorizes. Everything
			// that shares the merge's consequences reads this frozen set and never asks
			// the live predicate again.
			//
			// The review round on this change proved why the freeze has to be the unit.
			// `touchFile` awaits after the merge — `brokenSkippedAuxiliaryServerIds` on
			// every collecting touch, the tsserver sync and liveness gates on theirs — and
			// a publication landing in that window flips the live predicate. Re-asking it
			// when the coverage gap was named then un-named a scanner whose findings the
			// merge had ALREADY dropped: `.diags` missing the scanner's answer while the
			// touch claimed `confirmed`, which unblocks the `lastKnownDiagnostics` prime
			// and the `demonstratedReady` mark that `coverageGap` exists to hold shut.
			// That is #1459's blackout reading as scanned-clean — the overclaim direction,
			// and the worse one. A drop is an action; a later answer cannot undo it, so
			// the naming must be settled from the same instant that authorized it.
			const auxCoveredAtMerge = new Set(
				spawned
					.filter((entry) => auxCoversThisContent(entry.info.id))
					.map((entry) => entry.info.id),
			);
			// Which DEFERRED auxiliaries this touch genuinely carries no evidence from.
			// The deferral itself only proves the gate did not send these bytes on THIS
			// touch; whether the scanner has reported on them is a content-hash question.
			const uncoveredDeferredServerIds = notifyDeferredServerIds.filter(
				(serverId) => !auxCoveredAtMerge.has(serverId),
			);
			// An AUXILIARY whose notify write never landed still holds the previous
			// content's findings — nothing cleared its cache — and before this change that
			// touch was blanket `inconclusive`, so no consumer read the merged array. Now
			// the primary's answer flows, which means the auxiliary's stale findings would
			// flow with it and be reported (with the previous revision's line numbers) as
			// this touch's answer. Drop them; the write failure is reported as a coverage
			// gap instead.
			// Auxiliaries only. A PRIMARY keeps #570's deliberate
			// timeout-preserves-last-known-diagnostics semantics, and its write failure
			// makes the touch inconclusive anyway, so no consumer reads the array as
			// current.
			const staleWriteAuxiliaryServerIds = spawned
				.filter(
					(entry) =>
						isAuxiliary(entry.info) &&
						notifyWriteTimedOutServerIds.includes(entry.info.id) &&
						!auxCoveredAtMerge.has(entry.info.id),
				)
				.map((entry) => entry.info.id);
			// #1586: every contribution this merge withholds, in one set. The merged
			// BINDING reads it too (#1459's door, which filtered the raw deferral set and
			// so excluded the fingerprint of a deferred-but-covered scanner whose findings
			// the merge had just kept) — a dropped contributor must lose its findings and
			// its binding together, or the merged `boundToCurrentDisk` describes bytes the
			// result no longer contains.
			// #6041: an auxiliary whose stored publication the client could not
			// attribute (a send of other bytes was owed when it landed) holds findings
			// no version ties to these bytes. It loses them here, this touch and every
			// later one that reads the same stored publication (#6060 review F8).
			const unboundAuxiliaryServerIds = spawned.flatMap((entry) =>
				auxEarlierSendMayAnswer(entry.info.id) &&
				!auxCoveredAtMerge.has(entry.info.id)
					? [entry.info.id]
					: [],
			);
			const droppedAuxiliaryServerIds = new Set([
				...uncoveredDeferredServerIds,
				...staleWriteAuxiliaryServerIds,
				...unboundAuxiliaryServerIds,
			]);
			// #5040: the version and publish stamp of each contributor, read in the
			// SAME tick as the cache snapshot below. `reusedAnswer` describes what
			// `collected` holds, so it must be decided from these, never from a read
			// after the awaits that follow (the readiness key, the auxiliary skip
			// scan): a server that publishes in one of those moves its version past
			// the baseline while `collected` still carries the older array, and the
			// later read would call that array the touch's own answer.
			// #6015 (WK): the diagnostics are read here once too. The end-of-wait
			// retry below merges again after its sync await; re-reading the caches
			// then let an auxiliary that published meanwhile into a result whose
			// coverage was decided without it. #6094: the late-pair mark reads this
			// record as well, so a finding counts as told only if the caller got it.
			const answerAtMerge = new Map<LSPClientInfo, AnswerAtMerge>(
				options.collectDiagnostics
					? spawned.map((entry) => [
							entry.client,
							{
								diags: entry.client.getDiagnostics(filePath),
								pathVersion: readPathVersion(entry.client),
								publishedAt: entry.client.getDiagnosticsPublishedAt?.(filePath),
							},
						])
					: [],
			);
			// #707: when the racing sync confirm won the wait, its answer IS the raced
			// primary's contribution: the file's real syntactic + semantic state
			// straight from tsserver (clean = [], dirty = real findings that a
			// silentOnClean server had computed but never published). #6015: every
			// other contributor (the auxiliaries of a with-auxiliary touch) merges
			// from its cache as always.
			const mergeCollected = (syncAnswer: AnswerAtMerge | undefined) => {
				const syncPrimary = primaryEntries[0]?.client;
				if (syncAnswer && syncPrimary)
					answerAtMerge.set(syncPrimary, syncAnswer);
				return mergeLspDiagnostics([
					// #1459: a DEFERRED server's cache still holds the PREVIOUS
					// content's findings — the resync that would have cleared it never
					// ran. Merging them would report another revision's findings (and
					// its line numbers) as this touch's answer, the one hazard the
					// gate itself creates. Drop them; the gap is reported instead.
					// #1586: unless the scanner has since published for exactly these
					// bytes — `droppedAuxiliaryServerIds` is the one frozen answer the
					// coverage naming and the merged binding read too.
					...spawned.flatMap((entry) =>
						droppedAuxiliaryServerIds.has(entry.info.id)
							? []
							: attributeDiagnostics(
									entry.info.id,
									answerAtMerge.get(entry.client)!.diags,
								),
					),
					...carriedAuxiliary.flatMap((entry) =>
						attributeDiagnostics(entry.serverId, entry.diags),
					),
				]);
			};
			let collected = options.collectDiagnostics
				? mergeCollected(tsserverSyncConfirmed)
				: undefined;
			// #1095 (P3-b): whether `collected` came from a tsserver sync confirm
			// (`tsserverSyncRequest`) rather than the publish cache. A sync-confirmed
			// result is authoritative for the CURRENT buffer but is NOT tied to the
			// publish-path content binding (`diagnosticBindings`, set on publish), so
			// composing that binding here could let a STALE publish fingerprint demote a
			// genuinely-fresh sync answer to `false`. The end-of-wait fallback below can
			// also set this. When true, the binding is surfaced as "unknown" (honest,
			// non-demoting) rather than the stale publish binding.
			let syncConfirmed = tsserverSyncConfirmed !== undefined;

			// #707 end-of-wait fallback: when the racing confirm did NOT decide the
			// wait (sync unavailable/failed mid-race, or push resolved as a bare
			// timeout) and the wait timed out with an empty result on an eligible
			// touch, give the sync clean-confirm one last shot before reporting
			// inconclusive. `tsserverSyncEligible` already encodes every gate (notify
			// succeeded, collecting, one primary, push-only, `canAskTsserver`). If the sync call
			// answers (even with an empty body, which is a confirmed clean), we use
			// those diagnostics as the confirmed result and clear the
			// `diagnosticsTimedOut` flag so the touch is no longer treated as
			// inconclusive. Sync diagnostics on a dirty file are surfaced, not
			// discarded. If the sync call fails or is unavailable, we fall through to
			// today's behavior: `inconclusive` = true, `collected` unchanged. This
			// turns "unconfirmed after ~1000ms" into "confirmed at ~wait+sync-RTT"
			// even when the race path couldn't answer.
			const syncClient = primaryEntries[0]?.client;
			if (
				diagnosticsTimedOut &&
				tsserverSyncEligible &&
				!unreadableReply &&
				// #5895 r11 (Greptile ALH-f): after the caller's abort no new wait
				// starts on this touch: an Escape must not buy a second wait. A
				// death still asks: the dead client refuses at once.
				// r12: the touch's own captured signal, never the ambient slot, which
				// the tool_result hook clears once the Escape resolves.
				touchAbortSignal?.aborted !== true &&
				syncClient !== undefined &&
				collected !== undefined &&
				// #6015: the primary said nothing of an error; an auxiliary's findings
				// beside it do not answer for the primary.
				publicationLeavesErrorsOpen(syncClient.getDiagnostics(filePath))
			) {
				try {
					// #6015 (WQ): ends at the hook's deadline or the caller's reply
					// deadline (r3), the read-only probe ceiling when neither is
					// set, or on the touch's own abort.
					const syncResult = await attemptTsserverSyncDiagnostics(
						filePath,
						tsserverSyncChannel(syncClient, syncDeadlineAt, touchAbortSignal),
						contentHash,
					);
					if (syncResult !== undefined) {
						// #6094: the command answered; nothing later is owed.
						missedWaitPrimaryIds = missedWaitPrimaryIds.filter(
							(id) => id !== primaryEntries[0]?.info.id,
						);
						// Sync answered — confirmed result (clean or with diagnostics).
						// Clear the timed-out flag so the touch is no longer inconclusive.
						diagnosticsTimedOut = false;
						retractPrimaryTimeoutAttribution(); // #1549
						syncConfirmed = true;
						// #6015: the auxiliaries' findings stay in the result.
						collected = mergeCollected({
							diags: syncResult,
							publishedAt: Date.now(),
						});
						logLatency({
							type: "phase",
							phase: "lsp_tsserver_sync_confirm",
							filePath: normalizedPath,
							durationMs: Date.now() - startedAt,
							metadata: {
								source,
								clientScope,
								diagnosticsMode,
								mode: "end-of-wait",
								confirmedDiagnosticCount: syncResult.length,
							},
						});
					}
				} catch {
					// Any failure here falls through to today's inconclusive behavior.
				}
			}

			// #799: generalize the "silent-clean push-only" confirm beyond
			// typescript's active sync-command race above. That mechanism is
			// TS-specific (`attemptTsserverSyncDiagnostics` races an actual
			// `typescript.tsserverRequest` — no equivalent protocol exists for
			// e.g. marksman) and is asked only of a server that advertises it
			// (see the gate above), so it never fires for another
			// `silentOnClean` server. This is the generic fallback for those
			// servers: if the wait ran its full budget with a successful notify
			// write and nothing published, and the live capability snapshot
			// classifies this touch as tier3-silent (push-only + `silentOnClean`,
			// #458's `classifyCascadeWaitTier`), that is not "still working" —
			// `silentOnClean` means by definition this server publishes NOTHING
			// on a clean transition, so a timeout under those conditions IS the
			// confirmed-clean answer. `!tsserverSyncEligible` keeps this from
			// ever double-deciding typescript's own touches — when the sync race
			// was attempted and failed/was unavailable, typescript's existing
			// "falls through to inconclusive, unchanged" contract (#707) is
			// preserved exactly for a COLLECTING touch; #3187 re-admits the
			// non-collecting warm-up, which has no end-of-wait retry to fall
			// through to (see the exclusion's own comment below). Scoped
			// to `clientScope === "primary"`/`spawned.length === 1` exactly like
			// the sync-eligible gate above (and like `ensureWarmForSweep`'s own
			// `clientScope: "primary"` warm-up touch) so a multi-server
			// with-auxiliary/all touch — where a partial timeout must stay
			// cautious per the doc below — is never affected.
			//
			// #814: this is now a SPECIAL CASE of the more general per-server gate
			// above (the `clientScope === "all"` block right before the diagnostics-
			// wait `if` closes) — for `spawned.length === 1`, "every still-outstanding
			// server is tier3-silent" collapses to exactly this single-server check.
			// Left in place unchanged (rather than deleted/rewritten to delegate to
			// the new gate) per #814's scope: a future cleanup could fold this block
			// into the general one once both have soaked, but that's a separate,
			// lower-risk follow-up, not bundled into this fix.
			if (
				diagnosticsTimedOut &&
				// #1549: primary-scoped, like the aggregate gate. `spawned.length === 1`
				// below means the one server IS the primary, so this is the same condition
				// written in the vocabulary the rest of the merge now uses.
				!primaryNotifyWriteTimedOut &&
				// #3187: the warm-up is sync-ELIGIBLE now, and eligibility alone must
				// not cost it this fallback. For a collecting touch the exclusion is
				// #707's contract (the end-of-wait retry above is typescript's second
				// chance, and failing it stays inconclusive); the warm-up collects
				// nothing, so that retry's `collected !== undefined` precondition can
				// never hold for it and the exclusion would leave a server whose
				// `typescript.tsserverRequest` is unavailable stranded inconclusive —
				// a #744 warm-up failure, its retry, and a SKIPPED sweep group, where
				// today it is certified clean. Reaching here at all means the race
				// produced no answer, so this decides nothing the sync already decided.
				(!tsserverSyncEligible || isWarmupTouch) &&
				clientScope === "primary" &&
				spawned.length === 1 &&
				getStrategy(
					spawned[0].client.serverId,
					spawned[0].client.getLaunchVariant?.(),
				).silentOnClean === true
			) {
				try {
					const snapshots = await this.getCapabilitySnapshots(filePath);
					// #6055: the same verdict as the aggregate gates above, so an edit
					// that keeps a published error is never read clean from silence.
					const [primary] = spawned;
					const silent =
						primary &&
						silentServerOf(
							primary,
							classifyCascadeWaitTier(this, filePath, snapshots) ===
								"tier3-silent",
							snapshots.find((s) => s.serverId === primary.client.serverId),
						);
					if (silent && (await judgeSilence([silent]))) {
						diagnosticsTimedOut = false;
						retractPrimaryTimeoutAttribution(); // #1549
						if (collected !== undefined) collected = mergeLspDiagnostics([]);
						logLatency({
							type: "phase",
							phase: "lsp_silent_clean_confirm",
							filePath: normalizedPath,
							durationMs: Date.now() - startedAt,
							metadata: {
								source,
								clientScope,
								diagnosticsMode,
								serverId: primary?.client.serverId,
							},
						});
					}
				} catch {
					// Fail-safe: leave `diagnosticsTimedOut` as-is — today's inconclusive
					// behavior.
				}
			}

			// #1549: a touch is inconclusive when a PRIMARY's notify write or the
			// diagnostics wait hit their deadline. Both inputs are primary-scoped now.
			//
			// The rule this replaced — `notifyWriteTimedOut || diagnosticsTimedOut`, both
			// flags touch-wide over every spawned server — discarded every good answer in
			// the touch whenever one auxiliary was slow. `timeoutMs` is the MAX over the
			// servers waited on, so opengrep's 3500ms budget set the deadline for the whole
			// touch and a typescript answer that landed in 100ms read as "nothing is known
			// about this file". Measured over 6,079 cascade neighbour sweeps: 97.6%
			// inconclusive, against 15% for ordinary edit-time touches in the same window.
			//
			// The caution the old comment argued for is preserved, in the honest place: the
			// merged result IS missing whatever the unreporting auxiliary would have said,
			// so the touch withdraws its claim of full coverage (`confirmation: "partial"`
			// plus `unconfirmedServerIds`, below) and every consumer that treats
			// confirmation as proof of coverage still fails closed. What it no longer does
			// is throw away the primary's answer, which is the #533 honesty doctrine
			// cutting both ways.
			const silentOnMissingModule =
				options.collectDiagnostics === true
					? await this.primariesSilentOnMissingModule(filePath, spawned)
					: { ids: [] };
			// #6094: a primary whose strategy declares `workDoneProgress` and
			// whose client still holds an active progress token has answered
			// only its native half (rust-analyzer's pull is empty while
			// flycheck runs): the empty answer is not settled, so the touch
			// is inconclusive (`server-progress`), never clean — and it
			// returns now, at the pull answer, not at progress end (no extra
			// wait on a clean edit). Every empty answer from such a trait
			// primary also marks its pending pair, because progress can begin
			// after this verdict (the measured #6094 order); the one drain
			// and the commit-gate absorb retire it when the check's publish
			// lands. A finding present means the answer speaks; no mark.
			const progressPrimaryServerIds = spawned
				.filter((entry) => {
					if (isAuxiliary(entry.info)) return false;
					if ((entry.client.getDiagnostics?.(filePath)?.length ?? 0) > 0)
						return false;
					if (entry.client.hasActiveProgress?.() === true) return true;
					// #6592: the server pushed a finding for this file, a send
					// dropped it, and the empty pull does not speak for it.
					if (entry.client.missesPushedFinding?.(filePath) === true)
						return true;
					// #6094 r13 (state table P3): the check published and ended
					// its progress, but the client has not stored the publish yet
					// (rust: 150 ms quiet window); the empty answer read here is
					// the earlier pull, not the check's.
					const { progressBeginGraceMs: grace, workDoneProgress } = getStrategy(
						entry.info.id,
						entry.client.getLaunchVariant?.(),
					);
					if (
						workDoneProgress === true &&
						entry.client.hasPendingPublication?.(filePath) === true
					)
						return true;
					// #6094 r3: the warm order — the pull answered before the
					// server's checking work even began. Inside the trait's
					// measured begin window since this document's bytes last
					// changed on the server, an empty answer is unsettled
					// (the work may still begin); a completed progress cycle
					// whose answer is stamped at/after its begin settles it.
					if (grace === undefined) return false;
					const changedAtMs =
						entry.client.getDocumentChangedAtMs?.(filePath) ??
						entry.client.getSentContent?.(filePath)?.changedAtMs;
					return changedAtMs !== undefined && Date.now() - changedAtMs < grace;
				})
				.map((entry) => entry.info.id);
			// #6094: every primary leaves a pair, whatever the server, because any
			// answer may still be replaced, also an empty one the touch read as
			// clean (#6423). The pair says what this touch returned, so turn end,
			// settle and the commit gate tell only what comes later. The mark
			// changes no verdict here and adds no wait. A superseded send leaves
			// the newer touch's pair as it is.
			if (options.collectDiagnostics === true) {
				this.markInFlightPrimaries(
					filePath,
					resolvedPrimaryRoots,
					spawned,
					startedAt,
					options,
				);
				for (const entry of spawned) {
					if (isAuxiliary(entry.info)) continue;
					const serverId = entry.info.id;
					const marked = hasPendingAuxiliaryCoverage(
						filePath,
						serverId,
						options.sessionId,
					);
					if (marked && supersededServerIds.includes(serverId)) continue;
					const inline = answerAtMerge.get(entry.client)!;
					const strategy = getStrategy(
						serverId,
						entry.client.getLaunchVariant?.(),
					);
					const missed = missedWaitPrimaryIds.includes(serverId);
					// A server that checks under progress answers empty first; its
					// check still owes the answer.
					const owed =
						inline.diags.length === 0 &&
						(missed || strategy.workDoneProgress === true);
					const silentClean =
						owed &&
						missed &&
						!diagnosticsUnansweredPrimaryServerIds.includes(serverId);
					if (silentClean) entry.client.noteSilenceReadClean?.(filePath);
					// Only an edit or a one-file query pairs an answer it received: a
					// sweep would fill the store.
					if (
						!owed &&
						!marked &&
						options.sessionId === undefined &&
						options.explicitQuery !== true
					)
						continue;
					// The silence read clean, or the server published findings before
					// and would have published a change to them inside its measured
					// window. One it did publish, not stored yet, is still due.
					const noAnswerDue =
						owed &&
						missed &&
						(silentClean ||
							(measuredQuietWindowMs(strategy) !== undefined &&
								entry.client.hasPendingPublication?.(filePath) !== true &&
								entry.client.hasUnwithdrawnPushFindings?.(filePath) === true));
					markPendingLatePrimaryCoverage(
						filePath,
						[serverId],
						startedAt,
						captureAuxPublicationBacklog(entry.client, filePath),
						options.sessionId,
						noAnswerDue,
						owed
							? undefined
							: {
									publishedAtMs:
										entry.client.hasActiveProgress?.() === true
											? undefined
											: inline.publishedAt,
									keys: convertLspDiagnostics(inline.diags, filePath).map(
										lateFindingKey,
									),
								},
						entry.client.getDocumentChangedAtMs?.(filePath),
						{
							saved: options.saved === true,
							silent: options.silent === true,
						},
						documentIsOpenOn(entry.client, filePath),
					);
				}
			}
			const verdict = resolveTouchVerdict({
				progressServerIds: progressPrimaryServerIds,
				missingModuleServerIds: silentOnMissingModule.ids,
				missingModulePath: silentOnMissingModule.path,
				unavailablePrimaryServerIds,
				disabledPrimaryServerIds: unanswered.disabledServerIds,
				primaryUnavailableCause: unanswered.cause,
				primaryNotifyWriteTimedOutServerIds,
				diagnosticsTimedOut,
				diagnosticsUnansweredServerIds: diagnosticsUnansweredPrimaryServerIds,
				loadingServerIds: [...loadingExpiredServerIds],
				loadFailedServerIds: [...loadFailedExpiredServerIds],
				...(loadFailureDetail !== undefined && { loadFailureDetail }),
			});
			const inconclusive = verdict.inconclusive;

			// #1470/#1493: an auxiliary whose push wait was CUT OFF by the aux grace
			// timer (R8/#714) contributed exactly as much evidence about this file as one
			// that went silent inside its own budget — none. Both now narrow the
			// confirmation, through the one `auxiliaryCoverageGap` policy. A hung or
			// silent opengrep used to resolve `confirmation: "confirmed"` and read as
			// confirmed-clean on the security lane; the silent half survived #1470
			// because it only tripped `diagnosticsTimedOut` when it was the ONLY
			// auxiliary, so a fast sibling hid it (#1493).
			// This does NOT flip the touch to inconclusive: that would discard a
			// primary answer that IS trustworthy (#533 honesty doctrine cuts both ways —
			// overclaiming and underclaiming are both dishonest). Instead the confirmation
			// is NARROWED: `"partial"`, naming the servers it does not speak for, so every
			// consumer that treats confirmation as proof of coverage fails closed while
			// the primary's findings still flow.
			// #1459: two more doors into the same room, and they open BEFORE any wait —
			// so `auxiliaryCoverageGap` (which reads wait outcomes) cannot see either on
			// its own. A scanner whose breaker was open never attached, and one whose
			// resync the fan-out gate deferred never received this content.
			//
			// The deferred ids are unioned in rather than left to the aux-wait policy on
			// purpose: an aux outcome row requires an auxiliary to have been SPAWNED, and a
			// breaker-skipped scanner never was. #1533: an `"all"`-scope sweep emits outcome
			// rows now too, so a spawned-but-deferred server arrives through BOTH routes as
			// outcome `"deferred"` — where a stored publication
			// for these exact bytes can still exempt it — so the Set dedups rather than
			// double-reports, and #1493's content-hash exemption is not bypassed here:
			// a deferred aux is only unioned in because the gate itself proves it was
			// never sent this content.
			const skippedAuxiliaries =
				collected !== undefined
					? await this.skippedAuxiliaryServerIds(
							filePath,
							clientScope,
							options,
							spawned,
						)
					: { brokenSkippedServerIds: [], policySkippedServerIds: [] };
			const brokenSkippedServerIds = skippedAuxiliaries.brokenSkippedServerIds;
			// #4760: a scanner declined because its resolved root is at or above
			// `$HOME` never spawned, so it is uncovered exactly like a breaker skip — but
			// the cause is a root policy, not a broken server. It keeps its own field.
			const policySkippedServerIds = skippedAuxiliaries.policySkippedServerIds;
			// #1549: the fourth door, and the one this issue opened. An auxiliary that
			// missed a deadline no longer makes the touch inconclusive, so it MUST arrive
			// here instead — otherwise the fix would launder a scanner blackout into a
			// clean bill of health, which is the #1459/#1493 false-clean pointing the other
			// way. Two shapes reach this and no aux outcome row: an auxiliary whose notify
			// write timed out or rejected, and one that produced no publication evidence
			// when the wait lapsed (including on a NON-collecting touch, which derives no
			// outcome rows at all). The content-bound exemption is honored through the same
			// `auxCoversThisContent` predicate the merge uses — one rule, so a scanner
			// cannot be named uncovered while its findings ride along in `.diags`, or the
			// reverse. The Set dedups against the ids `auxiliaryCoverageGap` reported.
			const auxNoAnswerServerIds = spawned
				.filter(
					(entry) =>
						isAuxiliary(entry.info) &&
						(diagnosticsUnansweredServerIds.includes(entry.info.id) ||
							notifyWriteTimedOutServerIds.includes(entry.info.id)) &&
						!auxCoveredAtMerge.has(entry.info.id),
				)
				.map((entry) => entry.info.id);
			// #1586: whatever the doors contributed, the RESULT's coverage claim is
			// settled from the MERGE's frozen evaluation — never a fresh one, which is
			// what made this an overclaim in review (see `auxCoveredAtMerge`). The
			// per-door filters above are not redundant with this one: they shape the
			// `lsp_scanner_coverage_gap` fields, which each answer "what did THIS door
			// see", while this settles "what does the touch speak for". It matters most
			// for `auxUnconfirmedServerIds`, decided when the aux wait ended and therefore
			// strictly BEFORE the merge — reconciling it here is what keeps a scanner from
			// being named while the merge kept its findings. A breaker-skipped scanner
			// never reached `spawned`, so it is not in the covered set and stays named:
			// fail closed.
			const unconfirmedServerIds = [
				...new Set([
					...(auxUnconfirmedServerIds ?? []),
					...auxNoAnswerServerIds,
					...uncoveredDeferredServerIds,
					// #6041: the merge dropped these findings after the wait's row read
					// them answered, so the touch cannot speak for the scanner.
					...unboundAuxiliaryServerIds,
					...brokenSkippedServerIds,
					...policySkippedServerIds,
				]),
			].filter((serverId) => !auxCoveredAtMerge.has(serverId));
			const coverageGap = unconfirmedServerIds.length > 0;
			// The record that proves a blackout is no longer read as clean: one row per
			// touch that a scanner did not cover, naming the scanner and the reason.
			if (
				brokenSkippedServerIds.length > 0 ||
				policySkippedServerIds.length > 0 ||
				uncoveredDeferredServerIds.length > 0 ||
				// #1549: the auxiliary deadline misses that used to surface as a blanket
				// `inconclusive` need their own row now that the touch reports usable
				// findings — otherwise the fix would remove the only record of the blackout.
				auxNoAnswerServerIds.length > 0
			) {
				const configFailureSuffix = (serverId: string): string => {
					const failure = spawned
						.find((entry) => entry.info.id === serverId)
						?.client.getConfigLoadFailure?.();
					return failure ? ` (server reported: ${failure})` : "";
				};
				for (const serverId of unconfirmedServerIds) {
					const reasons = [
						brokenSkippedServerIds.includes(serverId) && "breaker skip",
						policySkippedServerIds.includes(serverId) && "root policy skip",
						uncoveredDeferredServerIds.includes(serverId) && "deferred resync",
						auxNoAnswerServerIds.includes(serverId) &&
							// #4764: WHY it did not answer, when the server said so itself
							// (a failed config load reads like a timeout otherwise).
							`no diagnostics answer${configFailureSuffix(serverId)}`,
					].filter(Boolean);
					incrementDegradationCount({
						kind: "lsp-scanner-coverage-gap",
						subject: `${serverId}:${normalizedPath}`,
						reason: reasons.join(", ") || "scanner coverage gap",
					});
				}
				emitBounded("lsp_scanner_coverage_gap", `${source}:${normalizedPath}`, {
					filePath: normalizedPath,
					durationMs: Date.now() - startedAt,
					metadata: {
						source,
						clientScope,
						...(brokenSkippedServerIds.length > 0 && {
							brokenSkippedServerIds,
						}),
						...(policySkippedServerIds.length > 0 && {
							policySkippedServerIds,
						}),
						// #1586: the deferrals this touch is actually uncovered for. The
						// gate action keeps its own record in `lsp_notify_resync_deferred`;
						// this row exists to prove a blackout, and a scanner already bound
						// to these bytes is not one.
						...(uncoveredDeferredServerIds.length > 0 && {
							deferredResyncServerIds: uncoveredDeferredServerIds,
						}),
						...(auxNoAnswerServerIds.length > 0 && { auxNoAnswerServerIds }),
					},
				});
			}

			// #667: a confirmed (non-inconclusive) diagnostics-mode touch is the
			// "actually warm" signal `ensureWarmForSweep` waits for — mark every
			// spawned server so a later sweep in this session sees the check as a
			// no-op instead of paying the warm-up round trip again.
			//
			// #743: the diagnostics wait is a blanket (touch-wide) gate, but the
			// notify-write timeout is now PER-SERVER — a healthy server whose sibling's
			// write stalled must still be eligible, so only servers whose OWN write
			// timed out are skipped here (rather than gating the whole loop on the
			// file-level `inconclusive`).
			//
			// #1470/#1493: same per-server reasoning for an auxiliary that contributed
			// no evidence. "Demonstrated ready" means this server answered for this
			// file; an auxiliary our grace timer cut off, or one that stayed silent
			// through its own budget, demonstrably did not.
			//
			// NO TEST PINS THIS LINE, and that is a property of today's readers rather
			// than a coverage gap: `ensureWarmForSweep` filters auxiliaries out
			// of its server list entirely (`!isAuxiliary`), so no reader consumes
			// an auxiliary's
			// `demonstratedReady` mark and deleting this `continue` changes no observable
			// behavior (verified by mutation — the LSP suite stays green). It stays
			// because the mark's meaning is "this server answered", and the moment any
			// reader stops filtering auxiliaries out, marking a cut-off scanner warm
			// would let it skip a warm-up it never earned.
			//
			// #1549: `diagnosticsTimedOut` is primary-attributed now, so this loop can be
			// reached with an auxiliary that never answered — including on a NON-COLLECTING
			// touch, which derives no aux wait-outcome rows. `unconfirmedServerIds` covers
			// that case because `auxNoAnswerServerIds` is computed for every touch, not only
			// a collecting one; an unheard scanner is therefore already excluded here and
			// needs no separate guard. A primary cannot reach this loop unheard at all: it
			// would have set `diagnosticsTimedOut`, and the gates that clear that flag
			// retract its attribution precisely because they certified its silence AS the
			// answer (`retractPrimaryTimeoutAttribution`).
			const notifyTimedOutServerIds = new Set(notifyWriteTimedOutServerIds);
			const uncoveredServerIds = new Set(unconfirmedServerIds);
			if (diagnosticsMode !== "none" && !diagnosticsTimedOut) {
				for (const entry of spawned) {
					if (notifyTimedOutServerIds.has(entry.info.id)) continue;
					if (uncoveredServerIds.has(entry.info.id)) continue;
					const key = await this.demonstratedReadyKeyFor(entry.info, filePath);
					// #3502: only for the client still registered under the key. One
					// retired while this touch awaited (a crash respawn, an eviction)
					// must not hand its answer to the replacement.
					if (key && this.state.clients.get(key) === entry.client)
						this.markDemonstratedReadyKey(key);
				}
			}

			// Prime the last-known cache WITH the hash of the content we just synced,
			// so a hot-path consumer (actionable-warnings at turn_end) can verify the
			// cached diagnostics are for the current bytes before reusing them instead
			// of paying for a second open+wait. Only when we actually collected — a
			// non-collecting touch (didChange-only) leaves the prior entry intact.
			// Skip this entirely when the touch was inconclusive: an unconfirmed
			// empty `collected` must never erase a previously-confirmed non-empty
			// record (that's the #570 bug — a timeout silently reporting as clean
			// and wiping out known-good diagnostic state).
			// #1470/#1493: a PARTIAL touch is the same hazard wearing a different flag.
			// Its merged array is missing whatever the unreporting auxiliary would have said, so
			// priming the cache with it would let `actionable-warnings`' hash-guarded
			// read replay a partially-covered result as an authoritative observation —
			// and an empty one would DELETE a previously-confirmed record on the strength
			// of a scanner that never answered. Skip the prime; the next read pays a real
			// round trip instead of trusting an incomplete one.
			if (collected !== undefined && !inconclusive && !coverageGap) {
				const normalizedKey = normalizeMapKey(filePath);
				if (collected.length > 0) {
					this.lastKnownDiagnostics.set(normalizedKey, collected);
					this.lastKnownContentHash.set(
						normalizedKey,
						this.hashContent(content),
					);
				} else {
					this.lastKnownDiagnostics.delete(normalizedKey);
					this.lastKnownContentHash.delete(normalizedKey);
				}
			}

			// #1179 (shape-5 structural fix): build the result WRAPPER. The two flags
			// that used to ride the returned array as NON-enumerable side-channels
			// (`Object.defineProperty(collected, ...)`, dropped by any `[...]`/`.filter`/
			// `JSON` copy — the #1094/#1096 loss class) are now EXPLICIT ENUMERABLE
			// fields on this wrapper. `.diags` holds the array a copy operates on, so the
			// flags survive by construction. Field presence mirrors the old attachment
			// conditions EXACTLY: `inconclusive` only for a confirmed-inconclusive
			// collect, `binding` only for a collecting touch — a non-collecting touch
			// keeps resolving `{ diags: [] }`, no flags.
			const result: TouchFileResult = { diags: collected ?? [] };
			// Cold-spawn attribution feeds the tier-aware cascade's collecting touch
			// only: a non-collecting touch and switch-off keep master's `{ diags: [] }`
			// shape.
			if (collected !== undefined && isTierAwareCascadeEnabled()) {
				const coldSpawnServerIds = [
					...new Set([...spawnedByThisTouchServerIds, ...joinedSpawnServerIds]),
				];
				if (coldSpawnServerIds.length > 0) {
					result.coldSpawnServerIds = coldSpawnServerIds;
				}
			}
			// #5727: the auxiliaries whose answer is bound to these bytes (the
			// merge's frozen set). An inconclusive touch names no coverage gap, so
			// "not named" is no evidence an auxiliary answered; only this list is.
			// #5812 r5: a conclusive touch names them too, so a write's verdict can
			// speak for an auxiliary's pending cascade row.
			if (collected !== undefined && auxCoveredAtMerge.size > 0) {
				result.answeredServerIds = [...auxCoveredAtMerge];
			}
			// #6175: every primary server declares it reports no diagnostics. A fact
			// about the primary only, recorded beside any auxiliary answer or gap.
			const primaryNoDiagnostics =
				collected !== undefined &&
				noDiagnosticsServerIds.length > 0 &&
				primaryEntries.length > 0 &&
				primaryEntries.every((entry) =>
					noDiagnosticsServerIds.includes(entry.info.id),
				);
			if (primaryNoDiagnostics && collected !== undefined) {
				// #6175: the one extra field wording reads; the outcome above is the
				// same one a timed-out primary produces on master.
				result.primaryNoDiagnostics = true;
			}
			const primaryDiagnosticsUnsupported =
				diagnosticsUnsupportedServerIds.some((serverId) =>
					spawned.some(
						(entry) => entry.info.id === serverId && !isAuxiliary(entry.info),
					),
				);
			if (diagnosticsUnsupportedServerIds.length > 0) {
				result.diagnosticsUnsupportedServerIds =
					diagnosticsUnsupportedServerIds;
			}

			if (collected !== undefined && inconclusive) {
				result.inconclusive = true;
				// #1549: name the primary that produced the verdict and which deadline it
				// missed, so a forensic sweep reads the cause instead of inferring it from
				// duration histograms. Absent ids on an inconclusive touch mean the
				// attribution was not derivable (a client with no per-path publication
				// stamp) — honest, and the same fail-closed verdict as before.
				if (verdict.inconclusiveServerIds) {
					result.inconclusiveServerIds = verdict.inconclusiveServerIds;
				}
				result.inconclusiveReason = verdict.inconclusiveReason;
				if (verdict.inconclusiveDetail !== undefined) {
					result.inconclusiveDetail = verdict.inconclusiveDetail;
				}
				if (verdict.disabledPrimaryServerIds) {
					result.disabledPrimaryServerIds = verdict.disabledPrimaryServerIds;
				}
				if (verdict.primaryUnavailableCause) {
					result.primaryUnavailableCause = verdict.primaryUnavailableCause;
				}
			} else if (collected !== undefined && primaryDiagnosticsUnsupported) {
				// A latched (diagnostics-unsupported) primary has no diagnostic confirmation to report,
				// but an uncovered auxiliary still needs to be named for delivery.
				if (unconfirmedServerIds.length > 0) {
					result.unconfirmedServerIds = [...unconfirmedServerIds];
				}
			} else if (collected !== undefined && coverageGap) {
				// #1470/#1493: narrowed, not collapsed. Reached for EITHER no-answer
				// shape — a cut-off auxiliary or a silent one with nothing published for
				// this content. The primary's findings ride along in `.diags` exactly as
				// before; what changes is that the touch now states which servers it does
				// not speak for, so no consumer can read this as a full clean bill of
				// health.
				result.confirmation = "partial";
				result.unconfirmedServerIds = [...unconfirmedServerIds];
			} else if (collected !== undefined && !primaryDiagnosticsUnsupported) {
				// Preserve the lower-level affirmative result across consumers. In
				// particular, the silent-clean gates above clear diagnosticsTimedOut only
				// after a successful notify and capability-confirmed wait; reclassifying
				// that empty array later would discard the evidence that made it clean.
				result.confirmation = "confirmed";
			}
			// #6083: the shared primary-answer verdict, set here where the
			// producer knows all three disqualifiers (inconclusive verdict,
			// unsupported primary, coverage narrowing). True exactly in the
			// partial/confirmed branches above. Absent on a non-collecting
			// touch, which claims no answer.
			if (collected !== undefined) {
				result.primaryAnswered =
					!inconclusive && !primaryDiagnosticsUnsupported;
			}

			// #1095: attach the merged content binding so a consumer can ask whether
			// these diagnostics were computed against current disk. Composed across every
			// spawned client so a single client whose view diverged from disk marks the
			// whole merged result mismatched. Disk verify is lazy + memoized per
			// (file, mtime).
			let binding: DiagnosticBinding | undefined;
			if (collected !== undefined) {
				binding = this.mergeBinding(
					filePath,
					// Optional-chain so a client without the getter (test doubles, a
					// partially-mocked client) yields "unknown" rather than throwing —
					// unknown preserves pre-#1095 behavior for that contributor.
					[
						// #1459/#1549: a contributor whose findings the merge DROPPED must
						// not decide the merged verdict either — its binding describes
						// bytes this result no longer contains.
						// #1586: read off the same frozen set the drop used. Filtering the
						// raw deferral set instead excluded the fingerprint of a
						// deferred-but-COVERED scanner whose findings the merge had just
						// kept, which diverges whenever the primary is version-less and
						// that scanner is the only contributor with a fingerprint.
						// #1095 (P3-b): a tsserver sync-confirmed answer is authoritative
						// for the current buffer but not tied to the publish-path
						// fingerprint, so the raced primary's publish binding is left out
						// ("unknown") and a stale one cannot demote it. #6015: the
						// auxiliaries beside it still compose.
						...spawned
							.filter(
								(entry) =>
									!droppedAuxiliaryServerIds.has(entry.info.id) &&
									!(syncConfirmed && entry === primaryEntries[0]),
							)
							.map((entry) => entry.client.getDiagnosticBinding?.(filePath)),
						...carriedAuxiliary.map((entry) => entry.binding),
					],
				);
				result.binding = binding;
			}

			// #5040: WHICH contributor's answer this merge reports without having
			// refreshed it. A push-only server that already holds these bytes has its
			// notify skipped (`shouldSkipNotify`), so `clearDiagnosticsForPath` never runs
			// and the cache entry this merge reads may predate the caller's own change.
			// Name the oldest such entry so a caller that owns the edit clock can decide
			// whether the answer describes the state after that change — never inferred
			// here, because only the caller knows what changed. A publication that landed
			// for the path inside this touch (`getDiagnosticsVersionForPath` past the
			// pre-notify baseline, which covers push AND pull) or the #707 sync confirm
			// (`syncConfirmed`, a command answer rather than a cached observation) is the
			// touch's OWN answer and is never reported here. Auxiliaries are excluded:
			// their findings are file-local, so an edit elsewhere cannot invalidate them
			// (#1720), and the coverage gap already speaks for their silence. That
			// exclusion is defensive and unreachable from the cascade, the only reader:
			// its touch is primary-scoped, so no auxiliary is ever spawned on it, and
			// no test pins the line. Likewise the oldest-wins pick below only has two
			// candidates under a `clientScope: "all"` touch, which no reader makes.
			if (collected !== undefined && !syncConfirmed) {
				let reusedAnswer: TouchFileResult["reusedAnswer"];
				for (const entry of spawned) {
					if (isAuxiliary(entry.info)) continue;
					if (notifyWriteTimedOutServerIds.includes(entry.info.id)) continue;
					// The pre-notify per-path version this touch already read: a
					// publication past it, at the moment `collected` was merged, landed
					// inside the touch and is in `collected`.
					const versionBeforeTouch = diagnosticBaselines.get(entry.client);
					const merged = answerAtMerge.get(entry.client);
					if (
						versionBeforeTouch !== undefined &&
						merged?.pathVersion !== undefined &&
						merged.pathVersion > versionBeforeTouch
					)
						continue;
					const publishedAt = merged?.publishedAt;
					if (publishedAt === undefined) continue;
					if (
						reusedAnswer === undefined ||
						publishedAt < reusedAnswer.publishedAt
					) {
						reusedAnswer = {
							serverId: entry.info.id,
							publishedAt,
							...(answersUnchangedResend(
								serverTraits(entry.info).resendRecheck,
							) && {
								rechecks: true as const,
							}),
						};
					}
				}
				if (reusedAnswer) result.reusedAnswer = reusedAnswer;
			}

			// The recent-touches entries are recorded per server inside the notify-write
			// loop above, at the moment each server's own write lands (#1253) — a server
			// whose write timed out or rejected deliberately gets none, so the next touch
			// re-pushes it rather than debouncing a failure into a later touch that looks
			// fully delivered. Nothing to record here: a skipped server keeps its original
			// entry (and timestamp) so its window still expires naturally instead of being
			// extended by every reuse.
			// #2810: the half of the coverage gap that has a delivery path. Derived
			// from `unconfirmedServerIds` so the two can never disagree about the
			// same scanner, and intersected with the marked set so "findings will
			// arrive through the late path" is said only where a pending pair
			// exists. Everything else in the gap — a #1459 deferral, a breaker
			// skip, an ast-grep already covered by its napi fallback — keeps the
			// honest "silent, diagnostics are incomplete" half.
			const lateDeliveryPending = unconfirmedServerIds.filter((serverId) =>
				(lateDeliveryServerIds ?? []).includes(serverId),
			);
			if (lateDeliveryPending.length > 0) {
				result.deferredServerIds = lateDeliveryPending;
			}
			// #3528 r2: a caller that must not claim a sync it did not make
			// (`resyncLspFile`) reads which servers never got this content.
			if (supersededServerIds.length > 0) {
				result.supersededServerIds = supersededServerIds;
			}

			logLatency({
				type: "phase",
				phase: "lsp_touch_file",
				filePath: normalizedPath,
				durationMs: Date.now() - startedAt,
				metadata: {
					serverCountReady: spawned.length,
					// #6172: name the servers this touch waited on, as the
					// `lsp_diagnostics_timeout` row does, so per-server touch
					// latency is readable from the field log.
					serverIds: spawned.map((e) => e.info.id),
					clientScope,
					diagnosticsMode,
					source,
					failureKind: "success",
					collectedDiagnostics: collected?.length,
					// #1095: observability so an unbinding server is diagnosable —
					// "bound" (matches disk) / "mismatch" (diverged) / "unknown"
					// (version-less server or disk unreadable). Absent for non-collecting
					// touches (no merged result to bind).
					...(binding !== undefined && {
						bindingState: bindingStateLabel(binding.boundToCurrentDisk),
					}),
					notifySkipped,
					notifyWriteTimedOut,
					...(noDiagnosticsServerIds.length > 0 && { noDiagnosticsServerIds }),
					// #743: per-server detail — which servers' writes actually timed out.
					// Absent when none did. `notifyWriteTimedOut` is the file-level "at
					// least one" summary.
					...(notifyWriteTimedOutServerIds.length > 0 && {
						notifyWriteTimedOutServerIds,
					}),
					// #3481: servers that did not send this touch's content (a later
					// read won, the path was closing or renamed away, or the client
					// was dead, #3543). Absent when none.
					...(supersededServerIds.length > 0 && { supersededServerIds }),
					...(savedServerIds.length > 0 && { savedServerIds }),
					diagnosticsTimedOut,
					inconclusive,
					// #1549: the attribution the issue's observability contract asks for —
					// WHICH primary made the touch inconclusive and which deadline it missed
					// (`notify-write` vs `diagnostics-wait`, or `mixed`). Absent on a
					// conclusive touch, which blames nobody.
					...(verdict.inconclusiveServerIds && {
						inconclusiveServerIds: verdict.inconclusiveServerIds,
					}),
					...(verdict.inconclusiveReason && {
						inconclusiveReason: verdict.inconclusiveReason,
					}),
					...(verdict.inconclusiveDetail !== undefined && {
						inconclusiveDetail: verdict.inconclusiveDetail,
					}),
					// #1470: the touch's own honesty verdict, so a `cut_off` row in
					// `lsp_aux_wait_outcome` can be joined to the touch that produced it and
					// shown NOT to have claimed confirmation for that server's coverage.
					// Absent for a non-collecting touch, which claims nothing either way.
					...(result.confirmation !== undefined && {
						confirmation: result.confirmation,
					}),
					// #6083: the shared primary-answer verdict, beside `confirmation`
					// so a forensic sweep can tell an unpublished-primary touch
					// (no confirmation, primaryAnswered:false) from a partial one.
					...(result.primaryAnswered !== undefined && {
						primaryAnswered: result.primaryAnswered,
					}),
					// R8 (#714): server ids of auxiliaries whose push wait was cut off by
					// the aux grace window (primary settled clean + aux timed out in grace).
					// Absent when no aux was cut off. These servers' diagnostics are
					// advisory-only and will surface on the next edit from their cache.
					...(auxCutOffServerIds !== undefined && { auxCutOffServerIds }),
					// #1493: the full set the confirmation was narrowed on — the cut-off
					// ids plus every auxiliary that stayed silent with nothing published
					// for this content. Absent when the touch speaks for every server.
					// This is the join key for the issue's observability contract: a
					// `silent` row in `lsp_aux_wait_outcome` must appear here, on a touch
					// whose `confirmation` is `"partial"`.
					...(auxUnconfirmedServerIds !== undefined && {
						auxUnconfirmedServerIds,
					}),
					// #1459: scanners this touch does not speak for because their breaker
					// was open, or because the resync gate deferred their write. Separate
					// fields because these two doors open BEFORE any wait, so neither can
					// appear in an `lsp_aux_wait_outcome` row on the sweep path. Absent
					// when every configured scanner got this content — #1586 included: a
					// deferred scanner already bound to these bytes is covered, so it is not
					// named here either. The gate's own action is recorded regardless, in
					// `lsp_notify_resync_deferred`.
					...(brokenSkippedServerIds.length > 0 && { brokenSkippedServerIds }),
					...(policySkippedServerIds.length > 0 && { policySkippedServerIds }),
					...(uncoveredDeferredServerIds.length > 0 && {
						deferredResyncServerIds: uncoveredDeferredServerIds,
					}),
					// #2810: the scanners this touch promised late delivery for, so a
					// field query can join the promise to the pending pair that has to
					// honour it — and tell it apart from `deferredResyncServerIds`
					// above, which is the door that opened BEFORE any wait and has no
					// delivery path at all.
					...(lateDeliveryPending.length > 0 && {
						lateDeliveryServerIds: lateDeliveryPending,
					}),
					// #1549: auxiliaries whose own deadline lapsed — the wait produced no
					// publication, or the notify write never landed. Distinct from the fields
					// above (a different door) and from `auxUnconfirmedServerIds` (derived
					// from aux wait-outcome rows, which a non-collecting touch never emits).
					...(auxNoAnswerServerIds.length > 0 && { auxNoAnswerServerIds }),
				},
			});
			return result;
		} finally {
			for (const lease of leaseKeys)
				this.clientRegistry.releaseClientLease(lease.key, lease.server);
		}
	}

	/**
	 * #2052: the file's nearest marker root, but ONLY when the file is outside
	 * every initialized session cwd. Returns undefined (no decline) otherwise.
	 *
	 * The cheap registry test runs FIRST so an in-session file — the hot path —
	 * pays one bounded map walk and never the `server.root()` filesystem walks.
	 */
	private async findOutsideProjectRoot(
		filePath: string,
	): Promise<string | undefined> {
		if (!this.clientRegistry.fileIsOutsideRegisteredRoots(filePath))
			return undefined;
		// Phase A adopted projects are deliberately not registered as session
		// roots: they may receive per-file LSP diagnostics, but must never widen
		// the session-wide bookkeeping population. The shared resolver is the
		// admission seam, so this gate cannot drift from tool_result's decision.
		if (this.clientRegistry.analysisRootModeForFile(filePath) === "adopted")
			return undefined;
		const candidates = await Promise.all(
			this.serversWithLiveReaderRoots(filePath).map((server) =>
				server.root(filePath),
			),
		);
		// #5720: a declined root is a symbol, never a path, so `typeof` drops it.
		return candidates.find(
			(candidate): candidate is string =>
				typeof candidate === "string" && candidate !== "",
		);
	}

	/**
	 * #2052: one bounded record per normalized foreign root per session.
	 *
	 * `operation` is a PARAMETER, not a constant: `touchFile` and
	 * `getDiagnostics` both decline here, and a record that always claimed
	 * "touchFile" would erase which call site actually refused — the
	 * discriminating identity a bounded record has to preserve. The ledger's
	 * rising edge is keyed on the root, so many files under one foreign root
	 * still collapse to a single detailed row.
	 *
	 * #5954: the record shows the path and the roots as the gate held them,
	 * never re-normalised for display. Normalising both sides here once printed
	 * two equal paths while the gate, comparing other spellings, declined.
	 */
	private recordOutsideRootDecline(
		filePath: string,
		nearestRoot: string,
		operation: "touchFile" | "getDiagnostics",
	): void {
		const root = normalizeMapKey(nearestRoot);
		emitBounded(
			"lsp_capability_skip",
			root,
			{
				filePath,
				durationMs: 0,
				metadata: {
					operation,
					nearestMarkerRoot: nearestRoot,
					sessionRoots: getSessionRootsForTelemetry().join(", "),
					identity: root,
				},
			},
			{
				ledgerKind: "lsp-capability-skip",
				risingEdgePer: "identity",
				reason: `declined LSP root outside session cwd: ${root}`,
			},
		);
	}

	/**
	 * Get diagnostics for a file
	 */
	getDiagnosticsHealth(filePath: string): LSPDiagnosticsHealth | undefined {
		return this.lastDiagnosticsHealth.get(normalizeMapKey(filePath));
	}

	/**
	 * Return whatever LSP diagnostics were last cached for this file without
	 * triggering a fresh open / wait / merge. Returns `undefined` when nothing
	 * was ever cached; callers should treat that as distinct from "cached but
	 * empty" (`[]`), which means LSP confirmed no diagnostics last time.
	 *
	 * Intended for hot-path consumers (e.g. actionable-warnings at turn_end)
	 * that already paid for a `touchFile` during dispatch and just want to
	 * read the result without a second LSP round trip.
	 *
	 * Pass `expectedContentHash` (sha256 of the current file bytes) to guard
	 * against staleness: the entry is returned only when it was primed by a
	 * `touchFile` for the *same* content. On mismatch — or for an entry written
	 * without content (the service-level merge) — this returns `undefined` so the
	 * caller does a fresh check instead of serving a previous turn's diagnostics.
	 * Omit it for display consumers (the widget) that accept last-known.
	 */
	getLastKnownDiagnostics(
		filePath: string,
		expectedContentHash?: string,
	): import("./client.js").LSPDiagnostic[] | undefined {
		const normalizedKey = normalizeMapKey(filePath);
		if (expectedContentHash !== undefined) {
			const knownHash = this.lastKnownContentHash.get(normalizedKey);
			if (knownHash === undefined || knownHash !== expectedContentHash) {
				return undefined;
			}
		}
		return this.lastKnownDiagnostics.get(normalizedKey);
	}

	async getDiagnostics(
		filePath: string,
		diagnosticsMode: LSPDiagnosticsMode = "full",
		/**
		 * #4323: servers to leave unacquired, as `touchFile`'s option of the same
		 * name. The `lsp_diagnostics` fallback passes the auxiliaries the
		 * operator's configuration turns off.
		 */
		excludeServerIds?: ReadonlySet<string>,
	): Promise<import("./client.js").LSPDiagnostic[]> {
		const normalizedPath = normalizeMapKey(filePath);
		const outsideRoot = await this.findOutsideProjectRoot(filePath);
		if (outsideRoot) {
			this.recordOutsideRootDecline(filePath, outsideRoot, "getDiagnostics");
			return [];
		}
		if (this.checkDestroyed()) {
			this.lastDiagnosticsHealth.set(normalizedPath, {
				health: "destroyed",
				failureKind: "destroyed",
				serverCountAttempted: 0,
				serverCountReady: 0,
				candidateServerIds: getServersForFileWithConfig(filePath).map(
					(s) => s.id,
				),
				mergedCount: 0,
				dedupDroppedCount: 0,
				checkedAt: new Date().toISOString(),
			});
			return [];
		}
		const startedAt = Date.now();
		// #4323: a server this read leaves unacquired is not a candidate for it,
		// so the unavailable text never names one the operator switched off.
		const candidateServerIds = aggregateServersForFile(filePath).flatMap((s) =>
			excludeServerIds?.has(s.id) ? [] : [s.id],
		);
		const resolvedPrimaryRoots = new Map<string, string>();
		const trustRefusedServerIds = new Set<string>();
		const { clients: spawned, serverCountAttempted } =
			await this.getClientsForFile(
				filePath,
				excludeServerIds,
				resolvedPrimaryRoots,
				undefined,
				false,
				trustRefusedServerIds,
			);
		if (spawned.length === 0) {
			// #4323: an excluded server's last answer is not this read's answer.
			// Drop its rows from what this caller sees; the shared store keeps
			// them for callers that did not exclude it.
			// #4956 r6: and only a candidate's rows. The live path below rewrites the
			// store from `spawned`, so a row of a server this read does not name (an
			// opt-in fallow the per-edit door stored, switched off since) is no part
			// of its answer. `candidateServerIds` already leaves out every excluded
			// server, so this one set covers #4323's exclusions too. A row naming no
			// server stays, as `dropExcludedServers` documents.
			const stored = this.lastKnownDiagnostics.get(normalizedPath);
			const notCandidates = new Set<string>();
			for (const d of stored ?? []) {
				const id =
					d.serverId ?? findAuxiliaryProfileForSource(d.source)?.serverId;
				if (id && !candidateServerIds.includes(id)) notCandidates.add(id);
			}
			const stale =
				stored &&
				dropExcludedServers({ diagnostics: stored }, notCandidates).diagnostics;
			const failureKind = stale?.length ? "no_clients_stale" : "no_clients";
			// #4322: with nothing acquired, every primary that resolved a root went
			// unanswered, so an empty answer here is not a clean one.
			const unanswered = unansweredPrimaries(
				spawned,
				resolvedPrimaryRoots,
				filePath,
				trustRefusedServerIds,
			);
			const unavailablePrimaryServerIds = unanswered.serverIds;
			this.lastDiagnosticsHealth.set(normalizedPath, {
				health: failureKind,
				failureKind,
				serverCountAttempted,
				serverCountReady: 0,
				candidateServerIds,
				mergedCount: stale?.length ?? 0,
				dedupDroppedCount: 0,
				checkedAt: new Date().toISOString(),
				unavailablePrimaryServerIds,
				...(unanswered.disabledServerIds.length > 0 && {
					disabledPrimaryServerIds: unanswered.disabledServerIds,
				}),
				...(unavailablePrimaryServerIds.length > 0 && {
					primaryUnavailableCause: unanswered.cause,
				}),
			});
			logLatency({
				type: "phase",
				phase: "lsp_diagnostics_aggregate",
				filePath: normalizedPath,
				durationMs: Date.now() - startedAt,
				metadata: {
					serverCountAttempted,
					serverCountReady: 0,
					mergedCount: stale?.length ?? 0,
					dedupDroppedCount: 0,
					failureKind,
					health: failureKind,
					servers: [],
					...(unavailablePrimaryServerIds.length > 0 && {
						unavailablePrimaryServerIds,
					}),
				},
			});
			return stale ?? [];
		}

		// Per-server entries produced by client waits. Each promise resolves
		// with a PerServerEntry; raceToCompletion collects them as they finish.
		type PerServerEntry = {
			answered: boolean;
			serverId: string;
			launchVariant?: LspLaunchVariant;
			waitMs: number;
			diagnosticCount: number;
			diagnostics: import("./client.js").LSPDiagnostic[];
		};

		const clientWaits: Promise<PerServerEntry>[] = spawned.map(
			async (entry) => {
				const waitStart = Date.now();
				const launchVariant = entry.client.getLaunchVariant?.();
				const strategy = getStrategy(entry.info.id, launchVariant);
				let outcome = await entry.client.waitForDiagnostics(
					filePath,
					strategy.aggregateWaitMs,
				);
				let diagnostics = entry.client.getDiagnostics(filePath);
				const firstWaitMs = Date.now() - waitStart;
				if (
					strategy.expectSemanticSecondPush &&
					diagnostics.length === 0 &&
					firstWaitMs < DIAGNOSTICS_SEMANTIC_SETTLE_THRESHOLD_MS
				) {
					outcome = await entry.client.waitForDiagnostics(
						filePath,
						DIAGNOSTICS_SEMANTIC_SETTLE_WAIT_MS,
					);
					diagnostics = entry.client.getDiagnostics(filePath);
				}
				return {
					answered: outcome === "answered" || diagnostics.length > 0,
					serverId: entry.info.id,
					launchVariant,
					waitMs: Date.now() - waitStart,
					diagnosticCount: diagnostics.length,
					diagnostics,
				};
			},
		);

		// Document mode: 0ms grace — return as soon as any client has results.
		// Full mode: 400ms grace — wait a bit for other clients to catch up.
		const graceMs = diagnosticsMode === "document" ? 0 : EARLY_UNBLOCK_GRACE_MS;
		// #5419 F2: PI_LENS_LSP_EARLY_UNBLOCK_GRACE_MS=0 disables early unblock in
		// full mode: no answer finalizes the race, so every client is waited for,
		// each already bounded by its own aggregateWaitMs. raceToCompletion keeps its
		// own graceMs 0 ("finalize at the first answer") for document mode and
		// client.ts, so the disable is this caller's predicate, not that contract.
		const earlyUnblockOn =
			diagnosticsMode === "document" || EARLY_UNBLOCK_GRACE_MS > 0;

		// R8 (#714) / #1458 S2: per-promise role descriptors so raceToCompletion
		// can apply a bounded aux grace once every language-role promise has
		// settled. Servers with role:"auxiliary" (opengrep, ast-grep, zizmor, …)
		// get their OWN declared `aggregateWaitMs` budget after the language
		// server settles, capped by the PI_LENS_AUX_GRACE_MS global ceiling
		// (DEFAULT_AUX_GRACE_CEILING_MS) — the same "declared budget, capped by a
		// ceiling" shape `touchFile`'s with-auxiliary push wait uses, so this lane
		// can no longer starve a scanner whose measured warm run (e.g. opengrep
		// ~1.3s) is shorter than the ceiling but longer than a flat short grace.
		// Late arrivals are still dropped (advisory only — they land in the client
		// cache and surface on the next edit). Language-only callers have no
		// auxiliary descriptors, so this path is never entered and there is
		// zero behavior change for the single-server hot path.
		//
		// The role rides through as the server's OWN `entry.info.role`: one
		// vocabulary, so this build is no longer the translation point between
		// `"language"` and a descriptor-shaped `"primary"` (#1488).
		const diagDescriptors: PromiseDescriptor[] = spawned.map((entry) => {
			if (!isAuxiliary(entry.info)) return { role: entry.info.role };
			const strategy = getStrategy(
				entry.info.id,
				entry.client.getLaunchVariant?.(),
			);
			// Deleting this `budgetMs` fails no end-to-end test, and that is
			// expected rather than a coverage gap: every promise in `clientWaits`
			// already self-bounds at this same `strategy.aggregateWaitMs`, so an
			// auxiliary cuts itself off at its declared budget whether or not the
			// shared grace timer also knows about it. The descriptor is what keeps
			// the two agreeing — it is the mitigation for the over-granting
			// `raceToCompletion` documents, and it starts mattering the moment a
			// promise here stops self-bounding. The narrowing itself is pinned in
			// tests/clients/lsp/aggregation.test.ts, which can build the
			// non-self-bounded promises this path cannot.
			return { role: entry.info.role, budgetMs: strategy.aggregateWaitMs };
		});

		// Result-aware racing: trigger early-unblock when any client has results,
		// OR when a seedFirstPush server returns (its first push is authoritative
		// even when empty — waiting longer yields nothing more).
		const perServer = await raceToCompletion(
			clientWaits,
			(results) =>
				earlyUnblockOn &&
				results.some(
					(r) =>
						r.diagnosticCount > 0 ||
						getStrategy(r.serverId, r.launchVariant).seedFirstPush,
				),
			{
				timeoutMs: Math.max(
					...spawned.map(
						(entry) =>
							getStrategy(entry.info.id, entry.client.getLaunchVariant?.())
								.aggregateWaitMs,
					),
				),
				graceMs,
				descriptors: diagDescriptors,
				// #1458 S2: ceiling, not a flat wait — each auxiliary's own
				// budgetMs (above) determines the actual per-touch grace up to
				// this cap. Matches touchFile's ceiling, and names the shared
				// constant instead of repeating its value (#1488).
				auxGraceMs: readEnvAuxGraceMs() ?? DEFAULT_AUX_GRACE_CEILING_MS,
			},
		);

		// Fill in any slots that timed out before producing results.
		const earlyUnblockedCount = spawned.length - perServer.length;
		const perServerFull: PerServerEntry[] = spawned.map((entry) => {
			const found = perServer.find((r) => r.serverId === entry.info.id);
			return (
				found ?? {
					answered: false,
					serverId: entry.info.id,
					launchVariant: entry.client.getLaunchVariant?.(),
					waitMs: getStrategy(entry.info.id, entry.client.getLaunchVariant?.())
						.aggregateWaitMs,
					diagnosticCount: 0,
					diagnostics: [],
				}
			);
		});

		// Deduplicate across servers (same diagnostic reported by multiple tools).

		const merged: import("./client.js").LSPDiagnostic[] = [];
		const seen = new Set<string>();
		let answeredCount = 0;
		for (const entry of perServerFull) {
			if (entry.answered) answeredCount++;
			for (const diagnostic of entry.diagnostics) {
				const key = [
					diagnostic.range.start.line,
					diagnostic.range.start.character,
					diagnostic.message,
				].join(":");
				if (seen.has(key)) continue;
				seen.add(key);
				merged.push({ ...diagnostic, serverId: entry.serverId });
			}
		}

		const rawCount = perServerFull.reduce(
			(sum, entry) => sum + entry.diagnosticCount,
			0,
		);
		const serversWithDiagnostics = perServerFull.filter(
			(entry) => entry.diagnosticCount > 0,
		).length;
		const unanswered = unansweredPrimaries(
			spawned,
			resolvedPrimaryRoots,
			filePath,
			trustRefusedServerIds,
		);
		const unavailablePrimaryServerIds = unanswered.serverIds;
		const timedOut = answeredCount === 0;
		const partialTimeout = answeredCount > 0 && answeredCount < spawned.length;
		const failureKind = timedOut
			? "timeout"
			: merged.length === 0
				? "ok_empty"
				: "success";

		this.lastDiagnosticsHealth.set(normalizedPath, {
			health: failureKind === "success" ? "ok" : "ok_empty",
			failureKind,
			partialTimeout,
			serverCountAttempted,
			serverCountReady: perServerFull.length,
			candidateServerIds,
			mergedCount: merged.length,
			dedupDroppedCount: rawCount - merged.length,
			checkedAt: new Date().toISOString(),
			unavailablePrimaryServerIds,
			...(unanswered.disabledServerIds.length > 0 && {
				disabledPrimaryServerIds: unanswered.disabledServerIds,
			}),
			...(unavailablePrimaryServerIds.length > 0 && {
				primaryUnavailableCause: unanswered.cause,
			}),
		});

		logLatency({
			type: "phase",
			phase: "lsp_diagnostics_aggregate",
			filePath: normalizedPath,
			durationMs: Date.now() - startedAt,
			metadata: {
				serverCountAttempted,
				serverCountReady: perServerFull.length,
				serverCountWithDiagnostics: serversWithDiagnostics,
				mergedCount: merged.length,
				dedupDroppedCount: rawCount - merged.length,
				earlyUnblockedCount,
				diagnosticsMode,
				failureKind,
				partialTimeout,
				health: failureKind === "success" ? "ok" : "ok_empty",
				servers: perServerFull.map((entry) => ({
					id: entry.serverId,
					waitMs: entry.waitMs,
					diagnosticCount: entry.diagnosticCount,
				})),
				// #4322: present only when auxiliaries alone answered.
				...(unavailablePrimaryServerIds.length > 0 && {
					unavailablePrimaryServerIds,
				}),
			},
		});

		// Keep last known so the widget can show stale diagnostics if LSP dies.
		// Live clients returning [] means genuinely no errors — clear the stale
		// entry so the widget doesn't show resolved issues. This path has no
		// content in hand, so drop any content hash: a hash-guarded read won't
		// trust this entry as current (it falls through to a fresh check), while
		// the unguarded widget read still gets last-known for display.
		if (merged.length > 0) {
			this.lastKnownDiagnostics.set(normalizedPath, merged);
		} else if (!timedOut && !partialTimeout) {
			this.lastKnownDiagnostics.delete(normalizedPath);
		}
		this.lastKnownContentHash.delete(normalizedPath);

		return merged;
	}

	/**
	 * Delegates to {@link hashDiagnosticContent} rather than re-hashing here. Every
	 * comparison this hash takes part in (`publishedThisContent`, the carried-aux
	 * check, the last-known content guard) is against a hash the client produced
	 * with that function, so the two implementations must agree byte for byte —
	 * a duplicate is a silent divergence waiting for one of them to be tuned.
	 */
	private hashContent(content: string): string {
		return hashDiagnosticContent(content);
	}

	/**
	 * #1095: compose the content `binding` for a merged diagnostics result across
	 * the clients that contributed to it (primary + any auxiliaries). Verifies
	 * each contributor's stored binding against current disk lazily (memoized per
	 * file+mtime by {@link diskBindingCache}) and composes per
	 * {@link composeBoundToCurrentDisk}: ANY contributor mismatches disk → false;
	 * else all "unknown" (or no contributors) → "unknown"; else true. The
	 * surfaced version/contentHash come from the first contributor that carries
	 * them — informational only; the load-bearing field is `boundToCurrentDisk`.
	 * #1104: `version` and `contentHash` are tracked INDEPENDENTLY (not gated on
	 * the same contributor carrying both) — a pull-sourced binding deliberately
	 * has no `version` (the pull protocol has no version-echo concept) but does
	 * carry a real `contentHash`; gating the latter on the former would silently
	 * drop it here even though `boundToCurrentDisk` above already used it.
	 */
	private mergeBinding(
		filePath: string,
		stored: readonly (StoredDiagnosticBinding | undefined)[],
	): DiagnosticBinding {
		const verdicts: BoundToCurrentDisk[] = [];
		let version: number | undefined;
		let contentHash: string | undefined;
		for (const entry of stored) {
			verdicts.push(
				this.diskBindingCache.boundToCurrentDisk(filePath, entry ?? {}),
			);
			if (version === undefined && entry?.version !== undefined) {
				version = entry.version;
			}
			if (contentHash === undefined && entry?.contentHash !== undefined) {
				contentHash = entry.contentHash;
			}
		}
		return {
			version,
			contentHash,
			boundToCurrentDisk: composeBoundToCurrentDisk(verdicts),
		};
	}

	/**
	 * Navigation: go to definition
	 */
	async definition(filePath: string, line: number, character: number) {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return [];
		if (!spawned.client.getOperationSupport().definition) {
			throw new Error(
				"__UNSUPPORTED__ Active LSP server does not advertise support for definition",
			);
		}
		return spawned.client.definition(filePath, line, character);
	}

	/**
	 * Navigation: go to the type definition of the symbol at a position
	 */
	async typeDefinition(filePath: string, line: number, character: number) {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return [];
		if (!spawned.client.getOperationSupport().typeDefinition) {
			throw new Error(
				"__UNSUPPORTED__ Active LSP server does not advertise support for typeDefinition",
			);
		}
		return spawned.client.typeDefinition(filePath, line, character);
	}

	/**
	 * Navigation: go to the declaration of the symbol at a position
	 */
	async declaration(filePath: string, line: number, character: number) {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return [];
		if (!spawned.client.getOperationSupport().declaration) {
			throw new Error(
				"__UNSUPPORTED__ Active LSP server does not advertise support for declaration",
			);
		}
		return spawned.client.declaration(filePath, line, character);
	}

	/**
	 * Navigation: find all references
	 */
	async references(
		filePath: string,
		line: number,
		character: number,
		includeDeclaration = true,
	) {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return [];
		if (!spawned.client.getOperationSupport().references) {
			throw new Error(
				"__UNSUPPORTED__ Active LSP server does not advertise support for references",
			);
		}
		return spawned.client.references(
			filePath,
			line,
			character,
			includeDeclaration,
		);
	}

	/**
	 * Navigation: hover info
	 */
	async hover(filePath: string, line: number, character: number) {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return null;
		if (!spawned.client.getOperationSupport().hover) {
			throw new Error(
				"__UNSUPPORTED__ Active LSP server does not advertise support for hover",
			);
		}
		return spawned.client.hover(filePath, line, character);
	}

	/**
	 * Navigation: signature help at cursor position
	 */
	async signatureHelp(filePath: string, line: number, character: number) {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return null;
		if (!spawned.client.getOperationSupport().signatureHelp) {
			throw new Error(
				"__UNSUPPORTED__ Active LSP server does not advertise support for signatureHelp",
			);
		}
		return spawned.client.signatureHelp(filePath, line, character);
	}

	/**
	 * Navigation: symbols in document
	 */
	async documentSymbol(filePath: string) {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return [];
		if (!spawned.client.getOperationSupport().documentSymbol) {
			throw new Error(
				"__UNSUPPORTED__ Active LSP server does not advertise support for documentSymbol",
			);
		}
		return spawned.client.documentSymbol(filePath);
	}

	/**
	 * Resolves "the target client" for a workspace-scope query that has no
	 * filePath to route through `getClientForFile`. `state.clients` is keyed
	 * `${serverId}:${root}` in spawn order, not role order, so an auxiliary
	 * scanner (ast-grep, opengrep, zizmor, ...) that happens to spawn first in
	 * a polyglot workspace used to win every no-filePath query outright (#1812
	 * — a supporting primary server spawned later never got a look-in). Scans
	 * for the first LIVE client matching `predicate` (when given), preferring
	 * any primary (non-auxiliary) match over an auxiliary one — the same
	 * primary-over-auxiliary preference `getClientForFile` encodes via its
	 * `!isAuxiliary` filter (this file, `getClientForFile`) and
	 * `getAliveServerIds` groups by. `isAlive()` is required for BOTH the
	 * preferred and fallback candidate — mirrors `getCapabilitySnapshots`'s
	 * own no-filePath branch (this file, ~line 5868), whose liveness filter
	 * this helper otherwise duplicates; without it a dead primary would win
	 * over a live, answering auxiliary. Role is read from the map key's
	 * `serverId` prefix through `getServerById` against `LSP_SERVERS`, the
	 * same single source of truth `getCapabilitySnapshots` already parses that
	 * key from — never a second, hand-rolled role table. A `serverId` prefix
	 * absent from `LSP_SERVERS` (should not happen in practice — every spawned
	 * client's key is built from a known server's `id`) resolves to no server,
	 * which `isAuxiliary` reads as `DEFAULT_LSP_SERVER_ROLE` and so falls
	 * through to the primary branch: unknown treated as primary, never
	 * silently dropped. Returns undefined only when NO live client
	 * (primary or auxiliary) matches.
	 */
	private selectWorkspaceScopeClient(
		predicate?: (client: LSPClientInfo) => boolean,
	): { client: LSPClientInfo; serverId: string } | undefined {
		let auxFallback: { client: LSPClientInfo; serverId: string } | undefined;
		for (const [key, client] of this.state.clients) {
			if (!client.isAlive()) continue;
			if (predicate && !predicate(client)) continue;
			const separator = key.indexOf(":");
			const serverId = separator >= 0 ? key.slice(0, separator) : key;
			if (isAuxiliary(getServerById(serverId))) {
				if (!auxFallback) auxFallback = { client, serverId };
				continue;
			}
			return { client, serverId };
		}
		return auxFallback;
	}

	/**
	 * Navigation: workspace-wide symbol search
	 *
	 * #1789: gated on the target server's advertised `workspaceSymbolProvider`
	 * (the same `getOperationSupport().workspaceSymbol` single source of truth
	 * `lsp-document-symbols.ts`'s documentSymbol gate reads — see clients/
	 * lsp-document-symbols.ts:50).
	 *
	 * #1812: without a path, the no-filePath branch used to stop at
	 * `state.clients`' first entry by insertion order regardless of whether it
	 * supported `workspace/symbol` — an auxiliary spawned first silently ate
	 * every query with `[]` and zero requests, even when a supporting primary
	 * server was already spawned too. `selectWorkspaceScopeClient` now scans
	 * for the first client that DOES support it, preferring a primary over an
	 * auxiliary; only when none of the spawned clients support it does this
	 * fall back to `[]`.
	 */
	async workspaceSymbol(
		query: string,
		filePath?: string,
		attribution?: LSPWorkspaceScopeAttribution,
	) {
		if (filePath) {
			const spawned = await this.getClientForFile(
				filePath,
				NAV_CLIENT_WAIT_TIMEOUT_MS,
			);
			if (!spawned) return [];
			if (!spawned.client.getOperationSupport().workspaceSymbol) return [];
			return spawned.client.workspaceSymbol(query);
		}

		const target = this.selectWorkspaceScopeClient(
			(client) => client.getOperationSupport().workspaceSymbol,
		);
		if (!target) return [];
		if (attribution) attribution.workspaceSymbol = target.serverId;
		return target.client.workspaceSymbol(query);
	}

	/**
	 * Commands advertised for workspace/executeCommand. If filePath is given,
	 * the server for that file; otherwise the first active client, preferring
	 * a primary over an auxiliary scanner spawned first (#1812 sweep — see
	 * `selectWorkspaceScopeClient`).
	 */
	async getAdvertisedCommands(
		filePath?: string,
		attribution?: LSPWorkspaceScopeAttribution,
	): Promise<string[]> {
		if (filePath) {
			const spawned = await this.getClientForFile(
				filePath,
				NAV_CLIENT_WAIT_TIMEOUT_MS,
			);
			if (!spawned) return [];
			return spawned.client.getAdvertisedCommands();
		}
		const first = this.selectWorkspaceScopeClient();
		if (!first) return [];
		if (attribution) attribution.getAdvertisedCommands = first.serverId;
		return first.client.getAdvertisedCommands();
	}

	/**
	 * #6043: the settings tree the server for `filePath` was sent in
	 * `workspace/didChangeConfiguration`, so a caller that reads a command reply
	 * as diagnostics (`attemptTsserverSyncDiagnostics`) leaves out the codes the
	 * operator excluded. Routed as `executeCommand` routes, to the file's own
	 * client; `undefined` when there is none or it sent none.
	 */
	async getSentSettings(
		filePath: string,
	): Promise<Readonly<Record<string, unknown>> | undefined> {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		return spawned?.client.getSentSettings?.();
	}

	/** #6549: the send the file's own server holds ({@link heldSendOn}). */
	async getHeldSend(filePath: string): Promise<TsserverHeldSend | undefined> {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		return heldSendOn(spawned?.client, filePath);
	}

	/**
	 * Run a server command via workspace/executeCommand (hardened: allowlisted by
	 * advertisement in the client). If filePath is given, target that file's
	 * server; otherwise the first active client, preferring a primary over an
	 * auxiliary scanner spawned first (#1812 sweep — see
	 * `selectWorkspaceScopeClient`).
	 */
	async executeCommand(
		filePath: string | undefined,
		command: string,
		args?: unknown[],
		mutationContext?: LspMutationContext,
		attribution?: LSPWorkspaceScopeAttribution,
	): Promise<{ executed: boolean; result?: unknown; reason?: string }> {
		if (filePath) {
			const spawned = await this.getClientForFile(
				filePath,
				NAV_CLIENT_WAIT_TIMEOUT_MS,
			);
			if (!spawned) {
				return { executed: false, reason: "no LSP server for file" };
			}
			return spawned.client.executeCommand(command, args, mutationContext);
		}
		const first = this.selectWorkspaceScopeClient();
		if (!first) return { executed: false, reason: "no active LSP server" };
		if (attribution) attribution.executeCommand = first.serverId;
		return first.client.executeCommand(command, args, mutationContext);
	}

	/**
	 * #1640: run a read-only probe command against a server that is ALREADY
	 * running for this file. Two hard guarantees the mutation-channel
	 * `executeCommand` above cannot give a render-path probe:
	 *
	 * - **Never spawns.** It resolves the already-connected client map the way
	 *   other read-only client-map lookups do, instead of routing through
	 *   `getClientForFile` → `ensureClientForServer`. A probe that spawns a
	 *   language-server fleet to answer a question about how to RENDER a
	 *   diagnostic is a cost the caller never asked for — and under warm attach
	 *   the freshly spawned server's answer would not even be the warm session's
	 *   answer.
	 * - **Never opens the mutation window.** `executeReadOnlyCommand` leaves
	 *   `serverEditsAllowed` and `activeMutationContext` alone, so an in-flight
	 *   real command's mutation context survives a concurrent probe.
	 *
	 * Returns `{executed:false}` — never a thrown error and never a spawn — when
	 * no live client owns the file. Callers must read that as UNKNOWN.
	 */
	async executeReadOnlyCommandOnLiveClient(
		filePath: string,
		command: string,
		args?: unknown[],
	): Promise<{ executed: boolean; result?: unknown; reason?: string }> {
		if (this.checkDestroyed()) {
			return { executed: false, reason: "lsp service destroyed" };
		}
		for (const server of this.serversWithLiveReaderRoots(filePath)) {
			const root = await this.clientRegistry.resolveServerRoot(
				server,
				filePath,
			);
			if (!root) continue;
			const entry = this.state.clients.get(
				`${server.id}:${normalizeMapKey(root)}`,
			);
			if (!entry?.isAlive()) continue;
			const run = entry.executeReadOnlyCommand;
			if (typeof run !== "function") continue;
			// #6581: the file's first live client may be an auxiliary. A custom
			// server's row comes after them, so ask the one that offers the command.
			if (!entry.getAdvertisedCommands().includes(command)) continue;
			return run.call(entry, command, args);
		}
		return { executed: false, reason: "no live LSP server for file" };
	}

	/**
	 * Capability snapshot for LSP operations.
	 * If filePath is provided, probes that server. Without a filePath the
	 * snapshot describes the whole workspace, so each capability is ORed
	 * across every client `selectWorkspaceScopeClient` would consider.
	 *
	 * #1846: the no-filePath branch used to report ONE client's capabilities,
	 * whichever `selectWorkspaceScopeClient()` returned with no predicate. In
	 * a multi-primary workspace (say `json` spawned before `typescript`), a
	 * first client that does not advertise `workspaceSymbolProvider` reported
	 * the operation unsupported even though a later client advertises it. The
	 * tool layer then refused the call before `workspaceSymbol()` — which
	 * #1812 taught to find the supporting client — was ever reached
	 * (tools/lsp-navigation.ts, the `runWorkspaceSymbolOperation` gate).
	 *
	 * Each capability resolves through `selectWorkspaceScopeClient` with a
	 * per-capability predicate, so this answer is built from the SAME liveness
	 * and primary-over-auxiliary rules that route the operation itself (see
	 * `selectWorkspaceScopeClient`, this file). A dead client therefore cannot
	 * contribute a capability nobody can execute. Capabilities the base client
	 * already reports true are skipped, so the extra scans only run for the
	 * capabilities it lacks.
	 */
	async getOperationSupport(
		filePath?: string,
		attribution?: LSPWorkspaceScopeAttribution,
	): Promise<import("./client.js").LSPOperationSupport | null> {
		if (filePath) {
			const spawned = await this.getClientForFile(filePath);
			if (!spawned) return null;
			const getter = spawned.client.getOperationSupport;
			if (typeof getter !== "function") return null;
			return getter();
		}

		const readable = (client: LSPClientInfo) =>
			typeof client.getOperationSupport === "function";
		const first = this.selectWorkspaceScopeClient(readable);
		if (!first) return null;
		const aggregate = { ...first.client.getOperationSupport() };
		const contributors: Partial<Record<keyof LSPOperationSupport, string>> = {};
		for (const capability of Object.keys(aggregate) as Array<
			keyof import("./client.js").LSPOperationSupport
		>) {
			if (aggregate[capability]) {
				contributors[capability] = first.serverId;
				continue;
			}
			const supporter = this.selectWorkspaceScopeClient(
				(client) =>
					readable(client) && Boolean(client.getOperationSupport()[capability]),
			);
			if (supporter) {
				aggregate[capability] = true;
				contributors[capability] = supporter.serverId;
			}
		}
		if (attribution) {
			attribution.getOperationSupport = {
				baseClientId: first.serverId,
				contributors,
			};
		}
		return aggregate;
	}

	/**
	 * Capability snapshot for workspace diagnostics support.
	 * If filePath is provided, probes that server; otherwise uses first active client.
	 */
	async getCapabilitySnapshots(
		filePath?: string,
		attribution?: LSPWorkspaceScopeAttribution,
	): Promise<LSPCapabilitySnapshot[]> {
		if (this.checkDestroyed()) return [];
		const snapshots: LSPCapabilitySnapshot[] = [];

		if (filePath) {
			const servers = this.serversWithLiveReaderRoots(filePath);
			for (const server of servers) {
				const root = await this.clientRegistry.resolveServerRoot(
					server,
					filePath,
				);
				if (!root) continue;
				const client = this.state.clients.get(
					`${server.id}:${normalizeMapKey(root)}`,
				);
				// #6709: a live client that declines this document does not serve it,
				// as in `getWarmClientForFile` (#5957).
				if (
					!client?.isAlive() ||
					!this.clientRegistry.servesDocument(server, filePath, client)
				)
					continue;
				snapshots.push({
					serverId: server.id,
					root,
					operationSupport: client.getOperationSupport(),
					workspaceDiagnosticsSupport: client.getWorkspaceDiagnosticsSupport(),
					customServer: server.custom,
					diagnosticsPublished: this.state.diagnosticsPublished.has(server.id),
					diagnosticsUnsupported: this.state.diagnosticsUnsupported.has(
						server.id,
					),
					advertisedCommands: client.getAdvertisedCommands(),
					rawCapabilityKeys: client.getRawCapabilityKeys?.() ?? [],
					textDocumentSave: textDocumentSaveOf(client),
					launchVariant: client.getLaunchVariant?.(),
				});
			}
			return snapshots;
		}

		for (const [key, client] of this.state.clients) {
			if (!client.isAlive()) continue;
			const separator = key.indexOf(":");
			const serverId = separator >= 0 ? key.slice(0, separator) : key;
			snapshots.push({
				serverId,
				root: client.root,
				operationSupport: client.getOperationSupport(),
				workspaceDiagnosticsSupport: client.getWorkspaceDiagnosticsSupport(),
				customServer: this.state.servers.get(serverId)?.custom,
				diagnosticsPublished: this.state.diagnosticsPublished.has(serverId),
				diagnosticsUnsupported: this.state.diagnosticsUnsupported.has(serverId),
				advertisedCommands: client.getAdvertisedCommands(),
				rawCapabilityKeys: client.getRawCapabilityKeys?.() ?? [],
				textDocumentSave: textDocumentSaveOf(client),
				launchVariant: client.getLaunchVariant?.(),
			});
		}
		if (attribution) {
			attribution.getCapabilitySnapshots = {
				clientIds: snapshots
					.slice(0, WORKSPACE_ATTRIBUTION_CLIENT_CAP)
					.map((snapshot) => snapshot.serverId),
				clientCount: snapshots.length,
			};
		}
		return snapshots;
	}

	async getWorkspaceDiagnosticsSupport(
		filePath?: string,
		attribution?: LSPWorkspaceScopeAttribution,
	): Promise<import("./client.js").LSPWorkspaceDiagnosticsSupport | null> {
		if (filePath) {
			const spawned = await this.getClientForFile(filePath);
			if (!spawned) return null;
			const getter = spawned.client.getWorkspaceDiagnosticsSupport;
			if (typeof getter !== "function") return null;
			return getter();
		}

		const first = this.selectWorkspaceScopeClient();
		if (!first) return null;
		const getter = first.client.getWorkspaceDiagnosticsSupport;
		if (typeof getter !== "function") return null;
		if (attribution)
			attribution.getWorkspaceDiagnosticsSupport = first.serverId;
		return getter.call(first.client);
	}

	/**
	 * Navigation: available code actions at position/range
	 */
	async codeAction(
		filePath: string,
		line: number,
		character: number,
		endLine: number,
		endCharacter: number,
	) {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		// #5554 r2 F6: no client to ask (none for the file, or the service is
		// destroyed) is no answer, never an empty list of actions.
		if (!spawned) return undefined;
		if (!spawned.client.getOperationSupport().codeAction) {
			throw new Error(
				"__UNSUPPORTED__ Active LSP server does not advertise support for codeAction",
			);
		}
		return spawned.client.codeAction(
			filePath,
			line,
			character,
			endLine,
			endCharacter,
		);
	}

	/**
	 * Navigation: rename symbol at position
	 */
	async rename(
		filePath: string,
		line: number,
		character: number,
		newName: string,
	) {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return null;
		if (!spawned.client.getOperationSupport().rename) {
			throw new Error(
				"__UNSUPPORTED__ Active LSP server does not advertise support for rename",
			);
		}
		return spawned.client.rename(filePath, line, character, newName);
	}

	async renameFile(
		oldFilePath: string,
		newFilePath: string,
		options: {
			cwd: string;
			apply?: boolean;
			mutationContext?: LspMutationContext;
		},
	): Promise<LSPRenameFileResult> {
		const cwd = options.cwd;
		const apply = options.apply ?? false;
		// Validate the complete resource operation before asking any server for
		// willRenameFiles edits. This is a read-only preflight, but it reuses the
		// same confinement, realpath/symlink, existence, and destination checks as
		// the eventual apply path, so an invalid rename cannot first mutate an
		// in-workspace file through returned text edits (including previews).
		await validateWorkspaceEdit(
			{
				documentChanges: [
					{
						kind: "rename",
						oldUri: pathToUri(oldFilePath),
						newUri: pathToUri(newFilePath),
					},
				],
			},
			cwd,
		);
		const priorityServerIds = getServersForFileWithConfig(oldFilePath).map(
			(server) => server.id,
		);
		const activeClients = this.activeClientsForCwd(cwd, priorityServerIds);
		const willRenameFailures: Array<{
			serverId: string;
			error: string;
		}> = [];
		let firstTimeout: LspRequestTimeoutError | undefined;
		let allWillRenameTimedOut = true;
		const didRenameFailures: RenameNotifyFailure[] = [];
		const willRenameClients = activeClients.filter(({ serverId, client }) => {
			if (client.getOperationSupport().willRenameFiles === true) return true;
			recordDegradationOnce({
				kind: "lsp-capability-skip",
				subject: `${serverId}:workspace/willRenameFiles`,
				reason: client
					.getMalformedFileOperationRegistrations()
					.has("willRename")
					? "malformed-registration"
					: "no-registration",
			});
			return false;
		});

		// #3734: the instant the servers are asked. Every file a returned edit
		// writes text to must still hold the bytes each server computed from; a
		// write that lands from here on is refused inside pi's queue, before any
		// write. The same instant the `rename` path takes before its request
		// (#3601); see `captureRenameExpectedContent` for the rules.
		const renameRequestedAtMs = Date.now();
		const willResults = await Promise.all(
			willRenameClients.map(async ({ clientKey, serverId, client }) => {
				try {
					return {
						clientKey,
						serverId,
						edit: await client.willRenameFiles(oldFilePath, newFilePath),
						failed: false,
					};
				} catch (err) {
					const timeout = isLspRequestTimeoutError(err) ? err : undefined;
					if (timeout && !firstTimeout) firstTimeout = timeout;
					if (!timeout) allWillRenameTimedOut = false;
					willRenameFailures.push({
						serverId,
						error: err instanceof Error ? err.message : String(err),
					});
					return { clientKey, serverId, edit: null, failed: true };
				}
			}),
		);

		// #3734 r3: each answer carries its own outcome. A server id is not a
		// client: another root of the same server failing must not discard this
		// one's edit.
		const successfulWillResults = willResults.filter(
			(result) => !result.failed,
		);
		if (willRenameClients.length > 0 && successfulWillResults.length === 0) {
			if (firstTimeout && allWillRenameTimedOut) throw firstTimeout;
			throw new Error(
				`workspace/willRenameFiles failed for all active LSP servers: ${willRenameFailures.map((failure) => `${failure.serverId}: ${failure.error}`).join("; ")}`,
			);
		}

		const merged = mergeWorkspaceTextEditsByPriority(successfulWillResults);
		const summary = summarizeWorkspaceEdit(merged.edit, cwd);
		if (!apply) {
			return {
				applied: false,
				serverIds: activeClients.map((entry) => entry.serverId),
				willRenameFailures,
				didRenameFailures,
				droppedConflicts: merged.droppedConflicts,
				inputEditCount: merged.inputEditCount,
				summary,
			};
		}

		let applied;
		try {
			applied = await applyWorkspaceEdit(merged.edit, cwd, {
				mutationContext: options.mutationContext,
				observe: false,
				watchedFileSink: this,
				// #3734: nothing read the old path on this flow, so there is no
				// target: every text-edited file is bound by its client's send record,
				// else by its mtime against the instant above (`formal/lsp-rename-edit`,
				// `Issue3734Bound`).
				expectedContent: captureRenameExpectedContent(
					merged.edit,
					cwd,
					renameRequestedAtMs,
					(filePath: string, atCwd: string, sourceClientKeys) =>
						sourceClientKeys === undefined
							? this.getTrackedContent(filePath, atCwd)
							: this.getTrackedContent(filePath, atCwd, sourceClientKeys),
					undefined,
					merged.sourceClientKeys,
				),
			});
		} catch (err) {
			if (options.mutationContext) {
				const partial = (err as { appliedWorkspaceEdit?: typeof applied })
					.appliedWorkspaceEdit;
				if (partial) {
					recordLspMutation(options.mutationContext, {
						results: [partial],
						status: "failed",
					});
				}
			}
			throw err;
		}
		const openDocuments = activeClients
			.filter(({ client }) => client.isDocumentOpen(oldFilePath))
			.map(({ clientKey, serverId, client }) => ({
				clientKey,
				serverId,
				client,
				oldUri: client.getDocumentUri(oldFilePath),
			}));
		const closeFailures: RenameNotifyFailure[] = [];
		// #3477: every active client, not only those that report the document
		// open now. The close is queued behind any send for the path, so an open
		// still in flight is closed once it lands, and a client that never had
		// the document still records it as closed, so a late touch carrying the
		// renamed-away file's old bytes is not opened.
		await Promise.all(
			activeClients.map(async ({ serverId, client }) => {
				// #1621: bounded so one wedged server's didClose write cannot stall
				// this Promise.all — and therefore the whole rename — for every
				// other client alongside it.
				const result = await runRenameNotify(
					() => client.closeDocument(oldFilePath),
					RENAME_NOTIFY_TIMEOUT_MS,
				);
				if (!result.ok) {
					closeFailures.push({
						serverId,
						error: result.error,
						disposition: result.disposition,
					});
				}
			}),
		);
		if (closeFailures.length > 0) {
			if (options.mutationContext) {
				recordLspMutation(options.mutationContext, {
					results: [applied],
					status: "failed",
				});
			}
			// Do not rename or send didRenameFiles while any server still has the
			// old document open. Re-open/resync every affected client so a partial
			// close cannot leave an in-memory document behind the disk contents.
			// Reopen with the document's ACTUAL language ID (the same resolver every
			// genuine open uses) rather than a hardcoded "plaintext" fallback — a
			// wrong languageId here degrades that server's diagnostics until the
			// next genuine open (#1147 P3-7).
			const content = await fs.readFile(oldFilePath, "utf-8");
			const languageId = lspLanguageIdForFile(oldFilePath);
			const resyncFailures: RenameNotifyFailure[] = [];
			// #1621 F1: the resync write is the SAME class of notify as the didClose
			// it is repairing after — a pipe that is wedged for didClose is wedged
			// for every subsequent write on it too, so this bare await reintroduced
			// the exact unbounded primitive one Promise.all up. Bound it with the
			// same budget and record the disposition rather than let a wedged
			// resync silently move the hang here instead of removing it.
			await Promise.all(
				openDocuments.map(async ({ serverId, client }) => {
					const resyncResult = await runRenameNotify(
						() =>
							client.notify
								.open(oldFilePath, content, languageId, true, true)
								.then((sent) => {
									// #3477: the timed-out close is still queued ahead of this
									// re-open, and the queue refuses a touch behind a close (it
									// resolves false). #3543: a dead client resolves false too.
									// Either way it is a failed resync, not a restored document.
									if (sent === false) {
										throw new Error(
											client.isAlive()
												? "re-open not sent: the close is still queued"
												: "re-open not sent: the client is dead",
										);
									}
								}),
						RENAME_NOTIFY_TIMEOUT_MS,
					);
					if (!resyncResult.ok) {
						resyncFailures.push({
							serverId,
							error: resyncResult.error,
							disposition: resyncResult.disposition,
						});
					}
				}),
			);
			if (resyncFailures.length > 0) {
				// A resync failure is not swallowed: the affected client is left with
				// no open document at all until its next genuine open, so this is
				// logged for the same reason lsp_client_shutdown records a forced
				// teardown — a degraded resync must be countable from the log.
				logLatency({
					type: "phase",
					phase: "lsp_rename_resync_failed",
					filePath: oldFilePath,
					durationMs: 0,
					metadata: {
						failures: resyncFailures.map((failure) => ({
							serverId: failure.serverId,
							disposition: failure.disposition,
							error: failure.error,
						})),
					},
				});
			}
			const closeFailureSummary = closeFailures
				.map(
					(failure) =>
						`${failure.serverId} (${failure.disposition}): ${failure.error}`,
				)
				.join("; ");
			const resyncFailureSummary =
				resyncFailures.length > 0
					? ` (resync also failed: ${resyncFailures.map((failure) => `${failure.serverId} (${failure.disposition}): ${failure.error}`).join("; ")})`
					: "";
			throw new Error(
				`workspace/didClose failed; rename aborted: ${closeFailureSummary}${resyncFailureSummary}`,
			);
		}
		let renameApplied;
		try {
			// Route the resource mutation through the same preflight confinement,
			// realpath and symlink policy as all other workspace edits. Do not
			// duplicate that security boundary with a direct mkdir/rename pair.
			renameApplied = await applyWorkspaceEdit(
				{
					documentChanges: [
						{
							kind: "rename",
							oldUri: pathToUri(oldFilePath),
							newUri: pathToUri(newFilePath),
						},
					],
				},
				cwd,
				// #4320, #4346: the applier sends Deleted (old) and Created (new),
				// what a file watcher reports beside didRenameFiles. A server
				// without didRename (Pyrefly registers only willRename) otherwise
				// hears Changed for the destination, whose inode keeps its birth.
				{
					observe: false,
					watchedFileSink: this,
					// #6541: whose stores the old path's delete reaches; the
					// mutation itself is recorded once, below.
					...(options.mutationContext
						? { mutationContext: options.mutationContext }
						: {}),
				},
			);
		} catch (err) {
			if (options.mutationContext) {
				recordLspMutation(options.mutationContext, {
					results: [applied],
					status: "failed",
				});
			}
			throw err;
		}
		const relOld =
			toPosix(path.relative(cwd, oldFilePath)) || path.basename(oldFilePath);
		const relNew =
			toPosix(path.relative(cwd, newFilePath)) || path.basename(newFilePath);
		const renameDescription = `Renamed ${relOld} → ${relNew}`;

		await Promise.all(
			activeClients.map(async ({ clientKey, serverId, client }) => {
				// #1971 review: didRename has its own registration. A server that
				// never asked for didRenameFiles notifications must not receive
				// them — same chokepoint discipline as the willRename preflight.
				if (client.getOperationSupport().didRenameFiles !== true) {
					recordDegradationOnce({
						kind: "lsp-capability-skip",
						subject: `${serverId}:workspace/didRenameFiles`,
						reason: client
							.getMalformedFileOperationRegistrations()
							.has("didRename")
							? "malformed-registration"
							: "no-registration",
					});
					return;
				}
				// #3734 r3: this client's own open document; another root of the
				// same server holds its own spelling, or none.
				const opened = openDocuments.find(
					(entry) => entry.clientKey === clientKey,
				);
				// #1621: bounded for the same reason as the didClose notify above —
				// rename propagation is best-effort advice to servers, not a
				// correctness gate, so a wedged client's notify must not stall the
				// healthy clients settling alongside it in this Promise.all.
				const result = await runRenameNotify(
					() =>
						opened?.oldUri
							? client.didRenameFiles(
									oldFilePath,
									newFilePath,
									opened.oldUri,
									destinationUriPreservingSpelling(
										opened.oldUri,
										oldFilePath,
										newFilePath,
									),
								)
							: client.didRenameFiles(oldFilePath, newFilePath),
					RENAME_NOTIFY_TIMEOUT_MS,
				);
				if (!result.ok) {
					didRenameFailures.push({
						serverId,
						error: result.error,
						disposition: result.disposition,
					});
				}
			}),
		);

		const files = [...new Set([...applied.files, oldFilePath, newFilePath])];
		if (options.mutationContext) {
			recordLspMutation(options.mutationContext, {
				results: [
					{
						...applied,
						files,
						operationTotal:
							applied.operationTotal + renameApplied.operationTotal,
						appliedOperationTotal:
							applied.appliedOperationTotal +
							renameApplied.appliedOperationTotal,
						appliedOperationIndexes: [
							...applied.appliedOperationIndexes,
							...renameApplied.appliedOperationIndexes.map(
								(index) => applied.operationTotal + index,
							),
						],
						operationCounts: {
							textEdits:
								applied.operationCounts.textEdits +
								renameApplied.operationCounts.textEdits,
							create:
								applied.operationCounts.create +
								renameApplied.operationCounts.create,
							rename:
								applied.operationCounts.rename +
								renameApplied.operationCounts.rename,
							delete:
								applied.operationCounts.delete +
								renameApplied.operationCounts.delete,
						},
						fileDetails: [...applied.fileDetails, ...renameApplied.fileDetails],
					},
				],
				status: "success",
			});
		}

		return {
			applied: true,
			serverIds: activeClients.map((entry) => entry.serverId),
			willRenameFailures,
			didRenameFailures,
			droppedConflicts: merged.droppedConflicts,
			inputEditCount: merged.inputEditCount,
			summary,
			descriptions: [...applied.descriptions, renameDescription],
			files,
		};
	}

	/**
	 * Navigation: go to implementation
	 */
	async implementation(filePath: string, line: number, character: number) {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return [];
		if (!spawned.client.getOperationSupport().implementation) {
			throw new Error(
				"__UNSUPPORTED__ Active LSP server does not advertise support for implementation",
			);
		}
		return spawned.client.implementation(filePath, line, character);
	}

	/**
	 * Navigation: prepare call hierarchy at position
	 */
	async prepareCallHierarchy(
		filePath: string,
		line: number,
		character: number,
	) {
		const spawned = await this.getClientForFile(
			filePath,
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return [];
		if (!spawned.client.getOperationSupport().callHierarchy) {
			throw new Error(
				"__UNSUPPORTED__ Active LSP server does not advertise support for prepareCallHierarchy",
			);
		}
		return spawned.client.prepareCallHierarchy(filePath, line, character);
	}

	/**
	 * Navigation: find incoming calls (callers)
	 *
	 * #1803: gated on the target server's advertised `callHierarchyProvider`
	 * (the same `getOperationSupport().callHierarchy` single source of truth
	 * populated by `detectOperationSupport` in clients/lsp/client.ts — see
	 * client.ts:5253). Mirrors the #1789 gate on `workspaceSymbol` above.
	 */
	async incomingCalls(item: import("./client.js").LSPCallHierarchyItem) {
		const spawned = await this.getClientForFile(
			uriToPath(item.uri),
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return [];
		if (!spawned.client.getOperationSupport().callHierarchy) return [];
		return spawned.client.incomingCalls(item);
	}

	/**
	 * Navigation: find outgoing calls (callees)
	 *
	 * #1803: same gate as `incomingCalls` above.
	 */
	async outgoingCalls(item: import("./client.js").LSPCallHierarchyItem) {
		const spawned = await this.getClientForFile(
			uriToPath(item.uri),
			NAV_CLIENT_WAIT_TIMEOUT_MS,
		);
		if (!spawned) return [];
		if (!spawned.client.getOperationSupport().callHierarchy) return [];
		return spawned.client.outgoingCalls(item);
	}

	/**
	 * #667: shared warm-check/ensure-warm step for batch and workspace sweeps;
	 * implemented in `clients/lsp/workspace-sweep.ts` (#6236).
	 */
	async ensureWarmForSweep(
		representativeFile: string,
		options: WorkspaceWarmupOptions = {},
	): Promise<WorkspaceWarmupResult> {
		return this.workspaceSweep.ensureWarmForSweep(representativeFile, options);
	}

	/**
	 * Actively scan every LSP-supported source file under a project root;
	 * implemented in `clients/lsp/workspace-sweep.ts` (#6236).
	 */
	async runWorkspaceDiagnostics(
		cwd: string,
		options: WorkspaceSweepOptions = {},
	): Promise<LSPWorkspaceDiagnosticResult[]> {
		return this.workspaceSweep.runWorkspaceDiagnostics(cwd, options);
	}

	/**
	 * Get all diagnostics across all tracked files (for cascade checking)
	 */
	async getAllDiagnostics(
		/**
		 * #4323: servers whose retained rows this caller does not read, as
		 * `getDiagnostics`' option of the same name. Their clients are still
		 * pruned; only their rows are left out of the result.
		 */
		excludeServerIds?: ReadonlySet<string>,
		/**
		 * #6418: per-file form of {@link excludeServerIds}, for callers whose
		 * servers' switches resolve for each tracked file. An excluded server
		 * contributes nothing for that file: no rows, timestamp, closed flag,
		 * binding or entry. Applied before `mergeLspDiagnostics` dedupes, so an
		 * excluded server's row can never displace an enabled server's identical
		 * finding.
		 */
		excludeServerIdsForFile?: (
			filePath: string,
		) => ReadonlySet<string> | undefined,
	): Promise<
		Map<
			string,
			{
				diags: import("./client.js").LSPDiagnostic[];
				ts: number;
				binding?: DiagnosticBinding;
				/** #5700: a contributing client's open-document cap closed the
				 *  file; its rows are that server's last findings, not live ones. */
				closed?: true;
			}
		>
	> {
		const all = new Map<
			string,
			{
				diags: import("./client.js").LSPDiagnostic[];
				ts: number;
				binding?: DiagnosticBinding;
				closed?: true;
			}
		>();
		// #1095: per-file stored bindings across every contributing client, merged
		// into one `boundToCurrentDisk` verdict after the client loop.
		const bindingsByPath = new Map<
			string,
			(StoredDiagnosticBinding | undefined)[]
		>();
		const now = Date.now();
		for (const [_key, client] of this.state.clients) {
			// Resolve existence asynchronously (was a blocking existsSync per tracked
			// file inside the prune predicate) so this cascade-checking path doesn't
			// hold the event loop. #6104: an answer can land during that await, so only
			// a listed file found missing is a candidate, and it goes only if it is
			// still missing at the delete: one blocking check per file that goes.
			const trackedPaths = client.getTrackedDiagnosticPaths();
			const missingPaths = new Set<string>();
			await Promise.all(
				trackedPaths.map(async (filePath) => {
					try {
						await nodeFs.promises.access(filePath);
					} catch {
						missingPaths.add(filePath);
					}
				}),
			);
			client.pruneDiagnostics(
				(filePath, ts) =>
					(missingPaths.has(filePath) && !nodeFs.existsSync(filePath)) ||
					now - ts > CASCADE_DIAGNOSTICS_TTL_MS,
			);
			if (excludeServerIds?.has(client.serverId)) continue;
			const clientDiags = client.getAllDiagnostics();
			for (const [filePath, entry] of clientDiags) {
				// #6418: an excluded server contributes nothing for this file: skip it
				// before the merge keeps its rows out of the dedupe and leaves its
				// timestamp, closed flag, binding and phantom row out of the result.
				if (excludeServerIdsForFile?.(filePath)?.has(client.serverId)) {
					continue;
				}
				const attributed = attributeDiagnostics(client.serverId, entry.diags);
				const existing = all.get(filePath);
				if (existing) {
					existing.diags = mergeLspDiagnostics([
						...existing.diags,
						...attributed,
					]);
					existing.ts = Math.max(existing.ts, entry.ts);
					// #5700 F1: one open contributor makes the aggregate open. `closed`
					// is set at creation and only cleared here, so it never comes back.
					if (!entry.closed) delete existing.closed;
				} else {
					all.set(filePath, {
						diags: attributed,
						ts: entry.ts,
						...(entry.closed && { closed: true }),
					});
				}
				const list = bindingsByPath.get(filePath) ?? [];
				list.push(entry.binding);
				bindingsByPath.set(filePath, list);
			}
		}
		// #1095 (P2-2): expose the composed content binding per file LAZILY — the
		// disk stat+hash verify only runs when a consumer actually reads `.binding`.
		// The current caller (the cascade, once per edit turn) does NOT read it yet
		// (binding adoption in cascade/integration.ts is deferred to the second PR),
		// so this leaves ZERO eager disk cost while still surfacing the field for the
		// consumer that arrives next. Non-enumerable so incidental spread/serialize
		// (e.g. logging) can't trigger a stat storm; memoized per entry so repeated
		// reads verify once.
		// #1179: DELIBERATELY NOT migrated to an enumerable wrapper field (unlike the
		// `touchFile` flags). Enumerable would make an incidental `{...entry}`/serialize
		// eagerly fire this getter and stat every file — the exact stat storm the
		// laziness above exists to prevent. It therefore stays on the read-off-original
		// carriage contract (see `DiagnosticBinding`): every consumer reads `.binding`
		// off the ORIGINAL Map entry (`clients/dispatch/integration.ts` reads it off
		// `entry`, never a copy), and the cascade's TTL gate reads it only when fresh.
		for (const [filePath, entry] of all) {
			const stored = bindingsByPath.get(filePath) ?? [];
			let memo: DiagnosticBinding | undefined;
			Object.defineProperty(entry, "binding", {
				enumerable: false,
				configurable: true,
				get: () => (memo ??= this.mergeBinding(filePath, stored)),
			});
		}
		return all;
	}

	/**
	 * Check whether a file type/root has any configured LSP support.
	 * Pure capability check — does not spawn or wait for clients.
	 */
	supportsLSP(filePath: string): boolean {
		return getServersForFileWithConfig(filePath).length > 0;
	}

	/**
	 * #3873 O9: what a touch that found no client had to choose from. One entry
	 * per PRIMARY language server configured for the file: whether a root
	 * resolved for it (`rooted`), what this service held for that server and
	 * root (`clientFound`: `alive`, `dead` or `none`), and that client's spawn
	 * time (`generation`, epoch ms; a replaced client has a new one). Pure
	 * lookup over the roots the touch already resolved, so `rooted: false` means
	 * this touch resolved no root for it (none found, its wait timed out first,
	 * or it was an alternate never tried), and an `alive` client next to a
	 * no-client verdict is the contradiction worth reading.
	 *
	 * An auxiliary server (opengrep, ast-grep, typos, ...) is listed only when
	 * this touch attempted it and so has a root in `auxiliaryRoots`, which only
	 * `clientScope: "all"` fills (`getClientsForFile`). In the primary and
	 * with-auxiliary scopes it is skipped: no root is resolved for it here, so
	 * its entry would read `rooted: false` beside a live client. The
	 * with-auxiliary outcome is the `auxiliary_readiness` row's (written only in
	 * that branch). Bounded at {@link MAX_TOUCH_CANDIDATES}.
	 */
	describeTouchCandidates(
		filePath: string,
		resolvedRoots: ReadonlyMap<string, string>,
		auxiliaryRoots: ReadonlyMap<string, string> = new Map(),
	): Array<{
		serverId: string;
		rooted: boolean;
		clientFound: "alive" | "dead" | "none";
		generation: number | undefined;
	}> {
		const candidates: Array<{
			serverId: string;
			rooted: boolean;
			clientFound: "alive" | "dead" | "none";
			generation: number | undefined;
		}> = [];
		for (const server of getServersForFileWithConfig(filePath)) {
			// Only `clientScope: "all"` attempts auxiliary servers in this touch; an
			// auxiliary it did not attempt was never considered.
			const auxiliary = isAuxiliary(server);
			if (auxiliary && !auxiliaryRoots.has(server.id)) continue;
			if (candidates.length >= MAX_TOUCH_CANDIDATES) break;
			const root = (auxiliary ? auxiliaryRoots : resolvedRoots).get(server.id);
			const key = root === undefined ? undefined : `${server.id}:${root}`;
			const client =
				key === undefined ? undefined : this.state.clients.get(key);
			candidates.push({
				serverId: server.id,
				rooted: root !== undefined,
				clientFound: client ? (client.isAlive() ? "alive" : "dead") : "none",
				generation:
					key === undefined ? undefined : this.state.clientSpawnedAt.get(key),
			});
		}
		return candidates;
	}

	/**
	 * Check whether an LSP client is already alive for a file.
	 * Lightweight — does not spawn or wait for a client.
	 */
	async hasWarmLSP(filePath: string): Promise<boolean> {
		const spawned = await this.getWarmClientForFile(filePath);
		return Boolean(spawned);
	}

	/**
	 * Check if LSP is available for a file.
	 * May spawn a client; prefer supportsLSP()/hasWarmLSP() when you only need
	 * a capability or warm-state check.
	 */
	async hasLSP(filePath: string): Promise<boolean> {
		const spawned = await this.getClientForFile(filePath);
		return Boolean(spawned);
	}

	/**
	 * Shutdown all LSP clients
	 */
	async shutdown(options: LSPShutdownOptions = {}): Promise<void> {
		const resetStartedAt = Date.now();
		if (this.checkDestroyed()) return;
		this.clientRegistry.markDestroyed();
		this.shutdownController.abort();
		this.notifyPacer.releaseWrites();
		const aliveClients = await this.clientRegistry.shutdownClients(options);
		logLatency({
			type: "phase",
			phase: "lsp_service_reset",
			filePath: "",
			startedAt: new Date(resetStartedAt).toISOString(),
			durationMs: Date.now() - resetStartedAt,
			metadata: {
				reason: options.reason ?? null,
				aliveClients,
				fast: !!options.fast,
				processExiting: !!options.processExiting,
			},
		});
		this.clientRegistry.clearAfterShutdown();
		this.firstContactWaits.clear();
		// Every client is gone, so the pacing state re-arms with the session
		// (`session_start` reaches this through the service reset).
		this.notifyPacer.reset();
		// #1783: the drift records describe what THESE clients hold. Every client
		// is gone, so every record is a claim about a dead server's view. Keeping
		// them would make the first sweep of the next generation resync files no
		// one has open yet, and — like the pacing state above — this is state that
		// must re-arm at `session_start`, which reaches it through this reset.
		this.documentDrift.clear();
	}

	/** Primary-server spawn in flight for the touch's resolved roots (#1766). */
	isSpawnInFlight(
		filePath: string,
		resolvedRoots?: ReadonlyMap<string, string>,
	): boolean {
		return this.clientRegistry.isSpawnInFlight(filePath, resolvedRoots);
	}

	/** Get status of all active clients. */
	getStatus(): ReturnType<ClientRegistry["getStatus"]> {
		return this.clientRegistry.getStatus();
	}

	/** Read-only circuit-breaker status (see ClientRegistry.getBrokenStatus). */
	getBrokenStatus(): ReturnType<ClientRegistry["getBrokenStatus"]> {
		return this.clientRegistry.getBrokenStatus();
	}

	/** Count clients that are currently alive. Does not spawn or wait. */
	getAliveClientCount(): number {
		return this.clientRegistry.getAliveClientCount();
	}

	/** Distinct alive server ids, primary first (#267). Does not spawn or wait. */
	getAliveServerIds(): string[] {
		return this.clientRegistry.getAliveServerIds();
	}
}

// --- Singleton Instance ---

configureLspServiceLifecycle<LSPService>({
	create: (generationHandoff) =>
		new LSPService(generationHandoff, process.cwd()),
	beforeReset: (options) => {
		abortDeferredLspWork(
			`lsp service reset: ${options.reason ?? "unspecified"}`,
		);
		resetLspLaunchAvailabilityGeneration();
		if (options.reason === "session_start") {
			resetClassicTsRepairGuard();
		}
	},
	destroy: (service, options) => service.shutdown(options),
});
/**
 * #850: all singleton generations whose teardown is still pending. A new
 * generation may be allocated synchronously, but its first spawn waits on this
 * handoff so two generations can never own the same server/root concurrently.
 */
export function getLSPService(): LSPService {
	return getOwnedLspService<LSPService>();
}

/**
 * #3576 R1: the live service, if one exists, without building one. Work that
 * outlived its session reaches the next session's documents through this and
 * never through `getLSPService()`, which would build a service (and a touch
 * would spawn its server) after `resetLSPService`.
 */
export function peekLSPService(): LSPService | undefined {
	return peekOwnedLspService<LSPService>();
}

/**
 * Gate-B readiness seam. It reads only the live client map and never spawns,
 * waits for initialization, or probes a binary.
 */
export async function hasAuxiliaryLspPublishedForRoot(
	serverId: string,
	filePath: string,
): Promise<boolean> {
	return getLSPService().hasServerPublishedForFileRoot(serverId, filePath);
}

/**
 * Cross-layer seam (#1668) for callers outside `lsp/` (bash/write tool-result
 * handling) that observe a disk change no open-document sync path will ever
 * report — an external delete/create/modify. Delivers to already-active
 * clients only; see `LSPService.notifyExternalFileChange`.
 */
export async function notifyExternalFileChange(
	filePath: string,
	type: number,
): Promise<void> {
	return getLSPService().notifyExternalFileChange(filePath, type);
}

export async function resyncGitChangedFiles(
	changedPaths: readonly string[],
): Promise<ReadonlyMap<string, DriftDisposition>> {
	return getLSPService().resyncGitChangedFiles(changedPaths);
}

export function resetLSPService(options: LSPShutdownOptions = {}): void {
	// Keep the session-start reset names visible at this public seam for the
	// session-state reachability ratchet; the owner hook performs the same
	// transition for facade-only callers.
	if (options.reason === "session_start") {
		resetClassicTsRepairGuard();
		clearWorkspaceSweepHoldForSessionStart();
	}
	// #4368 r1 F3: index.ts's session_shutdown resets the service here; the
	// created-module producer's tally leaves its one row per session now.
	if (options.reason === "session_shutdown")
		emitCreatedImportScanRollupAtSessionEnd();
	resetOwnedLspService<LSPService>(options);
}

/**
 * Test-only: exposes the async workspace-diagnostics file walk so its
 * event-loop occupancy can be guarded (see workspace-diagnostics-occupancy
 * test). Not part of the public API.
 */
export function __collectWorkspaceDiagnosticFilesForTest(
	root: string,
	maxFiles?: number,
	signal?: AbortSignal,
	homeDir?: string,
): Promise<string[]> {
	return collectWorkspaceDiagnosticFiles(
		path.resolve(root),
		maxFiles ?? getMaxWorkspaceDiagnosticFiles(),
		signal,
		homeDir,
	);
}
