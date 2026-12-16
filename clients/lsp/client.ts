/**
 * LSP Client for pi-lens
 *
 * Handles JSON-RPC communication with language servers:
 * - Initialize/shutdown lifecycle
 * - Document synchronization (didOpen, didChange)
 * - Diagnostics with debouncing
 * - Request/response handling
 */

import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import type { Stats } from "node:fs";
import { access, lstat, readFile, stat } from "node:fs/promises";
import * as os from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { emitBounded } from "../bounded-telemetry.js";
import {
	combineAbortSignals,
	untilAborted,
	withDeadline,
} from "../deadline-utils.js";
import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "../env-utils.js";
import { minimatch } from "../deps/minimatch.js";
import { mapWithConcurrency } from "../map-with-concurrency.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
	truncateForLedger,
} from "../degradation-ledger.js";
import type { MessageConnection } from "../deps/vscode-jsonrpc.js";
// vscode-jsonrpc v9 ships an `exports` map exposing the Node entry as the
// `./node` subpath (no `.js`); the old `/node.js` file path no longer resolves.
import {
	CancellationTokenSource,
	createMessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
} from "../deps/vscode-jsonrpc.js";
import { logExtension } from "../extension-log.js";
import { freshnessFromMtime } from "../freshness.js";
import { recordLspChild, removeLspChild } from "../instance-registry.js";
import {
	noteWorkspaceFileCreated,
	workspaceDiagnosticsCacheSessionStart,
} from "./workspace-diagnostics-session.js";
import { logLatency } from "../latency-logger.js";
import {
	type LspMutationContext,
	newLspMutationCorrelationId,
} from "../lsp-mutation.js";
import { releaseWhenGroupGone } from "../held-children.js";
import { getProcessSingleton } from "../process-singletons.js";
import { windowsExe } from "../process-snapshot.js";
import {
	getAmbientAbortSignal,
	isOwnLiveChild,
	releaseOwnChildPid,
} from "../safe-spawn.js";
import { spawnAbortScope } from "../spawn-abort-scope.js";
import { raceToCompletion } from "./aggregation.js";
import {
	hashDiagnosticContent,
	type StoredDiagnosticBinding,
} from "./diagnostic-binding.js";
import { applyWorkspaceEdit, normalizeWorkspaceEditToUtf16 } from "./edits.js";
import type { LSPProcess } from "./launch.js";
import { normalizeMapKey, uriToPath } from "./path-utils.js";
import {
	lineTextAt,
	scanDocumentContent,
	type LastLinePosition,
} from "./content-scan.js";
import {
	ADVERTISED_POSITION_ENCODINGS,
	convertCharacterOffset,
	negotiatePositionEncoding,
	type PositionEncoding,
} from "./position-encoding.js";
import {
	negotiateSaveOptions,
	negotiateSyncKind,
	TEXT_DOCUMENT_SYNC_KIND_FULL,
	TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL,
	type TextDocumentSaveOptions,
	type TextDocumentSyncKind,
} from "./sync-kind.js";
import { exceedsLspSyncLimits } from "./content-limits.js";
import {
	probeTsserverProjectIdentity,
	TSSERVER_REQUEST_COMMAND,
} from "./tsserver-sync.js";
import { getStrategy } from "./wait-policy/index.js";
import {
	isAuxiliary,
	type LspLaunchVariant,
	type LspServerRole,
} from "./server-traits.js";
import {
	creationsReportedMissing,
	importedModuleNames,
	MISSING_MODULE_NAMES_CHARS_MAX,
	MISSING_MODULE_NAMES_MAX,
	missingModuleNames,
} from "./swallowed-creation.js";
import {
	FILE_CHANGED,
	FILE_CREATED,
	FILE_DELETED,
	WatchedFilesQueue,
	watchedTypeForOpen,
} from "./watch-queue.js";
import { type BirthStat, pathBirthtimeMs } from "../path-birth.js";
import { BoundedFifoMap, BoundedSet } from "../bounded-cache.js";
import { readLateAuxRearmTtlMs } from "./pending-aux-coverage.js";
import {
	clearAllWorkspaceDiagnosticsCaches,
	clearWorkspaceDiagnosticsCacheAtAndAbove,
} from "./workspace-diagnostics-cache.js";
import {
	decodeFileUri,
	pathToUri,
	realpathOrResolve,
	relativeInside,
	toPosix,
} from "../path-utils.js";
import { LspRequestTimeoutError } from "./request-timeout-error.js";
import { writeLspCrashStack } from "./crash-output.js";

// Opt-in publishDiagnostics trace (PILENS_PUB_DEBUG=1) — read once, negligible
// hot-path cost. Surfaces each server's publish behavior (version + count) to
// diagnose the clean-file affirmative-signal question (#240): which servers
// publish an empty-with-version set on a clean scan vs go silent.
const PUB_DEBUG = Boolean(process.env.PILENS_PUB_DEBUG);

/**
 * #472/#449: extract a per-spawn-unique "marker" from an LSP server's resolved
 * args, for the instance registry's command-line re-identification fallback
 * (used when a recorded child's pid is dead/recycled but its process tree
 * grandchild — e.g. ast-grep's native exe behind a dead node wrapper — is
 * still alive under a different pid).
 *
 * Generalized, NOT ast-grep-specific (uniformity requirement — no per-server
 * special casing): the value immediately following a `--config`/`-c` flag, if
 * that value looks like a path under a temp directory (`os.tmpdir()`). This
 * covers ast-grep's `lsp --config <tmp sgconfig path>` (clients/sgconfig.ts)
 * today, and any other server later launched with a temp-file `--config`/`-c`
 * argument, without new server-specific code.
 */
function extractSpawnMarker(
	args: readonly string[] | undefined,
): string | undefined {
	if (!args) return undefined;
	const tmpDir = os.tmpdir();
	for (let i = 0; i < args.length - 1; i++) {
		const flag = args[i];
		if (flag === "--config" || flag === "-c") {
			const value = args[i + 1];
			// An absolute value in the host's dialect, strictly inside the temp
			// directory: `relativeInside` anchors a relative value at the cwd, and
			// the Windows reaper kills by a text match on this marker, so `config.yml`,
			// `""` or the temp directory itself must never become one (#2556).
			if (value === undefined || !isAbsolute(value)) continue;
			if (relativeInside(tmpDir, value)) return value;
		}
	}
	return undefined;
}

// --- Types ---

export interface LSPDiagnostic {
	severity: 1 | 2 | 3 | 4; // Error, Warning, Info, Hint
	message: string;
	range: {
		start: { line: number; character: number };
		end: { line: number; character: number };
	};
	code?: string | number;
	source?: string;
	/** Registered server that delivered this diagnostic. Not LSP protocol data. */
	serverId?: string;
}

export interface LSPPullFailure {
	timestamp: number;
	method: "textDocument/diagnostic" | "workspace/diagnostic";
	code?: number | string;
	message: string;
}

export interface LSPLocation {
	uri: string;
	range: {
		start: { line: number; character: number };
		end: { line: number; character: number };
	};
}

export interface LSPHover {
	contents:
		| string
		| { kind: string; value: string }
		| Array<string | { language: string; value: string }>;
	range?: LSPLocation["range"];
}

export interface LSPSignatureHelp {
	signatures: Array<{
		label: string;
		documentation?: string | { kind: string; value: string };
		parameters?: Array<{
			label: string | [number, number];
			documentation?: string | { kind: string; value: string };
		}>;
	}>;
	activeSignature?: number;
	activeParameter?: number;
}

export interface LSPCodeAction {
	title: string;
	kind?: string;
	diagnostics?: LSPDiagnostic[];
	edit?: unknown;
	command?: unknown;
	data?: unknown;
	isPreferred?: boolean;
	disabled?: { reason?: string };
}

export interface LSPWorkspaceEdit {
	changes?: Record<string, unknown[]>;
	documentChanges?: unknown[];
	changeAnnotations?: Record<string, unknown>;
}

export interface LSPWorkspaceDiagnosticsSupport {
	advertised: boolean;
	mode: "pull" | "push-only";
	/**
	 * The server advertises `workspace/diagnostic` (a single project-wide pull),
	 * distinct from `mode: "pull"` which only reflects per-document
	 * `textDocument/diagnostic` support.
	 */
	workspaceDiagnostics: boolean;
	diagnosticProviderKind: string;
	/**
	 * #6014: what the document pulls this client has sent came back as. Absent
	 * until one has; `answered` once any stored a report (sticky); `failed`
	 * while every pull has timed out or errored without a refusal. `mode`
	 * reads the advertised capability, so a server whose pulls only time out
	 * still reads `pull`: the matrix reads this field instead.
	 */
	pullOutcome?: "answered" | "failed";
}

export interface LSPShutdownOptions {
	/**
	 * Fast shutdown is for process/session teardown paths where extension cleanup
	 * must not keep the TUI or Node process alive. It sends exit/kill signals and
	 * unreferences child handles/timers instead of waiting for graceful escalation.
	 */
	fast?: boolean;
	/**
	 * Set only when the host process itself is exiting (e.g. `session_shutdown`
	 * during `pi update`), i.e. the event loop is already closing. In that state,
	 * spawning a child process (the Windows `taskkill /T` tree-kill) makes libuv
	 * call `uv_async_send` on the closing loop-wakeup handle and hard-aborts
	 * (Assertion `!(handle->flags & UV_HANDLE_CLOSING)`, `src\win\async.c`). When
	 * set, we kill via the handle we already hold (synchronous `TerminateProcess`,
	 * no new async handle) instead of spawning. Distinct from `fast`, which also
	 * covers mid-session teardowns (subagent/turn boundaries) where the host keeps
	 * running and the `/T` tree-kill is still wanted to avoid zombie accumulation.
	 */
	processExiting?: boolean;
	/**
	 * Human-readable label identifying why this shutdown was triggered — e.g.
	 * `"session_start"`, `"idle"`, `"session_shutdown"`, `"pipeline_crash"`.
	 * Written to latency.log as `lsp_service_reset.metadata.reason` so the death
	 * side of the LSP lifecycle is distinguishable from the birth side.
	 */
	reason?: string;
}

export interface LSPOperationSupport {
	definition: boolean;
	typeDefinition: boolean;
	declaration: boolean;
	references: boolean;
	hover: boolean;
	signatureHelp: boolean;
	documentSymbol: boolean;
	workspaceSymbol: boolean;
	codeAction: boolean;
	/** `codeActionProvider.resolveProvider === true` at initialize. */
	codeActionResolve: boolean;
	rename: boolean;
	/** `workspace.fileOperations.willRename` registration options at initialize. */
	willRenameFiles: boolean;
	/** #1971: `workspace.fileOperations.didRename` registration options at initialize. */
	didRenameFiles: boolean;
	/** #4787: `workspace.fileOperations.didCreate` registration options at initialize. */
	didCreateFiles: boolean;
	implementation: boolean;
	callHierarchy: boolean;
}

export interface LSPSymbol {
	name: string;
	kind: number;
	containerName?: string;
	location?: LSPLocation;
	range?: LSPLocation["range"];
	selectionRange?: LSPLocation["range"];
	detail?: string;
	children?: LSPSymbol[];
}

// --- Call Hierarchy Types ---

export interface LSPCallHierarchyItem {
	name: string;
	kind: number;
	uri: string;
	range: LSPLocation["range"];
	selectionRange: LSPLocation["range"];
}

export interface LSPCallHierarchyIncomingCall {
	from: LSPCallHierarchyItem;
	fromRanges: LSPLocation["range"][];
}

export interface LSPCallHierarchyOutgoingCall {
	to: LSPCallHierarchyItem;
	fromRanges: LSPLocation["range"][];
}

/** #5487: what a server's own readiness announcement says blocks a verdict. */
export interface ServerReadinessBlock {
	reason: "server-loading" | "server-load-failed";
	/** The server's status message for a failed load, when it sent one. */
	detail?: string;
}

export interface LSPClientInfo {
	serverId: string;
	root: string;
	/** Session cwd, distinct from the language-server project root. */
	sessionCwd?: string;
	connection: MessageConnection;
	/** Check if the connection is still alive */
	isAlive: () => boolean;
	/** True if the server process has exited or been killed */
	processExited: () => boolean;
	/**
	 * #1127: true only when THIS client's own `shutdown()` was called before
	 * it went dead (session teardown, `#743` notify-backpressure eviction,
	 * generation resets, …). False for a genuine crash — process exit/signal
	 * with no preceding `shutdown()` call — so a caller respawning a dead
	 * client can tell a deliberate kill apart from an unexpected runtime exit
	 * and only count the latter toward the failure breaker.
	 */
	wasShutdownIntentional: () => boolean;
	/**
	 * #1127: wall-clock time this client FIRST observed its own death
	 * (connection close/error or process exit, whichever fires first), or
	 * `undefined` if it hasn't died yet. A caller computing server lifetime
	 * MUST use this, not the time it happened to notice the client was dead —
	 * detection is lazy (the next file attach) and can trail the actual death
	 * by minutes to hours (#1127's documented opengrep pattern), which would
	 * make every early crash look like a long, healthy run.
	 */
	getExitedAt: () => number | undefined;
	/** Last N lines of server stderr for diagnostics */
	recentStderr: (lines?: number) => string;
	/** Bounded operational pull failures; unsupported-method errors are omitted. */
	getPullFailureHistory?: () => LSPPullFailure[];
	/** Pre-request health check — returns error string if process is dead */
	checkAlive: () => string | undefined;
	/**
	 * #1277: cheap request round-trip proving the server is actually
	 * responding, not merely that the process/connection hasn't died.
	 * `isAlive()`/`checkAlive()` can't tell a wedged server (accepted the
	 * notify write, then stopped answering) from a healthy one — this sends a
	 * bounded real request and reports whether anything came back in time.
	 * Optional so existing test/mock clients (pre-#1277) that don't implement
	 * it don't need updating; callers treat a missing implementation as alive
	 * (`pingLiveness?.() ?? true`), matching the codebase's existing optional-
	 * capability-accessor pattern (`getRawCapabilityKeys`, `getLaunchVariant`).
	 *
	 * #5097: `signal` cancels the round trip and releases it; an aborted ping
	 * answers `false`, never "alive". Only a caller that owns the ping passes
	 * one: a ping several callers share (`paceAuxNotify`'s drain) takes none.
	 */
	pingLiveness?: (timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>;
	/**
	 * #5487: why the server has announced it cannot give a verdict right now
	 * (`experimental/serverStatus`): still loading (`quiescent: false`) or its
	 * workspace failed to load (`health: "error"`, with the server's message).
	 * `undefined` when it announced nothing or is ready. Optional for the same
	 * reason as {@link pingLiveness}: a double that omits it reads as "ready",
	 * which is today's behaviour.
	 */
	readinessBlock?: () => ServerReadinessBlock | undefined;
	/**
	 * #2358: the OS pid of the server's live process tree (the direct child;
	 * on Windows a `cmd`/`.cmd` shim's pid, whose real descendant does the
	 * work). The notify-stall breaker's liveness discriminator samples this
	 * pid's CPU to tell a busy server from a dead input path before tearing it
	 * down. Optional because test/mock clients model no real process — a
	 * client without it keeps the pre-#2358 demote-at-budget behavior.
	 */
	getProcessPid?: () => number | undefined;
	notify: {
		open(
			filePath: string,
			content: string,
			languageId: string,
			preserveDiagnostics?: boolean,
			silent?: boolean,
			/**
			 * #3405: the pushed bytes are this file's saved on-disk state and the
			 * caller wants it diagnosed now — follow the didOpen/didChange with
			 * `textDocument/didSave` when the server declared `save`. Only the
			 * post-write sync and the explicit `lsp_diagnostics` query set it; warm
			 * reads, cascade neighbours, desync repairs and bulk sweeps do not.
			 */
			saved?: boolean,
			/**
			 * #3481: `performance.now()` taken before the caller read `content`.
			 * The per-path queue then sends the latest READ, not the latest
			 * enqueued, and resolves `false` when a later read superseded this one.
			 */
			readStamp?: number,
			/**
			 * #2066: the #1095 fingerprint of EXACTLY this `content`, for a caller that
			 * already computed it on these same bytes (the LSP service fingerprints
			 * every touch before it notifies). The send then binds diagnostics to that
			 * digest instead of walking the document a second time. Omitted — or for
			 * any caller that cannot prove it describes these bytes — the send hashes
			 * for itself, so this is never a claim the client has to trust blindly.
			 */
			contentHash?: string,
		): Promise<boolean | void>;
		change(
			filePath: string,
			content: string,
			/** #2066: as `open` — the caller's fingerprint of these same bytes. */
			contentHash?: string,
		): Promise<boolean | void>;
		/**
		 * #3405: send `textDocument/didSave` for the bytes this client last sent
		 * for `filePath`, with no content push. For a touch whose push the
		 * service debounced (the server already holds these bytes) but whose
		 * caller declared a save the earlier push did not carry. Queued per path
		 * behind any unsent push, which then carries the save instead; gated like
		 * every save (`save` declared, document open). Resolves `false` when
		 * nothing left for this entry. Optional so client doubles need not
		 * implement it.
		 */
		/** The touch gate sets onlyIfOwed to reuse landed save evidence. */
		save?(filePath: string, onlyIfOwed?: boolean): Promise<boolean>;
		/**
		 * #1668: queue a `workspace/didChangeWatchedFiles` entry for a disk
		 * change this client did not learn about through didOpen/didChange —
		 * an external bash write/delete outside the open-document sync path.
		 * `type` is the LSP `FileChangeType` (1 Created, 2 Changed, 3 Deleted).
		 * Routes through the same #271 debounced queue as a first-time open, so
		 * a burst of external changes still flushes as one notification.
		 */
		watchedFileChange(filePath: string, type: number): void;
		/**
		 * #4476: send the queued watched-files changes now, so a check that
		 * follows is answered by a server that has re-read the files. Optional
		 * for test doubles.
		 */
		flushWatched?(): void;
		/**
		 * #4320: queue Created for each existing path that is new to this server
		 * and not yet announced to it, then send any waiting Created now. A read
		 * that follows is then answered by a server that has heard of the path.
		 */
		announceCreated(
			entries: ReadonlyArray<{ filePath: string; stat: BirthStat }>,
		): void;
	};
	getDiagnostics(filePath: string): LSPDiagnostic[];
	/**
	 * #4764: the server's own report that its config or rules failed to load
	 * (the `window/showMessage` text, bounded), or `undefined`. A touch that
	 * names this auxiliary uncovered carries the text as the reason.
	 */
	getConfigLoadFailure?(): string | undefined;
	/**
	 * #6015 r3: the settings tree this client sent in
	 * `workspace/didChangeConfiguration`, or `undefined` when it sent none. A
	 * filter a server applies to its publications from these settings (the
	 * typescript-language-server's `diagnostics.ignoredCodes`) does not reach
	 * the replies to its commands, so a caller that reads a command reply as
	 * diagnostics applies it itself.
	 */
	getSentSettings?(): Readonly<Record<string, unknown>> | undefined;
	/**
	 * #1095: the stored content binding for the diagnostics currently tracked
	 * for `filePath` — {version?, contentHash?} of the document version those
	 * diagnostics were computed against. `undefined` when nothing is tracked or
	 * the server never reported a version (a version-less server → caller treats
	 * the binding as "unknown", i.e. pre-#1095 behavior).
	 */
	getDiagnosticBinding(filePath: string): StoredDiagnosticBinding | undefined;
	/** Monotonic counter bumped when fresh diagnostics are stored for this client.
	 *  Client-GLOBAL: any path's publication advances it, so it cannot answer
	 *  "did this server report on file X?" — use `getDiagnosticsVersionForPath`. */
	readonly diagnosticsVersion: number;
	/**
	 * #1531: the value `diagnosticsVersion` held when diagnostics were last stored
	 * for `filePath` — 0 when this client has stored none. Compare a baseline read
	 * before a notify against a later read to prove a publication landed for THAT
	 * file, rather than for an unrelated one on the same client. REQUIRED: an
	 * optional accessor let a double silently fall back to the global counter,
	 * which is the very defect this closes — every client, real or test, answers
	 * per path.
	 */
	getDiagnosticsVersionForPath(filePath: string): number;
	/**
	 * #5040: when the diagnostics tracked for `filePath` were published —
	 * `getAllDiagnostics()`'s per-file `ts` for this path alone, so a per-touch
	 * reader never rebuilds the client's whole map. `undefined` when nothing is
	 * tracked for the path (no publication, or a notify cleared it).
	 *
	 * The fact it reports is the age of a CACHED answer. `touchFile` reports it
	 * only for an answer it reused without refreshing it, and the cascade
	 * compares it against its own edit clock (#5040). Optional so a client shape
	 * that cannot date its cache exists at all; such a client loses only the age
	 * claim, exactly as a missing `binding` reads "unknown".
	 */
	getDiagnosticsPublishedAt?(filePath: string): number | undefined;
	/** #3482: see {@link publicationCountsForPath}. Optional so a client double
	 *  that predates it only loses the late-auxiliary backlog binding. */
	getPublicationCountsForPath?(filePath: string): {
		sent: number;
		published: number;
	};
	/** #6041: see {@link answerBacklogForPath}. Optional so a client double
	 *  that predates it keeps the stamp rule. */
	getAnswerBacklogForPath?(filePath: string): AnswerBacklog;
	/** #5775: whether this server pushed findings for the path that it has not
	 *  withdrawn with an empty push since (see
	 *  {@link LSPClientState.unwithdrawnPushFindings}). Optional; a caller that
	 *  certifies silence as clean reads a missing method as "unknown" and refuses. */
	hasUnwithdrawnPushFindings?(filePath: string): boolean;
	/**
	 * #6094: does this client currently hold an active `$/progress` token
	 * for a server whose strategy declares `workDoneProgress`? Optional so
	 * a client double that predates it reads as no progress (its measured
	 * behaviour), never as checking.
	 */
	hasActiveProgress?(): boolean;
	/**
	 * #6094 r3: when a send last CHANGED this document's bytes on this
	 * client (a re-send of the same bytes keeps the stamp), through the
	 * sent-content record. Optional beside `getSentContent`.
	 */
	getDocumentChangedAtMs?(filePath: string): number | undefined;
	/**
	 * #6094 r13: does a publication for this path wait in the client's quiet
	 * window (received, not yet stored)? Gated like {@link hasActiveProgress}:
	 * only a `workDoneProgress` server is read this way, because its stored
	 * empty answer is then the earlier pull, not the check that just
	 * published. Optional; a double that predates it reads as none pending.
	 */
	hasPendingPublication?(filePath: string): boolean;
	/**
	 * #6094 r13: the progress-begin window wait. Resolves once this path's
	 * stored answer holds a finding (read at once, then on each stored
	 * publication for the path), or at `deadlineAt`, whichever comes
	 * first. The caller races it with its abort (`untilAborted`).
	 * Optional; a caller without it does not wait.
	 */
	waitForStoredFindings?(filePath: string, deadlineAt: number): Promise<void>;
	waitForDiagnostics(
		filePath: string,
		timeoutMs?: number,
		options?: {
			minVersion?: number;
			pullOnly?: boolean;
			/** #1639: distinguishes a genuine content-collecting settle from a
			 *  warm-up-only touch (`ensureWarmForSweep`'s readiness probe, which
			 *  runs a real pull round trip but never wants the diagnostics
			 *  content). Both are legitimate `lsp_typescript_diagnostic_sequence`
			 *  observations for the same file, often seconds or milliseconds
			 *  apart — tagging the source keeps them distinguishable instead of
			 *  reading as duplicates. Defaults to "pull". */
			pullSettleSource?: "pull" | "pull-warmup";
			/** #5895 r6: cancels the PUSH wait from outside (the #707 touchFile
			 *  sync-confirm race aborts its loser): the deadline timer, any
			 *  debounce timer and both emitter listeners are cleared and the wait
			 *  settles "cancelled" — not a timeout, no budget-exhaustion record.
			 *  #5911: the pull phase's readiness wait releases on it too. */
			cancelSignal?: AbortSignal;
			/** #5911: the caller's own abort (the turn's Escape, a tool call's
			 *  cancel), as the caller captured it. Ends the wait "aborted". Omitted,
			 *  the wait reads the ambient slot at this call. #5940 F12: present as
			 *  undefined, the caller captured none and the wait has no abort. */
			abortSignal?: AbortSignal | undefined;
		},
		/** #5895 r9: "cancelled" means another answer won the race (the caller
		 *  aborted the loser); "client-died" means nobody can answer (the client
		 *  crashed, was killed or shut down, mid-wait or before the arm). They
		 *  are different verdicts: a consumer reads "client-died" as an
		 *  unanswered wait, like "deadline-expired", and any value it does not
		 *  know as unanswered too. #5895 r10: "aborted" means the caller's
		 *  ambient abort signal (the turn's Escape, a tool call's cancel) fired
		 *  mid-wait; nobody answered, so it reads as unanswered as well. */
	): Promise<void | PushWaitOutcome>;
	/** Get all tracked diagnostics with timestamps (for cascade checking). #1095:
	 *  each entry also carries the stored content `binding` (absent when no
	 *  version-bearing publish set it). */
	getAllDiagnostics(): Map<
		string,
		{
			diags: LSPDiagnostic[];
			ts: number;
			binding?: StoredDiagnosticBinding;
			/** #5700: the open-document cap closed the document; these are its
			 *  last findings, which its server no longer re-checks. */
			closed?: true;
		}
	>;
	pruneDiagnostics(
		predicate: (
			filePath: string,
			ts: number,
			diags: LSPDiagnostic[],
		) => boolean,
	): number;
	/**
	 * The key of every file with tracked diagnostics, spelled as
	 * `pruneDiagnostics` hands it to its predicate. Lets callers find the missing
	 * files asynchronously (off the event loop) before they prune.
	 */
	getTrackedDiagnosticPaths(): string[];
	/** Capability snapshot for workspace diagnostics support */
	getWorkspaceDiagnosticsSupport(): LSPWorkspaceDiagnosticsSupport;
	/**
	 * Issue one project-wide `workspace/diagnostic` pull. Resolves per-file
	 * reports, or `undefined` when unsupported/dead/timed-out/malformed.
	 */
	requestWorkspaceDiagnostics(budgetMs: number): Promise<
		| Array<{
				filePath: string;
				diagnostics: LSPDiagnostic[];
				/** #1104: sha256 of the file bytes active at the moment this pull's
				 *  answer for `filePath` was resolved — present for a "full" report
				 *  (fresh read) or inherited from the prior pull for an "unchanged"
				 *  one; absent only when the file could not be read. */
				contentHash?: string;
		  }>
		| undefined
	>;
	/** Capability snapshot for navigation/edit operations */
	getOperationSupport(): LSPOperationSupport;
	/** File-operation registrations rejected during initialize parsing. */
	getMalformedFileOperationRegistrations(): ReadonlySet<
		"didCreate" | "willRename" | "didRename"
	>;
	/** Commands the server advertised for workspace/executeCommand (the allowlist) */
	getAdvertisedCommands(): string[];
	/** Top-level keys of the raw ServerCapabilities advertised at initialize —
	 *  the full advertised surface (incl. providers pi-lens does not parse). */
	getRawCapabilityKeys(): string[];
	/** #3407: the `textDocumentSync.save` options negotiated at initialize, or
	 *  `undefined` when the server declared none (see `negotiateSaveOptions`).
	 *  Optional so hand-written client doubles need not implement it; the
	 *  capability inventory reads it to answer "which servers get didSave". */
	getSaveOptions?(): TextDocumentSaveOptions | undefined;
	/** See `LSPServerInfo.spawn`'s `launchVariant` (server.ts) — which concrete
	 *  binary/protocol variant this client instance is actually running.
	 *  Undefined = single-variant server or not yet reported (fail-safe:
	 *  consumers must treat that as classic/default behavior). */
	getLaunchVariant(): LspLaunchVariant | undefined;
	/**
	 * Run a server command via workspace/executeCommand. Hardened: the command
	 * MUST be in the server's advertised list or this rejects without sending.
	 * Any resulting server-initiated workspace/applyEdit is applied during the
	 * call (and only then).
	 */
	executeCommand(
		command: string,
		args?: unknown[],
		mutationContext?: LspMutationContext,
	): Promise<{ executed: boolean; result?: unknown; reason?: string }>;
	/**
	 * #1412/#1640: read-only sibling of `executeCommand` for identity and
	 * telemetry probes. Same allowlist-by-advertisement hardening, but it never
	 * touches `serverEditsAllowed` / `activeMutationContext` — so a probe firing
	 * mid-flight cannot wipe a concurrent real command's mutation context, and
	 * cannot itself open the `workspace/applyEdit` acceptance window. Carries the
	 * short probe timeout, not the generous mutation backstop.
	 *
	 * #6015: `bound.timeoutMs`, when given, replaces that timeout, and
	 * `bound.abortSignal` names the caller's own abort, undefined included, so
	 * a touch that captured its Escape at entry is not left on the ambient slot
	 * a hook may have cleared since.
	 */
	executeReadOnlyCommand(
		command: string,
		args?: unknown[],
		bound?: {
			timeoutMs?: number | undefined;
			abortSignal: AbortSignal | undefined;
		},
	): Promise<{ executed: boolean; result?: unknown; reason?: string }>;
	/** Go to definition — returns Location[] */
	definition(
		filePath: string,
		line: number,
		character: number,
	): Promise<LSPLocation[]>;
	/** Go to the type definition of the symbol at a position */
	typeDefinition(
		filePath: string,
		line: number,
		character: number,
	): Promise<LSPLocation[]>;
	/** Go to the declaration of the symbol at a position */
	declaration(
		filePath: string,
		line: number,
		character: number,
	): Promise<LSPLocation[]>;
	/** Find all references */
	references(
		filePath: string,
		line: number,
		character: number,
		includeDeclaration?: boolean,
	): Promise<LSPLocation[]>;
	/** Hover info at position */
	hover(
		filePath: string,
		line: number,
		character: number,
	): Promise<LSPHover | null>;
	/** Signature help at position */
	signatureHelp(
		filePath: string,
		line: number,
		character: number,
	): Promise<LSPSignatureHelp | null>;
	/** Symbols in a document */
	documentSymbol(filePath: string): Promise<LSPSymbol[]>;
	/** Whether this exact document has already been opened on the server. */
	isDocumentOpen(filePath: string): boolean;
	/**
	 * Every document currently open on this server, as normalized path keys
	 * (#2430). Read-only over state already held in memory — it opens nothing,
	 * closes nothing, and stats nothing. Used by the observational mutation
	 * net's tracked-file set, which must never walk the workspace.
	 *
	 * Optional for the same reason `isBusy` is: a test double or a future client
	 * shape may not implement it, and the sweep it feeds is advisory — a client
	 * that cannot enumerate simply contributes no paths.
	 */
	openDocumentPaths?(): string[];
	/**
	 * #3601: the fingerprint (`hashDiagnosticContent`) of the last didOpen or
	 * didChange payload this client sent for an open document, and when a send
	 * last changed those bytes, or `undefined` for a document it does not track
	 * (never opened, or closed). It is the bytes the server answers from, read
	 * from state already held in memory. Optional for the same reason
	 * `openDocumentPaths` is.
	 */
	getSentContent?(filePath: string):
		| {
				hash: string;
				savedHash?: string | undefined;
				changedAtMs?: number | undefined;
				openedAtMs?: number | undefined;
				openedHash?: string | undefined;
				clientStartedAtMs?: number | undefined;
		  }
		| undefined;
	/**
	 * #4532 gap 9 F1: true while a send that can change this document is running
	 * or queued on the path's notify queue. `getSentContent` reports what
	 * LANDED, so its answer is not the server's final state while such a send is
	 * still to come: that send writes the bytes the server ends on, and a close
	 * removes the document altogether. A SAVE-ONLY send is not one of these
	 * (round 4): it sends no content and closes nothing, so it cannot change the
	 * answer and must not cost the cached diagnostics a redundant re-push clears.
	 * Optional for the same reason `getSentContent` is; a client that cannot
	 * answer fails closed in the touch gate, never open (`clients/lsp/index.ts`
	 * `shouldSkipNotify`).
	 */
	hasNotifyInFlight?(filePath: string): boolean;
	/** Whether this client currently has an LSP request in flight. */
	isBusy?(): boolean;
	/** URI spelling used when this document was opened. */
	getDocumentUri(filePath: string): string | undefined;
	/** Close an open document, if present, without opening or spawning anything. */
	closeDocument(filePath: string): Promise<void>;
	/** Workspace-wide symbol search */
	workspaceSymbol(query: string): Promise<LSPSymbol[]>;
	/**
	 * Available code actions at a range. An array (empty included) is the
	 * server's answer; `undefined` is no answer (dead client, cancelled or
	 * stale request, lost stream, ContentModified, a reply that is not a list),
	 * which a caller that retires a finding must not read as "no actions"
	 * (#5258).
	 */
	codeAction(
		filePath: string,
		line: number,
		character: number,
		endLine: number,
		endCharacter: number,
	): Promise<LSPCodeAction[] | undefined>;
	/** Rename symbol at position */
	rename(
		filePath: string,
		line: number,
		character: number,
		newName: string,
	): Promise<LSPWorkspaceEdit | null>;
	/** Ask server for edits before a source file rename. */
	willRenameFiles(
		oldFilePath: string,
		newFilePath: string,
	): Promise<LSPWorkspaceEdit | null>;
	/** Notify server after a source file rename. */
	didRenameFiles(
		oldFilePath: string,
		newFilePath: string,
		oldUri?: string,
		newUri?: string,
	): Promise<void>;
	/** Go to implementation */
	implementation(
		filePath: string,
		line: number,
		character: number,
	): Promise<LSPLocation[]>;
	/** Prepare call hierarchy at position */
	prepareCallHierarchy(
		filePath: string,
		line: number,
		character: number,
	): Promise<LSPCallHierarchyItem[]>;
	/** Find incoming calls (callers) */
	incomingCalls(
		item: LSPCallHierarchyItem,
	): Promise<LSPCallHierarchyIncomingCall[]>;
	/** Find outgoing calls (callees) */
	outgoingCalls(
		item: LSPCallHierarchyItem,
	): Promise<LSPCallHierarchyOutgoingCall[]>;
	shutdown(options?: LSPShutdownOptions): Promise<void>;
}

/**
 * One document-notification queue entry. A queued entry has not started its
 * transport write yet, so replacing it cannot leave the server with a partial
 * protocol message. Once `run` starts, the entry is never replaced; a newer
 * document state waits behind it and supersedes only the still-pending entry.
 */
interface PendingDocumentNotify {
	/**
	 * #4532 gap 9 round 4: this run is `sendDidSaveForHeldDocument` alone, so it
	 * can neither change the document's bytes nor remove it. It must stay paired
	 * with `run`: a stale save retains the run it coalesces onto, and with it
	 * that run's kind, so a save-only flag can never describe a content send.
	 * The touch gate reads it through `hasNotifyInFlightFor`.
	 */
	saveOnly: boolean;
	/** Resolves `false` when it sent nothing for the path (#3477). */
	onlyIfOwed?: boolean;
	run: (
		coalescedCount: number,
		saved: boolean,
		onlyIfOwed?: boolean,
	) => Promise<boolean | void>;
	waiters: Array<{
		/**
		 * `false`: this caller's content was not sent, because a later read
		 * superseded it (#3481) or the path was closed first (#3477).
		 */
		resolve: (sent: boolean) => void;
		reject: (error: unknown) => void;
		/** #3481: kept out by a pending entry that was read later. */
		stale?: boolean;
	}>;
	coalescedCount: number;
	/**
	 * #3481: when the caller read the content (`performance.now()` taken
	 * before the read). Undefined for a caller that does not say.
	 */
	readStamp?: number | undefined;
	/**
	 * #3405: sticky across coalescing. A superseded entry's save intent carries
	 * onto its replacement — otherwise the post-write sync's save is silently
	 * dropped whenever the dispatch runner's unsaved touch for the same path
	 * replaces it before it starts writing, which is the common case when the
	 * pipeline's write has not landed yet (so no debounce entry exists to skip
	 * the runner's notify). The replacement carries NEWER disk bytes, which is
	 * exactly what the save should describe.
	 */
	saved: boolean;
}

/**
 * Per-file queue state. The map itself is per LSP client, so the key pair is
 * effectively (client, normalized path). Different files retain independent
 * queues and therefore retain the existing parallel-send behavior.
 */
/** #3484: one outstanding diagnostics fence for a path. */
interface DiagnosticFence {
	/** Version-less publishes dropped while this fence was out. */
	dropped: number;
	/** End it early (a newer fence for the path): cancel the request, record. */
	supersede: () => void;
}

interface DocumentNotifyQueue {
	/**
	 * The entry whose `run` is on the wire now. Held separately from `pending`
	 * because the gate needs the KIND of the send still to come, not only that
	 * one exists: a running save never blocks a skip, a running content send
	 * does. Cleared only after the run settles. Required with an `undefined`
	 * member (not optional): the settle path assigns `undefined`, and
	 * `exactOptionalPropertyTypes` refuses that on an optional field.
	 */
	active: PendingDocumentNotify | undefined;
	pending?: PendingDocumentNotify;
	running: boolean;
	/**
	 * #3477: a close was queued. Touches that arrive before the queue drains
	 * are for a document being closed (renamed away) and are not sent.
	 */
	closing?: boolean;
}

// --- Constants ---

// #4907: the ten env-read waits below (this one to PROBE_COMMAND_TIMEOUT_MS) read
// through `positiveIntEnv` with the timer ceiling, because Node arms a delay
// above 2^31-1 ms as 1 ms. `"max"` keeps what this file's own copy of the parse
// did with a value past a safe integer: it is a value, so it is the ceiling.
export const INITIALIZE_TIMEOUT_MS = positiveIntEnv(
	"PI_LENS_LSP_INIT_TIMEOUT_MS",
	15_000,
	MAX_TIMER_DELAY_MS,
	"max",
); // 15s — npx downloads are handled by ensureTool, not here

/**
 * The client capabilities advertised in every `initialize`. The textDocument set
 * is intentionally COMPLETE and spec-compliant: servers built on
 * OmniSharp.Extensions.LanguageServer (PowerShell Editor Services, #278)
 * dereference these sub-capabilities while handling `initialize` and throw a
 * NullReferenceException when an expected one is absent, hanging the handshake. A
 * partial textDocument object (the old `synchronization: {didOpen, didChange}` —
 * not even valid TextDocumentSyncClientCapabilities fields) triggered exactly
 * that. Declaring the full set is harmless to other servers (they act only on the
 * requests we actually send), so this is the single, server-agnostic shape.
 * Exported for the regression guard in client-internals tests.
 */
export const CLIENT_CAPABILITIES = {
	general: { positionEncodings: ADVERTISED_POSITION_ENCODINGS },
	// #974: workDoneProgress is NOT advertised in this shared shape.
	// Declaring it to every server only invites tokens pi-lens would
	// silently ignore — and opengrep's `--experimental` LSP mode
	// crash-loops when it can't parse our spec-correct `{"result": null}`
	// reply to its `window/workDoneProgress/create` request. #6094 narrows
	// the exception: at `initialize` the capability is added for a server
	// whose strategy declares `workDoneProgress` (measured to bracket its
	// real answer in `$/progress`, which the client now tracks), and for
	// no other server. "Only advertise what you implement" — the
	// `window/workDoneProgress/create` handler below stays as a defensive
	// no-op in case a server ignores capabilities and asks anyway.
	window: {},
	// #5487: rust-analyzer announces `experimental/serverStatus` (health plus
	// `quiescent`) only to a client that asks for it here, and answers a pull
	// with an empty authoritative report while it is still loading. This is the
	// readiness signal `$/progress` would also carry, without the
	// `window.workDoneProgress` advertisement #974 withdrew. A server that does
	// not know the key ignores it (LSP `experimental` is opaque); the gate only
	// acts on a server that then sends the notification.
	experimental: { serverStatusNotification: true },
	workspace: {
		workspaceFolders: true,
		configuration: true,
		didChangeWatchedFiles: { dynamicRegistration: true },
		fileOperations: {
			dynamicRegistration: false,
			willRename: true,
			didRename: true,
			didCreate: true,
		},
	},
	textDocument: {
		synchronization: {
			dynamicRegistration: false,
			willSave: false,
			willSaveWaitUntil: false,
			didSave: true,
		},
		completion: {
			dynamicRegistration: false,
			completionItem: { snippetSupport: false },
		},
		hover: { dynamicRegistration: false },
		signatureHelp: { dynamicRegistration: false },
		definition: { dynamicRegistration: false },
		typeDefinition: { dynamicRegistration: false },
		implementation: { dynamicRegistration: false },
		references: { dynamicRegistration: false },
		documentSymbol: {
			dynamicRegistration: false,
			hierarchicalDocumentSymbolSupport: true,
		},
		codeAction: {
			dynamicRegistration: false,
			dataSupport: true,
			resolveSupport: { properties: ["edit", "command"] },
			// #1971 review: without literal support, LSP 3.17 constrains
			// textDocument/codeAction responses to Command[] — resolve of an edit
			// would then be protocol-invalid. We parse CodeAction objects.
			codeActionLiteralSupport: {
				codeActionKind: {
					valueSet: [
						"quickfix",
						"refactor",
						"refactor.extract",
						"refactor.inline",
						"refactor.rewrite",
						"source",
						"source.organizeImports",
					],
				},
			},
		},
		rename: { dynamicRegistration: false },
		publishDiagnostics: {
			relatedInformation: true,
			versionSupport: true,
		},
		// #6014: pi-lens pulls (`textDocument/diagnostic`), so it says so. The
		// vscode json, css and html servers and svelte-language-server
		// advertise `diagnosticProvider` but answer every pull with -32601
		// unless the client declares this, and pyright registers its pull only
		// under `dynamicRegistration` (`client/registerCapability` is handled
		// below). Measured on the real servers: a pull answers in 1 to 10 ms,
		// against a push 250 to 550 ms after the change.
		diagnostic: { dynamicRegistration: true },
	},
} as const;
const NAV_REQUEST_TIMEOUT_MS = positiveIntEnv(
	"PI_LENS_LSP_NAV_REQUEST_TIMEOUT_MS",
	10_000,
	MAX_TIMER_DELAY_MS,
	"max",
); // 10s — per-request ceiling; prevents heavy servers (vue, svelte) from hanging
const DIAGNOSTICS_WAIT_TIMEOUT_MS = positiveIntEnv(
	"PI_LENS_LSP_DIAGNOSTICS_WAIT_MS",
	10_000,
	MAX_TIMER_DELAY_MS,
	"max",
);
const PULL_DIAGNOSTICS_RETRY_INTERVAL_MS = positiveIntEnv(
	"PI_LENS_LSP_PULL_RETRY_INTERVAL_MS",
	250,
	MAX_TIMER_DELAY_MS,
	"max",
);
// Per-request ceiling for pull diagnostics (textDocument/diagnostic), mirroring
// NAV_REQUEST_TIMEOUT_MS. safeSendRequest only settles on a reply or a *destroyed*
// stream, so a pull-mode server that is alive but hung (accepts the request, never
// replies) would await forever — hanging clientWaitForDiagnostics and, upstream,
// the diagnostics flush. On timeout the request is treated as `unavailable`, which
// (per #240) is NOT read as clean and falls through to the bounded push backstop.
const PULL_REQUEST_TIMEOUT_MS = positiveIntEnv(
	"PI_LENS_LSP_PULL_REQUEST_TIMEOUT_MS",
	10_000,
	MAX_TIMER_DELAY_MS,
	"max",
);
// #1773: the smallest budget this codebase treats as usable — dispatching
// BELOW it is not a real attempt. The old clamp (`Math.max(1, ...)`) let an
// exhausted `budgetMs` (0 or negative) through as a 1ms pull — sent, timed
// out by construction, and recorded as a genuine `lsp_pull_diagnostic_timeout`
// with a fabricated `effectiveBudgetMs: 1` (observed live: both pull-timeout
// records in the 2026-08-20 plegma dogfood session carried exactly that).
// 5ms sits below the smallest budget this codebase's own regression fixtures
// already treat as a real dispatch (`tests/clients/lsp/pull-diagnostic-
// timeout-telemetry.test.ts` exercises 20ms and 30ms as genuinely-attempted-
// then-timed-out) and above the 1-4ms band that is indistinguishable from
// "already exhausted" — a local stdio server round trip (write + compute +
// parse) needs more than a handful of milliseconds even on the fast path.
// `budgetMs === PULL_MIN_USABLE_BUDGET_MS` dispatches (the comparison below
// is strict `<`), so the name reads literally: this is the floor value that
// still gets a real attempt.
const PULL_MIN_USABLE_BUDGET_MS = 5;
const SHUTDOWN_REQUEST_TIMEOUT_MS = positiveIntEnv(
	"PI_LENS_LSP_SHUTDOWN_TIMEOUT_MS",
	1000,
	MAX_TIMER_DELAY_MS,
	"max",
);
// #1620: the `exit` NOTIFICATION needs its own ceiling, for the same reason the
// `shutdown` REQUEST has one. A notification write on a pipe that is not
// draining neither resolves nor rejects, so `safeSendNotification`'s catch never
// runs and the await is unbounded. The #1459 wedged-write breaker calls this
// teardown precisely when that stdin has already been PROVEN wedged, so the
// unbounded await was the whole mechanism of the leak. Kept equal to the request
// budget: a healthy server still gets a brief graceful window before the kill.
const EXIT_NOTIFY_TIMEOUT_MS = positiveIntEnv(
	"PI_LENS_LSP_EXIT_NOTIFY_TIMEOUT_MS",
	1000,
	MAX_TIMER_DELAY_MS,
	"max",
);
// #1277: cheap liveness round-trip for the silent-clean gates (`index.ts`).
// Those gates convert a diagnostics-wait timeout into a confirmed-clean
// result from a STATIC capability classification (`silentOnClean`) alone —
// but a wedged server (accepted the notify write, then hung) satisfies that
// classification identically to a genuinely clean one. This is deliberately
// short relative to NAV_REQUEST_TIMEOUT_MS: it only needs to prove the
// connection round-trips SOMETHING before the touch reports clean, not
// complete a real navigation request.
//
// #6055 r2: the bound must cover a live server's slowest answer, or that
// server's clean silence reads inconclusive. An idle lua-language-server polls
// in 100 ms slices and parks on a 1 s timer, so it answers in up to 1087 ms
// (tests/fixtures/lsp-wait-measurements/lua-liveness-ping-6055.json); 300 ms
// refused 8 of 8 clean all-scope `lsp_diagnostics` calls on a live server. Only
// a wedged server pays the longer wait, and it still reads dead.
const LIVENESS_PING_TIMEOUT_MS = positiveIntEnv(
	"PI_LENS_LSP_LIVENESS_PING_TIMEOUT_MS",
	1500,
	MAX_TIMER_DELAY_MS,
	"max",
);
// Distinctive, unlikely-to-collide query string — the response content is
// never inspected, only whether one arrived before the timeout.
const LIVENESS_PING_QUERY = "__pi_lens_liveness_ping__";
// #1104: bound on `state.workspacePullResultCache` — one entry per distinct
// file the server has ever returned a `resultId` for across this client's
// lifetime. A full clear on overflow (rather than an LRU) is fine, same
// reasoning as `DISK_BINDING_MEMO_MAX` in diagnostic-binding.ts: each entry is
// cheaply rebuilt by the next full pull, the worst case is just one extra full
// (non-`unchanged`) report per affected file.
const WORKSPACE_PULL_RESULT_CACHE_MAX = 4096;
// #1713: `workspace/diagnostic` has no per-file/per-identifier request to key
// telemetry identity on — it is one project-wide pull — so timeout/late-answer
// records use this fixed subject/scope instead of a real path.
const WORKSPACE_PULL_SCOPE = "*workspace*";
// #1669 review N2: cap on simultaneous re-pulls the `workspace/diagnostic/
// refresh` handler fires for open documents. A workspace with hundreds of
// open documents fanning out one `textDocument/diagnostic` request each,
// with no cap, floods the server the refresh itself just told us is under
// load. Small and fixed — this is a background improvement after the
// protocol reply, never something worth tuning per project.
const REFRESH_REPULL_CONCURRENCY = 4;

// Anti-deadlock backstop for workspace/executeCommand. Deliberately generous
// (30s): the command is mutating and legitimately long-running (a real server
// refactor / organize-imports), so this must not truncate valid work — it only
// stops a hung server from blocking the caller forever. On timeout the command
// may still be applying server-side; we surface that rather than pretend it ran.
const EXECUTE_COMMAND_TIMEOUT_MS = positiveIntEnv(
	"PI_LENS_LSP_EXECUTE_COMMAND_TIMEOUT_MS",
	30_000,
	MAX_TIMER_DELAY_MS,
	"max",
);
// #1412 H1: short ceiling for the read-only tsserver project-identity probe.
// This is a telemetry sample, not a mutation — it must never hold the door
// open for anything close to EXECUTE_COMMAND_TIMEOUT_MS.
const PROBE_COMMAND_TIMEOUT_MS = positiveIntEnv(
	"PI_LENS_LSP_PROJECT_IDENTITY_PROBE_TIMEOUT_MS",
	2_500,
	MAX_TIMER_DELAY_MS,
	"max",
);

const LSP_CRASH_CODES = new Set([
	"ERR_STREAM_DESTROYED",
	"ERR_STREAM_WRITE_AFTER_END",
	"EPIPE",
	"ECONNRESET",
]);

interface CrashGuardState {
	installed: boolean;
}

const crashGuardState = getProcessSingleton<CrashGuardState>(
	"lsp-crash-guard",
	1,
	() => ({ installed: false }),
);

function isIgnorableLspRuntimeCrash(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	try {
		const code = (err as { code?: string }).code;
		if (code && LSP_CRASH_CODES.has(code)) return true;
		const msg = err.message.toLowerCase();
		const stack = (err.stack ?? "").toLowerCase();
		return (
			msg.includes("stream") ||
			msg.includes("write after end") ||
			stack.includes("vscode-jsonrpc/lib/node/ril.js")
		);
	} catch {
		// none: an error whose fields throw is no LSP stream failure, and a
		// throw here would end the host with code 7 and no exit listener (#5746 r4)
		return false;
	}
}

function installCrashGuard(): void {
	if (crashGuardState.installed) return;
	crashGuardState.installed = true;

	const onUncaughtException = (err: unknown): void => {
		if (isIgnorableLspRuntimeCrash(err)) {
			return;
		}
		if (
			process
				.listeners("uncaughtException")
				.some((listener) => listener !== onUncaughtException)
		) {
			return;
		}
		writeLspCrashStack(err);
		process.exit(1);
	};
	process.prependListener("uncaughtException", onUncaughtException);

	// A non-LSP rejection goes on as an uncaught exception, as it would with
	// no guard installed: a host crash handler (pi interactive) then runs its
	// crash record and detached-child cleanup, which no exit listener repeats,
	// and with none the guard above reports and exits (#5746 r5).
	const onUnhandledRejection = (reason: unknown): void => {
		if (isIgnorableLspRuntimeCrash(reason)) {
			return;
		}
		if (
			process
				.listeners("unhandledRejection")
				.some((listener) => listener !== onUnhandledRejection)
		) {
			return;
		}
		throw reason;
	};
	process.prependListener("unhandledRejection", onUnhandledRejection);
}

// --- Client State + Module-level helpers ---

/**
 * #1667: one live `client/registerCapability` entry, with the fields of
 * `registerOptions` this client actually acts on.
 *
 * The map used to store the method name alone. That silently discarded
 * `identifier` — the diagnostic SOURCE a `textDocument/diagnostic` registration
 * speaks for. Roslyn registers "syntax", "semantic" and "analyzers" as separate
 * sources; vtsls does the same. With the identifier gone the pull path issued
 * one bare request and every other source's findings were never asked for.
 * `workspaceDiagnostics` was discarded the same way, so workspace-pull support
 * had to be guessed from the method name.
 */
export interface DynamicRegistration {
	readonly method: string;
	/** `registerOptions.identifier`. Absent = the server's default/bare source. */
	readonly identifier?: string;
	/** `registerOptions.workspaceDiagnostics` — whether THIS registration also
	 *  serves a workspace-wide pull. Absent = the server did not say. */
	readonly workspaceDiagnostics?: boolean;
	/** `registerOptions.commands` for a `workspace/executeCommand` registration. */
	readonly commands?: readonly string[];
}

export interface LSPClientState {
	isConnected: boolean;
	isDestroyed: boolean;
	/** Set only by clientShutdown() — distinguishes an intentional kill from a
	 *  genuine crash so the exit handler below logs the latter even when the
	 *  JSON-RPC connection's onClose/onError already flipped isConnected false
	 *  before the process 'exit' event fires (the ordering that previously
	 *  made every crash silently look "expected"). */
	shutdownRequested: boolean;
	/**
	 * #1620 residual 3: set on the FIRST `clientShutdown()` call and awaited
	 * by every subsequent one on the same state whose options are no MORE
	 * aggressive than these (see `shutdownOptions` and
	 * `isAtLeastAsAggressiveShutdown`), instead of each caller re-running the
	 * RPC handshake and emitting its own `lsp_client_shutdown` record. Two of
	 * the 8 call sites can race the same client (e.g. a ceiling eviction and
	 * a #1459 notify-stall demotion) — the individual teardown steps are
	 * idempotent, but a duplicated record inflates any
	 * `shutdownOutcome: "forced"` count read from the log. `undefined` until
	 * the first call.
	 *
	 * #1620 residual review F1: a call whose options ARE more aggressive
	 * (e.g. a `fast`+`processExiting` session-exit reset racing a graceful
	 * eviction teardown that is still mid-handshake) does NOT dedupe onto
	 * this promise — that in-flight teardown may still spawn `taskkill` and
	 * await its close event, which is exactly what `processExiting` exists
	 * to forbid during a closing event loop. It starts (and stores) its own
	 * teardown instead; see `clientShutdown`.
	 */
	shutdownPromise: Promise<void> | undefined;
	/** #1620 residual review F1: the options the current `shutdownPromise`
	 *  was started with — compared against a new call's options to decide
	 *  dedupe vs. escalate. `undefined` exactly when `shutdownPromise` is. */
	shutdownOptions: LSPShutdownOptions | undefined;
	/**
	 * #1127: wall-clock time the client FIRST observed its own death (whichever
	 * of connection close/error or the process 'exit' event fires first — see
	 * `setupConnectionLifecycle`). Detection of a dead client happens lazily,
	 * on the next `getClientForFile` attach — which, per #1127's real-world
	 * pattern, can be minutes to hours after the process actually died. A
	 * caller computing "how long did this server live" MUST use
	 * `exitedAt - spawnedAt`, never `detectionTime - spawnedAt`: the latter
	 * conflates "dead quickly" with "attached to rarely" and would wrongly
	 * exempt an early-crashing server from the runtime-exit breaker just
	 * because nobody happened to touch it again for a while. `undefined`
	 * until the client actually dies.
	 */
	exitedAt: number | undefined;
	connectionDisposed: boolean;
	lastError: Error | undefined;
	readonly connection: MessageConnection;
	readonly pushDiagnostics: Map<string, LSPDiagnostic[]>;
	readonly pushDiagnosticTimestamps: Map<string, number>;
	readonly documentPullDiagnostics: Map<string, LSPDiagnostic[]>;
	readonly documentPullDiagnosticTimestamps: Map<string, number>;
	/** Most recent operational pull failures, capped to avoid unbounded telemetry. */
	readonly pullFailureHistory: LSPPullFailure[];
	/** #6014: see {@link LSPWorkspaceDiagnosticsSupport.pullOutcome}. */
	documentPullOutcome?: "answered" | "failed";
	/** #6110: paths asked for a pull in this content lifetime, including a
	 * budget skip. Cleared with the path's pull state; the client owns the set. */
	documentPullRequestedPaths?: Set<string>;
	readonly pendingDiagnostics: Map<
		string,
		{ timer: ReturnType<typeof setTimeout>; hasEligibleFinding: () => boolean }
	>;
	/** #5895 r7: cancel handles for the push waits (`clientWaitForDiagnostics`'s
	 *  push phase) currently pending on this client. A wait registers its handle
	 *  when it arms and removes it in its own `finish` on every settle path, so
	 *  the set only ever holds LIVE waits. `disposeClientConnection` — the one
	 *  convergence point every permanent-death path (crash, kill, teardown)
	 *  funnels through — settles each of them `"client-died"` at once: after
	 *  `removeAllListeners()` a pending wait has no exit left but its own
	 *  (clamped, up to 24.8-day) deadline, whose referenced timer kept a
	 *  one-shot process alive and hung the touch's awaiters for the budget.
	 *  Plain Set, same hot-path exemption as `diagnosticPublicationCounts`:
	 *  it is written at wait-arm/settle time only, never on the receive path. */
	readonly pendingPushWaits: Set<() => void>;
	/** Receive sequence and didOpen epoch used only for bounded TypeScript
	 * diagnostic-publication telemetry. Plain Maps keyed by the already
	 * normalized document path: every access site passes `normalizedPath`, and
	 * a PathKeyedMap here would re-run the uncached realpath normalizer on the
	 * hot JSON-RPC receive path (~60µs/call) for a value only telemetry reads. */
	readonly diagnosticPublicationCounts: Map<string, number>;
	readonly documentOpenedAt: Map<string, number>;
	readonly diagnosticEmitter: EventEmitter;
	diagnosticsVersion: number;
	/** #1531: the value `diagnosticsVersion` had when fresh diagnostics were last
	 *  STORED for each path. It records the global counter's value rather than a
	 *  private per-path sequence, so the numbers stay globally monotonic: a
	 *  baseline captured for path A remains comparable even after A's entry is
	 *  evicted, while a publication for path B never moves A's stamp. That is what
	 *  lets the auxiliary evidence check ask "did this aux publish for THIS file?"
	 *  instead of "did anything at all land on this client?". Written in lockstep
	 *  with `pushDiagnostics`/`documentPullDiagnostics`, cleared by
	 *  `clearDiagnosticsForPath`. A plain Map keyed by the already normalized path
	 *  for the same hot-receive-path reason as `diagnosticPublicationCounts`
	 *  above; readers fold their input through `normalizeMapKey`. */
	readonly diagnosticsVersionsByPath: Map<string, number>;
	/** #3482: how many publications each path received, capped at the
	 *  publications it expects (`publicationCountsForPath`'s `sent`). Counted
	 *  when a receipt is stored (`bumpDiagnosticsVersion`) or superseded
	 *  unstored (resync clear, debounce replacement, a receipt for a closed
	 *  path), never at raw receipt; not reset by a resync clear or a close;
	 *  reset on the first open of a path never closed; one taken back per
	 *  `semgrep/rulesRefreshed` (#3490), so an entry can be 0 or below. */
	readonly publicationStoreCountsByPath: Map<string, number>;
	/** #3482: publications a path expects beyond its open lifetime's sends:
	 *  one per didSave to a `rescansOnSave` server, plus every one its closed
	 *  lifetimes expected, since their queued scans still publish. Set at
	 *  close, kept across the reopen. */
	readonly expectedPublicationsBeyondSends: Map<string, number>;
	/** #6041: per path, the sends a version-less publication may still answer
	 *  and whether the stored one is attributed ({@link noteAnswerableSend},
	 *  {@link noteStoredPublication}). Kept across a close and reopen, as the
	 *  counts are. */
	readonly answerableSends: Map<string, AnswerableSends>;
	readonly documentVersions: Map<string, number>;
	/** #2113/#2357: latest-pending same-path document sends; different paths stay parallel. */
	readonly notifyChangeQueues: Map<string, DocumentNotifyQueue>;
	/**
	 * #3481: read stamp of the entry the notify queue last ran for a path. It
	 * outlives the queue object, so a stale entry that arrives after a newer
	 * one was sent and its queue retired is still dropped. An unstamped send
	 * leaves it unchanged; it is cleared with the document on close.
	 */
	readonly sentReadStamps: Map<string, number>;
	/** The LSP document version (`publishDiagnostics.version`) the cached
	 *  diagnostics for a path were computed against. Only set when the server
	 *  reports a version; absent entries mean "version unknown" and are treated
	 *  as fresh so version-less servers keep working. */
	readonly diagnosticDocVersions: Map<string, number>;
	/** #1095: the exact content fingerprint of the LAST didOpen/didChange payload
	 *  we sent for a path, tagged with the document version it was sent as.
	 *  Captured at SEND time on in-memory content (never a disk read on the
	 *  notification path) so a later `publishDiagnostics` echoing that version can
	 *  bind its diagnostics to the content they were computed against.
	 *
	 *  #1669: `text` additionally retains that same payload's full content, but
	 *  ONLY when `syncKind` is Incremental — the one case that needs it, to
	 *  compute the NEXT change's full-range replace against the document as the
	 *  server last saw it (see `buildContentChanges`). Full/None servers never
	 *  populate it, so the common case pays no extra retained memory.
	 *
	 *  #2066: `lastLine` is where that same send's `scanDocumentContent` pass left
	 *  the end of `text`, so the next change reads two numbers instead of
	 *  re-walking (and re-splitting) the whole document for them. It travels
	 *  with `text` and only with `text`: the eviction rewrite below drops both
	 *  together, and a position describing text that is gone would be a lie. */
	readonly documentContentHashes: Map<
		string,
		{
			version: number;
			hash: string;
			/** Last successful didSave, owned by this document lifetime. */
			savedHash?: string | undefined;
			/** #3601: `Date.now()` when a send last CHANGED this document's bytes
			 *  on the server (a re-send of the same bytes keeps it), so a caller
			 *  can tell whether the server's copy changed after a request it made. */
			changedAtMs?: number | undefined;
			/** #3827: `Date.now()` of the FIRST send in this record's life (a
			 *  re-send and a change keep it; a close drops the record). A caller
			 *  that asks what the server held at an earlier instant reads it to
			 *  tell a file this client first opened after that instant: the
			 *  server's copy then was not this client's send. */
			openedAtMs?: number | undefined;
			/** #3827 verify r2: the hash of that first send's bytes, kept with
			 *  `openedAtMs`. A record whose `hash` differs from it changed after
			 *  its first send, which the first send's own stamp cannot show. */
			openedHash?: string | undefined;
			text?: string;
			lastLine?: LastLinePosition;
			/** #6218: set only for a `didSaveOvertakesChange` server: this
			 *  record's send was a didChange, and no publish stamped with its
			 *  version has arrived yet. Only then can a save overtake the change;
			 *  a didOpen and its save answer right at once. A new send writes a
			 *  new record. */
			changeUnanswered?: boolean | undefined;
			/** #6218: a save held for a `didSaveOvertakesChange` server while
			 *  {@link changeUnanswered}. A send of other bytes or a close drops it. */
			heldSave?: { uri: string; content: string | undefined } | undefined;
		}
	>;
	/** #2065: full Incremental-sync text is an LRU-like bounded subset of the
	 * per-path content-binding map. The binding remains after text eviction. */
	incrementalTextRetainedEntries?: number;
	incrementalTextRetainedBytes?: number;
	/** #2065 fix round 1 F5: insertion-ordered set of paths that currently bear
	 * retained Incremental text, oldest first — a parallel index into
	 * `documentContentHashes` so eviction can find the oldest text-bearing
	 * entry in O(1) instead of spreading and scanning every path (including
	 * already-stripped ones) on every didChange past the cap. Kept in lockstep
	 * with `documentContentHashes`'s `text` field: added when text is
	 * (re)written, removed when text is stripped or the path closes. */
	incrementalTextBearingPaths?: Set<string>;
	/** #1095: the content binding for the diagnostics currently stored for a path
	 *  — {version, contentHash} of the document those diagnostics were computed
	 *  against. Set only when the accepted publish carried a version; a version-
	 *  less server never populates this, so its binding reads "unknown" and
	 *  behavior is unchanged. Kept in lockstep with `pushDiagnostics`: written on
	 *  publish accept, cleared by `clearDiagnosticsForPath`. */
	readonly diagnosticBindings: Map<string, StoredDiagnosticBinding>;
	/** #1104: the server-issued `resultId` from the last `textDocument/diagnostic`
	 *  pull for a path (primary or a `relatedDocuments` entry), so the NEXT pull
	 *  can send it as `previousResultId` and receive an `unchanged` report instead
	 *  of a full recompute. Cleared with the rest of a path's diagnostic state by
	 *  `clearDiagnosticsForPath` so a resync never inherits a stale basis.
	 *
	 *  #1667: keyed by (path, diagnostic identifier), not by path alone — result
	 *  ids are per SOURCE. A server registering several diagnostic sources
	 *  (Roslyn: syntax/semantic/analyzers) issues an independent id per source,
	 *  and echoing one source's id to another makes the server answer
	 *  `unchanged` against a basis it never issued. Build keys with
	 *  `pullSourceKey`; the bare (identifier-less) source keys on the plain path
	 *  so single-source servers are byte-identical to before. */
	readonly pullResultIds: Map<string, string>;
	/** #1667: per-source pull diagnostics for a path — outer key the normalized
	 *  path, inner key the diagnostic identifier (`""` for the bare source).
	 *  `documentPullDiagnostics` holds the DEDUPED UNION of these, recomputed
	 *  after every source's report, so each source can be replaced independently
	 *  without one source's answer wiping another's. Optional: a state built
	 *  before this field existed lazily gains it on first pull. */
	documentPullDiagnosticsBySource?: Map<string, Map<string, LSPDiagnostic[]>>;
	/** #1667: per-path pull generation, bumped by `clearDiagnosticsForPath`. The
	 *  fan-out leaves losing pulls running so their results still merge into the
	 *  cache; a resync that lands in that window must not be overwritten by a
	 *  pull computed against the content it just replaced. A late write whose
	 *  captured generation no longer matches is dropped. */
	pullGenerations?: Map<string, number>;
	/** #1667: the sequence number of the NEWEST request issued for each
	 *  `pullSourceKey(path, identifier)`. The generation counter above only
	 *  guards against a resync; it says nothing about two overlapping fan-outs
	 *  for the SAME unchanged content. `ensureWarmForSweep` touches a file and
	 *  the real touch follows ~60ms later, so touch 2 can re-pull a source and
	 *  store a fresh answer while touch 1's slow answer for that same source is
	 *  still in flight - and the late loser would clobber the newer result.
	 *  Each request stamps its own number here; a write whose stamp is no longer
	 *  the newest is dropped. */
	pullRequestSequences?: Map<string, number>;
	/** #6114: issue tickets per client so retiring a source cannot recycle one. */
	lastPullRequestSequence?: number;
	/** #1889: requests whose caller timed out and sent `$/cancelRequest`, but
	 *  whose server-side request has not settled yet. Cancellation is advisory:
	 *  a server may accept it and keep computing. A later pull for the same
	 *  path/source must not be admitted until this promise settles, or repeated
	 *  caller deadlines can still build an unbounded server queue. */
	abandonedPullRequests?: Map<string, Promise<unknown>>;
	/** #1104: per-path cache of the last `workspace/diagnostic` pull's resultId +
	 *  diagnostics + content binding, so an `unchanged` report in a LATER pull can
	 *  inherit the prior basis instead of the record site staying stuck at
	 *  "unknown" forever. Keyed by normalized path; `uri` retains the server's
	 *  exact spelling for echoing back in `previousResultIds`. */
	readonly workspacePullResultCache: Map<
		string,
		{
			uri: string;
			resultId: string;
			diagnostics: LSPDiagnostic[];
			contentHash?: string;
		}
	>;
	readonly openDocuments: Set<string>;
	/**
	 * #4764: the role the client registry declared for this server, so a
	 * server-config failure can gate the empty publications of an AUXILIARY
	 * scanner without touching a primary's answers. Optional: a double that
	 * predates it behaves as a non-auxiliary (no gating).
	 */
	serverRole?: LspServerRole;
	/**
	 * #4764: the first error-level `window/showMessage` in which this server
	 * reported that its own config or rules failed to load, e.g. opengrep's
	 * `Fatal error: Failed to download config from https://semgrep.dev/c/p/default`
	 * when it runs offline with `--config auto`. An auxiliary in that state
	 * never evaluated the bytes it reports on, so its EMPTY publications are the
	 * absence of a scan and must not be read as a clean one
	 * ({@link auxiliaryEmptyIsNotEvidence}). Set only for an auxiliary
	 * ({@link noteServerShowMessage} asks `isAuxiliary`, the one role
	 * decision), so a reader never re-checks the role. Cleared by the server's
	 * own `semgrep/rulesRefreshed` (its rules then loaded). Per client session:
	 * a respawned server re-reports it, and the ledger record stays once per
	 * distinct message for the whole session.
	 */
	configLoadFailure?: { message: string; atMs: number };
	/**
	 * #4764: distinct `window/showMessage` texts this client has recorded, with
	 * their occurrence counts. The bound that keeps a chatty server from
	 * flooding `latency.log`: past {@link MAX_TRACKED_SERVER_MESSAGES} distinct
	 * texts only the overflow count grows, except for one slot that only a
	 * config failure may take, so the map never holds more than MAX + 1.
	 */
	serverMessages?: Map<string, number>;
	/**
	 * #5487: the readiness the server last announced through
	 * `experimental/serverStatus` (rust-analyzer), or `undefined` when it has
	 * announced none: every other server, and rust-analyzer before its first
	 * notice. `quiescent: false` is "still loading the workspace": its pull
	 * replies are empty authoritative reports, not verdicts. `revision` counts the
	 * changes (the first notice is revision 1), so a pull that was in flight across
	 * a change is told apart from one that was not. Per client session: a
	 * respawned server announces its own.
	 */
	/**
	 * #6094: `$/progress` tokens this client has seen `begin` and not yet
	 * `end` for, keyed by their wire token string. Bounded by
	 * {@link MAX_ACTIVE_PROGRESS_TOKENS}; a token is work the server says
	 * is still running, so an empty answer read under one is not settled
	 * for a server whose strategy declares `workDoneProgress`.
	 */
	activeProgressTokens?: BoundedSet<string>;
	serverStatus?: {
		quiescent: boolean;
		/** `health: "error"`: the workspace failed to load (`warning` is ready). */
		failed: boolean;
		/** The server's message for a failed load, bounded. */
		message?: string;
		revision: number;
	};
	/** #6073: the `serverStatus.revision` each stored answer was given under: a
	 *  publish's when it was stored, a pull's when its request left. `undefined`
	 *  when the server had announced nothing. Keyed by the stored answer itself (a
	 *  `pushDiagnostics` value or one source's slice), so an answer that goes away
	 *  takes its date with it and no answer dates another one. */
	answeredUnder?: WeakMap<LSPDiagnostic[], number | undefined>;
	/** #6114: a clean answer belongs to the whole union, a finding to the
	 * source that reported it. A push cannot renew either one's stamp. */
	pullAnswerVersions?: WeakMap<LSPDiagnostic[], number>;
	/** #6050: last analyzed document version, invalidated by its next publish. */
	analyzedVersions?: Map<string, number>;
	/**
	 * #3310: whether this client's ONE-SHOT empty-first-publish hold has been
	 * spent. Only ever set for a server the matrix measures as
	 * `emptyFirstPublish: "indexing"`. The cold whole-workspace index builds once
	 * per session, so holding at most one publish bounds the hold's cost to that
	 * one index window: every later touch — warm, or a server that never
	 * re-publishes — resolves on its first publish exactly as before.
	 */
	emptyFirstPublishHoldSpent: boolean;
	/**
	 * The count of `semgrep/rulesRefreshed` notifications this client's server
	 * has sent: its rules generation. #4763: above 0, its rules are loaded and an
	 * empty publish is an answer again (read only for a server marked
	 * `emptyUntilRulesRefreshed`). #4786: half of an answer's phase
	 * ({@link answerPhase}). A respawn is a new client and starts at 0.
	 */
	rulesGeneration?: number;
	/**
	 * #4786: per path, the phase ({@link answerPhase}) of the last NON-EMPTY
	 * publication an auxiliary sent that went on to the store. Within that phase
	 * an unversioned empty publication is refused
	 * ({@link auxiliaryEmptyIsNotEvidence}). Dropped with the path's diagnostics
	 * in {@link clearDiagnosticsForPath} (didOpen, didChange, didClose), so it holds at most
	 * the paths the diagnostics store holds.
	 */
	nonEmptyAnswerPhases?: Map<string, string>;
	/**
	 * #5775: the paths whose findings this server pushed and has not withdrawn.
	 * Set by a non-empty push receipt, deleted only when an empty push is
	 * stored. Deliberately NOT dropped by {@link clearDiagnosticsForPath}: a
	 * didChange clears the cached findings, but the server has not taken them
	 * back, so a silent-on-clean server's silence after it still means "not
	 * re-examined", never "clean". Holds at most the paths the server reported.
	 */
	unwithdrawnPushFindings?: Set<string>;
	/**
	 * #5131: per path, the bookkeeping that tells the client's OWN first-open
	 * `workspace/didChangeWatchedFiles` apart from the server's answer. Set when
	 * the open of a server that holds its echo queues the notice
	 * (`holdsOwnNoticeEcho`);
	 * `flushed` once the queue sent it as a batch naming this document alone
	 * (any other batch voids the entry: it carries
	 * news besides this document's own bytes); `sawNonEmpty` once a version-less
	 * non-empty publish arrived for the document at the version it was opened
	 * at. A version-less EMPTY publish that then arrives is the server
	 * recompiling from disk on that notice, not an answer: it is held
	 * ({@link holdEmptyEchoOfOwnNotice}). Dropped with the path's diagnostics in
	 * {@link clearDiagnosticsForPath}, and by the next flush, so it holds at
	 * most the paths opened since the last flush plus the one batch sent.
	 */
	ownNoticeEchoes?: Map<string, OwnNoticeEcho>;
	/** #5131 round 2: the server is a config-declared (`lsp.servers`) entry or a
	 *  built-in row that declares `echoesOwnNotice` (groovy, #5123): the only
	 *  kinds whose first-open notice gets an {@link ownNoticeEchoes} entry.
	 *  Any other built-in server never holds an echo: its clear is its answer. */
	holdsOwnNoticeEcho?: boolean;
	/** #4763: empty publishes held since the last `lsp_rules_refreshed` row,
	 *  which reports it and resets it. */
	heldEmptyPublishes?: number;
	/**
	 * #3484: paths with a diagnostics fence outstanding. Each entry is its own
	 * object, so an older fence's reply cannot lift a newer one, and counts the
	 * version-less publishes it dropped. Every entry is removed by its reply,
	 * its error, a newer fence for the path, or the fence bound.
	 */
	readonly diagnosticFences: Map<string, DiagnosticFence>;
	/** #3484: the fence-skipped record was written for this client. */
	fenceSkipRecorded?: boolean;
	/** Paths explicitly closed during this client lifetime; late publishes are dropped. */
	readonly closedDocuments?: Set<string>;
	/**
	 * #5700: the registry's open-document cap for this client
	 * (`getLspOpenDocumentCap`). Absent: no cap (a client built outside the
	 * registry). `openDocuments` keeps send order, least recent first.
	 */
	readonly openDocumentCap?: number;
	/** #5700: cap closes queued and not yet run, so a second open landing
	 *  before they drain does not close more than the excess. */
	budgetClosesQueued?: number;
	/** Original URI spelling for each open document; path keys are normalized. */
	readonly openDocumentUris?: Map<string, string>;
	readonly pendingOpens: Set<string>;
	/** Normalized files already claimed by the classic tsserver project probe. */
	projectIdentityProbedFiles?: Set<string>;
	/** Mutable: updated by applyDynamicCapabilities after registerCapability events */
	workspaceDiagnosticsSupport: LSPWorkspaceDiagnosticsSupport;
	/** Mutable: upgraded by applyDynamicCapabilities after registerCapability events */
	operationSupport: LSPOperationSupport;
	/** #1971: parsed `FileOperationRegistrationOptions` filters from initialize —
	 *  the server registered WHICH paths it cares about for willRename/didRename.
	 *  Sends outside these filters are suppressed at this boundary. */
	fileOperationFilters?: {
		didCreate?: LSPFileOperationFilter[];
		willRename?: LSPFileOperationFilter[];
		didRename?: LSPFileOperationFilter[];
	};
	/** Static initialize-time distinction for capability-skip telemetry. */
	fileOperationMalformedRegistrations?: Set<
		"didCreate" | "willRename" | "didRename"
	>;
	/** Top-level keys of the raw ServerCapabilities from initialize (sorted) —
	 *  captured once; the full advertised surface for diagnostics/documentation. */
	rawCapabilityKeys?: string[];
	/** Position encoding the server negotiated at initialize (#269). UTF-16 unless
	 *  the server advertised otherwise; drives character-offset translation on
	 *  outgoing navigation requests. */
	positionEncoding: PositionEncoding;
	/** #1669: `textDocumentSync.change` kind the server negotiated at initialize
	 *  — None (0), Full (1) or Incremental (2). Optional so existing state
	 *  literals across the test suite don't all need updating; every read site
	 *  falls back to `TEXT_DOCUMENT_SYNC_KIND_FULL`, which is the whole-document
	 *  `{ text }` shape pi-lens has always sent — an absent value never changes
	 *  behavior. Set once at initialize, next to `positionEncoding`. */
	syncKind?: TextDocumentSyncKind;
	/** #3405: `textDocumentSync.save` the server negotiated at initialize, or
	 *  `undefined` when it declared none — see `negotiateSaveOptions`. Absent by
	 *  default (the initial state literal below never sets it), so a server that
	 *  never advertised `save`, and every hand-written test double, receives no
	 *  `textDocument/didSave`. Set once at initialize, next to `syncKind`. */
	saveOptions?: TextDocumentSaveOptions | undefined;
	/** Baseline mode from static initResult — used to revert on unregister */
	staticDiagnosticsMode: "pull" | "push-only";
	/** Live dynamic registrations from client/registerCapability: id → record.
	 *  #1667: the record carries the registration's `registerOptions`, not just
	 *  its method. Dropping `identifier` made every diagnostic source of a
	 *  multi-source server collapse into one bare pull. */
	readonly dynamicRegistrations: Map<string, DynamicRegistration>;
	/**
	 * Commands the server advertised it can run via workspace/executeCommand
	 * (initialize `executeCommandProvider.commands` + any dynamically registered
	 * `registerOptions.commands`). Mutable — dynamic registration adds to it.
	 * This is the executeCommand allowlist: only members may be executed.
	 */
	advertisedCommands: Set<string>;
	/**
	 * Gate for server-initiated `workspace/applyEdit`. Bumped only for the
	 * duration of an explicit executeCommand call; outside that window an
	 * unsolicited server applyEdit is refused (a server must not push edits to
	 * disk whenever it likes — only as the direct effect of an opted-in command).
	 */
	serverEditsAllowed: number;
	/**
	 * One active command context is safe to associate with a nested applyEdit.
	 * Concurrent commands deliberately clear this rather than cross-correlate.
	 * DERIVED, never a stack: assigned only by `syncMutationContextSlot`
	 * (below in this file), which holds `mutationContextOwner` here while
	 * exactly one frame is in flight (`activeMutationDepth === 1`) and empties
	 * it otherwise. Frames OVERLAP without nesting and settle in any order, so
	 * no per-frame history — neither "put back what I saved" nor "put it back
	 * while some owner is live" — can decide this: whose window an incoming
	 * edit belongs to is a function of the CURRENT frame set, not of any one
	 * frame's bookkeeping (#2479 review rounds 2/3).
	 */
	activeMutationContext?: LspMutationContext;
	/**
	 * The context of the frame that took `activeMutationDepth` 0 -> 1, held
	 * for that frame's whole lifetime — including while deeper or overlapping
	 * frames are open. Written only by that frame (set on entry, cleared on
	 * unwind); `activeMutationContext` is derived from it and the depth.
	 */
	mutationContextOwner?: LspMutationContext;
	activeMutationDepth?: number;
	readonly serverId: string;
	/** #3827: `Date.now()` when `createLSPClient` built this state, before the
	 *  `initialize` handshake, so before the server could read any project file.
	 *  A file whose mtime sits before it (by more than the filesystem's timestamp
	 *  granularity) holds bytes the server could only have read as they are now.
	 *  Optional for mock states; unset means no such claim. */
	readonly startedAtMs?: number;
	/** See `LSPServerInfo.spawn`'s `launchVariant` (server.ts). Undefined =
	 *  single-variant server or not yet reported. */
	readonly launchVariant?: LspLaunchVariant;
	readonly root: string;
	readonly lspProcess: LSPProcess;
	/**
	 * Per-client debounced `workspace/didChangeWatchedFiles` batcher (#271).
	 * Two-phase init (needs `state` for its flush closure) — assigned right after
	 * the state literal, like `workspaceDiagnosticsSupport`.
	 */
	watchQueue: WatchedFilesQueue;
	/**
	 * #4320/#5835: paths this client has sent Created for while they existed on
	 * disk, mapped to the monotonic creation id of the latest announcement. The
	 * server has heard of them, so a later announcement is Changed. A Deleted
	 * removes the path. Keeping the latest id after an entry leaves
	 * `unrefreshedCreations` lets a failed reload reject a stale restore or
	 * exhaustion record when a newer creation already superseded it. Bounded: an
	 * evicted path may be announced as Created once more, which a server treats
	 * as a refresh. Optional for mock states; absent means every new path is
	 * announced as Created.
	 */
	readonly createdAnnounced?: BoundedFifoMap<string, number>;
	/** #5835: monotonic per-client counter assigning each Created announcement an identity. */
	nextCreationId?: number;
	/**
	 * #5835: on-disk Created paths not yet answered by a project reload, mapped
	 * to their creation id, birth time (ms, or announcement time when unknown),
	 * and reload attempt count. A selector takes the entry when sending a reload;
	 * a failed reload restores it with the original id and birth while attempts
	 * remain (max 2), only when that id is still the file's latest in
	 * `createdAnnounced` and the client is alive. Optional for mock states.
	 */
	readonly unrefreshedCreations?: BoundedFifoMap<string, UnrefreshedCreation>;
	/**
	 * #5835: per path, the module names its last received publication reports
	 * missing. Taken at receipt, not from the debounced store, which a resend
	 * clears and a pending timer has not filled yet. Optional for mock states.
	 */
	readonly reportedMissingModules?: BoundedFifoMap<string, string[]>;
}

/** #2065: bound both the path count and UTF-16 heap represented by retained
 * Incremental-sync text. The map keeps the newest sent paths when evicting. */
export const MAX_INCREMENTAL_TEXT_RETAINED_ENTRIES = 128;
export const MAX_INCREMENTAL_TEXT_RETAINED_BYTES = 64 * 1024 * 1024;

/**
 * #2065 fix round 1: a PROJECTION registry, not a second source of truth for
 * "which clients are live" — its only job is letting `memory-sampler.ts`
 * total retained-text bytes across clients without importing `LSPService`.
 * Considered projecting straight off `LSPService.state.clients` (the
 * manager's own client map, `clients/lsp/index.ts`) instead of keeping this
 * Set at all, and rejected it for two reasons:
 *   1. Import direction: `clients/lsp/index.ts` imports THIS file, not the
 *      reverse, so reading `LSPService.state.clients` from here (or from
 *      `memory-sampler.ts`, which every other snapshot in that module reaches
 *      by importing the owning subsystem directly, e.g.
 *      `getReviewGraphWorkspaceCacheSnapshot`, `getDispatchCascadeCacheStats`)
 *      means importing the higher-level manager from the lower-level client
 *      module — a layering inversion, not a cycle fix.
 *   2. `LSPService.state.clients` is ITSELF only lazily reconciled against
 *      real client death — a crashed client's slot is noticed and evicted on
 *      the next `getClientForFile` attach, not at crash time (see
 *      `markExitedIfUnset`'s docstring above). Projecting off it would not
 *      give memory-sampler any more real-time accuracy than this Set; it
 *      would just move the same "who deregisters, and when" question onto a
 *      larger, higher-risk surface (the manager's routing map) for no gain.
 *
 * What makes this safe to keep as a second collection: it has exactly ONE
 * lifecycle seam. `spawnClient` is the only writer that adds (below), and
 * `disposeClientConnection` is the only writer that removes — and that
 * function is itself the single convergence point every permanent-death path
 * (`connection.onError`, `connection.onClose`, the process `exit` handler,
 * and `clientShutdownOnce`'s `finally`) already funnels through, guarded by
 * the same `connectionDisposed` idempotency flag that gates the connection
 * teardown itself. Membership can therefore never drift from "has this
 * client's connection been torn down" — there is nowhere else in the file
 * that can flip a client from alive to permanently dead without going
 * through `disposeClientConnection`.
 *
 * PROCESS-SCOPED, not module-scoped (#2130 criterion 2). This Set is what
 * `memory_sample.subsystems.lsp.clients` counts, and a module-scope Set counted
 * only the clients this MODULE EVALUATION spawned. pi evaluates the pi-lens
 * graph up to nine times per process (#2146, measured `host_boot` = 9) and each
 * evaluation builds its own `LSPService` and fleet (#2157 item 1), so a
 * secondary root's servers — spawned by a later evaluation — were invisible to
 * the sampler running in the first. That is the reported symptom exactly:
 * `clients: 1` in `memory_sample` beside `lspChildCount: 2` in `instances.json`,
 * with two tsservers alive. Sharing the Set through `getProcessSingleton` makes
 * both the count and `roots` span every root the process serves.
 *
 * Both seams share it, which is the whole requirement: sharing only the add
 * site would build a Set that never shrinks, a worse leak than the undercount.
 */
const ACTIVE_CLIENTS_FAMILY = "lsp-client.active-clients";
/** Bump when the cell's shape changes. */
const ACTIVE_CLIENTS_VERSION = 1;

function activeLspClientSet(): Set<LSPClientState> {
	return getProcessSingleton(
		ACTIVE_CLIENTS_FAMILY,
		ACTIVE_CLIENTS_VERSION,
		() => new Set<LSPClientState>(),
	);
}

export function getLspDocumentTextRetentionSnapshot(): {
	clients: number;
	entries: number;
	bytes: number;
	/**
	 * #2130: how many DISTINCT project roots the live clients are spread
	 * across. `clients` alone cannot answer "are two tsservers up because one
	 * root needs two servers, or because this host is serving two roots" —
	 * which is the exact question the multi-root host raised, and the reason a
	 * `clients` count with no root discriminator is not enough to reconcile
	 * `memory_sample` against `instances.json`'s `lspChildCount`.
	 *
	 * A COUNT, not a path list: this rides on a per-turn record, so it must
	 * stay bounded (one small integer) no matter how many roots a host serves.
	 * The paths themselves live in `instances.json`'s `projectRoots`.
	 */
	roots: number;
} {
	let entries = 0;
	let bytes = 0;
	const roots = new Set<string>();
	const active = activeLspClientSet();
	for (const state of active) {
		entries += state.incrementalTextRetainedEntries ?? 0;
		bytes += state.incrementalTextRetainedBytes ?? 0;
		if (typeof state.root === "string" && state.root.length > 0) {
			roots.add(state.root);
		}
	}
	return { clients: active.size, entries, bytes, roots: roots.size };
}

function isClientAlive(state: LSPClientState): boolean {
	return (
		state.isConnected && !state.isDestroyed && !state.lspProcess.process.killed
	);
}

/** #5895 r7: settle every pending push wait this client still holds. Called
 *  from `disposeClientConnection` — the ONE place every permanent-death path
 *  (connection error/close, process exit, teardown's finally) converges, per
 *  its own comment — so a crash with no shutdown call settles the waits too.
 *  A settled wait removed its handle in `finish`, so a repeat call is a no-op;
 *  a Set tolerates its own visited entries being deleted mid-iteration, and
 *  each cancel finishes only its own wait. */
function cancelPendingPushWaits(state: LSPClientState): void {
	if (state.pendingPushWaits.size === 0) return;
	for (const cancel of state.pendingPushWaits) cancel();
}

function disposeClientConnection(state: LSPClientState): void {
	if (state.connectionDisposed) return;
	state.connectionDisposed = true;
	// #2065 fix round 1: this is the ONE place every permanent-death path
	// converges (onError, onClose, the process 'exit' handler, and
	// clientShutdownOnce's finally) — see setupConnectionLifecycle below and
	// clientShutdownOnce. Deregistering here, guarded by the idempotency flag
	// above, means a crash that never re-attaches still frees its retained
	// text instead of pinning it for the rest of the process lifetime.
	activeLspClientSet().delete(state);
	try {
		state.connection.dispose();
	} catch {
		// ignore
	}
	// #5895 r7: a wait left pending here has no exit left but its own clamped
	// deadline — the listeners below it are about to go — so it settles
	// "client-died" now, at once, instead of holding the touch's awaiters (and
	// a referenced timer) for up to the whole 24.8-day budget.
	cancelPendingPushWaits(state);
	// #5487: a pull gated on quiescence must not wait out its budget on a dead
	// server; it re-reads `isClientAlive` on this event.
	state.diagnosticEmitter.emit(SERVER_STATUS_CHANGED);
}

export async function killProcessTree(
	proc: {
		kill(signal?: NodeJS.Signals | number): boolean;
		unref?: () => void;
		exitCode?: number | null;
		signalCode?: NodeJS.Signals | null;
		once?: (event: "exit", listener: () => void) => unknown;
		off?: (event: "exit", listener: () => void) => unknown;
	},
	pid: number,
	options: LSPShutdownOptions = {},
): Promise<void> {
	// If our child has already exited, its PID is dead and the OS may have
	// RECYCLED it. The Windows `taskkill /F /T` below force-kills the PID's whole
	// tree, so on a recycled PID it would kill an unrelated process (in the test
	// suite this occasionally nuked a vitest worker fork → "Worker exited
	// unexpectedly" with no fatal dump). There is nothing left for us to kill, and
	// the handle-based proc.kill() below is moot, so return early.
	if (
		(proc.exitCode != null || proc.signalCode != null) &&
		!options.processExiting
	) {
		// #3091 F1-r2b: this pid will never be signalled again, so retire the
		// ownership hold taken at spawn rather than leaving it to age out.
		releaseOwnChildPid(pid);
		proc.unref?.();
		return;
	}
	if (process.platform === "win32" && pid > 0) {
		// Host process is exiting (loop already closing): never spawn a child here —
		// the spawn's uv_async_send on the closing loop-wakeup handle hard-aborts
		// (src\win\async.c). Kill the direct child via the handle we already hold
		// (TerminateProcess; synchronous, no async handle).
		//
		// Windows does not kill a process's children when it dies (#472). What
		// ends them is libuv's job object: every child spawned without
		// `detached` is in it, and the kernel ends them when this process dies,
		// crash included, but NOT their own children (silent breakaway). So the
		// kill below, and the job after it, reach the server only when the
		// server IS the direct child. `launchLSP` makes it so for every `.exe`
		// and every admitted npm shim (`planServerLaunch`, #5694). A server
		// behind a `.cmd`/`.bat` that `cmd.exe` still runs is a grandchild: it
		// survives unless it exits on stdin EOF or on `initialize.processId`,
		// and only the #449/#472 orphan reaper at a later session start finds it
		// (by the wrapper pid it recorded, so mostly it does not). Do NOT chase
		// grandchildren here: spawning taskkill in this branch is exactly the
		// libuv hazard above.
		if (options.processExiting) {
			try {
				proc.kill();
			} catch {
				// best-effort
			}
			proc.unref?.();
			return;
		}
		try {
			// Absolute path avoids PATH-resolution: SystemRoot is set by Windows itself.
			const taskkill = windowsExe("taskkill.exe");
			const killer = nodeSpawn(taskkill, ["/F", "/T", "/PID", String(pid)], {
				shell: false,
				windowsHide: true,
				stdio: "ignore",
				detached: !!options.fast,
			});
			// One 'error' listener serves both branches. An unlistened 'error' is
			// thrown into the host (shape 53). The fast branch returns before any
			// await, so the listener must attach first. The promise never rejects;
			// the fast path does not await it.
			const killerDone = new Promise<void>((resolve) => {
				killer.once("close", () => resolve());
				killer.once("error", (err) => {
					logLatency({
						type: "phase",
						phase: "lsp_kill_escalation",
						filePath: "",
						durationMs: 0,
						metadata: { pid, platform: "win32", taskkillError: String(err) },
					});
					resolve();
				});
			});
			if (options.fast) {
				killer.unref();
				proc.unref?.();
				return;
			}
			await killerDone;
		} catch (err) {
			logLatency({
				type: "phase",
				phase: "lsp_kill_escalation",
				filePath: "",
				durationMs: 0,
				metadata: { pid, platform: "win32", taskkillSpawnError: String(err) },
			});
		}
		return;
	}

	const killPosixProcessGroup = (signal: NodeJS.Signals): boolean => {
		// #2042: one ownership predicate for every kill-by-raw-pid, replacing
		// the `pid <= 0` sign check that let a test double's invented pid
		// through. A pid we do not own falls back to `killDirectChild` below,
		// which signals through the retained handle and can only ever reach
		// our own child.
		//
		// #3091 F1: `proc` is deliberately NOT passed. The handle arm means
		// "already exited ⇒ refuse", and this group kill must still fire when
		// the direct child is dead — the early return at :1269 is skipped under
		// `options.processExiting`, and a POSIX group outlives its leader, so
		// the group signal is the only thing that reaps surviving grandchildren
		// at host exit (#2026). Ownership here comes from the kernel and, once
		// the leader is gone, from the verdict recorded while it was alive.
		if (!isOwnLiveChild(pid, "lsp-stop-posix-group")) return false;
		try {
			process.kill(-pid, signal);
			return true;
		} catch {
			return false;
		}
	};
	const killDirectChild = (signal: NodeJS.Signals): void => {
		try {
			proc.kill(signal);
		} catch {
			// best-effort
		}
	};

	try {
		// #1114: gate the escalation on OBSERVED exit, not `proc.killed`. Node
		// only sets `proc.killed = true` when `proc.kill()` (the ChildProcess
		// method) successfully SENDS a signal — never when the process actually
		// dies, and the primary SIGTERM path above goes through the raw
		// `process.kill(-pid, …)` process-group call, which never touches
		// `proc.killed` at all. Checking `!proc.killed` here was therefore
		// either always-true (unconditional SIGKILL after the window,
		// regardless of whether the group already died — group-kill path) or
		// always-false/dead (direct-child fallback path, same shape as the
		// safe-spawn escalation bug). An `exit` listener set once, up front,
		// gives a real observed-death signal for both. Seeded from the same
		// `exitCode`/`signalCode` pre-check the top-of-function early return
		// uses (:689) — that early return is skipped when
		// `options.processExiting` is set, so a process that was ALREADY dead
		// on entry can still reach here; without seeding, `exited` would stay
		// false (the "exit" event already fired before this listener was
		// attached) and the fast/non-fast branches below would still fire a
		// redundant group SIGKILL at the escalation window.
		let exited = proc.exitCode != null || proc.signalCode != null;
		proc.once?.("exit", () => {
			exited = true;
		});
		if (!killPosixProcessGroup("SIGTERM")) {
			killDirectChild("SIGTERM");
		}
		if (options.fast) {
			const timer = setTimeout(() => {
				if (!exited) {
					logLatency({
						type: "phase",
						phase: "lsp_kill_escalation",
						filePath: "",
						durationMs: 1500,
						metadata: { pid, platform: "posix", method: "SIGKILL", fast: true },
					});
					if (!killPosixProcessGroup("SIGKILL")) {
						killDirectChild("SIGKILL");
					}
				}
				// AFTER the escalation, never before it: this tick issues the
				// last signal this pid can receive, and retiring the ownership
				// hold first would make that very SIGKILL the thing that gets
				// refused (#3091 F1-r2b).
				releaseOwnChildPid(pid);
			}, 1500);
			timer.unref?.();
			proc.unref?.();
			return;
		}
		// SIGTERM → exit-or-1.5s → SIGKILL escalation. SIGTERM alone can leave
		// zombie processes if the server hangs — but a server that dies promptly
		// must resolve on its exit event, not sleep the full escalation window
		// (that unconditional 1500ms was the whole cost of every graceful LSP
		// teardown, ×N clients per session and per test).
		const exitedInTime = await new Promise<boolean>((resolve) => {
			if (proc.exitCode != null || proc.signalCode != null) {
				resolve(true);
				return;
			}
			const onExit = (): void => {
				clearTimeout(timer);
				resolve(true);
			};
			const timer = setTimeout(() => {
				proc.off?.("exit", onExit);
				resolve(false);
			}, 1500);
			proc.once?.("exit", onExit);
		});
		if (!exitedInTime && !exited) {
			logLatency({
				type: "phase",
				phase: "lsp_kill_escalation",
				filePath: "",
				durationMs: 1500,
				metadata: { pid, platform: "posix", method: "SIGKILL", fast: false },
			});
			if (!killPosixProcessGroup("SIGKILL")) {
				killDirectChild("SIGKILL");
			}
		}
		releaseOwnChildPid(pid);
	} catch {
		// ignore
	}
}

export function stripDiagnosticNoiseLines(message: string): string {
	const cleaned = message
		.split(/\r?\n/)
		.filter((line) => {
			const trimmed = line.trim();
			if (/^for further information visit\b/i.test(trimmed)) return false;
			if (/^https?:\/\/\S+$/i.test(trimmed)) return false;
			return true;
		})
		.join("\n")
		.trim();
	return cleaned || message.trim() || message;
}

function normalizeLspDiagnostic(diagnostic: LSPDiagnostic): LSPDiagnostic {
	const message = stripDiagnosticNoiseLines(diagnostic.message);
	return message === diagnostic.message
		? diagnostic
		: { ...diagnostic, message };
}

function normalizeLspDiagnostics(
	diagnostics: LSPDiagnostic[],
): LSPDiagnostic[] {
	return diagnostics.map(normalizeLspDiagnostic);
}

/**
 * Union of diagnostic lists, first occurrence wins, exact duplicates dropped.
 * Variadic since #1667 so the per-identifier pull sources merge through the
 * SAME key as the push/pull merge rather than growing a second dedupe rule.
 */
function mergeDiagnosticLists(
	...lists: (LSPDiagnostic[] | undefined)[]
): LSPDiagnostic[] {
	const merged: LSPDiagnostic[] = [];
	const seen = new Set<string>();
	for (const diagnostic of lists.flatMap((list) => list ?? [])) {
		const key = [
			diagnostic.range.start.line,
			diagnostic.range.start.character,
			diagnostic.range.end.line,
			diagnostic.range.end.character,
			diagnostic.code ?? "",
			diagnostic.source ?? "",
			diagnostic.message,
		].join(":");
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(diagnostic);
	}
	return merged;
}

function getMergedDiagnosticsForPath(
	state: LSPClientState,
	normalizedPath: string,
): LSPDiagnostic[] {
	// SAFETY: `diagnostics` is the pre-split field name that older states (and
	// older embedders holding a state built before `pushDiagnostics` existed)
	// still carry. It is absent from `LSPClientState` on purpose — new code
	// must not write it. The cast declares it OPTIONAL, so the read below is
	// still `undefined`-guarded and a state without it falls through to the
	// current field.
	const legacy = state as unknown as {
		diagnostics?: Map<string, LSPDiagnostic[]>;
	};
	return mergeDiagnosticLists(
		state.pushDiagnostics?.get(normalizedPath) ??
			legacy.diagnostics?.get(normalizedPath),
		state.documentPullDiagnostics?.get(normalizedPath),
	);
}

/**
 * #1667: per-source pull-diagnostic bookkeeping.
 *
 * A pull-mode server can expose several diagnostic SOURCES, each named by its
 * registration's `registerOptions.identifier` (Roslyn: syntax, semantic,
 * analyzers). Each source answers independently, with its own `resultId` and
 * its own findings, so per-path state that used to be a single slot has to
 * become one slot per (path, source):
 *
 *  - `pullResultIds` keys on `pullSourceKey(path, identifier)`, so an
 *    `unchanged` report is only ever answered against the id THAT source
 *    issued (#240/#1104 machinery, now per source).
 *  - `documentPullDiagnosticsBySource` holds each source's findings, and
 *    `documentPullDiagnostics` is their deduped union - recomputed whenever a
 *    source reports, so a fresh answer from one source never wipes another's.
 *
 * The bare (identifier-less) source keys on the plain path, so a single-source
 * server stores exactly what it stored before this change.
 */
// NUL is the one byte a filesystem path can never contain, so
// `path + SEP + identifier` is unambiguous: no path/identifier pair can
// produce the same key as a different pair, and the bare source's key (the
// plain path) can never collide with a named source's.
const PULL_SOURCE_KEY_SEPARATOR = "\u0000";
const BARE_PULL_SOURCE = "";

function pullSourceKey(
	normalizedPath: string,
	identifier: string | undefined,
): string {
	return identifier === undefined
		? normalizedPath
		: `${normalizedPath}${PULL_SOURCE_KEY_SEPARATOR}${identifier}`;
}

/** Every `pullResultIds` key belonging to a path - the bare key plus one per
 *  identifier. Used by the clear path so a resync drops EVERY source's basis. */
function pullSourceKeysForPath(
	state: LSPClientState,
	normalizedPath: string,
): string[] {
	const prefix = `${normalizedPath}${PULL_SOURCE_KEY_SEPARATOR}`;
	return [
		normalizedPath,
		...[...(state.pullResultIds?.keys() ?? [])].filter((key) =>
			key.startsWith(prefix),
		),
	];
}

function pullSourcesFor(
	state: LSPClientState,
	normalizedPath: string,
): Map<string, LSPDiagnostic[]> {
	if (!state.documentPullDiagnosticsBySource) {
		state.documentPullDiagnosticsBySource = new Map();
	}
	let sources = state.documentPullDiagnosticsBySource.get(normalizedPath);
	if (!sources) {
		sources = new Map();
		state.documentPullDiagnosticsBySource.set(normalizedPath, sources);
	}
	return sources;
}

/** The answer one pull source last gave for a path. */
function pulledAnswer(
	state: LSPClientState,
	normalizedPath: string,
	identifier: string | undefined,
): LSPDiagnostic[] | undefined {
	return state.documentPullDiagnosticsBySource
		?.get(normalizedPath)
		?.get(identifier ?? BARE_PULL_SOURCE);
}

/** This source's currently stored findings for a path - what an `unchanged`
 *  report inherits. Falls back to the whole per-path list when the source map
 *  has no entry yet, so a state that pulled before this change (or a caller
 *  that seeded `documentPullDiagnostics` directly) still inherits correctly. */
function pullSourceDiagnostics(
	state: LSPClientState,
	normalizedPath: string,
	identifier: string | undefined,
): LSPDiagnostic[] {
	const sources = state.documentPullDiagnosticsBySource?.get(normalizedPath);
	const stored = pulledAnswer(state, normalizedPath, identifier);
	if (stored) return stored;
	return sources && sources.size > 0
		? []
		: (state.documentPullDiagnostics.get(normalizedPath) ?? []);
}

/** Store one source's findings and republish the union to
 *  `documentPullDiagnostics`, which every reader outside this file uses. */
function storePullSourceDiagnostics(
	state: LSPClientState,
	normalizedPath: string,
	identifier: string | undefined,
	diagnostics: LSPDiagnostic[],
): void {
	const sources = pullSourcesFor(state, normalizedPath);
	sources.set(identifier ?? BARE_PULL_SOURCE, diagnostics);
	storePullUnion(state, normalizedPath, sources);
}

/** A new reply starts undated. Only retirement can carry the previous union's stamp. */
function storePullUnion(
	state: LSPClientState,
	normalizedPath: string,
	sources: ReadonlyMap<string, LSPDiagnostic[]>,
	stamp?: number,
): void {
	const merged = mergeDiagnosticLists(...sources.values());
	state.documentPullDiagnostics.set(normalizedPath, merged);
	if (stamp !== undefined) state.pullAnswerVersions?.set(merged, stamp);
}

/** #1667: the pull generation for a path. The fan-out deliberately lets losing
 *  pulls run to completion so their findings still reach the cache; a resync
 *  that lands first must win, so every late write re-checks this. */
function pullGenerationFor(
	state: LSPClientState,
	normalizedPath: string,
): number {
	return state.pullGenerations?.get(normalizedPath) ?? 0;
}

function bumpPullGeneration(
	state: LSPClientState,
	normalizedPath: string,
): void {
	if (!state.pullGenerations) state.pullGenerations = new Map();
	state.pullGenerations.set(
		normalizedPath,
		(state.pullGenerations.get(normalizedPath) ?? 0) + 1,
	);
}

/** #1667: claim the newest-request slot for a source and return the claim.
 *  Called at REQUEST time; `isNewestPullRequest` re-checks it at WRITE time so
 *  a slow answer from an earlier fan-out cannot overwrite a newer one's. */
function claimPullRequestSequence(
	state: LSPClientState,
	sourceKey: string,
): number {
	if (!state.pullRequestSequences) state.pullRequestSequences = new Map();
	const next = (state.lastPullRequestSequence ?? 0) + 1;
	state.lastPullRequestSequence = next;
	state.pullRequestSequences.set(sourceKey, next);
	return next;
}

function isNewestPullRequest(
	state: LSPClientState,
	sourceKey: string,
	sequence: number,
): boolean {
	return (state.pullRequestSequences?.get(sourceKey) ?? 0) === sequence;
}

/**
 * #1667: drop every trace of a diagnostic source the server just unregistered.
 *
 * `client/unregisterCapability` retires a source, but its findings sit in
 * `documentPullDiagnosticsBySource` and its resultId in `pullResultIds`, so
 * without this the union keeps serving a retired source's diagnostics until
 * something resyncs the file. Roslyn and vtsls re-register their sources on
 * solution reload, which is exactly when the old source's findings are stale.
 *
 * Purges the source's slice from every path and republishes each affected
 * path's union, so the removal is visible on the next read rather than only
 * after the next pull.
 */
function retirePullSource(state: LSPClientState, identifier: string): void {
	const suffix = `${PULL_SOURCE_KEY_SEPARATOR}${identifier}`;
	for (const source of [state.pullResultIds, state.pullRequestSequences]) {
		if (!source) continue;
		for (const key of source.keys()) {
			if (key.endsWith(suffix)) source.delete(key);
		}
	}
	for (const [
		normalizedPath,
		sources,
	] of state.documentPullDiagnosticsBySource ?? []) {
		const retired = sources.get(identifier);
		sources.delete(identifier);
		// Removing an empty slice changes no findings and preserves the union's stamp.
		if (retired?.length) {
			const previous = state.documentPullDiagnostics.get(normalizedPath);
			const stamp = previous && state.pullAnswerVersions?.get(previous);
			storePullUnion(state, normalizedPath, sources, stamp);
		}
		if (retired) bumpDiagnosticsVersion(state, normalizedPath);
		// Even a source that never answered may have hidden the bare answer.
		state.diagnosticEmitter.emit("diagnostics", normalizedPath);
	}
}

/**
 * #1667: the diagnostic sources to pull for a document - always the bare
 * request (a server may answer it even while registering named sources, and it
 * is the ONLY request a single-source server understands), plus one per
 * distinct `identifier` on a live `textDocument/diagnostic` registration.
 *
 * Derived from `dynamicRegistrations` on every call rather than cached in a
 * parallel list: the registration map is the single source of truth, and
 * `client/unregisterCapability` must be able to retire a source immediately.
 */
export function pullDiagnosticSources(
	state: LSPClientState,
): (string | undefined)[] {
	const identifiers = new Set<string>();
	for (const registration of state.dynamicRegistrations?.values() ?? []) {
		if (registration.method !== "textDocument/diagnostic") continue;
		if (registration.identifier) identifiers.add(registration.identifier);
	}
	// Sorted for a stable, reproducible request order in logs and tests; the
	// fan-out is parallel, so order carries no priority.
	return [undefined, ...[...identifiers].sort((a, b) => a.localeCompare(b))];
}

/** #1531: bump the client-global diagnostics counter and stamp the path it was
 * bumped FOR. The single seam every "fresh diagnostics stored" site goes
 * through, so the per-path stamp can never drift from the global counter. */
export function bumpDiagnosticsVersion(
	state: LSPClientState,
	normalizedPath: string,
): void {
	state.diagnosticsVersion += 1;
	state.diagnosticsVersionsByPath?.set(
		normalizedPath,
		state.diagnosticsVersion,
	);
	countPublication(state, normalizedPath);
}

/** #3482: count one publication for the path: stored, or superseded before it
 * could be (a resync clear, or a newer receipt inside the debounce window).
 * Capped at the publications the path expects, so a surplus publish while
 * nothing is outstanding is absorbed instead of shortening every later
 * backlog; the republish after `semgrep/rulesRefreshed` is rebaselined instead
 * ({@link rebaselineForRulesRefresh}). Nothing is counted for a path that
 * expects none. */
function countPublication(state: LSPClientState, normalizedPath: string): void {
	const counts = state.publicationStoreCountsByPath;
	if (!counts) return;
	const { sent } = publicationCountsForPath(state, normalizedPath);
	if (sent === 0) return;
	counts.set(
		normalizedPath,
		Math.min((counts.get(normalizedPath) ?? 0) + 1, sent),
	);
}

/** #3490: opengrep sends `semgrep/rulesRefreshed` once its rules are loaded,
 * then republishes every file it has a scan recorded for (opengrep@1a5fd9d
 * `Scan_helpers.refresh_rules`). That republish answers no send, so take one
 * publication back from every path that already received one, a closed path
 * included (any publish means a recorded scan, so the republish will come,
 * and a closed path counts it as it is dropped, #3482), counted or
 * still inside the debounce; the republish then restores the count instead of
 * answering an outstanding send. A path with no receipt yet is left alone:
 * whether the refresh reaches it is not observable, and a publication taken
 * back for good would hold every later late-auxiliary delivery for it. The
 * same harm follows if the refresh scan itself fails and never republishes
 * (residual). */
export function rebaselineForRulesRefresh(state: LSPClientState): void {
	const counts = state.publicationStoreCountsByPath;
	for (const [normalizedPath, published] of counts) {
		counts.set(normalizedPath, published - 1);
	}
	// A first receipt still in the debounce is counted when it flushes.
	for (const normalizedPath of state.pendingDiagnostics.keys()) {
		if (
			counts.has(normalizedPath) ||
			publicationCountsForPath(state, normalizedPath).sent === 0
		)
			continue;
		counts.set(normalizedPath, -1);
	}
	logLatency({
		type: "phase",
		phase: "lsp_rules_refreshed",
		filePath: state.root,
		durationMs: 0,
		metadata: {
			serverId: state.serverId,
			rebaselinedPaths: counts.size,
			heldEmptyPublishes: state.heldEmptyPublishes ?? 0,
		},
	});
	// Per refresh, not per session: a later refresh reports its own holds.
	state.heldEmptyPublishes = 0;
}

/** #3482: expected and counted publications for a path. `sent` is the open
 * lifetime's sends, derived from `documentVersions` (0 on the first open, +1
 * per resync), plus {@link LSPClientState.expectedPublicationsBeyondSends},
 * so the late-auxiliary drain can bind a mark to the scanner's backlog: the
 * publications still due at the mark must land first. Both counts span a
 * close and reopen, so a mark keeps its frame across one. */
export function publicationCountsForPath(
	state: LSPClientState,
	normalizedPath: string,
): { sent: number; published: number } {
	const lastSent = state.documentVersions.get(normalizedPath);
	return {
		sent:
			(lastSent === undefined ? 0 : lastSent + 1) +
			(state.expectedPublicationsBeyondSends?.get(normalizedPath) ?? 0),
		published: state.publicationStoreCountsByPath?.get(normalizedPath) ?? 0,
	};
}

/** #6041: see {@link LSPClientState.answerableSends}. */
export interface AnswerableSends {
	/** Content hashes of the path's sends since its backlog was last 0: the
	 *  sends a version-less publication may still answer. */
	readonly hashes: Set<string>;
	/** When the path's latest send went out. */
	lastSentAt: number;
	/** Owed answers presumed never to come: they were owed when a send
	 *  followed a quiet gap longer than the late-auxiliary re-arm TTL. */
	presumedLost: number;
	/** The last publication stored was version-less while `hashes` held more
	 *  than one hash. Kept across a cache clear: it then guards nothing a push
	 *  store does not reset first. */
	unattributed: boolean;
}

/** #6041: what a touch reads from {@link answerBacklogForPath}. */
export interface AnswerBacklog {
	/** Sends still owed an answer: `sent - published`, where a reported scan
	 *  failure counts as published, less the sends presumed lost. */
	owedSends: number;
	/** The stored publication may answer a send of other bytes than the last
	 *  one sent, so it is no answer for them. */
	unattributed: boolean;
}

function owedSendsForPath(
	state: LSPClientState,
	normalizedPath: string,
	excludingLatest = 0,
): number {
	const { sent, published } = publicationCountsForPath(state, normalizedPath);
	const owed = Math.max(0, sent - published - excludingLatest);
	const presumedLost = state.answerableSends?.get(normalizedPath)?.presumedLost;
	return owed - Math.min(presumedLost ?? 0, owed);
}

/**
 * #6041: record a send a version-less publication may answer, once it left and
 * is counted in `sent`. The hashes start over when nothing was owed before it:
 * every earlier send was answered or reported failed. Opengrep reports a scan
 * it lost (`noteScanReplyFailure`), so that is exact for it. A loss nobody
 * reports would keep the hashes for good; as a fallback, a send after a quiet
 * gap longer than the late-auxiliary re-arm TTL presumes what is owed lost.
 */
function noteAnswerableSend(
	state: LSPClientState,
	normalizedPath: string,
	hash: string,
): void {
	const byPath = state.answerableSends;
	if (!byPath) return;
	const now = Date.now();
	let answerable = byPath.get(normalizedPath);
	if (!answerable) {
		answerable = {
			hashes: new Set(),
			lastSentAt: now,
			presumedLost: 0,
			unattributed: false,
		};
		byPath.set(normalizedPath, answerable);
	}
	// A presumed-lost send that answered after all leaves no credit behind.
	const { sent, published } = publicationCountsForPath(state, normalizedPath);
	answerable.presumedLost = Math.min(
		answerable.presumedLost,
		Math.max(0, sent - published - 1),
	);
	const owedBefore = owedSendsForPath(state, normalizedPath, 1);
	const quietGap = now - answerable.lastSentAt > readLateAuxRearmTtlMs();
	if (owedBefore > 0 && quietGap) answerable.presumedLost += owedBefore;
	if (owedBefore === 0 || quietGap) answerable.hashes.clear();
	answerable.hashes.add(hash);
	answerable.lastSentAt = now;
}

/**
 * #6041: a version-less publication names no send, and opengrep answers
 * concurrent scans out of order, so a stored one is the answer for the last
 * bytes sent only when every send it may answer carried those bytes. Decided
 * when it is stored, against the sends recorded then, and held until the next
 * push store.
 */
function noteStoredPublication(
	state: LSPClientState,
	normalizedPath: string,
	versionless: boolean,
): void {
	const stored = state.pushDiagnostics.get(normalizedPath);
	noteAnsweredUnder(state, stored, state.serverStatus?.revision);
	const answerable = state.answerableSends?.get(normalizedPath);
	if (!answerable) return;
	answerable.unattributed = versionless && answerable.hashes.size > 1;
}

function answerBacklogForPath(
	state: LSPClientState,
	normalizedPath: string,
): AnswerBacklog {
	return {
		owedSends: owedSendsForPath(state, normalizedPath),
		unattributed:
			state.answerableSends?.get(normalizedPath)?.unattributed === true,
	};
}

/**
 * #6041: opengrep sends `telemetry/event` when a reply raised. For
 * `Scan_helpers.scan_file` that is a scan that will never publish: the file
 * was rewritten while it ran (opengrep 1.30.0, measured: every send it never
 * answered had exactly one such report). The report names no file, so it
 * counts as the answer of the one path that owes one; with none or several
 * owing it counts for none. Any other shape is not this report.
 */
function noteScanReplyFailure(state: LSPClientState, params: unknown): void {
	const { message, stack } = (params ?? {}) as {
		message?: unknown;
		stack?: unknown;
	};
	if (
		message !== "Error resolving reply" ||
		typeof stack !== "string" ||
		!stack.includes("Scan_helpers.scan_file.get_diagnostics")
	)
		return;
	const owing = new Set<string>();
	for (const normalizedPath of [
		...state.documentVersions.keys(),
		...(state.expectedPublicationsBeyondSends?.keys() ?? []),
	])
		if (owedSendsForPath(state, normalizedPath) > 0) owing.add(normalizedPath);
	const [only] = owing;
	if (owing.size === 1 && only !== undefined) {
		countPublication(state, only);
		return;
	}
	incrementDegradationCount({
		kind: "lsp-scan-failure-unattributed",
		subject: state.serverId,
		reason: `a scan reported failed while ${String(owing.size)} paths owed an answer; counted for none`,
	});
}

/** #1531: the global counter's value when diagnostics were last stored for
 * `normalizedPath`, or 0 when nothing is stored. 0 is a safe floor because the
 * counter starts at 0 and only ever increases, so any later publication for the
 * path compares greater than a baseline read while it was absent. #6073: 0 too
 * for an empty answer that no longer stands. */
export function diagnosticsVersionForPath(
	state: LSPClientState,
	normalizedPath: string,
): number {
	if (!storedAnswerStands(state, normalizedPath)) return 0;
	return state.diagnosticsVersionsByPath?.get(normalizedPath) ?? 0;
}

/**
 * #5040: when the diagnostics this client holds for `normalizedPath` were last
 * stored — the later of the push and pull stamps, i.e. exactly the `ts`
 * `getAllDiagnostics()` reports for the path, without building that map. The
 * one owner of the per-file publish stamp: `getAllDiagnostics` and
 * `pruneDiagnostics` read it too, so a new reader never re-derives the
 * max-of-two-maps rule. `undefined` when nothing is tracked for the path.
 */
export function diagnosticsPublishedAtForPath(
	state: LSPClientState,
	normalizedPath: string,
): number | undefined {
	const ts = Math.max(
		state.pushDiagnosticTimestamps?.get(normalizedPath) ?? 0,
		state.documentPullDiagnosticTimestamps?.get(normalizedPath) ?? 0,
	);
	return ts > 0 ? ts : undefined;
}

/**
 * #4782: emitted on `diagnosticEmitter` when a receipt leaves the quiet
 * window WITHOUT being stored, so a diagnostics wait that deferred to it
 * decides again (the timer's two unstored exits). A clear that cancels the
 * timer emits nothing: it removed the stored answer too, so a waiting wait has
 * nothing to settle on and keeps waiting (#4785 F4). Never `"diagnostics"`: nothing new was stored, and a wait
 * that read it as a store would settle on an empty cache.
 */
const PENDING_RECEIPT_DROPPED = "pending-receipt-dropped";

/** #6073: emitted on `diagnosticEmitter` when a dynamic registration turns a
 * push-only server into a pull server. A wait armed before it may wait for a
 * publish that never comes: csharp-ls 0.22 to 0.28 registers its pull 20 to
 * 50 ms after `initialize` and publishes nothing. */
const PULL_REGISTERED = "pull-registered";

/**
 * #5487: emitted on `diagnosticEmitter` when the readiness the server announced
 * (`experimental/serverStatus`) changes, and when the connection is disposed, so
 * a pull gated on quiescence ({@link pullDiagnosticsWhenReady}) decides again.
 */
const SERVER_STATUS_CHANGED = "server-status-changed";
/** Bound on a server's failed-load message kept on the client and echoed. */
const SERVER_STATUS_MESSAGE_MAX_CHARS = 200;

/** #5131: see {@link LSPClientState.ownNoticeEchoes}. */
export interface OwnNoticeEcho {
	readonly uri: string;
	/** The sent version the notice and the publishes are judged at. */
	readonly sentVersion: number;
	flushed: boolean;
	sawNonEmpty: boolean;
}

/**
 * #5131: the open queued a watched-files notice for `uri`; remember it so the
 * echo can be told from an answer once the queue sends it.
 */
function noteOwnNoticeQueued(
	state: LSPClientState,
	normalizedPath: string,
	uri: string,
	sentVersion: number,
): void {
	(state.ownNoticeEchoes ??= new Map()).set(normalizedPath, {
		uri,
		sentVersion,
		flushed: false,
		sawNonEmpty: false,
	});
}

/**
 * #5131: the watch queue sent `changes`. An entry survives only as the sole
 * document of its own batch; an already-sent entry never survives a later
 * flush, which may carry the news a server's clear answers (#4320: a sibling's
 * Created clears an importer's cached miss).
 */
function noteOwnNoticeFlushed(
	state: LSPClientState,
	changes: ReadonlyArray<{ uri: string }>,
): void {
	const echoes = state.ownNoticeEchoes;
	if (!echoes) return;
	for (const [normalizedPath, echo] of echoes) {
		if (!echo.flushed && changes.length === 1 && changes[0]?.uri === echo.uri)
			echo.flushed = true;
		else echoes.delete(normalizedPath);
	}
}

/**
 * #5131: an EMPTY version-less publish for a document whose own notice was
 * sent alone, after a non-empty one for the same version, is the server
 * recompiling from disk on that notice (groovy-language-server: the notice
 * resets its change tracker, the recompile skips the file, and the clear
 * erases the `unable to resolve class` it published 5 ms earlier). It cannot
 * say it is about newer bytes, so it does not downgrade the earlier answer.
 * Holds one publish: the entry is spent, so a later clear (a dependency that
 * resolved) is an answer again. Versioned servers stamp what a publish is
 * about and are not judged here.
 */
function holdEmptyEchoOfOwnNotice(
	state: LSPClientState,
	normalizedPath: string,
	diagnosticCount: number,
	docVersion: number | undefined,
): boolean {
	const echo = state.ownNoticeEchoes?.get(normalizedPath);
	if (
		!echo ||
		docVersion !== undefined ||
		echo.sentVersion !== state.documentVersions.get(normalizedPath)
	)
		return false;
	if (diagnosticCount > 0) {
		echo.sawNonEmpty = true;
		return false;
	}
	if (!echo.flushed || !echo.sawNonEmpty) return false;
	state.ownNoticeEchoes?.delete(normalizedPath);
	countPublication(state, normalizedPath);
	incrementDegradationCount({
		kind: "lsp-watched-echo-held",
		subject: state.serverId,
		reason:
			"an empty version-less publish followed the client's own watched-files notice for a document the server had already reported on",
	});
	return true;
}

/**
 * Drop what the PULL path owns for a path: its findings (per source and the
 * union), their timestamps, every source's `resultId` basis, the cached
 * workspace-pull entry, and invalidate any pull still in flight. Push state is
 * not touched: the publish path alone writes it, and a server does not
 * re-publish what it already told us (#6012).
 *
 * Shared by the resync clear below and by the `workspace/diagnostic/refresh`
 * handler, which says "your pull results may be stale" and nothing about what
 * the server published.
 */
function invalidatePullStateForPath(
	state: LSPClientState,
	normalizedPath: string,
): void {
	state.documentPullRequestedPaths?.delete(normalizedPath);
	state.documentPullDiagnostics?.delete(normalizedPath);
	state.documentPullDiagnosticTimestamps?.delete(normalizedPath);
	// #1104: a resync invalidates any `unchanged`-report basis too — the next
	// pull must not inherit a resultId/contentHash computed against the
	// content this resync just replaced.
	// #1667: every SOURCE's basis, not just the bare one - a multi-source server
	// holds one resultId per identifier, and leaving even one behind lets the
	// next pull inherit against content this resync replaced.
	for (const key of pullSourceKeysForPath(state, normalizedPath)) {
		state.pullResultIds?.delete(key);
	}
	// The generation bump invalidates in-flight work even without a newer
	// request. The sequence check separately rejects overlapping pulls.
	state.documentPullDiagnosticsBySource?.delete(normalizedPath);
	// #1667: invalidate any pull still in flight for this path. The fan-out lets
	// losing pulls run to completion so their findings still reach the cache;
	// without this bump one of them could resurrect what this resync cleared.
	bumpPullGeneration(state, normalizedPath);
	state.workspacePullResultCache?.delete(normalizedPath);
}

/** Exported for tests: the quiet-window timer cancel on clear/resync is the
 * headline #1412 safety property (a stale versionless publication must never
 * land after the document content changed). */
export function clearDiagnosticsForPath(
	state: LSPClientState,
	normalizedPath: string,
): void {
	// SAFETY: same pre-split field names as `getMergedDiagnosticsForPath`.
	// Clearing must cover the legacy maps too, or a state that still carries
	// them replays a stale diagnostic after the clear. Both are declared
	// OPTIONAL, so every use below is `?.`-guarded on a state that lacks them.
	const legacy = state as unknown as {
		diagnostics?: Map<string, LSPDiagnostic[]>;
		diagnosticTimestamps?: Map<string, number>;
	};
	state.pushDiagnostics?.delete(normalizedPath);
	const pending = state.pendingDiagnostics?.get(normalizedPath);
	if (pending) {
		clearTimeout(pending.timer);
		// #3482: the scan answered; its receipt is dropped with the cache it
		// would have filled, so it still counts toward the backlog.
		countPublication(state, normalizedPath);
	}
	state.pendingDiagnostics?.delete(normalizedPath);
	state.pushDiagnosticTimestamps?.delete(normalizedPath);
	state.diagnosticDocVersions?.delete(normalizedPath);
	// #4786: the finding this phase stamp stood for is gone with the cache.
	state.nonEmptyAnswerPhases?.delete(normalizedPath);
	state.ownNoticeEchoes?.delete(normalizedPath);
	// #1095: a cleared path must never serve a stale content binding alongside a
	// later publish — drop it with the diagnostics it described. (The last-sent
	// `documentContentHashes` record is intentionally retained: it describes what
	// we sent, which the NEXT publish for that version still needs to bind to.)
	state.diagnosticBindings?.delete(normalizedPath);
	// #1531: the per-path publication stamp describes diagnostics that no longer
	// exist — drop it with them. Safe because the stamps hold the GLOBAL counter's
	// value: a baseline captured before this clear still compares less than any
	// later publication for the path, so dropping the entry cannot manufacture a
	// missed answer.
	state.diagnosticsVersionsByPath?.delete(normalizedPath);
	state.analyzedVersions?.delete(normalizedPath);
	invalidatePullStateForPath(state, normalizedPath);
	legacy.diagnostics?.delete(normalizedPath);
	legacy.diagnosticTimestamps?.delete(normalizedPath);
}

/**
 * #1639: `durationMs` measures the PULL SETTLE ITSELF — the caller passes how
 * long `clientRequestPullDiagnostics` (plus any retries) took to resolve
 * `found`/`clean` — never time-since-didOpen. Document age is a genuinely
 * useful signal but a DIFFERENT one; it stays under its own honest name in
 * `metadata.elapsedSinceDidOpenMs`, exactly like the push-path `logSequence`
 * above already does. Before this fix the top-level field carried the same
 * age value pull requests use for retry-budget bookkeeping, so a session's
 * latency percentiles for this phase read multi-second document lifetimes as
 * millisecond operation costs (147/239 records read >60s "durations" for
 * settles that took milliseconds).
 *
 * `version` reads the real tracked version from `diagnosticsVersionsByPath`
 * (bumped by `bumpDiagnosticsVersion` right after this pull's diagnostics
 * were stored — see the `documentPullDiagnostics.set` call above it) instead
 * of a hardcoded `null`, which made every pull settle look "unbound" to
 * staleness forensics even though this codebase already tracks a real
 * version for the path. Falls back to the explicit `"pull-unversioned"`
 * marker only when nothing has been stored yet, so "no data" is never
 * confused with "confirmed no version" (`null`).
 *
 * `pullSettleSource` distinguishes the two legitimate call paths that can
 * both settle a pull for the same file close together: a real
 * content-collecting touch ("pull") and `ensureWarmForSweep`'s warm-up-only
 * touch ("pull-warmup"), which runs a real round trip purely to prove the
 * server answers before the sweep's real touch immediately follows it.
 * Before this fix both logged identically as settleSource "pull", so a
 * session with warm-up sweeps double-counted: 239 records against 145
 * touches, with same-file pairs ~60ms apart and near-identical document
 * ages — the warm-up settle and the real touch's settle for the same file.
 */
function logTypeScriptPullSettle(
	state: LSPClientState,
	normalizedPath: string,
	durationMs: number,
	pullSettleSource: "pull" | "pull-warmup",
): void {
	if (state.serverId !== "typescript") return;
	const diagnostics = state.documentPullDiagnostics.get(normalizedPath) ?? [];
	const elapsedSinceDidOpenMs = Math.max(
		0,
		Date.now() - (state.documentOpenedAt.get(normalizedPath) ?? Date.now()),
	);
	const diagnosticCodes = [
		...new Set(
			diagnostics
				.map((diagnostic) => diagnostic.code)
				.filter((code): code is string | number => code !== undefined)
				.map(String),
		),
	].slice(0, 8);
	const trackedVersion = state.diagnosticsVersionsByPath?.get(normalizedPath);
	logLatency({
		type: "phase",
		phase: "lsp_typescript_diagnostic_sequence",
		filePath: normalizedPath,
		durationMs,
		metadata: {
			serverId: state.serverId,
			outcome: "settled",
			launchVariant: state.launchVariant ?? "unknown",
			publicationIndex:
				state.diagnosticPublicationCounts.get(normalizedPath) ?? 0,
			version: trackedVersion ?? "pull-unversioned",
			diagnosticCount: diagnostics.length,
			diagnosticCodes,
			elapsedSinceDidOpenMs,
			settledReturn: true,
			settleSource: pullSettleSource,
		},
	});
}

/**
 * #1095: fingerprint the EXACT didOpen/didChange payload text at SEND time and
 * tag it with the document version it was sent as, so a later
 * `publishDiagnostics` echoing that version can bind its diagnostics to the
 * content they were computed against. Runs on in-memory content — never a disk
 * read on the notification path (I1). Bounded by the same file-size gates the
 * caller already applies to the content it hands us.
 */
function recordSentContent(
	state: LSPClientState,
	normalizedPath: string,
	version: number,
	content: string,
	coalescedCount = 0,
	/**
	 * #2066: the caller's #1095 fingerprint of these exact bytes, when it already
	 * computed one (the LSP service fingerprints every touch before notifying).
	 * It is the same sha256 over the same raw string, so binding it here is what
	 * the walk below would produce — the walk is simply not paid twice.
	 */
	contentHash?: string,
): void {
	const scan = scanDocumentContent(content);
	const previous = state.documentContentHashes.get(normalizedPath);
	const hash = contentHash ?? hashDiagnosticContent(content);
	// #6041: the send left, so its answer may land, recorded or not below.
	noteAnswerableSend(state, normalizedPath, hash);
	if (previous && previous.version > version) {
		incrementDegradationCount({
			kind: "lsp-document-send-order",
			subject: `${state.serverId}:${normalizedPath}`,
			reason: `recorded version ${version} after newer version ${previous.version}`,
		});
		return;
	}
	if (previous?.text !== undefined) {
		state.incrementalTextRetainedEntries = Math.max(
			0,
			(state.incrementalTextRetainedEntries ?? 1) - 1,
		);
		state.incrementalTextRetainedBytes = Math.max(
			0,
			(state.incrementalTextRetainedBytes ?? previous.text.length * 2) -
				previous.text.length * 2,
		);
		// #2065 fix round 1 F5: the path is about to be rewritten below (and
		// possibly re-marked text-bearing) — drop the stale membership first so
		// the reinsert further down lands at the END of the recency order
		// instead of leaving a duplicate-free but stale position.
		state.incrementalTextBearingPaths?.delete(normalizedPath);
	}
	// #2065 fix round 1 F5: eviction recency now lives in
	// `incrementalTextBearingPaths` (above/below), not this map's own
	// insertion order — no remaining reader iterates `documentContentHashes`
	// for order (every other site below is a keyed `.get`/`.delete`). The
	// reinsert is kept anyway so a log or future debug dump that DOES walk
	// this map in insertion order still reads "most recently sent last",
	// matching the aux set it mirrors, rather than a stale mixed order.
	state.documentContentHashes.delete(normalizedPath);
	state.documentContentHashes.set(normalizedPath, {
		version,
		hash,
		savedHash: previous?.savedHash,
		// #6222 r6 (N7): a re-send of the same bytes still owes their held save.
		heldSave: previous?.hash === hash ? previous.heldSave : undefined,
		changedAtMs: previous?.hash === hash ? previous.changedAtMs : Date.now(),
		openedAtMs: previous?.openedAtMs ?? Date.now(),
		openedHash: previous === undefined ? hash : previous.openedHash,
		// #1669: retain the full text only for Incremental — the sole reader
		// (`buildContentChanges`) needs it to compute the NEXT change against
		// what the server last saw; Full/None never read this field.
		// #2066: `lastLine` is that reader's answer, already computed by the
		// scan above — it rides along with the text it describes.
		...(state.syncKind === TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL && {
			text: content,
			lastLine: scan.lastLine,
		}),
	});
	if (state.syncKind === TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL) {
		state.incrementalTextRetainedEntries =
			(state.incrementalTextRetainedEntries ?? 0) + 1;
		state.incrementalTextRetainedBytes =
			(state.incrementalTextRetainedBytes ?? 0) + content.length * 2;
		// #2065 fix round 1 F5: track membership in the same insertion (=
		// recency) order as `documentContentHashes` itself, so eviction below
		// never needs to spread and scan the full content-binding map —
		// including paths whose text was already stripped — just to find the
		// oldest text-bearing one.
		if (!state.incrementalTextBearingPaths) {
			state.incrementalTextBearingPaths = new Set();
		}
		state.incrementalTextBearingPaths.add(normalizedPath);
		while (
			(state.incrementalTextRetainedEntries ?? 0) >
				MAX_INCREMENTAL_TEXT_RETAINED_ENTRIES ||
			(state.incrementalTextRetainedBytes ?? 0) >
				MAX_INCREMENTAL_TEXT_RETAINED_BYTES
		) {
			const oldestPath = state.incrementalTextBearingPaths
				?.values()
				.next().value;
			if (oldestPath === undefined) break;
			const binding = state.documentContentHashes.get(oldestPath);
			state.incrementalTextBearingPaths.delete(oldestPath);
			if (!binding || binding.text === undefined) continue;
			// #2066: `lastLine` is dropped here with the text it describes. The
			// #1095 version/hash binding is what must survive the strip, and with
			// it the save evidence (#4532 round 8 N1, shape 55): a landed save is
			// not part of the payload, so a rebuild without `savedHash` made the
			// next saved touch of the same bytes send a second didSave.
			// #6218 (verify r2 N1): `changeUnanswered` and `heldSave` are the held-save
			// record, not payload; a rebuild without them lost the held save or
			// let the next save overtake the change still in flight.
			state.documentContentHashes.set(oldestPath, {
				version: binding.version,
				hash: binding.hash,
				savedHash: binding.savedHash,
				changedAtMs: binding.changedAtMs,
				openedAtMs: binding.openedAtMs,
				openedHash: binding.openedHash,
				changeUnanswered: binding.changeUnanswered,
				heldSave: binding.heldSave,
			});
			state.incrementalTextRetainedEntries = Math.max(
				0,
				(state.incrementalTextRetainedEntries ?? 1) - 1,
			);
			state.incrementalTextRetainedBytes = Math.max(
				0,
				(state.incrementalTextRetainedBytes ?? 0) - binding.text.length * 2,
			);
		}
	}
	// #1641 criterion 3: the in-memory document's version + content length AT
	// SEND TIME, so a later "diagnostic cited a line past current disk EOF"
	// record (`diagnostic_past_eof`, clients/diagnostic-line-freshness.ts) can be
	// paired with the send that produced the divergent in-memory document —
	// today only the symptom (the stale citation) is observable; this is the
	// cause side of the same timeline.
	//
	// Review round F4/F1: `contentLineCount` MUST use the same LSP-addressable
	// convention as the gate itself (newline count + 1 — a trailing `\n` adds
	// one more, empty, addressable line; an empty document is still 1 line),
	// or the two records disagree by one at exactly the boundary this counter
	// exists to help debug. #2066: the count comes from `scanDocumentContent`
	// above, which folded this loop into the walk `buildContentChanges` was
	// already paying for; the LF-only convention is unchanged.
	logLatency({
		type: "phase",
		phase: "lsp_document_send",
		filePath: normalizedPath,
		durationMs: 0,
		metadata: {
			version,
			contentLength: content.length,
			contentLineCount: scan.lfNewlineCount + 1,
			...(coalescedCount > 0 && { coalescedCount }),
		},
	});
}

/**
 * #1669: the `contentChanges` array for a `textDocument/didChange` notification.
 *
 * Full/None (or unrecognized/absent) sync kind: unchanged — a single
 * whole-document `{ text }` event, the shape pi-lens has always sent.
 *
 * Incremental: a server registering Incremental-only expects every change
 * event to carry a `range`; a shapeless whole-document event is out of spec
 * for it. Rather than hand-roll a real diff, send the SAFEST incremental
 * representation of a full update — one ranged edit spanning the entire
 * PREVIOUS document (start of file to its last character), replacing it with
 * the entire new content. That is spec-valid for any Incremental server and
 * semantically identical to the Full-sync event it replaces.
 *
 * The previous document's end position is computed from the text
 * `recordSentContent` retained for THIS path the last time content was sent
 * (reusing that seam rather than a second parallel content store — see its
 * doc comment). No prior text on record (first change since Incremental was
 * negotiated, or the path was never sent before) falls back to the
 * whole-document shape — still spec-valid, and self-heals once the next
 * change has a retained previous text to diff against.
 */
function buildContentChanges(
	state: LSPClientState,
	normalizedPath: string,
	content: string,
): Array<{
	range?: {
		start: { line: number; character: number };
		end: { line: number; character: number };
	};
	text: string;
}> {
	if (state.syncKind !== TEXT_DOCUMENT_SYNC_KIND_INCREMENTAL) {
		return [{ text: content }];
	}
	const previous = state.documentContentHashes.get(normalizedPath);
	if (previous?.text === undefined) {
		return [{ text: content }];
	}
	const previousText = previous.text;
	// #2066: `recordSentContent` scanned this exact text when it sent it, so
	// read where it left the last line instead of walking (and splitting) the
	// document a second time. An entry carrying text without that position was
	// written by something else — resolve it through the SAME scanner, never a
	// second convention that can drift from it.
	const lastLine =
		previous.lastLine ?? scanDocumentContent(previousText).lastLine;
	const lastLineText = previousText.slice(lastLine.start);
	return [
		{
			range: {
				start: { line: 0, character: 0 },
				end: {
					line: lastLine.index,
					character: convertCharacterOffset(
						state.positionEncoding,
						lastLineText,
						lastLineText.length,
					),
				},
			},
			text: content,
		},
	];
}

// Methods that can be registered dynamically and map to operationSupport keys
const DYNAMIC_OPERATION_METHOD_MAP: Record<string, keyof LSPOperationSupport> =
	{
		"textDocument/definition": "definition",
		"textDocument/typeDefinition": "typeDefinition",
		"textDocument/declaration": "declaration",
		"textDocument/references": "references",
		"textDocument/hover": "hover",
		"textDocument/signatureHelp": "signatureHelp",
		"textDocument/documentSymbol": "documentSymbol",
		"workspace/symbol": "workspaceSymbol",
		"textDocument/codeAction": "codeAction",
		"textDocument/rename": "rename",
		"textDocument/implementation": "implementation",
		"textDocument/prepareCallHierarchy": "callHierarchy",
	};

export function applyDynamicCapabilities(state: LSPClientState): void {
	const registrations = [...state.dynamicRegistrations.values()];
	const registeredMethods = new Set(registrations.map((r) => r.method));

	const hasDynamicPull =
		registeredMethods.has("textDocument/diagnostic") ||
		registeredMethods.has("workspace/diagnostic");

	if (hasDynamicPull) {
		const wasPull = state.workspaceDiagnosticsSupport.mode === "pull";
		state.workspaceDiagnosticsSupport = {
			advertised: true,
			mode: "pull",
			// #1667: workspace-pull support is what the REGISTRATION declares. The
			// spec registers workspace pull as `registerOptions.workspaceDiagnostics`
			// on a `textDocument/diagnostic` registration - `workspace/diagnostic` is
			// not itself a registrable method - so reading the method name alone
			// missed every conforming server and this client never issued a
			// workspace pull for one. The method-name check stays as a fallback for
			// servers that register it as a method anyway.
			workspaceDiagnostics:
				registrations.some((r) => r.workspaceDiagnostics === true) ||
				registeredMethods.has("workspace/diagnostic"),
			diagnosticProviderKind: "dynamic",
		};
		if (!wasPull) state.diagnosticEmitter.emit(PULL_REGISTERED);
	} else if (
		state.staticDiagnosticsMode === "push-only" &&
		state.workspaceDiagnosticsSupport.diagnosticProviderKind === "dynamic"
	) {
		// Was only dynamically registered, now unregistered — revert to push-only
		state.workspaceDiagnosticsSupport = {
			advertised: false,
			mode: "push-only",
			workspaceDiagnostics: false,
			diagnosticProviderKind: "none",
		};
	}

	for (const [method, key] of Object.entries(DYNAMIC_OPERATION_METHOD_MAP)) {
		if (registeredMethods.has(method)) {
			state.operationSupport[key] = true;
		}
	}
}

/**
 * Resolve a `workspace/configuration` request item's `section` (a dot-path,
 * e.g. "scan.jobs") against the server's `initializationOptions` blob.
 * - No section (undefined/empty) → the whole blob, per spec ("if a scope
 *   isn't asked for" the client returns the full settings for that scope).
 * - An unresolvable path → an EMPTY settings object, never the whole blob — a
 *   server asking for a section it doesn't get must not silently receive
 *   unrelated config.
 *
 * #3217: that second case used to answer `null`, and a server that reads the
 * answer without a null guard loses its diagnostics or dies outright. Both
 * shapes are live in the nightly LSP fixture set:
 *   - vscode-css-language-server hands the answer to
 *     `new LintConfigurationSettings(settings && settings.lint)` whose
 *     `constructor(conf = {})` default only fires for `undefined`, then throws
 *     `Cannot read properties of null (reading 'validProperties')` INSIDE its
 *     own diagnostics computation and answers the pull with an empty report —
 *     visible to a client only as a `window/logMessage`. Every `.css`/`.scss`/
 *     `.less`/`.sass` file was silently undiagnosed, which is why the #2780
 *     clean gate read "0 diagnostic(s)" for css on every nightly since it
 *     landed.
 *   - @prisma/language-server reads `settings.enableDiagnostics` in
 *     `validateTextDocument` with no guard and the whole SERVER PROCESS exits
 *     on the uncaught `TypeError`.
 * `{}` is what a client with no value for that section actually means ("no
 * settings here"), it is already what this function answers for an item with
 * no section at all against an absent blob, and it leaves the "never the whole
 * blob" invariant #983 added untouched.
 * Exported for the #983 regression test.
 */
export type ConfigurationSection =
	| Record<string, unknown>
	| unknown[]
	| string
	| number
	| boolean
	| null;

export function resolveConfigurationSection(
	initialization: Record<string, unknown> | undefined,
	section: string | undefined,
): ConfigurationSection {
	if (!initialization) return {};
	if (!section) return initialization;
	let cur: unknown = initialization;
	for (const part of section.split(".")) {
		if (typeof cur !== "object" || cur === null || !Object.hasOwn(cur, part)) {
			return {};
		}
		cur = (cur as Record<string, unknown>)[part];
	}
	return cur as ConfigurationSection;
}

// Exported (only) so tests can invoke the publishDiagnostics notification
// handler directly against a mock LSPClientState/connection without spawning
// a real language server. Not part of the public client API surface.
/**
 * #4764: the distinct `window/showMessage` texts one client records before it
 * stops logging new ones. Eight is the bound on a server that narrates every
 * file it indexes; the overflow is counted in the ledger, never dropped
 * silently (catalog shape 10).
 */
export const MAX_TRACKED_SERVER_MESSAGES = 8;

/**
 * #4764: does this `window/showMessage` text report that the SERVER's own
 * config or rules could not be loaded? Written order-free because servers word
 * it both ways (opengrep: "Fatal error: Failed to download config from …"; a
 * sibling may say "config file failed to load"). Requires a failure word, a
 * load/download verb, and a config/rules noun, so incidental `showMessage`
 * traffic (a version notice, a missing optional tool) does not qualify.
 */
export function isConfigLoadFailureMessage(message: string): boolean {
	return (
		/\b(?:fail|failed|fails|failure|unable|could not|error)\b/i.test(message) &&
		/\b(?:download|load|fetch|resolve|read|parse)\b/i.test(message) &&
		/\b(?:config|configuration|rules?|ruleset)\b/i.test(message)
	);
}

/**
 * #4764: record one client's `window/showMessage` traffic, bounded.
 *
 * - One ledger entry per distinct message per SESSION (the identity carries a
 *   digest of the text), counted when the same text repeats.
 * - At most {@link MAX_TRACKED_SERVER_MESSAGES} distinct texts are tracked per
 *   client, plus one slot only a config failure may take, so the first one is
 *   always recorded; past that, only one overflow counter grows.
 * - An ERROR-level message reporting a failed config/rule load marks an
 *   AUXILIARY client's {@link LSPClientState.configLoadFailure}: from then on
 *   its empty publications are not evidence of a clean scan
 *   ({@link auxiliaryEmptyIsNotEvidence}), and any empty answer already
 *   stored is retracted, because it came from the same rule-less server. The
 *   state is not a record, so the cap never decides it: a distinct failure
 *   after a refresh gates again even when its text is only counted.
 *   A language-role server is recorded but never gated: its config message can
 *   name one optional feature while its analysis still answers, and blinding
 *   it would turn every clean file into a permanent unconfirmed one.
 */
export function noteServerShowMessage(
	state: LSPClientState,
	params: { type?: number; message?: string } | undefined,
): void {
	const raw = typeof params?.message === "string" ? params.message.trim() : "";
	if (!raw) return;
	const text = truncateForLedger(raw.replace(/\s+/g, " "));
	const type = typeof params?.type === "number" ? params.type : 4;
	const digest = hashDiagnosticContent(raw).slice(0, 12);
	const isConfigFailure = type === 1 && isConfigLoadFailureMessage(raw);
	let retractedPaths = 0;
	if (
		isConfigFailure &&
		state.configLoadFailure === undefined &&
		isAuxiliary({ role: state.serverRole })
	) {
		state.configLoadFailure = { message: text, atMs: Date.now() };
		retractedPaths = retractUnscannedEmptyPublications(state);
	}
	const messages = (state.serverMessages ??= new Map<string, number>());
	const known = messages.has(digest);
	// One slot past the cap is reserved for a config failure: the first one names
	// why this server's scans stopped reading clean, and a server that narrated
	// eight earlier lines must not push it out. Only a config failure may take
	// the slot, so no refresh/error loop grows the map past MAX + 1.
	const cap = MAX_TRACKED_SERVER_MESSAGES + (isConfigFailure ? 1 : 0);
	if (!known && messages.size >= cap) {
		incrementDegradationCount({
			kind: "lsp-server-message",
			subject: `${state.serverId}:showMessage-cap`,
			reason: `${type}: distinct showMessage texts reached ${MAX_TRACKED_SERVER_MESSAGES}; later ones are counted, not recorded`,
		});
		return;
	}
	messages.set(digest, (messages.get(digest) ?? 0) + 1);
	emitBounded(
		"lsp_server_message",
		`${state.serverId}:message:${digest}`,
		{
			filePath: state.root,
			durationMs: 0,
			metadata: {
				serverId: state.serverId,
				messageType: type,
				message: text,
				...(isConfigFailure && { configLoadFailure: true }),
				...(retractedPaths > 0 && { retractedPaths }),
			},
		},
		{
			ledgerKind: isConfigFailure
				? "lsp-server-config-load-failed"
				: "lsp-server-message",
			reason: text,
			risingEdgePer: "identity",
		},
	);
}

/**
 * #4786: the phase an answer for `filePath` belongs to: the server's rules
 * generation (`semgrep/rulesRefreshed` count) and the document version of the
 * client's last send of the path (-1 while it has none). Neither moves back
 * while a stamp for the path exists: the generation only grows, and the
 * version only grows within one open lifetime (a resync's close and reopen
 * carries it forward, #1095). A lifetime ends at didClose, whose
 * `clearDiagnosticsForPath` drops the stamp, and a fresh open clears it again,
 * so the version's restart at 0 never meets an old stamp. Not
 * `publicationCountsForPath(...).sent`: its save-rescan term is a balance
 * that `giveBackSaveRescan` decrements (#4790 review F1).
 */
function answerPhase(state: LSPClientState, filePath: string): string {
	return `${state.rulesGeneration ?? 0}:${state.documentVersions.get(filePath) ?? -1}`;
}

/**
 * An EMPTY publication from an auxiliary that is not evidence of a clean scan,
 * so it is refused: counted as the answer its send was owed, never stored.
 * Two reasons, checked at receipt and again at debounce-store time:
 *
 * - #4764: the auxiliary's own config failed, so it cannot evaluate the
 *   documents it is sent. A non-empty publication still flows: a broken rule
 *   download does not erase findings the server did produce.
 * - #4786: an UNVERSIONED empty that lands in the same phase
 *   ({@link answerPhase}) as the path's stored or pending non-empty answer.
 *   Within one rule set and one send the scanner's input is fixed, so a
 *   finding then an empty are not two scans of it: opengrep's open-documents
 *   scan publishes `[]` for every file it ever scanned and did not target this
 *   time (opengrep@acf67b4 `Scan_helpers.scan_something`). A new send or a
 *   rules refresh starts a new phase, where an empty clears as before. A
 *   versioned publication is ordered by its version and never reaches this
 *   reason; a language server never does either (last write wins).
 */
function auxiliaryEmptyIsNotEvidence(
	state: LSPClientState,
	filePath: string,
	docVersion: number | undefined,
): boolean {
	const failure = state.configLoadFailure;
	if (failure === undefined) {
		if (docVersion !== undefined) return false;
		// Only an auxiliary is stamped, and a stamp leaves with the path's
		// diagnostics (`clearDiagnosticsForPath`). Every later receipt in its
		// phase is non-empty or refused here, so a matching stamp means the
		// stored or pending answer is that phase's finding.
		const phase = answerPhase(state, filePath);
		if (state.nonEmptyAnswerPhases?.get(filePath) !== phase) return false;
		countPublication(state, filePath);
		emitBounded(
			"lsp_publish_dropped_empty_after_finding",
			// Keyed per server and path, never per phase: a phase moves with every
			// edit, so a phase key would add one tally per edit for the session
			// (#4790 review F2, shape 46). The phase rides as a field.
			`${state.serverId}:empty-after-finding:${filePath}`,
			{
				filePath,
				durationMs: 0,
				metadata: { serverId: state.serverId, phase },
			},
			{
				ledgerKind: "lsp-auxiliary-empty-after-finding",
				reason:
					"empty publish dropped: a finding from the same rules generation and send stands",
				risingEdgePer: "identity",
			},
		);
		return true;
	}
	// A refused publication still answers the send it was owed (#3482), as a
	// fence-dropped or held one does; otherwise the backlog keeps one send for
	// good and the late-auxiliary drain waits for a publication already received.
	countPublication(state, filePath);
	emitBounded(
		"lsp_publish_dropped_server_config_failed",
		`${state.serverId}:dropped:${filePath}`,
		{
			filePath,
			durationMs: 0,
			metadata: {
				serverId: state.serverId,
				via: "publish",
				message: failure.message,
			},
		},
		{
			ledgerKind: "lsp-server-config-load-failed",
			reason: `empty publish dropped: ${failure.message}`,
			risingEdgePer: "identity",
		},
	);
	return true;
}

/**
 * #4764: the empty answers this client stored BEFORE it reported its config
 * failure came from the same rule-less server, so they are retracted rather
 * than left to read as a clean scan. Only EMPTY publications are retracted: a
 * non-empty answer is a real finding, and clearing it would lose evidence.
 *
 * Only the STORED answer is dropped: its cache entry, stamp, version and
 * binding. A publication still inside its debounce window is left to the
 * store-time gate in {@link auxiliaryEmptyIsNotEvidence}: a pending finding
 * is stored, a pending empty is refused and counted. `clearDiagnosticsForPath`
 * is not used here because it cancels that pending timer, and a newer finding
 * would be lost with it.
 */
function retractUnscannedEmptyPublications(state: LSPClientState): number {
	let retracted = 0;
	const emptyStoredPaths: string[] = [];
	for (const [normalizedPath, diags] of state.pushDiagnostics) {
		if (diags.length === 0) emptyStoredPaths.push(normalizedPath);
	}
	for (const normalizedPath of emptyStoredPaths) {
		state.pushDiagnostics.delete(normalizedPath);
		state.pushDiagnosticTimestamps.delete(normalizedPath);
		state.diagnosticDocVersions.delete(normalizedPath);
		state.diagnosticBindings.delete(normalizedPath);
		state.diagnosticsVersionsByPath.delete(normalizedPath);
		retracted += 1;
		emitBounded(
			"lsp_publish_dropped_server_config_failed",
			`${state.serverId}:dropped:${normalizedPath}`,
			{
				filePath: normalizedPath,
				durationMs: 0,
				metadata: {
					serverId: state.serverId,
					via: "retracted",
					message: state.configLoadFailure?.message ?? "",
				},
			},
			{
				ledgerKind: "lsp-server-config-load-failed",
				reason: `stored empty answer retracted: ${state.configLoadFailure?.message ?? ""}`,
				risingEdgePer: "identity",
			},
		);
	}
	return retracted;
}

/**
 * #3310: the one-shot hold on an asynchronously-indexing server's EMPTY first
 * publish (`emptyFirstPublish: "indexing"`). Spends the hold and records it
 * when the publish has that shape, and returns whether it did: the stored
 * path drops the publish, and the fence-drop path (#3484) has dropped it
 * already and only needs the spend, since holding the next publish as well
 * would swallow the server's real answer.
 *
 * Three conditions, all required: the server is in the measured class, the
 * hold is not spent yet, and the publish is the document's FIRST — empty,
 * with no cached push and no pending debounce timer (an empty publish that
 * clears an earlier finding is never held). A dropped non-empty publish
 * leaves the hold armed (a timeout, never a false clean).
 *
 * Bounded by construction: one `lsp_empty_first_publish_held` row per client
 * session, because the hold itself is one-shot. `via` names the fence-drop
 * producer; the stored path carries none.
 */
function spendEmptyFirstPublishHold(
	state: LSPClientState,
	normalizedPath: string,
	emptyFirstPublish: string | undefined,
	diagnosticCount: number,
	publishReceivedAt: number,
	docVersion: number | undefined,
	via?: "fence-drop",
): boolean {
	if (
		emptyFirstPublish !== "indexing" ||
		state.emptyFirstPublishHoldSpent ||
		diagnosticCount !== 0 ||
		state.pushDiagnostics.has(normalizedPath) ||
		state.pendingDiagnostics.has(normalizedPath)
	) {
		return false;
	}
	state.emptyFirstPublishHoldSpent = true;
	logLatency({
		type: "phase",
		phase: "lsp_empty_first_publish_held",
		filePath: normalizedPath,
		// Time from didOpen to the server's first publish: an age, not work
		// this row did (#5379).
		ageMs: Math.max(
			0,
			publishReceivedAt -
				(state.documentOpenedAt.get(normalizedPath) ?? publishReceivedAt),
		),
		metadata: {
			serverId: state.serverId,
			emptyFirstPublish,
			...(via ? { via } : {}),
			// `pubVersion`, the `[lsp-pub]` trace's own field name for the
			// publish's LSP document version — not a lifecycle identity, and
			// not the retired glossary spelling (docs/defect-shapes.md "session, turn or
			// generation lifecycle").
			pubVersion: docVersion ?? "push-unversioned",
		},
	});
	return true;
}

export function setupIncomingHandlers(
	state: LSPClientState,
	initialization: Record<string, unknown> | undefined,
	onDiagnosticsPublished?: (serverId: string) => void,
): void {
	state.connection.onNotification(
		"textDocument/publishDiagnostics",
		(params: {
			uri: string;
			diagnostics?: LSPDiagnostic[];
			version?: number;
		}) => {
			// #1639: the settle operation's own clock for THIS publish. A
			// "quiet-window" settle's durationMs below measures from here (when
			// this publish arrived and — armed or re-armed — the debounce timer)
			// to when that timer actually fires, i.e. the real debounce wait, not
			// time-since-didOpen.
			const publishReceivedAt = Date.now();
			const receivedUnder = state.serverStatus?.revision;
			const filePath = uriToPath(params.uri);
			const normalizedPath = normalizeMapKey(filePath);
			const docVersion = params.version;
			releaseHeldSave(state, normalizedPath, docVersion);
			// #3548 review r2: a `publishesOnClose` server's own close-triggered
			// publish (typos' `did_close`: an empty, version-less set on every
			// close) is the ONLY version-less publish it ever sends — every real
			// scan answer, `did_open`/`did_change` alike, carries a version, a
			// genuinely clean one included (tekumara/typos-lsp
			// `crates/typos-lsp/src/lsp.rs`, verified against upstream `main`:
			// the sole version-less `publish_diagnostics` call is `did_close`'s).
			// It answers no send, so it is pure noise: dropped before storage or
			// counting, in EITHER arrival order relative to the reopen — unlike a
			// counting adjustment scoped to the closedDocuments branch (round 1's
			// `closePublishSkipsRemaining`), this also stops it from overwriting
			// a real, already-stored answer once it arrives late, after a
			// reopen, through the ordinary open-document publish path (review
			// r2: PROBE-STALE-EMPTY-OVERWRITES-REAL). A server this marker is
			// not set for is unaffected — the required inverse.
			if (
				docVersion === undefined &&
				getStrategy(state.serverId, state.launchVariant).publishesOnClose
			) {
				return;
			}
			// A server can flush a queued publish after didClose during teardown.
			// Do not resurrect diagnostics or their content binding for a document
			// that is no longer open on this client.
			if (state.closedDocuments?.has(normalizedPath)) {
				// #3482: a scan the closed lifetime was owed; it answered.
				countPublication(state, normalizedPath);
				return;
			}
			// #4764: a rule-less scanner's empty publication is not an answer, so it
			// is decided BEFORE `onDiagnosticsPublished` — a refused publication must
			// not also tell the first-publication gate this server reported. #4786:
			// nor is an empty that lands in its finding's phase; refused here, it
			// also leaves a pending finding's debounce timer running.
			const newDiags = normalizeLspDiagnostics(params.diagnostics || []);
			// Late/superseded-push guard: if the server stamped this push with a
			// version and that version already lags the latest didChange we sent,
			// this is analysis for an edit that's since been overtaken — caching it
			// would let getDiagnostics()/getAllDiagnostics()/pruneDiagnostics() (none
			// of which consult isVersionStale — that check only gates the *wait*
			// helper below) serve stale results as current until the next genuinely
			// fresh push overwrites them. Drop it before it reaches the cache instead.
			// Checked at write time (not at notification-receipt time) so a push that
			// arrives fresh but whose debounce timer fires after a later didChange is
			// still caught. Version-less servers (docVersion undefined) are
			// unaffected — that's an intentional, separate tradeoff (see
			// isVersionStale below), not something this guard touches.
			//
			// Known, deliberately out-of-scope gaps: the pull-diagnostics path
			// (clientRequestPullDiagnostics/clientRequestWorkspaceDiagnostics) has no
			// version stamp to compare against in this codebase's current handling,
			// so nothing analogous is applied there. The other gap this note used to
			// record — `diagnosticsVersion` being a single global counter, so an
			// unrelated path's fresh push satisfied a wait for THIS path — is closed by
			// #1531: every bump also stamps `diagnosticsVersionsByPath`, and both the
			// `minVersion` freshness gate and the auxiliary answered/silent evidence
			// check read that per-path stamp.
			const isSupersededPush = (): boolean => {
				if (docVersion === undefined) return false;
				const currentVersion = state.documentVersions.get(normalizedPath);
				return currentVersion !== undefined && docVersion < currentVersion;
			};

			// #5835: a module reported missing may be one the server was told of.
			// Tracked at receipt, for a CURRENT answer only: a superseded one
			// describes an edit the importer has already replaced, and restoring its
			// names would send a project reload (seconds) for an import that is gone.
			if (!isSupersededPush())
				trackMissingModules(state, normalizedPath, newDiags);
			// #5775: every finding the server sends counts, stored or not.
			if (newDiags.length > 0)
				(state.unwithdrawnPushFindings ??= new Set()).add(normalizedPath);
			if (
				newDiags.length === 0 &&
				auxiliaryEmptyIsNotEvidence(state, normalizedPath, docVersion)
			) {
				return;
			}
			// #5487: nor is an empty publication from a server that announced it is
			// still loading (rust-analyzer publishes `n=0` for a document it has not
			// analyzed yet). Refused before storage like the case above, so the wait
			// and the touch's evidence check never see a clean answer; the findings
			// it publishes once quiescent are stored as usual.
			if (newDiags.length === 0 && serverNotReady(state)) {
				noteReadinessGate(state);
				return;
			}
			onDiagnosticsPublished?.(state.serverId);
			// #3484: a version-less publish received before the fence's reply may
			// be for the content before the latest send; it cannot say which.
			// Dropped unstored, it still answers a send (#3482's backlog).
			const fence = state.diagnosticFences.get(normalizedPath);
			if (docVersion === undefined && fence) {
				fence.dropped += 1;
				countPublication(state, normalizedPath);
				// #3310: the one-shot hold skips the empty first publish that precedes
				// the cold index. A fence-dropped one was skipped already; holding the
				// next one as well would swallow the server's real answer. Only the
				// hold's own shape spends it: a dropped non-empty publish leaves the
				// hold armed (a timeout, never a false clean).
				spendEmptyFirstPublishHold(
					state,
					normalizedPath,
					getStrategy(state.serverId, state.launchVariant).emptyFirstPublish,
					newDiags.length,
					publishReceivedAt,
					docVersion,
					"fence-drop",
				);
				return;
			}
			if (
				holdEmptyEchoOfOwnNotice(
					state,
					normalizedPath,
					newDiags.length,
					docVersion,
				)
			) {
				return;
			}
			if (PUB_DEBUG) {
				// #1333: PUB_DEBUG gate preserved; sink is extension.log.
				// #4615: the row names the DOCUMENT it is about. Several live clients
				// share a server id (five typescript fixtures), so a reader that keys
				// on `server` alone attributes one client's publish to another's
				// phase — the mis-read that put `empty-first` on typescript. The path
				// is the client's own normalized document key, the identifier the
				// probe compares against its fixture file.
				logExtension({
					subsystem: "lsp-pub",
					level: "debug",
					message: `server=${state.serverId} pubVersion=${docVersion} docVersion=${state.documentVersions?.get(normalizedPath)} diags=${newDiags.length}`,
					metadata: { path: normalizedPath },
				});
			}
			const strategy = getStrategy(state.serverId, state.launchVariant);
			// Publication counting and code extraction exist only for the
			// TypeScript diagnostic-sequence telemetry; skip the bookkeeping for
			// every other push server on this hot receive path.
			const isTypeScriptTelemetry = state.serverId === "typescript";
			const publicationIndex = isTypeScriptTelemetry
				? (state.diagnosticPublicationCounts.get(normalizedPath) ?? 0) + 1
				: 0;
			if (isTypeScriptTelemetry) {
				state.diagnosticPublicationCounts.set(normalizedPath, publicationIndex);
			}
			const diagnosticCodes = isTypeScriptTelemetry
				? [
						...new Set(
							newDiags
								.map((diagnostic) => diagnostic.code)
								.filter((code): code is string | number => code !== undefined)
								.map(String),
						),
					].slice(0, 8)
				: [];
			// #1639: `durationMs` measures the settle operation, never
			// time-since-didOpen — document age keeps its own honest name in
			// `metadata.elapsedSinceDidOpenMs`, exactly like the pull-path
			// producer above. Before this fix EVERY call (settled or not) logged
			// the doc-age value as durationMs, which is what actually produced
			// the issue's cited evidence: this push-path producer, not the pull
			// path, emitted all 239 records (147 of them >60s "durations" for
			// settles that took milliseconds; a 61ms same-file pair is this
			// function's OWN unsettled-then-settled shape — the
			// `logSequence(false)` raw-receipt record immediately followed by
			// the `logSequence(true, ...)` settle record for the same publish).
			// - "first-push": settles immediately — the seed-first-push strategy
			//   bypasses the debounce timer entirely, so there is no wait to
			//   measure; durationMs is 0.
			// - "quiet-window": the real debounce wait, timed from THIS publish's
			//   own receipt (a later publish that re-arms the timer captures its
			//   OWN `publishReceivedAt`, so a re-armed wait is timed from the
			//   push that actually won the debounce, not the first one that lost
			//   it).
			// - "publication": a raw per-publication receipt, never itself a
			//   settle — durationMs is 0 and `settledReturn` stays false. This
			//   is the record that used to log with NO settleSource at all;
			//   giving it one closes AC3 (distinguish, don't silently overload,
			//   the phase's two shapes) for the pairs that actually occur.
			const logSequence = (
				settledReturn: boolean,
				settleSource: "first-push" | "quiet-window" | "publication",
				durationMs: number,
			): void => {
				if (state.serverId !== "typescript") return;
				const elapsedSinceDidOpenMs = Math.max(
					0,
					Date.now() -
						(state.documentOpenedAt.get(normalizedPath) ?? Date.now()),
				);
				logLatency({
					type: "phase",
					phase: "lsp_typescript_diagnostic_sequence",
					filePath: normalizedPath,
					durationMs,
					metadata: {
						serverId: state.serverId,
						outcome: settledReturn ? "settled" : "published",
						launchVariant: state.launchVariant ?? "unknown",
						publicationIndex,
						version: docVersion ?? "push-unversioned",
						diagnosticCount: newDiags.length,
						diagnosticCodes,
						elapsedSinceDidOpenMs,
						settledReturn,
						settleSource,
					},
				});
			};
			// Record the document version these diagnostics were computed against
			// (when the server reports it) so waitForDiagnostics can reject results
			// that lag behind the latest didChange instead of serving them as fresh.
			const recordDocVersion = (): void => {
				// An unversioned publication proves no version: drop an earlier
				// publication's entry so it cannot vouch for this answer.
				if (docVersion !== undefined) {
					state.diagnosticDocVersions.set(normalizedPath, docVersion);
				} else {
					state.diagnosticDocVersions.delete(normalizedPath);
				}
				recordBinding();
			};
			// #1095: bind the just-stored diagnostics to the content they were
			// computed against. Only when the server reported a version AND we still
			// hold the sent-content fingerprint for exactly that version — otherwise
			// no contentHash is recorded, so the binding reads "unknown" and a
			// version-less server behaves exactly as before. Runs at the same
			// write-time moment as `pushDiagnostics.set` (superseded pushes are
			// dropped before this via `isSupersededPush`, so a binding never lags the
			// latest sent version).
			const recordBinding = (): void => {
				if (docVersion === undefined) {
					state.diagnosticBindings.delete(normalizedPath);
					return;
				}
				const sent = state.documentContentHashes.get(normalizedPath);
				state.diagnosticBindings.set(normalizedPath, {
					version: docVersion,
					contentHash:
						sent && sent.version === docVersion ? sent.hash : undefined,
				});
			};

			// #4763: HOLD an empty publish that precedes `semgrep/rulesRefreshed`.
			// Opengrep scans a just-opened document before its rules load
			// ("Rules not loaded yet, not scanning anything"), publishes `[]` for it,
			// and republishes the real result after the notification. That `[]`
			// answers nothing: cached, stamped or emitted, it ended the touch as
			// "answered" and the findings arrived after the wait (0 of 86 aux waits
			// carried findings). Held means dropped unstored, as a fence-dropped
			// publish is; it still counts toward #3482's backlog (the send was
			// answered, the rules were not there), so `rebaselineForRulesRefresh`
			// takes it back and the republish restores it. A server whose rules load
			// before the first publish never reaches this branch, and a non-empty
			// publish is a scan result, so neither is held. The server's own
			// notification is the only release; the existing per-server budget stays
			// the only bound (a server that never loads its rules waits that budget
			// and reports `silent`, which is the truth, not a clean file).
			if (
				strategy.emptyUntilRulesRefreshed &&
				!state.rulesGeneration &&
				newDiags.length === 0 &&
				!state.pushDiagnostics.has(normalizedPath) &&
				!state.pendingDiagnostics.has(normalizedPath)
			) {
				state.heldEmptyPublishes = (state.heldEmptyPublishes ?? 0) + 1;
				countPublication(state, normalizedPath);
				return;
			}

			// #3310: HOLD the empty first publish of an asynchronously-indexing
			// server. Measured (docs/lsp-capability-matrix.md's `first-publish`
			// column): intelephense answers `didOpen` with `[]` while its
			// whole-workspace index builds and publishes the real set once
			// indexing ends, so letting that first publish through cached an empty
			// set, bumped the publication stamp and emitted — which resolved the
			// push wait AND satisfied the "answered" evidence check in
			// `clients/lsp/index.ts`, rendering a file with an error as "confirmed
			// clean". A timeout is not a false clean; an empty pre-index publish
			// must not become one either.
			//
			// Held means: not cached, no version bump, no emit — so it can neither
			// resolve a wait nor count as evidence. Nothing is scheduled and
			// nothing is awaited: the server's OWN next publish releases the hold
			// (it is no longer a first publish), and the existing per-server budget
			// stays the only bound, so there is no new timer, listener or
			// cancellation path. A genuinely clean file still gets an affirmative
			// clean, because the measured server re-publishes `[]` at the end of
			// indexing.
			//
			// Three conditions, each load-bearing:
			//  - the MEASURED class (never every push server): a Tier 2/2* server
			//    that publishes `[]` once for a clean file keeps resolving the wait
			//    on it, with no added latency (#3310 AC2);
			//  - one-shot per client session: the cold index builds once, so a warm
			//    touch — or a class server that never re-publishes — pays nothing;
			//  - FIRST publication for this document: no cached push AND no pending
			//    debounce timer. An empty publish that CLEARS an earlier non-empty
			//    one (a fix landing) is never held, in either arrival order.
			if (
				spendEmptyFirstPublishHold(
					state,
					normalizedPath,
					strategy.emptyFirstPublish,
					newDiags.length,
					publishReceivedAt,
					docVersion,
				)
			) {
				return;
			}

			// #4786: this non-empty receipt goes on to the store, so it stands for
			// its phase: a later unversioned empty in the same phase is refused
			// (`auxiliaryEmptyIsNotEvidence`). Only an auxiliary is stamped.
			if (newDiags.length > 0 && isAuxiliary({ role: state.serverRole })) {
				(state.nonEmptyAnswerPhases ??= new Map()).set(
					normalizedPath,
					answerPhase(state, normalizedPath),
				);
			}

			// Seed on first push for servers whose first push is known complete.
			// Bypasses the debounce timer entirely — resolves waiting promises immediately.
			if (
				strategy.seedFirstPush &&
				!state.pushDiagnostics.has(normalizedPath)
			) {
				// #3482 r2: a superseded answer is a scan that answered and is never
				// stored; count it so the backlog binding is not left one short.
				if (isSupersededPush()) {
					countPublication(state, normalizedPath);
					return;
				}
				// #4785 F1: a receipt still pending here arrived before this one
				// (a #4764 retraction keeps its timer), so it is older: cancel it
				// as a newer receipt does, or it overwrites this answer and the
				// wait's pending-receipt rule defers to it.
				const olderReceipt = state.pendingDiagnostics.get(normalizedPath);
				if (olderReceipt) {
					clearTimeout(olderReceipt.timer);
					state.pendingDiagnostics.delete(normalizedPath);
					countPublication(state, normalizedPath);
				}
				state.pushDiagnostics.set(normalizedPath, newDiags);
				if (newDiags.length === 0)
					state.unwithdrawnPushFindings?.delete(normalizedPath);
				state.pushDiagnosticTimestamps.set(normalizedPath, Date.now());
				recordDocVersion();
				bumpDiagnosticsVersion(state, normalizedPath);
				noteStoredPublication(state, normalizedPath, docVersion === undefined);
				state.diagnosticEmitter.emit("diagnostics", normalizedPath);
				// Immediate settle — no debounce wait to measure.
				logSequence(true, "first-push", 0);
				return;
			}
			// A raw per-publication receipt, not itself a settle.
			logSequence(false, "publication", 0);

			const existingReceipt = state.pendingDiagnostics.get(normalizedPath);
			if (existingReceipt) {
				clearTimeout(existingReceipt.timer);
				// #3482: the replaced receipt is a scan that answered and will never
				// be stored; count it so the backlog is not left one short.
				countPublication(state, normalizedPath);
			}
			// #6050: a new publish is a new check: the last notice is not about it.
			state.analyzedVersions?.delete(normalizedPath);

			const timer = setTimeout(() => {
				state.pendingDiagnostics.delete(normalizedPath);
				if (isSupersededPush()) {
					countPublication(state, normalizedPath);
					// #4782: a wait that deferred to this receipt decides again.
					state.diagnosticEmitter.emit(PENDING_RECEIPT_DROPPED, normalizedPath);
					return;
				}
				// #4764: the config failure may have landed while this publish sat in the
				// debounce window (opengrep publishes the empty set before the download
				// error, in the same tick). Decide at STORE time, against the state known
				// now, so neither arrival order can store a rule-less empty answer.
				if (
					newDiags.length === 0 &&
					auxiliaryEmptyIsNotEvidence(state, normalizedPath, docVersion)
				) {
					state.diagnosticEmitter.emit(PENDING_RECEIPT_DROPPED, normalizedPath);
					return;
				}
				// #6073: an empty set the server has since taken back (loading was
				// announced inside this window) replaces nothing, a finding least.
				if (newDiags.length === 0 && !emptyAnswerStands(state, receivedUnder)) {
					countPublication(state, normalizedPath);
					noteReadinessGate(state);
					state.diagnosticEmitter.emit(PENDING_RECEIPT_DROPPED, normalizedPath);
					return;
				}
				state.pushDiagnostics.set(normalizedPath, newDiags);
				if (newDiags.length === 0)
					state.unwithdrawnPushFindings?.delete(normalizedPath);
				state.pushDiagnosticTimestamps.set(normalizedPath, Date.now());
				recordDocVersion();
				bumpDiagnosticsVersion(state, normalizedPath);
				noteStoredPublication(state, normalizedPath, docVersion === undefined);
				state.diagnosticEmitter.emit("diagnostics", normalizedPath);
				// The real debounce wait, timed from THIS publish's own receipt.
				logSequence(true, "quiet-window", Date.now() - publishReceivedAt);
			}, strategy.debounceMs);

			state.pendingDiagnostics.set(normalizedPath, {
				timer,
				hasEligibleFinding: () => newDiags.length > 0 && !isSupersededPush(),
			});
		},
	);
	const analyzedNotification = getStrategy(
		state.serverId,
		state.launchVariant,
	).emptyUntilAnalyzed;
	if (analyzedNotification) {
		state.connection.onNotification(
			analyzedNotification,
			(
				params:
					| { textDocument?: { uri?: string; version?: number } }
					| undefined,
			) => {
				const uri = params?.textDocument?.uri;
				const analyzed = params?.textDocument?.version;
				if (typeof uri !== "string" || typeof analyzed !== "number") return;
				const normalizedPath = normalizeMapKey(uriToPath(uri));
				// A closed document has no version, so its late notice drops here too.
				if (state.documentVersions.get(normalizedPath) !== analyzed) return;
				state.analyzedVersions ??= new Map();
				state.analyzedVersions.set(normalizedPath, analyzed);
				// An empty set stored before this notice answers a wait only now.
				state.diagnosticEmitter.emit("diagnostics", normalizedPath);
			},
		);
	}

	state.connection.onRequest("workspace/workspaceFolders", () => [
		{ name: "workspace", uri: pathToUri(state.root) },
	]);
	state.connection.onRequest(
		"client/registerCapability",
		async (params: {
			registrations?: Array<{
				id: string;
				method: string;
				registerOptions?: {
					commands?: unknown;
					identifier?: unknown;
					workspaceDiagnostics?: unknown;
				};
			}>;
		}) => {
			for (const reg of params?.registrations ?? []) {
				const options = reg.registerOptions;
				const commands = Array.isArray(options?.commands)
					? options.commands.filter(
							(cmd): cmd is string => typeof cmd === "string",
						)
					: undefined;
				if (reg.id && reg.method) {
					// #1667: keep the whole registration, not just its method. An empty
					// `identifier` is treated as absent - it names no source, and
					// sending `identifier: ""` would be a second, indistinguishable
					// bare pull.
					state.dynamicRegistrations.set(reg.id, {
						method: reg.method,
						...(typeof options?.identifier === "string" && options.identifier
							? { identifier: options.identifier }
							: {}),
						...(typeof options?.workspaceDiagnostics === "boolean"
							? { workspaceDiagnostics: options.workspaceDiagnostics }
							: {}),
						...(commands ? { commands } : {}),
					});
				}
				// executeCommand commands can arrive dynamically too — merge them
				// into the allowlist so dynamically-registered commands are runnable.
				if (reg.method === "workspace/executeCommand" && commands) {
					for (const cmd of commands) state.advertisedCommands.add(cmd);
				}
			}
			applyDynamicCapabilities(state);
		},
	);
	state.connection.onRequest(
		"client/unregisterCapability",
		async (params: { unregisterations?: Array<{ id: string }> }) => {
			const retiredIdentifiers = new Set<string>();
			for (const unreg of params?.unregisterations ?? []) {
				if (!unreg.id) continue;
				const registration = state.dynamicRegistrations.get(unreg.id);
				state.dynamicRegistrations.delete(unreg.id);
				if (
					registration?.method === "textDocument/diagnostic" &&
					registration.identifier
				) {
					retiredIdentifiers.add(registration.identifier);
				}
			}
			// #1667: a retired source's cached findings and resultId must go with
			// it, or the union keeps serving them. Checked after the deletes above,
			// and only when NO surviving registration still speaks for that
			// identifier.
			const stillRegistered = new Set(
				[...state.dynamicRegistrations.values()]
					.filter((r) => r.method === "textDocument/diagnostic")
					.map((r) => r.identifier),
			);
			for (const identifier of retiredIdentifiers) {
				if (!stillRegistered.has(identifier)) {
					retirePullSource(state, identifier);
				}
			}
			applyDynamicCapabilities(state);
		},
	);
	// Server-initiated edits (the mutation vector for executeCommand). Honored
	// ONLY while an explicit executeCommand is in flight (serverEditsAllowed > 0);
	// an unsolicited applyEdit outside that window is refused so a server can't
	// push edits to disk at will. Applied through the same applyWorkspaceEdit path
	// as every other edit.
	state.connection.onRequest(
		"workspace/applyEdit",
		async (params: {
			edit?: { changes?: unknown; documentChanges?: unknown };
		}): Promise<{ applied: boolean; failureReason?: string }> => {
			if (state.serverEditsAllowed <= 0 || !params?.edit) {
				return { applied: false, failureReason: "edit not solicited" };
			}
			// #2450 fix round 3 (F3) removed a `depth === 1` re-check here as
			// dead code. It is not dead — it moved to the WRITE side, where it
			// is the live invariant: `state.activeMutationContext` is assigned
			// only by `syncMutationContextSlot` (below in this file), which
			// populates it exactly when `activeMutationDepth === 1` and
			// empties it on every other frame transition. The depth test
			// therefore still runs, on each entry and each unwind; repeating
			// it here would be a second copy of the same predicate, not an
			// independent gate. What this handler reads is consequently either
			// the context of the single frame currently in flight or
			// `undefined` — never a settled frame's context, and never a
			// context belonging to some other window that is still open
			// (#2479 review rounds 2/3).
			const context = state.activeMutationContext;
			// `workspace/applyEdit` is only ever honored inside the
			// `serverEditsAllowed` window this handler just checked, which is
			// opened exclusively by an executeCommand call — so a fallback here is
			// always executeCommand-solicited, never a bare edit (#2450). This
			// fallback context carries no runtime/cacheManager (there is no live
			// reference to those singletons at this call site); lsp-mutation.ts's
			// bookkeepLspMutation falls back to the mutation bridge for exactly
			// that reason rather than silently dropping the write's bookkeeping.
			const telemetryContext: LspMutationContext = context ?? {
				cwd: state.root,
				correlationId: newLspMutationCorrelationId(),
				tool: "lsp-workspace-applyEdit",
				source: "lsp-execute-command",
			};
			try {
				await applyWorkspaceEdit(
					params.edit as Parameters<typeof applyWorkspaceEdit>[0],
					state.root,
					{
						positionEncoding: state.positionEncoding,
						documentVersions: state.documentVersions,
						mutationContext: telemetryContext,
					},
				);
				return { applied: true };
			} catch (err) {
				return {
					applied: false,
					failureReason: err instanceof Error ? err.message : String(err),
				};
			}
		},
	);
	// #983: the LSP spec requires the response array to have exactly one entry
	// per requested item, each resolved against that item's `section` (a
	// dot-path into the server's config, e.g. "scan.jobs") — not a fixed
	// single-element array duplicating the whole blob for every item. An item
	// with no `section` gets the whole blob (that's what "no section" means
	// per spec); an unresolvable section gets `{}` (never `null`: strict consumers such as
	// vscode-css-language-server and @prisma/language-server throw or exit on
	// null), never the whole blob.
	state.connection.onRequest(
		"workspace/configuration",
		async (params: { items?: Array<{ section?: string }> }) => {
			const items = params?.items ?? [];
			return items.map((item) =>
				resolveConfigurationSection(initialization, item?.section),
			);
		},
	);
	state.connection.onRequest("window/workDoneProgress/create", async () => {});
	// #6094: rust-analyzer brackets its flycheck in `$/progress` when the
	// client advertised `window.workDoneProgress` (per-server, from the
	// strategy trait, at initialize below). Tracked generically here; the
	// trait decides whose tokens hold an empty answer.
	state.connection.onNotification(
		"$/progress",
		(params: { token?: unknown; value?: { kind?: unknown } } | undefined) => {
			noteProgress(state, params);
		},
	);
	// #4764: every `window/showMessage` is observed, bounded, and one error-level
	// "my config failed to load" marks an auxiliary scanner as unable to evaluate
	// the bytes it reports on. Registered before the publish handler so the state
	// it sets is in place for the publications that follow.
	state.connection.onNotification(
		"window/showMessage",
		(params: { type?: number; message?: string }) => {
			noteServerShowMessage(state, params);
		},
	);
	state.connection.onNotification("telemetry/event", (params: unknown) => {
		noteScanReplyFailure(state, params);
	});
	state.connection.onNotification("semgrep/rulesRefreshed", () => {
		state.rulesGeneration = (state.rulesGeneration ?? 0) + 1;
		// The notification is sent only after the rules loaded (opengrep
		// `refresh_rules` sends it after `cache_session`), so an earlier config
		// failure is resolved and its empty publishes are answers again.
		delete state.configLoadFailure;
		rebaselineForRulesRefresh(state);
	});
	// #5487: the readiness announcement (see CLIENT_CAPABILITIES.experimental).
	// Only a boolean `quiescent` is a status; anything else is ignored, so a
	// malformed notice never reads as ready or as loading. `health: "error"` is
	// a workspace that failed to load (a broken manifest): its pull answers are
	// as empty as a loading server's, so it is not ready either. `warning` and
	// `ok` are ready.
	state.connection.onNotification(
		"experimental/serverStatus",
		(
			params:
				| { quiescent?: unknown; health?: unknown; message?: unknown }
				| undefined,
		) => {
			const quiescent = params?.quiescent;
			if (typeof quiescent !== "boolean") return;
			const failed = params?.health === "error";
			const message =
				failed && typeof params?.message === "string"
					? params.message.slice(0, SERVER_STATUS_MESSAGE_MAX_CHARS)
					: undefined;
			const previous = state.serverStatus;
			if (previous?.quiescent === quiescent && previous.failed === failed) {
				if (message !== undefined) previous.message = message;
				return;
			}
			state.serverStatus = {
				quiescent,
				failed,
				...(message !== undefined && { message }),
				revision: (previous?.revision ?? 0) + 1,
			};
			state.diagnosticEmitter.emit(SERVER_STATUS_CHANGED);
		},
	);
	// #1669: a server can send `workspace/diagnostic/refresh` (typically after a
	// project-wide config change) to say every pull result it has already
	// reported may be stale. Left unhandled, vscode-jsonrpc replies
	// MethodNotFound to a server explicitly telling us its results are stale —
	// this is exactly the signal `workspacePullResultCache` and the persisted
	// workspace-diagnostics cache want (the #1461 family, server-initiated for
	// once). Reply null per spec and drop both so the NEXT pull recomputes
	// instead of replaying — or inheriting an `unchanged` basis from — results
	// the server just told us to distrust.
	// #1669 review R1: single-flight coalescing latch for the re-pull pool
	// below, scoped to THIS client (one `setupIncomingHandlers` call per
	// connection). A refresh FLOOD — a watch-mode rebuild or a `git checkout`
	// can legitimately fire many `workspace/diagnostic/refresh` requests in a
	// tight burst — used to queue one independent capped pool PER refresh:
	// N refreshes meant N pools running concurrently (peak concurrency N x
	// the per-pool cap) and N full passes over every open document (N x
	// redundant pulls for the SAME documents). `refreshRepullRunning` gates a
	// SECOND pool from ever starting while one is already in flight;
	// `refreshRepullRerunRequested` remembers that at least one more refresh
	// arrived meanwhile and coalesces it into exactly ONE trailing rerun
	// after the current pool finishes, using a FRESH snapshot of open
	// documents at rerun time (not the stale list from whenever the burst
	// started) — so an arbitrarily large burst still costs at most 2 passes
	// and never more than `REFRESH_REPULL_CONCURRENCY` pulls at once.
	let refreshRepullRunning = false;
	let refreshRepullRerunRequested = false;

	const runRefreshRepullPool = async (): Promise<void> => {
		do {
			refreshRepullRerunRequested = false;
			const toRepull =
				state.workspaceDiagnosticsSupport.mode === "pull"
					? [...state.openDocuments]
					: [];
			if (toRepull.length > 0) {
				try {
					await mapWithConcurrency(
						toRepull,
						REFRESH_REPULL_CONCURRENCY,
						async (normalizedPath) => {
							const uri = state.openDocumentUris?.get(normalizedPath);
							const filePath = uri ? uriToPath(uri) : normalizedPath;
							// The pool's own scope: an abort nobody holds (#5097).
							await clientRequestPullDiagnostics(
								state,
								filePath,
								undefined,
								getAmbientAbortSignal(),
							);
						},
					);
				} catch (err) {
					// #1669 review N2: rejections are observed, never
					// `void`-swallowed — `clientRequestPullDiagnostics` itself never
					// throws (it returns an `unavailable` outcome), so this only
					// fires on a genuine programming error, but a silent throw
					// inside `mapWithConcurrency`'s `Promise.all` must not vanish.
					incrementDegradationCount({
						kind: "lsp-pull-unconfirmed",
						subject: state.serverId,
						reason: `refresh re-pull threw: ${err instanceof Error ? err.message : String(err)}`,
					});
				}
			}
			// A refresh that arrived WHILE this pool was running gets exactly
			// one more pass, never a pass per refresh.
		} while (refreshRepullRerunRequested);
		refreshRepullRunning = false;
	};

	state.connection.onRequest("workspace/diagnostic/refresh", async () => {
		state.workspacePullResultCache.clear();
		// #1669 review F1: clear every on-disk sweep cache this process has
		// recorded a cwd for — `state.root` alone is a per-SERVER identity
		// marker that a monorepo/multi-root project routinely nests BELOW the
		// real sweep cwd, so clearing ONLY there would miss the cache file the
		// sweep actually reads/writes. See the doc comment on
		// `clearAllWorkspaceDiagnosticsCaches`.
		clearAllWorkspaceDiagnosticsCaches();
		// #1669 review N3: ALSO clear at `state.root` directly. The registry
		// above only knows cwds a sweep has already run under IN THIS PROCESS —
		// a refresh arriving before this project's first sweep this process
		// (e.g. right after a respawn) would otherwise clear nothing at all,
		// and a later sweep would load the untouched, now-genuinely-stale
		// on-disk cache a PRIOR process/session left behind. `state.root` is
		// the one cwd this handler can always reach regardless of registry
		// state — a cheap, durable backstop for the common single-root case
		// where root and sweep cwd coincide. It does NOT cover a monorepo
		// subproject a sweep hasn't reached yet under a DIFFERENT cwd than
		// `state.root` — that residual gap is tracked in #1707, not silently
		// claimed as solved (see `clearAllWorkspaceDiagnosticsCaches`'s doc
		// comment for the full shape).
		clearWorkspaceDiagnosticsCacheAtAndAbove(state.root);
		// #1669 review F3: a server-initiated "everything may be stale" signal
		// must drop the per-document PULL state a normal resync drops
		// (pullResultIds, documentPullDiagnostics, the per-source slices, the
		// pull generation, ...) — dropping only `workspacePullResultCache` above
		// left every open document's OTHER pull state intact, so the next pull
		// would echo a disowned `previousResultId`, get back `kind: "unchanged"`,
		// and re-confirm stale diagnostics under a fresh timestamp; nothing would
		// ever re-pull on its own. This is cheap and always runs — every refresh
		// in a burst gets its own, unlike the re-pull pool below.
		//
		// #6012: ONLY pull state. The refresh asks the client to RE-PULL; it says
		// nothing about what the server published, and a server does not
		// re-publish unchanged diagnostics. rust-analyzer sends this request a few
		// ms after it publishes the cargo-check errors, so clearing push state
		// here erased the errors it had just reported (a borrow error read
		// `✓ Rust clean`) and cancelled the receipt still in its quiet window.
		// The publish path alone owns push state. The binding and the publication
		// stamp are written by both paths (a full pull sets them too), so they go
		// on every refresh, as they did before: a kept pair could describe the
		// pull answer just dropped.
		for (const normalizedPath of state.openDocuments) {
			invalidatePullStateForPath(state, normalizedPath);
			state.diagnosticBindings?.delete(normalizedPath);
			state.diagnosticsVersionsByPath?.delete(normalizedPath);
		}
		// #1669 review N2: reply to the PROTOCOL request now — every clear
		// above is synchronous and already complete, so there is nothing left
		// this reply should wait on. The re-pull below is a background
		// improvement (so an open document reflects the refresh without
		// waiting on its next edit), never something worth delaying — or
		// risking — the required `null` reply over.
		if (
			state.workspaceDiagnosticsSupport.mode === "pull" &&
			state.openDocuments.size > 0
		) {
			if (refreshRepullRunning) {
				// #1669 review R1: a pool is already in flight from an earlier
				// refresh in this burst — coalesce instead of starting a second
				// one.
				refreshRepullRerunRequested = true;
			} else {
				refreshRepullRunning = true;
				// `setImmediate` defers even the SYNCHRONOUS prefix of the pool
				// (URI lookups, map bookkeeping) to the next tick, so it can
				// never compete with this reply for the current one regardless
				// of how many documents are open.
				//
				// #5097: and under an abort nobody can fire. This runs in the context
				// the server's streams were created in, so a server first started by
				// a tool call would otherwise carry that call's scope, and an Esc in
				// that turn would silence every later refresh re-pull, which reads
				// the ambient abort (`pullDiagnosticSource`). Clearing the scope
				// would fall back to the hook-level turn signal, which can be
				// aborted too (#5654 review F3), so the pool runs inside a scope
				// whose signal never aborts: the re-pull serves the document, not
				// the call or the turn that happened to be running.
				setImmediate(() => {
					void spawnAbortScope.run(REFRESH_REPULL_SIGNAL, () =>
						runRefreshRepullPool(),
					);
				});
			}
		}
		return null;
	});
}

/**
 * #1127: record the FIRST moment this client observed its own death. Detection
 * of a dead client (the next `getClientForFile` attach in index.ts) can happen
 * long after the process actually died — this timestamp is the only reliable
 * "when did it die" signal, so it must be set here, at the earliest death
 * signal, not derived later from detection time.
 */
function markExitedIfUnset(state: LSPClientState): void {
	if (state.exitedAt === undefined) {
		state.exitedAt = Date.now();
	}
}

function setupConnectionLifecycle(
	state: LSPClientState,
	recentStderr: (lines?: number) => string,
): void {
	state.connection.onError(([error]: [Error, ...unknown[]]) => {
		state.lastError = error instanceof Error ? error : new Error(String(error));
		state.isConnected = false;
		state.isDestroyed = true;
		markExitedIfUnset(state);
		disposeClientConnection(state);
	});

	state.connection.onClose(() => {
		state.isConnected = false;
		state.isDestroyed = true;
		markExitedIfUnset(state);
		disposeClientConnection(state);
	});

	state.lspProcess.process.on("exit", (code, signal) => {
		// Gate on shutdownRequested (our own clientShutdown() call), not
		// isConnected: a genuine crash's connection.onClose/onError handler above
		// can fire and flip isConnected false BEFORE this 'exit' event arrives,
		// which used to make the old `wasConnected` check silently swallow every
		// crash whose transport died before the process itself reported exiting
		// (previously: 5 ast-grep deaths during a dogfooding sweep logged only
		// "respawn, uptime=Xms" — no exit code, no signal, no stderr — because
		// none of them tripped this log).
		const wasIntentional = state.shutdownRequested;
		state.isConnected = false;
		state.isDestroyed = true;
		markExitedIfUnset(state);
		disposeClientConnection(state);
		if (!wasIntentional) {
			logLatency({
				type: "phase",
				phase: "lsp_server_unexpected_exit",
				filePath: state.root,
				durationMs: 0,
				metadata: {
					serverId: state.serverId,
					pid: state.lspProcess.pid,
					exitCode: code ?? null,
					exitSignal: signal ?? null,
					stderrTail: recentStderr(20),
				},
			});
		}
	});

	// #1969: the exit CAUSE, in the degradation ledger.
	//
	// The `exit` log above is one latency.log line per death. That line is
	// necessary but not sufficient: an ast-grep child died 14 times in one day
	// with `code=1` and empty stderr, and the only thing visible downstream was
	// 19 `lsp_client_skipped_broken` cooldowns and 32 coverage gaps — fallout
	// with no cause attached. The ledger is what a session-end health read
	// looks at, so the cause belongs there too, counted per server.
	//
	// `close` rather than `exit`: `close` fires only after the child's stdio
	// streams have drained, so "stderr was empty" is a statement about the
	// server rather than a race against the pipe. `exit` can arrive first with
	// stderr still buffered.
	//
	// Gated on `shutdownRequested` exactly as the exit log is — an eviction or
	// an ordinary teardown is not a degradation and must not be recorded.
	// `incrementDegradationCount` counts every occurrence and retains the
	// latest reason per server, so a server dying in a loop shows as one entry
	// with an honest count rather than N entries.
	state.lspProcess.process.on("close", (code, signal) => {
		if (state.shutdownRequested) return;
		try {
			const stderrTail = recentStderr(20);
			incrementDegradationCount({
				kind: "lsp-server-unexpected-close",
				subject: state.serverId,
				reason:
					`closed unprompted: code=${code ?? "none"} signal=${signal ?? "none"} ` +
					`stderr=${stderrTail.length > 0 ? `present(${stderrTail.length}b)` : "empty"} root=${state.root}`,
			});
		} catch {
			// Telemetry must never break the observed path.
		}
	});
}

/**
 * Outcome of a pull-diagnostics request. Distinguishes an AFFIRMATIVE answer
 * (the server replied — either `found` with diagnostics or an authoritative
 * empty `clean`) from `unavailable` (dead client / no reply / thrown). #240: a
 * failed pull must NEVER be read as clean — only an authoritative empty report
 * is clean. A bare count conflated the two (0 = clean OR failed).
 */
type PullDiagnosticsOutcome =
	| { status: "found"; count: number }
	| { status: "clean" }
	| { status: "unavailable" };

/**
 * One diagnostic SOURCE's outcome. `primaryCount` is the part of `count` that
 * belongs to the REQUESTED file — `count` also includes `relatedDocuments`.
 * The fan-out races on `primaryCount` because "the answer arrived" means the
 * file the caller asked about has an answer, not that some other document did.
 */
type PullSourceOutcome =
	| { status: "found"; count: number; primaryCount: number }
	| { status: "clean" }
	| { status: "unavailable" };

/** Margin between each source's own request timeout and the race's backstop
 *  deadline, so the natural "all sources settled" path wins over the backstop
 *  and the race never reports `unavailable` for sources that did answer. */
const PULL_RACE_BACKSTOP_MARGIN_MS = 25;

/**
 * #1667: pull EVERY registered diagnostic source for a file, in parallel, and
 * answer as soon as the first source returns findings for that file.
 *
 * Roslyn, vtsls and some Java setups register `textDocument/diagnostic` once
 * per source (syntax, semantic, analyzers), each named by
 * `registerOptions.identifier`. One bare request asks only the server's default
 * source, so whole categories of findings were never requested. The fan-out
 * asks all of them plus the bare request.
 *
 * Timing is deliberate and load-bearing:
 *  - PARALLEL, never one source after another. Sequencing would add every
 *    slow source's latency to every touch.
 *  - The race resolves on the FIRST source with findings for the file, with no
 *    settle or debounce window after the match. A post-match wait is the exact
 *    latency shape #1112/#1407 already cost this codebase once.
 *  - Losing sources are NOT cancelled. Each source writes its own findings into
 *    the pull cache before it resolves, so a late answer merges in the
 *    background and the NEXT read of the file sees it. Late answers are not
 *    dropped, they are just not waited for.
 *
 * The race runs inside the existing `raceToCompletion` primitive rather than a
 * second first-wins helper.
 *
 * #5940 (F8): `abortSignal` is the caller's own, with no ambient default. A
 * wait that captured none would otherwise read the slot after a readiness
 * wait or a retry sleep, and take another hook's Escape as its own.
 */
async function clientRequestPullDiagnostics(
	state: LSPClientState,
	filePath: string,
	budgetMs: number = PULL_REQUEST_TIMEOUT_MS,
	abortSignal: AbortSignal | undefined,
): Promise<PullDiagnosticsOutcome> {
	if (!isClientAlive(state)) return { status: "unavailable" };
	const sources = pullDiagnosticSources(state);
	if (sources.length === 1) {
		// The overwhelmingly common case: no named sources registered. Skip the
		// race entirely so a single-source server pays nothing for this feature.
		return aggregatePullOutcomes(state, filePath, [
			await pullDiagnosticSource(
				state,
				filePath,
				budgetMs,
				undefined,
				abortSignal,
			),
		]);
	}

	// #6114: cached slices can outlive a failed request. Count only replies
	// accepted in this fan-out before stamping an empty answer.
	const round = { remaining: sources.length, full: false };
	const attempts = sources.map((identifier) =>
		pullDiagnosticSource(
			state,
			filePath,
			budgetMs,
			identifier,
			abortSignal,
			round,
		),
	);
	const settled = await raceToCompletion(
		attempts,
		(results) =>
			results.some((r) => r.status === "found" && r.primaryCount > 0),
		{
			// No graceMs: finalize the instant a source answers for this file.
			// The per-request `withDeadline` inside each attempt is the real bound;
			// this deadline is only a backstop, so it sits just past it.
			timeoutMs:
				Math.max(1, Math.min(PULL_REQUEST_TIMEOUT_MS, budgetMs)) +
				PULL_RACE_BACKSTOP_MARGIN_MS,
		},
	);
	return aggregatePullOutcomes(state, filePath, settled);
}

/**
 * Collapse the sources that answered into one outcome for the caller.
 * `found` beats `clean` beats `unavailable`: a source with findings is an
 * answer, an authoritative empty report is an answer, and only "nobody
 * answered" is unavailable (#240 — an empty result must distinguish clean
 * from errored).
 */
function aggregatePullOutcomes(
	state: LSPClientState,
	filePath: string,
	outcomes: PullSourceOutcome[],
): PullDiagnosticsOutcome {
	const found = outcomes.filter((o) => o.status === "found");
	if (found.length > 0) {
		const normalizedPath = normalizeMapKey(filePath);
		// The union for the requested file, which is what a caller reading the
		// cache will see. A source that only reported `relatedDocuments` findings
		// contributes nothing there, so fall back to its own count.
		const unionCount =
			state.documentPullDiagnostics.get(normalizedPath)?.length ?? 0;
		return {
			status: "found",
			count: Math.max(unionCount, ...found.map((o) => o.count)),
		};
	}
	// #240, applied across sources: `clean` is an authoritative "this file has no
	// findings", and one source saying so proves nothing about a source that
	// FAILED to answer. A fan-out where any source errored is therefore
	// unavailable, not clean - the caller falls through to the push-wait/timeout
	// backstop instead of recording a confirmed-clean touch it cannot support.
	// (`raceToCompletion` drops still-pending promises from its result array, so
	// "every source settled, none errored" is the only shape that reads clean.)
	if (outcomes.some((o) => o.status === "unavailable")) {
		return { status: "unavailable" };
	}
	return outcomes.some((o) => o.status === "clean")
		? { status: "clean" }
		: { status: "unavailable" };
}

type PullRound = { remaining: number; full: boolean };

/** A full finding stands alone. Only a complete fan-out with a full reply
 * confirms the union and any findings inherited from unchanged sources. */
function confirmPullAnswer(
	state: LSPClientState,
	normalizedPath: string,
	full: LSPDiagnostic[] | undefined,
	round: PullRound | undefined,
): void {
	if (round) {
		round.remaining--;
		round.full ||= full !== undefined;
	}
	const complete = round
		? round.remaining === 0 &&
			round.full &&
			allPullSourcesCurrent(state, normalizedPath)
		: full?.length === 0;
	const answer = complete
		? state.documentPullDiagnostics.get(normalizedPath)
		: full;
	if (!answer || (!complete && answer.length === 0)) return;

	bumpDiagnosticsVersion(state, normalizedPath);
	// #1104: the generation check excluded any intervening resync.
	state.diagnosticBindings.set(normalizedPath, {
		contentHash: state.documentContentHashes.get(normalizedPath)?.hash,
	});
	state.pullAnswerVersions ??= new WeakMap();
	state.pullAnswerVersions.set(answer, state.diagnosticsVersion);
	// A later partial round can rebuild the union without replacing a finding.
	if (!complete) return;
	for (const slice of pullSourcesFor(state, normalizedPath).values()) {
		if (slice.length > 0)
			state.pullAnswerVersions.set(slice, state.diagnosticsVersion);
	}
}

/** {@link pullDiagnosticSource}: the call's abort ended the wait for the reply. */
const PULL_ABORTED = Symbol("pull-aborted");

async function pullDiagnosticSource(
	state: LSPClientState,
	filePath: string,
	budgetMs: number,
	identifier: string | undefined,
	abortSignal: AbortSignal | undefined,
	round?: PullRound,
): Promise<PullSourceOutcome> {
	if (!isClientAlive(state)) return { status: "unavailable" };
	// #5911: the request owner supplies its captured signal. Background refresh
	// callers capture their own scope in clientRequestPullDiagnostics. An abort
	// before the send claims and sends nothing.
	if (abortSignal?.aborted) return { status: "unavailable" };
	const normalizedPath = normalizeMapKey(filePath);
	(state.documentPullRequestedPaths ??= new Set()).add(normalizedPath);
	// #1773: a budget at or below the usable floor cannot complete a real
	// round trip. Skip the dispatch entirely — no `safeSendRequest` call, no
	// generation/sequence claim — and say so with a distinct record, so
	// `lsp_pull_diagnostic_timeout` only ever means a pull was genuinely
	// attempted. The caller sees the same `unavailable` outcome a timeout
	// would have produced (#240: unavailable, never a false clean), so
	// nothing downstream of this call changes shape.
	if (budgetMs < PULL_MIN_USABLE_BUDGET_MS) {
		emitBounded(
			"lsp_pull_skipped_budget_exhausted",
			`${state.serverId}::${pullSourceKey(normalizedPath, identifier)}`,
			{
				type: "phase",
				filePath: normalizedPath,
				durationMs: 0,
				metadata: {
					identifier: identifier ?? "bare",
					remainingBudgetMs: budgetMs,
					server: state.serverId,
				},
			},
			{
				ledgerKind: "lsp-pull-skipped-budget-exhausted",
				reason: `pull skipped on ${state.serverId}: budget already exhausted (${budgetMs}ms remaining)`,
			},
		);
		return { status: "unavailable" };
	}
	const uri = documentUri(state, filePath, normalizedPath);
	// #1104: echo the last resultId we hold for this document so a server that
	// hasn't changed its view can answer `kind: "unchanged"` instead of
	// recomputing — see the `kind === "unchanged"` branch below for how that's
	// honored (inherit, never treat an omitted `items` as clean).
	// #1667: read THIS source's id, never another source's. Result ids are
	// issued per source, so echoing a syntax id on a semantic request asks the
	// server to compare against a basis it never handed out.
	const sourceKey = pullSourceKey(normalizedPath, identifier);
	if (state.abandonedPullRequests?.has(sourceKey)) {
		return { status: "unavailable" };
	}
	const previousResultId = state.pullResultIds.get(sourceKey);
	// #1667: the generation this pull was computed against. A resync landing
	// while the request is in flight bumps it, and every write below is dropped
	// rather than resurrecting state the resync cleared.
	const generation = pullGenerationFor(state, normalizedPath);
	// #1667: claim the newest-request slot for THIS source. Two fan-outs can
	// overlap for the same file with no resync between them (`ensureWarmForSweep`
	// touches, then the real touch follows ~60ms later), so the generation check
	// alone would let a slow answer from the earlier round land on top of a newer
	// one. Re-checked at write time below.
	const requestSequence = claimPullRequestSequence(state, sourceKey);
	// #1889: give the request a cancellation token. `withDeadline` only abandons
	// its await; aborting in the timeout branch below also sends `$/cancelRequest`
	// so repeated touches cannot leave an aging backlog inside the server.
	const requestStartedAt = Date.now();
	// #5487: the readiness the server had announced when this request left.
	const statusAtSend = state.serverStatus;
	const effectiveTimeoutMs = Math.max(
		1,
		Math.min(PULL_REQUEST_TIMEOUT_MS, budgetMs),
	);
	const pullAbort = new AbortController();
	const pullSettlement = { cancelled: false };
	const requestPromise = safeSendRequest<{
		kind?: string;
		resultId?: string;
		items?: LSPDiagnostic[];
		relatedDocuments?: Record<
			string,
			{ kind?: string; resultId?: string; items?: LSPDiagnostic[] }
		>;
	}>(
		state.connection,
		"textDocument/diagnostic",
		{
			textDocument: { uri },
			// #1667: name the source this request is for, so the server answers
			// from that source instead of its default one.
			...(identifier !== undefined && { identifier }),
			...(previousResultId !== undefined && { previousResultId }),
		},
		pullAbort.signal,
		pullSettlement,
	);
	try {
		// withDeadline is the backstop against a hung pull-mode server: without it
		// this await never settles unless the stream is destroyed. Bounded by the
		// smaller of the absolute ceiling and the caller's remaining wait budget.
		// On timeout the caught error yields `unavailable` below (never a false
		// `clean`), so it falls through to the push-wait/timeout backstop.
		const report = await withDeadline(
			untilAborted(requestPromise, abortSignal, PULL_ABORTED),
			{ ms: effectiveTimeoutMs },
		);

		if (report === PULL_ABORTED) {
			// #5097: the abort is the timeout's transition without its record. The
			// request is cancelled on the wire and tracked as abandoned, so a repeat
			// touch of a server that ignores the cancel does not stack a second pull
			// behind it (#1889); an Esc is no degradation, so no timeout telemetry,
			// no late-answer watch and no failure-history row. `unavailable`, never
			// `clean`: nothing was stored (#240).
			trackAbandonedPullRequest(state, sourceKey, requestPromise);
			pullAbort.abort();
			return { status: "unavailable" };
		}
		if (!report) {
			recordPullFailure(
				state,
				"textDocument/diagnostic",
				new Error("empty response"),
			);
			return { status: "unavailable" };
		}

		const now = Date.now();
		// #6073: dates the answer this source holds for a path, by the readiness the
		// request left under. The only writer of the pull time: an `unchanged` report
		// is a fresh answer too, so `getAllDiagnostics()` must not read the entry as
		// aging because the server had nothing new to say. One about a file this
		// client holds no pulled answer for dates nothing.
		const dateAnswer = (answered: string): void => {
			if (!state.documentPullDiagnostics.has(answered)) return;
			state.documentPullDiagnosticTimestamps.set(answered, now);
			const answer = pulledAnswer(state, answered, identifier);
			noteAnsweredUnder(state, answer, statusAtSend?.revision);
		};
		// #1667: two ways this answer can already be obsolete, and neither may
		// write. Report the round trip as unavailable - a superseded answer is not
		// evidence the file is clean (#240).
		//  - A resync landed while the request was in flight, so these findings
		//    describe content that no longer exists.
		//  - A LATER request for this same source has already been issued (an
		//    overlapping fan-out), so this answer is the stale loser and would
		//    clobber the newer result.
		if (
			pullGenerationFor(state, normalizedPath) !== generation ||
			!isNewestPullRequest(state, sourceKey, requestSequence)
		) {
			return { status: "unavailable" };
		}
		// #5487: an EMPTY report from a server that was still loading (or whose
		// readiness changed while this request was in flight) describes a workspace
		// it had not finished reading, so it is no answer: nothing is stored, and
		// every pull consumer (the touch wait, the `workspace/diagnostic/refresh`
		// re-pull, the sweeps) sees `unavailable`, never a clean file. Findings in
		// the report are findings whatever the status. See
		// {@link pullDiagnosticsWhenReady} for the wait that asks again.
		if (
			reportCarriesNothing(report) &&
			!pullAnswerIsSettled(state, statusAtSend)
		) {
			noteReadinessGate(state);
			return { status: "unavailable" };
		}
		// #1104/#1667: unchanged inherits this source's slice, never an empty
		// replacement. Only a full report supplies a new array to date.
		const full =
			report.kind === "unchanged"
				? undefined
				: normalizeLspDiagnostics(report.items ?? []);

		// A malformed related report can still fail this source. Do not publish
		// its primary answer, resultId or completion until processing succeeds.
		// #1531: related files are stored without a per-path version bump.
		let relatedCount = 0;
		if (report.relatedDocuments) {
			for (const [relatedUri, related] of Object.entries(
				report.relatedDocuments,
			)) {
				const relatedPath = uriToPath(relatedUri);
				const relatedNormalized = normalizeMapKey(relatedPath);
				// #6104: the primary report's own rule. An empty report whose request
				// did not stay settled is no answer, so it replaces nothing: neither a
				// finding nor an answer given since (#6073).
				if (
					reportCarriesNothing(related ?? {}) &&
					!pullAnswerIsSettled(state, statusAtSend)
				) {
					continue;
				}
				// #1667: a related document's report belongs to the SAME source as
				// the request that carried it, so it stores and inherits under that
				// source's key too.
				if (related?.kind === "unchanged") {
					relatedCount += pullSourceDiagnostics(
						state,
						relatedNormalized,
						identifier,
					).length;
				} else {
					const relatedItems = normalizeLspDiagnostics(related?.items ?? []);
					storePullSourceDiagnostics(
						state,
						relatedNormalized,
						identifier,
						relatedItems,
					);
					// #1104: a related document's diagnostics were NOT computed against
					// content we independently sent/fingerprinted (we never requested
					// it directly) — its binding stays honestly "unknown" rather than
					// borrowing the primary document's hash.
					state.diagnosticBindings.delete(relatedNormalized);
					relatedCount += relatedItems.length;
				}
				dateAnswer(relatedNormalized);
				if (related?.resultId !== undefined) {
					state.pullResultIds.set(
						pullSourceKey(relatedNormalized, identifier),
						related.resultId,
					);
				}
			}
		}

		if (full)
			storePullSourceDiagnostics(state, normalizedPath, identifier, full);
		const primaryCount =
			full?.length ??
			pullSourceDiagnostics(state, normalizedPath, identifier).length;
		dateAnswer(normalizedPath);
		if (report.resultId !== undefined) {
			state.pullResultIds.set(sourceKey, report.resultId);
		} else {
			state.pullResultIds.delete(sourceKey);
		}

		confirmPullAnswer(state, normalizedPath, full, round);
		state.documentPullOutcome = "answered";
		state.diagnosticEmitter.emit("diagnostics", normalizedPath);
		const totalCount = primaryCount + relatedCount;
		return totalCount > 0
			? { status: "found", count: totalCount, primaryCount }
			: { status: "clean" };
	} catch (err) {
		if (isPullTimeoutError(err, effectiveTimeoutMs)) {
			trackAbandonedPullRequest(state, sourceKey, requestPromise);
			pullAbort.abort();
			recordPullTimeoutTelemetry({
				scope: normalizedPath,
				identifier,
				effectiveBudgetMs: effectiveTimeoutMs,
				hadPreviousResultId: previousResultId !== undefined,
				elapsedMs: Date.now() - requestStartedAt,
				server: state.serverId,
			});
			armLateAnswerTelemetry({
				requestPromise,
				scope: normalizedPath,
				identifier,
				subject: sourceKey,
				requestStartedAt,
				server: state.serverId,
				settlement: pullSettlement,
			});
		}
		recordPullFailure(state, "textDocument/diagnostic", err);
		return { status: "unavailable" };
	}
}

function trackAbandonedPullRequest(
	state: LSPClientState,
	sourceKey: string,
	requestPromise: Promise<unknown>,
): void {
	if (!state.abandonedPullRequests) state.abandonedPullRequests = new Map();
	state.abandonedPullRequests.set(sourceKey, requestPromise);
	const release = () => {
		if (state.abandonedPullRequests?.get(sourceKey) === requestPromise) {
			state.abandonedPullRequests.delete(sourceKey);
		}
	};
	requestPromise.then(release, release);
}

/**
 * #1713: `withDeadline` rejects with this EXACT message (`clients/deadline-utils.ts`)
 * only when its own timer wins the race — every other rejection is the request
 * itself failing (bad params, dead connection, thrown by the server). Only the
 * timer-won case is a "the answer might still be coming" situation worth a
 * late-answer watch; a request that already failed fast has nothing further to
 * observe.
 */
function isPullTimeoutError(err: unknown, timeoutMs: number): boolean {
	return err instanceof Error && err.message === `Timeout after ${timeoutMs}ms`;
}

/**
 * #1713: every pull timeout emits exactly one bounded latency.log record — the
 * observability gap the issue names (the timeout's throw previously skipped
 * ALL telemetry for this site). Never throws: telemetry must not perturb the
 * timeout path, which has already decided to return `unavailable` regardless.
 *
 * #1743: routed through `emitBounded`. This phase takes NO rising-edge gate
 * and NO per-turn cap, which is the pre-existing behavior kept exactly: a
 * pull timeout costs at least the full budget (seconds), so the call cadence
 * already bounds the volume, unlike `navRequest` below. The helper still
 * supplies the identity discipline and the registry membership the sweep
 * checks.
 */
function recordPullTimeoutTelemetry(args: {
	scope: string;
	identifier: string | undefined;
	effectiveBudgetMs: number;
	hadPreviousResultId: boolean;
	elapsedMs: number;
	server: string;
}): void {
	// #1771: this record is written on a genuine failure path (a dispatched
	// pull that never answered), so per the bounded-telemetry rule
	// (`clients/bounded-telemetry.ts`) it needs a `ledgerKind`, not just the
	// detailed latency.log record. Before this it counted nothing in the
	// degradation ledger — every occurrence wrote a detail line, but nothing
	// tallied. No `risingEdgePer`: timeouts repeat and every one should count,
	// matching the pre-existing "no rising-edge gate" behavior for the
	// detailed record itself.
	emitBounded(
		"lsp_pull_diagnostic_timeout",
		`${args.server}::${args.scope}::${args.identifier ?? "bare"}`,
		{
			type: "phase",
			filePath: args.scope,
			durationMs: args.elapsedMs,
			metadata: {
				identifier: args.identifier ?? "bare",
				effectiveBudgetMs: args.effectiveBudgetMs,
				hadPreviousResultId: args.hadPreviousResultId,
				server: args.server,
			},
		},
		{
			ledgerKind: "lsp-pull-diagnostic-timeout",
			reason: `pull timeout on ${args.server} after ${args.elapsedMs}ms (budget ${args.effectiveBudgetMs}ms)`,
		},
	);
}

/**
 * #1713: a telemetry-only continuation on the ALREADY-abandoned request
 * promise. `withDeadline` only raced it against a timer — the request is still
 * live server-side — so if it eventually resolves, this is the only place that
 * ever finds out. Purely observational: it runs after the caller has already
 * moved on with `unavailable`, and it never writes into `state`.
 *
 * Bounded via the degradation-ledger convention (`incrementDegradationCount`,
 * chosen over a hand-rolled per-identity rising-edge Set): the ledger already
 * caps entries per kind and re-arms at `session_start`
 * (`resetDegradationLedger`, wired into `handleSessionStart`), so reusing it
 * avoids a second latch this fix would otherwise have to register and reset
 * itself. `subject` is the same `pullSourceKey` (path + identifier) the pull
 * path already uses, so the discriminating identity survives aggregation.
 *
 * Attaching `.then` here creates no timer, socket, or other handle — it only
 * observes a promise the request already created — so it cannot keep the
 * process alive a moment longer than that pending request already does.
 */
function armLateAnswerTelemetry(args: {
	requestPromise: Promise<unknown>;
	scope: string;
	identifier: string | undefined;
	subject: string;
	requestStartedAt: number;
	server: string;
	settlement: { cancelled: boolean };
}): void {
	args.requestPromise.then(
		() => {
			if (args.settlement.cancelled) return;
			try {
				const elapsedMs = Date.now() - args.requestStartedAt;
				// #1743: `emitBounded` counts every late answer in the ledger
				// under the same `pullSourceKey` subject as before, then writes
				// the record. No rising-edge gate, matching #1713's original
				// behavior: a late answer arrives at most once per abandoned
				// request, so the record count cannot exceed the timeout count.
				emitBounded(
					"lsp_pull_late_answer_discarded",
					args.subject,
					{
						type: "phase",
						filePath: args.scope,
						durationMs: elapsedMs,
						metadata: { identifier: args.identifier ?? "bare" },
					},
					{
						ledgerKind: "lsp-pull-late-answer",
						reason: `late pull answer discarded after ${elapsedMs}ms`,
					},
				);
			} catch {
				// Telemetry must never break the observed path.
			}
		},
		(err: unknown) => {
			// #1774: the abandoned request eventually REJECTED rather than
			// answering. Behavior is unchanged — the rejection is still
			// swallowed here, exactly as before — but "timeout then silence"
			// and "timeout then server rejection (e.g. ContentModified)" were
			// previously indistinguishable: `recordPullFailure` at request
			// time reports the FIRST failure only, and this rejection happens
			// strictly after that request already timed out, so it needs its
			// own record. Bounded via the degradation ledger, same shape as
			// the late-answer branch above, so this rejection cannot outpace
			// the timeout count that gates it.
			try {
				const elapsedMs = Date.now() - args.requestStartedAt;
				const candidate = err as { code?: unknown; message?: unknown };
				const code =
					typeof candidate?.code === "number" ||
					typeof candidate?.code === "string"
						? candidate.code
						: undefined;
				emitBounded(
					"lsp_pull_late_rejection",
					// #1774 review: prefix the server, same reason the timeout kind
					// does (#1771). The workspace call site's `subject` is the bare
					// `WORKSPACE_PULL_SCOPE` constant — without the server prefix,
					// two servers' abandoned-workspace-pull rejections would collapse
					// into one ledger subject and hide which server is storming.
					`${args.server}::${args.subject}`,
					{
						type: "phase",
						filePath: args.scope,
						durationMs: elapsedMs,
						metadata: {
							identifier: args.identifier ?? "bare",
							server: args.server,
							...(code !== undefined && { code }),
						},
					},
					{
						ledgerKind: "lsp-pull-late-rejection",
						reason: `late pull rejection ${elapsedMs}ms after timeout${code !== undefined ? ` (code ${code})` : ""}`,
					},
				);
			} catch {
				// Telemetry must never break the observed path.
			}
		},
	);
}

const PULL_FAILURE_HISTORY_LIMIT = 10;

function recordPullFailure(
	state: LSPClientState,
	method: LSPPullFailure["method"],
	failure: unknown,
): void {
	const candidate = failure as { code?: unknown; message?: unknown };
	const message =
		typeof candidate.message === "string" ? candidate.message : "";
	const unsupportedMessage =
		/^(?:method not found|unknown method|unsupported method)(?::|$)/i;
	const refused =
		candidate.code === -32601 ||
		candidate.code === "-32601" ||
		unsupportedMessage.test(message.trim());
	// #6014: every failed pull is counted, with one record per server and
	// method per session. A refusal was dropped here without a trace, so four
	// servers read as pull servers while refusing every pull.
	emitBounded(
		"lsp_pull_failed",
		`${state.serverId}::${method}`,
		{
			type: "phase",
			filePath: state.root,
			durationMs: 0,
			metadata: {
				server: state.serverId,
				method,
				refused,
				...((typeof candidate.code === "number" ||
					typeof candidate.code === "string") && { code: candidate.code }),
				message: message || String(failure),
			},
		},
		{
			ledgerKind: "lsp-pull-failed",
			reason: `${method} ${refused ? "refused" : "failed"}: ${message || String(failure)}`,
			risingEdgePer: "identity",
		},
	);
	if (refused) {
		// #6014: a server that refuses the document pull is a push server for
		// this session, whatever it advertised: the wait stops re-pulling it and
		// takes its publishes. `applyDynamicCapabilities` sets pull again while
		// a dynamic pull registration stands.
		if (method === "textDocument/diagnostic") {
			state.workspaceDiagnosticsSupport = {
				advertised: state.workspaceDiagnosticsSupport.advertised,
				mode: "push-only",
				workspaceDiagnostics: false,
				diagnosticProviderKind: "refused",
			};
			state.staticDiagnosticsMode = "push-only";
		}
		return;
	}
	if (
		method === "textDocument/diagnostic" &&
		state.documentPullOutcome !== "answered"
	)
		state.documentPullOutcome = "failed";
	state.pullFailureHistory.push({
		timestamp: Date.now(),
		method,
		...(typeof candidate.code === "number" || typeof candidate.code === "string"
			? { code: candidate.code }
			: {}),
		message:
			typeof candidate.message === "string"
				? candidate.message
				: String(failure),
	});
	if (state.pullFailureHistory.length > PULL_FAILURE_HISTORY_LIMIT) {
		state.pullFailureHistory.splice(
			0,
			state.pullFailureHistory.length - PULL_FAILURE_HISTORY_LIMIT,
		);
	}
}

/**
 * One project-wide `workspace/diagnostic` pull — a single request that returns
 * diagnostics for every document the server knows, instead of opening N files.
 * Returns per-file reports, or `undefined` on unsupported/dead/timeout/malformed
 * (caller falls back to the per-file path). `unchanged`-kind items carry no
 * diagnostics and are skipped, so a file absent from the result is "clean".
 */
export async function clientRequestWorkspaceDiagnostics(
	state: LSPClientState,
	budgetMs: number,
): Promise<
	| Array<{
			filePath: string;
			diagnostics: LSPDiagnostic[];
			contentHash?: string;
	  }>
	| undefined
> {
	if (!isClientAlive(state)) return undefined;
	if (!state.workspaceDiagnosticsSupport.workspaceDiagnostics) return undefined;
	// #5097: the abort of the call this pull runs under, read in the caller's own
	// async context like `pullDiagnosticSource`. An abort before the send claims
	// and sends nothing.
	const abortSignal = getAmbientAbortSignal();
	if (abortSignal?.aborted) return undefined;
	if (state.abandonedPullRequests?.has(WORKSPACE_PULL_SCOPE)) return undefined;
	// #1104: echo every resultId we hold from a PRIOR pull so the server can
	// answer `kind: "unchanged"` for files it hasn't recomputed, instead of
	// resending (and us re-hashing) every file on every sweep.
	const previousResultIds = Array.from(
		state.workspacePullResultCache.values(),
	).map((entry) => ({ uri: entry.uri, value: entry.resultId }));
	// #1773: same floor as `pullDiagnosticSource` — an exhausted budget here is
	// the SAME clamp-then-dispatch defect via a second entry point. Observed
	// live in the 2026-08-20 plegma dogfood session via
	// `lsp_workspace_diagnostics_start` (not just the `lens_diagnostics_full`
	// fan-out `pullDiagnosticSource` covers), so this call site needs its own
	// skip, not just a shared helper the caller happens to hit.
	if (budgetMs < PULL_MIN_USABLE_BUDGET_MS) {
		emitBounded(
			"lsp_pull_skipped_budget_exhausted",
			`${state.serverId}::${WORKSPACE_PULL_SCOPE}`,
			{
				type: "phase",
				filePath: WORKSPACE_PULL_SCOPE,
				durationMs: 0,
				metadata: {
					identifier: "bare",
					remainingBudgetMs: budgetMs,
					server: state.serverId,
				},
			},
			{
				ledgerKind: "lsp-pull-skipped-budget-exhausted",
				reason: `workspace pull skipped on ${state.serverId}: budget already exhausted (${budgetMs}ms remaining)`,
			},
		);
		return undefined;
	}
	// #1713: declared OUTSIDE the try so the catch below can still reach them —
	// same shape as `pullDiagnosticSource` above. Captured outside `withDeadline`
	// so a timeout still holds a live handle on the request for the late-answer
	// watch.
	const workspacePullStartedAt = Date.now();
	const workspacePullTimeoutMs = Math.max(1, budgetMs);
	const workspacePullAbort = new AbortController();
	const workspacePullSettlement = { cancelled: false };
	const workspaceRequestPromise = safeSendRequest<{
		items?: Array<{
			uri?: string;
			kind?: string;
			/** The document version the report is for; null when not open. */
			version?: number | null;
			resultId?: string;
			items?: LSPDiagnostic[];
		}>;
	}>(
		state.connection,
		"workspace/diagnostic",
		{ previousResultIds },
		workspacePullAbort.signal,
		workspacePullSettlement,
	);
	try {
		const report = await withDeadline(
			untilAborted(workspaceRequestPromise, abortSignal, PULL_ABORTED),
			{ ms: workspacePullTimeoutMs },
		);
		if (report === PULL_ABORTED) {
			// #5097: the abort is the timeout's transition without its records:
			// cancelled on the wire and tracked as abandoned, so a repeat pull of a
			// server that ignores the cancel does not stack a second one behind it
			// (#1889). An Esc is no degradation, so no timeout telemetry, no
			// late-answer watch and no failure-history row; nothing was stored, and
			// `undefined` is the unavailable answer, never a clean report (#240).
			trackAbandonedPullRequest(
				state,
				WORKSPACE_PULL_SCOPE,
				workspaceRequestPromise,
			);
			workspacePullAbort.abort();
			return undefined;
		}
		if (!report || !Array.isArray(report.items)) return undefined;
		const out: Array<{
			filePath: string;
			diagnostics: LSPDiagnostic[];
			contentHash?: string;
		}> = [];
		// #1669 review N1: ONE deadline, shared across every "unchanged, no
		// cached basis" fallback pull this call makes — not a fresh `budgetMs`
		// grant handed to EACH one. A refresh clears `workspacePullResultCache`,
		// so the very next sweep after a refresh can route every item down this
		// path; granting each one the full budget serially turned a bounded call
		// unbounded (measured: 6 files x 300ms budget = 1844ms; worst case is
		// the normal case — 2000 files x 30s). Mirrors the shared-budget shape
		// `runWorkspaceDiagnosticsSwept`'s `perFileMs` bounds each file to,
		// scoped to fallback pulls made from within THIS one call.
		const fallbackPullDeadline = Date.now() + Math.max(1, budgetMs);
		for (const item of report.items) {
			if (!item?.uri) continue;
			const filePath = uriToPath(item.uri);
			const normalizedPath = normalizeMapKey(filePath);
			if (item.kind === "unchanged") {
				// #1104: inherit the prior pull's diagnostics + content binding for
				// the SAME resultId basis — an "unchanged" report never carries
				// `items`, so without this a file the server confirmed unchanged
				// would silently drop out of the sweep result entirely.
				const prior = state.workspacePullResultCache.get(normalizedPath);
				if (!prior) {
					// #1669 review F4: no earlier basis to inherit (e.g. right after a
					// `workspace/diagnostic/refresh` cleared `workspacePullResultCache`)
					// — the server is answering "unchanged" against a resultId basis we
					// no longer hold, so there is nothing honest to report for this
					// file from THIS response. `continue`-ing here would make the file
					// silently absent from `out`, which the caller reads as "clean" —
					// a false clean for a file the server just told us it hasn't even
					// looked at freshly. Treat it as needs-full-pull: request the
					// per-file diagnostic directly instead.
					const remainingMs = fallbackPullDeadline - Date.now();
					if (remainingMs <= 0) {
						// #1669 review N1: the shared fallback-pull deadline is already
						// exhausted by earlier files in this same loop — bail WITHOUT
						// attempting a request (never fabricate clean; this file was
						// never actually asked about) and surface it as unavailable via
						// the same degradation ledger path as a real unavailable pull.
						incrementDegradationCount({
							kind: "lsp-pull-unconfirmed",
							subject: state.serverId,
							reason:
								"unchanged report with no workspacePullResultCache basis; the shared fallback-pull deadline was already exhausted by earlier files this sweep",
						});
						continue;
					}
					const outcome = await clientRequestPullDiagnostics(
						state,
						filePath,
						remainingMs,
						abortSignal,
					);
					if (outcome.status === "found") {
						out.push({
							filePath,
							diagnostics:
								state.documentPullDiagnostics.get(normalizedPath) ?? [],
							contentHash:
								state.diagnosticBindings.get(normalizedPath)?.contentHash,
						});
					} else if (outcome.status === "unavailable") {
						// Genuinely unconfirmed — never fabricate a clean result. Recorded
						// via the shared degradation ledger (AGENTS.md: repeated
						// degradations use incrementDegradationCount, not a hand-rolled
						// counter) so a server that keeps racing refresh against sweeps
						// is visible in aggregate instead of silently absorbed per-file.
						incrementDegradationCount({
							kind: "lsp-pull-unconfirmed",
							subject: state.serverId,
							reason:
								"unchanged report with no workspacePullResultCache basis, and the per-file fallback pull was unavailable",
						});
					}
					// "clean": genuinely clean, correctly absent from `out`.
					continue;
				}
				if (item.resultId !== undefined) {
					state.workspacePullResultCache.set(normalizedPath, {
						...prior,
						resultId: item.resultId,
					});
				}
				out.push({
					filePath,
					diagnostics: prior.diagnostics,
					contentHash: prior.contentHash,
				});
				continue;
			}
			// "full" (or a non-conforming server omitting `kind`, per the LSP
			// default) — recompute and re-fingerprint.
			const diagnostics = normalizeLspDiagnostics(item.items ?? []);
			// #3505 (b): bind the answer to the bytes pi-lens SENT the server, the
			// same `documentContentHashes` record the push binding (#1095) uses.
			// The #1104 disk read after the answer described the post-edit bytes
			// whenever the file was written while the server was answering, so the
			// pre-edit verdict was cached as bound to them. Only an open document
			// whose reported version is the one pi-lens last sent is bound; any
			// other answer (a file the server read itself, a lagging version) is
			// unbound, and the sweep does not cache it.
			const sent = state.openDocuments.has(normalizedPath)
				? state.documentContentHashes.get(normalizedPath)
				: undefined;
			const contentHash =
				sent !== undefined && sent.version === item.version
					? sent.hash
					: undefined;
			if (item.resultId !== undefined) {
				if (
					state.workspacePullResultCache.size >= WORKSPACE_PULL_RESULT_CACHE_MAX
				) {
					state.workspacePullResultCache.clear();
				}
				state.workspacePullResultCache.set(normalizedPath, {
					uri: item.uri,
					resultId: item.resultId,
					diagnostics,
					contentHash,
				});
			} else {
				state.workspacePullResultCache.delete(normalizedPath);
			}
			out.push({ filePath, diagnostics, contentHash });
		}
		return out;
	} catch (err) {
		if (isPullTimeoutError(err, workspacePullTimeoutMs)) {
			trackAbandonedPullRequest(
				state,
				WORKSPACE_PULL_SCOPE,
				workspaceRequestPromise,
			);
			workspacePullAbort.abort();
			recordPullTimeoutTelemetry({
				scope: WORKSPACE_PULL_SCOPE,
				identifier: undefined,
				effectiveBudgetMs: workspacePullTimeoutMs,
				hadPreviousResultId: previousResultIds.length > 0,
				elapsedMs: Date.now() - workspacePullStartedAt,
				server: state.serverId,
			});
			armLateAnswerTelemetry({
				requestPromise: workspaceRequestPromise,
				scope: WORKSPACE_PULL_SCOPE,
				identifier: undefined,
				subject: WORKSPACE_PULL_SCOPE,
				requestStartedAt: workspacePullStartedAt,
				server: state.serverId,
				settlement: workspacePullSettlement,
			});
		}
		recordPullFailure(state, "workspace/diagnostic", err);
		return undefined;
	}
}

/**
 * #5487: resolves true once the server is not (or no longer) loading, false when
 * `budgetMs` lapses first, the client dies or `signal` aborts. A server that
 * announced nothing is not loading. Listener, timer and abort listener are
 * removed on every exit: #5911, an abort used to release only the caller, and
 * the timer and status listener stayed until the next status or the budget
 * (up to 24.8 days at the ceiling).
 */
function waitForQuiescence(
	state: LSPClientState,
	budgetMs: number,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	if (state.serverStatus?.quiescent !== false) return Promise.resolve(true);
	if (budgetMs <= 0 || !isClientAlive(state) || signal?.aborted) {
		return Promise.resolve(false);
	}
	return new Promise<boolean>((resolve) => {
		const finish = (ready: boolean): void => {
			clearTimeout(timer);
			state.diagnosticEmitter.off(SERVER_STATUS_CHANGED, onChange);
			signal?.removeEventListener("abort", onAbort);
			resolve(ready);
		};
		const onChange = (): void => {
			if (!isClientAlive(state)) finish(false);
			else if (state.serverStatus?.quiescent !== false) finish(true);
		};
		const onAbort = (): void => finish(false);
		const timer = setTimeout(() => finish(false), budgetMs);
		state.diagnosticEmitter.on(SERVER_STATUS_CHANGED, onChange);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** {@link pullDiagnosticsWhenReady}: no settled answer before the deadline. */
const PULL_UNSETTLED = Symbol("pull-unsettled");

/**
 * The abort scope of the server-initiated refresh re-pull
 * (`workspace/diagnostic/refresh`): a signal nothing holds the controller of,
 * so the ambient abort reads "not aborted" whatever turn or tool call is
 * running when the server asks.
 */
const REFRESH_REPULL_SIGNAL = new AbortController().signal;

/**
 * #5487: was the server ready for the whole of a request that left when it had
 * announced `sentAt`? A server that announced nothing is, as today. One that
 * announced loading, or whose readiness changed in flight (its first notice
 * included), is not.
 */
function pullAnswerIsSettled(
	state: LSPClientState,
	sentAt: LSPClientState["serverStatus"],
): boolean {
	const now = state.serverStatus;
	return (
		sentAt?.revision === now?.revision &&
		now?.quiescent !== false &&
		now?.failed !== true
	);
}

/** #5487: loading or failed to load: no pull answer is a verdict yet. */
function serverNotReady(state: LSPClientState): boolean {
	return (
		state.serverStatus?.quiescent === false || !!state.serverStatus?.failed
	);
}

/** #6073: is an empty answer given at readiness revision `given` still evidence
 * of a clean file? Only while the server is ready and announced no loading or
 * failure since. Two ready revisions always have one between them; a first notice
 * of "ready" says what the silence before it did, so it counts as no change. */
function emptyAnswerStands(
	state: LSPClientState,
	given: number | undefined,
): boolean {
	// #6094 deliberately NOT gated on active progress here: this predicate
	// also settles waits, and gating it would make a touch wait out the
	// server's whole check inline (the #5485 trade #6094 refuses). The
	// progress downgrade lives at the touch verdict instead
	// (`progressServerIds` in clients/lsp/index.ts), where it costs no wait.
	return (
		!serverNotReady(state) &&
		(given ?? 1) === (state.serverStatus?.revision ?? 1)
	);
}

/** #6050: has the server yet to say it analyzed the version the path's stored
 * publish names (`emptyUntilAnalyzed`)? An empty set may then be the one it
 * publishes before the check. A later receipt still in its quiet window is the
 * answer the notice is about, so the stored one does not speak for it. */
function storedVersionAwaitsAnalysis(
	state: LSPClientState,
	normalizedPath: string,
): boolean {
	if (!getStrategy(state.serverId, state.launchVariant).emptyUntilAnalyzed)
		return false;
	const stored = state.diagnosticDocVersions?.get(normalizedPath);
	return (
		stored === undefined ||
		state.analyzedVersions?.get(normalizedPath) !== stored ||
		state.pendingDiagnostics.has(normalizedPath)
	);
}

/** #6073: {@link emptyAnswerStands} for what is stored for a path, asked when it
 *  is read. A finding is evidence at any readiness. The publish speaks for the
 *  whole file, and so do the pulls; each pull source is one part of the pulls'
 *  answer, so the oldest of them decides. */
function storedAnswerStands(
	state: LSPClientState,
	normalizedPath: string,
): boolean {
	const push = state.pushDiagnostics?.get(normalizedPath);
	return (
		// #6110: a partial empty push cannot replace a requested pull.
		(push !== undefined &&
			(!state.documentPullRequestedPaths?.has(normalizedPath) ||
				push.length > 0 ||
				state.workspaceDiagnosticsSupport.mode !== "pull" ||
				getStrategy(state.serverId, state.launchVariant).seedFirstPush) &&
			emptyAnswerStands(state, state.answeredUnder?.get(push)) &&
			!storedVersionAwaitsAnalysis(state, normalizedPath)) ||
		allPullSourcesCurrent(state, normalizedPath) ||
		getMergedDiagnosticsForPath(state, normalizedPath).length > 0
	);
}

/** #6114: an empty pull needs a current answer from every live source (#240). */
function allPullSourcesCurrent(
	state: LSPClientState,
	normalizedPath: string,
): boolean {
	const sources = state.documentPullDiagnosticsBySource?.get(normalizedPath);
	if (!sources?.size) return false;
	return pullDiagnosticSources(state).every((id) => {
		const answer = sources.get(id ?? BARE_PULL_SOURCE);
		return (
			answer !== undefined &&
			emptyAnswerStands(state, state.answeredUnder?.get(answer))
		);
	});
}

/** #6073: the only writer of {@link LSPClientState.answeredUnder}. */
function noteAnsweredUnder(
	state: LSPClientState,
	answer: LSPDiagnostic[] | undefined,
	given: number | undefined,
): void {
	if (answer) (state.answeredUnder ??= new WeakMap()).set(answer, given);
}

/** #6094: bounded active-token set (shape 9: tokens are the growing axis). */
const MAX_ACTIVE_PROGRESS_TOKENS = 32;

/**
 * #6094: is this client inside server-announced checking work? Only a
 * server whose strategy declares `workDoneProgress` is read this way:
 * the trait is the measured fact that its progress brackets its real
 * answer, so an empty answer under an active token is provisional.
 */
function hasActiveProgress(state: LSPClientState): boolean {
	if (!getStrategy(state.serverId, state.launchVariant).workDoneProgress)
		return false;
	return (state.activeProgressTokens?.size ?? 0) > 0;
}

/**
 * #6094 r13 (state table P3/P6): a receipt in the quiet window is the
 * check's publish on its way to the store. Between the server's progress
 * end and the store, the stored empty answer is the earlier pull, so a
 * reader that took it as the check's answer certified a file whose error
 * had already arrived. Same trait gate as {@link hasActiveProgress}.
 */
function hasPendingPublication(
	state: LSPClientState,
	normalizedPath: string,
): boolean {
	if (!getStrategy(state.serverId, state.launchVariant).workDoneProgress)
		return false;
	return state.pendingDiagnostics.has(normalizedPath);
}

/**
 * #6094 r13 (R13-WIN): see {@link LSPClientInfo.waitForStoredFindings}. It
 * listens on the same `"diagnostics"` event that stores and stamps a
 * publication, the stamp the late readers compare against their mark, so
 * the window wait and those readers read one store on one signal.
 */
function waitForStoredFindings(
	state: LSPClientState,
	normalizedPath: string,
	deadlineAt: number,
): Promise<void> {
	const holdsFinding = () =>
		getMergedDiagnosticsForPath(state, normalizedPath).length > 0;
	const remaining = deadlineAt - Date.now();
	if (holdsFinding() || remaining <= 0) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			state.diagnosticEmitter.off("diagnostics", onStored);
			resolve();
		};
		const onStored = (storedPath: string) => {
			if (normalizeMapKey(storedPath) === normalizedPath && holdsFinding())
				finish();
		};
		const timer = setTimeout(finish, remaining);
		timer.unref?.();
		state.diagnosticEmitter.on("diagnostics", onStored);
	});
}

/** #6094: record one `$/progress` notice. Malformed notices are ignored. */
function noteProgress(
	state: LSPClientState,
	params: { token?: unknown; value?: { kind?: unknown } } | undefined,
): void {
	const token = params?.token;
	if (typeof token !== "string" && typeof token !== "number") return;
	const key = String(token);
	const kind = params?.value?.kind;
	if (kind === "begin") {
		const tokens = (state.activeProgressTokens ??= new BoundedSet(
			MAX_ACTIVE_PROGRESS_TOKENS,
		));
		tokens.delete(key);
		tokens.add(key);
	} else if (kind === "end") {
		state.activeProgressTokens?.delete(key);
	}
}

/** #5487: the {@link LSPClientInfo.readinessBlock} answer for one client. */
function readinessBlockOf(
	state: LSPClientState,
): ServerReadinessBlock | undefined {
	// A dead server's last notice says nothing now: its lapse is a plain one,
	// never "still loading, retry shortly".
	if (!isClientAlive(state)) return undefined;
	const announced = state.serverStatus;
	if (announced?.quiescent === false) return { reason: "server-loading" };
	if (announced?.failed) {
		return {
			reason: "server-load-failed",
			...(announced.message !== undefined && { detail: announced.message }),
		};
	}
	return undefined;
}

/**
 * #5487: a pull report with no finding for the requested document. Decided on
 * that document's `items` alone: a loading server's `relatedDocuments` entry
 * says nothing about the file asked about, and an `unchanged` report (no
 * `items`) from an unsettled server is no answer either, so both are refused
 * with the empty ones and asked again once the server is ready.
 */
function reportCarriesNothing(report: { items?: unknown[] }): boolean {
	return (report.items?.length ?? 0) === 0;
}

/**
 * #5487: one pull that waits for the readiness the server announced. A server
 * that announced `experimental/serverStatus` answers an empty report while it
 * is still loading, which {@link pullDiagnosticSource} refuses to store: the
 * pull comes back `unavailable`. This asks again after quiescence, so the
 * answer the caller finally gets was given by a ready server. A server that
 * announced nothing passes straight through: one pull, two property reads.
 *
 * Returns {@link PULL_UNSETTLED} when `deadlineAt` passes first, the client
 * dies, or `readinessSignal` aborts: the caller reports an unanswered wait,
 * never a clean one, and reads which of those it was from state (#5911 r2).
 *
 * `readinessSignal` is the caller's abort combined with the race's cancel
 * (#5911): either ends the readiness wait as a lapse, never a verdict (#5097),
 * and takes its timer and status listener with it.
 */
async function pullDiagnosticsWhenReady(
	state: LSPClientState,
	filePath: string,
	budgetMs: number,
	deadlineAt: number,
	readinessSignal: AbortSignal | undefined,
): Promise<PullDiagnosticsOutcome | typeof PULL_UNSETTLED> {
	let requestBudgetMs = budgetMs;
	let waitedForReadiness = false;
	for (;;) {
		if (state.serverStatus?.quiescent === false) {
			waitedForReadiness = true;
			noteReadinessGate(state);
			const ready = await waitForQuiescence(
				state,
				deadlineAt - Date.now(),
				readinessSignal,
			);
			if (!ready) return PULL_UNSETTLED;
			requestBudgetMs = deadlineAt - Date.now();
		}
		const sentAt = state.serverStatus;
		const outcome = await clientRequestPullDiagnostics(
			state,
			filePath,
			requestBudgetMs,
			readinessSignal,
		);
		if (outcome.status === "found") return outcome;
		const settled = pullAnswerIsSettled(state, sentAt);
		if (!settled) waitedForReadiness = true;
		// A server that has just finished loading cancels the pulls it queued
		// (-32802, measured on rust-analyzer 1.99.1) and answers the next one, so
		// "unavailable" after a readiness wait is asked again, not read as a
		// silent server. Any other unavailable pull keeps today's handling.
		const retryAfterBeat =
			settled &&
			waitedForReadiness &&
			outcome.status === "unavailable" &&
			isClientAlive(state);
		if (settled && !retryAfterBeat) return outcome;
		// #5940 (F7): a caller that left, or a race that cancelled, ends the
		// loop before any retry. The pass after a sleep reaches this check too:
		// its pull sent nothing on the aborted signal.
		if (readinessSignal?.aborted) return PULL_UNSETTLED;
		// A workspace that failed to load stays failed until the user fixes it:
		// waiting out the budget for it would charge every touch the whole wait
		// for nothing. The caller reports it at once (`readinessBlock`).
		if (state.serverStatus?.failed && state.serverStatus.quiescent !== false) {
			noteReadinessGate(state);
			return PULL_UNSETTLED;
		}
		const remainingMs = deadlineAt - Date.now();
		if (remainingMs <= 0) return PULL_UNSETTLED;
		if (retryAfterBeat) {
			await new Promise((resolve) =>
				setTimeout(
					resolve,
					Math.min(PULL_DIAGNOSTICS_RETRY_INTERVAL_MS, remainingMs),
				),
			);
		}
		requestBudgetMs = deadlineAt - Date.now();
	}
}

/**
 * #5487: one `latency.log` record per server per session when diagnostics are gated
 * by the server's announced readiness; the ledger counts every occurrence under
 * `lsp-server-loading-gated`, so a server that keeps reloading is visible
 * without a record per touch.
 */
function noteReadinessGate(state: LSPClientState): void {
	const announced = state.serverStatus;
	const loadFailed =
		announced?.failed === true && announced.quiescent !== false;
	emitBounded(
		"lsp_server_loading_gated",
		// A failed load is its own rising edge: a server that failed after it
		// finished loading still gets its record.
		loadFailed ? `${state.serverId}:load-failed` : state.serverId,
		{
			filePath: state.root,
			durationMs: 0,
			metadata: {
				serverId: state.serverId,
				quiescent: announced?.quiescent,
				revision: announced?.revision,
				...(loadFailed && {
					loadFailed: true,
					...(announced?.message !== undefined && {
						message: announced.message,
					}),
				}),
			},
		},
		{
			ledgerKind: "lsp-server-loading-gated",
			reason: loadFailed
				? `${state.serverId}: workspace failed to load${announced?.message ? ` (${announced.message})` : ""}`
				: `${state.serverId}: pull held to the server's announced readiness`,
			risingEdgePer: "identity",
		},
	);
}

/** Why a `clientWaitForDiagnostics` call ended. #5895 r9: "cancelled" is a
 *  race loser (another answer won); "client-died" is a wait nobody can answer
 *  any more, which a consumer reads as unanswered. #5895 r10: "aborted" is
 *  the caller's own abort (the turn's Escape or a tool call's cancel), also
 *  unanswered. */
export type PushWaitOutcome =
	| "answered"
	| "deadline-expired"
	| "cancelled"
	| "client-died"
	| "aborted";

type PushWaitSettle = PushWaitOutcome | typeof PULL_REGISTERED;

export async function clientWaitForDiagnostics(
	state: LSPClientState,
	filePath: string,
	timeoutMs: number,
	options: {
		minVersion?: number;
		pullOnly?: boolean;
		pullSettleSource?: "pull" | "pull-warmup";
		/** See the client interface's `cancelSignal` (#5895 r6). */
		cancelSignal?: AbortSignal;
		/** See the client interface's `abortSignal` (#5911). */
		abortSignal?: AbortSignal | undefined;
		/** #6073: the deadline this call continues; only `enterAgain` sets it. */
		pushDeadlineAt?: number;
	} = {},
): Promise<PushWaitOutcome> {
	const normalizedPath = normalizeMapKey(filePath);
	// #5911: the caller's abort, read once for every phase of this wait. A
	// caller that captured its signal hands it over: the ambient slot is cleared
	// by the hook's `finally` once an Escape resolves the hook, so a read at arm
	// time can find it empty for a caller that did abort. #5940 F12: a caller
	// that passes the key, even as undefined, owns the answer: a touch that
	// captured no signal must not adopt another hook's Escape from the slot.
	const callerSignal =
		"abortSignal" in options ? options.abortSignal : getAmbientAbortSignal();
	/** #6073: run this wait again from the top, ending at the same deadline. */
	const enterAgain = (deadlineAt: number): Promise<PushWaitOutcome> =>
		clientWaitForDiagnostics(
			state,
			filePath,
			Math.max(0, deadlineAt - Date.now()),
			{ ...options, abortSignal: callerSignal, pushDeadlineAt: deadlineAt },
		);
	const minVersion = options.minVersion;
	const pullSettleSource = options.pullSettleSource ?? "pull";
	// Version coherence: a cached push is "stale" only when the server reported
	// the document version it computed against AND that version lags the latest
	// didChange we sent. This prevents serving diagnostics from a superseded
	// version as fresh (e.g. once the redundant double-push is collapsed and the
	// dispatch wait runs without a push-counter baseline — #203). Unknown version
	// (server omits it) is treated as current so version-less servers are
	// unaffected, and the timeout remains the backstop.
	const isVersionStale = (): boolean => {
		const cachedVersion = state.diagnosticDocVersions?.get(normalizedPath);
		if (cachedVersion === undefined) return false;
		const currentVersion = state.documentVersions?.get(normalizedPath);
		return currentVersion !== undefined && cachedVersion < currentVersion;
	};

	// #1531: a publication for another path can advance the global counter,
	// but cannot satisfy this wait's baseline.
	const versionsMatch = (): boolean =>
		(minVersion === undefined ||
			diagnosticsVersionForPath(state, normalizedPath) > minVersion) &&
		!isVersionStale();

	// #6114: a pull can land between the caller's send and this wait. Without
	// a caller baseline only a pull accepted during the wait is new.
	const pullBaseline = minVersion ?? state.diagnosticsVersion;
	const fresh = (answer: LSPDiagnostic[]) =>
		(state.pullAnswerVersions?.get(answer) ?? 0) > pullBaseline;
	const freshPullAnswer = (): LSPDiagnostic[] | undefined => {
		const union = state.documentPullDiagnostics.get(normalizedPath);
		if (!union) return undefined;
		if (union.length === 0)
			return fresh(union) && allPullSourcesCurrent(state, normalizedPath)
				? union
				: undefined;
		// A later empty slice rebuilds the union but leaves a sibling's finding intact.
		for (const slice of state.documentPullDiagnosticsBySource
			?.get(normalizedPath)
			?.values() ?? []) {
			if (slice.length > 0 && fresh(slice)) return slice;
		}
		return undefined;
	};
	// #4782: a later receipt in the quiet window must be read before the
	// stored answer can settle a wait.
	const laterReceiptPending = (): boolean =>
		state.pendingDiagnostics.has(normalizedPath);
	const settlePull = (startedAt: number): PushWaitOutcome => {
		logTypeScriptPullSettle(
			state,
			normalizedPath,
			Date.now() - startedAt,
			pullSettleSource,
		);
		return "answered";
	};
	let deferredPull: { startedAt: number; deadlineAt: number } | undefined;
	if (state.workspaceDiagnosticsSupport.mode === "pull") {
		// #240: an unavailable pull is not clean, even without a version baseline.
		// #1639: the settle operation's OWN clock — durationMs on the eventual
		// log record measures from here, never from didOpen (that stays in
		// metadata.elapsedSinceDidOpenMs, computed separately below).
		const pullSettleStartedAt = Date.now();
		// #5487: the whole call's budget, for the readiness gate below.
		const pullDeadlineAt = pullSettleStartedAt + timeoutMs;
		// #5911 r2: an unanswered pull phase says why it stopped, in the push
		// phase's words, read from state at the exit (state-table rows P2b to
		// P7): a dead client is "client-died" whatever else fired, then the
		// caller's own abort is "aborted", then the race's cancel "cancelled";
		// only a wait none of them ended lapsed. Every one of them was
		// "deadline-expired", so a death while the server loaded was charged a
		// timeout.
		const unansweredPullOutcome = (): PushWaitOutcome =>
			!isClientAlive(state)
				? "client-died"
				: callerSignal?.aborted
					? "aborted"
					: options.cancelSignal?.aborted
						? "cancelled"
						: "deadline-expired";
		const firstPull = await pullDiagnosticsWhenReady(
			state,
			filePath,
			timeoutMs,
			pullDeadlineAt,
			combineAbortSignals(callerSignal, options.cancelSignal),
		);
		// Still loading (or unsettled) when the wait ended: unanswered, so the
		// touch reads inconclusive, never clean.
		if (firstPull === PULL_UNSETTLED) return unansweredPullOutcome();
		let outcome = firstPull;
		if (outcome.status === "found") return settlePull(pullSettleStartedAt);
		let cleanGeneration =
			outcome.status === "clean"
				? pullGenerationFor(state, normalizedPath)
				: undefined;
		const heldUnder = state.serverStatus?.revision;

		const strategy = getStrategy(state.serverId, state.launchVariant);
		const retryBudgetMs =
			strategy.pullRetryBudgetMs > 0
				? Math.min(timeoutMs, strategy.pullRetryBudgetMs)
				: 0;
		const startedAt = Date.now();

		// Hold an answer that is not `found` for the retry budget, so a publish or
		// a readiness notice that follows still counts. A second pull is sent only
		// with PI_LENS_LSP_PULL_RETRY_INTERVAL_MS below the budget (both default to
		// 250 ms). #5911 r2: a caller that left ends the hold (a sleep already
		// running ends on its own). A death or a race cancel runs to the budget,
		// which sends nothing to a dead client; the push wait's arm settles it.
		while (
			outcome.status !== "found" &&
			// #6014: a refused pull made the server push-only
			// (`recordPullFailure`): no re-pull, the push wait below takes its
			// publishes.
			state.workspaceDiagnosticsSupport.mode === "pull" &&
			Date.now() - startedAt < retryBudgetMs &&
			!callerSignal?.aborted
		) {
			const remainingMs = retryBudgetMs - (Date.now() - startedAt);
			await new Promise((resolve) =>
				setTimeout(
					resolve,
					Math.min(PULL_DIAGNOSTICS_RETRY_INTERVAL_MS, remainingMs),
				),
			);
			const retryRemainingMs = retryBudgetMs - (Date.now() - startedAt);
			// Keep the full hold even when no usable retry fits before its end.
			if (retryRemainingMs < PULL_MIN_USABLE_BUDGET_MS) continue;
			outcome = await clientRequestPullDiagnostics(
				state,
				filePath,
				retryRemainingMs,
				callerSignal,
			);
			if (outcome.status === "clean")
				cleanGeneration = pullGenerationFor(state, normalizedPath);
		}
		// A refresh can withdraw the answer during the hold, and a newly
		// registered source can make a previously complete answer partial.
		const sawClean =
			cleanGeneration === pullGenerationFor(state, normalizedPath) &&
			(state.documentPullDiagnosticsBySource?.has(normalizedPath)
				? allPullSourcesCurrent(state, normalizedPath)
				: state.documentPullDiagnostics.has(normalizedPath) &&
					pullDiagnosticSources(state).length === 1);
		// #6073: loading or a failed load was announced during the hold and nothing
		// stored stands: the readiness gate above takes the next answer.
		if (
			!emptyAnswerStands(state, heldUnder) &&
			!storedAnswerStands(state, normalizedPath)
		) {
			noteReadinessGate(state);
			return enterAgain(pullDeadlineAt);
		}
		if (outcome.status === "found" || sawClean)
			return settlePull(pullSettleStartedAt);
		// #5097: an abort that cut the pull leaves nothing to wait for.
		if (callerSignal?.aborted) return unansweredPullOutcome();
		const pending = laterReceiptPending();
		if (options.pullOnly || pending) {
			const replacement = freshPullAnswer();
			if (pending && replacement?.length === 0) {
				// Neither wait gets a second budget to drain a later publish.
				deferredPull = {
					startedAt: pullSettleStartedAt,
					deadlineAt: pullDeadlineAt,
				};
			} else if (options.pullOnly) {
				return replacement
					? settlePull(pullSettleStartedAt)
					: unansweredPullOutcome();
			}
		}
	}

	// #6013: a publish that named the document version is the server's answer
	// for the bytes it was sent, an empty one included. typos stores its
	// versioned empty answer 1 ms after the send, before this wait arms, so
	// requiring findings left every clean edit on its 1500 ms deadline. An
	// unversioned empty publish proves no version, so it still waits. Only a
	// wait that sent a version (`minVersion`) can settle on it: a dependent's
	// version does not move when its dependency changes, so a wait with no
	// baseline would read an empty answer the dependency change made stale.
	const readyAtArm =
		deferredPull !== undefined ||
		(versionsMatch() &&
			(getMergedDiagnosticsForPath(state, normalizedPath).length > 0 ||
				(minVersion !== undefined &&
					state.diagnosticDocVersions?.has(normalizedPath) === true) ||
				freshPullAnswer() !== undefined));

	if (readyAtArm && !laterReceiptPending()) return "answered";
	// #4785 F4: a wait resolves before its deadline only while an answer for
	// the path is stored. The touch reads "no answer" only from a wait that ran
	// to its budget (clients/lsp/index.ts), so an early resolve on a store a
	// clear removed read as a confirmed clean.
	const answerStored = (): boolean => {
		// A stored push can answer an ordinary wait, never a pull-only one.
		if (deferredPull && options.pullOnly)
			return freshPullAnswer() !== undefined;
		return (
			versionsMatch() &&
			storedAnswerStands(state, normalizedPath) &&
			(state.pushDiagnostics.has(normalizedPath) ||
				!!state.documentPullDiagnostics.get(normalizedPath)?.length ||
				freshPullAnswer() !== undefined)
		);
	};
	const answerCanSettle = (): boolean => {
		// A replacement can arrive after arm, even in the last quiet window.
		if (
			laterReceiptPending() &&
			(deferredPull || freshPullAnswer()?.length === 0)
		)
			return false;
		return answerStored();
	};

	const deadlineAt = deferredPull?.deadlineAt ?? options.pushDeadlineAt;
	const pushBudgetMs =
		deadlineAt === undefined ? timeoutMs : Math.max(0, deadlineAt - Date.now());
	const pushDeadlineAt = Date.now() + pushBudgetMs;
	const settled = await new Promise<PushWaitSettle>((resolve) => {
		// #5895 r8: die-then-arm. The r7 cancel walk runs from
		// `disposeClientConnection`, which is latched by then — a wait armed
		// after the client died would otherwise have no exit left but its own
		// clamped deadline (up to 24.8 days). Settle "client-died" at once,
		// before any listener, timer or `pendingPushWaits` registration.
		if (!isClientAlive(state)) {
			resolve("client-died");
			return;
		}
		let debounceTimer: ReturnType<typeof setTimeout> | undefined;
		/** A settle came due while a later receipt was pending: the early
		 * return above, or the quiet window below. */
		let settleDeferred = readyAtArm;
		// #5895 r10 (CodeRabbit AKf0J): the caller's own abort (the turn's
		// Escape, a tool call's cancel), the signal the pull phase above already
		// honours, ends the wait beside the race's cancel. Without it an Escape
		// left this wait on its deadline: up to 24.8 days at the clamped ceiling.
		// #5911: `callerSignal` is the one read at the call's start.
		const cancelSignal = combineAbortSignals(
			options.cancelSignal,
			callerSignal,
		);

		const finish = (outcome: PushWaitSettle = "answered"): void => {
			// #5940 F2: push-only failures use the same bounded readiness record.
			if (readinessBlockOf(state)?.reason === "server-load-failed")
				noteReadinessGate(state);
			if (debounceTimer) clearTimeout(debounceTimer);
			state.diagnosticEmitter.off("diagnostics", onDiagnostics);
			state.diagnosticEmitter.off(PENDING_RECEIPT_DROPPED, onReceiptDropped);
			state.diagnosticEmitter.off(PULL_REGISTERED, onPullRegistered);
			state.diagnosticEmitter.off(SERVER_STATUS_CHANGED, finishAfterFailedLoad);
			clearTimeout(timeout);
			cancelSignal?.removeEventListener("abort", onAborted);
			state.pendingPushWaits.delete(shutdownCancel);
			resolve(outcome);
		};

		// #5895 r6: the #707 touchFile sync confirm that won the race aborts
		// this losing wait (its deadline timer could otherwise sit referenced
		// for the whole clamped budget, up to 24.8 days). The abort is a cancel,
		// not a timeout: no budget-exhaustion record, no stale-answer marking.
		// When the sync confirm fails the racer parks and this wait decides on
		// its own budget — the signal is never armed there.
		// A caller abort is "aborted", never the race loser's "cancelled":
		// nobody answered this caller, so the touch reads it as unanswered.
		const onAborted = (): void => {
			finish(callerSignal?.aborted === true ? "aborted" : "cancelled");
		};

		// #5895 r7: the shutdown/kill/crash teardown reaches this wait through
		// `disposeClientConnection`'s `pendingPushWaits` walk (state-table row
		// 5). Same cleanup as the race signal above: the deadline, the debounce
		// and both listeners clear. The outcome differs (#5895 r9): nobody
		// answered, so the wait settles "client-died", which the touch reads
		// as unanswered — never "cancelled", which a race loser settles and
		// the touch reads as harmless.
		const shutdownCancel = (): void => {
			finish("client-died");
		};
		state.pendingPushWaits.add(shutdownCancel);

		// A failed load withdraws the deferred clean answer. A viable finding,
		// even one that cannot settle until a later receipt drops, keeps the wait open.
		const finishAfterFailedLoad = (): void => {
			if (
				deferredPull &&
				readinessBlockOf(state)?.reason === "server-load-failed" &&
				!answerStored() &&
				(options.pullOnly ||
					!state.pendingDiagnostics.get(normalizedPath)?.hasEligibleFinding())
			)
				finish("deadline-expired");
		};

		const onDiagnostics = (fp: string) => {
			if (normalizeMapKey(fp) !== normalizedPath) return;
			if (!versionsMatch()) return;
			if (debounceTimer) clearTimeout(debounceTimer);

			// Adaptive debounce: use time since last push to compute remaining
			// wait instead of always waiting the full debounce window.
			const strategy = getStrategy(state.serverId, state.launchVariant);
			const hit = state.pushDiagnosticTimestamps.get(normalizedPath);
			const timeSincePush = hit ? Date.now() - hit : Infinity;
			const remaining = Math.max(0, strategy.debounceMs - timeSincePush);

			debounceTimer = setTimeout(() => {
				debounceTimer = undefined;
				// #4782: a later receipt is pending; its store re-arms this window.
				if (laterReceiptPending()) {
					settleDeferred = true;
					return;
				}
				// If the stored answer no longer counts, wait for another unless
				// a failed load has left nothing eligible to answer the deferral.
				if (answerCanSettle()) finish();
				else finishAfterFailedLoad();
			}, remaining);
		};

		// #4782: the pending receipt this wait deferred to was dropped unstored
		// (superseded, or refused from a rule-less scanner), so the wait decides
		// as it would have without that receipt: on the stored answer, if a clear
		// has not removed it since (#4785 F4). A failed load may now have no
		// eligible finding left to wait for.
		const onReceiptDropped = (fp: string) => {
			if (normalizeMapKey(fp) !== normalizedPath) return;
			if (settleDeferred && answerCanSettle()) finish();
			else finishAfterFailedLoad();
		};

		const onPullRegistered = (): void => finish(PULL_REGISTERED);
		if (deferredPull)
			state.diagnosticEmitter.on(SERVER_STATUS_CHANGED, finishAfterFailedLoad);
		state.diagnosticEmitter.on("diagnostics", onDiagnostics);
		state.diagnosticEmitter.on(PENDING_RECEIPT_DROPPED, onReceiptDropped);
		state.diagnosticEmitter.on(PULL_REGISTERED, onPullRegistered);

		const timeout = setTimeout(() => {
			const answered = answerCanSettle();
			if (
				!answered &&
				state.pushDiagnostics.has(normalizedPath) &&
				!laterReceiptPending() &&
				storedVersionAwaitsAnalysis(state, normalizedPath)
			)
				recordDegradationOnce({
					kind: "lsp-empty-publish-not-analyzed",
					subject: state.serverId,
					reason:
						"the server published an empty set and never said it analyzed the file, so the check reads unconfirmed",
					metadata: { filePath: normalizedPath },
				});
			finish(answered ? "answered" : "deadline-expired");
		}, pushBudgetMs);

		if (cancelSignal) {
			if (cancelSignal.aborted) onAborted();
			else cancelSignal.addEventListener("abort", onAborted, { once: true });
		}
	});
	if (deferredPull && options.pullOnly && settled === "answered")
		return settlePull(deferredPull.startedAt);
	// #6073: armed for a publish, and the server now answers pulls: the pull
	// branch decides by its own rules, and a failed pull comes back here.
	return settled === PULL_REGISTERED ? enterAgain(pushDeadlineAt) : settled;
}

/**
 * #5974: the URI this client names `filePath` by: the URI it was opened under,
 * else the path spelled under the client's root. The root is a path identity
 * (#5954), while a caller may spell the file through a link or an 8.3 short
 * name (`C:\Users\RUNNER~1\...`). Sent as spelled, a module created
 * through pi-lens and a `pyrightconfig.json` created after start never cleared
 * pyright's missing-import finding: its watched-files events named a path
 * outside the workspace (Windows smoke run 48298666749, and a symlinked
 * workspace on Linux). A spelling already inside the root is kept, so an
 * in-tree link still names the file where the project sees it; a file outside
 * the root either way keeps its spelling too.
 */
function documentUri(
	state: LSPClientState,
	filePath: string,
	normalizedPath = normalizeMapKey(filePath),
): string {
	const open = state.openDocumentUris?.get(normalizedPath);
	if (open !== undefined) return open;
	if (relativeInside(state.root, filePath) !== undefined)
		return pathToUri(filePath);
	const underRoot = join(
		realpathOrResolve(dirname(filePath)),
		basename(filePath),
	);
	return pathToUri(
		relativeInside(state.root, underRoot) !== undefined ? underRoot : filePath,
	);
}

/**
 * Queue a watched-files change for a file this client did not learn about
 * through textDocument/didOpen or didChange — an external bash write/delete,
 * or any other disk change outside the open-document sync path (#1668).
 * Shares `handleNotifyOpen`'s per-client debounced queue (#271), so a burst
 * of external changes coalesces into one notification per debounce window
 * instead of flooding the server with one per file.
 */
export function handleNotifyExternalChange(
	state: LSPClientState,
	filePath: string,
	type: number,
): void {
	if (!isClientAlive(state)) return;
	const normalizedPath = normalizeMapKey(filePath);
	const uri = documentUri(state, filePath, normalizedPath);
	enqueueWatchedChange(state, normalizedPath, uri, type);
}

/**
 * #4320: queue a watched-files change and keep the client's Created memory in
 * step: an on-disk Created is remembered, a Deleted forgets the path.
 */
function enqueueWatchedChange(
	state: LSPClientState,
	normalizedPath: string,
	uri: string,
	type: number,
	onDisk = true,
	birthMs?: number,
): void {
	if (type === FILE_CREATED && onDisk) {
		const id = (state.nextCreationId ?? 0) + 1;
		state.nextCreationId = id;
		state.createdAnnounced?.set(normalizedPath, id);
		state.unrefreshedCreations?.set(normalizedPath, {
			id,
			birthMs: birthMs ?? Date.now(),
			attempts: 0,
		});
	} else if (type === FILE_DELETED) {
		state.createdAnnounced?.delete(normalizedPath);
		state.unrefreshedCreations?.delete(normalizedPath);
		state.reportedMissingModules?.delete(normalizedPath);
	}
	if (
		type === FILE_CREATED &&
		!state.openDocuments.has(normalizedPath) &&
		getStrategy(state.serverId, state.launchVariant).skipUnopenedCreatedWatch
	) {
		// #6046 CR1: preserve watchQueue's onCreated bookkeeping when the wire
		// notification is omitted so stale workspace-diagnostics-cache entries
		// still invalidate and pending project refreshes still fire.
		noteWorkspaceFileCreated(state.serverId, state.root, [uriToPath(uri)]);
		refreshProjectForCreations(state);
		return;
	}
	state.watchQueue.enqueue(uri, type);
}

/**
 * #5835: remember which modules a current publication reports missing for
 * `normalizedPath` (a clean answer forgets them), then reload for a creation
 * those names answer. Names past `MISSING_MODULE_NAMES_MAX` are not kept: a
 * creation of one of them reloads nothing, and the first path that overflows
 * records it once per server.
 */
function trackMissingModules(
	state: LSPClientState,
	normalizedPath: string,
	diagnostics: ReadonlyArray<{ code?: string | number; message: string }>,
): void {
	const { names, dropped } = missingModuleNames(diagnostics);
	if (dropped > 0) {
		recordDegradationOnce({
			kind: "lsp-missing-module-names-capped",
			subject: state.serverId,
			reason: `dropped ${dropped} module names past the cap of ${MISSING_MODULE_NAMES_MAX} names or ${MISSING_MODULE_NAMES_CHARS_MAX} characters on one path; a creation of a dropped name does not reload the project`,
		});
	}
	if (names.length === 0) {
		state.reportedMissingModules?.delete(normalizedPath);
		return;
	}
	state.reportedMissingModules?.set(normalizedPath, names);
	refreshProjectForCreations(state);
}

/** #5835: paths named in one `lsp_project_refresh` row. */
const PROJECT_REFRESH_RECORD_MAX_FILES = 20;

/** #5835: maximum project reload attempts per creation (initial + one retry). */
const PROJECT_REFRESH_MAX_ATTEMPTS = 2;

/** #5835: one pending creation awaiting a successful project reload. */
interface UnrefreshedCreation {
	readonly id: number;
	readonly birthMs: number;
	/** Reload attempts already sent for this creation (0 = none, 1 = one failed). */
	readonly attempts: number;
}

interface TakenCreation {
	readonly file: string;
	readonly id: number;
	readonly birthMs: number;
	readonly attempts: number;
}

function takeAndSendProjectRefresh(
	state: LSPClientState,
	pending: BoundedFifoMap<string, UnrefreshedCreation>,
	files: readonly string[],
): void {
	const taken: TakenCreation[] = [];
	for (const file of files) {
		const entry = pending.get(file);
		if (!entry) continue;
		pending.delete(file);
		taken.push({
			file,
			id: entry.id,
			birthMs: entry.birthMs,
			attempts: entry.attempts + 1,
		});
	}
	if (taken.length === 0) return;
	void sendProjectRefresh(state, taken);
}

/**
 * #5835: send tsserver `reloadProjects` when the server reports a module
 * missing that this client announced as Created (`swallowed-creation.ts`).
 * Called where a creation reaches the server, so the reload precedes the next
 * send of an importer; and on each publication that reports a missing module,
 * for an importer the server first diagnoses afterwards.
 *
 * Not awaited: tsserver answers requests in order, so a later document send is
 * read after the reload. The server republishes nothing by itself, so the
 * cached answers that depend on the paths are refused once it answers.
 */
function refreshProjectForCreations(state: LSPClientState): void {
	const pending = state.unrefreshedCreations;
	const reported = state.reportedMissingModules;
	if (!pending?.size || !reported?.size) return;
	if (!state.advertisedCommands.has(TSSERVER_REQUEST_COMMAND)) return;
	const files = creationsReportedMissing(pending.keys(), reported.values());
	if (files.length === 0) return;
	takeAndSendProjectRefresh(state, pending, files);
}

/**
 * #5835: whether a first open could owe a project reload: a creation is
 * pending and the server can be asked. Read live (after the stat await a
 * creation may have been announced), and before it only to spare a silent open
 * its stat.
 */
function mayRefreshForFirstOpen(state: LSPClientState): boolean {
	return (
		Boolean(state.unrefreshedCreations?.size) &&
		state.advertisedCommands.has(TSSERVER_REQUEST_COMMAND)
	);
}

/**
 * #5835: before a never-opened document's first `didOpen`, reload the project
 * when the document may already have failed the lookup of a pending creation:
 * it imports the creation's stem and its mtime is not newer than the
 * creation's birth, so tsserver could have loaded these bytes from its
 * configured project before the module existed. `reportedMissingModules`
 * holds nothing for a document pi-lens never opened, so the reload is sent
 * ahead of `didOpen` to make the first answer clean instead of one stale
 * TS2307. A document edited after the creation (or not on disk) has no such
 * lookup: the publication reload covers it if the server still reports a miss.
 * A failed reload restores the creation for one retry (max 2 attempts total),
 * and the document's own creation is not an importer predating itself.
 */
function refreshProjectForFirstOpen(
	state: LSPClientState,
	normalizedPath: string,
	content: string,
	importerMtimeMs: number,
): void {
	const pending = state.unrefreshedCreations;
	if (!pending) return;
	const predated: string[] = [];
	for (const [file, entry] of pending) {
		if (file === normalizedPath) continue;
		const { verdict } = freshnessFromMtime({
			mtimeMs: importerMtimeMs,
			referenceMs: entry.birthMs,
			// Both come from one filesystem (or the announcement clock, which the
			// coarse mtime never leads): no skew to forgive, and the default
			// 50 ms would read an importer written in the same batch as the
			// module as one that predates it.
			toleranceMs: 0,
		});
		if (verdict === "fresh") predated.push(file);
	}
	// Could not tell what it imports: no speculative reload; the publication
	// reload repairs a stale answer.
	const imported = importedModuleNames(content, normalizedPath);
	if (!imported) return;
	const files = creationsReportedMissing(predated, [imported]);
	if (files.length === 0) return;
	takeAndSendProjectRefresh(state, pending, files);
}

/** One `lsp_project_refresh` row per reload, naming the creations it answers. */
async function sendProjectRefresh(
	state: LSPClientState,
	taken: readonly TakenCreation[],
): Promise<void> {
	const files = taken.map((entry) => entry.file);
	const startedAt = Date.now();
	let ok = false;
	let failure: string | undefined;
	try {
		// No ambient abort signal: this call can run inside a touch's async
		// context, and an aborted turn must not cancel the server's repair.
		const response = await safeSendRequest<{ success?: boolean }>(
			state.connection,
			"workspace/executeCommand",
			{
				command: TSSERVER_REQUEST_COMMAND,
				arguments: ["reloadProjects", {}],
			},
			undefined,
			undefined,
			{ timeoutMs: EXECUTE_COMMAND_TIMEOUT_MS, cancel: true },
		);
		ok = response?.success === true;
	} catch (cause) {
		// none: the failure is carried by the `lsp_project_refresh` row below.
		failure = String(cause);
	}
	if (ok) {
		noteWorkspaceFileCreated(state.serverId, state.root, files);
	} else if (isClientAlive(state)) {
		const pending = state.unrefreshedCreations;
		for (const { file, id, birthMs, attempts } of taken) {
			// Drop a stale failure if the file was deleted or superseded by a newer creation.
			if (state.createdAnnounced && state.createdAnnounced.get(file) !== id) {
				continue;
			}
			if (attempts < PROJECT_REFRESH_MAX_ATTEMPTS) {
				pending?.set(file, { id, birthMs, attempts });
			} else {
				recordDegradationOnce({
					kind: "lsp-project-refresh-retries-exhausted",
					subject: file,
					reason: `project reload failed ${attempts} times on ${state.serverId}; creation retry budget spent${failure ? ` (${failure})` : ""}`,
				});
			}
		}
	}
	logLatency({
		type: "phase",
		phase: "lsp_project_refresh",
		filePath: state.root,
		durationMs: Date.now() - startedAt,
		metadata: {
			serverId: state.serverId,
			ok,
			fileCount: files.length,
			files: files.slice(0, PROJECT_REFRESH_RECORD_MAX_FILES),
			...(failure !== undefined && { failure }),
		},
	});
}

/**
 * #4320: the change type for a path that exists on disk. Created only when
 * the path is newer than this client (`watchedTypeForOpen` over its path
 * birth) and this client has not announced it before; Changed otherwise,
 * including when the path's birth is unknown.
 */
function watchedTypeForExisting(
	state: LSPClientState,
	normalizedPath: string,
	info: BirthStat,
): number {
	// #4368 r1 row 13: the path, so a module moved into place (old inode)
	// answers with when pi-lens first saw it present.
	const birth = pathBirthtimeMs(info, normalizedPath);
	if (birth === undefined) return FILE_CHANGED;
	if (watchedTypeForOpen(birth, state.startedAtMs) !== FILE_CREATED) {
		return FILE_CHANGED;
	}
	return state.createdAnnounced?.has(normalizedPath)
		? FILE_CHANGED
		: FILE_CREATED;
}

async function handleAnnounceCreated(
	state: LSPClientState,
	entries: ReadonlyArray<{ filePath: string; stat: BirthStat }>,
): Promise<void> {
	if (!isClientAlive(state)) return;
	const didCreateUris: string[] = [];
	for (const { filePath, stat: info } of entries) {
		const normalizedPath = normalizeMapKey(filePath);
		if (watchedTypeForExisting(state, normalizedPath, info) !== FILE_CREATED) {
			continue;
		}
		const uri = documentUri(state, filePath, normalizedPath);
		enqueueWatchedChange(
			state,
			normalizedPath,
			uri,
			FILE_CREATED,
			true,
			pathBirthtimeMs(info, normalizedPath),
		);
		// The filters come from the predicate that derives
		// operationSupport.didCreateFiles (isFileOperationRegistrationOptions),
		// so a match implies the capability, as for didRenameFiles.
		if (
			await fileOperationFiltersMatch(
				state.fileOperationFilters?.didCreate,
				uri,
				uri,
				filePath,
				filePath,
			)
		) {
			didCreateUris.push(uri);
		}
	}
	if (didCreateUris.length > 0 && isClientAlive(state)) {
		await safeSendNotification(state.connection, "workspace/didCreateFiles", {
			files: didCreateUris.map((uri) => ({ uri })),
		});
	}
	state.watchQueue.flushIfCreated();
}

/** #3482: a didSave to a `rescansOnSave` server (opengrep) brings one more
 * publication that answers no send, so the path expects it. Raised before the
 * save is written, so the rescan can never land first and be absorbed by the
 * cap. */
function expectSaveRescan(state: LSPClientState, normalizedPath: string): void {
	if (!getStrategy(state.serverId, state.launchVariant).rescansOnSave) return;
	const beyond = state.expectedPublicationsBeyondSends;
	beyond?.set(normalizedPath, (beyond.get(normalizedPath) ?? 0) + 1);
}

/**
 * #4532 gap 9 round 5: a standalone save whose notification did not leave gives
 * its rescan expectation back.
 *
 * Before round 5 the expectation was never given back, because a save that
 * failed to leave did so on a dead connection and a dead client's backlog no
 * longer binds (`captureAuxPublicationBacklog`). That is no longer the only
 * failure: `saveDebouncedPush` retries a save the client survived, and the retry
 * raises its own expectation. Keeping the failed attempt's leaves a SURPLUS,
 * which binds the path to one more publication than arrives and withholds the
 * one the retry does produce (#3482's surplus shape, `late-auxiliary-findings`
 * `REPLAY-SAVE-RESCAN`).
 */
function giveBackSaveRescan(
	state: LSPClientState,
	normalizedPath: string,
): void {
	const beyond = state.expectedPublicationsBeyondSends;
	const current = beyond?.get(normalizedPath);
	if (beyond && current !== undefined && current > 0)
		beyond.set(normalizedPath, current - 1);
}

/**
 * #3405: tell the server the document it just received is the file's saved
 * on-disk state.
 *
 * pi-lens has no unsaved-buffer concept — every notification it sends carries
 * bytes read from disk — so a save-triggered server is the one class of server
 * this client could never reach: `CLIENT_CAPABILITIES` has advertised
 * `synchronization.didSave` since #278 and no caller emitted one, so Expert
 * (whose ONLY whole-project recompile trigger is didSave —
 * `expert-lsp/expert@6bbad8c` `apps/expert/lib/expert/state.ex:243-257`)
 * published nothing for an edit made through pi-lens.
 *
 * Sent ONLY when the caller declared this touch a save (`saved`) AND the server
 * declared `textDocumentSync.save`; `includeText` decides whether the text
 * rides along. Both gates fail closed: an undeclared notification is the #278
 * class of hazard, and a save claimed for content whose didOpen/didChange never
 * left the process would tell the server to diagnose bytes it does not have —
 * so every call site below sends this only after its own content notification
 * returned `true` from `safeSendNotification`, and never for a document this
 * client has not opened.
 */
async function sendDidSave(
	state: LSPClientState,
	normalizedPath: string,
	uri: string,
	content?: string,
	onlyIfOwed = false,
): Promise<boolean> {
	const save = state.saveOptions;
	if (!save || !isClientAlive(state)) return false;
	// A standalone caller can follow an unsuccessful open, which has no record.
	const covered = state.documentContentHashes.get(normalizedPath);
	// R7: a queued duplicate is satisfied only by an already landed save.
	if (onlyIfOwed && covered && covered.savedHash === covered.hash) return true;
	// #6218: a server that handles a save ahead of the change sent before it
	// gets the save once it has answered that change, never in the same breath:
	// `releaseHeldSave` sends it on the first publish stamped with the record's
	// version. The save is owed, not lost, so the caller reads it as sent.
	if (covered?.changeUnanswered === true) {
		// The queue's owed-save call carries no text; the record's version is
		// unchanged, so the text already held is these bytes.
		covered.heldSave = { uri, content: content ?? covered.heldSave?.content };
		return true;
	}
	// #6222 r5: any save that goes out for this record is the held one (a
	// queued owed save can take the release's place), so it carries the held
	// text and consumes it; a textless save makes fsautocomplete throw.
	const text = content ?? covered?.heldSave?.content;
	if (covered) covered.heldSave = undefined;
	expectSaveRescan(state, normalizedPath);
	// #3405 r2 (M3406-1): `text` is a SECOND full copy of bytes the server was
	// just handed, so it is the one payload here that can be file-sized. The
	// explicit `lsp_diagnostics` writer reads whole files with no bound of its
	// own, so without this the same 32MB string would be framed twice. Bound it
	// at the shared seam both writers pass through rather than at either caller.
	//
	// Omitting `text` is what the contract tolerates, and it is not a lost save:
	// `DidSaveTextDocumentParams.text` is OPTIONAL ("Optional the content when
	// saved") in the spec, FsAutoComplete — the one `includeText: true` server in
	// the registry — types it `string option` and, given `None`, keeps the source
	// it already holds and still runs its re-check
	// (ionide/FsAutoComplete@85886b1, AdaptiveServerState.fs lines 2649-2673),
	// and pi-lens only ever sends this after a landed didOpen/didChange for the
	// same document, so the server has these bytes either way. Skipping the save
	// outright would instead drop the diagnose trigger this PR exists to restore.
	const limit =
		save.includeText && text !== undefined
			? exceedsLspSyncLimits(text)
			: { tooLarge: false, reason: "" };
	if (limit.tooLarge) {
		recordDegradationOnce({
			kind: "lsp-did-save-text-omitted",
			subject: state.serverId,
			reason: limit.reason,
		});
	}
	let sent = false;
	try {
		sent = await safeSendNotification(
			state.connection,
			"textDocument/didSave",
			{
				textDocument: { uri },
				...(save.includeText && text !== undefined && !limit.tooLarge
					? { text }
					: {}),
			},
		);
	} catch {
		// Non-stream failures use the same give-back and bounded record below.
	}
	if (!sent) {
		giveBackSaveRescan(state, normalizedPath);
		recordDidSaveSendFailed(state, normalizedPath);
	} else if (covered) {
		// The sole evidence writer: this save's document, never a waiter's input
		// or the record that happens to exist after its queue callback settles.
		covered.savedHash = covered.hash;
	}
	return sent;
}

/**
 * #6218: a publish for `normalizedPath` stamped `docVersion` proves the server
 * applied the send of that version, so a save held for it may now go out
 * without racing the change (`didSaveOvertakesChange`). A publish of an older
 * or no version proves nothing and releases nothing.
 */
function releaseHeldSave(
	state: LSPClientState,
	normalizedPath: string,
	docVersion: number | undefined,
): void {
	const latest = state.documentContentHashes.get(normalizedPath);
	if (latest === undefined || docVersion !== latest.version) return;
	latest.changeUnanswered = false;
	if (latest.heldSave === undefined) return;
	// #6222 r5: the publish can land while a newer change of this path is still
	// being written, and the record names the older version until that send
	// records. So the release runs in the path's queue, behind the active entry,
	// and sends only if the record still holds this save: a newer send writes a
	// record without it, and a close deletes the record. As a save-only entry it
	// never displaces a queued touch and adds no save to one (#3405); it is
	// dropped there, superseded by the newer bytes.
	void enqueueDocumentNotify(
		state,
		normalizedPath,
		async () => {
			const now = state.documentContentHashes.get(normalizedPath);
			if (now?.heldSave === undefined) return false;
			// sendDidSave sends and consumes the held text, records its own
			// failed send (`recordDidSaveSendFailed`) and then leaves no save
			// evidence, so the next saved touch owes the save again.
			return sendDidSave(state, normalizedPath, now.heldSave.uri);
		},
		false,
		undefined,
		false,
		true,
	);
}

/**
 * #3481 round 1: a save carried by a queue entry that was dropped for an older
 * read. `text` is optional in `DidSaveTextDocumentParams`, and the server
 * already holds the newer bytes, so the save is sent without it.
 */
async function sendDidSaveForHeldDocument(
	state: LSPClientState,
	normalizedPath: string,
	onlyIfOwed = false,
): Promise<boolean> {
	if (!state.saveOptions || !isClientAlive(state)) return false;
	if (!state.openDocuments.has(normalizedPath)) return false;
	const uri = state.openDocumentUris?.get(normalizedPath);
	if (uri === undefined) return false;
	return sendDidSave(state, normalizedPath, uri, undefined, onlyIfOwed);
}

/**
 * #4532 gap 9 round 6 F4 (shape 31): a standalone save that never left, and
 * the recovery's own last attempt, used to vanish into the queue runner, and
 * `lsp_touch_file` is written BEFORE the save finishes, so no row said "this
 * save never reached the server" — the reader chasing missing save-triggered
 * findings had nothing to find.
 *
 * One bounded row per server per session, exactly like the sibling
 * `lsp-did-save-text-omitted`: the FILE rides `metadata`, because a per-save row
 * on a save-triggered project is one row per edit. The service records the
 * other half (`lsp-did-save-recovery-exhausted`, `clients/lsp/index.ts`),
 * which is the only side that knows the retry bound is spent.
 */
function recordDidSaveSendFailed(
	state: LSPClientState,
	normalizedPath: string,
): void {
	recordDegradationOnce({
		kind: "lsp-did-save-send-failed",
		subject: state.serverId,
		reason: "textDocument/didSave did not leave the process",
		metadata: { filePath: normalizedPath },
	});
}

/**
 * The didChange send both resync paths share (`handleNotifyOpenOnce` on an open
 * document, `handleNotifyChangeOnce`): the fenced notification, the local mirror
 * of what was sent, then the save the entry carries. Resolves `true` only when
 * the notification left the process; the mirror (#1669 review F7) and the save
 * (#3545) both wait on that, so a send that never left records nothing and
 * claims no save for bytes the server does not have.
 */
async function sendDocumentChange(
	state: LSPClientState,
	normalizedPath: string,
	uri: string,
	documentVersion: number,
	content: string,
	coalescedCount: number,
	saved: boolean,
	contentHash?: string,
): Promise<boolean> {
	const changeSent = await sendFenced(
		state,
		normalizedPath,
		uri,
		"textDocument/didChange",
		{
			textDocument: { uri, version: documentVersion },
			contentChanges: buildContentChanges(state, normalizedPath, content),
		},
	);
	if (changeSent) {
		recordSentContent(
			state,
			normalizedPath,
			documentVersion,
			content,
			coalescedCount,
			contentHash,
		);
		// #6218: a `didSaveOvertakesChange` server's save waits until a publish
		// of this change's version (`sendDidSave`, `releaseHeldSave`).
		const sent = state.documentContentHashes.get(normalizedPath);
		if (
			sent?.version === documentVersion &&
			getStrategy(state.serverId, state.launchVariant).didSaveOvertakesChange
		)
			sent.changeUnanswered = true;
	}
	// #6173 r2: no trait-driven auto-save here. A save-only server (fallow:
	// its didChange answer arrives only via didSave) is reached through the
	// ordinary `saved` gate above — its bare-number save options come from
	// negotiation (`changeAnsweredOnSave`), and the judged/foreground
	// callers that need the save declare `saved` (post-write sync, the
	// dispatch runner's judged touch, the explicit diagnostics query, the
	// MCP analysis's first touch). A blanket auto-save after every landed
	// change also fired for sweep, cascade and warm-up touches, which the
	// #3405 invariant forbids: never a sweep warm-up, cascade or sweep touch.
	if (saved && changeSent)
		await sendDidSave(state, normalizedPath, uri, content);
	return changeSent;
}

/**
 * #3543: resolves `true` only when the content went on the wire. The queue
 * hands this to the touch's callers, and `touchFile` records a landed write
 * on it.
 */
async function handleNotifyOpenOnce(
	state: LSPClientState,
	filePath: string,
	content: string,
	languageId: string,
	preserveDiagnostics = false,
	silent = false,
	coalescedCount = 0,
	saved = false,
	contentHash?: string,
): Promise<boolean> {
	if (!isClientAlive(state)) return false;
	const normalizedPath = normalizeMapKey(filePath);
	const uri = documentUri(state, filePath, normalizedPath);

	if (
		state.openDocuments.has(normalizedPath) ||
		state.pendingOpens.has(normalizedPath)
	) {
		const version = (state.documentVersions.get(normalizedPath) ?? 0) + 1;
		state.documentVersions.set(normalizedPath, version);
		noteDocumentSent(state, normalizedPath);
		// preserveDiagnostics: skip cache clear for format-only resyncs so
		// waitForDiagnostics fast-paths instead of waiting up to 5s for TypeScript
		// to re-publish what it already knows (formatting doesn't change semantics).
		// #1095 note: this also retains the prior content `binding`. Until the
		// server republishes for the new version, a binding read compares the OLD
		// content hash against the NEW disk bytes → boundToCurrentDisk `false` →
		// the consumer demotes to inconclusive. That's the SAFE (#533) direction (a
		// transient "unconfirmed", never a false-clean), self-healing on the next
		// publish — not a correctness hazard, unlike the reopen false-TRUE above.
		if (!preserveDiagnostics) {
			clearDiagnosticsForPath(state, normalizedPath);
		}
		// Scanners that only re-scan on a fresh open (opengrep ignores didChange):
		// close + reopen so the re-edit actually triggers a re-scan instead of
		// silently publishing nothing.
		if (getStrategy(state.serverId, state.launchVariant).reopenOnResync) {
			await safeSendNotification(state.connection, "textDocument/didClose", {
				textDocument: { uri },
			});
			state.openDocuments.delete(normalizedPath);
			state.openDocumentUris?.delete(normalizedPath);
			// #1095 (P2-3): carry the version counter FORWARD across the
			// close+reopen instead of resetting to 0. LSP lets a didOpen use any
			// version, and reusing 0 for successive resyncs made the version
			// ambiguous — a late publish for an earlier resync's content echoed the
			// SAME 0 as the current send, so the superseded-push guard (0 < 0 is
			// false) accepted it and `recordBinding` bound STALE diagnostics to the
			// CURRENT content's fingerprint → an affirmative boundToCurrentDisk TRUE
			// for a stale view (worse than "unknown"). Monotonic versions make that
			// late echo strictly older → dropped by isSupersededPush → never bound.
			state.documentVersions.set(normalizedPath, version);
			state.documentOpenedAt.set(normalizedPath, Date.now());
			state.diagnosticPublicationCounts.set(normalizedPath, 0);
			if (!isClientAlive(state)) return false;
			const reopenSent = await safeSendNotification(
				state.connection,
				"textDocument/didOpen",
				{ textDocument: { uri, languageId, version, text: content } },
			);
			// #1669 review F7: only mirror the send locally once it actually left
			// the process — see safeSendNotification's doc comment.
			if (reopenSent)
				recordSentContent(
					state,
					normalizedPath,
					version,
					content,
					coalescedCount,
					contentHash,
				);
			state.openDocuments.add(normalizedPath);
			state.openDocumentUris?.set(normalizedPath, uri);
			if (saved && reopenSent)
				await sendDidSave(state, normalizedPath, uri, content);
			return reopenSent;
		}
		return sendDocumentChange(
			state,
			normalizedPath,
			uri,
			version,
			content,
			coalescedCount,
			saved,
			contentHash,
		);
	}

	if (await closedAndGone(state, filePath, normalizedPath)) return false;
	state.pendingOpens.add(normalizedPath);
	state.documentVersions.set(normalizedPath, 0);
	state.documentOpenedAt.set(normalizedPath, Date.now());
	state.diagnosticPublicationCounts.set(normalizedPath, 0);
	clearDiagnosticsForPath(state, normalizedPath); // always clear for initial open
	// #3482: after the clear, which counts a dropped pre-open receipt. A
	// reopened path keeps its counts: its closed lifetime's scans still land.
	if (!state.expectedPublicationsBeyondSends?.has(normalizedPath))
		state.publicationStoreCountsByPath?.delete(normalizedPath);

	// Send workspace notification first (like opencode does).
	// Skipped in silent mode — cascade reads a file for diagnostics,
	// not reporting a real filesystem change. Avoids N project-wide
	// rechecks on push-diagnostics LSPs (TypeScript, Python) per CR-1.
	// Async stat (was a synchronous existsSync on the document-open path — a
	// stat that blocks the loop during first-read/warm). Absent → 1 (Created).
	// #4320: a file that exists is Created when it is new to this server and
	// not yet announced to it (`watchedTypeForExisting`), Changed otherwise.
	// The old existence-only rule reported every file pi had just written as
	// Changed, and Pyrefly keeps a failed `import new_module` lookup until it
	// hears Created.
	let info: Stats | undefined;
	if (!silent || mayRefreshForFirstOpen(state)) {
		try {
			info = await stat(filePath);
		} catch {
			// absent: Created
		}
	}
	if (!silent) {
		const onDisk = info !== undefined;
		const watchedType = info
			? watchedTypeForExisting(state, normalizedPath, info)
			: FILE_CREATED;
		if (
			info &&
			watchedType === FILE_CREATED &&
			(await fileOperationFiltersMatch(
				state.fileOperationFilters?.didCreate,
				uri,
				uri,
				filePath,
				filePath,
			))
		) {
			await safeSendNotification(state.connection, "workspace/didCreateFiles", {
				files: [{ uri }],
			});
		}
		// #271: enqueue instead of sending now — the per-client queue coalesces a
		// turn's file opens into a single notification, so push-diagnostics servers
		// re-analyze the project once per burst rather than once per file. didOpen
		// (below) still carries this file's content immediately, so the open
		// document is analyzed without waiting on the batched watcher notify.
		enqueueWatchedChange(
			state,
			normalizedPath,
			uri,
			watchedType,
			onDisk,
			info ? pathBirthtimeMs(info, normalizedPath) : undefined,
		);
		// #5131 round 2: only a config-declared or `echoesOwnNotice` server's
		// notice can be its echo.
		if (state.holdsOwnNoticeEcho)
			noteOwnNoticeQueued(state, normalizedPath, uri, 0);
	}

	if (!isClientAlive(state)) return false;

	// Live state, after the stat: a creation announced during it counts.
	if (info && mayRefreshForFirstOpen(state)) {
		refreshProjectForFirstOpen(state, normalizedPath, content, info.mtimeMs);
	}

	const openSent = await sendFenced(
		state,
		normalizedPath,
		uri,
		"textDocument/didOpen",
		{ textDocument: { uri, languageId, version: 0, text: content } },
	);
	if (openSent)
		recordSentContent(
			state,
			normalizedPath,
			0,
			content,
			coalescedCount,
			contentHash,
		);
	state.pendingOpens.delete(normalizedPath);
	state.openDocuments.add(normalizedPath);
	state.closedDocuments?.delete(normalizedPath);
	state.openDocumentUris?.set(normalizedPath, uri);
	enforceOpenDocumentCap(state);
	if (saved && openSent) await sendDidSave(state, normalizedPath, uri, content);
	// Telemetry is deliberately detached after didOpen succeeds.
	// #1412 H1: routed through runReadOnlyServerCommand, NOT runServerCommand —
	// the probe must never open the serverEditsAllowed/activeMutationContext
	// mutation-acceptance window; it is a diagnostic sample, not a mutation, and
	// carries its own short PROBE_COMMAND_TIMEOUT_MS backstop. The probe itself
	// is classic-only and swallows every failure.
	void probeTsserverProjectIdentity({
		serverId: state.serverId,
		launchVariant: state.launchVariant,
		clientRoot: state.root,
		file: filePath,
		normalizedFile: normalizedPath,
		probedFiles:
			state.projectIdentityProbedFiles ??
			(state.projectIdentityProbedFiles = new Set()),
		commandChannel: {
			executeCommand: (command, args) =>
				runReadOnlyServerCommand(state, command, args),
		},
	});
	return openSent;
}

/**
 * Replace only notifications that have not started a transport write. A
 * microtask starts the first entry so a synchronous burst of callers installs
 * one latest entry before any bytes are handed to vscode-jsonrpc. Once an
 * entry starts, it runs to completion; LSP has no cancellation/acknowledgement
 * for notifications, so dropping a started write could violate didOpen before
 * didChange ordering or leave a partial message in the pipe.
 */
function enqueueDocumentNotify(
	state: LSPClientState,
	normalizedPath: string,
	run: (
		coalescedCount: number,
		saved: boolean,
		onlyIfOwed?: boolean,
	) => Promise<boolean | void>,
	saved = false,
	readStamp?: number,
	close = false,
	/**
	 * #3405: a save with no content (`handleNotifySave`). It never replaces a
	 * pending entry: it hands that entry its save and keeps the entry's run,
	 * stamp and count, as a stale read does, so the bytes the server ends with
	 * cannot change.
	 */
	saveOnly = false,
	onlyIfOwed = false,
): Promise<boolean> {
	let queue = state.notifyChangeQueues.get(normalizedPath);
	if (!queue) {
		queue = { running: false, active: undefined };
		state.notifyChangeQueues.set(normalizedPath, queue);
	}
	return new Promise<boolean>((resolve, reject) => {
		// #3477: sending this touch after the queued close would re-open the
		// path, or reach the server as a didChange for a closed document.
		if (queue!.closing && !close) {
			resolve(false);
			return;
		}
		const previous = queue?.pending;
		// Keep superseded callers attached to the replacement's completion. The
		// notification is dropped, but callers such as the auxiliary backlog
		// ledger must not observe completion before the newest content is sent.
		const waiters = previous?.waiters ?? [];
		if (close) {
			// The close supersedes unsent touches: their content is never sent.
			for (const waiter of waiters) waiter.stale = true;
			queue!.closing = true;
		}
		// #3481: last-READ-wins. An entry read before the pending one does not
		// replace it; its caller waits on the newer send and learns it was stale.
		// #3544: nor does one read before the content this path last sent. The
		// runner drops it, and with it the unstamped touch it would replace.
		const lastSent = state.sentReadStamps.get(normalizedPath);
		const before = (a: number | undefined, b: number | undefined) =>
			a !== undefined && b !== undefined && a < b;
		const stale =
			previous !== undefined &&
			(saveOnly ||
				before(readStamp, previous.readStamp) ||
				before(readStamp, lastSent));
		// #3544: a pending stamp older than the last send belongs to bytes the
		// runner drops; an unstamped replacement must not inherit it.
		const heldStamp = before(previous?.readStamp, lastSent)
			? undefined
			: previous?.readStamp;
		waiters.push({ resolve, reject, stale });
		queue!.pending = {
			run: stale ? previous!.run : run,
			saveOnly: stale ? previous!.saveOnly : saveOnly,
			waiters,
			// A save-only entry coalesces no content send.
			coalescedCount:
				(previous?.coalescedCount ?? 0) + (previous && !saveOnly ? 1 : 0),
			saved: saved || previous?.saved === true,
			// An explicit save in either entry keeps its notification request.
			onlyIfOwed:
				onlyIfOwed && (previous === undefined || previous.onlyIfOwed === true),
			// An unstamped replacement cannot say how old its bytes are; keeping the
			// pending stamp keeps an older read arriving next out (#3481 round 1).
			// A close carries no content, so it never inherits a stamp: the
			// runner's stale-read drop must not drop the didClose (#3477).
			readStamp: close
				? undefined
				: stale
					? previous!.readStamp
					: (readStamp ?? heldStamp),
		};
		if (queue!.running) return;
		queue!.running = true;
		// Let same-turn callers replace the unwritten entry before the runner
		// invokes the transport. Different path queues still start independently.
		void Promise.resolve().then(async () => {
			try {
				for (;;) {
					const next = queue!.pending;
					if (!next) break;
					queue!.pending = undefined;
					queue!.active = next;
					// #3481: an entry read before the content this path last sent
					// would replace newer bytes with older ones. Drop it; its
					// callers resolve without claiming a send.
					const lastSent = state.sentReadStamps.get(normalizedPath);
					if (
						next.readStamp !== undefined &&
						lastSent !== undefined &&
						next.readStamp < lastSent
					) {
						// #3405: the save still happened. The server holds newer bytes,
						// so the save goes out for the document it holds.
						if (next.saved)
							await sendDidSaveForHeldDocument(state, normalizedPath);
						for (const waiter of next.waiters) waiter.resolve(false);
						continue;
					}
					// An unstamped send (a warm-up, an explicit query) cannot say how
					// old its bytes are, so it leaves the last stamp in place.
					if (next.readStamp !== undefined)
						state.sentReadStamps.set(normalizedPath, next.readStamp);
					try {
						const sent = await next.run(
							next.coalescedCount,
							next.saved,
							next.onlyIfOwed,
						);
						for (const waiter of next.waiters)
							waiter.resolve(sent !== false && !waiter.stale);
					} catch (error) {
						for (const waiter of next.waiters) waiter.reject(error);
					}
				}
			} finally {
				queue!.active = undefined;
				queue!.running = false;
				if (
					!queue!.pending &&
					state.notifyChangeQueues.get(normalizedPath) === queue
				) {
					state.notifyChangeQueues.delete(normalizedPath);
				}
			}
		});
	});
}

/** Drop unwritten document notifications when a client is torn down. */
function cancelDocumentNotifyQueues(state: LSPClientState): void {
	for (const queue of state.notifyChangeQueues.values()) {
		// Never sent: not a landed write, so `touchFile` records nothing for it.
		for (const waiter of queue.pending?.waiters ?? []) waiter.resolve(false);
		queue.pending = undefined;
	}
	state.notifyChangeQueues.clear();
}

/**
 * #3405: `notify.save` — a didSave for the document this client holds, with no
 * content push (see the interface doc). Text never rides along: by the time
 * the entry runs, a push queued before it may have replaced the bytes the
 * caller read, and `text` is optional in `DidSaveTextDocumentParams`.
 */
export function handleNotifySave(
	state: LSPClientState,
	filePath: string,
	onlyIfOwed = false,
): Promise<boolean> {
	const normalizedPath = normalizeMapKey(filePath);
	return enqueueDocumentNotify(
		state,
		normalizedPath,
		(_count, _saved, debtOnly) =>
			sendDidSaveForHeldDocument(state, normalizedPath, debtOnly),
		true,
		undefined,
		false,
		true,
		onlyIfOwed,
	);
}

/**
 * #5151: the document text a server is sent, and the fingerprint of the bytes
 * it came from.
 *
 * pi-lens reads files with `readFile(path, "utf8")`, which keeps a leading
 * U+FEFF. PowerShell Editor Services parses the in-memory text, takes that
 * U+FEFF for a token and reports syntax errors that `Parser.ParseFile` (which
 * reads the BOM as an encoding mark) does not report for the same file. For
 * that server the BOM is sent as ONE space: a deletion would move every UTF-16
 * offset on line 0, and `clients/lsp/edits.ts` applies server positions to the
 * disk-decoded text. Other servers are not touched here: a space is an
 * IndentationError in a Python document, and nothing measured shows another
 * server misreading the BOM.
 *
 * The fingerprint stays on the raw bytes (the read-transform symmetry
 * `createDiskBindingCache` relies on), so it is fixed here before the text
 * changes. Both notify entry points call this, so open, change, save and
 * every resync send the same text.
 */
function toWireDocument(
	state: LSPClientState,
	content: string,
	contentHash?: string,
): { text: string; contentHash: string | undefined } {
	if (state.serverId !== "powershell" || content.charCodeAt(0) !== 0xfeff) {
		return { text: content, contentHash };
	}
	return {
		text: ` ${content.slice(1)}`,
		contentHash: contentHash ?? hashDiagnosticContent(content),
	};
}

export function handleNotifyOpen(
	state: LSPClientState,
	filePath: string,
	content: string,
	languageId: string,
	preserveDiagnostics = false,
	silent = false,
	saved = false,
	readStamp?: number,
	/** #2066: the caller's #1095 fingerprint of these same bytes, if it has one. */
	contentHash?: string,
): Promise<boolean> {
	// #3543: no dead-client check here. The queued run makes it and resolves
	// false; an early return only duplicated that answer.
	const normalizedPath = normalizeMapKey(filePath);
	const wire = toWireDocument(state, content, contentHash);
	return enqueueDocumentNotify(
		state,
		normalizedPath,
		(coalescedCount, queuedSaved) =>
			handleNotifyOpenOnce(
				state,
				filePath,
				wire.text,
				languageId,
				preserveDiagnostics,
				silent,
				coalescedCount,
				queuedSaved,
				wire.contentHash,
			),
		saved,
		readStamp,
	);
}

/**
 * #3543: resolves `true` only when the content went on the wire.
 *
 * #3545: `saved` is a save this entry carries for a touch it replaced, or
 * for an older saved read kept out behind it. The save happened, so it goes
 * out for the bytes this run left the server holding, as the open path does.
 */
async function handleNotifyChangeOnce(
	state: LSPClientState,
	filePath: string,
	content: string,
	normalizedPath: string,
	coalescedCount = 0,
	saved = false,
	contentHash?: string,
): Promise<boolean> {
	if (!isClientAlive(state)) return false;
	const uri = documentUri(state, filePath, normalizedPath);

	if (!state.openDocuments.has(normalizedPath)) {
		if (await closedAndGone(state, filePath, normalizedPath)) return false;
		// Safety fallback: keep protocol ordering valid even if caller sends
		// didChange before first didOpen for this document.
		const fallbackOpenSent = await sendFenced(
			state,
			normalizedPath,
			uri,
			"textDocument/didOpen",
			{
				textDocument: {
					uri,
					languageId: "plaintext",
					version: 0,
					text: content,
				},
			},
		);
		state.documentVersions.set(normalizedPath, 0);
		state.documentOpenedAt.set(normalizedPath, Date.now());
		state.diagnosticPublicationCounts.set(normalizedPath, 0);
		if (fallbackOpenSent)
			recordSentContent(
				state,
				normalizedPath,
				0,
				content,
				coalescedCount,
				contentHash,
			);
		state.openDocuments.add(normalizedPath);
		// #3549: a re-open, like the main didOpen's. Left set, the publish
		// handler dropped every later answer for the path.
		state.closedDocuments?.delete(normalizedPath);
		state.openDocumentUris?.set(normalizedPath, uri);
		enforceOpenDocumentCap(state);
		if (saved && fallbackOpenSent)
			await sendDidSave(state, normalizedPath, uri, content);
		return fallbackOpenSent;
	}

	const version = (state.documentVersions.get(normalizedPath) ?? 0) + 1;
	state.documentVersions.set(normalizedPath, version);
	noteDocumentSent(state, normalizedPath);
	// Clear stale diagnostics before sending new content so waitForDiagnostics
	// doesn't return immediately with the previous edit's results.
	clearDiagnosticsForPath(state, normalizedPath);
	return sendDocumentChange(
		state,
		normalizedPath,
		uri,
		version,
		content,
		coalescedCount,
		saved,
		contentHash,
	);
}

/**
 * #2113: serialize the read/build/send/record transaction per document. The
 * content-change payload must be built against the content recorded by the
 * preceding send for this path; unrelated paths retain parallel sends.
 */
export function handleNotifyChange(
	state: LSPClientState,
	filePath: string,
	content: string,
	/** #2066: as `handleNotifyOpen` — the caller's fingerprint of these bytes. */
	contentHash?: string,
): Promise<boolean> {
	// #3543: the queued run makes the dead-client check and resolves false.
	const normalizedPath = normalizeMapKey(filePath);
	const wire = toWireDocument(state, content, contentHash);
	// #3405: no `saved` argument — `LSPService.updateFile` is this path's only
	// entry point and no caller declares a save through it, so a change never
	// originates one. #3545: it still sends the save its entry inherited.
	return enqueueDocumentNotify(
		state,
		normalizedPath,
		(coalescedCount, queuedSaved) =>
			handleNotifyChangeOnce(
				state,
				filePath,
				wire.text,
				normalizedPath,
				coalescedCount,
				queuedSaved,
				wire.contentHash,
			),
	);
}

/**
 * #3477: a touch of a path this client closed, whose file is gone. It carries
 * bytes read before a rename moved the file (a carried-over cascade), and
 * opening them would leave the server a document for a file that no longer
 * exists. A file there again (renamed back, recreated) re-opens normally.
 */
async function closedAndGone(
	state: LSPClientState,
	filePath: string,
	normalizedPath: string,
): Promise<boolean> {
	if (!state.closedDocuments?.has(normalizedPath)) return false;
	try {
		await access(filePath);
		return false;
	} catch {
		return true;
	}
}

/**
 * #5700: a document just went on the wire again; it becomes the most recent.
 * `openDocuments` keeps send order, so its head is the least recent document.
 */
function noteDocumentSent(state: LSPClientState, normalizedPath: string): void {
	if (state.openDocuments.delete(normalizedPath))
		state.openDocuments.add(normalizedPath);
}

/**
 * #5700: the cap's didClose failed for a reason other than a closed stream
 * (`safeSendNotification` rethrows only those). The document stays open, so
 * the next open past the cap retries it. The first failure per server is
 * logged; the ledger counts the rest under `<server id>:close-failed`.
 */
function recordCapCloseFailure(
	state: LSPClientState,
	victim: string,
	err: unknown,
): void {
	emitBounded(
		"lsp_open_document_cap_close_failed",
		`${state.serverId}:close-failed`,
		{
			filePath: victim,
			durationMs: 0,
			metadata: { serverId: state.serverId, reason: String(err) },
		},
		{
			ledgerKind: "lsp-open-document-cap-close-failed",
			risingEdgePer: "identity",
			reason: "a didClose past the cap failed; the document stays open",
		},
	);
}

/**
 * #5700: keep at most `openDocumentCap` documents open on the server. Runs
 * after an open lands and closes the least recently sent documents first.
 *
 * A document with a live notify queue (the one just opened, a queued touch,
 * a close already queued) or a publish still settling is skipped: a queued
 * close supersedes an unsent touch, and a settling publish is a wait in
 * progress. The close is an ordinary entry on the document's own queue, not
 * the rename close (which refuses later touches), so a touch that arrives
 * after it opens the document again. The closed document's last findings stay
 * in the cache, marked `closed` by `getAllDiagnostics`; publishes for it are
 * dropped until it is open again.
 */
function enforceOpenDocumentCap(state: LSPClientState): void {
	const cap = state.openDocumentCap;
	if (cap === undefined) return;
	let excess = state.openDocuments.size - (state.budgetClosesQueued ?? 0) - cap;
	if (excess <= 0) return;
	for (const victim of state.openDocuments) {
		if (excess <= 0) break;
		if (
			state.notifyChangeQueues.has(victim) ||
			state.pendingDiagnostics.has(victim)
		)
			continue;
		excess -= 1;
		state.budgetClosesQueued = (state.budgetClosesQueued ?? 0) + 1;
		void enqueueDocumentNotify(state, victim, () =>
			closeDocumentOnce(state, victim, victim, true),
		)
			.catch((err: unknown) => recordCapCloseFailure(state, victim, err))
			.finally(() => {
				state.budgetClosesQueued = Math.max(
					0,
					(state.budgetClosesQueued ?? 1) - 1,
				);
			});
		recordDegradationOnce({
			kind: "lsp-open-document-cap",
			subject: state.serverId,
			reason: `closed the least recently sent documents past the cap of ${cap}; their last findings stay readable, marked closed, until the next touch opens them again`,
		});
	}
}

/**
 * Close a document through the same lifecycle path exposed by the client.
 *
 * #3477: an entry on the path's notify queue, so it waits for a send in flight
 * and reads `openDocuments` when it runs. Unsent touches queued before it, or
 * arriving before it drains, are not sent.
 */
export async function closeDocument(
	state: LSPClientState,
	filePath: string,
): Promise<void> {
	if (!isClientAlive(state)) return;
	const normalizedPath = normalizeMapKey(filePath);
	await enqueueDocumentNotify(
		state,
		normalizedPath,
		() => closeDocumentOnce(state, filePath, normalizedPath),
		false,
		undefined,
		true,
	);
}

async function closeDocumentOnce(
	state: LSPClientState,
	filePath: string,
	normalizedPath: string,
	/**
	 * #5700: the open-document cap's close. The server forgets the document,
	 * but its last findings stay in the cache (marked `closed`); a rename's
	 * close clears them, because the file is gone.
	 */
	retainFindings = false,
): Promise<void> {
	if (!isClientAlive(state)) return;
	// #5835: a closed document's last report is no evidence a creation is missed.
	state.reportedMissingModules?.delete(normalizedPath);
	if (!state.openDocuments.has(normalizedPath)) {
		// Not open here, but still closed for this client: see closedAndGone.
		state.closedDocuments?.add(normalizedPath);
		return;
	}
	await safeSendNotification(state.connection, "textDocument/didClose", {
		textDocument: {
			uri: documentUri(state, filePath, normalizedPath),
		},
	});
	state.openDocuments.delete(normalizedPath);
	state.closedDocuments?.add(normalizedPath);
	state.openDocumentUris?.delete(normalizedPath);
	// #3482: the scans this lifetime expected still publish, after the close
	// (counted as they are dropped) or after a reopen, so the counts span it.
	state.expectedPublicationsBeyondSends?.set(
		normalizedPath,
		publicationCountsForPath(state, normalizedPath).sent,
	);
	state.documentVersions.delete(normalizedPath);
	state.sentReadStamps.delete(normalizedPath);
	state.documentOpenedAt.delete(normalizedPath);
	state.diagnosticPublicationCounts.delete(normalizedPath);
	// #1412 L1: projectIdentityProbedFiles is a claim-once memo scoped to the
	// document's open lifetime (re-probing a closed-then-reopened file is
	// harmless and cheap) — mirror openDocuments' own per-close cleanup so it
	// doesn't grow unbounded across a long session's worth of open/close churn.
	state.projectIdentityProbedFiles?.delete(normalizedPath);
	const retained = state.documentContentHashes.get(normalizedPath);
	if (retained?.text !== undefined) {
		state.incrementalTextRetainedEntries = Math.max(
			0,
			(state.incrementalTextRetainedEntries ?? 1) - 1,
		);
		state.incrementalTextRetainedBytes = Math.max(
			0,
			(state.incrementalTextRetainedBytes ?? retained.text.length * 2) -
				retained.text.length * 2,
		);
		// #2065 fix round 2 N1: `recordSentContent` and the eviction loop both
		// delete from `incrementalTextBearingPaths` when they strip a path's
		// text, but neither runs on close — this was the missing third writer.
		// Without it, a closed path's membership in the aux set survives
		// forever: below the 128-entry/64 MiB cap the eviction loop that would
		// otherwise clean it up never runs at all, so the set grows by one
		// stale entry per open/close cycle with nothing ever draining it — the
		// exact unbounded-per-path-store class #2065 exists to close, just
		// moved into the aux index instead of the byte-retention count itself.
		state.incrementalTextBearingPaths?.delete(normalizedPath);
	}
	// Keep the hash/version binding only while the document is open; the full
	// text is needed for the next edit, never after didClose (#2065).
	state.documentContentHashes.delete(normalizedPath);
	if (!retainFindings) clearDiagnosticsForPath(state, normalizedPath);
	// #5737 round 2: a retained close keeps its findings but still advances the
	// pull generation, so a pull in flight for this document cannot write over them.
	else {
		const pending = state.pendingDiagnostics?.get(normalizedPath);
		if (pending) {
			clearTimeout(pending.timer);
			// The receipt is dropped with the close, but still counts as answered.
			countPublication(state, normalizedPath);
		}
		state.pendingDiagnostics?.delete(normalizedPath);
		bumpPullGeneration(state, normalizedPath);
	}
	// #2065 fix round 2 (reverts fix round 1 F4): `pullGenerations` is the
	// eighth per-path map in this family, but it is deliberately NOT cleared
	// here. `pullGenerationFor` defaults a missing entry to
	// `0`, so deleting the entry on close resets the counter. A pull already
	// in flight before the close captured its generation BEFORE this close's
	// `clearDiagnosticsForPath` bump above ran. If the document is closed and
	// reopened before that in-flight pull's write lands, deleting the entry
	// here would let the counter read back as `0` again — the exact value the
	// stale write's stale captured generation equals — so the write-time
	// `!== generation` check at its call site would wrongly accept a stale
	// answer computed against the pre-close content. Leaving the counter
	// monotonic and un-reset keeps every pre-close capture permanently
	// distinguishable from whatever the counter reads afterward, no matter how
	// many closes or reopens happen in between. The cost is one integer per
	// path that outlives the document's open lifetime — negligible next to
	// correctness here.
}

/**
 * #1620 residual review F1: `fast` and `processExiting` only ever escalate —
 * a `true` demands strictly less work (or none) than a `false`, never more.
 * `existing` covers `requested` when it is at least as demanding on BOTH
 * axes, so deduping onto it can't silently downgrade what the new caller
 * needs (e.g. a `processExiting` caller must never inherit a teardown that
 * might still spawn `taskkill`).
 */
function isAtLeastAsAggressiveShutdown(
	existing: LSPShutdownOptions,
	requested: LSPShutdownOptions,
): boolean {
	return (
		!!existing.fast >= !!requested.fast &&
		!!existing.processExiting >= !!requested.processExiting
	);
}

export function clientShutdown(
	state: LSPClientState,
	options: LSPShutdownOptions = {},
): Promise<void> {
	// #1620 residual 3: idempotent across racing callers — see the doc comment
	// on `LSPClientState.shutdownPromise`. The FIRST call starts the real
	// teardown and stores its promise; every subsequent call (any of the 8
	// call sites, on the same state) whose options are no MORE aggressive
	// awaits that same promise instead of running the RPC handshake and
	// emitting `lsp_client_shutdown` again.
	//
	// #1620 residual review F1: a call whose options ARE more aggressive does
	// NOT dedupe — it starts (and takes over as) its own teardown instead.
	// The concrete failure this closes: `resetLSPService`'s session-exit path
	// (`index.ts`) calls `shutdown({fast:true, processExiting:true})` — the
	// event loop is already closing, and `processExiting` exists precisely so
	// this teardown never spawns `taskkill` (a closing-loop `uv_async_send`
	// hard-aborts, `src\win\async.c`). If a GRACEFUL teardown (default
	// options — e.g. `client_ceiling_lru` eviction) is already in flight on
	// this same client when the exit path arrives, blindly deduping would
	// make the exit path inherit that graceful run's own `taskkill` spawn and
	// its close-event wait — the exact hazard `processExiting` forbids, on
	// top of blocking the closing loop for however long that takes. The
	// weaker in-flight teardown is left to finish on its own (every step
	// downstream — dispose, kill, deregister — is already idempotent).
	if (
		state.shutdownPromise &&
		state.shutdownOptions &&
		isAtLeastAsAggressiveShutdown(state.shutdownOptions, options)
	) {
		return state.shutdownPromise;
	}
	state.shutdownOptions = options;
	const attempt = clientShutdownOnce(state, options);
	state.shutdownPromise = attempt;
	// #1620 residual review F3: a REJECTED teardown (e.g. `killProcessTree`
	// throwing something its own internal catches don't cover) must not
	// latch a permanently-rejected promise here — every later call, even one
	// with equal or weaker options, would dedupe onto it forever and never
	// retry, so the child leaks silently with no further kill/dispose/
	// deregister attempt. Clear the latch on rejection (only if nothing more
	// aggressive has already superseded it) so the NEXT call starts a fresh
	// attempt instead of re-handing back the same dead promise. The rejection
	// itself still propagates to whoever is awaiting `attempt` right now —
	// this only affects callers that haven't asked yet.
	attempt.catch(() => {
		if (state.shutdownPromise === attempt) {
			state.shutdownPromise = undefined;
			state.shutdownOptions = undefined;
		}
	});
	return attempt;
}

async function clientShutdownOnce(
	state: LSPClientState,
	options: LSPShutdownOptions,
): Promise<void> {
	const shutdownStart = Date.now();
	state.shutdownRequested = true;
	state.isConnected = false;
	state.isDestroyed = true;
	for (const { timer } of state.pendingDiagnostics.values()) {
		clearTimeout(timer);
	}
	state.pendingDiagnostics.clear();
	state.pendingOpens.clear();
	state.openDocuments.clear();
	state.openDocumentUris?.clear();
	// #2357: superseded notifications that have not started writing are moot
	// once this client is dead; resolve their callers and release the queue.
	cancelDocumentNotifyQueues(state);
	// #1412 L1: mirror openDocuments' clear — a shut-down/evicted client's
	// probe memo is moot along with everything else document-scoped.
	state.projectIdentityProbedFiles?.clear();
	// #271: drop any pending watched-files batch + its timer (a dying client's
	// queued FS changes are moot, and the timer must not outlive the connection).
	state.watchQueue?.cancel();
	// #5895 r9 (CodeRabbit AHBi-): settle the pending push waits at the dead
	// transition, not only in the `finally` below: the graceful handshake
	// awaits two knob-bounded writes first (up to 24.8 days each at the
	// ceiling), and a wait left pending through them holds the touch for that
	// long. `disposeClientConnection` in the `finally` walks the set again for
	// the crash paths; here it is already empty.
	cancelPendingPushWaits(state);
	// #5487: wake a wait held on this server's readiness before the listeners
	// go (it re-reads `isClientAlive`, now false), or a touch outlives the
	// shutdown by its whole budget.
	state.diagnosticEmitter.emit(SERVER_STATUS_CHANGED);
	state.diagnosticEmitter.removeAllListeners();
	let shutdownRequestTimedOut = false;
	let exitNotifyTimedOut = false;
	// #1620 residual 1 / residual-review F2: a failure that ISN'T the timer
	// winning was previously folded into the same "*TimedOut" flag as a real
	// timeout — honest for the rolled-up `shutdownOutcome` (still "forced"
	// either way), imprecise about WHICH failure happened. Two shapes land
	// here, both meaning "no confirmation this reached the server":
	//   (a) a genuine promise rejection that isn't the timer (an immediate
	//       protocol error) — reaches the `catch` below.
	//   (b) `safeSendRequest`/`safeSendNotification` SWALLOW a stream error
	//       (EPIPE, disposed connection — `isStreamError`) and RESOLVE
	//       instead of rejecting, so the `catch` never runs at all. A real
	//       `shutdown` reply is `null`, never `undefined`, and a real `exit`
	//       notify send returns `true`; `undefined`/`false` is the swallow
	//       case. Without this, a coded EPIPE reported `shutdownOutcome:
	//       "graceful"` — nothing was delivered, but the log called it clean.
	let shutdownRequestUndelivered = false;
	let exitNotifyUndelivered = false;
	// #1620: the graceful handshake is BEST-EFFORT and the teardown is not. A
	// teardown path must not depend on the health of the thing it is tearing
	// down — the breaker fires exactly when the server is unresponsive. Keep the
	// handshake inside the `try` and every irreversible teardown step in the
	// `finally`, so disposal, the record, the deregistration, and the kill run no
	// matter how the two writes behave, and so a future added await here cannot
	// reintroduce the class.
	try {
		if (!options.fast) {
			try {
				const shutdownAck = await withDeadline(
					safeSendRequest(state.connection, "shutdown", {}),
					{ ms: SHUTDOWN_REQUEST_TIMEOUT_MS },
				);
				if (shutdownAck === undefined) shutdownRequestUndelivered = true;
			} catch (err) {
				/* ignore — proceed to exit/kill so shutdown cannot hang the session */
				if (isShutdownTimeoutError(err, SHUTDOWN_REQUEST_TIMEOUT_MS)) {
					shutdownRequestTimedOut = true;
				} else {
					shutdownRequestUndelivered = true;
				}
			}
			try {
				const exitSent = await withDeadline(
					safeSendNotification(state.connection, "exit", {}),
					{ ms: EXIT_NOTIFY_TIMEOUT_MS },
				);
				if (exitSent === false) exitNotifyUndelivered = true;
			} catch (err) {
				/* ignore — same reason as the request above */
				if (isShutdownTimeoutError(err, EXIT_NOTIFY_TIMEOUT_MS)) {
					exitNotifyTimedOut = true;
				} else {
					exitNotifyUndelivered = true;
				}
			}
		}
	} finally {
		// #2065 fix round 1: deregistration now lives in disposeClientConnection
		// itself (the convergence point for every crash/dispose path, not just
		// this graceful one) — see its comment.
		disposeClientConnection(state);
		const pid = state.lspProcess.pid;
		logLatency({
			type: "phase",
			phase: "lsp_client_shutdown",
			filePath: state.root,
			durationMs: Date.now() - shutdownStart,
			metadata: {
				serverId: state.serverId,
				pid,
				fast: !!options.fast,
				processExiting: !!options.processExiting,
				shutdownRequestTimedOut,
				// #1620: `shutdownRequestTimedOut` covered only the request half, so
				// a hung exit notify was indistinguishable from a clean exit — and
				// pre-fix no record was emitted at all. Report both halves plus one
				// rolled-up verdict, so a forced teardown is countable from the log.
				exitNotifyTimedOut,
				// #1620 residual 1 / residual-review F2: the *Undelivered pair covers
				// the failure the *TimedOut pair used to also claim — a rejection
				// that is NOT the timer winning, OR (the F2 gap) a swallowed stream
				// error that `safeSendRequest`/`safeSendNotification` resolved
				// instead of rejecting, so no exception ever reached the catches
				// above. Both still roll into shutdownOutcome "forced" below — an
				// undelivered write is never reported as "graceful".
				shutdownRequestUndelivered,
				exitNotifyUndelivered,
				shutdownOutcome: options.fast
					? "fast"
					: shutdownRequestTimedOut ||
						  exitNotifyTimedOut ||
						  shutdownRequestUndelivered ||
						  exitNotifyUndelivered
						? "forced"
						: "graceful",
			},
		});
		// #5699: the child's registry entry is not removed here. It leaves when
		// the leader is observed dead (createLSPClient's exit listener), so a
		// host killed before the kill below lands keeps the record its reaper
		// reads.
		// On Windows, killing the direct child first can orphan grandchildren before
		// taskkill can traverse the tree. Kill the full tree first and wait briefly.
		// Safe and idempotent on an already-exited child: killProcessTree returns
		// early on an observed exit rather than signalling a possibly-recycled pid.
		await killProcessTree(state.lspProcess.process, pid, options);
	}
}

/**
 * Translate a caller-supplied (UTF-16) `(line, character)` into the position the
 * server expects under its negotiated encoding (#269). UTF-16 is the identity —
 * the common case pays nothing (no I/O). For UTF-8/UTF-32 we read the target
 * line from disk (pi edits files on disk before navigating, so disk == the
 * server's content) and re-measure the character offset; a read failure falls
 * back to the raw offset rather than dropping the request.
 */
async function toWirePosition(
	state: LSPClientState,
	filePath: string,
	line: number,
	character: number,
): Promise<{ line: number; character: number }> {
	if (state.positionEncoding === "utf-16") return { line, character };
	try {
		const content = await readFile(filePath, "utf8");
		return {
			line,
			character: convertCharacterOffset(
				state.positionEncoding,
				lineTextAt(content, line),
				character,
			),
		};
	} catch {
		return { line, character };
	}
}

// #276: drop a navigation result whose document was edited while the request was
// in flight. Mirrors the diagnostics-path staleness check (isVersionStale) which
// compares the version computed-against to the latest didChange. Default on;
// PI_LENS_LSP_NAV_STALE_DROP=0 disables it if it ever over-drops.
function navStaleDropEnabled(): boolean {
	return process.env.PI_LENS_LSP_NAV_STALE_DROP !== "0";
}

// Exported for the timeout regression tests (#365). `timeoutMs` overrides the
// per-request ceiling so a test can bound a hung server quickly.
export async function navRequest<T>(
	state: LSPClientState,
	method: string,
	params: Record<string, unknown>,
	// When provided, the request is dropped if the document's version advances
	// (an edit landed) between send and response. Omit for non-single-file
	// requests (workspaceSymbol, call-hierarchy follow-ups) that have no version.
	staleCheckPath?: string,
	timeoutMs: number = NAV_REQUEST_TIMEOUT_MS,
	// Cancels the in-flight request (LSP `$/cancelRequest`) when the turn is
	// abandoned. Defaults to the ambient abort signal set around dispatch/tool
	// handling, so callers get cancellation for free without a signature change
	// (#238 Item 1). Pass explicitly in tests.
	signal: AbortSignal | undefined = getAmbientAbortSignal(),
): Promise<T | null | undefined> {
	if (!isClientAlive(state)) return null;
	const normalizedPath =
		staleCheckPath !== undefined ? normalizeMapKey(staleCheckPath) : undefined;
	const requestVersion =
		normalizedPath !== undefined
			? state.documentVersions.get(normalizedPath)
			: undefined;
	// #5097: the sender owns the deadline and the abort. Either one cancels the
	// request on the wire and releases the busy count before this call resumes
	// (Esc returns within the abort's own latency, not the ceiling). #1716: the
	// late answer of a request abandoned by TIMEOUT is observed through the
	// sender's hook, not through a handle on the request, so the watch survives
	// the release.
	const requestStartedAt = Date.now();
	const result = (await safeSendRequest<T>(
		state.connection,
		method,
		params,
		signal,
		undefined,
		{
			timeoutMs,
			cancel: true,
			onLateSettle: (answered) => {
				if (answered) {
					recordNavLateAnswerTelemetry({
						method,
						scope: normalizedPath,
						requestStartedAt,
					});
				}
			},
		},
	).catch((err: unknown) => {
		if (isNavTimeoutError(err, timeoutMs)) {
			recordNavTimeoutTelemetry({
				method,
				scope: normalizedPath,
				budgetMs: timeoutMs,
				elapsedMs: Date.now() - requestStartedAt,
			});
			throw new LspRequestTimeoutError(
				method,
				timeoutMs,
				Date.now() - requestStartedAt,
			);
		}
		throw err;
	})) as T | undefined;
	// requestVersion === undefined (never opened, or version-less) → unaffected,
	// matching the diagnostics path; the request timeout remains the backstop.
	if (
		normalizedPath !== undefined &&
		requestVersion !== undefined &&
		navStaleDropEnabled()
	) {
		const currentVersion = state.documentVersions.get(normalizedPath);
		if (currentVersion !== undefined && currentVersion > requestVersion) {
			return undefined;
		}
	}
	return result;
}

/**
 * #1716: the sender (`safeSendRequest`) rejects with this EXACT message only
 * when its own timer wins the race — mirrors #1713's `isPullTimeoutError`. A
 * request that already failed fast (or a stale-message coincidence) is not a
 * timeout and is not recorded as one.
 */
function isNavTimeoutError(err: unknown, timeoutMs: number): boolean {
	return err instanceof Error && err.message === `Timeout after ${timeoutMs}ms`;
}

/**
 * #1620 residual 1: `withDeadline` rejects with this EXACT message only when
 * its own timer wins the race — mirrors #1713's `isPullTimeoutError` and
 * #1716's `isNavTimeoutError`. `clientShutdown`'s two catches previously
 * treated ANY rejection (a real timeout OR an immediate protocol error) as
 * "timed out"; honest for the rolled-up `shutdownOutcome` (both are
 * "forced"), imprecise for the per-field flag a log reader keys on.
 */
function isShutdownTimeoutError(err: unknown, timeoutMs: number): boolean {
	return err instanceof Error && err.message === `Timeout after ${timeoutMs}ms`;
}

// #1716: subject/scope used when a nav request has no `staleCheckPath` (e.g.
// workspaceSymbol, call-hierarchy follow-ups) — mirrors WORKSPACE_PULL_SCOPE
// above for the same reason: telemetry identity needs a stable placeholder
// where there is no real path.
const NAV_REQUEST_NO_PATH_SCOPE = "*no-path*";

/**
 * #1716: `navRequest` is the highest-volume LSP call site — hover,
 * definition, references, signatureHelp, documentSymbol, workspace/symbol,
 * call hierarchy all route through it, often several times per turn. A stuck
 * server can storm timeouts across many methods and files far faster than
 * the pull-diagnostic path #1713 fixed, so a per-event latency.log write
 * (that fix's shape) would itself become the flood. Every timeout is still
 * counted exactly, via the degradation ledger (bounded, in-memory, no I/O),
 * but only the RISING EDGE — the first occurrence per (method, file) this
 * session — also pays for a detailed log write. `incrementDegradationCount`'s
 * return value (`true` on the first occurrence for a kind/subject pair) is
 * reused as that rising-edge gate instead of a second hand-rolled latch: it
 * already re-arms at session_start via `resetDegradationLedger`, so this
 * adds zero new module state. Never throws: telemetry must not perturb a
 * path that has already decided to return `undefined` regardless.
 */
function recordNavTimeoutTelemetry(args: {
	method: string;
	scope: string | undefined;
	budgetMs: number;
	elapsedMs: number;
}): void {
	// #1743: `risingEdgePer: "identity"` is the same gate this site hand-rolled
	// off `incrementDegradationCount`'s return value, now expressed as an
	// option. The ledger still counts every timeout exactly, per (method, file).
	emitBounded(
		"lsp_nav_request_timeout",
		`${args.method}:${args.scope ?? NAV_REQUEST_NO_PATH_SCOPE}`,
		{
			type: "phase",
			filePath: args.scope ?? NAV_REQUEST_NO_PATH_SCOPE,
			durationMs: args.elapsedMs,
			metadata: { method: args.method, effectiveBudgetMs: args.budgetMs },
		},
		{
			ledgerKind: "lsp-nav-request-timeout",
			risingEdgePer: "identity",
			reason: `timeout budget=${args.budgetMs}ms elapsed=${args.elapsedMs}ms`,
		},
	);
}

/**
 * #1716: nav-request sibling of #1713's `armLateAnswerTelemetry`. Runs from
 * the sender's `onLateSettle` hook when a request abandoned by timeout
 * answers after all. Purely observational, never touches `state`, and creates
 * no timer, socket, or other handle.
 *
 * Bounded the same way as the timeout record above: every late answer is
 * counted exactly via the ledger, but only the rising edge per (method,
 * file) also writes an `lsp_nav_late_answer_discarded` record.
 *
 * Nav answers are read-once — unlike diagnostics' persistent pull cache,
 * there is no stale value this could poison — so this exists purely for
 * observability: telling a dogfood session "truly hung" apart from
 * "answered late", the same distinction #1713 made possible for pulls. An
 * abandoned request that eventually failed rather than answering is not an
 * "answer discarded" event, and the sender hands this hook only answers.
 */
function recordNavLateAnswerTelemetry(args: {
	method: string;
	scope: string | undefined;
	requestStartedAt: number;
}): void {
	try {
		const elapsedMs = Date.now() - args.requestStartedAt;
		// #1743: same rising-edge gate as the timeout record above, now
		// carried by the helper instead of hand-rolled here.
		emitBounded(
			"lsp_nav_late_answer_discarded",
			`${args.method}:${args.scope ?? NAV_REQUEST_NO_PATH_SCOPE}`,
			{
				type: "phase",
				filePath: args.scope ?? NAV_REQUEST_NO_PATH_SCOPE,
				durationMs: elapsedMs,
				metadata: { method: args.method },
			},
			{
				ledgerKind: "lsp-nav-late-answer",
				risingEdgePer: "identity",
				reason: `late nav answer discarded after ${elapsedMs}ms`,
			},
		);
	} catch {
		// Telemetry must never break the observed path.
	}
}

/**
 * #1969: pick the request the liveness probe may send to THIS server.
 *
 * The probe only needs a round-trip, so any request works — but it must be one
 * the server advertised. #1277 originally hardcoded `workspace/symbol` because
 * it needs no open document, and treated `MethodNotFound` as proof of life.
 * That rationale is sound for the round-trip, and wrong as a default: a server
 * that does not implement the method logs an error for every probe. ast-grep's
 * tower_lsp backend wrote "got a 'workspace/symbol' request, but it is not
 * implemented" on each one, and its `code=1` deaths clustered after them
 * (#1969). pi-lens must not keep pushing an unimplemented method at a server
 * just to learn it is awake.
 *
 * The ladder, best first:
 *  1. `workspace/symbol` when `workspaceSymbolProvider` is advertised — the
 *     #1277 probe, unchanged, and still needs no open document.
 *  2. `textDocument/documentSymbol` on an already-open document when
 *     `documentSymbolProvider` is advertised. Read-only, scoped to a document
 *     the server already has, and cheap.
 *  3. `textDocument/hover` at the start of an already-open document when
 *     `hoverProvider` is advertised. This step is what keeps ast-grep covered:
 *     `docs/servercapabilities.md:53` records its advertised set as
 *     codeActionProvider, executeCommandProvider, hoverProvider and
 *     textDocumentSync — no symbol provider of either kind. #1714's own
 *     measurement (clients/lsp/index.ts, `paceAuxNotify`) timed hover against
 *     the real ast-grep binary at 1 ms idle and 2086 ms behind 30 `didOpen`s,
 *     the same ordering proof it recorded for `workspace/symbol`. So the
 *     notify throttle keeps a real barrier here, not a hollow one.
 *  4. Nothing. The caller then reports liveness from process and connection
 *     state alone, and records that it did.
 *
 * `MethodNotFound`-counts-as-alive still holds for every probe: dynamic
 * registration can retract a capability after `initialize`, and an error reply
 * is still a reply. What changes is that pi-lens no longer PROVOKES that error
 * on every probe.
 */
function chooseLivenessProbe(
	state: LSPClientState,
): { method: string; params: unknown } | undefined {
	if (state.operationSupport?.workspaceSymbol === true) {
		return {
			method: "workspace/symbol",
			params: { query: LIVENESS_PING_QUERY },
		};
	}
	const openUri = firstOpenDocumentUri(state);
	if (openUri === undefined) return undefined;
	if (state.operationSupport?.documentSymbol === true) {
		return {
			method: "textDocument/documentSymbol",
			params: { textDocument: { uri: openUri } },
		};
	}
	if (state.operationSupport?.hover === true) {
		return {
			method: "textDocument/hover",
			params: {
				textDocument: { uri: openUri },
				position: { line: 0, character: 0 },
			},
		};
	}
	return undefined;
}

/** URI of any document this client currently holds open, if it holds one. */
function firstOpenDocumentUri(state: LSPClientState): string | undefined {
	for (const normalizedPath of state.openDocuments) {
		const uri = state.openDocumentUris?.get(normalizedPath);
		if (uri !== undefined) return uri;
	}
	return undefined;
}

// #1277: cheap liveness round-trip used by the silent-clean gates in
// `index.ts`. `isAlive()`/`checkAlive()` only look at process/connection
// state — a server that accepted the notify write and then wedged (still
// running, connection still open, just never replying) reads as "alive" by
// those checks even though it will never answer anything again. This sends a
// real request (see `chooseLivenessProbe` for which, #1969) and reports
// whether the connection round-tripped it — success, a genuine
// protocol-level error (e.g. MethodNotFound), and a stream-destroyed/
// cancelled response (safeSendRequest swallows those to `undefined`, so the
// final `isClientAlive` re-check is what catches "died mid-flight") ALL count
// as "alive"; only a real timeout, or the connection having gone down by the
// time this resolves, reports dead. The response content itself is never
// inspected — only whether one arrived in time.
async function clientPingLiveness(
	state: LSPClientState,
	timeoutMs: number = LIVENESS_PING_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<boolean> {
	if (!isClientAlive(state)) return false;
	// #5895 r11: an aborted caller learns nothing about liveness, on either
	// branch below. The probe branch already answered false after its send
	// settled; the probe-less one answered from process state, so a touch the
	// caller's Escape cut short certified a silent-on-clean server's silence
	// as clean.
	if (signal?.aborted) return false;
	const probe = chooseLivenessProbe(state);
	if (probe === undefined) {
		// #1969: no advertised method to probe with, so this answer comes from
		// process and connection state alone — exactly the checks the probe
		// exists to strengthen. Say so in the ledger rather than let a weaker
		// verdict pass as the strong one. Rising edge per server, via the
		// ledger's own tally; the count carries the repeats.
		try {
			incrementDegradationCount({
				kind: "lsp-liveness-probe-unsupported",
				subject: state.serverId,
				reason:
					"no advertised request method to probe with (no " +
					"workspaceSymbolProvider, and no open document with " +
					"documentSymbolProvider or hoverProvider); liveness from " +
					"process and connection state only",
			});
		} catch {
			// Telemetry must never break the observed path.
		}
		return isClientAlive(state);
	}
	try {
		// #5097: a timed-out probe is cancelled and released, so a wedged server
		// holds one pending request at a time, not one per touch. The signal is the
		// caller's own, never the ambient one: the ping is also a shared barrier
		// (`paceAuxNotify`'s `record.drain`), and one waiter's Esc must not cancel
		// the barrier the others wait on. An abort cancels and releases it the
		// same way.
		await safeSendRequest(
			state.connection,
			probe.method,
			probe.params,
			signal,
			undefined,
			{ timeoutMs, cancel: true },
		);
		// The sender settles an aborted call with `undefined`, as it does an
		// answered probe that returned nothing: an abort proves nothing about the
		// server, so it must not fall through to the alive re-check below.
		if (signal?.aborted) return false;
	} catch (err) {
		if (err instanceof Error && err.message.startsWith("Timeout after")) {
			return false;
		}
		// A real protocol-level error reply still proves the server round-
		// tripped the request — fall through to the alive re-check below
		// rather than treating an error response as "dead".
	}
	return isClientAlive(state);
}

// #2479: `activeMutationContext` is DERIVED state, not a stack. The frame that
// takes `activeMutationDepth` 0 -> 1 owns the context for its whole lifetime
// (`mutationContextOwner`); the slot merely exposes that owner while it is the
// ONLY frame in flight. Deeper or overlapping frames therefore empty the slot
// for as long as they are open — concurrent and nested commands deliberately
// do not cross-correlate — and it refills by itself when they unwind, with no
// frame having to remember anything.
//
// Recomputing beats saving and restoring because these frames do not nest:
// `LSPClient.executeCommand` and `LSPService.executeCommand` fan out with no
// mutex, parallel `lsp_navigation` calls with `apply: true` overlap, and #449
// light mode shares one client across agents. With A (the owner), B and C
// overlapping and the MIDDLE one settling first, a per-frame restore hands A's
// context back while C's window is the open one — and `LspMutationContext`
// carries a cwd plus a directly-threaded runtime/cacheManager, with
// `readTurnState` / `appendProjectChange` cwd-scoped, so that routes a live
// edit's bookkeeping into another project's change log (strictly worse than
// the honest fallback the pre-#2479 code gave). An owner-liveness flag does
// not fix it either: it answers "is an owner live", not "does the slot belong
// to the window this edit is in" — and C's own unwind then puts back the
// `undefined` it saved while the owner is still running, resurrecting #2479
// (review round 3). Deriving answers the second question by construction, and
// "no command in flight == no context" — the invariant the
// `serverEditsAllowed` gate on `workspace/applyEdit` is paired with — falls
// out of it with no depth-0 special case.
function syncMutationContextSlot(state: LSPClientState): void {
	state.activeMutationContext =
		state.activeMutationDepth === 1 ? state.mutationContextOwner : undefined;
}

// Run an advertised server command via workspace/executeCommand, with the
// generous EXECUTE_COMMAND_TIMEOUT_MS anti-deadlock backstop. Preserves the
// hardening invariants: allowlist-by-advertisement (only commands the server
// declared) and the serverEditsAllowed window that gates server-driven
// applyEdit to the duration of an explicit call. Exported with an overridable
// `timeoutMs` for the #365 regression tests.
export async function runServerCommand(
	state: LSPClientState,
	command: string,
	args: unknown[] | undefined,
	timeoutMs: number = EXECUTE_COMMAND_TIMEOUT_MS,
	mutationContext?: LspMutationContext,
): Promise<{ executed: boolean; result?: unknown; reason?: string }> {
	if (!isClientAlive(state)) {
		return { executed: false, reason: "lsp client not alive" };
	}
	if (!state.advertisedCommands.has(command)) {
		return {
			executed: false,
			reason: `command "${command}" is not advertised by the ${state.serverId} server`,
		};
	}
	state.serverEditsAllowed += 1;
	state.activeMutationDepth = (state.activeMutationDepth ?? 0) + 1;
	// #2479: the frame that takes the depth to 1 owns the context; the slot is
	// derived from that owner (see `syncMutationContextSlot` above). The
	// pre-#2479 shape only ever CLEARED the slot, and only once the depth
	// returned to 0, so a nested `executeCommand` unwinding from depth 2 back
	// to 1 left the OUTER call without its own context for the rest of its
	// window: every server-initiated `applyEdit` it still solicited read
	// `undefined`, fell to the mutation bridge, and carried the generic
	// `agent-tool:lsp-workspace-applyEdit` receipt instead of the outer
	// operation's own (`lsp-rename` / `lsp-execute-command`).
	const isMutationContextOwner = state.activeMutationDepth === 1;
	if (isMutationContextOwner) {
		state.mutationContextOwner = mutationContext;
	}
	syncMutationContextSlot(state);
	try {
		let result: unknown;
		try {
			// #5097: no cancel, the command may be applying server-side; the busy
			// count is released locally when the backstop fires.
			result = await safeSendRequest<unknown>(
				state.connection,
				"workspace/executeCommand",
				{ command, arguments: args ?? [] },
				undefined,
				undefined,
				{ timeoutMs, cancel: false },
			);
		} catch (err) {
			// Generous backstop only: a timeout means the server is hung (or the
			// command is running longer than the ceiling). Surface it honestly — the
			// command may still be applying — instead of hanging the caller. Real
			// (non-timeout) errors still propagate.
			if (err instanceof Error && err.message.startsWith("Timeout after")) {
				return {
					executed: false,
					reason: `workspace/executeCommand timed out after ${timeoutMs}ms — the command may still be applying server-side`,
				};
			}
			throw err;
		}
		return { executed: true, result };
	} finally {
		state.serverEditsAllowed -= 1;
		state.activeMutationDepth = Math.max(
			0,
			(state.activeMutationDepth ?? 0) - 1,
		);
		// The owner drops its context; every frame then resyncs. Both the
		// hand-back to a still-live owner once the deeper frames unwind and
		// the empty slot while more than one frame is open are consequences of
		// the derivation, not separate rules each frame has to get right
		// (#2479 review rounds 2/3).
		if (isMutationContextOwner) {
			state.mutationContextOwner = undefined;
		}
		syncMutationContextSlot(state);
	}
}

// #1412 H1/H2: read-only sibling of runServerCommand for telemetry/identity
// probes that must NOT participate in the mutation-acceptance window. Unlike
// runServerCommand this never touches serverEditsAllowed, activeMutationDepth,
// or activeMutationContext — a probe firing mid-flight must leave a concurrent
// real executeCommand's mutation context untouched, and must not itself open
// the workspace/applyEdit acceptance window (client.ts's applyEdit handler
// gates on serverEditsAllowed > 0). Preserves the allowlist-by-advertisement
// invariant. Short PROBE_COMMAND_TIMEOUT_MS backstop — this is a diagnostic
// sample, not a mutation, and must never hold anything up for anywhere near
// EXECUTE_COMMAND_TIMEOUT_MS.
export async function runReadOnlyServerCommand(
	state: LSPClientState,
	command: string,
	args: unknown[] | undefined,
	timeoutMs: number = PROBE_COMMAND_TIMEOUT_MS,
	caller?: { abortSignal: AbortSignal | undefined },
): Promise<{ executed: boolean; result?: unknown; reason?: string }> {
	if (!isClientAlive(state)) {
		return { executed: false, reason: "lsp client not alive" };
	}
	if (!state.advertisedCommands.has(command)) {
		return {
			executed: false,
			reason: `command "${command}" is not advertised by the ${state.serverId} server`,
		};
	}
	// #4801, #5097: a timed-out probe is abandoned for good, so the sender
	// cancels it on the wire and releases it locally, and the client is idle
	// when this call resumes. Without it the request stayed pending for as long
	// as the server stayed silent, kept the connection busy, and kept
	// `ClientRegistry` from ever evicting the client.
	// #5097: the call's abort (Esc, a firing bound) releases the probe the way
	// its timeout does, minus the timeout's record: an abort is no degradation.
	// #6015: a caller that names its abort owns it, undefined included.
	const abortSignal = caller ? caller.abortSignal : getAmbientAbortSignal();
	try {
		const result = await safeSendRequest<unknown>(
			state.connection,
			"workspace/executeCommand",
			{ command, arguments: args ?? [] },
			abortSignal,
			undefined,
			{ timeoutMs, cancel: true },
		);
		if (result === undefined && abortSignal?.aborted) {
			return { executed: false, reason: "aborted" };
		}
		return { executed: true, result };
	} catch (err) {
		if (err instanceof Error && err.message.startsWith("Timeout after")) {
			// #4801: a regression of the release is otherwise invisible in
			// production. The request ceiling is not the caller-deadline abandon
			// `warm-attach-membership-probe-abandoned` records, and the caller only
			// sees a `timed out after ...ms` reason either way. One row per server
			// per session: a wedged server is probed once per attach.
			recordDegradationOnce({
				kind: "lsp-readonly-command-released",
				subject: state.serverId,
				reason: `${command} timed out after ${timeoutMs}ms; the request was cancelled and released locally`,
			});
			return {
				executed: false,
				reason: `workspace/executeCommand timed out after ${timeoutMs}ms`,
			};
		}
		throw err;
	}
}

function validateWorkspaceEditVersions(
	state: LSPClientState,
	edit: { documentChanges?: unknown[] },
): void {
	for (const change of edit.documentChanges ?? []) {
		if (
			typeof change !== "object" ||
			change === null ||
			!("textDocument" in change)
		)
			continue;
		const textDocument = (
			change as { textDocument?: { uri?: unknown; version?: unknown } }
		).textDocument;
		if (
			!textDocument ||
			typeof textDocument.uri !== "string" ||
			textDocument.version == null
		)
			continue;
		const current = state.documentVersions.get(
			normalizeMapKey(uriToPath(textDocument.uri)),
		);
		if (current === undefined || current !== textDocument.version) {
			throw new Error(
				`stale workspace edit document version for ${textDocument.uri}`,
			);
		}
	}
}

// Neutralize numeric `textDocument.version` stamps AFTER they have been
// validated against the live document map. The tool apply paths (rename
// apply:true in tools/lsp-navigation.ts, code-action autofix in
// actionable-warnings.ts) call applyWorkspaceEdit without a documentVersions
// map, so a preserved numeric version would fail preflight 100% of the time for
// servers that stamp real versions (gopls stamps open documents). Setting the
// version to null is the spec's "do not check" — the freshness guarantee has
// already been provided here by validateWorkspaceEditVersions at the correct
// moment. The server-initiated workspace/applyEdit handler does NOT route
// through here (it applies params.edit directly with state.documentVersions),
// so its real preflight version check is left fully intact.
function stripDocumentVersions(edit: LSPWorkspaceEdit): LSPWorkspaceEdit {
	if (!Array.isArray(edit.documentChanges)) return edit;
	const documentChanges = edit.documentChanges.map((change) => {
		if (
			typeof change === "object" &&
			change !== null &&
			"textDocument" in change &&
			"edits" in change
		) {
			const textDocument = (change as { textDocument?: { version?: unknown } })
				.textDocument;
			if (textDocument && typeof textDocument.version === "number") {
				return {
					...(change as Record<string, unknown>),
					textDocument: { ...textDocument, version: null },
				};
			}
		}
		return change;
	});
	return { ...edit, documentChanges } as LSPWorkspaceEdit;
}

export async function normalizeClientWorkspaceEdit(
	state: LSPClientState,
	edit: LSPWorkspaceEdit,
): Promise<LSPWorkspaceEdit> {
	validateWorkspaceEditVersions(state, edit);
	const normalized = (await normalizeWorkspaceEditToUtf16(
		edit,
		state.positionEncoding,
		state.root,
	)) as LSPWorkspaceEdit;
	return stripDocumentVersions(normalized);
}

async function resolveCodeActionBestEffort(
	state: LSPClientState,
	action: LSPCodeAction,
): Promise<LSPCodeAction> {
	if (!isClientAlive(state)) return action;
	if (action.edit) {
		return {
			...action,
			edit: await normalizeClientWorkspaceEdit(
				state,
				action.edit as LSPWorkspaceEdit,
			),
		};
	}
	if (!state.operationSupport.codeActionResolve) {
		recordDegradationOnce({
			kind: "lsp-capability-skip",
			subject: `${state.serverId}:codeAction/resolve`,
			reason: "server did not advertise codeActionProvider.resolveProvider",
		});
		return action;
	}
	let resolved: LSPCodeAction | null | undefined;
	try {
		resolved = await safeSendRequest<LSPCodeAction>(
			state.connection,
			"codeAction/resolve",
			action,
			getAmbientAbortSignal(),
			undefined,
			{ timeoutMs: NAV_REQUEST_TIMEOUT_MS, cancel: true },
		);
	} catch {
		// codeAction/resolve is optional. Keep the original lightweight action when
		// the server does not support resolve or fails to populate an edit.
		return action;
	}
	if (!resolved || typeof resolved !== "object") return action;
	const merged = { ...action, ...resolved };
	return merged.edit
		? {
				...merged,
				edit: await normalizeClientWorkspaceEdit(
					state,
					merged.edit as LSPWorkspaceEdit,
				),
			}
		: merged;
}

// --- Client Factory ---

/**
 * #4532 gap 9: the client's record of the payload it last sent for a document
 * (`LSPClient.getSentContent`), read from state. Exported because a client
 * double built on a real `LSPClientState` must answer the touch gate with this
 * reader rather than a hand-rolled copy of the rule.
 */
export function sentContentFor(
	state: LSPClientState,
	filePath: string,
):
	| {
			hash: string;
			savedHash?: string | undefined;
			changedAtMs?: number | undefined;
			openedAtMs?: number | undefined;
			openedHash?: string | undefined;
			clientStartedAtMs?: number | undefined;
	  }
	| undefined {
	const sent = state.documentContentHashes.get(normalizeMapKey(filePath));
	return (
		sent && {
			hash: sent.hash,
			savedHash: sent.savedHash,
			changedAtMs: sent.changedAtMs,
			openedAtMs: sent.openedAtMs,
			openedHash: sent.openedHash,
			clientStartedAtMs: state.startedAtMs,
		}
	);
}

/**
 * #4532 gap 9 F1: is a content send for this document running or queued?
 *
 * `sentContentFor` says what the server has LANDED. `enqueueDocumentNotify`
 * works one entry at a time and coalesces an unstarted entry with the last one
 * enqueued for the same path, so while this is true the record is not the
 * server's final state: the send still running, or the entry behind it, is
 * what the server ends on. Same export reason as `sentContentFor`.
 *
 * #4532 gap 9 round 4: a save-only entry is `sendDidSaveForHeldDocument`,
 * which writes no content and closes nothing, so it leaves the record as the
 * server's final state and does not answer here. Counting it did exactly the
 * harm this gate exists to prevent: a slow `didSave` made the next identical
 * touch look uncovered, and its redundant `didChange` cleared the cached
 * diagnostics. A didClose is NOT save-only: removing the document is the
 * strongest change to it, so it always answers true.
 */
export function hasNotifyInFlightFor(
	state: LSPClientState,
	filePath: string,
): boolean {
	const queue = state.notifyChangeQueues.get(normalizeMapKey(filePath));
	return (
		queue?.active?.saveOnly === false || queue?.pending?.saveOnly === false
	);
}

export async function createLSPClient(options: {
	serverId: string;
	process: LSPProcess;
	root: string;
	/** Session cwd, distinct from the language-server project root. */
	sessionCwd?: string;
	initialization?: Record<string, unknown>;
	initializeTimeoutMs?: number;
	/** See `LSPServerInfo.spawn`'s `launchVariant` (server.ts) — which concrete
	 *  binary/protocol variant was launched for this server id. Undefined =
	 *  single-variant server or not yet reported; consumers must treat that as
	 *  the classic/default behavior (fail-safe). */
	launchVariant?: LspLaunchVariant;
	/** See `LSPServerInfo.settingsSection` (server.ts): the section name
	 *  under which `initialization` answers `workspace/configuration`. */
	settingsSection?: string;
	/** The declared role ({@link LspServerRole}); an auxiliary's failed config
	 *  gates its empty publications (#4764). Absent behaves as non-auxiliary. */
	role?: LspServerRole;
	/** #5131 round 2: `LSPServerInfo.custom`, a config-declared server. Its
	 *  first-open notice can be its own echo ({@link LSPClientState.holdsOwnNoticeEcho}). */
	custom?: boolean;
	/** #5123: `LSPServerInfo.echoesOwnNotice`, a built-in row whose first-open
	 *  notice can be its own echo, as a config-declared server's can. */
	echoesOwnNotice?: boolean;
	onDiagnosticsPublished?: (serverId: string) => void;
	/** #5700: `LSPClientState.openDocumentCap`, from the registry. */
	openDocumentCap?: number;
}): Promise<LSPClientInfo> {
	installCrashGuard();

	const {
		serverId,
		process: lspProcess,
		root,
		sessionCwd,
		initialization,
		initializeTimeoutMs = INITIALIZE_TIMEOUT_MS,
		launchVariant,
		settingsSection,
		role,
		custom,
		echoesOwnNotice,
		onDiagnosticsPublished,
	} = options;

	// #449/#472: register this LSP child in the cross-process instance registry
	// as soon as we have a live pid — BEFORE `initialize` completes, not after.
	// Registering early means a child that dies/hangs during initialize (the
	// catch block below kills it) is still deregistered, on its observed exit,
	// and a process that crashes mid-initialize is still
	// visible to the orphan reaper rather than silently untracked. Fire-and-
	// forget: registry I/O must never block or fail LSP startup.
	void recordLspChild({
		pid: lspProcess.pid,
		serverId,
		command: lspProcess.command,
		marker: extractSpawnMarker(lspProcess.args),
		sessionIdentity: {
			projectRoot: sessionCwd ?? process.cwd(),
			rootSource: sessionCwd ? "service-cwd" : "lsp-fallback",
			startedAt: new Date(
				workspaceDiagnosticsCacheSessionStart(),
			).toISOString(),
		},
	}).catch((err) => {
		// best-effort observability — never fail LSP startup over this
		logLatency({
			type: "phase",
			phase: "lsp_registry_write_failed",
			filePath: "",
			durationMs: 0,
			metadata: { op: "record", pid: lspProcess.pid, error: String(err) },
		});
	});
	// #5699: the entry leaves when the leader is observed dead, never when a
	// teardown starts. A host killed between the two then keeps the record the
	// next session's reaper reads. #5985: and only once the leader's process
	// group is gone too: a member that outlived the leader keeps the row, so a
	// host killed before the group ends leaves its reaper a record. #1724: the
	// spawn's marker guards the pid-recycling window, so a NEW child that
	// claimed this pid stays listed.
	const removeRow = (): void => {
		void removeLspChild(
			lspProcess.pid,
			extractSpawnMarker(lspProcess.args),
		).catch((err) => {
			logLatency({
				type: "phase",
				phase: "lsp_registry_write_failed",
				filePath: "",
				durationMs: 0,
				metadata: { op: "remove", pid: lspProcess.pid, error: String(err) },
			});
		});
	};
	const forgetChild = (): void => {
		releaseWhenGroupGone(lspProcess.pid, removeRow);
	};
	if (
		lspProcess.process.exitCode != null ||
		lspProcess.process.signalCode != null
	)
		forgetChild();
	else lspProcess.process.on("exit", forgetChild);

	const startupState: {
		exitCode: number | null;
		exitSignal: NodeJS.Signals | null;
		closeCode: number | null;
		closeSignal: NodeJS.Signals | null;
		stderr: string;
	} = {
		exitCode: null,
		exitSignal: null,
		closeCode: null,
		closeSignal: null,
		stderr: "",
	};

	// Persistent stderr ring buffer — captures last ~100 lines for diagnostics.
	// Used in error messages to show what the server said before dying.
	const stderrRing: string[] = [];
	const MAX_STDERR_LINES = 100;

	const onStderr = (chunk: Buffer | string): void => {
		stderrRing.push(chunk.toString());
		if (stderrRing.length > MAX_STDERR_LINES) stderrRing.shift();
		// Also capture startup stderr for the initialized-failed error path
		if (startupState.stderr.length < 4096) {
			startupState.stderr += chunk.toString();
		}
	};

	const recentStderr = (lines = 10): string =>
		stderrRing.slice(-lines).join("").trim();

	// Pre-request health check — returns error string if process is dead.
	const checkProcessAlive = (): string | undefined => {
		const exited = lspProcess.process.exitCode;
		if (exited !== null) {
			const tail = recentStderr(20);
			return `LSP server ${serverId} exited with code ${exited}${tail ? `. stderr: ${tail}` : ""}`;
		}
		if ((lspProcess.process as { killed?: boolean }).killed) {
			return `LSP server ${serverId} was killed`;
		}
		return undefined;
	};

	const onProcessExit = (
		code: number | null,
		signal: NodeJS.Signals | null,
	): void => {
		startupState.exitCode = code;
		startupState.exitSignal = signal;
	};
	const onProcessClose = (
		code: number | null,
		signal: NodeJS.Signals | null,
	): void => {
		startupState.closeCode = code;
		startupState.closeSignal = signal;
	};

	(lspProcess.stderr as NodeJS.ReadableStream).on("data", onStderr);
	lspProcess.process.on("exit", onProcessExit);
	lspProcess.process.on("close", onProcessClose);

	// Attach persistent 'error' listeners to all three stdio streams.
	//
	// Why: when the LSP process exits, Node.js destroys its stdio streams and
	// may emit 'error' (ERR_STREAM_DESTROYED / EPIPE / ECONNRESET) on them.
	// Without a listener that becomes an uncaught exception.
	//
	// vscode-jsonrpc covers stdin/stdout during the connection lifetime but
	// removes its listeners on dispose(). Our permanent listeners cover the gap.
	const streamErrorHandler =
		(_label: string) => (err: Error & { code?: string }) => {
			if (
				err.code === "ERR_STREAM_DESTROYED" ||
				err.code === "ERR_STREAM_WRITE_AFTER_END" ||
				err.code === "EPIPE" ||
				err.code === "ECONNRESET"
			)
				return;
		};
	(lspProcess.stdin as NodeJS.WritableStream).on(
		"error",
		streamErrorHandler("stdin"),
	);
	(lspProcess.stdout as NodeJS.ReadableStream).on(
		"error",
		streamErrorHandler("stdout"),
	);
	(lspProcess.stderr as NodeJS.ReadableStream).on(
		"error",
		streamErrorHandler("stderr"),
	);

	const reader = new StreamMessageReader(lspProcess.stdout);
	// #5169: no onPartialMessage consumer; prevent the ref’d timer from arming.
	reader.partialMessageTimeout = 0;
	const connection = createMessageConnection(
		reader,
		new StreamMessageWriter(lspProcess.stdin),
	);

	// Local event emitter — signals waitForDiagnostics when new diagnostics arrive.
	// Scoped to this client instance. setMaxListeners guards against Node.js warning
	// for concurrent waitForDiagnostics calls.
	const diagnosticEmitter = new EventEmitter();
	diagnosticEmitter.setMaxListeners(50);

	// SAFETY: three fields below are seeded `undefined as unknown as T` because
	// they cannot be built here. `workspaceDiagnosticsSupport` and
	// `operationSupport` are derived from the server's `initialize` result, and
	// `watchQueue`'s flush closure needs `state` itself. Each is assigned
	// in this same function before `state` reaches any caller:
	// `state.watchQueue` on the statement immediately after this literal, and
	// the two capability fields right after the `initialize` handshake
	// returns. Reorder that and the fields are genuinely `undefined` at their
	// declared non-optional types.
	const state: LSPClientState = {
		isConnected: true,
		isDestroyed: false,
		startedAtMs: Date.now(),
		createdAnnounced: new BoundedFifoMap<string, number>(4096),
		nextCreationId: 0,
		unrefreshedCreations: new BoundedFifoMap<string, UnrefreshedCreation>(4096),
		reportedMissingModules: new BoundedFifoMap<string, string[]>(512),
		shutdownRequested: false,
		shutdownPromise: undefined,
		shutdownOptions: undefined,
		exitedAt: undefined,
		connectionDisposed: false,
		lastError: undefined,
		connection,
		pushDiagnostics: new Map(),
		pushDiagnosticTimestamps: new Map(),
		documentPullDiagnostics: new Map(),
		documentPullDiagnosticTimestamps: new Map(),
		pullFailureHistory: [],
		pendingDiagnostics: new Map(),
		pendingPushWaits: new Set(),
		diagnosticPublicationCounts: new Map(),
		documentOpenedAt: new Map(),
		diagnosticEmitter,
		diagnosticsVersion: 0,
		diagnosticsVersionsByPath: new Map(),
		publicationStoreCountsByPath: new Map(),
		expectedPublicationsBeyondSends: new Map(),
		answerableSends: new Map(),
		documentVersions: new Map(),
		notifyChangeQueues: new Map(),
		sentReadStamps: new Map(),
		diagnosticDocVersions: new Map(),
		documentContentHashes: new Map(),
		incrementalTextRetainedEntries: 0,
		incrementalTextBearingPaths: new Set(),
		incrementalTextRetainedBytes: 0,
		diagnosticBindings: new Map(),
		pullResultIds: new Map(),
		documentPullDiagnosticsBySource: new Map(),
		pullGenerations: new Map(),
		pullRequestSequences: new Map(),
		workspacePullResultCache: new Map(),
		openDocuments: new Set(),
		// #4764: the declared role, so a config-load failure gates only an
		// auxiliary scanner's empty publications.
		...(role !== undefined && { serverRole: role }),
		// #5131 round 2: the echo hold reads a config-declared server, or a
		// built-in row that declares `echoesOwnNotice`.
		holdsOwnNoticeEcho: custom === true || echoesOwnNotice === true,
		// #3310: one-shot, per client session.
		emptyFirstPublishHoldSpent: false,
		rulesGeneration: 0,
		diagnosticFences: new Map(),
		closedDocuments: new Set(),
		...(options.openDocumentCap !== undefined && {
			openDocumentCap: options.openDocumentCap,
		}),
		openDocumentUris: new Map(),
		pendingOpens: new Set(),
		projectIdentityProbedFiles: new Set(),
		// these are filled in after initialize — cast to avoid two-phase init
		workspaceDiagnosticsSupport:
			// SAFETY: initialize fills this capability before any workspace diagnostic request.
			undefined as unknown as LSPWorkspaceDiagnosticsSupport,
		// SAFETY: initialize fills this capability before operation dispatch.
		operationSupport: undefined as unknown as LSPOperationSupport,
		staticDiagnosticsMode: "push-only",
		positionEncoding: "utf-16",
		syncKind: TEXT_DOCUMENT_SYNC_KIND_FULL,
		dynamicRegistrations: new Map(),
		advertisedCommands: new Set(),
		serverEditsAllowed: 0,
		activeMutationDepth: 0,
		serverId,
		launchVariant,
		root,
		lspProcess,
		// two-phase: the flush closure needs `state` (below)
		// SAFETY: state construction completes before the flush closure can run.
		watchQueue: undefined as unknown as WatchedFilesQueue,
	};
	activeLspClientSet().add(state);

	// #271: batch per-file workspace/didChangeWatchedFiles into one notification
	// per debounce window, so an N-file turn re-indexes the server once, not N×.
	state.watchQueue = new WatchedFilesQueue(
		(changes) => {
			if (!isClientAlive(state)) return;
			noteOwnNoticeFlushed(state, changes);
			void safeSendNotification(
				state.connection,
				"workspace/didChangeWatchedFiles",
				{ changes },
			);
		},
		undefined,
		// #4320: a creation can answer an import a cached finding reported missing.
		// #4346: the paths go with it, so only entries whose dependency scope
		// holds one are refused.
		(uris) => {
			noteWorkspaceFileCreated(state.serverId, state.root, uris.map(uriToPath));
			refreshProjectForCreations(state);
		},
	);

	// #4758: `initializationOptions` stays the server's own startup shape, while
	// the settings tree (what a `workspace/configuration` pull is answered from,
	// and the `didChangeConfiguration` payload) puts that blob under the section
	// the server asks for. rust-analyzer's startup options ARE its
	// `rust-analyzer` section, so the pull answer restates them instead of
	// sending `{}`.
	const settings =
		settingsSection && initialization
			? { [settingsSection]: initialization }
			: initialization;
	setupIncomingHandlers(state, settings, onDiagnosticsPublished);
	connection.listen();
	setupConnectionLifecycle(state, recentStderr);

	let initResult: Awaited<ReturnType<typeof safeSendRequest>>;
	try {
		initResult = await withDeadline(
			safeSendRequest(connection, "initialize", {
				processId: process.pid,
				rootUri: pathToUri(root),
				workspaceFolders: [{ name: "workspace", uri: pathToUri(root) }],
				capabilities: getStrategy(state.serverId, state.launchVariant)
					.workDoneProgress
					? {
							...CLIENT_CAPABILITIES,
							window: { workDoneProgress: true },
						}
					: CLIENT_CAPABILITIES,
				initializationOptions: initialization,
			}),
			{ ms: initializeTimeoutMs },
		);
	} catch (err) {
		// #1969: claim this kill BEFORE issuing it. `setupConnectionLifecycle`
		// ran above, so its `exit` and `close` handlers are already armed on
		// this child, and both read `state.shutdownRequested` to tell a crash
		// from a teardown we asked for. The kill below is one we asked for.
		// Without this line it reported as an unprompted death, fabricating a
		// `lsp-server-unexpected-close` entry reading
		// "code=1 signal=none stderr=empty" — character for character the
		// ast-grep signature this issue exists to make trustworthy — every time
		// a server merely failed to complete its handshake. It also silenced a
		// false `lsp_server_unexpected_exit` latency line that this path has
		// been writing since the #615 follow-up.
		state.shutdownRequested = true;
		// Hard-kill the hung process so it doesn't become a zombie.
		// SIGTERM alone is unreliable on Windows for cmd.exe/PowerShell trees.
		const pid = lspProcess.pid;
		// The registry entry recorded above leaves on the observed exit (#5699).
		void killProcessTree(lspProcess.process, pid);
		setTimeout(() => {
			// #1114: gate on the process's own observed `exitCode`/`signalCode`,
			// not `.killed` — `killProcessTree` above signals the POSIX process
			// GROUP via the raw `process.kill(-pid, …)`, which never touches
			// this `ChildProcess` instance's `.killed` flag, so `!…killed` here
			// was always true and this 2s backstop unconditionally re-sent
			// SIGKILL even when the group had already exited. `exitCode` alone
			// is insufficient too: a process that died FROM a signal (the
			// common case here — killProcessTree's own SIGTERM/SIGKILL) has
			// `exitCode === null` forever and only `signalCode` set, so
			// checking `exitCode === null` alone still re-SIGKILLs that corpse
			// on the common path (harmless — `kill()` on an already-exited pid
			// is a swallowed no-op — but not actually "observed still alive").
			// Require both null to mean "no exit observed by either signal".
			if (
				lspProcess.process.exitCode === null &&
				lspProcess.process.signalCode === null &&
				process.platform !== "win32"
			) {
				lspProcess.process.kill("SIGKILL");
			}
		}, 2000);
		throw err;
	} finally {
		(lspProcess.stderr as NodeJS.ReadableStream).off("data", onStderr);
	}

	if (initResult === undefined) {
		const compactStderr = startupState.stderr
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 320);
		const reinstallHint =
			serverId === "cpp"
				? "Install clangd (LLVM/clang-tools) and ensure clangd.exe is on PATH."
				: `Try reinstalling: npm install -g ${serverId}-language-server.`;
		const telemetry = [
			`pid=${lspProcess.pid}`,
			`exitCode=${startupState.exitCode ?? "none"}`,
			`exitSignal=${startupState.exitSignal ?? "none"}`,
			`closeCode=${startupState.closeCode ?? "none"}`,
			`closeSignal=${startupState.closeSignal ?? "none"}`,
			`root=${root}`,
			compactStderr ? `stderr=${compactStderr}` : "stderr=<empty>",
		].join(" ");
		throw new Error(
			`[lsp] ${serverId} failed to initialize - stream may have been destroyed. ` +
				`The server binary may be missing or crashed immediately. ${reinstallHint} ` +
				`telemetry: ${telemetry}`,
		);
	}

	state.workspaceDiagnosticsSupport =
		detectWorkspaceDiagnosticsSupport(initResult);
	state.operationSupport = detectOperationSupport(initResult);
	const capabilities = ((initResult as { capabilities?: unknown })
		?.capabilities ?? {}) as Record<string, unknown>;
	const workspace = isCapabilityRecord(capabilities.workspace)
		? capabilities.workspace
		: undefined;
	const fileOperations = isCapabilityRecord(workspace)
		? workspace.fileOperations
		: undefined;
	const malformedFileOperationRegistrations = new Set<
		"didCreate" | "willRename" | "didRename"
	>();
	if (isCapabilityRecord(fileOperations)) {
		for (const operation of ["didCreate", "willRename", "didRename"] as const) {
			if (
				fileOperations[operation] !== undefined &&
				parseFileOperationFilters(fileOperations[operation]) === undefined
			) {
				malformedFileOperationRegistrations.add(operation);
			}
		}
	}
	state.fileOperationMalformedRegistrations =
		malformedFileOperationRegistrations;
	if (isCapabilityRecord(fileOperations)) {
		state.fileOperationFilters = {
			didCreate: parseFileOperationFilters(fileOperations.didCreate),
			willRename: parseFileOperationFilters(fileOperations.willRename),
			didRename: parseFileOperationFilters(fileOperations.didRename),
		};
	}
	state.positionEncoding = negotiatePositionEncoding(
		(initResult as { capabilities?: unknown })?.capabilities,
	);
	state.syncKind = negotiateSyncKind(
		(initResult as { capabilities?: unknown })?.capabilities,
	);
	state.saveOptions = negotiateSaveOptions(
		(initResult as { capabilities?: unknown })?.capabilities,
		{
			// #6173: a measured `changeAnsweredOnSave` row (fallow) declares
			// its save through the strategy trait when its bare-number sync
			// shape cannot. Read through the launch variant, so a command
			// override (trait reset) gets no exception — its own object-shaped
			// declaration, if any, is still honored by negotiation itself.
			changeAnsweredOnSave:
				getStrategy(state.serverId, state.launchVariant)
					.changeAnsweredOnSave === true,
		},
	);
	state.rawCapabilityKeys = Object.keys(
		(initResult as { capabilities?: Record<string, unknown> })?.capabilities ??
			{},
	).sort((a, b) => a.localeCompare(b));
	for (const cmd of detectExecuteCommands(initResult)) {
		state.advertisedCommands.add(cmd);
	}
	state.staticDiagnosticsMode = state.workspaceDiagnosticsSupport.mode;

	await safeSendNotification(connection, "initialized", {});
	if (settings) {
		await safeSendNotification(connection, "workspace/didChangeConfiguration", {
			settings,
		});
	}

	return {
		serverId,
		root,
		connection,
		isAlive: () => isClientAlive(state),

		/** True if the server process has exited or been killed. */
		processExited: () =>
			lspProcess.process.exitCode !== null ||
			(lspProcess.process as { killed?: boolean }).killed === true,

		/** #1127: mirrors `state.shutdownRequested` — see interface doc. */
		wasShutdownIntentional: () => state.shutdownRequested,

		/** #1127: mirrors `state.exitedAt` — see interface doc. */
		getExitedAt: () => state.exitedAt,

		/** Last N lines of server stderr for diagnostics. */
		recentStderr: (lines?: number) => recentStderr(lines),
		getPullFailureHistory: () =>
			state.pullFailureHistory.map((entry) => ({
				...entry,
				message: entry.message.slice(0, 200),
			})),

		/** Pre-request health check — returns error string if dead. */
		checkAlive: () => checkProcessAlive(),

		/** #1277: cheap request round-trip proving the server still responds. */
		pingLiveness: (timeoutMs?: number, signal?: AbortSignal) =>
			clientPingLiveness(state, timeoutMs, signal),

		/** #5487: the server announced it is still loading (see interface doc). */
		readinessBlock: () => readinessBlockOf(state),

		/** #2358: the OS pid of the live server process (see interface doc). */
		getProcessPid: () => lspProcess.pid,

		notify: {
			async open(
				filePath,
				content,
				languageId,
				preserveDiagnostics,
				silent,
				saved,
				readStamp,
				contentHash,
			) {
				return handleNotifyOpen(
					state,
					filePath,
					content,
					languageId,
					preserveDiagnostics,
					silent,
					saved,
					readStamp,
					contentHash,
				);
			},
			async change(filePath, content, contentHash) {
				return handleNotifyChange(state, filePath, content, contentHash);
			},
			save(filePath, onlyIfOwed) {
				return handleNotifySave(state, filePath, onlyIfOwed);
			},
			watchedFileChange(filePath, type) {
				handleNotifyExternalChange(state, filePath, type);
			},
			flushWatched() {
				if (isClientAlive(state)) state.watchQueue.flush();
			},
			announceCreated(entries) {
				// Detached from the touch: a send that throws a non-stream error
				// is counted with the touch's own announcement failures.
				handleAnnounceCreated(state, entries).catch((cause: unknown) => {
					incrementDegradationCount({
						kind: "lsp-sibling-announcement",
						subject: `${state.serverId}:workspace/didCreateFiles`,
						reason: `didCreateFiles failed: ${String(cause)}`,
					});
				});
			},
		},

		getDiagnostics(filePath) {
			return getMergedDiagnosticsForPath(state, normalizeMapKey(filePath));
		},

		getConfigLoadFailure() {
			return state.configLoadFailure?.message;
		},

		getSentSettings() {
			return settings;
		},

		getDiagnosticBinding(filePath) {
			return state.diagnosticBindings.get(normalizeMapKey(filePath));
		},

		getDiagnosticsVersionForPath(filePath) {
			return diagnosticsVersionForPath(state, normalizeMapKey(filePath));
		},

		getDiagnosticsPublishedAt(filePath) {
			return diagnosticsPublishedAtForPath(state, normalizeMapKey(filePath));
		},

		getPublicationCountsForPath(filePath) {
			return publicationCountsForPath(state, normalizeMapKey(filePath));
		},

		getAnswerBacklogForPath(filePath) {
			return answerBacklogForPath(state, normalizeMapKey(filePath));
		},

		hasActiveProgress() {
			return hasActiveProgress(state);
		},

		getDocumentChangedAtMs(filePath) {
			return sentContentFor(state, filePath)?.changedAtMs;
		},

		hasPendingPublication(filePath) {
			return hasPendingPublication(state, normalizeMapKey(filePath));
		},

		waitForStoredFindings(filePath, deadlineAt) {
			return waitForStoredFindings(
				state,
				normalizeMapKey(filePath),
				deadlineAt,
			);
		},

		hasUnwithdrawnPushFindings(filePath) {
			return (
				state.unwithdrawnPushFindings?.has(normalizeMapKey(filePath)) ?? false
			);
		},

		getAllDiagnostics() {
			const result = new Map<
				string,
				{
					diags: LSPDiagnostic[];
					ts: number;
					binding?: StoredDiagnosticBinding;
					closed?: true;
				}
			>();
			const keys = new Set([
				...state.pushDiagnostics.keys(),
				...state.documentPullDiagnostics.keys(),
			]);
			for (const key of keys) {
				if (!storedAnswerStands(state, key)) continue;
				result.set(key, {
					diags: getMergedDiagnosticsForPath(state, key),
					ts: diagnosticsPublishedAtForPath(state, key) ?? 0,
					binding: state.diagnosticBindings.get(key),
					// #5700: the open-document cap closed it; the server no longer
					// re-checks it, so these are its last findings, not live ones.
					...(state.closedDocuments?.has(key) && { closed: true }),
				});
			}
			return result;
		},

		getTrackedDiagnosticPaths() {
			return [
				...new Set([
					...state.pushDiagnostics.keys(),
					...state.documentPullDiagnostics.keys(),
				]),
			];
		},

		pruneDiagnostics(predicate) {
			let removed = 0;
			const keys = new Set([
				...state.pushDiagnostics.keys(),
				...state.documentPullDiagnostics.keys(),
			]);
			for (const key of keys) {
				// #6104: the clear below would cancel a newer publish that is still in
				// its quiet window. That publish replaces this answer; a later prune
				// decides about it.
				if (state.pendingDiagnostics.has(key)) continue;
				const diags = getMergedDiagnosticsForPath(state, key);
				const ts = diagnosticsPublishedAtForPath(state, key) ?? 0;
				if (!predicate(key, ts, diags)) continue;
				clearDiagnosticsForPath(state, key);
				removed++;
			}
			return removed;
		},

		getWorkspaceDiagnosticsSupport() {
			return {
				...state.workspaceDiagnosticsSupport,
				...(state.documentPullOutcome !== undefined && {
					pullOutcome: state.documentPullOutcome,
				}),
			};
		},

		requestWorkspaceDiagnostics(budgetMs: number) {
			return clientRequestWorkspaceDiagnostics(state, budgetMs);
		},

		getOperationSupport() {
			return state.operationSupport;
		},

		getMalformedFileOperationRegistrations() {
			return state.fileOperationMalformedRegistrations ?? new Set();
		},

		getAdvertisedCommands() {
			return [...state.advertisedCommands];
		},

		getRawCapabilityKeys() {
			return state.rawCapabilityKeys ?? [];
		},

		getSaveOptions() {
			return state.saveOptions ? { ...state.saveOptions } : undefined;
		},

		getLaunchVariant() {
			return state.launchVariant;
		},

		async executeCommand(command, args, mutationContext) {
			return runServerCommand(
				state,
				command,
				args,
				EXECUTE_COMMAND_TIMEOUT_MS,
				mutationContext,
			);
		},

		async executeReadOnlyCommand(command, args, bound) {
			return bound === undefined
				? runReadOnlyServerCommand(state, command, args)
				: runReadOnlyServerCommand(state, command, args, bound.timeoutMs, {
						abortSignal: bound.abortSignal,
					});
		},

		get diagnosticsVersion() {
			return state.diagnosticsVersion;
		},

		async waitForDiagnostics(
			filePath,
			timeoutMs = DIAGNOSTICS_WAIT_TIMEOUT_MS,
			options,
		) {
			return clientWaitForDiagnostics(state, filePath, timeoutMs, options);
		},

		async definition(filePath, line, character) {
			const result = await navRequest<LSPLocation | LSPLocation[]>(
				state,
				"textDocument/definition",
				{
					textDocument: { uri: documentUri(state, filePath) },
					position: await toWirePosition(state, filePath, line, character),
				},
				filePath,
			);
			if (!result) return [];
			return Array.isArray(result) ? result : [result];
		},

		async typeDefinition(filePath, line, character) {
			const result = await navRequest<LSPLocation | LSPLocation[]>(
				state,
				"textDocument/typeDefinition",
				{
					textDocument: { uri: documentUri(state, filePath) },
					position: await toWirePosition(state, filePath, line, character),
				},
				filePath,
			);
			if (!result) return [];
			return Array.isArray(result) ? result : [result];
		},

		async declaration(filePath, line, character) {
			const result = await navRequest<LSPLocation | LSPLocation[]>(
				state,
				"textDocument/declaration",
				{
					textDocument: { uri: documentUri(state, filePath) },
					position: await toWirePosition(state, filePath, line, character),
				},
				filePath,
			);
			if (!result) return [];
			return Array.isArray(result) ? result : [result];
		},

		async references(filePath, line, character, includeDeclaration = true) {
			const result = await navRequest<LSPLocation[]>(
				state,
				"textDocument/references",
				{
					textDocument: { uri: documentUri(state, filePath) },
					position: await toWirePosition(state, filePath, line, character),
					context: { includeDeclaration },
				},
				filePath,
			);
			return result ?? [];
		},

		async hover(filePath, line, character) {
			const result = await navRequest<LSPHover>(
				state,
				"textDocument/hover",
				{
					textDocument: { uri: documentUri(state, filePath) },
					position: await toWirePosition(state, filePath, line, character),
				},
				filePath,
			);
			return result ?? null;
		},

		async signatureHelp(filePath, line, character) {
			const result = await navRequest<LSPSignatureHelp>(
				state,
				"textDocument/signatureHelp",
				{
					textDocument: { uri: documentUri(state, filePath) },
					position: await toWirePosition(state, filePath, line, character),
				},
				filePath,
			);
			return result ?? null;
		},

		async documentSymbol(filePath) {
			const result = await navRequest<LSPSymbol[]>(
				state,
				"textDocument/documentSymbol",
				{ textDocument: { uri: documentUri(state, filePath) } },
				filePath,
			);
			return result ?? [];
		},

		isDocumentOpen(filePath) {
			return state.openDocuments.has(normalizeMapKey(filePath));
		},

		openDocumentPaths() {
			return [...state.openDocuments];
		},

		getSentContent(filePath) {
			return sentContentFor(state, filePath);
		},

		hasNotifyInFlight(filePath) {
			return hasNotifyInFlightFor(state, filePath);
		},

		isBusy() {
			return isConnectionBusy(connection);
		},

		getDocumentUri(filePath) {
			return state.openDocumentUris?.get(normalizeMapKey(filePath));
		},

		async workspaceSymbol(query) {
			if (!isClientAlive(state)) return [];
			// Route through navRequest for the sender's shared ceiling — a hung
			// server would otherwise await forever (safeSendRequest only settles on
			// a reply or a destroyed stream). No staleCheckPath: not single-file.
			const result = await navRequest<LSPSymbol[]>(state, "workspace/symbol", {
				query,
			});
			return result ?? [];
		},

		async codeAction(filePath, line, character, endLine, endCharacter) {
			if (!isClientAlive(state)) return undefined;
			const uri = documentUri(state, filePath);
			// navRequest adds the sender's shared ceiling + single-file
			// stale-drop (matches documentSymbol); a hung server no longer awaits
			// forever, and code actions computed against superseded content drop.
			const result = await navRequest<unknown[]>(
				state,
				"textDocument/codeAction",
				{
					textDocument: { uri },
					range: {
						start: await toWirePosition(state, filePath, line, character),
						end: await toWirePosition(state, filePath, endLine, endCharacter),
					},
					context: {
						diagnostics: getMergedDiagnosticsForPath(
							state,
							normalizeMapKey(filePath),
						),
					},
				},
				filePath,
			);
			// #5258: only the server's own list (or its `null`, the protocol's "no
			// actions") is an answer. `undefined` is a request that was cancelled,
			// ContentModified twice, lost its stream or went stale; a reply that is
			// neither a list nor `null` is malformed, not "no actions".
			if (result === undefined) return undefined;
			if (result === null) return [];
			if (!Array.isArray(result)) return undefined;
			const actions = result.filter(
				(item): item is LSPCodeAction =>
					typeof item === "object" && item !== null && "title" in item,
			);
			return Promise.all(
				actions.map((action) => resolveCodeActionBestEffort(state, action)),
			);
		},

		async rename(filePath, line, character, newName) {
			const result = await navRequest<LSPWorkspaceEdit>(
				state,
				"textDocument/rename",
				{
					textDocument: { uri: documentUri(state, filePath) },
					position: await toWirePosition(state, filePath, line, character),
					newName,
				},
				filePath,
			);
			return result ? await normalizeClientWorkspaceEdit(state, result) : null;
		},

		closeDocument: (filePath) => closeDocument(state, filePath),

		async willRenameFiles(oldFilePath, newFilePath) {
			if (!isClientAlive(state)) return null;
			// #1971 review: the server registered WHICH paths it cares about.
			// Sending outside those filters asks a question the server never
			// signed up to answer.
			const oldUri = pathToUri(oldFilePath);
			const newUri = pathToUri(newFilePath);
			if (
				!(await fileOperationFiltersMatch(
					state.fileOperationFilters?.willRename,
					oldUri,
					newUri,
					oldFilePath,
					newFilePath,
				))
			) {
				recordDegradationOnce({
					kind: "lsp-capability-skip",
					subject: `${state.serverId}:workspace/willRenameFiles:filter`,
					reason: "filter-mismatch",
				});
				return null;
			}
			const result = await navRequest<LSPWorkspaceEdit>(
				state,
				"workspace/willRenameFiles",
				{
					files: [
						{
							oldUri,
							newUri,
						},
					],
				},
			);
			return result ? await normalizeClientWorkspaceEdit(state, result) : null;
		},

		async didRenameFiles(oldFilePath, newFilePath, oldUri, newUri) {
			if (!isClientAlive(state)) return;
			// `fileOperationFilters.didRename` is parsed by the same predicate that
			// derives operationSupport.didRenameFiles (see
			// isFileOperationRegistrationOptions). Thus filters undefined iff the
			// capability is absent; the service-level gate remains the enforcement
			// point for aggregated dispatch.
			// #1971 review: same registration-filter discipline as willRename —
			// the server only signed up to hear about matching paths.
			const wireOldUri = oldUri ?? pathToUri(oldFilePath);
			const wireNewUri = newUri ?? pathToUri(newFilePath);
			if (
				!(await fileOperationFiltersMatch(
					state.fileOperationFilters?.didRename,
					wireOldUri,
					wireNewUri,
					oldFilePath,
					newFilePath,
				))
			) {
				recordDegradationOnce({
					kind: "lsp-capability-skip",
					subject: `${state.serverId}:workspace/didRenameFiles:filter`,
					reason: "filter-mismatch",
				});
				return;
			}
			await safeSendNotification(state.connection, "workspace/didRenameFiles", {
				files: [
					{
						oldUri: wireOldUri,
						newUri: wireNewUri,
					},
				],
			});
		},

		async implementation(filePath, line, character) {
			const result = await navRequest<LSPLocation | LSPLocation[]>(
				state,
				"textDocument/implementation",
				{
					textDocument: { uri: documentUri(state, filePath) },
					position: await toWirePosition(state, filePath, line, character),
				},
				filePath,
			);
			if (!result) return [];
			return Array.isArray(result) ? result : [result];
		},

		async prepareCallHierarchy(filePath, line, character) {
			const result = await navRequest<
				LSPCallHierarchyItem | LSPCallHierarchyItem[]
			>(
				state,
				"textDocument/prepareCallHierarchy",
				{
					textDocument: { uri: documentUri(state, filePath) },
					position: await toWirePosition(state, filePath, line, character),
				},
				filePath,
			);
			if (!result) return [];
			return Array.isArray(result) ? result : [result];
		},

		async incomingCalls(item) {
			const result = await navRequest<LSPCallHierarchyIncomingCall[]>(
				state,
				"callHierarchy/incomingCalls",
				{ item },
			);
			return result ?? [];
		},

		async outgoingCalls(item) {
			const result = await navRequest<LSPCallHierarchyOutgoingCall[]>(
				state,
				"callHierarchy/outgoingCalls",
				{ item },
			);
			return result ?? [];
		},

		async shutdown(options?: LSPShutdownOptions) {
			return clientShutdown(state, options);
		},
	};
}

// Helper to safely send notifications - catches stream destruction
/**
 * Returns `true` once the notification was actually handed to the transport,
 * `false` when a stream error was swallowed (connection error handlers will
 * update state separately). #1669 review F7: callers that mirror what they
 * just told the server locally (`recordSentContent`) MUST gate on this
 * return value — recording a send that never left the process would desync
 * the mirror from what the server actually has, with nothing to self-heal
 * it (the next Incremental range would be computed against content the
 * server never saw).
 */
/**
 * #3484: send a document notification and, for a server whose strategy
 * carries the measured `diagnosticsFence: "reply-first"` marker, a fence
 * request in the same synchronous tick.
 * vscode-jsonrpc orders messages when they are sent, so the fence reaches the
 * server after the notification and its reply comes after every publish the
 * server sent before reading it. Until then the publish handler drops
 * version-less publishes for the path. A server that answers the fence and
 * THEN publishes an older analysis still defeats it (the model's
 * `FenceAsyncServer`); no client-side ordering can rule that out.
 */
function sendFenced(
	state: LSPClientState,
	normalizedPath: string,
	uri: string,
	method: string,
	params: unknown,
): Promise<boolean> {
	const sent = safeSendNotification(state.connection, method, params);
	armDiagnosticsFence(state, normalizedPath, uri);
	return sent;
}

function armDiagnosticsFence(
	state: LSPClientState,
	normalizedPath: string,
	uri: string,
): void {
	// Only a server measured to answer the fence BEFORE it publishes for the
	// new content: fencing one that publishes first (docker-langserver) drops
	// its only fresh answer.
	if (
		getStrategy(state.serverId, state.launchVariant).diagnosticsFence !==
		"reply-first"
	) {
		return;
	}
	if (state.operationSupport?.documentSymbol !== true) {
		// No cheap request the server answers in order: keep today's behaviour
		// (the binding reads "unknown"), and say so once per client.
		if (!state.fenceSkipRecorded) {
			state.fenceSkipRecorded = true;
			logLatency({
				type: "phase",
				phase: "lsp_diagnostics_fence",
				filePath: normalizedPath,
				durationMs: 0,
				metadata: { serverId: state.serverId, outcome: "no-request" },
			});
		}
		return;
	}
	const armedAt = Date.now();
	const cancellation = new CancellationTokenSource();
	// Ends this fence once. It is still the path's current fence here: a newer
	// fence supersedes (ends) it before taking its place. Cancelling after a
	// reply sends nothing (vscode-jsonrpc drops the listener on the response).
	const end = (outcome: "reply" | "timeout" | "superseded"): void => {
		if (ended) return;
		ended = true;
		clearTimeout(bound);
		state.diagnosticFences.delete(normalizedPath);
		cancellation.cancel();
		cancellation.dispose();
		if (outcome === "timeout" || fence.dropped > 0) {
			logLatency({
				type: "phase",
				phase: "lsp_diagnostics_fence",
				filePath: normalizedPath,
				durationMs: Date.now() - armedAt,
				metadata: {
					serverId: state.serverId,
					outcome,
					droppedPublishes: fence.dropped,
				},
			});
		}
	};
	let ended = false;
	const fence: DiagnosticFence = {
		dropped: 0,
		supersede: () => end("superseded"),
	};
	state.diagnosticFences.get(normalizedPath)?.supersede();
	state.diagnosticFences.set(normalizedPath, fence);
	// Bounded by the client's diagnostics wait ceiling: a server that never
	// answers cannot hold the path's publishes back past it. Publishes are then
	// accepted as they were before #3484.
	const bound = setTimeout(() => end("timeout"), DIAGNOSTICS_WAIT_TIMEOUT_MS);
	bound.unref?.();
	// Sent directly, not through safeSendRequest: a fence is bookkeeping, so it
	// must not count toward isBusy() (capacity and idle eviction read it), and a
	// wedged server's unanswered fence would otherwise hold it busy forever.
	// An error reply is still a reply, ordered after the earlier publishes.
	let reply: Promise<unknown>;
	try {
		reply = Promise.resolve(
			state.connection.sendRequest(
				"textDocument/documentSymbol" as never,
				{ textDocument: { uri } } as never,
				cancellation.token as never,
			),
		);
	} catch (thrown) {
		reply = Promise.reject(thrown);
	}
	reply.then(
		() => end("reply"),
		() => end("reply"),
	);
}

async function safeSendNotification(
	connection: MessageConnection,
	method: string,
	params: unknown,
): Promise<boolean> {
	try {
		await connection.sendNotification(method as never, params as never);
		return true;
	} catch (err) {
		if (isStreamError(err)) {
			// Silently ignore - stream was destroyed, connection error handlers will update state
			return false;
		}
		throw err;
	}
}

const activeRequestsByConnection = new WeakMap<MessageConnection, number>();

/** Sentinels a bounded `safeSendRequest` races against the reply. */
const RELEASED_ON_ABORT = Symbol("released-on-abort");
const RELEASED_ON_TIMEOUT = Symbol("released-on-timeout");

/** A request pi-lens sent on this connection is still unanswered. */
export function isConnectionBusy(connection: MessageConnection): boolean {
	return (activeRequestsByConnection.get(connection) ?? 0) > 0;
}

/**
 * #5097: the wall bound a caller gives `safeSendRequest` when it will not wait
 * for the answer past a deadline or an abort. Passing one is what opts a
 * request into release: the bound fires, or the caller's `signal` aborts, and
 * the request is let go once, here, instead of per caller. Omitting it keeps
 * the request pending on purpose, for the callers that watch for the late
 * answer themselves (the pull diagnostics, `abandonedPullRequests`).
 *
 * Transitions (the sender applies them; no caller does). Cancel-and-release
 * kinds are navigation, `codeAction/resolve`, the liveness ping and the
 * read-only command; the mutating `executeCommand` releases without a cancel:
 *
 * - Answer in time: busy -1, no cancel.
 * - Timeout: busy -1 before the caller resumes; `$/cancelRequest` sent unless
 *   `cancel` is false (the command may still be applying server-side); the
 *   call rejects `Timeout after <ms>ms`.
 * - Caller abort: the same release and cancel, then returns `undefined`. The
 *   mutating command takes no signal.
 * - Server exits: the stream error settles the request; busy -1, `undefined`.
 * - Late settlement of a released request: observed, never unhandled, and
 *   handed to `onLateSettle` after a timeout only.
 */
interface RequestBound {
	timeoutMs: number;
	/** Send `$/cancelRequest` when the timer fires. A caller abort always cancels; a call that must never cancel passes no signal. */
	cancel: boolean;
	/**
	 * The released request settled after a TIMEOUT: `answered` is true for a
	 * real reply, false for a rejection (the cancel's own `RequestCancelled`
	 * included). Navigation counts the first as a discarded late answer. It
	 * never runs for an abort (an Esc is not a degradation) and never throws
	 * into the sender.
	 */
	onLateSettle?: (answered: boolean) => void;
}

// Helper to safely send requests - catches stream destruction
async function safeSendRequest<T>(
	connection: MessageConnection,
	method: string,
	params: unknown,
	// When provided, aborting the signal cancels the in-flight request via
	// vscode-jsonrpc's CancellationToken → an LSP `$/cancelRequest` notification,
	// so a server stops computing a result the agent has already abandoned (#238
	// Item 1). The rejection that follows is swallowed (treated as `undefined`).
	signal?: AbortSignal,
	settlement?: { cancelled: boolean },
	// #4801, #5097: vscode-jsonrpc settles a cancelled request only when the
	// server answers it, so a server that ignores `$/cancelRequest` (a wedged
	// one) holds the busy count for good. A caller that has given up on the
	// answer passes a bound: timeout and abort then also settle this call
	// locally, right after the cancel (when `bound.cancel`) is sent.
	bound?: RequestBound,
): Promise<T | undefined> {
	// Already abandoned before we even sent — don't bother the server.
	if (signal?.aborted) return undefined;

	let tokenSource: InstanceType<typeof CancellationTokenSource> | undefined;
	let onAbort: (() => void) | undefined;
	let released:
		| Promise<typeof RELEASED_ON_ABORT | typeof RELEASED_ON_TIMEOUT>
		| undefined;
	let release:
		| ((why: typeof RELEASED_ON_ABORT | typeof RELEASED_ON_TIMEOUT) => void)
		| undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timeoutError: Error | undefined;
	if (signal || bound?.cancel) tokenSource = new CancellationTokenSource();
	if (bound) {
		released = new Promise((resolve) => {
			release = resolve;
		});
		timer = setTimeout(
			() => {
				timeoutError = new Error(`Timeout after ${bound.timeoutMs}ms`);
				if (bound.cancel) tokenSource?.cancel();
				release?.(RELEASED_ON_TIMEOUT);
			},
			Math.max(0, bound.timeoutMs),
		);
	}
	if (signal) {
		onAbort = () => {
			tokenSource?.cancel();
			release?.(RELEASED_ON_ABORT);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	}

	// Only pass a token when cancellation is wired, so the call shape is unchanged
	// for the (many) requests without a signal.
	const send = () =>
		tokenSource
			? connection.sendRequest(
					method as never,
					params as never,
					tokenSource.token as never,
				)
			: connection.sendRequest(method as never, params as never);

	activeRequestsByConnection.set(
		connection,
		(activeRequestsByConnection.get(connection) ?? 0) + 1,
	);
	try {
		// One safe retry on ContentModified (-32801): the document changed under
		// us, so the server discarded the request. A single retry beats returning
		// empty — correctness-under-edit is pi-lens's whole hot path (#238 Item 2).
		const MAX_ATTEMPTS = 2;
		for (let attempt = 1; ; attempt++) {
			try {
				if (!released) return (await send()) as T;
				const sent = Promise.resolve(send());
				const reply = await Promise.race([sent, released]);
				if (reply === RELEASED_ON_ABORT || reply === RELEASED_ON_TIMEOUT) {
					// The abandoned request may still settle (a server that ignores the
					// cancel, or answers it): observe it so its rejection is never
					// unhandled, and tell the caller's hook about a late timeout answer.
					const lateHook =
						reply === RELEASED_ON_TIMEOUT ? bound?.onLateSettle : undefined;
					sent.then(
						() => lateHook?.(true),
						() => lateHook?.(false),
					);
					if (reply === RELEASED_ON_TIMEOUT) throw timeoutError;
					return undefined;
				}
				return reply as T;
			} catch (err) {
				if (isCancellationError(err)) {
					if (settlement) settlement.cancelled = true;
					return undefined;
				}
				if (isStreamError(err)) {
					// Stream destroyed; connection handlers update client state separately.
					return undefined;
				}
				if (isContentModifiedError(err)) {
					// Retry once (unless we've since been aborted); if it's still
					// ContentModified after that, return empty rather than throwing a
					// code callers don't understand. RequestFailed (-32803) and other
					// codes are permanent and fall through to the rethrow below.
					if (attempt < MAX_ATTEMPTS && !signal?.aborted) continue;
					return undefined;
				}
				throw err;
			}
		}
	} finally {
		const remaining = (activeRequestsByConnection.get(connection) ?? 1) - 1;
		if (remaining > 0) activeRequestsByConnection.set(connection, remaining);
		else activeRequestsByConnection.delete(connection);
		if (timer) clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		tokenSource?.dispose();
	}
}

// vscode-jsonrpc rejects a token-cancelled request with a `ResponseError` whose
// code is `RequestCancelled` (-32800) or `ServerCancelled` (-32802). Treat both
// as "no result" rather than a failure. (isStreamError also matches the
// "cancelled" message text; this adds the structured error-code path.)
function isCancellationError(err: unknown): boolean {
	const code = (err as { code?: unknown } | null)?.code;
	return code === -32800 || code === -32802;
}

// `ContentModified` (-32801): the document changed while the request was in
// flight, so the server couldn't answer against a consistent state. Retryable —
// the only LSP error code worth a second attempt on the edit hot path (#238).
function isContentModifiedError(err: unknown): boolean {
	return (err as { code?: unknown } | null)?.code === -32801;
}

// Helper to detect stream destruction / connection disposal errors.
// vscode-jsonrpc throws these when the LSP server process exits while
// requests are still in flight:
//   "Connection is disposed."
//   "Pending response rejected since connection got disposed"
// Neither phrase contains "stream", "destroyed", or "closed", which is
// why we must also match "disposed" and "cancelled" here.
function isStreamError(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const msg = err.message.toLowerCase();
	return (
		msg.includes("stream") ||
		msg.includes("destroyed") ||
		msg.includes("closed") ||
		msg.includes("disposed") ||
		msg.includes("cancelled") ||
		(err as { code?: string }).code === "ERR_STREAM_DESTROYED" ||
		(err as { code?: string }).code === "ERR_STREAM_WRITE_AFTER_END" ||
		(err as { code?: string }).code === "EPIPE"
	);
}

// Using shared path utilities from path-utils.ts

function detectWorkspaceDiagnosticsSupport(
	initResult: unknown,
): LSPWorkspaceDiagnosticsSupport {
	const capabilities =
		typeof initResult === "object" && initResult !== null
			? (initResult as { capabilities?: Record<string, unknown> }).capabilities
			: undefined;
	const diagnosticProvider = capabilities?.diagnosticProvider;
	if (!diagnosticProvider) {
		return {
			advertised: false,
			mode: "push-only",
			workspaceDiagnostics: false,
			diagnosticProviderKind: "none",
		};
	}

	if (typeof diagnosticProvider === "boolean") {
		return {
			advertised: diagnosticProvider,
			mode: diagnosticProvider ? "pull" : "push-only",
			// The boolean form of diagnosticProvider only signals document pull.
			workspaceDiagnostics: false,
			diagnosticProviderKind: "boolean",
		};
	}

	if (typeof diagnosticProvider === "object") {
		return {
			advertised: true,
			mode: "pull",
			workspaceDiagnostics:
				(diagnosticProvider as { workspaceDiagnostics?: unknown })
					.workspaceDiagnostics === true,
			diagnosticProviderKind: "object",
		};
	}

	return {
		advertised: false,
		mode: "push-only",
		workspaceDiagnostics: false,
		diagnosticProviderKind: typeof diagnosticProvider,
	};
}

function detectExecuteCommands(initResult: unknown): string[] {
	const capabilities =
		typeof initResult === "object" && initResult !== null
			? (initResult as { capabilities?: Record<string, unknown> }).capabilities
			: undefined;
	const provider = capabilities?.executeCommandProvider;
	if (typeof provider !== "object" || provider === null) return [];
	const commands = (provider as { commands?: unknown }).commands;
	if (!Array.isArray(commands)) return [];
	return commands.filter((cmd): cmd is string => typeof cmd === "string");
}

function detectOperationSupport(initResult: unknown): LSPOperationSupport {
	const capabilities =
		typeof initResult === "object" && initResult !== null
			? (initResult as { capabilities?: Record<string, unknown> }).capabilities
			: undefined;

	const hasProvider = (key: string): boolean => {
		const value = capabilities?.[key];
		if (value === undefined || value === null) return false;
		if (typeof value === "boolean") return value;
		return isCapabilityRecord(value);
	};
	const codeActionProvider = capabilities?.codeActionProvider;
	const workspace = capabilities?.workspace;
	const fileOperations = isCapabilityRecord(workspace)
		? workspace.fileOperations
		: undefined;

	return {
		definition: hasProvider("definitionProvider"),
		typeDefinition: hasProvider("typeDefinitionProvider"),
		declaration: hasProvider("declarationProvider"),
		references: hasProvider("referencesProvider"),
		hover: hasProvider("hoverProvider"),
		signatureHelp: hasProvider("signatureHelpProvider"),
		documentSymbol: hasProvider("documentSymbolProvider"),
		workspaceSymbol: hasProvider("workspaceSymbolProvider"),
		codeAction: hasProvider("codeActionProvider"),
		codeActionResolve:
			isCapabilityRecord(codeActionProvider) &&
			codeActionProvider.resolveProvider === true,
		rename: hasProvider("renameProvider"),
		willRenameFiles:
			isCapabilityRecord(fileOperations) &&
			isFileOperationRegistrationOptions(fileOperations.willRename),
		didRenameFiles:
			isCapabilityRecord(fileOperations) &&
			isFileOperationRegistrationOptions(fileOperations.didRename),
		didCreateFiles:
			isCapabilityRecord(fileOperations) &&
			isFileOperationRegistrationOptions(fileOperations.didCreate),
		implementation: hasProvider("implementationProvider"),
		callHierarchy: hasProvider("callHierarchyProvider"),
	};
}

function isCapabilityRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFileOperationRegistrationOptions(value: unknown): boolean {
	return parseFileOperationFilters(value) !== undefined;
}

/** One parsed `FileOperationFilter` from a registration-options object. */
export interface LSPFileOperationFilter {
	scheme: string | undefined;
	glob: string;
	matches: "file" | "folder" | undefined;
	ignoreCase: boolean;
}

/**
 * Parse the filters of a `FileOperationRegistrationOptions` object. Returns
 * `undefined` when the options are absent or malformed — callers treat that as
 * "no interest declared" and fail closed, never sending the operation.
 */
function parseFileOperationFilters(
	value: unknown,
): LSPFileOperationFilter[] | undefined {
	if (!isCapabilityRecord(value) || !Array.isArray(value.filters)) {
		return undefined;
	}
	const filters: LSPFileOperationFilter[] = [];
	for (const entry of value.filters) {
		if (!isCapabilityRecord(entry)) return undefined;
		const pattern = entry.pattern;
		if (
			!isCapabilityRecord(pattern) ||
			typeof pattern.glob !== "string" ||
			pattern.glob.trim() === ""
		) {
			return undefined;
		}
		if (
			entry.scheme !== undefined &&
			(typeof entry.scheme !== "string" ||
				entry.scheme.trim() === "" ||
				!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(entry.scheme))
		) {
			return undefined;
		}
		const matches = pattern.matches;
		if (matches !== undefined && matches !== "file" && matches !== "folder") {
			return undefined;
		}
		if (pattern.options !== undefined && !isCapabilityRecord(pattern.options)) {
			return undefined;
		}
		const options = isCapabilityRecord(pattern.options)
			? pattern.options
			: undefined;
		if (
			options?.ignoreCase !== undefined &&
			typeof options.ignoreCase !== "boolean"
		) {
			return undefined;
		}
		filters.push({
			scheme: entry.scheme?.toLowerCase(),
			glob: pattern.glob,
			matches: matches === "file" || matches === "folder" ? matches : undefined,
			ignoreCase: options?.ignoreCase === true,
		});
	}
	return filters;
}

/**
 * Whether ANY parsed filter expresses interest in either path of a rename.
 * Conservative by design: unsupported URI schemes, an unresolved explicit
 * file/folder kind, malformed URIs, and zero filters all match nothing.
 */
async function fileOperationFiltersMatch(
	filters: LSPFileOperationFilter[] | undefined,
	oldUri: string,
	newUri: string,
	oldFilePath: string,
	newFilePath: string,
): Promise<boolean> {
	if (!filters || filters.length === 0) return false;
	const candidates = [oldUri, newUri].flatMap(fileOperationUriCandidates);
	const entityKind = filters.some((filter) => filter.matches !== undefined)
		? await probeRenameEntityKind(oldFilePath, newFilePath)
		: undefined;
	for (const filter of filters) {
		if (filter.scheme !== undefined && filter.scheme !== "file") continue;
		if (filter.matches !== undefined && filter.matches !== entityKind) continue;
		for (const candidate of candidates) {
			try {
				if (
					minimatch(candidate, filter.glob, {
						nocase: filter.ignoreCase,
						dot: true,
					})
				) {
					return true;
				}
			} catch {
				// Malformed glob implementations must never widen server fan-out.
			}
		}
	}
	return false;
}

function fileOperationUriCandidates(uri: string): string[] {
	// pi-lens performs local filesystem renames only. Even when a caller supplies
	// preserved URI spelling, another scheme cannot describe that operation, and
	// a file URI no path can name matches nothing (#5970: the seam decodes a
	// drive or UNC URI with Windows rules on every host).
	const filePath = decodeFileUri(uri);
	return filePath === undefined ? [] : [toPosix(filePath)];
}

async function probeRenameEntityKind(
	oldFilePath: string,
	newFilePath: string,
): Promise<"file" | "folder" | undefined> {
	for (const filePath of [oldFilePath, newFilePath]) {
		try {
			const info = await lstat(filePath);
			return info.isDirectory() ? "folder" : "file";
		} catch {
			// Before the rename the old path normally exists; after it, the new path
			// does. Probe both instead of deriving behavior from the host OS.
		}
	}
	return undefined;
}
