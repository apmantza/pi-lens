/**
 * #6247: the conformance matrix's cells, read off real servers' wire logs.
 *
 * Recurrence this file prevents: each classifier stands between a server's
 * wire and a matrix cell that later decides a declared deviation. A wrong
 * direction is a silent lie: the #6222 FSAC answer stamped `v1` for `v2`
 * bytes read as conformant, a pull server (pyright registers its pull
 * dynamically) read as a push server that never publishes, a server with no
 * publish at all read as `no` instead of `inconclusive`, or a rule silently
 * missing from a server's row.
 *
 * Fixtures (`tests/fixtures/lsp-conformance/`), all real-server logs in the
 * probe's wire-row format, host paths replaced by `file:///workspace`:
 *   - `fsautocomplete-0.87.0-{A,E,H}.jsonl`: the #6222 review's wire logs
 *     (`6222-wire-*.log`, fsautocomplete 0.87.0 on .NET 10.0.100, 2026-12-16),
 *     converted line for line from the review's text form. Their
 *     `initialize` line carried no reply, so their INITIALIZE_RAW is
 *     `inconclusive`; every publish kept its version and ranges.
 *   - the rest: `scripts/probe-lsp-conformance.mjs` runs on 2026-12-16
 *     against the servers installed on the maintainer host (versions in the
 *     file names), through the real pi-lens spawn path and the wire tap.
 * The #6222 review's ruff and rust-analyzer runs were never saved; ruff is
 * not a pi-lens server, so the probe cannot reach it, and rust-analyzer's log
 * here is the probe's own.
 */
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	PROBES,
	type WireRow,
	artifactRows,
	classifyInitializeRaw,
	classifyPublishVersion,
	classifyRepublishOnChange,
	serverRuleRows,
} from "../../scripts/lib/lsp-conformance.mjs";
import {
	RULE_IDS,
	SPEC_RULES,
	deviationFor,
	ruleProbeKey,
	type ServerDeviations,
} from "../../clients/lsp/spec-contract.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";

function wire(name: string): WireRow[] {
	const { rows, skipped } = readNdjsonRows<WireRow & Record<string, unknown>>(
		path.join(__dirname, "../fixtures/lsp-conformance", `${name}.jsonl`),
	);
	expect(skipped).toBe(0);
	expect(rows.length).toBeGreaterThan(0);
	return rows;
}

/** The URI the probe opened (the probe writes it relative to the workspace). */
function opened(rows: WireRow[]): string {
	const uri = rows.find((r) => r.method === "textDocument/didOpen")?.uri;
	expect(uri).toBeDefined();
	return uri as string;
}

/** The rule list as the driver builds it. */
const rules = RULE_IDS.map((id) => ({ id, probe: ruleProbeKey(id) }));

/** Every cell of a server's row, as the nightly computes it. */
function cells(rows: WireRow[], cleanVersion?: number) {
	return serverRuleRows(rules, { rows, uri: opened(rows), cleanVersion });
}

describe("PUBLISH_VERSION over real wire logs (#6247)", () => {
	it("reads FSAC's v1 answer to v2 bytes as a departure, not a pass (#6222 A)", () => {
		const row = cells(wire("fsautocomplete-0.87.0-A")).PUBLISH_VERSION;
		expect(row.cell).toBe("no");
		expect(row.raw).toMatchObject({
			shape: "lagging",
			laggingSends: [{ sent: 2, answeredAs: 1 }],
		});
	});

	it("passes FSAC when each send's last publish carries its version, and counts the stale one before it (#6222 E)", () => {
		const row = cells(wire("fsautocomplete-0.87.0-E")).PUBLISH_VERSION;
		expect(row.cell).toBe("yes");
		expect(row.raw).toMatchObject({ shape: "versioned", staleInWindow: 1 });
	});

	it("names every lagging send of the resync run (#6222 H)", () => {
		const row = cells(wire("fsautocomplete-0.87.0-H")).PUBLISH_VERSION;
		expect(row.raw?.laggingSends).toEqual([
			{ sent: 2, answeredAs: 1 },
			{ sent: 3, answeredAs: 1 },
		]);
	});

	it("reads typescript-language-server's version-less publishes as absent", () => {
		const row = cells(wire("typescript-language-server-5.3.0")).PUBLISH_VERSION;
		expect(row.cell).toBe("no");
		expect(row.raw).toMatchObject({ shape: "absent", versioned: 0 });
	});

	it("passes rust-analyzer, whose push publishes are versioned", () => {
		expect(cells(wire("rust-analyzer-1.100.0")).PUBLISH_VERSION.cell).toBe(
			"yes",
		);
	});
});

