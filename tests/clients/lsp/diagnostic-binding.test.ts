import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	bindingStateLabel,
	combinePrimaryUnavailableCauses,
	composeBoundToCurrentDisk,
	createDiskBindingCache,
	hashDiagnosticContent,
	noteServerLacksNode,
	primaryUnavailableCause,
	PRIMARY_UNAVAILABLE_CAUSE,
	serverLacksNode,
	touchPrimaryAnswered,
} from "../../../clients/lsp/diagnostic-binding.js";
import { resetSessionScopedState } from "../../../clients/runtime-session.js";

const tmpDirs: string[] = [];
function mkTmpFile(name: string, content: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-binding-"));
	tmpDirs.push(dir);
	const file = path.join(dir, name);
	fs.writeFileSync(file, content);
	return file;
}

afterEach(() => {
	for (const dir of tmpDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("#1095 diagnostic-binding — composeBoundToCurrentDisk (I7)", () => {
	it("ANY contributor mismatching disk → false (a false dominates)", () => {
		expect(composeBoundToCurrentDisk([false, true])).toBe(false);
		expect(composeBoundToCurrentDisk([true, "unknown", false])).toBe(false);
		expect(composeBoundToCurrentDisk([false, "unknown"])).toBe(false);
	});
	it("all contributors unknown (or none) → unknown", () => {
		expect(composeBoundToCurrentDisk(["unknown", "unknown"])).toBe("unknown");
		expect(composeBoundToCurrentDisk([])).toBe("unknown");
	});
	it("≥1 bound, none mismatched → true (unknowns do not block)", () => {
		expect(composeBoundToCurrentDisk([true, "unknown"])).toBe(true);
		expect(composeBoundToCurrentDisk([true, true])).toBe(true);
	});
});

describe("#1095 diagnostic-binding — bindingStateLabel", () => {
	it("maps verdicts to observability labels", () => {
		expect(bindingStateLabel(true)).toBe("bound");
		expect(bindingStateLabel(false)).toBe("mismatch");
		expect(bindingStateLabel("unknown")).toBe("unknown");
	});
});

describe("#6083 touchPrimaryAnswered — the one shared primary-answer verdict", () => {
	it("the producer field wins over a confirmation a double also carries", () => {
		expect(
			touchPrimaryAnswered({
				primaryAnswered: false,
				confirmation: "confirmed",
			}),
		).toBe(false);
		expect(touchPrimaryAnswered({ primaryAnswered: true })).toBe(true);
	});

	it("falls back to the confirmation policy for a result with no field (older incumbent, legacy double)", () => {
		expect(touchPrimaryAnswered({ confirmation: "confirmed" })).toBe(true);
		expect(touchPrimaryAnswered({ confirmation: "partial" })).toBe(true);
	});

	it("reads no answer from a result that says neither", () => {
		expect(touchPrimaryAnswered({})).toBe(false);
		expect(touchPrimaryAnswered(undefined)).toBe(false);
		expect(
			touchPrimaryAnswered({ diagnosticsUnsupportedServerIds: ["dexter"] }),
		).toBe(false);
	});
});

describe("#6098 project-trust primary cause", () => {
	// The service records which primaries it refused (client-registry's per-
	// attempt outcome); this is the one table that turns that set, the
	// operator's denials and the unanswered ids into the cause every surface
	// words. Recurrence: the cause was re-derived from the trust latch, so a
	// refusal read "could not be started" and an unrelated failure in an
	// untrusted project read as a refusal.
	const refused = (...ids: string[]) => new Set(ids);

	it.each([
		["every unanswered primary refused", ["a"], [], [], ["a"], "trustRefused"],
		[
			"two primaries, both refused",
			["a", "b"],
			[],
			[],
			["a", "b"],
			"trustRefused",
		],
		[
			"one refused beside one that failed",
			["a", "b"],
			[],
			[],
			["a"],
			"eitherTrust",
		],
		[
			"one refused beside one disabled",
			["a", "b"],
			["b"],
			[],
			["a"],
			"eitherTrust",
		],
		["none refused, none disabled", ["a"], [], [], [], "unstarted"],
		["none refused, all disabled", ["a"], ["a"], [], [], "disabled"],
		[
			"none refused, an alternate stands in",
			["a", "b"],
			["a"],
			["b"],
			[],
			"disabledFallback",
		],
		[
			"none refused, disabled beside failed",
			["a", "b"],
			["a"],
			[],
			[],
			"either",
		],
		[
			"a refusal of a server that is not unanswered",
			["a"],
			[],
			[],
			["z"],
			"unstarted",
		],
	] as const)("%s", (_name, ids, disabled, fallback, trust, cause) => {
		expect(
			primaryUnavailableCause(ids, disabled, fallback, refused(...trust)),
		).toBe(cause);
	});

	it("keeps a trust refusal named when several files' causes are combined", () => {
		expect(combinePrimaryUnavailableCauses(["trustRefused"])).toBe(
			"trustRefused",
		);
		expect(
			combinePrimaryUnavailableCauses(["trustRefused", "trustRefused"]),
		).toBe("trustRefused");
		expect(combinePrimaryUnavailableCauses(["trustRefused", "unstarted"])).toBe(
			"eitherTrust",
		);
		expect(combinePrimaryUnavailableCauses(["eitherTrust", "disabled"])).toBe(
			"eitherTrust",
		);
		expect(combinePrimaryUnavailableCauses(["disabled", "unstarted"])).toBe(
			"either",
		);
		expect(combinePrimaryUnavailableCauses([])).toBeUndefined();
	});

	it("words the refusal on its own and beside the other causes", () => {
		expect(PRIMARY_UNAVAILABLE_CAUSE.trustRefused).toBe(
			"it was refused because the project is not trusted",
		);
		expect(PRIMARY_UNAVAILABLE_CAUSE.eitherTrust).toContain(
			"refused because the project is not trusted",
		);
		expect(PRIMARY_UNAVAILABLE_CAUSE.eitherTrust).toContain(
			"lsp.disabledServers",
		);
	});
});

describe("#6905 diagnostic-binding — session reset", () => {
	it("forgets a server's missing-Node memory at a session reset", () => {
		noteServerLacksNode("probe-no-node", true);
		try {
			expect(serverLacksNode("probe-no-node")).toBe(true);
			expect(primaryUnavailableCause(["probe-no-node"], [])).toBe("noNode");
			resetSessionScopedState();
			expect(serverLacksNode("probe-no-node")).toBe(false);
			expect(primaryUnavailableCause(["probe-no-node"], [])).toBe("unstarted");
		} finally {
			noteServerLacksNode("probe-no-node", false);
		}
	});
});

describe("#1095 diagnostic-binding — createDiskBindingCache (I5, I6, I8)", () => {
	it("no contentHash (version-less server) → unknown, never false", () => {
		const file = mkTmpFile("a.ts", "const x = 1;\n");
		const cache = createDiskBindingCache();
		expect(cache.boundToCurrentDisk(file, {})).toBe("unknown");
		expect(cache.boundToCurrentDisk(file, { version: 3 })).toBe("unknown");
	});

	it("matching disk content → true (T1)", () => {
		const content = "const x = 1;\n";
		const file = mkTmpFile("a.ts", content);
		const cache = createDiskBindingCache();
		expect(
			cache.boundToCurrentDisk(file, {
				contentHash: hashDiagnosticContent(content),
			}),
		).toBe(true);
	});

	it("disk changed after publish (mtime + content) → false (T4)", () => {
		const original = "const x = 1;\n";
		const file = mkTmpFile("a.ts", original);
		const cache = createDiskBindingCache();
		const stored = { contentHash: hashDiagnosticContent(original) };
		expect(cache.boundToCurrentDisk(file, stored)).toBe(true);
		// Rewrite with different bytes AND a distinct mtime.
		const later = new Date(Date.now() + 5000);
		fs.writeFileSync(file, "const x = 2;\n");
		fs.utimesSync(file, later, later);
		expect(cache.boundToCurrentDisk(file, stored)).toBe(false);
	});

	it("mtime changed but content identical → true (hash compare, not mtime-only) (T5)", () => {
		const content = "const x = 1;\n";
		const file = mkTmpFile("a.ts", content);
		const cache = createDiskBindingCache();
		const stored = { contentHash: hashDiagnosticContent(content) };
		expect(cache.boundToCurrentDisk(file, stored)).toBe(true);
		// Bump mtime WITHOUT changing bytes — an mtime-only check would say stale.
		const later = new Date(Date.now() + 5000);
		fs.utimesSync(file, later, later);
		expect(cache.boundToCurrentDisk(file, stored)).toBe(true);
	});

	it("CRLF (+ BOM) Windows-style content round-trips to true (I2, T6)", () => {
		// The payload text pi-lens sends is the raw UTF-8 read — BOM char + CRLF
		// preserved. The disk verify reads with the identical raw UTF-8 transform.
		const crlfBom = "﻿const x = 1;\r\nconst y = 2;\r\n";
		const file = mkTmpFile("crlf.ts", crlfBom);
		const cache = createDiskBindingCache();
		expect(
			cache.boundToCurrentDisk(file, {
				contentHash: hashDiagnosticContent(crlfBom),
			}),
		).toBe(true);
		// A payload hashed from LF-normalized text (the classic Windows bug) would
		// NOT match the CRLF bytes on disk — proving the hash is over exact bytes.
		const lfNormalized = crlfBom.replace(/\r\n/g, "\n").replace(/^﻿/, "");
		expect(
			cache.boundToCurrentDisk(file, {
				contentHash: hashDiagnosticContent(lfNormalized),
			}),
		).toBe(false);
	});

	it("same-mtime-bucket rewrite with a different size is not masked by the mtime-only memo (#2300)", () => {
		const original = "const x = 1;\n";
		const file = mkTmpFile("a.ts", original);
		// Pin the mtime up front so the rewrite below can be forced back to it.
		// Read the pinned value BACK rather than asserting against the nominal
		// one: `mtimeMs` is derived from a nanosecond timestamp, so a whole-ms
		// Date can come back as e.g. 1787865954578.999 on ext4. Only the
		// round-tripped value is stable across two identical `utimesSync` calls,
		// and it is what the memo actually caches.
		const pinnedMtimeMs = Date.now();
		fs.utimesSync(file, new Date(pinnedMtimeMs), new Date(pinnedMtimeMs));
		const observedMtimeMs = fs.statSync(file).mtimeMs;
		const cache = createDiskBindingCache();
		const stored = { contentHash: hashDiagnosticContent(original) };
		// Warm the memo: caches {mtimeMs, size} of the original content.
		expect(cache.boundToCurrentDisk(file, stored)).toBe(true);
		// External rewrite with DIFFERENT SIZE content, forced back to the SAME
		// mtime the memo already cached (the NTFS-granularity collision, #2287
		// N1 — never same-length content, which is why the size axis matters).
		const rewritten = "const x = 22222222222;\n"; // different length than original
		fs.writeFileSync(file, rewritten);
		fs.utimesSync(file, new Date(pinnedMtimeMs), new Date(pinnedMtimeMs));
		expect(fs.statSync(file).mtimeMs).toBe(observedMtimeMs);
		// A mtime-only memo would reuse the cached hash of the OLD content and
		// wrongly report `true`. The size axis forces a re-hash, which correctly
		// reports `false` against the still-stale `stored` binding.
		expect(cache.boundToCurrentDisk(file, stored)).toBe(false);
	});

	it("disk stat/read failure with a contentHash present → unknown, never false (T8, #533)", () => {
		const cache = createDiskBindingCache();
		const missing = path.join(os.tmpdir(), "pi-lens-does-not-exist-1095.ts");
		expect(cache.boundToCurrentDisk(missing, { contentHash: "deadbeef" })).toBe(
			"unknown",
		);
	});
});
