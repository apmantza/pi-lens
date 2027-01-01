/**
 * #6758: changed, created, deleted and returned files, for every server. This
 * decides which clients to tell; what ONE server is told and has heard is
 * `watched-files.ts`.
 */

import { pathBirthtimeMs } from "../path-birth.js";
import * as nodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { mapWithConcurrency } from "../map-with-concurrency.js";
import { compareOrdinal } from "../string-utils.js";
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
import {
	noteWorkspaceFileCreated,
	noteWorkspaceFilesChangedOnDisk,
} from "./workspace-diagnostics-session.js";
import { logLatency } from "../latency-logger.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "../degradation-ledger.js";
import {
	isGone,
	isUnderDir,
	normalizeMapKey,
	outsideWirePath,
	rootsOverlap,
} from "../path-utils.js";
import {
	admitOutsideFolder,
	type OutsideFolderBounds,
} from "../out-of-band-changes.js";
import type { LSPClientInfo } from "./client.js";
import type { ClientRegistry } from "./client-registry.js";
import { hashDiagnosticContent } from "./diagnostic-binding.js";
import { getServersForFileWithConfig } from "./config.js";
import { serverIdsForConfigFile } from "./server-config-files.js";
import { isFileKind } from "../file-kinds.js";
import { type SpawnedServer } from "./client-registry.js";
import type { LSPServerInfo } from "./server.js";
import { getServerById } from "./server.js";
import { isAuxiliary } from "./server-traits.js";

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

