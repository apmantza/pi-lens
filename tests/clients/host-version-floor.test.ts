import { describe, expect, it } from "vitest";
import {
	hostVersionRefusal,
	MIN_SUPPORTED_PI_VERSION,
} from "../../clients/host-version.js";
import {
	getDegradationSummary,
	recordDegradationOnce,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";

describe("supported pi host floor (#6362)", () => {
	it("names the floor and the found version for a pre-1.5 host", () => {
		const refusal = hostVersionRefusal("1.4.9");
		expect(refusal).toContain(MIN_SUPPORTED_PI_VERSION);
		expect(refusal).toContain("1.4.9");
	});

	it("admits the floor and newer hosts", () => {
		expect(hostVersionRefusal("1.5.0")).toBeUndefined();
		expect(hostVersionRefusal("1.10.0")).toBeUndefined();
	});

	it("does not guess a refusal from an unreadable version", () => {
		expect(hostVersionRefusal(undefined)).toBeUndefined();
		expect(hostVersionRefusal("not-a-version")).toBeUndefined();
	});

	it("records the pre-1.5 warning under pi-host-unsupported once", () => {
		resetDegradationLedger();
		recordDegradationOnce({
			kind: "pi-host-unsupported",
			subject: "pi host floor",
			reason: hostVersionRefusal("1.4.9") ?? "",
		});
		expect(
			getDegradationSummary().some(
				(entry) => entry.kind === "pi-host-unsupported",
			),
		).toBe(true);
	});

	it("records an unreadable host SDK version under pi-host-version-unreadable", () => {
		resetDegradationLedger();
		recordDegradationOnce({
			kind: "pi-host-version-unreadable",
			subject: "pi host floor",
			reason: "host SDK import failed",
		});
		expect(
			getDegradationSummary().some(
				(entry) => entry.kind === "pi-host-version-unreadable",
			),
		).toBe(true);
	});
});
