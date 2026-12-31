/**
 * #6322: the JSON-RPC wire observer counts every message by method and
 * outcome, fails closed on an unrecognised outcome, and writes bounded
 * records (one first-seen per method, one summary at finish, never one per
 * message).
 */
import { afterEach, describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	applyDynamicCapabilities,
	clientWaitForDiagnostics,
	navRequest,
} from "../../../clients/lsp/client.js";
import {
	classifyWireOutcome,
	createWireObserver,
	MAX_PENDING_INBOUND_REQUESTS,
	MAX_PENDING_OUTBOUND_REQUESTS,
	MAX_WIRE_METHODS,
	observeConnection,
	observeMessageWriter,
	wireSummaryFor,
} from "../../../clients/lsp/wire-observability.js";
import type { LatencyEntry } from "../../../clients/latency-logger.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { createMockState } from "./mock-client-state.js";
import { openDocumentRecords } from "../../support/lsp-open-documents.js";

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
		expect(observer.summary().methods["test/in"]).toEqual({
			"inbound.request.unknown": 10,
		});
	});

	it("counts evicted inbound requests as unknown instead of dropping them", () => {
		const { observer } = records();
		for (let i = 0; i < MAX_PENDING_INBOUND_REQUESTS + 1; i++) {
			observer.observeInbound({
				jsonrpc: "2.0",
				id: `pending-${i}`,
				method: "workspace/applyEdit",
			} as never);
		}
		observer.finish();
		const summary = observer.summary();
		expect(summary.total).toBe(MAX_PENDING_INBOUND_REQUESTS + 1);
		expect(summary.methods["workspace/applyEdit"]).toEqual({
			"inbound.request.unknown": MAX_PENDING_INBOUND_REQUESTS + 1,
		});
	});

	it("counts evicted outbound requests as unknown instead of dropping them", () => {
		const { observer } = records();
		for (let i = 0; i < MAX_PENDING_OUTBOUND_REQUESTS + 1; i++) {
			observer.observeOutbound({
				jsonrpc: "2.0",
				id: `pending-out-${i}`,
				method: "test/out",
			} as never);
		}
		observer.finish();
		const summary = observer.summary();
		expect(summary.total).toBe(MAX_PENDING_OUTBOUND_REQUESTS + 1);
		expect(summary.methods["test/out"]).toEqual({
			"outbound.request.unknown": MAX_PENDING_OUTBOUND_REQUESTS + 1,
		});
	});

	it("keeps a method named __proto__ as an own summary key", () => {
		const { entries, observer } = records();
		observer.observeInbound({
			jsonrpc: "2.0",
			method: "__proto__",
		} as never);
		const methods = observer.summary().methods;
		expect(Object.getPrototypeOf(methods)).toBe(Object.prototype);
		expect(Object.hasOwn(methods, "__proto__")).toBe(true);
		expect(Object.keys(methods)).toEqual(["__proto__"]);
		expect(methods["__proto__"]).toEqual({
			"inbound.notification.unknown-method": 1,
		});
		expect(JSON.stringify(methods)).toContain('"__proto__"');
		observer.finish();
		const summary = entries.find((entry) => entry.phase === "lsp_wire_summary");
		expect(summary).toBeDefined();
		if (!summary) throw new Error("missing lsp_wire_summary record");
		const summaryMethods = (
			summary.metadata as { methods: Record<string, unknown> }
		).methods;
		expect(Object.hasOwn(summaryMethods, "__proto__")).toBe(true);
	});

	it("keeps numeric and string request ids distinct in both pending maps", () => {
		const { observer } = records();
		observer.observeInbound({
			jsonrpc: "2.0",
			id: 1,
			method: "test/numeric-id",
		} as never);
		observer.observeInbound({
			jsonrpc: "2.0",
			id: "1",
			method: "test/string-id",
		} as never);
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: 1,
			method: "test/outbound-numeric",
		} as never);
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: "1",
			method: "test/outbound-string",
		} as never);
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: 1,
			result: null,
		} as never);
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: "1",
			result: null,
		} as never);
		observer.observeInbound({
			jsonrpc: "2.0",
			id: 1,
			result: null,
		} as never);
		observer.observeInbound({
			jsonrpc: "2.0",
			id: "1",
			result: null,
		} as never);
		const methods = observer.summary().methods;
		expect(methods["test/numeric-id"]).toEqual({
			"inbound.request.handled": 1,
			"outbound.response.result": 1,
		});
		expect(methods["test/string-id"]).toEqual({
			"inbound.request.handled": 1,
			"outbound.response.result": 1,
		});
		expect(methods["test/outbound-numeric"]).toEqual({
			"inbound.response.result": 1,
			"outbound.request.answered": 1,
		});
		expect(methods["test/outbound-string"]).toEqual({
			"inbound.response.result": 1,
			"outbound.request.answered": 1,
		});
		expect(methods["<unknown>"]).toBeUndefined();
	});

	it("bounds oversized method names before storing or logging them", () => {
		const { entries, observer } = records();
		const oversized = `m/${"x".repeat(100_000)}`;
		observer.observeInbound({
			jsonrpc: "2.0",
			id: "giant-1",
			method: oversized,
		} as never);
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: "giant-1",
			result: null,
		} as never);
		const methods = observer.summary().methods;
		const keys = Object.keys(methods);
		expect(keys).toHaveLength(1);
		const key = keys[0] ?? "";
		expect(key.length).toBeLessThanOrEqual(256);
		expect(key.endsWith("<truncated>")).toBe(true);
		expect(key.startsWith("m/")).toBe(true);
		expect(methods[key]).toEqual({
			"inbound.request.handled": 1,
			"outbound.response.result": 1,
		});
		const firstSeen = entries.filter(
			(entry) => entry.phase === "lsp_wire_method_first_seen",
		);
		expect(firstSeen).toHaveLength(1);
		const firstSeenRecord = firstSeen[0];
		if (!firstSeenRecord) throw new Error("missing first-seen record");
		expect((firstSeenRecord.metadata as { method: string }).method).toBe(key);
	});
});

