import { pathToFileURL } from "node:url";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	WATCH_BIRTH_MARGIN_MS,
	WATCH_DEBOUNCE_MS,
	readWatchMatchers,
	WatchedFilesQueue,
	watchedChangesFor,
	watchedTypeForOpen,
	type WatchedFileChange,
} from "../../../clients/lsp/watch-queue.js";

/**
 * #271 — per-client debounced `workspace/didChangeWatchedFiles` batching.
 */
describe("WatchedFilesQueue (#271)", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("coalesces a burst into ONE flush, last-type-wins, insertion order", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));

		// (uriA,Changed), (uriA,Changed), (uriB,Created)
		q.enqueue("file:///a", 2);
		q.enqueue("file:///a", 2);
		q.enqueue("file:///b", 1);

		expect(flushes).toHaveLength(0); // nothing sent before the window
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS);

		expect(flushes).toEqual([
			[
				{ uri: "file:///a", type: 2 },
				{ uri: "file:///b", type: 1 },
			],
		]);
	});

	it("last enqueue wins when a URI's type changes within the window", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));
		q.enqueue("file:///a", 2); // Changed
		q.enqueue("file:///a", 3); // …then Deleted
		q.enqueue("file:///b", 3); // Deleted
		q.enqueue("file:///b", 1); // …then re-Created
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS);
		expect(flushes).toEqual([
			[
				{ uri: "file:///a", type: 3 },
				{ uri: "file:///b", type: 1 },
			],
		]);
	});

	// #4320 recurrence: last-wins turned Created into Changed when a file was
	// opened (Created) and reported Changed again inside one 100 ms window, and
	// Pyrefly keeps a failed `import new_module` lookup until it hears Created.
	it("never downgrades Created to Changed inside one window (#4320)", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));
		q.enqueue("file:///new", 1); // Created
		q.enqueue("file:///new", 2); // …then Changed
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS);
		expect(flushes).toEqual([[{ uri: "file:///new", type: 1 }]]);
	});

	it("keeps Changed then Created as Created (#4320)", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));
		q.enqueue("file:///new", 2);
		q.enqueue("file:///new", 1);
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS);
		expect(flushes).toEqual([[{ uri: "file:///new", type: 1 }]]);
	});

	it("reports a Created that is deleted in the same window as Deleted (#4320)", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));
		q.enqueue("file:///gone", 1);
		q.enqueue("file:///gone", 3);
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS);
		expect(flushes).toEqual([[{ uri: "file:///gone", type: 3 }]]);
	});

	// #4320 r2: the creation marker is the moment the server is TOLD (a batch
	// carrying a Created is sent). Round 1 also marked at queue time, before the
	// server knew, which a batch that sends Created up front no longer needs.
	it("signals onCreated after a batch carrying a Created is sent, only then (#4320)", () => {
		const calls: string[] = [];
		const q = new WatchedFilesQueue(
			() => calls.push("flush"),
			WATCH_DEBOUNCE_MS,
			() => calls.push("created"),
		);
		q.enqueue("file:///existing", 2);
		q.enqueue("file:///new", 1);
		expect(calls).toEqual([]);
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS);
		expect(calls).toEqual(["flush", "created"]);

		calls.length = 0;
		q.enqueue("file:///only-changed", 2);
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS);
		expect(calls).toEqual(["flush"]);
	});

	// #4346: the cache refuses an entry only for a created path in its
	// dependency scope, so the paths must reach the record, and a Changed in
	// the same batch must not count as created.
	it("hands onCreated the created URIs only (#4346)", () => {
		const created: Array<readonly string[]> = [];
		const q = new WatchedFilesQueue(
			() => {},
			WATCH_DEBOUNCE_MS,
			(uris) => created.push(uris),
		);
		q.enqueue("file:///edited", 2);
		q.enqueue("file:///new-a", 1);
		q.enqueue("file:///new-b", 1);
		q.enqueue("file:///gone", 3);
		q.flush();
		expect(created).toEqual([["file:///new-a", "file:///new-b"]]);
	});

	// #4320 r2 (F1): an importer read before the 100 ms window closed was
	// answered by a server that had not yet heard Created for its module.
	it("sends at once when a Created is waiting, and leaves edits to coalesce (#4320)", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));
		q.enqueue("file:///edited", 2);
		q.flushIfCreated();
		expect(flushes).toEqual([]);
		q.enqueue("file:///new", 1);
		q.flushIfCreated();
		expect(flushes).toEqual([
			[
				{ uri: "file:///edited", type: 2 },
				{ uri: "file:///new", type: 1 },
			],
		]);
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS);
		expect(flushes).toHaveLength(1);
	});

	it("flushes once after the window with no further enqueues", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));
		q.enqueue("file:///a", 2);
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS * 5); // long idle
		expect(flushes).toHaveLength(1);
	});

	it("does not flush before the debounce window elapses", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));
		q.enqueue("file:///a", 2);
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS - 1);
		expect(flushes).toHaveLength(0);
	});

	it("re-arms for a second burst after a flush", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));
		q.enqueue("file:///a", 2);
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS);
		q.enqueue("file:///b", 1);
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS);
		expect(flushes).toEqual([
			[{ uri: "file:///a", type: 2 }],
			[{ uri: "file:///b", type: 1 }],
		]);
	});

	it("cancel() drops the timer + pending changes without emitting", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));
		q.enqueue("file:///a", 2);
		expect(q.size).toBe(1);
		q.cancel();
		expect(q.size).toBe(0);
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS * 5);
		expect(flushes).toHaveLength(0);
	});

	it("manual flush() emits immediately and empties the queue", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));
		q.enqueue("file:///a", 2);
		q.flush();
		expect(flushes).toEqual([[{ uri: "file:///a", type: 2 }]]);
		// the armed timer is cleared, so the window passing does not double-emit
		vi.advanceTimersByTime(WATCH_DEBOUNCE_MS);
		expect(flushes).toHaveLength(1);
	});

	it("flush() on an empty queue is a no-op", () => {
		const flushes: WatchedFileChange[][] = [];
		const q = new WatchedFilesQueue((c) => flushes.push(c));
		q.flush();
		expect(flushes).toHaveLength(0);
	});
});

