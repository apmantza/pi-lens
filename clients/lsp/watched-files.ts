/**
 * What ONE language server needs to hear about files on disk, and what it has
 * already heard (#6758): the queued `workspace/didChangeWatchedFiles` batch,
 * the Created and Deleted memory, the registered watchers' answers, and the
 * project reload a swallowed creation owes. `file-changes.ts` decides across
 * servers which clients to tell; this owner answers for one of them.
 *
 * The records are private. Callers ask through the methods and change them
 * through the transitions of the open, close and disk-change sends.
 */

import { basename } from "node:path";
import { BoundedFifoMap } from "../bounded-cache.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "../degradation-ledger.js";
import { freshnessFromMtime } from "../freshness.js";
import { logLatency } from "../latency-logger.js";
import { type BirthStat, pathBirthtimeMs } from "../path-birth.js";
import { isUnderDir } from "../path-utils.js";
import { fileOperationFiltersMatch } from "./capability-detection.js";
import type { CreatedEntry, DynamicRegistration } from "./client.js";
import { normalizeMapKey, uriKey } from "./path-utils.js";
import type { LspLaunchVariant, LspResendRecheck } from "./server-traits.js";
import type { LspServerRole } from "./server-traits.js";
import {
	creationsReportedMissing,
	importedModuleNames,
	MISSING_MODULE_NAMES_CHARS_MAX,
	MISSING_MODULE_NAMES_MAX,
	missingModuleNames,
} from "./swallowed-creation.js";
import { ServerExtendsGaps } from "./environment-gap.js";
import { getStrategy } from "./wait-policy/index.js";
import {
	FILE_CHANGED,
	FILE_CREATED,
	FILE_DELETED,
	serverCouldAlreadySee,
	type WatchedFileRoot,
	WatchedFilesQueue,
	type WatchMatcher,
	watchedChangesFor,
	watchedTypeForOpen,
	type WatchedFileChange,
	watchesCreateFor,
} from "./watch-queue.js";
import {
	noteWatchedEventSent,
	noteWorkspaceFileCreated,
} from "./workspace-diagnostics-session.js";

/** #5835: paths named in one `lsp_project_refresh` row. */
const PROJECT_REFRESH_RECORD_MAX_FILES = 20;

/** #5835: maximum project reload attempts per creation (initial + one retry). */
const PROJECT_REFRESH_MAX_ATTEMPTS = 2;

/** What the owner needs from its client, and nothing else of the client. */
export interface WatchedFilesHost {
	readonly serverId: string;
	readonly root: string;
	readonly launchVariant: LspLaunchVariant | undefined;
	readonly role: LspServerRole | undefined;
	/** #3827: unset means no claim about what the server's scan could read. */
	readonly startedAtMs: number | undefined;
	readonly resendRecheck: LspResendRecheck | undefined;
	/** #6524: this server's own first-open notice is not sent to it. */
	readonly skipsOwnOpenNotice: boolean | undefined;
	readonly didCreateFilters: Parameters<typeof fileOperationFiltersMatch>[0];
	isAlive(): boolean;
	isOpen(path: string): boolean;
	uri(filePath: string, normalizedPath: string): string;
	registrations(): IterableIterator<DynamicRegistration>;
	canReloadProjects(): boolean;
	/** `workspace/didChangeWatchedFiles`; resolves whether it left. */
	sendWatchedChanges(
		changes: ReadonlyArray<WatchedFileChange>,
	): Promise<boolean>;
	/** `workspace/didCreateFiles`. */
	sendDidCreate(uris: readonly string[]): Promise<boolean>;
	/** tsserver `reloadProjects`; resolves whether the server accepted it. */
	reloadProjects(): Promise<boolean>;
	/** #6503: the changes a server must prepare before an empty pull counts. */
	noteCreations(changes: ReadonlyArray<{ uri: string; type: number }>): void;
	/** A batch leaves the debounce window; `wanted` is what goes on the wire. */
	noteFlushed(wanted: ReadonlyArray<{ uri: string; type: number }>): void;
	noteTold(): void;
	/** #5131 round 2: an own first-open notice was queued. */
	noteOwnNotice(normalizedPath: string, uri: string): void;
}

/** #5835: one pending creation awaiting a successful project reload. */
interface UnrefreshedCreation {
	readonly id: number;
	readonly birthMs: number;
	/** Reload attempts already sent for this creation (0 = none, 1 = one failed). */
	readonly attempts: number;
}

