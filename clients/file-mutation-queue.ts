/**
 * pi's per-file mutation queue, for pi-lens' own in-place writers (#3506).
 *
 * pi runs tool calls in parallel and serialises its built-in `edit` and
 * `write` through `withFileMutationQueue(path)`; its extension docs require a
 * file-mutating extension to join the same queue (`@earendil-works/
 * pi-coding-agent` `docs/extensions.md` ~1925). The helper is only exposed as
 * a package export, so the pi host adapter (`index.ts`) registers a lazy
 * `import()` of the package here, taken from the entry
 * (`scripts/dist-entry/index.mjs`) that pi's loader evaluates, and every other host (the MCP adapter,
 * direct unit callers) runs the writers unqueued, as before.
 *
 * Which copy of the package that import reaches depends on how pi loaded
 * pi-lens. pi's loader hands `dist/index.js` to jiti, and jiti first imports
 * an ESM-typed `.js` NATIVELY. In an installed pi-lens that native import
 * fails, because `dist/index.js` statically imports `@earendil-works/pi-tui`,
 * which is not resolvable from the package; jiti then falls back to
 * transpiling, which rewrites `import()` to jiti's own import, and that is
 * what serves pi's running instance (`virtualModules` in the bundled CLI,
 * the dist aliases otherwise). Where pi-lens' static imports DO resolve
 * natively (a dev checkout, a project whose `node_modules` holds pi and
 * pi-tui), the native module's `import()` goes through Node's resolution and
 * can load a second copy of the SDK, whose queue does not serialise with pi's
 * edits. The lookup therefore checks the copy it got against the host's own
 * session manager (`noteHostSessionManager`) and records the outcome either
 * way.
 */
import { recordDegradationOnce } from "./degradation-ledger.js";
import { logExtension } from "./extension-log.js";
import { realpathOrResolveAsync } from "./path-utils.js";
import { compareOrdinal } from "./string-utils.js";

type FileMutationQueue = <T>(
	filePath: string,
	fn: () => Promise<T>,
) => Promise<T>;

/** Loads the host SDK module that exports `withFileMutationQueue`. */
export type HostSdkLoader = () => Promise<{
	withFileMutationQueue?: unknown;
	SessionManager?: unknown;
}>;

let loadHostSdk: HostSdkLoader | undefined;
let hostQueue: Promise<FileMutationQueue | undefined> | undefined;
let hostSessionManager: unknown;

/**
 * The host's own `ctx.sessionManager`, noted at `session_start`. The SDK copy
 * the lookup resolves is the host's exactly when this is an instance of that
 * copy's `SessionManager` class.
 */
export function noteHostSessionManager(sessionManager: unknown): void {
	hostSessionManager = sessionManager;
}

/** Register (or, with undefined, drop) the host SDK lookup. */
export function setHostFileMutationQueueLoader(
	loader: HostSdkLoader | undefined,
): void {
	loadHostSdk = loader;
	hostQueue = undefined;
}

function unavailable(reason: string): undefined {
	recordDegradationOnce({
		kind: "host-file-mutation-queue-unavailable",
		subject: "withFileMutationQueue",
		reason,
	});
	return undefined;
}

/**
 * The resolved queue, used either way: a second copy's queue still orders
 * pi-lens' own writers, and a false alarm must not cost pi's real queue.
 */
function resolved(sdk: {
	withFileMutationQueue?: unknown;
	SessionManager?: unknown;
}): FileMutationQueue | undefined {
	if (typeof sdk.withFileMutationQueue !== "function")
		return unavailable("the host SDK exports no withFileMutationQueue");
	const hostCopy =
		hostSessionManager === undefined || typeof sdk.SessionManager !== "function"
			? undefined
			: hostSessionManager instanceof sdk.SessionManager;
	if (hostCopy === false) {
		unavailable(
			"the host SDK import loaded a second copy of the package (the host's session manager is not its SessionManager), so its queue does not order pi's own edits",
		);
	} else {
		logExtension({
			subsystem: "file-mutation-queue",
			level: "debug",
			message: "resolved the host's withFileMutationQueue",
			metadata: { hostCopy: hostCopy ? "verified" : "unverified" },
		});
	}
	return sdk.withFileMutationQueue as FileMutationQueue;
}