/**
 * #4320: Created vs Changed for a path that exists on disk, from its path
 * birth. Created only for a path born after the client started (the server's
 * startup scan could not have read it); a long-existing file stays Changed so a
 * first open of a project's existing files does not announce a creation each.
 * An unknown birth (0, or ctime without statx) never reaches this function:
 * `pathBirthtimeMs` answers `undefined` and the client sends Changed.
 */
describe("watchedTypeForOpen (#4320)", () => {
	const started = 1_000_000;

	it("is Created for a file born after the client started", () => {
		expect(watchedTypeForOpen(started + 5_000, started)).toBe(1);
	});

	it("is Changed for a file born well before the client started", () => {
		expect(watchedTypeForOpen(started - 60_000, started)).toBe(2);
	});

	it("draws the line at the margin: Created at the edge, Changed one ms before it", () => {
		expect(watchedTypeForOpen(started - WATCH_BIRTH_MARGIN_MS, started)).toBe(
			1,
		);
		expect(
			watchedTypeForOpen(started - WATCH_BIRTH_MARGIN_MS - 1, started),
		).toBe(2);
	});

	it("stays Changed when the client has no start time", () => {
		expect(watchedTypeForOpen(started + 5_000, undefined)).toBe(2);
	});
});

/**
 * #5961: which changes a server's registered watchers cover. Recurrence: the
 * client never read the watchers, so gleam, which registers a gleam.toml glob,
 * got an event per source file and lost the clear after a fix.
 */
