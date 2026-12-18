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
		expect(observer.snapshot().methods["textDocument/hover"]).toEqual({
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
		const methods = Object.keys(observer.snapshot().methods);
		expect(methods.length).toBe(MAX_WIRE_METHODS + 1);
		expect(methods).toContain("<overflow>");
		expect(
			entries.filter((e) => e.phase === "lsp_wire_method_first_seen"),
		).toHaveLength(MAX_WIRE_METHODS + 1);
	});
});
