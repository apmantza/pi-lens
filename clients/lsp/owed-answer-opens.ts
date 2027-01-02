/**
 * #6758 slice 11: one question, one owner. "Which server still owes an answer
 * about this file, and what opens it?" The pairs live in
 * `pending-aux-coverage.ts`; this is what marks them for a touch, opens the
 * document on a primary that was not ready, and gives a pair up. It is a
 * second file because the store is a leaf that `client.ts` imports.
 */

import { readBoundedFileAsync } from "../bounded-file-read.js";
import { withDeadline } from "../deadline-utils.js";
import { incrementDegradationCount } from "../degradation-ledger.js";
import { normalizeEphemeralMapKey, normalizeMapKey } from "../path-utils.js";
import { notifyWriteBudgetMs } from "./aux-notify-pacer.js";
import type { LSPClientInfo } from "./client.js";
import type { ClientRegistry, SpawnedServer } from "./client-registry.js";
import { getServersForFileWithConfig } from "./config.js";
import { exceedsLspSyncLimits } from "./content-limits.js";
import type { DocumentDriftSync } from "./document-drift.js";
import { documentIsOpenOn } from "./file-changes.js";
import type { LSPTouchFileOptions } from "./index.js";
import { lspLanguageIdForFile } from "./language-id.js";
import {
	notifyContentDelivered,
	notifySaveOutcome,
} from "./notify-delivery.js";
import {
	type PendingAuxCoverageEntry,
	captureAuxPublicationBacklog,
	giveUpPendingLatePrimaryPair,
	hasDeliveredAnswer,
	hasPendingAuxiliaryCoverage,
	markPendingLatePrimaryCoverage,
	markPendingLatePrimaryServed,
	owedOpenIntent,
	pendingPairGivenUpReason,
	pendingPairServed,
	peekLatePrimaryPairsToSettle,
	primaryFindingKeys,
} from "./pending-aux-coverage.js";
import type { LSPServerInfo } from "./server.js";
import { isAuxiliary } from "./server-traits.js";
import type { ServerTouch } from "./touch-wait.js";
import { getStrategy, measuredQuietWindowMs } from "./wait-policy/index.js";

/** What one touch knows when it reports who it asked. */
interface TouchFacts {
	readonly filePath: string;
	readonly startedAt: number;
	readonly resolvedPrimaryRoots: ReadonlyMap<string, string>;
	readonly options: LSPTouchFileOptions;
}

/** What the opens need from the service that owns the clients. */
export interface OwedAnswerHost {
	readonly registry: Pick<
		ClientRegistry,
		| "acquireClientLease"
		| "isKeyInFlight"
		| "liveClient"
		| "releaseClientLease"
		| "resolveServerRoot"
		| "servesDocument"
	>;
	readonly documentDrift: Pick<DocumentDriftSync, "recordFullyCoveredSync">;
	shutdownSignal(): AbortSignal;
	checkDestroyed(): boolean;
	hashContent(text: string): string;
	shouldSkipNotify(
		filePath: string,
		contentHash: string,
		serverId: string,
		client: LSPClientInfo,
	): boolean;
}

export class OwedAnswerOpens {
	constructor(private readonly host: OwedAnswerHost) {}