interface TakenCreation extends UnrefreshedCreation {
	readonly file: string;
}

/** A client's own watched files, which hold its {@link ServerExtendsGaps}. */
export interface ExtendsGapHolder {
	watched?: { readonly extendsGaps: ServerExtendsGaps };
}

export class WatchedFiles {
	/**
	 * #4320/#5835: paths this client has sent Created for while they existed on
	 * disk, mapped to the monotonic creation id of the latest announcement. The
	 * server has heard of them, so a later announcement is Changed. A Deleted
	 * removes the path. Keeping the latest id after an entry leaves
	 * `unrefreshedCreations` lets a failed reload reject a stale restore or
	 * exhaustion record when a newer creation already superseded it. Bounded: an
	 * evicted path may be announced as Created once more, which a server treats
	 * as a refresh.
	 */
	private readonly createdAnnounced = new BoundedFifoMap<string, number>(4096);
	/** #6538: paths this client told of a Deleted, until written again. */
	private readonly deletedPaths = new BoundedFifoMap<string, true>(4096);
	/** #5835: assigns each Created announcement an identity. */
	private nextCreationId = 0;
	/**
	 * #5835: on-disk Created paths not yet answered by a project reload, mapped
	 * to their creation id, birth time (ms, or announcement time when unknown),
	 * and reload attempt count. A selector takes the entry when sending a reload;
	 * a failed reload restores it with the original id and birth while attempts
	 * remain (max 2), only when that id is still the file's latest in
	 * `createdAnnounced` and the client is alive.
	 */
	private readonly unrefreshedCreations = new BoundedFifoMap<
		string,
		UnrefreshedCreation
	>(4096);
	/** #6865: the broken `extends` this server's answers were given under. */
	readonly extendsGaps: ServerExtendsGaps;
	/**
	 * #5835: per path, the module names its last received publication reports
	 * missing. Taken at receipt, not from the debounced store, which a resend
	 * clears and a pending timer has not filled yet.
	 */
	private readonly reportedMissingModules = new BoundedFifoMap<
		string,
		string[]
	>(512);
	/** #271: one debounce window per client, so a burst re-indexes once. */
	private readonly queue: WatchedFilesQueue;

	constructor(private readonly host: WatchedFilesHost) {
		this.extendsGaps = new ServerExtendsGaps(host);
		// One clock for a batch: its Created records and its event proofs.
		let flushedAt = 0;
		this.queue = new WatchedFilesQueue(
			(changes) => {
				flushedAt = Date.now();
				if (!host.isAlive()) return;
				// #5961: decided here, not at enqueue: a registration or withdrawal
				// that lands inside the debounce window applies to what is queued.
				const wanted = watchedChangesFor(
					changes,
					host.registrations(),
					host.role,
				);
				host.noteCreations(changes);
				// Before the empty check: an all-held batch must drop its echo entries.
				host.noteFlushed(wanted);
				if (wanted.length === 0) return;
				const at = flushedAt;
				const covers = this.matcher();
				host.noteTold();
				void host.sendWatchedChanges(wanted).then((sent) => {
					// #6574: only a `silent` server's re-send asks for this proof.
					if (!sent || !covers || host.resendRecheck !== "silent") return;
					const told = wanted
						.filter(({ type }) => type !== FILE_DELETED)
						.map(({ uri }) => uriKey(uri))
						.filter((filePath) => covers(basename(filePath)));
					noteWatchedEventSent(host.serverId, host.root, told, at);
				});
			},
			undefined,
			// #4320: a creation can answer an import a cached finding reported missing.
			// #4346: the paths go with it, so only entries whose dependency scope
			// holds one are refused.
			(uris) => {
				noteWorkspaceFileCreated(
					host.serverId,
					host.root,
					uris.map(uriKey),
					flushedAt,
				);
				this.refreshForCreations();
			},
		);
	}

	/** Number of distinct URIs waiting in the batch. */
	get size(): number {
		return this.queue.size;
	}

	/** Send the waiting batch now. */
	flush(): void {
		this.queue.flush();
	}

	/** #6706: a document or pull leaves: send a waiting watched-only notice. */
	flushIfOwed(sending?: string): void {
		this.queue.flushIfOwed(sending);
	}

	/** #4320: a read follows: send a waiting Created. */
	flushIfCreated(): void {
		this.queue.flushIfCreated();
	}

