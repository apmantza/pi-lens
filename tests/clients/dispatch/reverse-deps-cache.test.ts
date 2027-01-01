import { afterEach, describe, expect, it, vi } from "vitest";
import {
	_getReverseDepsIndexCacheKeysForTests,
	_seedReverseDepsIndexCacheForTests,
	clearReverseDepsIndexCache,
} from "../../../clients/dispatch/cascade-reverse-deps.js";

const index = {
	projectRoot: "/workspace",
	generatedAt: "now",
	imports: { "/workspace/a.ts": ["/workspace/b.ts"] },
	importedBy: { "/workspace/b.ts": ["/workspace/a.ts"] },
	source: "review-graph" as const,
};

afterEach(() => {
	clearReverseDepsIndexCache();
	vi.useRealTimers();
});

describe("reverse-dependency Tier-2 cache bounds (#1389)", () => {
	// Recurrence: an eviction order flipped in the move would drop the folder in
	// use and keep the stale ones.
	it("evicts the least recently used root past the warm cap", () => {
		vi.useFakeTimers();
		const roots = Array.from({ length: 9 }, (_, i) => "root-" + i);
		for (const root of roots) {
			vi.advanceTimersByTime(1);
			_seedReverseDepsIndexCacheForTests(root, index, 1);
		}
		expect(_getReverseDepsIndexCacheKeysForTests()).toEqual(roots.slice(1));
	});
});
