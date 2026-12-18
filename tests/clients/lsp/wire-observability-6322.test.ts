/**
 * #6322: the JSON-RPC wire observer counts every message by method and
 * outcome, fails closed on an unrecognised outcome, and writes bounded
 * records (one first-seen per method, one summary at finish, never one per
 * message).
 */
import { describe, expect, it } from "vitest";
import {
	classifyWireOutcome,
	createWireObserver,
	MAX_PENDING_INBOUND_REQUESTS,
	MAX_PENDING_OUTBOUND_REQUESTS,
	MAX_WIRE_METHODS,
} from "../../../clients/lsp/wire-observability.js";
import type { LatencyEntry } from "../../../clients/latency-logger.js";

function records() {
	const entries: LatencyEntry[] = [];
	const observer = createWireObserver({
		serverId: "alpha",
		root: "/project",
		emit: (entry) => entries.push(entry),
	});
	return { entries, observer };
}

describe("LSP wire observer (#6322)", () => {
	it("records an unrecognised outcome as unknown, never dropping it", () => {
		expect(classifyWireOutcome("outbound", "request", "invented")).toBe(
			"unknown",
		);
		expect(classifyWireOutcome("inbound", "notification", undefined)).toBe(
			"unknown",
		);
		const { observer } = records();
		observer.recordOutcome(
			"outbound",
			"request",
			"textDocument/hover",
			"bogus",
		);
		expect(observer.summary().methods["textDocument/hover"]).toEqual({
			"outbound.request.unknown": 1,
		});
	});

	it("keeps records bounded over many messages: first-seen per method plus one summary", () => {
		const { entries, observer } = records();
		for (let i = 0; i < 200; i++) {
			observer.recordOutcome(
				"inbound",
				"request",
				"workspace/diagnostic/refresh",
				"handled",
			);
			observer.recordOutcome(
				"outbound",
				"request",
				"textDocument/diagnostic",
				"answered",
			);
		}
		observer.finish();
		observer.finish();
		const firstSeen = entries.filter(
			(e) => e.phase === "lsp_wire_method_first_seen",
		);
		const summaries = entries.filter((e) => e.phase === "lsp_wire_summary");
		expect(firstSeen).toHaveLength(2);
		expect(summaries).toHaveLength(1);
		expect(entries).toHaveLength(3);
		expect(summaries[0]?.metadata).toMatchObject({
			serverId: "alpha",
			total: 400,
		});
	});

	it("bounds the number of tracked methods with an overflow bucket", () => {
		const { entries, observer } = records();
		for (let i = 0; i < MAX_WIRE_METHODS + 10; i++) {
			observer.recordOutcome("inbound", "notification", `m/${i}`, "handled");
		}
		const methods = Object.keys(observer.summary().methods);
		expect(methods.length).toBe(MAX_WIRE_METHODS + 1);
		expect(methods).toContain("<overflow>");
		expect(
			entries.filter((e) => e.phase === "lsp_wire_method_first_seen"),
		).toHaveLength(MAX_WIRE_METHODS + 1);
	});

	it("deletes each terminal outbound settlement from the by-id map", async () => {
		const cases: Array<{
			id: string;
			method: string;
			settle: (
				observer: ReturnType<typeof createWireObserver>,
			) => Promise<void>;
			outcome: string;
		}> = [
			{
				id: "answered-1",
				method: "test/answered",
				settle: async (observer) => {
					observer.observeOutbound({
						jsonrpc: "2.0",
						id: "answered-1",
						method: "test/answered",
					} as never);
					const promise = Promise.resolve();
					observer.bindOutboundRequest("test/answered", promise);
					await promise;
				},
				outcome: "answered",
			},
			{
				id: "error-1",
				method: "test/error",
				settle: async (observer) => {
					observer.observeOutbound({
						jsonrpc: "2.0",
						id: "error-1",
						method: "test/error",
					} as never);
					const promise = Promise.reject(
						Object.assign(new Error("server failure"), { code: -32803 }),
					);
					observer.bindOutboundRequest("test/error", promise);
					await promise.catch(() => {});
				},
				outcome: "server-error",
			},
			{
				id: "cancelled-1",
				method: "test/cancelled",
				settle: async (observer) => {
					observer.observeOutbound({
						jsonrpc: "2.0",
						id: "cancelled-1",
						method: "test/cancelled",
					} as never);
					const promise = Promise.reject(
						Object.assign(new Error("cancelled"), { code: -32800 }),
					);
					observer.bindOutboundRequest("test/cancelled", promise);
					await promise.catch(() => {});
				},
				outcome: "cancelled",
			},
			{
				id: "unknown-1",
				method: "test/unknown",
				settle: async (observer) => {
					observer.observeOutbound({
						jsonrpc: "2.0",
						id: "unknown-1",
						method: "test/unknown",
					} as never);
					const promise = Promise.reject(new Error("opaque"));
					observer.bindOutboundRequest("test/unknown", promise);
					await promise.catch(() => {});
				},
				outcome: "unknown",
			},
		];
		for (const one of cases) {
			const { observer } = records();
			await one.settle(observer);
			await Promise.resolve();
			expect(
				observer.summary().methods[one.method]?.[
					`outbound.request.${one.outcome}`
				],
			).toBe(1);
			// A duplicate response for the id now falls to the unknown method bucket.
			observer.observeInbound({
				jsonrpc: "2.0",
				id: one.id,
				result: null,
			} as never);
			expect(
				observer.summary().methods["<unknown>"]?.["inbound.response.result"],
			).toBe(1);
		}
	});

	it("keeps a timed-out entry until its late answer, then deletes it and drops the zero key", async () => {
		const { observer } = records();
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: "late-1",
			method: "test/late",
		} as never);
		let resolve: (value: unknown) => void = () => {};
		const promise = new Promise((res) => {
			resolve = res;
		});
		observer.bindOutboundRequest("test/late", promise);
		observer.markOutboundRequest(promise, "timed-out");
		expect(observer.summary().methods["test/late"]).toEqual({
			"outbound.request.timed-out": 1,
		});
		observer.observeInbound({
			jsonrpc: "2.0",
			id: "late-1",
			result: null,
		} as never);
		expect(observer.summary().methods["test/late"]).toEqual({
			"inbound.response.result": 1,
			"outbound.request.late-answer-discarded": 1,
		});
		observer.observeInbound({
			jsonrpc: "2.0",
			id: "late-1",
			result: null,
		} as never);
		expect(
			observer.summary().methods["<unknown>"]?.["inbound.response.result"],
		).toBe(1);
		resolve(null);
		await promise;
	});

	it("bounds outboundById with one counted overflow record and a FIFO eviction", async () => {
		const { entries, observer } = records();
		const pending: Array<Promise<unknown>> = [];
		const settlePending: Array<() => void> = [];
		for (let i = 0; i < MAX_PENDING_OUTBOUND_REQUESTS + 5; i++) {
			const id = `out-${i}`;
			observer.observeOutbound({
				jsonrpc: "2.0",
				id,
				method: "test/out",
			} as never);
			const promise = new Promise((resolve) => {
				settlePending.push(() => resolve(null));
			});
			pending.push(promise);
			observer.bindOutboundRequest("test/out", promise);
		}
		const overflows = entries.filter(
			(e) => e.phase === "lsp_wire_pending_overflow",
		);
		expect(overflows).toHaveLength(1);
		expect(overflows[0]?.metadata).toMatchObject({
			serverId: "alpha",
			map: "outbound",
			cap: MAX_PENDING_OUTBOUND_REQUESTS,
		});
		// The oldest entry was evicted, so its response no longer settles test/out.
		observer.observeInbound({
			jsonrpc: "2.0",
			id: "out-0",
			result: null,
		} as never);
		expect(
			observer.summary().methods["<unknown>"]?.["inbound.response.result"],
		).toBe(1);
		expect(
			observer.summary().methods["test/out"]?.[
				"outbound.request.late-answer-discarded"
			],
		).toBeUndefined();
		expect(pending).toHaveLength(MAX_PENDING_OUTBOUND_REQUESTS + 5);
	});

	it("bounds inboundRequests with one counted overflow record and a FIFO eviction", () => {
		const { entries, observer } = records();
		for (let i = 0; i < MAX_PENDING_INBOUND_REQUESTS + 10; i++) {
			observer.observeInbound({
				jsonrpc: "2.0",
				id: `in-${i}`,
				method: "test/in",
			} as never);
		}
		const overflows = entries.filter(
			(e) => e.phase === "lsp_wire_pending_overflow",
		);
		expect(overflows).toHaveLength(1);
		expect(overflows[0]?.metadata).toMatchObject({
			serverId: "alpha",
			map: "inbound",
			cap: MAX_PENDING_INBOUND_REQUESTS,
		});
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: "in-0",
			result: null,
		} as never);
		expect(
			observer.summary().methods["<unknown>"]?.["outbound.response.result"],
		).toBe(1);
		expect(observer.summary().methods["test/in"]).toBeUndefined();
	});
});
