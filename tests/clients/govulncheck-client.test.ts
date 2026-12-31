import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	GovulncheckClient,
	parseGovulncheckJson,
} from "../../clients/govulncheck-client.js";
import { getDegradationSummary } from "../../clients/degradation-ledger.js";
import { govulncheckFindingToProjectDiagnostic } from "../../clients/project-diagnostics/runner-adapters/govulncheck.js";
import * as safeSpawn from "../../clients/safe-spawn.js";
import { setupTestEnvironment } from "./test-utils.js";

const CONFIG = JSON.stringify({ config: {} });

describe("parseGovulncheckJson (#132)", () => {
	it("reads empty / whitespace input as no report", () => {
		// #6772: no record at all is no answer, never a clean scan.
		expect(parseGovulncheckJson("")).toBeNull();
		expect(parseGovulncheckJson("   \n\n\t ")).toBeNull();
	});

	it("returns an empty list when the stream contains only progress / config records", () => {
		const stream = [
			JSON.stringify({ config: { protocol_version: "v1.0.0" } }),
			JSON.stringify({ progress: { message: "Scanning..." } }),
		].join("\n");
		expect(parseGovulncheckJson(stream)).toEqual([]);
	});

	it("extracts a single reachable finding with module + fix + trace + summary from a normal stream", () => {
		const stream = [
			JSON.stringify({ config: { protocol_version: "v1.0.0" } }),
			JSON.stringify({
				osv: {
					id: "GO-2024-1234",
					summary: "Path traversal in archive/tar",
					details: "Details here",
					database_specific: {
						url: "https://pkg.go.dev/vuln/GO-2024-1234",
					},
					affected: [
						{
							package: { name: "archive/tar" },
							ranges: [{ events: [{ introduced: "0" }, { fixed: "1.21.5" }] }],
						},
					],
				},
			}),
			JSON.stringify({
				finding: {
					osv: "GO-2024-1234",
					fixed_version: "1.21.5",
					trace: [
						{
							module: "archive/tar",
							package: "archive/tar",
							function: "extract",
							position: {
								filename: "/proj/cmd/main.go",
								line: 42,
							},
						},
					],
				},
			}),
		].join("\n");

		const findings = parseGovulncheckJson(stream);
		expect(findings).toHaveLength(1);
		const f = findings![0];
		expect(f.osv).toBe("GO-2024-1234");
		expect(f.module).toBe("archive/tar");
		expect(f.fixedVersion).toBe("1.21.5");
		expect(f.summary).toBe("Path traversal in archive/tar");
		expect(f.url).toBe("https://pkg.go.dev/vuln/GO-2024-1234");
		expect(f.trace).toHaveLength(1);
		expect(f.trace[0]).toMatchObject({
			module: "archive/tar",
			packageName: "archive/tar",
			functionName: "extract",
			filename: "/proj/cmd/main.go",
			line: 42,
		});
	});

	it("deduplicates findings by OSV id when govulncheck reports the same CVE from multiple call sites", () => {
		const stream = [
			CONFIG,
			JSON.stringify({
				osv: {
					id: "GO-2024-9999",
					summary: "Affects net/http",
					affected: [
						{
							package: { name: "net/http" },
							ranges: [{ events: [{ fixed: "1.22.0" }] }],
						},
					],
				},
			}),
			JSON.stringify({
				finding: {
					osv: "GO-2024-9999",
					trace: [
						{
							module: "net/http",
							package: "net/http",
							function: "ServeMux.Handler",
							position: { filename: "/proj/a.go", line: 10 },
						},
					],
				},
			}),
			JSON.stringify({
				finding: {
					osv: "GO-2024-9999",
					trace: [
						{
							module: "net/http",
							package: "net/http",
							function: "ServeMux.Handle",
							position: { filename: "/proj/b.go", line: 20 },
						},
					],
				},
			}),
		].join("\n");

		const findings = parseGovulncheckJson(stream);
		// One finding, even though two call sites reached the CVE. The first
		// trace wins (call-site attribution preserved).
		expect(findings).toHaveLength(1);
		expect(findings![0].trace[0].filename).toBe("/proj/a.go");
	});

	it("tolerates records concatenated without newlines (govulncheck doesn't strictly NDJSON)", () => {
		const stream =
			JSON.stringify({ config: {} }) +
			JSON.stringify({
				osv: {
					id: "GO-2024-5555",
					affected: [
						{
							package: { name: "encoding/json" },
							ranges: [{ events: [{ fixed: "1.20.0" }] }],
						},
					],
				},
			}) +
			JSON.stringify({
				finding: {
					osv: "GO-2024-5555",
					trace: [
						{
							position: { filename: "/proj/x.go", line: 5 },
						},
					],
				},
			});

		const findings = parseGovulncheckJson(stream);
		expect(findings).toHaveLength(1);
		expect(findings![0].osv).toBe("GO-2024-5555");
	});

	it("tolerates findings without matching OSV metadata (still surfaces the OSV id + trace)", () => {
		// govulncheck always emits the OSV record before its finding, but if
		// the stream is truncated mid-scan we should still surface what we have.
		const stream =
			CONFIG +
			JSON.stringify({
				finding: {
					osv: "GO-2024-7777",
					trace: [
						{
							position: { filename: "/proj/y.go", line: 99 },
						},
					],
				},
			});

		const findings = parseGovulncheckJson(stream);
		expect(findings).toHaveLength(1);
		expect(findings![0].osv).toBe("GO-2024-7777");
		expect(findings![0].fixedVersion).toBeUndefined();
		expect(findings![0].summary).toBeUndefined();
	});

	it("reads a stream holding a malformed value as no report (#6772)", () => {
		expect(parseGovulncheckJson(`${CONFIG}{not valid json`)).toBeNull();
	});
});

