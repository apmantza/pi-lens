/**
 * #6109: the per-session evidence the retention default reads. A usage record
 * that proves its endpoint served the prompt from a prefix cache is
 * remembered for that provider/model pair, and `observedProviderCacheHit`
 * answers from it on later requests.
 *
 * Recurrence prevented (PR #6111 review): the evidence was keyed by the
 * display values capped at 200 characters while the request path asked with
 * the full `ctx.model.id`; only the last endpoint's hit was kept, so an
 * A, B, A switch turned retention off for A; and a provider that reports only
 * cache writes never counted.
 *
 * Does not prove: the request path's own read of `ctx.model` (the integration
 * cells in `tests/index-6109-retain-default-observed-cache.test.ts` do).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { observedProviderCacheHit } from "../../clients/cache-observability.js";
import {
	logCacheUsage,
	resetCachePrefixObservation,
} from "../support/cache-session-scopes.js";

const SESSION = "session-6109-evidence";
const PROVIDER = "ubuntu-local";

function usageMessage(
	model: string,
	usage: Record<string, unknown>,
	provider = PROVIDER,
) {
	return {
		role: "assistant",
		provider,
		model,
		usage: { input: 10, output: 5, ...usage },
		stopReason: "stop",
		timestamp: 0,
	};
}

function report(model: string, usage: Record<string, unknown>): void {
	logCacheUsage(usageMessage(model, usage), undefined, {
		sessionId: SESSION,
		turnIndex: 1,
	});
}

const hit = (model: string, provider = PROVIDER): boolean =>
	observedProviderCacheHit(SESSION, provider, model);

describe("#6109 provider cache evidence", () => {
	beforeEach(() => {
		resetCachePrefixObservation();
	});

	it("counts a cache read above zero, and not a read of zero beside a write", () => {
		report("model-a", { cacheRead: 0, cacheWrite: 900 });
		expect(hit("model-a")).toBe(false);
		report("model-a", { cacheRead: 300, cacheWrite: 0 });
		expect(hit("model-a")).toBe(true);
	});

	it("counts a cache write from a provider that reports no read field", () => {
		report("writes-only", { cacheWrite: 900 });
		expect(hit("writes-only")).toBe(true);
	});

	it("does not count a writes-only record whose write is zero", () => {
		report("writes-only", { cacheWrite: 0 });
		expect(hit("writes-only")).toBe(false);
	});

	it("does not count a malformed cache read as a hit", () => {
		report("malformed-read", { cacheRead: "300", cacheWrite: 900 });
		expect(hit("malformed-read")).toBe(false);
	});

	it("matches a model id longer than the logged display cap", () => {
		const longId = `qwen-${"x".repeat(240)}`;
		report(longId, { cacheRead: 300 });
		expect(hit(longId)).toBe(true);
		// The 200-character display prefix is a different model.
		expect(hit(longId.slice(0, 200))).toBe(false);
	});

	it("keys the evidence by provider and model", () => {
		report("model-a", { cacheRead: 300 });
		expect(hit("model-a", "another-provider")).toBe(false);
		expect(hit("model-b")).toBe(false);
	});

	it("keeps an earlier model's evidence after another model reports a hit", () => {
		report("model-a", { cacheRead: 300 });
		report("model-b", { cacheRead: 300 });
		expect(hit("model-a")).toBe(true);
		expect(hit("model-b")).toBe(true);
	});

	it("renews a middle endpoint before evicting the oldest past eight", () => {
		report("model-0", { cacheRead: 300 });
		for (let index = 1; index < 8; index++)
			report(`model-${index}`, { cacheRead: 300 });
		// Renew model-3, so model-0 remains the oldest.
		report("model-3", { cacheRead: 300 });
		report("model-8", { cacheRead: 300 });
		expect(hit("model-0")).toBe(false);
		expect(hit("model-3")).toBe(true);
		for (let index = 1; index <= 8; index++)
			expect(hit(`model-${index}`)).toBe(true);
	});
});
