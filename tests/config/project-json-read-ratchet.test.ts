/**
 * #5980: project JSON reads go through the one reader.
 *
 * Recurrence: `tsconfig.json` and `.pi-lens.json` were parsed with a bare
 * `JSON.parse(fs.readFileSync(...))`, which throws on the U+FEFF Visual Studio
 * and Windows PowerShell 5.1 write, and about twenty sibling sites did the same
 * behind a bare `catch`, so a BOM file read as "no config". The reader
 * (`clients/json-cache-read.ts`) strips the BOM and names UTF-16 as its own
 * state. This ratchet keeps a twenty-first site from landing outside it.
 *
 * What it checks and what it does not: `tests/support/project-json-read-scan.ts`
 * decides per file, with no value tracing. A file that can hold file text and
 * uses `JSON` for anything but `stringify` needs a row here that pins the
 * count of such uses and says why the text is not a user-owned project file.
 * A row is for a file pi-lens writes itself (its caches, records, locks and
 * state), for text that is not a file at all (a tool's stdout, a network body,
 * a line of an NDJSON stream), or for a text decoder that never reads a path
 * (`parseJsonc`). A user-owned file (`tsconfig.json`, `package.json`,
 * `.pi-lens.json`) never gets a row: it goes through the reader.
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	type FileJsonScan,
	isUnadmittedShape,
	scanFileSource,
} from "../support/project-json-read-scan.js";
import {
	assertNonEmptyScan,
	assertSortedRegistry,
	listSourceFiles,
	readWalkedFile,
	relativePosix,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ROOTS = ["clients", "tools", "mcp"].map((dir) =>
	path.join(REPO_ROOT, dir),
);
const ROOT_FILES = ["index.ts"];

interface Row {
	/** Repo-relative posix path. */
	readonly file: string;
	/** The exact number of non-`stringify` uses of `JSON` the file holds. */
	readonly uses: number;
	/** Why none of them parses a user-owned project file. */
	readonly reason: string;
}

/** A file pi-lens writes itself, as UTF-8 JSON: no user or tool edits it. */
const OWN = "pi-lens writes this file itself as UTF-8 JSON";
/** Text that never was a file: a tool's stdout, a network body, a stream line. */
const NOT_A_FILE = "parses process output, a network body or a stream line";