	/** #271: drop the batch and its timer (client teardown). */
	cancel(): void {
		this.queue.cancel();
	}

	/** #5961: the document this client's own notice is about reached the server. */
	documentSent(uri: string): void {
		this.queue.markSent(uri);
	}

	/** #5961: the server does not hold the sent text, so the notice must go. */
	documentNotHeld(uri: string): void {
		this.queue.release(uri);
	}

	/**
	 * Whether a file name could be covered by a watcher the server registered;
	 * undefined when it registered none.
	 */
	matcher(): ((fileName: string) => boolean) | undefined {
		const watchers = [...this.host.registrations()].flatMap(
			(registration) => registration.watchers ?? [],
		);
		if (watchers.length === 0) return undefined;
		return (fileName) => watchers.some((covers) => covers(fileName));
	}

	/**
	 * #6706: whether a registered watcher that is not a catch-all covers
	 * `filePath`: its name, its base folder and, when given, its `WatchKind`.
	 */
	owes(filePath: string, type?: number): boolean {
		const name = basename(filePath);
		return [...this.host.registrations()].some((registration) =>
			registration.watchers?.some(
				(covers) =>
					!covers.catchAll &&
					// FileChangeType 1, 2, 3 are WatchKind bits 1, 2, 4.
					(type === undefined || (covers.kinds & (1 << (type - 1))) !== 0) &&
					isUnderDir(filePath, covers.registeredRoot ?? this.host.root) &&
					covers(name),
			),
		);
	}

	/** #6637: the folder candidates the live watched-files registrations root. */
	roots(): readonly WatchedFileRoot[] {
		const byDir = new Map<
			string,
			{ matcher: WatchMatcher[]; unreadable?: string }
		>();
		for (const registration of this.host.registrations())
			for (const root of registration.watchedRoots ?? []) {
				const key = `${root.registeredDir}\0${root.unreadable ?? ""}`;
				const entry = byDir.get(key) ?? {
					matcher: [],
					...(root.unreadable === undefined
						? {}
						: { unreadable: root.unreadable }),
				};
				entry.matcher.push(root.matcher);
				byDir.set(key, entry);
			}
		return [...byDir].map(([key, { matcher, unreadable }]) => ({
			registeredDir: key.slice(0, key.indexOf("\0")),
			matcher: Object.assign(
				(fileName: string) => matcher.some((candidate) => candidate(fileName)),
				{
					acceptsCreate: matcher.some((candidate) => candidate.acceptsCreate),
					kinds: matcher.reduce((bits, candidate) => bits | candidate.kinds, 0),
					catchAll: matcher.some((candidate) => candidate.catchAll),
				},
			),
			...(unreadable === undefined ? {} : { unreadable }),
		}));
	}

	/**
	 * #4320: queue a watched-files change and keep the Created memory in step:
	 * an on-disk Created is remembered, a Deleted forgets the path. `owed` says
	 * the server only watches this file (#6706).
	 */
	changed(
		normalizedPath: string,
		uri: string,
		type: number,
		owed = false,
	): void {
		this.enqueue(normalizedPath, uri, type, { owed });
	}

	/**
	 * The disk side of a first `didOpen`, before the document leaves: announce
	 * the file (`info` is its stat, absent when it is not on disk).
	 */
	async opening(
		filePath: string,
		normalizedPath: string,
		uri: string,
		info: (BirthStat & { mtimeMs: number }) | undefined,
	): Promise<void> {
		const host = this.host;
		const onDisk = info !== undefined;
		const watchedType = info
			? this.typeForExisting(normalizedPath, info)
			: FILE_CREATED;
		if (
			info &&
			watchedType === FILE_CREATED &&
			(await fileOperationFiltersMatch(
				host.didCreateFilters,
				uri,
				uri,
				filePath,
				filePath,
			))
		) {
			await host.sendDidCreate([uri]);
		}
		// #271: enqueue instead of sending now — the queue coalesces a turn's file
		// opens into a single notification, so push-diagnostics servers re-analyze
		// the project once per burst rather than once per file. didOpen (the
		// caller's next send) still carries this file's content immediately, so the
		// open document is analyzed without waiting on the batched watcher notify.
		const birthMs = info ? pathBirthtimeMs(info, normalizedPath) : undefined;
		this.enqueue(normalizedPath, uri, watchedType, {
			onDisk,
			birthMs,
			own: serverCouldAlreadySee(watchedType, birthMs, host.startedAtMs),
			unsent: host.skipsOwnOpenNotice,
		});
		// #4535: a server that watches this file may have read its older bytes for
		// an importer. pyright compares a didOpen with nothing: told of the change
		// only after it, it answers the importer's pull `unchanged` (measured, 3 of
		// 3; 0 of 3 with the event first). So the event leaves before the open when
		// the bytes are newer than the server's start.
		if (
			info &&
			watchedType === FILE_CHANGED &&
			watchedTypeForOpen(info.mtimeMs, host.startedAtMs) === FILE_CREATED &&
			this.matcher()?.(basename(filePath))
		)
			this.queue.flush();
		host.noteOwnNotice(normalizedPath, uri);
	}