// Captured from govulncheck v1.11.0, `-mode=source -format=json ./...`: a
// project calling x/text v0.3.7 `ParseAcceptLanguage` (call), and one that only
// imports the package (imp). Indented, one value over many lines.
const captured = (name: string): string =>
	fs.readFileSync(
		path.join(
			__dirname,
			"..",
			"fixtures",
			"govulncheck",
			`v1.11.0-${name}.out`,
		),
		"utf8",
	);

// Recurrence #6772: the parser read one object per line, so the real multi-line
// output gave no findings and the scan read clean.
describe("real govulncheck output (#6772)", () => {
	it("gives one finding per OSV, the called one first", () => {
		const findings = parseGovulncheckJson(captured("call")) ?? [];
		expect(findings.map((f) => f.osv)).toEqual([
			"GO-2022-1059",
			"GO-2026-5970",
			"GO-2026-6629",
		]);
		expect(findings[0].trace[0].functionName).toBe("ParseAcceptLanguage");
	});

	it("anchors a called vulnerability on the project's frame", () => {
		const [finding] = parseGovulncheckJson(captured("call")) ?? [];
		const diagnostic = govulncheckFindingToProjectDiagnostic("/proj", finding);
		expect(diagnostic.filePath).toBe(path.resolve("/proj", "main.go"));
		expect(diagnostic.line).toBe(10);
	});

	// Recurrence #6772: the line named the program's entry point, not the call
	// into the dependency. Frame order and the standard library's version field
	// are as real govulncheck prints them.
	it("anchors on the call into the dependency, not the entry point (#6772)", () => {
		const frame = (filename: string, line: number, version?: string) => ({
			module: version ? "dep" : "demo",
			version,
			function: "f",
			position: { filename, line },
		});
		const trace = [
			frame("language/parse.go", 144, "v0.3.5"),
			frame("internal/db/db.go", 6),
			frame("src/sort/sort.go", 56, "v1.27.5"),
			frame("main.go", 4),
		];
		const [finding] =
			parseGovulncheckJson(
				`{"config":{}}{"finding":${JSON.stringify({ osv: "GO-1", trace })}}`,
			) ?? [];

		expect(
			govulncheckFindingToProjectDiagnostic("/proj", finding),
		).toMatchObject({
			filePath: path.resolve("/proj", "internal/db/db.go"),
			line: 6,
		});
	});

	// Recurrence #6772: a sibling module's file is relative to that module, so
	// against the scanned folder it named no file. Frames as real govulncheck
	// prints them for a replaced sibling.
	it("skips the frames of a second workspace module (#6772)", () => {
		const frame = (module: string, filename: string, line: number) => ({
			module,
			function: "f",
			position: { filename, line },
		});
		const trace = [
			{
				...frame("golang.org/x/text", "language/parse.go", 33),
				version: "v0.3.7",
			},
			frame("../lib", "inner/deep.go", 6),
			frame("ex/app", "main.go", 4),
		];
		const [finding] =
			parseGovulncheckJson(
				`{"config":{}}{"finding":${JSON.stringify({ osv: "GO-1", trace })}}`,
			) ?? [];

		expect(
			govulncheckFindingToProjectDiagnostic("/proj", finding),
		).toMatchObject({ filePath: path.resolve("/proj", "main.go"), line: 4 });
	});

	it("anchors an imported-only vulnerability at go.mod and says it is not called", () => {
		const [finding] = parseGovulncheckJson(captured("imp")) ?? [];
		const diagnostic = govulncheckFindingToProjectDiagnostic("/proj", finding);
		expect(diagnostic.filePath).toBe(path.resolve("/proj", "go.mod"));
		expect(diagnostic.line).toBeUndefined();
		expect(diagnostic.message).toContain("not called");
	});

	it("reads a truncated last value as no report", () => {
		expect(parseGovulncheckJson(captured("call").slice(0, -20))).toBeNull();
	});

	it.each([
		["a truncated stream", captured("call").slice(0, -20)],
		["no output", ""],
		["no config record", '{"progress":{}}'],
	])("reports %s on a normal exit as unanswered", async (_name, stdout) => {
		const env = setupTestEnvironment("pi-lens-govulncheck-unread-");
		try {
			fs.writeFileSync(path.join(env.tmpDir, "go.mod"), "module demo\n");
			const client = new GovulncheckClient(false);
			vi.spyOn(client, "ensureAvailable").mockResolvedValue(true);
			const spawn = vi.spyOn(safeSpawn, "safeSpawnAsync").mockResolvedValue({
				status: 0,
				stdout,
				stderr: "",
			});
			try {
				const result = await client.analyze(env.tmpDir);
				expect(result.success).toBe(false);
				expect(result.analyzed).toBeUndefined();
				const row = getDegradationSummary().find(
					(group) => group.kind === "security-scan-report-failed",
				);
				expect(row?.latestReasons.map((r) => r.subject)).toContain(
					"govulncheck",
				);
			} finally {
				spawn.mockRestore();
			}
		} finally {
			env.cleanup();
		}
	});
});