function resolveHostQueue(loader: HostSdkLoader) {
	hostQueue ??= loader().then(resolved, (failure: unknown) =>
		unavailable(failure instanceof Error ? failure.message : String(failure)),
	);
	return hostQueue;
}

/**
 * Run `fn` inside the host's mutation queue for `filePath`'s path identity, or
 * directly when no host queue is registered or reachable. The queue key is the
 * identity, not a spelling: `path.resolve` first folded a `..` after a
 * directory link lexically, so `link/../f.ts` entered the queue of a file the
 * writer never touches (#4689 shape 1).
 */
export function withHostFileMutationQueue<T>(
	filePath: string,
	fn: () => Promise<T>,
): Promise<T> {
	const loader = loadHostSdk;
	if (!loader) return fn();
	return resolveHostQueue(loader).then((queue) =>
		queue
			? realpathOrResolveAsync(filePath).then((key) => queue(key, fn))
			: fn(),
	);
}

/**
 * #3541: `withHostFileMutationQueue` for a writer of several files. It enters
 * one queue at a time, in one order of the keys, so two such writers never
 * each hold a path the other waits for. A path is keyed by its path identity
 * (`realpathOrResolveAsync`), the same key pi's own queue derives from the path
 * it is handed (`@earendil-works/pi-coding-agent`
 * `dist/core/tools/file-mutation-queue.js` `getMutationQueueKey`), so two
 * spellings of one file enter its queue once; the queue is not reentrant, and a
 * second entry would wait on the first.
 */
export async function withHostFileMutationQueues<T>(
	filePaths: readonly string[],
	fn: () => Promise<T>,
): Promise<T> {
	const keys = await Promise.all(
		filePaths.map((filePath) => realpathOrResolveAsync(filePath)),
	);
	return [...new Set(keys)]
		.sort(compareOrdinal)
		.reduceRight<() => Promise<T>>(
			(inner, key) => () => withHostFileMutationQueue(key, inner),
			fn,
		)();
}

/**
 * A hold on the queue that a pipeline takes at its first write and keeps
 * through its own after-reads, or undefined outside the pi host adapter, so a
 * writer there never yields for a queue that does not exist (the drain's
 * worker order depends on it): `acquire` resolves once the queue is entered
 * (idempotent), `release` lets the next queued mutation run (idempotent, and a
 * no-op when nothing was acquired). `enter` is `acquire` for a writer that may
 * outlive a bound (#3558): it enters at the writer's own write, after its
 * command resolution, so an install never holds pi's edits back. Before
 * `release`, the writer joins the hold and `release` waits for it to settle,
 * so its child cannot write over an edit queued behind the hold; after it, the
 * writer takes a queue entry of its own until it settles.
 */
export interface FileMutationHold {
	acquire(): Promise<void>;
	enter(writer: Promise<unknown>): Promise<void>;
	release(): void;
}

export function holdFileMutationQueue(
	filePath: string,
): FileMutationHold | undefined {
	if (!loadHostSdk) return undefined;
	let entered: Promise<void> | undefined;
	let releaseHeld: () => void = () => {};
	let released = false;
	const outliving: Promise<unknown>[] = [];
	const acquire = () => {
		entered ??= new Promise<void>((resolveEntered, rejectEntered) => {
			const held = new Promise<void>((resolveHeld) => {
				releaseHeld = resolveHeld;
			});
			withHostFileMutationQueue(filePath, () => {
				resolveEntered();
				return held;
			}).catch(rejectEntered);
		});
		return entered;
	};
	return {
		acquire,
		enter(writer) {
			if (!released) {
				outliving.push(writer);
				return acquire();
			}
			return new Promise<void>((resolveEntered, rejectEntered) => {
				withHostFileMutationQueue(filePath, () => {
					resolveEntered();
					return writer;
				}).catch(rejectEntered);
			});
		},
		release() {
			released = true;
			void Promise.allSettled(outliving).then(() => releaseHeld());
		},
	};
}
