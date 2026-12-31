/** #6758: one file rename, and who is told of it. */

import fs from "node:fs/promises";
import path from "node:path";
import { URL } from "node:url";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { withDeadline } from "../deadline-utils.js";
import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "../env-utils.js";
import { logLatency } from "../latency-logger.js";
import { type LspMutationContext, recordLspMutation } from "../lsp-mutation.js";
import { normalizeMapKey, pathToUri, toPosix } from "../path-utils.js";
import type { LSPClientInfo } from "./client.js";
import { getServersForFileWithConfig } from "./config.js";
import {
	applyWorkspaceEdit,
	captureRenameExpectedContent,
	mergeWorkspaceTextEditsByPriority,
	type RenameTrackedSend,
	summarizeWorkspaceEdit,
	validateWorkspaceEdit,
	type WatchedFileSink,
} from "./edits.js";
import { lspLanguageIdForFile } from "./language-id.js";
import {
	isLspRequestTimeoutError,
	type LspRequestTimeoutError,
} from "./request-timeout-error.js";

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

/** What a rename needs from the service. */
export interface RenameFileHost {
	/** The live clients rooted at or around `cwd`, `priorityServerIds` first. */
	activeClientsForCwd(
		cwd: string,
		priorityServerIds: string[],
	): ReadonlyArray<{
		clientKey: string;
		serverId: string;
		client: LSPClientInfo;
	}>;
	/** What a live client was last sent for `filePath`. */
	getTrackedContent(
		filePath: string,
		cwd: string,
	): RenameTrackedSend | undefined;
	getTrackedContent(
		filePath: string,
		cwd: string,
		sourceClientKeys: readonly string[],
	): readonly RenameTrackedSend[];
	/** Hears what the applied edits changed on disk. */
	readonly watchedFileSink: WatchedFileSink;
}

export async function renameFile(
	host: RenameFileHost,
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
	const activeClients = host.activeClientsForCwd(cwd, priorityServerIds);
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
			reason: client.getMalformedFileOperationRegistrations().has("willRename")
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
	const successfulWillResults = willResults.filter((result) => !result.failed);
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
			watchedFileSink: host.watchedFileSink,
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
						? host.getTrackedContent(filePath, atCwd)
						: host.getTrackedContent(filePath, atCwd, sourceClientKeys),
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
				watchedFileSink: host.watchedFileSink,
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
					operationTotal: applied.operationTotal + renameApplied.operationTotal,
					appliedOperationTotal:
						applied.appliedOperationTotal + renameApplied.appliedOperationTotal,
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