interface PendingMapView {
	entriesArray(): Array<[string, unknown]>;
}

function pendingKeys(
	observer: ReturnType<typeof createWireObserver>,
	field: "inboundRequests" | "outboundById",
): string[] {
	const map = (
		observer as unknown as Record<string, PendingMapView | undefined>
	)[field];
	return map?.entriesArray().map(([key]) => key) ?? [];
}

function openWrappedConnection() {
	const { observer } = records();
	let lastId = 1;
	let resolveRequest: ((value: unknown) => void) | undefined;
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const writer = observeMessageWriter(
		{ write: () => Promise.resolve() } as never,
		observer,
	);
	const rawConnection = {
		sendRequest(method: string, params: unknown) {
			const id = lastId++;
			void writer.write({
				jsonrpc: "2.0",
				id,
				method,
				params,
			} as never);
			return new Promise((resolve) => {
				resolveRequest = resolve;
			});
		},
		onNotification(type: string, handler: (...args: unknown[]) => unknown) {
			handlers.set(type, handler);
			return { dispose() {} };
		},
	};
	const connection = observeConnection(rawConnection as never, observer);
	return {
		connection,
		observer,
		handlers,
		writer,
		settlePending() {
			const id = lastId - 1;
			observer.observeInbound({
				jsonrpc: "2.0",
				id,
				result: { ok: true },
			} as never);
			resolveRequest?.(null);
		},
	};
}

