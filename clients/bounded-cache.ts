// The bounded FIFO map and set live in `scripts/lib/bounded-cache.mjs` because
// bare-Node scripts (`scripts/check-pr-body.mjs` in the no-build PR-body lint)
// and the TypeScript runtime share ONE implementation (#2442). These typed
// subclasses keep `clients/bounded-cache.ts` the public class-declaration seam
// (and the LRU's two recency overrides beside them).
import {
	BoundedFifoMap as SharedBoundedFifoMap,
	BoundedSet as SharedBoundedSet,
} from "../scripts/lib/bounded-cache.mjs";

export class BoundedFifoMap<K, V> extends SharedBoundedFifoMap<K, V> {}

export class BoundedSet<T> extends SharedBoundedSet<T> {}

/**
 * Small insertion-ordered LRU used for process-lifetime memo tables. Same
 * bounded-`Map` surface as {@link BoundedFifoMap}; only `get` and `set` differ.
 */
export class BoundedLruCache<K, V> extends BoundedFifoMap<K, V> {
	/**
	 * Read and promote to most-recently-used. A stored `undefined` value is NOT
	 * promoted (see `clients/bounded-cache.ts` history, #2442).
	 */
	override get(key: K): V | undefined {
		const value = this.entries.get(key);
		if (value !== undefined) {
			this.entries.delete(key);
			this.entries.set(key, value);
		}
		return value;
	}

	/** Insert or update `key`, moving it to the most-recently-used position. */
	override set(key: K, value: V): Array<[K, V]> {
		this.entries.delete(key);
		return super.set(key, value);
	}
}
