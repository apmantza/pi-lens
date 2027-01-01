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
 * #5961: gleam 1.19.2 registers `**\/gleam.toml`, treats any watched-files
 * event as a config change, and drops the project engine with its record of
 * which files have errors. So ONE kind of event can be held back from a server
 * that registered watchers: the notice this client queues for a document it has
 * just sent to that server, which already has the text, when the server could
 * already see the file ({@link serverCouldAlreadySee}). It is held only when no
 * watcher could cover the file by name. Every other event is sent, a truly new
 * file's Created included. No folder, root or base takes part, so a path
 * spelling cannot drop one.
 *
 * #6872: a scanner (auxiliary role) that registered watchers is sent only what
 * one of them covers by name, every event kind, Deleted included. ast-grep
 * 0.51.4 registers `**\/*.{yml,yaml}`, reloads every rule on any notice and
 * stops answering after a few close together. A language server keeps the
 * #5961 rule above.
 */

import * as path from "node:path";
import { Minimatch } from "../deps/minimatch.js";
import { decodeFileUri, isAbsoluteFilePath, toPosix } from "../path-utils.js";
import { isAuxiliary, type LspServerRole } from "./server-traits.js";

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
 *   `WatchedFiles` memory), so this answers only "is the path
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

/** How far behind `Date.now()` a file's birth stamp can read. */
export const WATCH_CLOCK_GRAIN_MS = 20;

/**
 * #5961: whether the server's startup scan could have read the file of an own
 * notice. A file born inside {@link WATCH_BIRTH_MARGIN_MS} before the client
 * started is announced as Created, to be safe (#4320), but it was on disk when
 * the server came up: a harness or a checkout writes files and then starts the
 * server. gleam swallows the next clearing publish after that notice. A file
 * born after the start (less the stamp's grain) is new, and is announced.
 */
export function serverCouldAlreadySee(
	type: number,
	birthtimeMs: number | undefined,
	clientStartedAtMs: number = Number.POSITIVE_INFINITY,
): boolean {
	if (type === FILE_CHANGED) return true;
	return (
		birthtimeMs !== undefined &&
		birthtimeMs < clientStartedAtMs - WATCH_CLOCK_GRAIN_MS
	);
}

/** Whether one registered `FileSystemWatcher` could cover a file of this name. */
export interface WatchMatcher {
	(fileName: string): boolean;
	/**
	 * #6637: the folder in the spelling the server registered, when its pattern
	 * names a folder. A literal absolute file path names no folder. Kept raw so
	 * no filesystem call runs before admission's no-I/O refusals.
	 */
	readonly registeredRoot?: string;
	/** #6660: whether its LSP `WatchKind` accepts Create (bit 1; omitted = 7). */
	readonly acceptsCreate: boolean;
	/** #6706: its LSP `WatchKind` bits (1 create, 2 change, 4 delete). */
	readonly kinds: number;
	/**
	 * #6706: whether it covers a name of any type (`**`, `*`, `**\/*.*`, and
	 * any pattern or base this client cannot read). Such a watcher tells a
	 * server nothing beyond its own file types.
	 */
	readonly catchAll: boolean;
}

/** #6637: one outside-folder candidate a registration names. */
export interface WatchedFileRoot {
	readonly registeredDir: string;
	readonly matcher: WatchMatcher;
	/**
	 * #6637: the pattern's folder could not be read (a malformed
	 * `RelativePattern.baseUri`): pi-lens cannot check it, so the folder makes
	 * project files unconfirmed until the registration changes.
	 */
	readonly unreadable?: string;
}

/** #6637: one outside-folder candidate as a watcher carries it. */
export type OutsideWatchRoot =
	| string
	| { readonly registeredDir?: string; readonly unreadable?: string };

/** #6637: a registered outside folder, raw spelling and unreadable detail. */
export interface RegisteredOutsideRoot {
	readonly registeredDir: string;
	readonly unreadable?: string;
}

/**
 * The raw registered outside-folder candidates a watcher carries, deduped by
 * spelling and unreadable detail. Shared by admission and the wire-spelling
 * readers (lsp/index.ts and out-of-band-changes.ts) so one registration list
 * has one parser. No filesystem call: admission runs its no-I/O refusals on
 * this text before it resolves anything.
 */