describe("LSP wire observer value normalization (#6325 F12/F13)", () => {
	const LONG_METHOD = `m/${"x".repeat(255)}`;
	const LONG_NOTIFICATION = `n/${"y".repeat(255)}`;
	const LONG_REQUEST = `r/${"z".repeat(255)}`;

	it("keeps a 257-char outbound request method in one bounded bucket", async () => {
		const { connection, observer, settlePending } = openWrappedConnection();
		const pending = connection.sendRequest(LONG_METHOD, {});
		settlePending();
		await pending;
		await Promise.resolve();
		observer.finish();
		const summary = observer.summary();
		const keys = Object.keys(summary.methods);
		expect(keys).toHaveLength(1);
		const key = keys[0] ?? "";
		expect(key.length).toBeLessThanOrEqual(256);
		expect(key.endsWith("<truncated>")).toBe(true);
		expect(summary.total).toBe(2);
		expect(summary.methods[key]).toEqual({
			"inbound.response.result": 1,
			"outbound.request.answered": 1,
		});
	});

	it("keeps a 257-char inbound notification method in one bounded bucket", () => {
		const { connection, observer, handlers } = openWrappedConnection();
		connection.onNotification(LONG_NOTIFICATION, () => {});
		observer.observeInbound({
			jsonrpc: "2.0",
			method: LONG_NOTIFICATION,
		} as never);
		handlers.get(LONG_NOTIFICATION)?.({});
		observer.finish();
		const summary = observer.summary();
		const keys = Object.keys(summary.methods);
		expect(keys).toHaveLength(1);
		const key = keys[0] ?? "";
		expect(key.length).toBeLessThanOrEqual(256);
		expect(key.endsWith("<truncated>")).toBe(true);
		expect(summary.total).toBe(1);
		expect(summary.methods[key]).toEqual({
			"inbound.notification.handled": 1,
		});
	});

	it("keeps a 257-char inbound request method in one bounded bucket", () => {
		const { observer } = records();
		observer.observeInbound({
			jsonrpc: "2.0",
			id: "long-in",
			method: LONG_REQUEST,
		} as never);
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: "long-in",
			result: null,
		} as never);
		observer.finish();
		const summary = observer.summary();
		const keys = Object.keys(summary.methods);
		expect(keys).toHaveLength(1);
		const key = keys[0] ?? "";
		expect(key.length).toBeLessThanOrEqual(256);
		expect(key.endsWith("<truncated>")).toBe(true);
		expect(summary.total).toBe(2);
		expect(summary.methods[key]).toEqual({
			"outbound.response.result": 1,
			"inbound.request.handled": 1,
		});
	});

	it("keeps a 257-char outbound notification method in one bounded bucket", async () => {
		const { writer, observer } = openWrappedConnection();
		await writer.write({
			jsonrpc: "2.0",
			method: LONG_NOTIFICATION,
			params: {},
		} as never);
		await Promise.resolve();
		observer.finish();
		const summary = observer.summary();
		const keys = Object.keys(summary.methods);
		expect(keys).toHaveLength(1);
		const key = keys[0] ?? "";
		expect(key.length).toBeLessThanOrEqual(256);
		expect(key.endsWith("<truncated>")).toBe(true);
		expect(summary.total).toBe(1);
		expect(summary.methods[key]).toEqual({
			"outbound.notification.sent": 1,
		});
	});

	it("normalizes method names at recordOutcome and outbound notification settlement", () => {
		const { observer } = records();
		observer.recordOutcome("inbound", "notification", LONG_METHOD, "handled");
		observer.observeOutboundNotificationSettled(LONG_METHOD, true);
		const summary = observer.summary();
		const keys = Object.keys(summary.methods);
		expect(keys).toHaveLength(1);
		const key = keys[0] ?? "";
		expect(key.length).toBeLessThanOrEqual(256);
		expect(key.endsWith("<truncated>")).toBe(true);
		expect(summary.total).toBe(2);
		expect(summary.methods[key]).toEqual({
			"inbound.notification.handled": 1,
			"outbound.notification.sent": 1,
		});
	});

	it("bounds long string request ids in both pending maps and still correlates them", () => {
		const { observer } = records();
		const longInboundId = `id-${"a".repeat(200_000)}`;
		observer.observeInbound({
			jsonrpc: "2.0",
			id: longInboundId,
			method: "test/long-inbound",
		} as never);
		const inboundKeys = pendingKeys(observer, "inboundRequests");
		expect(inboundKeys).toHaveLength(1);
		expect(inboundKeys[0]?.length).toBeLessThanOrEqual(256);
		expect(inboundKeys[0]?.endsWith("<truncated>")).toBe(true);
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: longInboundId,
			result: null,
		} as never);
		expect(observer.summary().methods["test/long-inbound"]).toEqual({
			"inbound.request.handled": 1,
			"outbound.response.result": 1,
		});

		const longOutboundId = `out-${"b".repeat(200_000)}`;
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: longOutboundId,
			method: "test/long-outbound",
		} as never);
		const outboundKeys = pendingKeys(observer, "outboundById");
		expect(outboundKeys).toHaveLength(1);
		expect(outboundKeys[0]?.length).toBeLessThanOrEqual(256);
		expect(outboundKeys[0]?.endsWith("<truncated>")).toBe(true);
		observer.observeInbound({
			jsonrpc: "2.0",
			id: longOutboundId,
			result: null,
		} as never);
		expect(observer.summary().methods["test/long-outbound"]).toEqual({
			"inbound.response.result": 1,
			"outbound.request.answered": 1,
		});
	});

	it("counts a truncated inbound id collision as unknown for both without merging", () => {
		const { observer } = records();
		const prefix = `id-${"c".repeat(300)}`;
		const firstId = `${prefix}-first`;
		const secondId = `${prefix}-second`;
		observer.observeInbound({
			jsonrpc: "2.0",
			id: firstId,
			method: "test/collide-first",
		} as never);
		observer.observeInbound({
			jsonrpc: "2.0",
			id: secondId,
			method: "test/collide-second",
		} as never);
		const summary = observer.summary();
		expect(summary.total).toBe(2);
		expect(summary.methods["test/collide-first"]).toEqual({
			"inbound.request.unknown": 1,
		});
		expect(summary.methods["test/collide-second"]).toEqual({
			"inbound.request.unknown": 1,
		});
		expect(pendingKeys(observer, "inboundRequests")).toHaveLength(0);
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: firstId,
			result: null,
		} as never);
		const after = observer.summary();
		expect(after.total).toBe(3);
		expect(after.methods["<unknown>"]).toEqual({
			"outbound.response.result": 1,
		});
	});

	it("counts a truncated outbound id collision as unknown for both without double settlement", async () => {
		const { observer } = records();
		const prefix = `out-${"d".repeat(300)}`;
		const firstId = `${prefix}-first`;
		const secondId = `${prefix}-second`;
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: firstId,
			method: "test/collide-out-first",
		} as never);
		observer.observeOutbound({
			jsonrpc: "2.0",
			id: secondId,
			method: "test/collide-out-second",
		} as never);
		const summary = observer.summary();
		expect(summary.total).toBe(2);
		expect(summary.methods["test/collide-out-first"]).toEqual({
			"outbound.request.unknown": 1,
		});
		expect(summary.methods["test/collide-out-second"]).toEqual({
			"outbound.request.unknown": 1,
		});
		expect(pendingKeys(observer, "outboundById")).toHaveLength(0);
		const firstPromise = Promise.resolve(null);
		const secondPromise = Promise.resolve(null);
		observer.bindOutboundRequest("test/collide-out-first", firstPromise);
		observer.bindOutboundRequest("test/collide-out-second", secondPromise);
		await Promise.all([firstPromise, secondPromise]);
		await Promise.resolve();
		expect(observer.summary().total).toBe(2);
	});

	it("bounds retained request id bytes under 256 long ids", () => {
		const { observer } = records();
		for (let i = 0; i < MAX_PENDING_INBOUND_REQUESTS; i++) {
			observer.observeInbound({
				jsonrpc: "2.0",
				id: `id-${i}-${"z".repeat(10_000)}`,
				method: "test/long-in",
			} as never);
		}
		const inboundKeys = pendingKeys(observer, "inboundRequests");
		expect(inboundKeys).toHaveLength(MAX_PENDING_INBOUND_REQUESTS);
		expect(
			Math.max(...inboundKeys.map((key) => key.length)),
		).toBeLessThanOrEqual(256);
		expect(
			inboundKeys.reduce((total, key) => total + key.length, 0),
		).toBeLessThanOrEqual(MAX_PENDING_INBOUND_REQUESTS * 256);

		const { observer: outboundObserver } = records();
		for (let i = 0; i < MAX_PENDING_OUTBOUND_REQUESTS; i++) {
			outboundObserver.observeOutbound({
				jsonrpc: "2.0",
				id: `out-${i}-${"z".repeat(10_000)}`,
				method: "test/long-out",
			} as never);
		}
		const outboundKeys = pendingKeys(outboundObserver, "outboundById");
		expect(outboundKeys).toHaveLength(MAX_PENDING_OUTBOUND_REQUESTS);
		expect(
			Math.max(...outboundKeys.map((key) => key.length)),
		).toBeLessThanOrEqual(256);
		expect(
			outboundKeys.reduce((total, key) => total + key.length, 0),
		).toBeLessThanOrEqual(MAX_PENDING_OUTBOUND_REQUESTS * 256);
	});
});

