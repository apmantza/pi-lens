/** #6758: changed, created, deleted and returned files, for every server. */

// imports
import * as nodeFs from "node:fs";
import path from "node:path";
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
import { hashDiagnosticContent } from "./diagnostic-binding.js";
import { getServersForFileWithConfig } from "./config.js";
import { serverIdsForConfigFile } from "./server-config-files.js";
import { isFileKind } from "../file-kinds.js";
import { type SpawnedServer } from "./client-registry.js";
import type { LSPServerInfo } from "./server.js";
import { getServerById } from "./server.js";
import { isAuxiliary } from "./server-traits.js";
// end imports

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
export const GONE_STAMP: ContentStamp = { size: -1, mtimeMs: 0 };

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
	launchedAt(key: string): number;
	checkDestroyed(): boolean;
	resolveServerRoot(
		server: LSPServerInfo,
		filePath: string,
	): Promise<string | undefined>;
	activeClientsForCwd(root: string): ReadonlyArray<{ client: LSPClientInfo }>;
	serversWithLiveReaderRoots(filePath: string): LSPServerInfo[];
}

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
 * The owner of "does this server know that this file changed": the records of
 * what the live servers were last told, and every route that tells them.
 */
export class FileChanges {
	constructor(private readonly host: FileChangesHost) {}

	/** Four roots at the closed-file look's own cap (`SOURCE_WALK_MAX_FILES`). */
	private static readonly MAX_UNHELD_STAMPS = 80_000;
	private static readonly MAX_GONE_RUST_MODULES = 256;
	/**
	 * #4532 gap 13: per path no live client holds open, the content stamp it
	 * had when this service last brought its live servers' view up to date.
	 * Three writers, one meaning: the check of named paths (`unheldBytesMoved`),
	 * the look at a whole root (`syncClosedFiles`, #4535) and every
	 * watched-files event this service sends (`noteUnheldSent`). Dropped with
	 * the service; an evicted path is read as one seen for the first time.
	 */
	readonly unheldStamps = new BoundedFifoMap<string, ContentStamp>(
		FileChanges.MAX_UNHELD_STAMPS,
	);
	/**
	 * #6541: the paths of {@link unheldStamps} that are gone and may be a Rust
	 * module, kept apart so an answer does not walk every stamp to find them.
	 */
	readonly goneRustModules = new BoundedFifoMap<string, true>(
		FileChanges.MAX_GONE_RUST_MODULES,
	);
	/** The folder over every path {@link goneRustModules} dropped; "" is all. */
	forgottenRustModules: string | undefined;
	private static readonly MAX_SIBLING_ANNOUNCEMENTS = 1024;
	/** Content hashes already announced to a sibling root in this service. */
	readonly siblingAnnouncementHashes = new BoundedFifoMap<string, string>(
		FileChanges.MAX_SIBLING_ANNOUNCEMENTS,
	);
	/**
	 * #6706: the content a save last announced to the servers that only watch a
	 * path. Every other route that tells them of the path drops it.
	 * `unheldStamps` cannot stand in: a look stamps a path it sends nothing for.
	 */
	readonly watchedAnnouncementHashes = new BoundedFifoMap<string, string>(
		FileChanges.MAX_SIBLING_ANNOUNCEMENTS,
	);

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
	noteUnheldPresent(key: string, stamp: ContentStamp): boolean {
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
	takeReturned(filePath: string): "returned" | "unreadable" | "none" {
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

	stampGone(key: string): void {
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
	noteUnheldSent(filePath: string): void {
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
	servingServerIds(filePath: string): ReadonlySet<string> {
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
	clientIsTold(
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
	watcherIsOwed(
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
	clientIsToldOfAppeared(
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
	tellWatchers(filePath: string, type: number): boolean {
		this.watchedAnnouncementHashes.delete(normalizeMapKey(filePath));
		const serving = this.servingServerIds(filePath);
		let told = false;
		for (const [key, client] of this.host.clients()) {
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

	notifyLiveClientsForServer(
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
	refuseAnswersOver(filePaths: readonly string[], at: number): void {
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
	deliverReturnedPaths(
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
	liveClientsOf(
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
				launchedAt: this.host.launchedAt(key),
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
			const root = await this.host.resolveServerRoot(server, filePath);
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
		let returnedClients: ReadonlySet<LSPClientInfo> | undefined;
		if (this.takeReturned(filePath) === "returned") {
			returnedClients = this.deliverReturnedPaths([filePath]);
		}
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
			this.host.serversWithLiveReaderRoots(filePath).map((server) =>
				this.host.resolveServerRoot(server, filePath).then((root) => {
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
	sendUnheldChanges(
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
	unheldBytesMoved(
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
		if (this.host.checkDestroyed()) return [];
		const watchers: ClosedFileWatcher[] = [];
		for (const [key, client] of this.host.clients()) {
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
				launchedAt: this.host.launchedAt(key),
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
}