	/**
	 * #4320: queue Created for each existing path that is new to this server and
	 * not yet announced to it, then send any waiting Created now.
	 */
	async announceCreated(
		entries: ReadonlyArray<CreatedEntry>,
		sending?: string,
	): Promise<void> {
		const host = this.host;
		if (!host.isAlive()) return;
		const didCreateUris: string[] = [];
		for (const { filePath, stat: info, bornAs = FILE_CREATED } of entries) {
			const normalizedPath = normalizeMapKey(filePath);
			if (this.typeForExisting(normalizedPath, info) !== FILE_CREATED) {
				continue;
			}
			const birthMs = pathBirthtimeMs(info, normalizedPath);
			const asChanged = bornAs !== FILE_CREATED;
			// #6706: a watched-only file the server's scan could read was not born to
			// it (the margin of `typeForExisting` errs toward Created).
			if (
				asChanged &&
				serverCouldAlreadySee(FILE_CREATED, birthMs, host.startedAtMs)
			)
				continue;
			const uri = host.uri(filePath, normalizedPath);
			// A birth told as Changed leaves before the next document or pull.
			this.enqueue(normalizedPath, uri, bornAs, { birthMs, owed: asChanged });
			// #6706: told as Changed, it is still announced: not born to it again.
			if (asChanged) {
				// It retires the answers a Created would (the queue records only those).
				noteWorkspaceFileCreated(host.serverId, host.root, [normalizedPath]);
				this.markAnnounced(normalizedPath);
			}
			// The filters come from the predicate that derives
			// operationSupport.didCreateFiles (isFileOperationRegistrationOptions),
			// so a match implies the capability, as for didRenameFiles.
			if (
				await fileOperationFiltersMatch(
					host.didCreateFilters,
					uri,
					uri,
					filePath,
					filePath,
				)
			) {
				didCreateUris.push(uri);
			}
		}
		if (didCreateUris.length > 0 && host.isAlive()) {
			await host.sendDidCreate(didCreateUris);
		}
		this.queue.flushIfOwed(
			sending && host.uri(sending, normalizeMapKey(sending)),
		);
		this.queue.flushIfCreated();
	}

	/**
	 * #6660: queue and flush a direct return notice for `filePaths`. The caller
	 * (LSPService) already made the once-per-return decision from its absence
	 * record; this clears any old announced mark and sends without consulting the
	 * per-client memory or the appearance cache. Each returned path matching
	 * `fileOperations.didCreate` gets `didCreateFiles` whatever its watched-files
	 * type is.
	 */
	announceReturned(filePaths: readonly string[]): void {
		const host = this.host;
		if (!host.isAlive()) return;
		const returned: Array<{ filePath: string; uri: string }> = [];
		for (const filePath of filePaths) {
			const normalizedPath = normalizeMapKey(filePath);
			const uri = host.uri(filePath, normalizedPath);
			const type = this.typeForReturned(filePath, normalizedPath);
			this.enqueue(normalizedPath, uri, type);
			returned.push({ filePath, uri });
			// The return replaces any older announced identity; mark the path as
			// announced so a later announce/open in the same return cannot add a
			// second Created event.
			if (type !== FILE_CREATED) this.markAnnounced(normalizedPath);
		}
		this.queue.flush();
		void (async () => {
			const didCreateUris: string[] = [];
			for (const { filePath, uri } of returned) {
				if (
					await fileOperationFiltersMatch(
						host.didCreateFilters,
						uri,
						uri,
						filePath,
						filePath,
					)
				)
					didCreateUris.push(uri);
			}
			if (didCreateUris.length > 0 && host.isAlive())
				await host.sendDidCreate(didCreateUris);
		})().catch((cause: unknown) => {
			incrementDegradationCount({
				kind: "lsp-sibling-announcement",
				subject: `${host.serverId}:workspace/didCreateFiles`,
				reason: `didCreateFiles failed: ${String(cause)}`,
			});
		});
	}