describe("safeSendRequest release-before-cancel with wire observer (#6325 F6)", () => {
	afterEach(() => {
		resetDegradationLedger();
	});

	function syncRejectOnCancelState(
		makeError: () => Error = () =>
			Object.assign(new Error("RequestCancelled"), { code: -32800 }),
	) {
		const state = createMockState();
		const { observer } = records();
		state.connection.sendRequest = ((
			_method: unknown,
			_params: unknown,
			token?: { onCancellationRequested: (cb: () => void) => void },
		) =>
			new Promise((_resolve, reject) => {
				token?.onCancellationRequested(() => {
					reject(makeError());
				});
			})) as unknown as typeof state.connection.sendRequest;
		Object.assign(state, {
			connection: observeConnection(state.connection, observer),
		});
		return { state, observer };
	}

	it("records timed-out and pull timeout telemetry when a pull server rejects synchronously on cancel", async () => {
		const { state } = syncRejectOnCancelState();
		const file = "/project/pull-sync-cancel.ts";
		state.dynamicRegistrations.set("pull", {
			method: "textDocument/diagnostic",
		});
		applyDynamicCapabilities(state);
		state.serverStatus = { quiescent: true, failed: false, revision: 1 };
		openDocumentRecords(state).documentVersions.set(normalizeMapKey(file), 1);

		const outcome = await clientWaitForDiagnostics(state, file, 40);

		expect(outcome).toBe("deadline-expired");
		expect(
			getDegradationSummary().find(
				(g) => g.kind === "lsp-pull-diagnostic-timeout",
			)?.count,
		).toBe(1);
		const pullCounts = wireSummaryFor(state.connection)?.methods[
			"textDocument/diagnostic"
		];
		expect(pullCounts?.["outbound.request.timed-out"]).toBe(1);
		expect(pullCounts?.["outbound.request.cancelled"]).toBeUndefined();
	});

	it("records timed-out and nav timeout telemetry when a non-pull server rejects synchronously on cancel", async () => {
		const { state } = syncRejectOnCancelState();

		await expect(
			navRequest(state, "textDocument/hover", {}, "/project/nav.ts", 40),
		).rejects.toThrow("LSP request timed out");
		expect(
			getDegradationSummary().find((g) => g.kind === "lsp-nav-request-timeout")
				?.count,
		).toBe(1);
		const hoverCounts = wireSummaryFor(state.connection)?.methods[
			"textDocument/hover"
		];
		expect(hoverCounts?.["outbound.request.timed-out"]).toBe(1);
		expect(hoverCounts?.["outbound.request.cancelled"]).toBeUndefined();
	});

	it("records cancelled and returns undefined when caller aborts a synchronous-reject-on-cancel server", async () => {
		const { state } = syncRejectOnCancelState(
			() => new Error("sync-abort-rejection"),
		);
		const abort = new AbortController();
		queueMicrotask(() => abort.abort());

		const result = await navRequest(
			state,
			"textDocument/hover",
			{},
			"/project/abort.ts",
			5_000,
			abort.signal,
		);

		expect(result).toBeUndefined();
		expect(
			getDegradationSummary().find((g) => g.kind === "lsp-nav-request-timeout"),
		).toBeUndefined();
		const hoverCounts = wireSummaryFor(state.connection)?.methods[
			"textDocument/hover"
		];
		expect(hoverCounts?.["outbound.request.cancelled"]).toBe(1);
		expect(hoverCounts?.["outbound.request.timed-out"]).toBeUndefined();
	});
});
