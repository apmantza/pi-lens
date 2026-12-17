/**
 * Small insertion-ordered FIFO map used for process-lifetime memo tables
 * whose eviction order must not be perturbed by reads: `get` never
 * re-inserts, and `set` never reorders an already-present key — it behaves
 * exactly like native `Map#set` on an existing key. A caller that wants a
 * WRITE (not a read) to refresh recency does its own `delete` + `set` around
 * this map, exactly as it would against a raw `Map` (#2442).
 *
 * The LRU sibling (`BoundedLruCache`) overrides only `get`/`set` on the typed
 * wrapper in `clients/bounded-cache.ts`; eviction, capacity and the whole
 * `Map`-ish surface live here once (#2442).
 *
 * The implementation lives in `scripts/lib/` so bare-Node scripts
 * (`scripts/check-pr-body.mjs`, run with no build) and the TypeScript runtime
 * share ONE implementation; `clients/bounded-cache.ts` is the typed public
 * import path.
 */
export class BoundedFifoMap {
	constructor(maxEntries) {
		this.entries = new Map();
		this.maxEntries = maxEntries;
	}

	get(key) {
		return this.entries.get(key);
	}

	has(key) {
		return this.entries.has(key);
	}

	/**
	 * Insert or update `key` without reordering. Evicts the oldest
	 * (insertion-order) entries once the map exceeds capacity.
	 *
	 * Returns the evicted `[key, value]` pairs, oldest first — callers with
	 * eviction-side bookkeeping use the return value instead of hand-rolling
	 * `keys().next().value` (#2442). The VALUE is returned, not just the key,
	 * because the eviction-coupled sites need it: `tree-sitter-cache.ts` has to
	 * retire the dropped entry's WASM-heap tree (#417/#890) and
	 * `tree-sitter-client.ts` has to `delete()` the dropped compiled query.
	 * Handing back only the key would force those sites to read the value out
	 * of the map before eviction — i.e. to hand-roll the block this class
	 * exists to delete.
	 */
	set(key, value) {
		this.entries.set(key, value);
		return this.evictOverflow();
	}

	/**
	 * Change the capacity ceiling, evicting down to it immediately when it
	 * shrinks. Returns the evicted `[key, value]` pairs, oldest first, on the
	 * same contract as {@link set} — a caller with a DYNAMIC cap (an env-read
	 * ceiling, `TreeCache.setMaxSize`) needs the shrink to free the same
	 * resources an ordinary overflow frees.
	 */
	setMaxEntries(maxEntries) {
		this.maxEntries = maxEntries;
		return this.evictOverflow();
	}

	/** Current capacity ceiling. */
	getMaxEntries() {
		return this.maxEntries;
	}

	/** Drop oldest-first until within capacity. The one eviction block. */
	evictOverflow() {
		const evicted = [];
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.entries().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest[0]);
			evicted.push(oldest);
		}
		return evicted;
	}

	delete(key) {
		return this.entries.delete(key);
	}
	clear() {
		this.entries.clear();
	}
	get size() {
		return this.entries.size;
	}
	keys() {
		return this.entries.keys();
	}
	values() {
		return this.entries.values();
	}
	entriesArray() {
		return [...this.entries.entries()];
	}
	[Symbol.iterator]() {
		return this.entries[Symbol.iterator]();
	}
}

/**
 * Small insertion-ordered FIFO SET used for process-lifetime membership-only
 * caps — "is this key known", with no associated value.
 *
 * A thin wrapper over `BoundedFifoMap<T, true>` (#2460 review T1): eviction,
 * capacity and the whole Map-ish surface already live in `BoundedFifoMap`
 * exactly once, and this class's earlier standalone `Set`-backed
 * implementation was a byte-for-byte copy of that eviction block one layer
 * down — the exact duplication `BoundedFifoMap`'s own header describes
 * `BoundedLruCache` existing to delete (#2442). The `true` dummy value never
 * escapes this wrapper: it is not a cost paid by call sites, only by this
 * file, so the earlier objection to building membership on top of the K,V
 * map (#2460's first review, about `clients/observed-mutation.ts`'s
 * `handled` set) does not apply here — that objection was about a caller
 * storing a dummy value itself, not about a wrapper hiding one.
 *
 * Same eviction contract as {@link BoundedFifoMap}: `add` never reorders an
 * already-present member (matches native `Set#add`), and both `add` and
 * {@link setMaxEntries} return the evicted values, oldest first, so a call
 * site with an eviction side effect (naming the dropped identity in a bounded
 * telemetry record) consumes the return value instead of hand-rolling
 * `values().next().value` or a `for (... of set) { …; break }` walk (#2442).
 */
export class BoundedSet {
	constructor(maxEntries) {
		this.entries = new BoundedFifoMap(maxEntries);
	}

	has(value) {
		return this.entries.has(value);
	}

	/**
	 * Insert `value` without reordering an already-present member. Evicts the
	 * oldest (insertion-order) members once the set exceeds capacity.
	 *
	 * Returns the evicted values, oldest first — see the class doc for why a
	 * call site consumes this instead of hand-rolling the drop.
	 */
	add(value) {
		return this.entries.set(value, true).map(([evicted]) => evicted);
	}

	/**
	 * Change the capacity ceiling, evicting down to it immediately when it
	 * shrinks. Returns the evicted values, oldest first, on the same contract
	 * as {@link add}.
	 */
	setMaxEntries(maxEntries) {
		return this.entries.setMaxEntries(maxEntries).map(([evicted]) => evicted);
	}

	/** Current capacity ceiling. */
	getMaxEntries() {
		return this.entries.getMaxEntries();
	}

	delete(value) {
		return this.entries.delete(value);
	}
	clear() {
		this.entries.clear();
	}
	get size() {
		return this.entries.size;
	}
	values() {
		return this.entries.keys();
	}
	[Symbol.iterator]() {
		return this.entries.keys();
	}
}