	/**
	 * #5835: remember which modules a current publication reports missing for
	 * `normalizedPath` (a clean answer forgets them), then reload for a creation
	 * those names answer. Names past `MISSING_MODULE_NAMES_MAX` are not kept: a
	 * creation of one of them reloads nothing, and the first path that overflows
	 * records it once per server.
	 */
	noteReported(
		normalizedPath: string,
		diagnostics: ReadonlyArray<{ code?: string | number; message: string }>,
	): void {
		const { names, dropped } = missingModuleNames(diagnostics);
		if (dropped > 0) {
			recordDegradationOnce({
				kind: "lsp-missing-module-names-capped",
				subject: this.host.serverId,
				reason: `dropped ${dropped} module names past the cap of ${MISSING_MODULE_NAMES_MAX} names or ${MISSING_MODULE_NAMES_CHARS_MAX} characters on one path; a creation of a dropped name does not reload the project`,
			});
		}
		if (names.length === 0) {
			this.forgetReported(normalizedPath);
			return;
		}
		this.reportedMissingModules.set(normalizedPath, names);
		this.refreshForCreations();
	}

	/** #5835: a closed document's last report is no evidence a creation is missed. */
	forgetReported(normalizedPath: string): void {
		this.reportedMissingModules.delete(normalizedPath);
	}