const ROWS: readonly Row[] = [
	{
		file: "clients/actionable-warnings.ts",
		uses: 1,
		reason: OWN + " (the suppression state, handed in as text)",
	},
	{
		file: "clients/ast-grep-client.ts",
		uses: 1,
		reason: NOT_A_FILE + " (ast-grep outline stdout)",
	},
	{
		file: "clients/bounded-pid-file-lock.ts",
		uses: 3,
		reason: OWN + " (the lock owner record)",
	},
	{
		file: "clients/build-identity.ts",
		uses: 1,
		reason: OWN + " (pi-lens's own shipped package.json, never the project's)",
	},
	{
		file: "clients/call-graph.ts",
		uses: 1,
		reason: OWN + " (the call-graph cache)",
	},
	{
		file: "clients/codebase-model.ts",
		uses: 1,
		reason: OWN + " (the codebase-model cache)",
	},
	{
		file: "clients/dependency-checker.ts",
		uses: 1,
		reason: NOT_A_FILE + " (madge stdout)",
	},
	{
		file: "clients/diagnostic-dispositions.ts",
		uses: 2,
		reason: OWN + " (the disposition state file)",
	},
	{
		file: "clients/dispatch/runners/helm-render.ts",
		uses: 1,
		reason: NOT_A_FILE + " (trivy stdout over a rendered chart)",
	},
	{
		file: "clients/dispatch/runners/phpstan.ts",
		uses: 2,
		reason: NOT_A_FILE + " (phpstan analyse and dump-parameters stdout)",
	},
	{
		file: "clients/dispatch/runners/psscriptanalyzer.ts",
		uses: 1,
		reason: NOT_A_FILE + " (PSScriptAnalyzer stdout)",
	},
	{
		file: "clients/dispatch/runners/trivy-config.ts",
		uses: 1,
		reason: NOT_A_FILE + " (trivy config stdout)",
	},
	{
		file: "clients/fix-worklog.ts",
		uses: 1,
		reason: OWN + " (the fix worklog, one JSON object per line)",
	},
	{
		file: "clients/govulncheck-client.ts",
		uses: 2,
		reason: NOT_A_FILE + " (govulncheck JSON stream on stdout)",
	},
	{
		file: "clients/grammar-source.ts",
		uses: 1,
		reason: OWN + " (the grammar manifest shipped inside the package)",
	},
	{
		file: "clients/install-diagnostics.ts",
		uses: 1,
		reason: OWN + " (pi-lens's own shipped package.json, never the project's)",
	},
	{
		file: "clients/installer/index.ts",
		uses: 7,
		reason:
			"pi-lens writes it itself (install lock, probe cache, managed package.json) or not a file (GitHub release JSON)",
	},
	{
		file: "clients/installer/managed-tool-refresh.ts",
		uses: 2,
		reason: OWN + " (the refresh state and the managed tool's package.json)",
	},
	{
		file: "clients/instance-reaper.ts",
		uses: 1,
		reason: OWN + " (the orphan-backstop stamp)",
	},
	{
		file: "clients/instance-registry.ts",
		uses: 1,
		reason: OWN + " (the instance registry)",
	},
	{
		file: "clients/json-cache-read.ts",
		uses: 3,
		reason:
			"the reader: every decode of file text (BOM strip, UTF-16 refusal) happens here before its parse",
	},
	{
		file: "clients/knip-client.ts",
		uses: 1,
		reason: NOT_A_FILE + " (knip stdout)",
	},
	{
		file: "clients/mcp/ipc.ts",
		uses: 3,
		reason:
			"pi-lens writes it itself (the turn-end status file) or not a file (warm socket lines)",
	},
	{
		file: "clients/mcp/review.ts",
		uses: 1,
		reason: NOT_A_FILE + " (the analyze CLI's stdout)",
	},
	{
		file: "clients/metrics-history.ts",
		uses: 1,
		reason: OWN + " (the metrics history)",
	},
	{
		file: "clients/mutation-attribution.ts",
		uses: 1,
		reason: OWN + " (the mutation attribution file)",
	},
	{
		file: "clients/performance-report.ts",
		uses: 1,
		reason: OWN + " (one line of pi-lens's latency log)",
	},
	{
		file: "clients/project-changes.ts",
		uses: 1,
		reason: OWN + " (one line of the change log)",
	},
	{
		file: "clients/project-snapshot.ts",
		uses: 3,
		reason: OWN + " (the project snapshot, gzip body and narrowed text)",
	},
	{
		file: "clients/read-guard-branch.ts",
		uses: 1,
		reason:
			"the host writes this file: the header line of a pi session JSONL, UTF-8 by construction",
	},
	{
		file: "clients/recent-touches.ts",
		uses: 1,
		reason: OWN + " (the recent-touches record)",
	},
	{
		file: "clients/report-scan.ts",
		uses: 1,
		reason:
			"a scanner report pi-lens asks the tool to write into its own scratch directory, per run",
	},
	{
		file: "clients/review-graph/builder.ts",
		uses: 2,
		reason: OWN + " (the gzip graph cache and checkpoint)",
	},
	{
		file: "clients/review-graph/tsconfig-paths.ts",
		uses: 1,
		reason:
			"parseJsonc, the JSONC text decoder: it takes text, never a path, and strips a BOM itself; each file read reaches it through readProjectJson",
	},
	{
		file: "clients/ruff-client.ts",
		uses: 1,
		reason: NOT_A_FILE + " (ruff stdout)",
	},
	{
		file: "clients/sg-runner.ts",
		uses: 1,
		reason: NOT_A_FILE + " (ast-grep stdout)",
	},
	{
		file: "clients/smells-rollup.ts",
		uses: 1,
		reason: OWN + " (one line of pi-lens's smell log)",
	},
	{
		file: "clients/test-runner-client.ts",
		uses: 1,
		reason: NOT_A_FILE + " (a test runner's JSON stdout)",
	},
	{
		file: "index.ts",
		uses: 1,
		reason:
			"the .tsbuildinfo tsc wrote: a build artifact, never hand-authored, and tsc writes it without a byte order mark",
	},
	{
		file: "mcp/server.ts",
		uses: 3,
		reason:
			NOT_A_FILE +
			" (JSON-RPC and warm-socket lines on stdin and sockets) or pi-lens's own shipped package.json, never the project's",
	},
];

const MIN_REASON_LENGTH = 12;

function scanTree(): Map<string, FileJsonScan> {
	const scans = new Map<string, FileJsonScan>();
	const files = [
		...ROOTS.flatMap((root) => listSourceFiles(root)),
		...ROOT_FILES.map((file) => path.join(REPO_ROOT, file)),
	];
	assertNonEmptyScan("project JSON read ratchet", files.length, 300);
	for (const absolute of files) {
		const source = readWalkedFile(absolute);
		if (source === undefined) continue;
		scans.set(relativePosix(REPO_ROOT, absolute), scanFileSource(source));
	}
	return scans;
}