export function documentIsOpenOn(
	client: LSPClientInfo,
	filePath: string,
): boolean {
	const probe = (client as { isDocumentOpen?: (path: string) => boolean })
		.isDocumentOpen;
	if (typeof probe !== "function") return false;
	try {
		return probe.call(client, filePath) === true;
	} catch {
		return false;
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

/** The reads of the owning service that the changed-file records need. */
export interface FileChangesHost {
	clients(): ReadonlyMap<string, LSPClientInfo>;
	registry: Pick<ClientRegistry, "clientLaunchStartedAt" | "resolveServerRoot">;
	checkDestroyed(): boolean;
	activeClientsForCwd(root: string): ReadonlyArray<{ client: LSPClientInfo }>;
	serversWithLiveReaderRoots(filePath: string): LSPServerInfo[];
}

/** A live client that asked to be told of closed files' changes. */
export interface ClosedFileWatcher {
	client: LSPClientInfo;
	/** The client's root, as `normalizeMapKey` spells it. */
	root: string;
	launchedAt: number;
	/** #6872: a scanner reads one file at a time: no answer waits on its view. */
	scanner?: boolean;
	/** Whether its server handles files of this type. */
	serves(filePath: string): boolean;
	/**
	 * Whether it is told of `filePath` ({@link FileChanges.clientIsTold}); `type`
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

/**
 * The owner of "does this server know that this file changed": the records of
 * what the live servers were last told, and every route that tells them.
 */
export class FileChanges {
	constructor(private readonly host: FileChangesHost) {}

	/** Four roots at the closed-file look's own cap (`SOURCE_WALK_MAX_FILES`). */
	private static readonly MAX_UNHELD_STAMPS = 80_000;
	private static readonly MAX_GONE_RUST_MODULES = 256;
	/** File reads in flight while closed files are compared by their bytes. */
	private static readonly CLOSED_FILE_READS = 16;
	/** Bytes one closed-file pass reads; the rest is compared by stat alone. */
	private static readonly CLOSED_FILE_READ_BUDGET = 64 * 1024 * 1024;
	/**
	 * #4532 gap 13: per path no live client holds open, the content stamp it
	 * had when this service last brought its live servers' view up to date.
	 * Three writers, one meaning: the check of named paths (`unheldBytesMoved`),
	 * the look at a whole root (`syncClosedFiles`, #4535) and every
	 * watched-files event this service sends (`noteUnheldSent`). Dropped with
	 * the service; an evicted path is read as one seen for the first time.
	 */
	private readonly unheldStamps = new BoundedFifoMap<string, ContentStamp>(
		FileChanges.MAX_UNHELD_STAMPS,
	);
	/**
	 * #6541: the paths of {@link unheldStamps} that are gone and may be a Rust
	 * module, kept apart so an answer does not walk every stamp to find them.
	 */
	private readonly goneRustModules = new BoundedFifoMap<string, true>(
		FileChanges.MAX_GONE_RUST_MODULES,
	);
	/** The folder over every path {@link goneRustModules} dropped; "" is all. */
	private forgottenRustModules: string | undefined;
	private static readonly MAX_SIBLING_ANNOUNCEMENTS = 1024;
	/** Content hashes already announced to a sibling root in this service. */
	private readonly siblingAnnouncementHashes = new BoundedFifoMap<
		string,
		string
	>(FileChanges.MAX_SIBLING_ANNOUNCEMENTS);
	/**
	 * #6706: the content a save last announced to the servers that only watch a
	 * path. Every other route that tells them of the path drops it.
	 * `unheldStamps` cannot stand in: a look stamps a path it sends nothing for.
	 */
	private readonly watchedAnnouncementHashes = new BoundedFifoMap<
		string,
		string
	>(FileChanges.MAX_SIBLING_ANNOUNCEMENTS);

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

	private stampGone(key: string): void {
		this.unheldStamps.set(key, GONE_STAMP);
		// A Rust module is a file or a folder.
		if (![".rs", ""].includes(path.extname(key).toLowerCase())) return;
		const [oldest] = this.goneRustModules.keys();
		if (
			oldest !== undefined &&
			!this.goneRustModules.has(key) &&
			this.goneRustModules.size >= FileChanges.MAX_GONE_RUST_MODULES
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
	 * registered watcher that is not a catch-all covers it. Liveness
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
		return client.watchedFileOwes?.(filePath, type) === true;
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
		for (const [key, client] of this.host.clients()) {
			if (!client.isAlive()) continue;
			// #6872: a scanner serving the file too reloads only on the notice.
			if (
				!isAuxiliary(getServerById(client.serverId)) &&
				[...serving].some((id) => key.startsWith(`${id}:`))
			)
				continue;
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
		for (const [key, client] of this.host.clients()) {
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
			for (const [clientKey, client] of this.host.clients()) {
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
		for (const [key, client] of this.host.clients()) {
			if (!client.isAlive()) continue;
			if (!this.clientIsTold(key, client, filePath, serving)) continue;
			live.push({
				root: client.root,
				launchedAt: this.host.registry.clientLaunchStartedAt.get(key) ?? 0,
				holds: documentIsOpenOn(client, filePath),
			});
		}
		return live;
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
		if (this.host.checkDestroyed()) return;
		if (type !== FILE_DELETED && this.takeReturned(filePath) === "returned") {
			this.deliverReturnedPaths([filePath]);
			return;
		}
		for (const server of this.host.serversWithLiveReaderRoots(filePath)) {
			const root = await this.host.registry.resolveServerRoot(server, filePath);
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
	 * Tell the live servers that `filePaths` are gone, now: each open document
	 * is closed there (#6538) and the stored answers that may have read one are
	 * refused. One notification per client for a folder of any size, and no root
	 * walk per file: that walk made a folder of 5,000 files cost 63 s (#6541).
	 */
	sendDeletedFiles(filePaths: readonly string[]): void {
		if (this.host.checkDestroyed() || filePaths.length === 0) return;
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
		for (const { client } of this.host.activeClientsForCwd(root))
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
		if (this.host.checkDestroyed() || changes.length === 0) return;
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
		for (const client of this.host.clients().values())
			if (client.isAlive()) client.notify.flushWatched?.();
	}

	/**
	 * A touch brings `filePath`'s bytes: deliver it as returned when it had gone,
	 * else tell the sibling roots and, for a save, the watchers. Answers the
	 * clients that took it as returned.
	 */
	touched(
		filePath: string,
		content: string,
		contentHash: string,
		saved: boolean,
	): ReadonlySet<LSPClientInfo> | undefined {
		const returnedClients =
			this.takeReturned(filePath) === "returned"
				? this.deliverReturnedPaths([filePath])
				: undefined;
		if (typeof content === "string" && !returnedClients) {
			void this.announceToSiblings(filePath, content, contentHash, saved).catch(
				(cause: unknown) => {
					incrementDegradationCount({
						kind: "lsp-sibling-announcement",
						subject: normalizeMapKey(filePath),
						reason: `sibling notification failed: ${String(cause)}`,
					});
				},
			);
		} else if (returnedClients) {
			this.siblingAnnouncementHashes.set(
				normalizeMapKey(filePath),
				contentHash,
			);
		}
		return returnedClients;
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
		contentHash = hashDiagnosticContent(content),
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
			this.announceCreatedFiles([filePath], [], filePath);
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
		this.announceCreatedFiles([filePath], [], filePath);
		return Promise.all(
			this.host.serversWithLiveReaderRoots(filePath).map((server) =>
				this.host.registry.resolveServerRoot(server, filePath).then((root) => {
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
	 * #6541: the primaries of `spawned` whose empty answer for a Rust file
	 * leaves out what follows from a deleted module (`missing-modules.ts`).
	 */
	async primariesSilentOnMissingModule(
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
	 * #4320: before a batch serves any cached answer, tell every live client the
	 * batch's files that are new to its server and not yet announced to it, and
	 * send each client's waiting Created now (`notify.announceCreated`). Without
	 * this, an importer listed before its new module, or any file of a
	 * workspace sweep (which looks every file up before it touches any), is
	 * answered from cache, or by a server that has not heard of the module yet.
	 * Each client decides which entries are new to it (`WatchedFiles`).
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
		sending?: string,
	): void {
		if (this.host.checkDestroyed()) return;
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
		for (const [key, client] of this.host.clients()) {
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
			client.notify.announceCreated(entries, sending);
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
	 * #4535: the live clients whose server registered watched-files
	 * patterns: the ones pi-lens owes an event for a closed file another program
	 * changed. A server that registered none watches the disk itself.
	 */
	closedFileWatchers(): ClosedFileWatcher[] {
		if (this.host.checkDestroyed()) return [];
		const watchers: ClosedFileWatcher[] = [];
		for (const [key, client] of this.host.clients()) {
			if (!client.isAlive()) continue;
			const serverId = client.serverId;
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
			const scanner = isAuxiliary(getServerById(serverId));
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
				launchedAt: this.host.registry.clientLaunchStartedAt.get(key) ?? 0,
				serves,
				scanner,
				wants: (filePath, type) =>
					!scanner && serves(filePath)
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
		if (this.host.checkDestroyed()) return 0;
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
		let budget = FileChanges.CLOSED_FILE_READ_BUDGET;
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
			FileChanges.CLOSED_FILE_READS,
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
		if (changes.length === 0 || this.host.checkDestroyed())
			return returned.length;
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
}