describe("GovulncheckClient de-dupe guard (#585 prerequisite)", () => {
	it("de-dupes concurrent analyze() calls for the same project root (SecurityScanClient.dedupeScan)", async () => {
		// #585: mode=full can now trigger a fresh govulncheck run while a
		// session_start scan of the same root may still be in flight. Without
		// this guard (added via the shared SecurityScanClient base, #313) that
		// would double-spawn govulncheck.
		const env = setupTestEnvironment("pi-lens-govulncheck-dedupe-");
		try {
			fs.writeFileSync(
				path.join(env.tmpDir, "go.mod"),
				"module example.com/demo\n\ngo 1.21\n",
			);

			const client = new GovulncheckClient(false) as unknown as {
				ensureAvailable: () => Promise<boolean>;
				runScan: (cwd: string) => Promise<{
					success: boolean;
					findings: unknown[];
					scannedAt: string;
				}>;
				analyze: (cwd: string) => Promise<unknown>;
			};
			vi.spyOn(client, "ensureAvailable").mockResolvedValue(true);

			type Resolver = (v: {
				success: boolean;
				findings: unknown[];
				scannedAt: string;
			}) => void;
			let resolveRun: Resolver | null = null;
			let runCalls = 0;
			const runSpy = vi.spyOn(client, "runScan").mockImplementation(
				() =>
					new Promise((res) => {
						runCalls++;
						resolveRun = res as unknown as Resolver;
					}),
			);

			const first = client.analyze(env.tmpDir);
			const second = client.analyze(env.tmpDir);

			await Promise.resolve();
			await Promise.resolve();

			expect(runCalls).toBe(1);
			expect(runSpy).toHaveBeenCalledTimes(1);

			const payload = { success: true, findings: [], scannedAt: "now" };
			(resolveRun as Resolver | null)?.(payload);

			const [a, b] = await Promise.all([first, second]);
			expect(a).toBe(b);
		} finally {
			env.cleanup();
		}
	});

	it("keeps a timeout message with partial output and bounds the summary", async () => {
		const env = setupTestEnvironment("pi-lens-govulncheck-timeout-");
		try {
			fs.writeFileSync(
				path.join(env.tmpDir, "go.mod"),
				"module example.com/demo\n\ngo 1.21\n",
			);
			const message = `Process timed out after 30000ms: ${"z".repeat(300)}`;
			const client = new GovulncheckClient(false);
			vi.spyOn(client, "ensureAvailable").mockResolvedValue(true);
			const spawnSpy = vi.spyOn(safeSpawn, "safeSpawnAsync").mockResolvedValue({
				status: null,
				stdout: '{"progress":{}}',
				stderr: "stderr noise",
				error: new Error(message),
				failure: "timeout",
			});
			try {
				const result = await client.analyze(env.tmpDir);
				expect(result.success).toBe(false);
				const suffix = " (did-not-run)";
				expect(result.summary).toBe(
					`${message.slice(0, 200 - suffix.length - 1)}…${suffix}`,
				);
				expect(result.summary?.length).toBe(200);
			} finally {
				spawnSpy.mockRestore();
			}
		} finally {
			env.cleanup();
		}
	});
});

// Recurrence #6772: a dependency's source position is not a place in the
// project, and text between values means the output is not the report.
describe("govulncheck frames and junk (#6772)", () => {
	it("anchors at go.mod when only dependency frames carry a position", () => {
		const diagnostic = govulncheckFindingToProjectDiagnostic("/proj", {
			osv: "GO-2024-0001",
			trace: [
				{ module: "dep", version: "v1.0.0", filename: "a/b.go", line: 3 },
			],
		});

		expect(diagnostic.filePath).toBe(path.resolve("/proj", "go.mod"));
	});

	it("reads a stream with text between values as no report", () => {
		expect(parseGovulncheckJson(`${CONFIG}\ngovulncheck: panic\n`)).toBeNull();
	});
});
