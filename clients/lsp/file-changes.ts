/** #6758: changed, created, deleted and returned files, for every server. */

// imports
import * as nodeFs from "node:fs";
import path from "node:path";
import { BoundedFifoMap } from "../bounded-cache.js";
import { type ContentStamp } from "../content-stamp.js";
import {
	FILE_CHANGED,
	FILE_CREATED,
	registeredOutsideRoots,
} from "./watch-queue.js";
import {
	noteWorkspaceFileCreated,
	noteWorkspaceFilesChangedOnDisk,
} from "./workspace-diagnostics-session.js";
import { logLatency } from "../latency-logger.js";
import { isUnderDir, normalizeMapKey, outsideWirePath } from "../path-utils.js";
import {
	admitOutsideFolder,
	type OutsideFolderBounds,
} from "../out-of-band-changes.js";
import type { LSPClientInfo } from "./client.js";
import { getServersForFileWithConfig } from "./config.js";
import { serverIdsForConfigFile } from "./server-config-files.js";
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
}