	/**
	 * #5835: whether a first open could owe a project reload: a creation is
	 * pending and the server can be asked. Read live (after the stat await a
	 * creation may have been announced), and before it only to spare a silent
	 * open its stat.
	 */
	mayRefreshForFirstOpen(): boolean {
		return (
			Boolean(this.unrefreshedCreations.size) && this.host.canReloadProjects()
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
	 * lookup: the publication reload covers it if the server still reports a
	 * miss. A failed reload restores the creation for one retry (max 2 attempts
	 * total), and the document's own creation is not an importer predating
	 * itself.
	 */
	refreshForFirstOpen(
		normalizedPath: string,
		content: string,
		importerMtimeMs: number,
	): void {
		const predated: string[] = [];
		for (const [file, entry] of this.unrefreshedCreations) {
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
		this.takeAndSendRefresh(files);
	}

	private markAnnounced(normalizedPath: string): number {
		const id = ++this.nextCreationId;
		this.createdAnnounced.set(normalizedPath, id);
		return id;
	}

	private enqueue(
		normalizedPath: string,
		uri: string,
		type: number,
		{
			onDisk = true,
			birthMs,
			own = false,
			unsent = false,
			owed = false,
		}: {
			onDisk?: boolean;
			birthMs?: number | undefined;
			/**
			 * #5961: queued beside this client's own didOpen of a document the server
			 * could already see on disk (`serverCouldAlreadySee`).
			 */
			own?: boolean;
			/** #6524: do the bookkeeping, but send the server nothing. */
			unsent?: boolean | undefined;
			owed?: boolean;
		} = {},
	): void {
		const host = this.host;
		if (type === FILE_CREATED && onDisk) {
			const id = this.markAnnounced(normalizedPath);
			// #6538: a path this client told of a Deleted is written again, not new,
			// so it owes no project reload: tsserver reads it from the watched
			// events, and a reloadProjects sent within about a second of the delete
			// left the importer reporting the module missing (measured).
			if (!this.deletedPaths.delete(normalizedPath))
				this.unrefreshedCreations.set(normalizedPath, {
					id,
					birthMs: birthMs ?? Date.now(),
					attempts: 0,
				});
		} else if (type === FILE_DELETED) {
			this.deletedPaths.set(normalizedPath, true);
			this.createdAnnounced.delete(normalizedPath);
			this.unrefreshedCreations.delete(normalizedPath);
			this.reportedMissingModules.delete(normalizedPath);
		}
		if (unsent && type !== FILE_CREATED) return;
		if (
			type === FILE_CREATED &&
			(unsent ||
				(!host.isOpen(normalizedPath) &&
					getStrategy(host.serverId, host.launchVariant)
						.skipUnopenedCreatedWatch))
		) {
			// #6046 CR1: preserve the queue's onCreated bookkeeping when the wire
			// notification is omitted so stale workspace-diagnostics-cache entries
			// still invalidate and pending project refreshes still fire.
			noteWorkspaceFileCreated(host.serverId, host.root, [uriKey(uri)]);
			this.refreshForCreations();
			return;
		}
		host.noteCreations([{ uri, type }]);
		this.queue.enqueue(uri, type, own, owed);
	}

	/**
	 * #4320: the change type for a path that exists on disk. Created only when
	 * the path is newer than this client (`watchedTypeForOpen` over its path
	 * birth) and this client has not announced it before; Changed otherwise,
	 * including when the path's birth is unknown.
	 */
	private typeForExisting(normalizedPath: string, info: BirthStat): number {
		// #4368 r1 row 13: the path, so a module moved into place (old inode)
		// answers with when pi-lens first saw it present.
		const birth = pathBirthtimeMs(info, normalizedPath);
		if (birth === undefined) return FILE_CHANGED;
		if (watchedTypeForOpen(birth, this.host.startedAtMs) !== FILE_CREATED) {
			return FILE_CHANGED;
		}
		return this.createdAnnounced.has(normalizedPath)
			? FILE_CHANGED
			: FILE_CREATED;
	}

	/**
	 * #6660: the type for a path the service saw absent and present again.
	 * Created when no covering watcher exists or one accepts Create (and
	 * `skipUnopenedCreatedWatch` does not hold for an unopened path); Change-only
	 * clients take Changed. Never reads `createdAnnounced` or the bounded
	 * appearance cache.
	 */
	private typeForReturned(filePath: string, normalizedPath: string): number {
		if (
			!this.host.isOpen(normalizedPath) &&
			getStrategy(this.host.serverId, this.host.launchVariant)
				.skipUnopenedCreatedWatch
		) {
			return FILE_CHANGED;
		}
		return watchesCreateFor(this.host.registrations(), basename(filePath))
			? FILE_CREATED
			: FILE_CHANGED;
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
	private refreshForCreations(): void {
		const pending = this.unrefreshedCreations;
		const reported = this.reportedMissingModules;
		if (!pending.size || !reported.size) return;
		if (!this.host.canReloadProjects()) return;
		const files = creationsReportedMissing(pending.keys(), reported.values());
		if (files.length === 0) return;
		this.takeAndSendRefresh(files);
	}

	private takeAndSendRefresh(files: readonly string[]): void {
		const taken: TakenCreation[] = [];
		for (const file of files) {
			const entry = this.unrefreshedCreations.get(file);
			if (!entry) continue;
			this.unrefreshedCreations.delete(file);
			taken.push({
				file,
				id: entry.id,
				birthMs: entry.birthMs,
				attempts: entry.attempts + 1,
			});
		}
		if (taken.length === 0) return;
		void this.sendRefresh(taken);
	}

	/** One `lsp_project_refresh` row per reload, naming the creations it answers. */
	private async sendRefresh(taken: readonly TakenCreation[]): Promise<void> {
		const host = this.host;
		const files = taken.map((entry) => entry.file);
		const startedAt = Date.now();
		let ok = false;
		let failure: string | undefined;
		try {
			ok = await host.reloadProjects();
		} catch (cause) {
			// none: the failure is carried by the `lsp_project_refresh` row below.
			failure = String(cause);
		}
		if (ok) {
			noteWorkspaceFileCreated(host.serverId, host.root, files);
		} else if (host.isAlive()) {
			for (const { file, id, birthMs, attempts } of taken) {
				// Drop a stale failure if the file was deleted or superseded by a newer creation.
				if (this.createdAnnounced.get(file) !== id) continue;
				if (attempts < PROJECT_REFRESH_MAX_ATTEMPTS) {
					this.unrefreshedCreations.set(file, { id, birthMs, attempts });
				} else {
					recordDegradationOnce({
						kind: "lsp-project-refresh-retries-exhausted",
						subject: file,
						reason: `project reload failed ${attempts} times on ${host.serverId}; creation retry budget spent${failure ? ` (${failure})` : ""}`,
					});
				}
			}
		}
		logLatency({
			type: "phase",
			phase: "lsp_project_refresh",
			filePath: host.root,
			durationMs: Date.now() - startedAt,
			metadata: {
				serverId: host.serverId,
				ok,
				fileCount: files.length,
				files: files.slice(0, PROJECT_REFRESH_RECORD_MAX_FILES),
				...(failure !== undefined && { failure }),
			},
		});
	}
}
