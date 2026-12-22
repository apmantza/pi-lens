/**
 * Debounced `workspace/didChangeWatchedFiles` batching (#271).
 *
 * `handleNotifyOpen` previously sent one `workspace/didChangeWatchedFiles` per
 * file as each was opened. Many servers (TypeScript, …) kick off a project-wide
 * re-analysis on every such notification, so a turn that edits N files in one
 * project triggered ~N full re-analyses. This per-client queue coalesces the
 * changes within a short window and flushes them as a SINGLE notification, so the
 * server re-indexes once per burst instead of once per file.
 *
 * One queue lives per LSP client (= per serverId+root), so batching is naturally
 * scoped to a single server/project. Worst-case added latency before the server
 * learns of a change is the debounce window — negligible against the multi-second
 * re-analysis it gates.
 *
 * #5961: a server that registered watchers through `client/registerCapability`
 * is sent only the changes one of them matches. gleam 1.19.2 registers
 * `**\/gleam.toml`, treats any watched-files event as a config change, and
 * drops the project engine with its record of which files have errors.
 */

import * as path from "node:path";
import { Minimatch, type MinimatchOptions } from "../deps/minimatch.js";
import { uriToPath } from "../path-utils.js";

/** LSP `FileChangeType`: 1 Created, 2 Changed, 3 Deleted. */
export interface WatchedFileChange {
	uri: string;
	type: number;
}

export const WATCH_DEBOUNCE_MS = 100;

/** LSP `FileChangeType` values. */
export const FILE_CREATED = 1;
export const FILE_CHANGED = 2;
export const FILE_DELETED = 3;

/**
 * #4320: a file born this close to (or after) the client's start is one the
 * server's own startup scan may not have seen, and may hold a cached failed
 * lookup for. The margin covers the filesystem's coarse timestamp clock (up to
 * ~10 ms behind `Date.now()`) and errs toward Created: a spurious Created for a
 * file the server already knows is a refresh, a missing one leaves a stale
 * miss for the life of the server.
 */
export const WATCH_BIRTH_MARGIN_MS = 100;

/**
 * #4320: the `FileChangeType` for a path that exists on disk, given its path
 * birth (`pathBirthtimeMs` in `clients/path-birth.ts`). `Changed` says "the
 * bytes differ"; only `Created` makes a server drop a cached "module not
 * found" for the path (measured with Pyrefly 1.3.2: an importer's
 * missing-import survives Changed for the life of the server and clears on
 * Created). A path born after the client started is one the server's startup
 * scan could not have read, so it is Created; an older one is one the server
 * already knew, so it is Changed.
 *
 * - The caller announces Created to one client at most once per path (the
 *   client's `createdAnnounced` memory), so this answers only "is the path
 *   newer than the client".
 * - An unknown client start (`Infinity`) compares below the cutoff and falls
 *   back to the pre-#4320 answer, Changed.
 * - A file moved in from elsewhere keeps its old birth time and is not
 *   recognised here; `rename_file` announces its destination explicitly.
 */
export function watchedTypeForOpen(
	birthtimeMs: number,
	clientStartedAtMs: number = Number.POSITIVE_INFINITY,
): number {
	return birthtimeMs >= clientStartedAtMs - WATCH_BIRTH_MARGIN_MS
		? FILE_CREATED
		: FILE_CHANGED;
}

/** Whether one registered `FileSystemWatcher` covers a change. */
export type WatchMatcher = (change: WatchedFileChange, root: string) => boolean;

/** LSP `WatchKind` default: Create | Change | Delete. */
const WATCH_KIND_ALL = 7;

/**
 * The LSP glob grammar (`*`, `?`, `**`, `{}`, `[]`, `[!]`) as minimatch reads
 * it. Every option widens a match, never narrows it: `dot` so a dot directory
 * is no wall, `nocase` for case-insensitive filesystems, and no syntax the
 * grammar does not have (extglob, leading `!` or `#`).
 */
const WATCH_GLOB_OPTIONS: MinimatchOptions = {
	dot: true,
	nocase: true,
	noext: true,
	nonegate: true,
	nocomment: true,
	windowsPathsNoEscape: true,
};

/** A watcher this client cannot read covers everything: send, never drop. */
const matchAll: WatchMatcher = () => true;