describe("watched-files glob filtering (#5961)", () => {
	const root = path.resolve("/work/.hidden-home/proj");
	const uri = (name: string): string =>
		pathToFileURL(path.join(root, name)).href;

	/** Names kept of `events`, for one registration holding `watchers`. */
	const kept = (
		watchers: unknown,
		events: Array<[string, number]>,
		unreadable: string[] = [],
	): string[] =>
		watchedChangesFor(
			events.map(([name, type]) => ({ uri: uri(name), type })),
			[
				{
					watchers: readWatchMatchers({ watchers }, (d) => unreadable.push(d)),
				},
			],
			root,
		).map((change) => decodeURIComponent(path.basename(change.uri)));

	it("reads a pattern against the absolute path or the workspace root", () => {
		const absolute = `${root.replaceAll("\\", "/")}/test/**/*.{gleam,erl}`;
		expect(
			kept(
				[{ globPattern: "src/*.gleam" }, { globPattern: absolute }],
				[
					["src/a.gleam", 2],
					["src/deep/b.gleam", 2],
					["test/x/c.erl", 2],
					["test/d.js", 2],
				],
			),
		).toEqual(["a.gleam", "c.erl"]);
	});

	it("reads a RelativePattern against its baseUri, string or WorkspaceFolder", () => {
		expect(
			kept(
				[
					{ globPattern: { baseUri: uri("src"), pattern: "*.gleam" } },
					{
						globPattern: {
							baseUri: { uri: uri("test"), name: "t" },
							pattern: "**/*.erl",
						},
					},
				],
				[
					["src/a.gleam", 2],
					["other/b.gleam", 2],
					["test/deep/c.erl", 2],
					["src/d.erl", 2],
				],
			),
		).toEqual(["a.gleam", "c.erl"]);
	});

	it("honours the kind bitmask, default 7", () => {
		const events: Array<[string, number]> = [];
		for (const ext of ["one", "two", "four", "all"]) {
			for (const type of [1, 2, 3]) events.push([`${ext}${type}.${ext}`, type]);
		}
		expect(
			kept(
				[
					{ globPattern: "**/*.one", kind: 1 },
					{ globPattern: "**/*.two", kind: 2 },
					{ globPattern: "**/*.four", kind: 4 },
					{ globPattern: "**/*.all" },
				],
				events,
			),
		).toEqual([
			"one1.one",
			"two2.two",
			"four3.four",
			"all1.all",
			"all2.all",
			"all3.all",
		]);
	});

	it("matches inside dot directories and ignores letter case", () => {
		expect(
			kept(
				[{ globPattern: "**/*.gleam" }],
				[
					[".cfg/a.gleam", 2],
					["B.GLEAM", 2],
				],
			),
		).toEqual(["a.gleam", "B.GLEAM"]);
	});

	it.each([
		["a leading !", "!keep.a", "!keep.a"],
		["a leading #", "#keep.a", "#keep.a"],
		["an extglob look-alike", "@(keep).a", "@(keep).a"],
		["backslash separators", "src\\keep.a", "src/keep.a"],
	])("reads %s as the LSP grammar does", (_name, globPattern, file) => {
		expect(kept([{ globPattern }], [[file, 2]])).toEqual([path.basename(file)]);
	});

	it.each([
		["a globPattern that is no string", [{ globPattern: 7 }]],
		["an empty pattern", [{ globPattern: "" }]],
		["a kind outside the bitmask", [{ globPattern: "**/x", kind: 8 }]],
		["a kind that is no number", [{ globPattern: "**/x", kind: "1" }]],
		[
			"a baseUri that is no file URI",
			[{ globPattern: { baseUri: "untitled:x", pattern: "*" } }],
		],
		["a pattern too long to compile", [{ globPattern: "a".repeat(70_000) }]],
		["no watchers array", undefined],
		["a null watcher", [null]],
	])("covers everything and reports %s", (_name, watchers) => {
		const unreadable: string[] = [];
		expect(kept(watchers, [["src/a.gleam", 2]], unreadable)).toEqual([
			"a.gleam",
		]);
		expect(unreadable).toHaveLength(1);
	});

	it("keeps every change when no registration has watchers", () => {
		const changes = [{ uri: uri("a.gleam"), type: 2 }];
		expect(watchedChangesFor(changes, [{}], root)).toEqual(changes);
	});

	it("keeps nothing for a registration with an empty watcher list", () => {
		expect(kept([], [["a.gleam", 2]])).toEqual([]);
	});
});
