// Type declarations for bounded-cache.mjs, the shared implementation imported
// by clients/bounded-cache.ts (the typed public path) and scripts/
// check-pr-body.mjs (bare Node, no build). Same pattern as
// scripts/lib/skills-predicate.d.mts.

export declare class BoundedFifoMap<K, V> {
	protected readonly entries: Map<K, V>;
	protected maxEntries: number;
	constructor(maxEntries: number);
	get(key: K): V | undefined;
	has(key: K): boolean;
	set(key: K, value: V): Array<[K, V]>;
	setMaxEntries(maxEntries: number): Array<[K, V]>;
	getMaxEntries(): number;
	protected evictOverflow(): Array<[K, V]>;
	delete(key: K): boolean;
	clear(): void;
	get size(): number;
	keys(): IterableIterator<K>;
	values(): IterableIterator<V>;
	entriesArray(): Array<[K, V]>;
	[Symbol.iterator](): IterableIterator<[K, V]>;
}

export declare class BoundedSet<T> {
	constructor(maxEntries: number);
	has(value: T): boolean;
	add(value: T): T[];
	setMaxEntries(maxEntries: number): T[];
	getMaxEntries(): number;
	delete(value: T): boolean;
	clear(): void;
	get size(): number;
	values(): IterableIterator<T>;
	[Symbol.iterator](): IterableIterator<T>;
}