function readWatcher(watcher: unknown): WatchMatcher | undefined {
	const { globPattern, kind = WATCH_KIND_ALL } = (watcher ?? {}) as {
		globPattern?: unknown;
		kind?: unknown;
	};
	if (typeof kind !== "number" || !(kind >= 1 && kind <= WATCH_KIND_ALL)) {
		return undefined;
	}
	let pattern = globPattern;
	let base: string | undefined;
	if (typeof globPattern === "object" && globPattern !== null) {
		const relative = globPattern as { baseUri?: unknown; pattern?: unknown };
		const baseUri =
			typeof relative.baseUri === "string"
				? relative.baseUri
				: (relative.baseUri as { uri?: unknown } | undefined)?.uri;
		if (typeof baseUri !== "string" || !baseUri.startsWith("file:")) {
			return undefined;
		}
		base = uriToPath(baseUri);
		pattern = relative.pattern;
	}
	if (typeof pattern !== "string" || pattern === "") return undefined;
	let glob: Minimatch;
	try {
		glob = new Minimatch(pattern, WATCH_GLOB_OPTIONS);
	} catch {
		// none: the caller records the unreadable watcher and sends everything.
		return undefined;
	}
	const within = (from: string, file: string): boolean => {
		const relative = path.relative(from, file).replaceAll("\\", "/");
		return !relative.startsWith("../") && glob.match(relative);
	};
	return (change, root) => {
		// FileChangeType 1, 2, 3 are WatchKind bits 1, 2, 4.
		if ((kind & (1 << (change.type - 1))) === 0) return false;
		const file = uriToPath(change.uri);
		if (base !== undefined) return within(base, file);
		// A string pattern may be absolute or written against the workspace.
		return glob.match(file.replaceAll("\\", "/")) || within(root, file);
	};
}

/**
 * The matchers of one `workspace/didChangeWatchedFiles` registration.
 * `onUnreadable` hears of each part that could not be read.
 */
export function readWatchMatchers(
	registerOptions: unknown,
	onUnreadable: (detail: string) => void,
): WatchMatcher[] {
	const watchers = (registerOptions as { watchers?: unknown } | undefined)
		?.watchers;
	if (!Array.isArray(watchers)) {
		onUnreadable("no watchers array");
		return [matchAll];
	}
	return watchers.map((watcher) => {
		const matcher = readWatcher(watcher);
		if (matcher) return matcher;
		onUnreadable(String(JSON.stringify(watcher)).slice(0, 200));
		return matchAll;
	});
}

/**
 * The changes to send, given the live registrations. With no watched-files
 * registration (never made, or all withdrawn) every change goes, as before.
 */
export function watchedChangesFor(
	changes: WatchedFileChange[],
	registrations: Iterable<{ readonly watchers?: readonly WatchMatcher[] }>,
	root: string,
): WatchedFileChange[] {
	const watching = [...registrations].flatMap((r) =>
		r.watchers ? [r.watchers] : [],
	);
	if (watching.length === 0) return changes;
	const matchers = watching.flat();
	return changes.filter((change) =>
		matchers.some((matches) => matches(change, root)),
	);
}

export class WatchedFilesQueue {
	// uri → latest FileChangeType. A Map collapses repeated events for the same
	// URI (last-type-wins, except Created is never downgraded to Changed inside
	// one window — #4320) while preserving first-seen insertion order.
	private readonly pending = new Map<string, number>();
	private timer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private readonly flushFn: (changes: WatchedFileChange[]) => void,
		private readonly debounceMs: number = WATCH_DEBOUNCE_MS,
		/**
		 * #4320: called right after a batch carrying a Created is sent: from then
		 * on the server answers with the new path in view, and any answer it gave
		 * before may be a stale "module not found". #4346: it receives the
		 * created URIs, so a cached answer is refused only when one of them is
		 * in its file's dependency scope.
		 */
		private readonly onCreated?: (createdUris: readonly string[]) => void,
	) {}

	/** Queue a change; arms the debounce timer if not already pending. */
	enqueue(uri: string, type: number): void {
		// #4320: Created then Changed for one URI inside the window is still a
		// creation for a server that never saw the file. Last-wins would send the
		// Changed alone and the server would keep its stale missing-module cache.
		const held = this.pending.get(uri);
		this.pending.set(
			uri,
			held === FILE_CREATED && type === FILE_CHANGED ? FILE_CREATED : type,
		);
		if (this.timer) return;
		this.timer = setTimeout(() => this.flush(), this.debounceMs);
		// Never hold the event loop open for a pending watched-files flush.
		this.timer.unref?.();
	}

	/** Emit all queued changes as one notification (no-op when empty). */
	flush(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (this.pending.size === 0) return;
		const changes: WatchedFileChange[] = [...this.pending.entries()].map(
			([uri, type]) => ({ uri, type }),
		);
		this.pending.clear();
		this.flushFn(changes);
		const created = changes.flatMap((change) =>
			change.type === FILE_CREATED ? [change.uri] : [],
		);
		if (created.length > 0) this.onCreated?.(created);
	}

	/**
	 * #4320: send now when a Created is waiting, so a read that follows is
	 * answered by a server that has heard of the new path. Leaves a queue of
	 * edits alone to coalesce as usual.
	 */
	flushIfCreated(): void {
		for (const type of this.pending.values()) {
			if (type === FILE_CREATED) {
				this.flush();
				return;
			}
		}
	}

	/** Drop the timer + any queued changes without emitting (client teardown). */
	cancel(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.pending.clear();
	}

	/** Number of distinct URIs currently queued (for tests/introspection). */
	get size(): number {
		return this.pending.size;
	}
}