	/**
	 * A touch reports what it did: the servers it asked (`touches`, empty when it
	 * acquired none) and the primaries it resolved. A collecting touch leaves a
	 * pair for each primary that may still owe an answer.
	 */
	markOwed(touch: TouchFacts, touches: readonly ServerTouch[]): void {
		const { filePath, startedAt, options } = touch;
		if (options.collectDiagnostics !== true) return;
		// #6094: every primary leaves a pair, whatever the server, because any
		// answer may still be replaced, also an empty one the touch read as
		// clean (#6423). The pair says what this touch returned, so turn end,
		// settle and the commit gate tell only what comes later. The mark
		// changes no verdict here and adds no wait. A superseded send leaves
		// the newer touch's pair as it is.
		this.markInFlight(touch, touches);
		for (const entry of touches) {
			if (entry.auxiliary) continue;
			const serverId = entry.info.id;
			const marked = hasPendingAuxiliaryCoverage(
				filePath,
				serverId,
				options.sessionId,
			);
			if (marked && entry.send === "superseded") continue;
			const inline = entry.answer!;
			const strategy = getStrategy(serverId, entry.client.getLaunchVariant?.());
			const missed = entry.silence !== undefined;
			// A server that checks under progress answers empty first; its
			// check still owes the answer.
			const owed =
				inline.diags.length === 0 &&
				(missed || strategy.workDoneProgress === true);
			const silentClean = owed && entry.silence === "readClean";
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
							keys: primaryFindingKeys(inline.diags, filePath),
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

	/**
	 * #6644: a collecting touch that leaves a primary spawn in flight marks a
	 * late-answer pair for each such primary, so the first answer that arrives
	 * after the edit wait is collected instead of lost with the touch.
	 */
	private markInFlight(
		{ filePath, startedAt, resolvedPrimaryRoots, options }: TouchFacts,
		spawned: readonly SpawnedServer[],
	): void {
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
			const client = this.host.registry.liveClient(key);
			if (client) {
				serverIds.push(serverId);
				live.push({ serverId, root, client });
			} else if (this.host.registry.isKeyInFlight(key)) {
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
			void this.openFile(`${serverId}:${root}`, client, server, filePath);
		}
	}

	/**
	 * #6645: the primary pairs still owed an answer by this server, for one file
	 * or for every file.
	 */
	private owedPairs(
		serverId: string,
		filePath?: string,
	): PendingAuxCoverageEntry[] {
		const fileKey =
			filePath === undefined ? undefined : normalizeEphemeralMapKey(filePath);
		return peekLatePrimaryPairsToSettle().filter(
			(pair) =>
				pair.role === "primary" &&
				!hasDeliveredAnswer(pair) &&
				pendingPairGivenUpReason(pair) === undefined &&
				pair.serverId === serverId &&
				(fileKey === undefined ||
					normalizeEphemeralMapKey(pair.filePath) === fileKey),
		);
	}

	/**
	 * #6645 r4/r6/r8: end pairs as a gap; turn end or settle records it and tells
	 * the agent. The targets are the pairs that authorised this read plus every
	 * pair owed now: every caller has just checked the document is not open on
	 * the live server, so a previously served pair is owed again after a restart
	 * or crash. Pairs held by a drain or settle claim are marked on the snapshot
	 * as well as the stored entry.
	 */
	private giveUp(
		filePath: string,
		serverId: string,
		reason: string,
		authorised: readonly PendingAuxCoverageEntry[],
	): void {
		for (const pair of new Set([
			...authorised,
			...this.owedPairs(serverId, filePath),
		]))
			giveUpPendingLatePrimaryPair(pair, reason);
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
	private async deliver(
		client: LSPClientInfo,
		server: LSPServerInfo,
		filePath: string,
		text: string,
		readStartedAt: number,
		readStamp: number,
		intent: { saved: boolean; silent: boolean },
	): Promise<boolean> {
		const contentHash = this.host.hashContent(text);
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
			this.host.shouldSkipNotify(filePath, contentHash, server.id, client) ||
			textHeld
		) {
			// The server already holds these bytes: no content push, only the
			// save it registered (when owed) and the pull it supports.
			delivered = !this.host.checkDestroyed() && client.isAlive();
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
				!this.host.checkDestroyed() &&
				client.isAlive();
			if (
				delivered &&
				intent.saved &&
				client.getSaveOptions?.() !== undefined
			) {
				if (!saveSatisfied(notifySaveOutcome(sent))) delivered = false;
			}
		}
		this.host.documentDrift.recordFullyCoveredSync(
			filePath,
			text,
			[{ client, info: server }],
			delivered,
			readStartedAt,
		);
		if (
			delivered &&
			client.getWorkspaceDiagnosticsSupport().mode === "pull" &&
			!this.host.checkDestroyed() &&
			client.isAlive()
		) {
			await client.waitForDiagnostics(filePath, undefined, {
				pullOnly: true,
				abortSignal: this.host.shutdownSignal(),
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
	private async openFile(
		key: string,
		client: LSPClientInfo,
		server: LSPServerInfo,
		filePath: string,
	): Promise<void> {
		try {
			if (this.host.checkDestroyed() || !client.isAlive()) return;
			const initialPairs = this.owedPairs(server.id, filePath);
			if (initialPairs.length === 0) return;
			// #6653: an open document another session opened read-only is an edit
			// still owed its saved text, save notice and answer. A served pair
			// means another touch already routed this open document, so this one
			// leaves it to that send.
			const openRoutedElsewhere = () =>
				documentIsOpenOn(client, filePath) &&
				this.owedPairs(server.id, filePath).some((pair) =>
					pendingPairServed(pair),
				);
			if (openRoutedElsewhere()) return;
			const root = await this.host.registry.resolveServerRoot(server, filePath);
			if (!root) return;
			if (
				`${server.id}:${normalizeMapKey(root)}` !== key ||
				normalizeMapKey(client.root) !== normalizeMapKey(root)
			)
				return;
			if (
				this.host.checkDestroyed() ||
				!client.isAlive() ||
				openRoutedElsewhere()
			)
				return;
			// #5957: the launch is known only now, so a server may turn out not to
			// serve this document (plugin-less TypeScript and Vue).
			if (!this.host.registry.servesDocument(server, filePath, client)) {
				this.giveUp(
					filePath,
					server.id,
					"late-primary-document-declined",
					initialPairs,
				);
				return;
			}
			const leaseKey = await this.host.registry.acquireClientLease(
				{ client, info: server },
				filePath,
			);
			if (!leaseKey) return;
			try {
				if (
					this.host.checkDestroyed() ||
					!client.isAlive() ||
					openRoutedElsewhere()
				)
					return;
				// Pairs owed when the read starts, kept for the give-up targets even
				// if a drain empties the store before the read returns.
				const readPairs = this.owedPairs(server.id, filePath);
				const readStartedAt = Date.now();
				const readStamp = performance.now();
				const read = await readBoundedFileAsync(filePath, { ownRecord: true });
				if (
					this.host.checkDestroyed() ||
					!client.isAlive() ||
					openRoutedElsewhere()
				)
					return;
				const giveUp = (reason: string) =>
					this.giveUp(filePath, server.id, reason, [
						...initialPairs,
						...readPairs,
					]);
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
				const owedNow = this.owedPairs(server.id, filePath);
				if (owedNow.length === 0) return;
				const { saved, silent } = owedOpenIntent(owedNow);
				const delivered = await this.deliver(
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
				this.host.registry.releaseClientLease(leaseKey, server);
			}
		} catch (cause) {
			incrementDegradationCount({
				kind: "lsp-late-primary-open",
				subject: `${server.id}:${normalizeMapKey(filePath)}`,
				reason: `late primary open failed: ${cause instanceof Error ? cause.message : String(cause)}`,
			});
		}
	}

	async openOwed(
		filePath: string | undefined,
		serverId: string,
		ready?: { key: string; client: LSPClientInfo; server: LSPServerInfo },
	): Promise<void> {
		if (this.host.checkDestroyed()) return;
		if (ready && isAuxiliary(ready.server)) return;
		const pairs = this.owedPairs(serverId, filePath);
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
					const root = await this.host.registry.resolveServerRoot(server, path);
					if (!root) continue;
					key = `${serverId}:${normalizeMapKey(root)}`;
					client = this.host.registry.liveClient(key);
					if (!client) continue;
				}
				await this.openFile(key, client, server, path);
			} catch (cause) {
				incrementDegradationCount({
					kind: "lsp-late-primary-open",
					subject: `${serverId}:${normalizeMapKey(path)}`,
					reason: `late primary reconcile failed: ${cause instanceof Error ? cause.message : String(cause)}`,
				});
			}
		}
	}
}