export function registeredOutsideRoots(holder: {
	outsideRoots?: readonly OutsideWatchRoot[];
	registrationRoots?: readonly string[];
}): RegisteredOutsideRoot[] {
	const raw: readonly OutsideWatchRoot[] = [
		...(holder.outsideRoots ?? []),
		...(holder.registrationRoots ?? []),
	];
	const seen = new Set<string>();
	const roots: RegisteredOutsideRoot[] = [];
	for (const entry of raw) {
		const registeredDir =
			typeof entry === "string" ? entry : entry?.registeredDir;
		if (typeof registeredDir !== "string" || registeredDir.length === 0)
			continue;
		const trimmed =
			registeredDir.length > 1 && registeredDir.endsWith("/")
				? registeredDir.slice(0, -1)
				: registeredDir;
		const unreadable = typeof entry === "string" ? undefined : entry.unreadable;
		const key = `${trimmed}\0${unreadable ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		roots.push(
			unreadable === undefined
				? { registeredDir: trimmed }
				: { registeredDir: trimmed, unreadable },
		);
	}
	return roots;
}

/**
 * The last pattern segments read as written: literals, `*`, `?` and at most one
 * `{a,b}` group. Anything else (a class, a lone or nested group, a slash inside
 * a group) is unclear and counts as covering every file.
 */
const NAME_SEGMENT =
	/^(?:[\w .~-]|\*|\?)*(?:\{[\w .~*?-]+(?:,[\w .~*?-]+)+\}(?:[\w .~-]|\*|\?)*)?$/;

function matcherFor(
	match: (fileName: string) => boolean,
	kinds: number,
	catchAll: boolean,
): WatchMatcher {
	return Object.assign(match, {
		kinds,
		catchAll,
		acceptsCreate: (kinds & 1) !== 0,
	});
}

/** A watcher this client cannot read covers everything: send, never drop. */
const matchAll: WatchMatcher = matcherFor(() => true, 7, true);

/** A name of an unused type: only a catch-all pattern matches it. */
const CATCH_ALL_PROBE = "pi-lens-any.qzx7";

const count = (text: string, char: string): number =>
	text.split(char).length - 1;

const hasGlobMeta = (text: string): boolean => /[*?{[]/.test(text);

/** The URI string of a RelativePattern's `baseUri` (a URI or a WorkspaceFolder). */
function baseUriString(baseUri: unknown): string | undefined {
	if (typeof baseUri === "string") return baseUri;
	if (baseUri && typeof baseUri === "object") {
		const uri = (baseUri as { uri?: unknown }).uri;
		if (typeof uri === "string") return uri;
	}
	return undefined;
}

/**
 * The literal directory prefix of a slash-separated glob pattern: every
 * segment before the first one carrying glob syntax. A literal final filename
 * without any glob segment is a file path, not a folder.
 */
function patternFolderPrefix(pattern: string): {
	prefix: string;
	sawMeta: boolean;
} {
	const parts = pattern.split("/");
	const prefix: string[] = [];
	for (let index = 0; index < parts.length; index++) {
		const part = parts[index] as string;
		if (hasGlobMeta(part)) return { prefix: prefix.join("/"), sawMeta: true };
		if (index === parts.length - 1)
			return { prefix: prefix.join("/"), sawMeta: false };
		prefix.push(part);
	}
	return { prefix: prefix.join("/"), sawMeta: false };
}

function joinPatternPrefix(base: string, prefix: string): string {
	if (prefix.length === 0) return base;
	const trimmed =
		base.endsWith("/") && base.length > 1 ? base.slice(0, -1) : base;
	return trimmed.endsWith("/") ? `${trimmed}${prefix}` : `${trimmed}/${prefix}`;
}

/**
 * #6637: the folder a watcher pattern is rooted at, in the spelling the server
 * gave it. `RelativePattern` is anchored at its `baseUri` plus any literal
 * leading pattern segments; an absolute string glob is anchored at its literal
 * directory prefix; a relative string glob is anchored at the client root (and
 * therefore names the project itself, never an outside folder). A literal
 * absolute file path names no folder.
 */
function readWatcherRootText(
	pattern: string,
	baseUri: unknown,
	baseRoot: string | undefined,
): ParsedWatcher {
	const relativePattern = baseUri !== undefined;
	const absolute = pattern.startsWith("/") || isAbsoluteFilePath(pattern);
	if (!relativePattern && !hasGlobMeta(pattern)) return {};
	const { prefix: prefixText, sawMeta } = patternFolderPrefix(pattern);
	if (absolute) {
		if (!sawMeta) return {};
		let rootText: string;
		if (prefixText !== "") rootText = prefixText;
		else if (pattern.startsWith("/")) rootText = "/";
		else rootText = "";
		if (/^[A-Za-z]:$/.test(rootText)) rootText = `${rootText}/`;
		return rootText === "" ? {} : { registeredRoot: rootText };
	}
	const decoded = relativePattern
		? decodeFileUri(baseUriString(baseUri) ?? "")
		: baseRoot;
	if (decoded === undefined) {
		let raw: string;
		try {
			raw = String(baseUriString(baseUri) ?? baseUri);
		} catch {
			// none: a malformed baseUri is recorded as unreadable by readWatchRegistration.
			raw = "[unreadable baseUri]";
		}
		return relativePattern
			? {
					unreadableRoot: {
						registeredDir: raw,
						detail: `RelativePattern baseUri could not be decoded: ${raw.slice(0, 120)}`,
					},
				}
			: {};
	}
	const base = toPosix(decoded);
	const registeredDir =
		prefixText === "" ? base : joinPatternPrefix(base, prefixText);
	return { registeredRoot: registeredDir };
}

interface ParsedWatcher {
	matcher?: WatchMatcher;
	registeredRoot?: string;
	unreadableRoot?: { registeredDir: string; detail: string };
}

function watcherKinds(watcher: unknown): number {
	const kind = (watcher as { kind?: unknown } | null | undefined)?.kind;
	// LSP WatchKind: 1 Create, 2 Change, 4 Delete; omitted is 7. An unreadable
	// value conservatively accepts all three.
	return typeof kind === "number" && Number.isFinite(kind) ? kind : 7;
}

function parseWatcher(watcher: unknown, baseRoot?: string): ParsedWatcher {
	const globPattern = (watcher as { globPattern?: unknown } | null | undefined)
		?.globPattern;
	const isRelative = typeof globPattern === "object" && globPattern !== null;
	const pattern = isRelative
		? (globPattern as { pattern?: unknown }).pattern
		: globPattern;
	if (typeof pattern !== "string") return {};
	const root = readWatcherRootText(
		pattern,
		isRelative ? (globPattern as { baseUri?: unknown }).baseUri : undefined,
		baseRoot,
	);
	if (
		count(pattern, "{") !== count(pattern, "}") ||
		count(pattern, "[") !== count(pattern, "]")
	)
		return root;
	const segment = pattern.slice(pattern.lastIndexOf("/") + 1);
	if (segment === "" || !NAME_SEGMENT.test(segment)) return root;
	try {
		// `dot` and `nocase` only widen the match.
		const glob = new Minimatch(segment, { dot: true, nocase: true });
		const matcher = matcherFor(
			(fileName: string) => glob.match(fileName),
			watcherKinds(watcher),
			root.unreadableRoot !== undefined || glob.match(CATCH_ALL_PROBE),
		);
		if (root.registeredRoot !== undefined)
			Object.defineProperty(matcher, "registeredRoot", {
				value: root.registeredRoot,
				enumerable: false,
			});
		return { matcher, ...root };
	} catch {
		// none: the caller records the unreadable watcher and sends everything.
		return root;
	}
}

/**
 * The matchers and folder candidates of one
 * `workspace/didChangeWatchedFiles` registration. `onUnreadable` hears of each
 * part that could not be read, including a `RelativePattern` baseUri that
 * cannot be decoded into a folder.
 */
export function readWatchRegistration(
	registerOptions: unknown,
	baseRoot: string | undefined,
	onUnreadable: (detail: string) => void,
): { matchers: WatchMatcher[]; roots: WatchedFileRoot[] } {
	const watchers = (registerOptions as { watchers?: unknown } | undefined)
		?.watchers;
	if (!Array.isArray(watchers)) {
		onUnreadable("no watchers array");
		return { matchers: [matchAll], roots: [] };
	}
	const matchers: WatchMatcher[] = [];
	const roots: WatchedFileRoot[] = [];
	for (const watcher of watchers) {
		const parsed = parseWatcher(watcher, baseRoot);
		const matcher =
			parsed.matcher ?? matcherFor(() => true, watcherKinds(watcher), true);
		if (!parsed.matcher)
			onUnreadable(String(JSON.stringify(watcher)).slice(0, 200));
		matchers.push(matcher);
		if (parsed.unreadableRoot !== undefined) {
			onUnreadable(parsed.unreadableRoot.detail);
			roots.push({
				registeredDir: parsed.unreadableRoot.registeredDir,
				matcher,
				unreadable: parsed.unreadableRoot.detail,
			});
		} else if (parsed.registeredRoot !== undefined) {
			roots.push({
				registeredDir: parsed.registeredRoot,
				matcher,
			});
		}
	}
	return { matchers, roots };
}

/**
 * #6660: whether a server accepts Created for `fileName`. A covering watcher
 * that declares only Change events makes this false; no covering watcher
 * (including a server that registered none) keeps the existing Created
 * default.
 */
export function watchesCreateFor(
	registrations: Iterable<{ readonly watchers?: readonly WatchMatcher[] }>,
	fileName: string,
): boolean {
	const covering = [...registrations]
		.flatMap((registration) => registration.watchers ?? [])
		.filter((matcher) => matcher(fileName));
	return (
		covering.length === 0 || covering.some((matcher) => matcher.acceptsCreate)
	);
}

/**
 * The matchers of one `workspace/didChangeWatchedFiles` registration.
 * `onUnreadable` hears of each part that could not be read. A relative
 * pattern is anchored at `baseRoot` when the caller supplies it.
 */
export function readWatchMatchers(
	registerOptions: unknown,
	onUnreadable: (detail: string) => void,
	baseRoot?: string,
): WatchMatcher[] {
	const watchers = (registerOptions as { watchers?: unknown } | undefined)
		?.watchers;
	if (!Array.isArray(watchers)) {
		onUnreadable("no watchers array");
		return [matchAll];
	}
	return watchers.map((watcher) => {
		const parsed = parseWatcher(watcher, baseRoot);
		if (parsed.matcher) return parsed.matcher;
		onUnreadable(String(JSON.stringify(watcher)).slice(0, 200));
		return matcherFor(() => true, watcherKinds(watcher), true);
	});
}

/** A queued change and whether it is this client's own, already-sent document. */
export interface QueuedChange extends WatchedFileChange {
	/** Set only for an own notice whose document content left for the server. */
	held?: boolean;
}

/**
 * The changes to send, given the live registrations. A change is dropped only
 * when no registered watcher could cover the file's name, and it is either a
 * scanner's (#6872) or an own notice for a file the server could already see.
 */
export function watchedChangesFor(
	changes: readonly QueuedChange[],
	registrations: Iterable<{ readonly watchers?: readonly WatchMatcher[] }>,
	role?: LspServerRole,
): WatchedFileChange[] {
	const watching = [...registrations].flatMap((r) =>
		r.watchers ? [r.watchers] : [],
	);
	const matchers = watching.flat();
	const scanner = isAuxiliary({ role }) && matchers.length > 0;
	return changes.flatMap(({ uri, type, held }) => {
		if (scanner || (held && type !== FILE_DELETED && watching.length > 0)) {
			const file = decodeFileUri(uri);
			if (file !== undefined) {
				const name = path.basename(file);
				if (!matchers.some((covers) => covers(name))) return [];
			}
		}
		return [{ uri, type }];
	});
}

/**
 * Where a queued entry came from: `unsent` is the notice queued beside a
 * document send that has not left yet, `sent` one whose send did.
 */
type Origin = "other" | "unsent" | "sent";

export class WatchedFilesQueue {
	// uri → latest FileChangeType. A Map collapses repeated events for the same
	// URI (last-type-wins, except Created is never downgraded to Changed inside
	// one window — #4320) while preserving first-seen insertion order.
	private readonly pending = new Map<
		string,
		{ type: number; origin: Origin; owed: boolean }
	>();
	private timer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private readonly flushFn: (changes: QueuedChange[]) => void,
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
	enqueue(uri: string, type: number, own = false, owed = false): void {
		// #4320: Created then Changed for one URI inside the window is still a
		// creation for a server that never saw the file. Last-wins would send the
		// Changed alone and the server would keep its stale missing-module cache.
		const queued = this.pending.get(uri);
		this.pending.set(uri, {
			type:
				queued?.type === FILE_CREATED && type === FILE_CHANGED
					? FILE_CREATED
					: type,
			// #5961: once any other event is in the entry, the entry is sent.
			origin: own && queued?.origin !== "other" ? "unsent" : "other",
			owed: owed || queued?.owed === true,
		});
		if (this.timer) return;
		this.timer = setTimeout(() => this.flush(), this.debounceMs);
		// Never hold the event loop open for a pending watched-files flush.
		this.timer.unref?.();
	}

	/**
	 * #6706: send now when a notice about a file the server only watches is
	 * waiting, so the document sent next is answered with that file re-read.
	 * #6872: a notice about `sending` itself waits: a scanner re-reads its rules
	 * for the files sent after, and repeated edits stay one notice.
	 */
	flushIfOwed(sending?: string): void {
		for (const [uri, { owed }] of this.pending) {
			if (owed && uri !== sending) {
				this.flush();
				return;
			}
		}
	}

	/** #5961: the document this client's own notice is about reached the server. */
	markSent(uri: string): void {
		const queued = this.pending.get(uri);
		if (queued?.origin === "unsent") queued.origin = "sent";
	}

	/** #5961: the server no longer holds the sent text, so the notice must go. */
	release(uri: string): void {
		const queued = this.pending.get(uri);
		if (queued) queued.origin = "other";
	}

	/** Emit all queued changes as one notification (no-op when empty). */
	flush(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (this.pending.size === 0) return;
		const changes: QueuedChange[] = [...this.pending.entries()].map(
			([uri, { type, origin }]) => ({
				uri,
				type,
				...(origin === "sent" && { held: true }),
			}),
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
		for (const { type } of this.pending.values()) {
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
