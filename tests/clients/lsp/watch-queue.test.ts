import { pathToFileURL } from "node:url";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeMapKey, toPosix } from "../../../clients/path-utils.js";
import {
	FILE_CHANGED,
	FILE_CREATED,
	serverCouldAlreadySee,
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
 * #5961: which changes a server is sent. Recurrence: the client never read the
 * registered watchers, so gleam got an event per source file; a first filter
 * that matched full paths then dropped events under roots it could not spell,
 * and a deleted module read clean (#6476 review).
 */
describe("watched-files own-notice filtering (#5961)", () => {
	const uri = (name: string): string =>
		pathToFileURL(path.resolve("/work/proj", name)).href;

	/** Whether this client's own sent notice for `name` goes to the server. */
	const sent = (
		watchers: unknown,
		name: string,
		unreadable: string[] = [],
	): boolean =>
		watchedChangesFor(
			[{ uri: uri(name), type: 2, held: true }],
			[
				{
					watchers: readWatchMatchers({ watchers }, (d) => unreadable.push(d)),
				},
			],
		).length === 1;

	it.each([
		["a plain name", "**/gleam.toml", "gleam.toml", true],
		["another name", "**/gleam.toml", "src/a.gleam", false],
		["a brace group", "**/*.{yml,yaml}", ".cfg/a.yaml", true],
		["a brace group miss", "**/*.{yml,yaml}", "a.json", false],
		["a root spelled with brackets", "/w/p[1]/**/*.rs", "a.rs", true],
		["another root", "/elsewhere/**/*.rs", "a.rs", true],
		["letter case", "**/*.gleam", "B.GLEAM", true],
		["a dot file", "**/*", ".env", true],
		["a trailing **", "src/**", "a.rs", true],
		["a literal directory path", "/h/.config/rust-analyzer", "a.rs", false],
	])("judges %s by file name", (_case, globPattern, name, expected) => {
		const unreadable: string[] = [];
		expect(sent([{ globPattern }], name, unreadable)).toBe(expected);
		expect(unreadable).toEqual([]);
	});

	it("reads only the pattern of a RelativePattern, and ignores kind", () => {
		const globPattern = { baseUri: "file://%zz", pattern: "*.gleam" };
		expect(sent([{ globPattern, kind: 1 }], "a.gleam")).toBe(true);
		expect(sent([{ globPattern, kind: 1.5 }], "a.erl")).toBe(false);
	});

	it.each([
		["a globPattern that is no string", [{ globPattern: 7 }]],
		["an empty pattern", [{ globPattern: "" }]],
		["a trailing slash", [{ globPattern: "src/" }]],
		["a single-alternative group", [{ globPattern: "**/*.{rs}" }]],
		["an unbalanced group", [{ globPattern: "**/*.{rs,toml" }]],
		["a group left open above the name", [{ globPattern: "{a/x.toml" }]],
		["a class left open above the name", [{ globPattern: "[a/x.toml" }]],
		["a slash inside a group", [{ globPattern: "**/{a/b,c.toml}" }]],
		["a reversed range", [{ globPattern: "**/*.[z-a]" }]],
		["a character class", [{ globPattern: "**/[Cc]argo.toml" }]],
		["two groups", [{ globPattern: "{a,b}.{c,d}" }]],
		["a nested group", [{ globPattern: "{a,{b,c}}" }]],
		["backslash separators", [{ globPattern: "src\\keep.toml" }]],
		["a pattern too long to compile", [{ globPattern: "a".repeat(70_000) }]],
		["no watchers array", undefined],
		["a null watcher", [null]],
	])("counts %s as covering and reports it", (_case, watchers) => {
		const unreadable: string[] = [];
		expect(sent(watchers, "src/a.rs", unreadable)).toBe(true);
		expect(unreadable).toHaveLength(1);
	});

	// #6637: a registration keeps the folder it is rooted at, so the declaration
	// walk can tell a watched excluded folder from one a plain `**/*` matched.
	describe("the folder a registration is rooted at (#6637)", () => {
		const roots = (
			watchers: unknown,
			baseRoot?: string,
		): Array<string | undefined> =>
			readWatchMatchers({ watchers }, () => {}, baseRoot).map(
				(matcher) => matcher.root,
			);
		const base = path.resolve("work", "proj");
		const vendor = path.join(base, "vendor");
		const elsewhere = path.resolve("work", "elsewhere");
		const posixBase = toPosix(base);
		const posixVendor = toPosix(vendor);

		it.each([
			[
				"an absolute glob below an excluded name",
				[{ globPattern: `${posixVendor}/**/*.rs` }],
				undefined,
				vendor,
			],
			[
				"an absolute glob whose first directory segment is a wildcard",
				[{ globPattern: `${posixBase}/**/Cargo.{toml,lock}` }],
				undefined,
				base,
			],
			[
				"a RelativePattern baseUri folder",
				[
					{
						globPattern: {
							baseUri: pathToFileURL(vendor).href,
							pattern: "**/*.rs",
						},
					},
				],
				elsewhere,
				vendor,
			],
			[
				"a WorkspaceFolder baseUri with a relative prefix",
				[
					{
						globPattern: {
							baseUri: { uri: pathToFileURL(base).href, name: "p" },
							pattern: "vendor/**/*.rs",
						},
					},
				],
				undefined,
				vendor,
			],
			[
				"a relative prefix under the client root",
				[{ globPattern: "vendor/**/*.rs" }],
				base,
				vendor,
			],
			[
				"a plain glob rooted at the client root",
				[{ globPattern: "**/*.rs" }],
				base,
				base,
			],
		])("keeps the root of %s", (_name, watchers, baseRoot, expected) => {
			expect(roots(watchers, baseRoot)).toEqual([normalizeMapKey(expected)]);
		});

		it.each([
			[
				"a literal absolute file path",
				[{ globPattern: `${posixBase}/Cargo.toml` }],
			],
			[
				"a user-config literal outside the project",
				[{ globPattern: "/home/u/.config/rust-analyzer" }],
			],
			[
				"a malformed baseUri",
				[{ globPattern: { baseUri: "file://%zz", pattern: "*.gleam" } }],
			],
			["an unreadable watcher", [{ globPattern: "a".repeat(70_000) }]],
		])("leaves no folder root for %s", (_name, watchers) => {
			expect(roots(watchers)).toEqual([undefined]);
		});

		it("reads a Windows-shaped absolute glob with win32 rules on every host", () => {
			expect(roots([{ globPattern: "C:/repo/vendor/**/*.rs" }])).toEqual([
				normalizeMapKey("C:/repo/vendor"),
			]);
		});
	});

	it("sends an own notice whose URI names no file path", () => {
		const changes = [{ uri: "untitled:a.rs", type: 2, held: true }];
		expect(watchedChangesFor(changes, [{ watchers: [] }])).toEqual([
			{ uri: "untitled:a.rs", type: 2 },
		]);
	});

	it("holds only a marked own notice, never a Deleted, and only from a server that registered", () => {
		const changes = [
			{ uri: uri("new.rs"), type: 1, held: true },
			{ uri: uri("own.rs"), type: 2, held: true },
			{ uri: uri("disk.rs"), type: 2 },
			{ uri: uri("gone.rs"), type: 3, held: true },
		];
		const names = (list: ReadonlyArray<{ uri: string }>) =>
			list.map((c) => c.uri.slice(c.uri.lastIndexOf("/") + 1));
		expect(names(watchedChangesFor(changes, [{ watchers: [] }]))).toEqual([
			"disk.rs",
			"gone.rs",
		]);
		expect(watchedChangesFor(changes, [{}])).toHaveLength(4);
	});

	/** The `held` marks of one flush after `steps` ran on a queue. */
	const held = (steps: (q: WatchedFilesQueue) => void): boolean[] => {
		let marks: boolean[] = [];
		const q = new WatchedFilesQueue((changes) => {
			marks = changes.map((c) => c.held === true);
		});
		steps(q);
		q.flush();
		return marks;
	};

	it.each<[string, (q: WatchedFilesQueue) => void, boolean]>([
		["an own notice whose send left", (q) => q.enqueue("u", 2, true), true],
		["an own notice whose send did not", (q) => q.enqueue("u", 2, true), false],
		[
			"another event merged after",
			(q) => {
				q.enqueue("u", 2, true);
				q.enqueue("u", 2);
			},
			false,
		],
		[
			"another event merged before",
			(q) => {
				q.enqueue("u", 3);
				q.enqueue("u", 2, true);
			},
			false,
		],
	])("marks %s", (name, steps, expected) => {
		expect(
			held((q) => {
				steps(q);
				if (name !== "an own notice whose send did not") q.markSent("u");
			}),
		).toEqual([expected]);
	});

	it("releases a held notice", () => {
		expect(
			held((q) => {
				q.enqueue("u", 2, true);
				q.markSent("u");
				q.release("u");
			}),
		).toEqual([false]);
	});
});

// #5961 recurrence: the fixture and a fresh checkout write files just before
// the server starts, so the first-open notice read Created, escaped the hold,
// and gleam swallowed the next clearing publish.
describe("serverCouldAlreadySee (#5961)", () => {
	const START = 1_000_000;
	it.each([
		["a Changed file", FILE_CHANGED, undefined, true],
		["a Created born 50 ms before the start", FILE_CREATED, START - 50, true],
		["a Created born inside the stamp grain", FILE_CREATED, START - 10, false],
		["a Created born after the start", FILE_CREATED, START + 1, false],
		["a Created with no birth time", FILE_CREATED, undefined, false],
	])("%s", (_name, type, birth, expected) => {
		expect(serverCouldAlreadySee(type, birth, START)).toBe(expected);
	});
});