describe("project JSON reads go through the reader (#5980)", () => {
	it(
		"admits a file that can read and parses JSON only through a pinned, reasoned row",
		() => {
			const scans = scanTree();
			const rows = new Map(ROWS.map((row) => [row.file, row]));
			const unadmitted: string[] = [];
			for (const [file, scan] of scans) {
				if (!isUnadmittedShape(scan)) continue;
				const row = rows.get(file);
				if (row === undefined) {
					unadmitted.push(
						`${file}: ${scan.sinks.length} use(s) of JSON in a file that ${scan.readReasons.join(", ")}; ` +
							`line ${scan.sinks[0]?.line}: ${scan.sinks[0]?.text}`,
					);
				} else if (row.uses !== scan.sinks.length) {
					unadmitted.push(
						`${file}: row pins ${row.uses} use(s) of JSON, the file holds ${scan.sinks.length}`,
					);
				}
			}
			expect(unadmitted).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"keeps the registry sorted, reasoned and free of stale rows",
		() => {
			assertSortedRegistry(
				"project JSON read rows",
				ROWS.map((row) => row.file),
			);
			const scans = scanTree();
			const stale: string[] = [];
			for (const row of ROWS) {
				const scan = scans.get(row.file);
				if (scan === undefined) {
					stale.push(`${row.file}: no such file in the scanned tree`);
				} else if (!isUnadmittedShape(scan)) {
					stale.push(
						`${row.file}: the file no longer both reads and uses JSON; delete the row`,
					);
				}
				if (row.reason.trim().length < MIN_REASON_LENGTH) {
					stale.push(`${row.file}: the reason is blank or too short`);
				}
			}
			expect(stale).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);
});

// Recurrence (#5980 and AGENTS.md shape 69): a detector that lists the
// spellings it knows passes the next one. Each plant below is a spelling the
// scan's author did not design a pattern for; every one must still be a hit.
describe("plants a project JSON read in spellings the scan never listed", () => {
	const hit = (source: string): boolean =>
		isUnadmittedShape(scanFileSource(source));

	it("sees the plain read-and-parse", () => {
		expect(
			hit(
				[
					'import * as fs from "node:fs";',
					'export const load = (p: string) => JSON.parse(fs.readFileSync(p, "utf8"));',
				].join("\n"),
			),
		).toBe(true);
	});

	it("sees an alias of JSON.parse", () => {
		expect(
			hit(
				[
					'import { readFileSync } from "node:fs";',
					"const parse = JSON.parse;",
					'export const load = (p: string) => parse(readFileSync(p, "utf8"));',
				].join("\n"),
			),
		).toBe(true);
	});

	it("sees an indirect read called through another binding", () => {
		expect(
			hit(
				[
					'import * as fs from "node:fs";',
					"const read = fs.readFileSync;",
					'export const load = (p: string) => JSON.parse(read(p, "utf8"));',
				].join("\n"),
			),
		).toBe(true);
	});

	it("sees a value reached through another binding", () => {
		expect(
			hit(
				[
					'import * as fs from "node:fs";',
					"export function load(p: string) {",
					'\tconst text = fs.readFileSync(p, "utf8");',
					"\tconst copy = text;",
					"\treturn JSON.parse(copy);",
					"}",
				].join("\n"),
			),
		).toBe(true);
	});

	it("sees a computed member key on JSON", () => {
		expect(
			hit(
				[
					'import * as fs from "node:fs";',
					'export const load = (p: string) => JSON["parse"](fs.readFileSync(p, "utf8"));',
				].join("\n"),
			),
		).toBe(true);
	});

	it("sees JSON.parse passed as a callback and JSON aliased to another name", () => {
		expect(
			hit(
				[
					'import * as fs from "node:fs";',
					"export const all = (a: string[]) => a.map(JSON.parse);",
				].join("\n"),
			),
		).toBe(true);
		expect(
			hit(
				[
					'import * as fs from "node:fs";',
					"const J = JSON;",
					"export const load = (t: string) => J.parse(t);",
				].join("\n"),
			),
		).toBe(true);
	});

	it("sees a file that loads fs through a dynamic or computed specifier", () => {
		expect(
			hit(
				[
					"export async function load(p: string) {",
					'\tconst fs = await import("node:fs");',
					'\treturn JSON.parse(fs.readFileSync(p, "utf8"));',
					"}",
				].join("\n"),
			),
		).toBe(true);
		expect(
			hit(
				[
					'const name = ["f", "s"].join("");',
					"const fs = require(name);",
					// No read-named identifier: only the computed `require` says this
					// file can read, so the COMPUTED_LOAD arm is what keeps it a hit.
					'export const load = (p: string) => JSON.parse(fs.slurp(p, "utf8"));',
				].join("\n"),
			),
		).toBe(true);
	});

	it("sees a read through a helper whose name holds read and Text, File or Sync", () => {
		expect(
			hit(
				[
					'import { readTextIfExists } from "./helpers.js";',
					'export const load = (p: string) => JSON.parse(readTextIfExists(p) ?? "{}");',
				].join("\n"),
			),
		).toBe(true);
	});

	it("ignores a comment or a string that only names the pattern", () => {
		expect(
			hit(
				[
					'import * as fs from "node:fs";',
					"// JSON.parse(fs.readFileSync(p)) would read a BOM as a syntax error",
					'export const note = "JSON.parse(readFileSync(p))";',
					"export const text = fs.existsSync;",
				].join("\n"),
			),
		).toBe(false);
	});

	it("admits JSON.stringify, which reads nothing", () => {
		expect(
			hit(
				[
					'import * as fs from "node:fs";',
					"export const save = (p: string, v: unknown) => fs.writeFileSync(p, JSON.stringify(v));",
				].join("\n"),
			),
		).toBe(false);
	});

	// Named residual, an admitted form that is too broad: a file that imports no
	// fs and names no read function, parsing text another module read. The read
	// is the other module's, and it is scanned there.
	it("admits a parse in a file that holds no file text of its own", () => {
		expect(
			hit("export const parseOutput = (stdout: string) => JSON.parse(stdout);"),
		).toBe(false);
	});
});