describe("REPUBLISH_ON_CHANGE over real wire logs (#6247)", () => {
	it("passes a server that publishes after each change, the empty clean answer included", () => {
		const row = cells(
			wire("typescript-language-server-5.3.0"),
			3,
		).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("yes");
		expect(row.raw).toMatchObject({ silentAfter: [], emptyOnClean: "yes" });
	});

	it("names the change marksman stayed silent after", () => {
		const row = cells(wire("marksman-2026-02-08"), 3).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("no");
		expect(row.raw).toMatchObject({ silentAfter: [2] });
	});

	it("marks rust-analyzer's push channel as one half of a pull server", () => {
		const row = cells(wire("rust-analyzer-1.100.0"), 3).REPUBLISH_ON_CHANGE;
		expect(row.cell).toBe("no");
		expect(row.raw).toMatchObject({ alsoPulls: true, silentAfter: [2, 3] });
	});

	it("passes FSAC, which published after every change in the #6222 A run", () => {
		expect(
			cells(wire("fsautocomplete-0.87.0-A")).REPUBLISH_ON_CHANGE.cell,
		).toBe("yes");
	});
});

describe("prerequisites and unmeasured logs (#6247)", () => {
	it("reads pyright's dynamically registered pull as n/a for both push rules", () => {
		const row = cells(wire("pyright-1.1.414"));
		expect(row.PUBLISH_VERSION.cell).toBe("n/a");
		expect(row.REPUBLISH_ON_CHANGE.cell).toBe("n/a");
		// It announced no static diagnosticProvider: only the registration says pull.
		expect(row.INITIALIZE_RAW.raw).toMatchObject({ diagnosticProvider: null });
	});

	it("reads a server's initialize reply as INITIALIZE_RAW", () => {
		expect(classifyInitializeRaw(wire("rust-analyzer-1.100.0"))).toMatchObject({
			cell: "yes",
			raw: {
				serverInfo: { name: "rust-analyzer" },
				positionEncoding: "utf-8",
				textDocumentSync: "incremental",
			},
		});
	});

	it("reads a log with no initialize reply and no publish as inconclusive, never no", () => {
		const fsac = wire("fsautocomplete-0.87.0-A");
		expect(classifyInitializeRaw(fsac).cell).toBe("inconclusive");
		const sendsOnly = fsac.filter((r) => r.dir === "send");
		const ctx = { uri: opened(fsac) };
		expect(classifyPublishVersion(sendsOnly, ctx).cell).toBe("inconclusive");
		expect(classifyRepublishOnChange(sendsOnly, ctx).cell).toBe("inconclusive");
	});
});

describe("the artifact's wire log (#6247)", () => {
	it("keeps every row a probe reads when it bounds the rest, so the log re-classifies to the same cells", () => {
		// rust-analyzer sends `$/progress` notifications by the hundred before
		// its first publish; the first probe run cut the log at 200 rows and
		// lost the publish. The real progress rows, repeated past the bound:
		const rows = wire("rust-analyzer-1.100.0");
		const progress = rows.filter((r) => r.method === "$/progress");
		expect(progress.length).toBeGreaterThan(50);
		const firstPublish = rows.findIndex(
			(r) => r.method === "textDocument/publishDiagnostics",
		);
		const padded = [
			...rows.slice(0, firstPublish),
			...progress,
			...progress,
			...progress,
			...rows.slice(firstPublish),
		];
		const kept = artifactRows(padded, opened(rows));
		expect(kept.omitted).toBeGreaterThan(0);
		expect(cells(kept.rows, 3)).toEqual(cells(padded, 3));
	});
});

describe("the matrix row covers the rule list (#6247)", () => {
	it("gives a measured server one cell per rule, pending where no probe exists", () => {
		const row = cells(wire("rust-analyzer-1.100.0"));
		expect(Object.keys(row)).toEqual([...RULE_IDS]);
		for (const rule of SPEC_RULES) {
			expect(row[rule.id].cell === "pending", rule.id).toBe(
				rule.probe === "pending",
			);
		}
	});

	it("reads an unreached server's probed rules as unavailable", () => {
		const row = serverRuleRows(rules, {});
		for (const rule of SPEC_RULES)
			expect(row[rule.id].cell, rule.id).toBe(
				rule.probe === "pending" ? "pending" : "unavailable",
			);
	});

	it("has a classifier for every probe a rule names, and no classifier without a rule", () => {
		const named = new Set(
			SPEC_RULES.map((rule) => rule.probe as string).filter(
				(probe) => probe !== "pending",
			),
		);
		expect(new Set(Object.keys(PROBES))).toEqual(named);
	});

	it("files a declared deviation beside its own rule only", () => {
		const server: { deviations: ServerDeviations } = {
			deviations: {
				PUBLISH_VERSION: {
					rule: "PUBLISH_VERSION",
					observed: "answers v2 bytes stamped v1 after didSave",
					measuredIn: {
						probe: "publish-version",
						server: "fsautocomplete 0.87.0",
						asOf: "2026-12-16",
						evidence:
							"tests/fixtures/lsp-conformance/fsautocomplete-0.87.0-A.jsonl",
					},
				},
			},
		};
		const rows = wire("fsautocomplete-0.87.0-A");
		const row = serverRuleRows(rules, {
			rows,
			uri: opened(rows),
			deviationFor: (id) => deviationFor(server, id as never),
		});
		const declaredOn = Object.entries(row)
			.filter(([, entry]) => entry.declared !== undefined)
			.map(([id]) => id);
		expect(declaredOn).toEqual(["PUBLISH_VERSION"]);
		// The claim and the measurement sit side by side: here they agree.
		expect(row.PUBLISH_VERSION.cell).toBe("no");
	});
});
