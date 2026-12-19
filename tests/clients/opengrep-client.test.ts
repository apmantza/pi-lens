import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import * as safeSpawn from "../../clients/safe-spawn.js";
import {
	OpengrepClient,
	parseOpengrepReport,
} from "../../clients/opengrep-client.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";

beforeEach(() => resetDegradationLedger());

describe("opengrep report outcomes (#2943)", () => {
	const finding = {
		check_id: "eval-probe",
		path: "src/a.js",
		start: { line: 1, col: 1 },
		end: { line: 1, col: 10 },
		extra: { message: "eval", severity: "WARNING", metadata: {} },
	};
	const clean = (results: unknown[] = [finding]) =>
		JSON.stringify({ results, errors: [], paths: { scanned: ["src/a.js"] } });
	const report = (errors: unknown[], results: unknown[] = [finding]) =>
		JSON.stringify({ results, errors, paths: { scanned: ["src/a.js"] } });
	const reportScanning = (scanned: string[], errors: unknown[]) =>
		JSON.stringify({ results: [finding], errors, paths: { scanned } });
	const touch = (root: string, ...files: string[]) => {
		for (const file of files) {
			const target = path.join(root, file);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, "");
		}
	};
	// A scan-wide warning keeps no file's retirement authority: the partial
	// run is `analyzed: false` with an empty declared set, whatever else it
	// scanned (#5906 F4).
	const noAuthority = (summary: string): Expected => ({
		...usable(true, summary),
		analyzed: false,
		coverageCount: 0,
		reason: "partial-no-paths",
	});

	type Expected = {
		success: boolean;
		reason?: string;
		summary?: string;
		partial?: true;
		// The coverage verdict itself, pinned so a guard swap (back to
		// `report.scanned.length > 0`) cannot pass silently (#5906 F3).
		analyzed?: boolean;
		findingCount: number;
		coverageCount: number;
		recordKind: "none" | "partial" | "refused";
		recordReason?: string;
	};
	type Row = {
		name: string;
		exitCode: number | null;
		report?: string | "directory";
		error?: Error;
		symlinkRoot?: boolean;
		// Fixture files the report names, created under the scan root.
		setup?: (root: string) => void;
		// The exact `analyzedFiles` the scan keeps, when the row's claim is
		// WHICH files retain retirement authority and not only how many.
		covered?: (root: string) => string[];
		expected: Expected;
	};
	const refused = (reason: string, recordReason?: string): Expected => ({
		success: false,
		reason,
		partial: undefined,
		findingCount: 0,
		coverageCount: 0,
		recordKind: "refused",
		...(recordReason ? { recordReason, summary: recordReason } : {}),
	});
	// The result's own `summary` and the ledger row's reason are the same string
	// on every failure and partial lane, so each row pins both from one value.
	const usable = (
		partial = false,
		partialReason = "invalid UTF-8",
	): Expected => ({
		success: true,
		reason: undefined,
		analyzed: true,
		...(partial ? { partial: true as const, summary: partialReason } : {}),
		...(!partial ? { partial: undefined } : {}),
		findingCount: 1,
		coverageCount: 1,
		recordKind: partial ? "partial" : "none",
		...(partial ? { recordReason: partialReason } : {}),
	});

	// A warned file whose name carries a GitHub token shape that `redactSecrets`
	// recognises (`ghp_` plus 20 or more alphanumerics).
	const tokenValue = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXabcdefghij12";
	const tokenFile = `${tokenValue}.js`;

	const outcomeRows: Row[] = [
		{
			name: "clean findings",
			exitCode: 0,
			report: clean(),
			expected: usable(),
		},
		{
			name: "clean findings through symlink root",
			exitCode: 0,
			report: clean(),
			symlinkRoot: true,
			expected: usable(),
		},
		{
			name: "clean empty results",
			exitCode: 0,
			report: clean([]),
			expected: { ...usable(), findingCount: 0, coverageCount: 1 },
		},
		{
			name: "warn PartialParsing",
			exitCode: 0,
			report: report([
				{ level: "warn", type: "PartialParsing", message: "invalid UTF-8" },
			]),
			// No path names what was skipped, so the run proves no file (#5906 F4).
			expected: noAuthority("invalid UTF-8"),
		},
		{
			name: "multiple partial parse errors keep findings and list affected files",
			exitCode: 0,
			report: report([
				{
					level: "warn",
					type: ["PartialParsing", []],
					path: "scripts/a.sh",
					message: "large source snippet\n".repeat(500),
				},
				{
					level: "warn",
					type: ["PartialParsing", []],
					path: "scripts/a.sh",
					message: "another issue",
				},
				{
					level: "warn",
					type: ["PartialParsing", []],
					path: "scripts/b.sh",
					message: "syntax issue",
				},
			]),
			expected: usable(
				true,
				"3 Opengrep warnings across 2 files: scripts/a.sh (2), scripts/b.sh (1)",
			),
		},
		{
			name: "partial file findings survive without file retirement authority",
			exitCode: 0,
			report: JSON.stringify({
				results: [finding],
				errors: [{ level: "warn", path: "src/a.js", message: "syntax" }],
				paths: { scanned: ["src/a.js"] },
			}),
			expected: {
				...usable(true, "1 Opengrep warning across 1 file: src/a.js (1)"),
				// The one scanned path is the warned path, so nothing was
				// analysed (#5906 F3): the run is partial with no coverage.
				analyzed: false,
				coverageCount: 0,
				reason: "partial-no-paths",
			},
		},
		{
			// #5906 F6: the warning summary order is locale-independent — a
			// code-unit comparison, so an ICU locale that ranks `ä` beside `a`
			// cannot reorder the rendered files.
			name: "warned paths list in code-unit order",
			exitCode: 0,
			report: report([
				{ level: "warn", path: "ä.js", message: "syntax" },
				{ level: "warn", path: "z.js", message: "syntax" },
			]),
			expected: usable(
				true,
				"2 Opengrep warnings across 2 files: z.js (1), ä.js (1)",
			),
		},
		{
			name: "mixed path and scan-wide warnings stay distinct",
			exitCode: 0,
			report: report([
				{ level: "warn", path: "scripts/a\u2028.sh", message: "syntax" },
				{ level: "warn", message: "memory pressure\rmore details" },
			]),
			expected: noAuthority(
				"2 Opengrep warnings across 1 file, 1 without a path: scripts/a .sh (1); memory pressure",
			),
		},
		{
			name: "long warning paths keep the omitted file count",
			exitCode: 0,
			report: report(
				["a", "b", "c", "d"].map((c) => ({
					level: "warn",
					path: `${c.repeat(80)}.js`,
				})),
			),
			expected: usable(
				true,
				`4 Opengrep warnings across 4 files: …${"a".repeat(56)}.js (1), …${"b".repeat(56)}.js (1), +2 more`,
			),
		},
		{
			name: "warn Out-of-memory",
			exitCode: 0,
			report: report([
				{ level: "warn", type: "Out-of-memory", message: "memory pressure" },
			]),
			expected: {
				...noAuthority("memory pressure"),
				recordReason: "memory pressure",
			},
		},
		{
			name: "error SemgrepError",
			exitCode: 0,
			report: report([
				{ level: "error", type: "SemgrepError", message: "config failed" },
			]),
			expected: refused("refused", "config failed"),
		},
		{
			// #5906 F2: a warned path spelled through a directory link and `..`
			// names what the kernel opens (`sub/target.js`), not the lexical
			// collapse (`target.js`), so it retires the same entry `paths.scanned`
			// lists. Both spellings reach one key through `realpathOrResolve`.
			name: "warned path spelled through a link and dot-dot retires the scanned entry",
			exitCode: 0,
			report: reportScanning(
				["sub/target.js", "src/a.js"],
				[{ level: "warn", path: "link/../target.js", message: "syntax" }],
			),
			setup: (root) => {
				touch(root, "sub/target.js", "src/a.js", "sub/deep/.keep");
				fs.symlinkSync(path.join(root, "sub/deep"), path.join(root, "link"));
			},
			covered: (root) => [path.join(fs.realpathSync(root), "src/a.js")],
			expected: {
				...usable(
					true,
					"1 Opengrep warning across 1 file: link/../target.js (1)",
				),
				coverageCount: 1,
			},
		},
		{
			// #5906 F2: opengrep run on Windows reports `src\a.js`; the scanned
			// list spells the same file `src/a.js`. A backslash spelling retires it.
			name: "warned path with backslash separators retires the scanned entry",
			exitCode: 0,
			report: reportScanning(
				["src/a.js", "src/b.js"],
				[{ level: "warn", path: "src\\a.js", message: "syntax" }],
			),
			setup: (root) => touch(root, "src/a.js", "src/b.js"),
			covered: (root) => [path.join(fs.realpathSync(root), "src/b.js")],
			expected: {
				...usable(true, "1 Opengrep warning across 1 file: src\\a.js (1)"),
				coverageCount: 1,
			},
		},
		{
			// #5906: the warned label reaches `partial.reason` and the
			// degradation record, so it is redacted before the display cut. The
			// coverage key is still the raw spelling: the token-named file retires
			// its scanned entry and only `src/b.js` stays covered.
			name: "warned path naming a token redacts the label and retires the scanned entry",
			exitCode: 0,
			report: reportScanning(
				[tokenFile, "src/b.js"],
				[{ level: "warn", path: tokenFile, message: "syntax" }],
			),
			setup: (root) => touch(root, tokenFile, "src/b.js"),
			covered: (root) => [path.join(fs.realpathSync(root), "src/b.js")],
			expected: {
				...usable(
					true,
					"1 Opengrep warning across 1 file: [REDACTED:github-token].js (1)",
				),
				coverageCount: 1,
			},
		},
		{
			// #5906: a pathless warning's message is the whole summary, so a
			// token-shaped string in it is redacted before it reaches `partial.reason`.
			name: "message of a pathless token warning redacts as the summary",
			exitCode: 0,
			report: report([
				{ level: "warn", message: `token ${tokenValue} in config` },
			]),
			expected: noAuthority("token [REDACTED:github-token] in config"),
		},
		{
			// #5906: the same message reaches `partial.reason` through the 40-char
			// `tail` after a path-named warning. The token starts at offset 17, so
			// the cut keeps `ghp_` plus 19 suffix characters: below the redactor's
			// 20-character minimum. A redaction that ran after the cut would miss it.
			name: "tail after a path warning redacts a pathless token first",
			exitCode: 0,
			report: report([
				{ level: "warn", path: "scripts/a.sh", message: "syntax" },
				{
					level: "warn",
					message: `${"x".repeat(16)} ${tokenValue} in config`,
				},
			]),
			expected: noAuthority(
				"2 Opengrep warnings across 1 file, 1 without a path: scripts/a.sh (1); xxxxxxxxxxxxxxxx [REDACTED:github-token]",
			),
		},
		{
			// #5906 F4: a warning that names its file only in `spans[].file`
			// retires that file, not the whole run.
			name: "warning naming its file only in spans retires that file",
			exitCode: 0,
			report: reportScanning(
				["src/a.js", "src/b.js"],
				[
					{
						level: "warn",
						type: ["PartialParsing", []],
						spans: [{ file: "src/a.js" }],
						message: "syntax",
					},
				],
			),
			setup: (root) => touch(root, "src/a.js", "src/b.js"),
			covered: (root) => [path.join(fs.realpathSync(root), "src/b.js")],
			expected: {
				...usable(true, "1 Opengrep warning across 1 file: src/a.js (1)"),
				coverageCount: 1,
			},
		},
		{
			// #5906 F4: semgrep-shaped warnings carry the file in `path` AND in
			// `spans[].file`; the one warning counts the one file once.
			name: "warning naming its file in path and spans counts the file once",
			exitCode: 0,
			report: reportScanning(
				["src/a.js", "src/b.js"],
				[
					{
						level: "warn",
						path: "src/a.js",
						spans: [{ file: "src/a.js" }],
						message: "syntax",
					},
				],
			),
			setup: (root) => touch(root, "src/a.js", "src/b.js"),
			covered: (root) => [path.join(fs.realpathSync(root), "src/b.js")],
			expected: {
				...usable(true, "1 Opengrep warning across 1 file: src/a.js (1)"),
				coverageCount: 1,
			},
		},
		{
			// #5906 F4: a warning no `path` and no `spans[].file` locates is a
			// scan-wide shape the client does not recognise, so the run is
			// partial and retires nothing, even with other files scanned.
			name: "pathless warning leaves no file retirement authority",
			exitCode: 0,
			report: reportScanning(
				["src/a.js", "src/b.js"],
				[{ level: "warn", type: "Out-of-memory", message: "memory pressure" }],
			),
			setup: (root) => touch(root, "src/a.js", "src/b.js"),
			covered: () => [],
			expected: {
				...noAuthority("memory pressure"),
				recordReason: "memory pressure",
			},
		},
		{
			// #5906 F4: `spans` that carry no usable `file` locate nothing.
			name: "warning with unrecognised spans leaves no file retirement authority",
			exitCode: 0,
			report: reportScanning(
				["src/a.js", "src/b.js"],
				[
					{
						level: "warn",
						spans: [null, { file: 3 }, { file: "" }, "src/a.js"],
						message: "syntax",
					},
				],
			),
			setup: (root) => touch(root, "src/a.js", "src/b.js"),
			covered: () => [],
			expected: noAuthority("syntax"),
		},
		{
			name: "warn then error",
			exitCode: 0,
			report: report([
				{ level: "warn", message: "warning" },
				{ level: "warn", message: "warning 2" },
				{ level: "error", message: "fatal error" },
			]),
			expected: refused("refused", "fatal error"),
		},
		{
			name: "null error entry",
			exitCode: 0,
			report: report([null]),
			expected: refused("refused", "unrecognised opengrep error entry"),
		},
		{
			name: "unclassified object",
			exitCode: 0,
			report: report([{ code: 2, type: "SemgrepError" }]),
			expected: refused("refused", "unrecognised opengrep error entry"),
		},
		{
			name: "bare string error",
			exitCode: 0,
			report: report(["failure text"]),
			expected: refused("refused", "failure text"),
		},
		{
			name: "info error",
			exitCode: 0,
			report: report([{ level: "info", message: "informational" }]),
			expected: refused("refused", "informational"),
		},
		{
			name: "fatal error",
			exitCode: 0,
			report: report([{ level: "fatal", message: "fatal" }]),
			expected: refused("refused", "fatal"),
		},
		{
			name: "uppercase WARN",
			exitCode: 0,
			report: report([{ level: "WARN", message: "uppercase warning" }]),
			expected: refused("refused", "uppercase warning"),
		},
		{
			name: "truncated JSON",
			exitCode: 0,
			report: '{"results":[',
			expected: refused("refused", "unparseable opengrep report"),
		},
		{
			name: "missing result and error arrays",
			exitCode: 0,
			report: "{}",
			expected: refused("refused", "unparseable opengrep report"),
		},
		// #5411: gitleaks and trivy parse a complete report whatever the exit
		// status (`runReportScan`); opengrep refused it, so the same report and
		// exit read as a scan for two scanners and as a refusal for the third.
		{
			name: "clean report exit 2",
			exitCode: 2,
			report: clean(),
			expected: usable(),
		},
		{
			name: "clean report exit 1",
			exitCode: 1,
			report: clean(),
			expected: usable(),
		},
		{
			name: "fatal error report exit 2",
			exitCode: 2,
			report: report([{ level: "error", message: "fatal" }]),
			expected: refused("refused", "fatal"),
		},
		{
			// #5411: a non-zero exit that left no report did not scan, and the
			// reason now carries the shared `formatToolFailure` wording (#1816),
			// which names the exit status instead of whatever the CLI happened to
			// print last.
			name: "exit 137 without report",
			exitCode: 137,
			expected: {
				...refused("no-report"),
				summary:
					"opengrep exited 137 with no report file: no report produced [report-missing]",
				recordReason:
					"opengrep exited 137 with no report file: no report produced [report-missing]",
			},
		},
		{
			// #5411: the cell that divided the report scanners. A CLI that exits 0
			// without writing its report is an empty run for gitleaks, trivy and
			// jscpd, and opengrep read it as a refusal. One verdict: a successful
			// empty scan, with no degradation row (an empty run is not a
			// degradation) and no coverage claim, so `fresh-fetch` still renders
			// `opengrep — not run (no report produced)`.
			name: "missing report",
			exitCode: 0,
			expected: {
				success: true,
				reason: undefined,
				partial: undefined,
				analyzed: false,
				summary: "no report produced",
				findingCount: 0,
				coverageCount: 0,
				recordKind: "none",
			},
		},
		{
			name: "spawn ENOENT",
			exitCode: null,
			error: new Error("spawn opengrep ENOENT"),
			expected: refused("spawn-failed", "spawn: spawn opengrep ENOENT"),
		},
		{
			name: "directory report path",
			exitCode: 0,
			report: "directory",
			expected: refused(
				"crashed",
				"EISDIR: illegal operation on a directory, read",
			),
		},
	];

	it.each(outcomeRows)(
		"classifies $name through the real client",
		async (row) => {
			const root = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-p2943-client-"),
			);
			const scanRoot = row.symlinkRoot ? `${root}-link` : root;
			if (row.symlinkRoot) fs.symlinkSync(root, scanRoot, "dir");
			row.setup?.(root);
			vi.spyOn(safeSpawn, "safeSpawnAsync").mockImplementationOnce(
				async (_command, args: string[], options) => {
					// The target is the relative `.` (#5500) and the spawn cwd the real root.
					if (row.symlinkRoot) {
						expect(args.at(-1)).toBe(".");
						expect(options?.cwd).toBe(root);
					}
					const reportPath = args[args.indexOf("--json-output") + 1];
					if (row.report === "directory") fs.mkdirSync(reportPath);
					else if (row.report) fs.writeFileSync(reportPath, row.report);
					return {
						status: row.exitCode,
						stdout: "",
						stderr: row.name.includes("report") ? "no report produced" : "",
						...(row.error
							? { error: row.error, failure: "spawn" as const }
							: {}),
					};
				},
			);
			try {
				const client = new OpengrepClient();
				client.ensureAvailable = vi.fn().mockResolvedValue(true);
				const result = await client.scan(scanRoot);
				const records = getDegradationSummary();
				const actual = {
					success: result.success,
					reason: result.reason,
					summary: result.summary,
					partial: result.partial,
					analyzed: result.analyzed,
					findingCount: result.findings.length,
					coverageCount: result.analyzedFiles?.length ?? 0,
					recordKind:
						records.length === 0
							? "none"
							: records[0].kind === "opengrep-partial-scan"
								? "partial"
								: "refused",
					recordReason: records[0]?.latestReasons[0]?.reason,
				};
				expect(actual).toEqual(row.expected);
				if (row.covered)
					expect(result.analyzedFiles).toEqual(row.covered(root));
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
				if (row.symlinkRoot) fs.rmSync(scanRoot, { force: true });
			}
		},
	);

	it("an absolute warned path retires its scanned entry", async () => {
		// #5906 F2: an absolute warned path is its own spelling, not a suffix of
		// the root; joined to the root it would miss the file and leave it
		// covered.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-p5906-abs-"));
		touch(root, "src/a.js", "src/b.js");
		const warned = path.join(fs.realpathSync(root), "src/a.js");
		vi.spyOn(safeSpawn, "safeSpawnAsync").mockImplementationOnce(
			async (_command, args: string[]) => {
				fs.writeFileSync(
					args[args.indexOf("--json-output") + 1],
					reportScanning(
						["src/a.js", "src/b.js"],
						[{ level: "warn", path: warned, message: "syntax" }],
					),
				);
				return { status: 0, stdout: "", stderr: "" };
			},
		);
		try {
			const client = new OpengrepClient();
			client.ensureAvailable = vi.fn().mockResolvedValue(true);
			const result = await client.scan(root);
			expect(result.analyzedFiles).toEqual([
				path.join(fs.realpathSync(root), "src/b.js"),
			]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

/**
 * #591 review: opengrep's LSP mode does NOT honor `// nosemgrep` natively
 * (that's exactly why `isNosemgrepSuppressed`/`applyAuxiliarySuppressions`
 * exist — #441/#586/#587 — as pi-lens's own filter for the LSP path). Before
 * assuming the CLI `scan --json` path is fine "because it's the real engine",
 * this was verified empirically against the real installed opengrep 1.25.0
 * binary: a fixture with a `subprocess.call(cmd, shell=True)`/`eval(cmd)`
 * finding annotated `# nosemgrep` / `// nosemgrep`, and an identical
 * unannotated twin below it. Ran `opengrep scan --config auto --json
 * --json-output <file>` for real; the raw JSON below is the CAPTURED,
 * unedited report — only the annotated line's finding is absent from
 * `results`. Conclusion: the CLI scan engine suppresses `nosemgrep`-annotated
 * findings itself, before they ever reach `--json` output, so
 * `opengrepResultToProjectDiagnostics` needs no suppression filtering of its
 * own (unlike the LSP path).
 */
describe("opengrep CLI honors `nosemgrep` natively — no pi-lens-side filtering needed (#584/#591)", () => {
	it("Python fixture: `subprocess.call(cmd, shell=True)  # nosemgrep` (line 4) is absent; the unannotated twin (line 7) is the only result", () => {
		// Captured verbatim from a real `opengrep scan --config auto --json
		// --json-output` run against:
		//   import subprocess
		//   def run_flagged(cmd):
		//       subprocess.call(cmd, shell=True)  # nosemgrep
		//   def run_unflagged(cmd):
		//       subprocess.call(cmd, shell=True)
		const raw =
			'{"version":"1.25.0","results":[{"check_id":"python.lang.security.audit.subprocess-shell-true.subprocess-shell-true","path":"fixture\\\\nosemgrep_test.py","start":{"line":7,"col":32,"offset":147},"end":{"line":7,"col":36,"offset":151},"extra":{"metavars":{"$FUNC":{"start":{"line":7,"col":16,"offset":131},"end":{"line":7,"col":20,"offset":135},"abstract_content":"call"},"$TRUE":{"start":{"line":7,"col":32,"offset":147},"end":{"line":7,"col":36,"offset":151},"abstract_content":"True"}},"message":"Found \'subprocess\' function \'call\' with \'shell=True\'. This is dangerous because this call will spawn the command using a shell process. Doing so propagates current shell settings and variables, which makes it much easier for a malicious actor to execute commands. Use \'shell=False\' instead.","fix":"False","metadata":{"cwe":["CWE-78: Improper Neutralization of Special Elements used in an OS Command (\'OS Command Injection\')"]},"severity":"ERROR","fingerprint":"563338bfedb79060e8af35a7cdfc9bfbb14142a1cbac24b9526a443e8dde76ee59b35bc235e7b56ccc37f7181e9a680f36c8aa5292976f40490ca7087f9f82b6_1","lines":"    subprocess.call(cmd, shell=True)","is_ignored":false,"validation_state":"NO_VALIDATOR","engine_kind":"OSS"}}],"errors":[],"paths":{"scanned":["fixture\\\\nosemgrep_test.py"]},"interfile_languages_used":[],"skipped_rules":[]}';
		const findings = parseOpengrepReport(raw);
		expect(findings).toHaveLength(1);
		expect(findings[0].startLine).toBe(7); // the UNANNOTATED line — line 4 never appears
	});

	it("JS fixture: `eval(cmd); // nosemgrep` (line 2) is absent; the unannotated twin (line 5) is the only result", () => {
		// Captured verbatim from a real `opengrep scan --config auto --json
		// --json-output` run against:
		//   function run(cmd) {
		//     eval(cmd); // nosemgrep
		//   }
		//   function run2(cmd) {
		//     eval(cmd);
		//   }
		const raw =
			'{"version":"1.25.0","results":[{"check_id":"javascript.browser.security.eval-detected.eval-detected","path":"fixture\\\\nosemgrep_test.js","start":{"line":5,"col":3,"offset":71},"end":{"line":5,"col":12,"offset":80},"extra":{"metavars":{},"message":"Detected the use of eval().","metadata":{"cwe":["CWE-95: Improper Neutralization of Directives in Dynamically Evaluated Code (\'Eval Injection\')"]},"severity":"WARNING","fingerprint":"9c3a5e269ca7564bd58880de2bbd2cce77b1d667ee54660b15d77ffe26bce8b04e3b26229e2692e5c8e8fe637fccd559e3e3c36dc3ae62e2ec5fae49b72a0596_1","lines":"  eval(cmd);","is_ignored":false,"validation_state":"NO_VALIDATOR","engine_kind":"OSS"}}],"errors":[],"paths":{"scanned":["fixture\\\\nosemgrep_test.js"]},"interfile_languages_used":[],"skipped_rules":[]}';
		const findings = parseOpengrepReport(raw);
		expect(findings).toHaveLength(1);
		expect(findings[0].startLine).toBe(5); // the UNANNOTATED line — line 2 never appears
	});
});

describe("parseOpengrepReport (#584)", () => {
	it("returns an empty list for empty / whitespace input", () => {
		expect(parseOpengrepReport("")).toEqual([]);
		expect(parseOpengrepReport("   \n\n")).toEqual([]);
	});

	it("returns an empty list for a clean scan (empty results array)", () => {
		// Real shape from a clean `opengrep scan --json` run (verified against
		// the installed 1.25.0 binary).
		const raw = JSON.stringify({
			version: "1.25.0",
			results: [],
			errors: [],
			paths: { scanned: ["fixture/test.js"] },
		});
		expect(parseOpengrepReport(raw)).toEqual([]);
	});

	it("returns [] for malformed JSON rather than throwing", () => {
		expect(parseOpengrepReport("{not valid")).toEqual([]);
	});

	it("returns [] when `results` is missing or not an array", () => {
		expect(parseOpengrepReport('{"version":"1.25.0"}')).toEqual([]);
		expect(parseOpengrepReport('{"results":"oops"}')).toEqual([]);
	});

	it("maps opengrep's real finding shape (semgrep-compatible JSON) into the structured form", () => {
		// Captured verbatim (trimmed) from a real `opengrep scan --config auto
		// --json` run against a fixture with `subprocess.call(cmd, shell=True)`.
		const raw = JSON.stringify({
			version: "1.25.0",
			results: [
				{
					check_id:
						"python.lang.security.audit.subprocess-shell-true.subprocess-shell-true",
					path: "fixture/test.py",
					start: { line: 3, col: 32, offset: 63 },
					end: { line: 3, col: 36, offset: 67 },
					extra: {
						message:
							"Found 'subprocess' function 'call' with 'shell=True'. This is dangerous.",
						severity: "ERROR",
						metadata: {
							cwe: [
								"CWE-78: Improper Neutralization of Special Elements used in an OS Command ('OS Command Injection')",
							],
							owasp: ["A01:2017 - Injection"],
						},
						fingerprint: "abc123",
					},
				},
			],
			errors: [],
			paths: { scanned: ["fixture/test.py"] },
		});
		const findings = parseOpengrepReport(raw);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			checkId:
				"python.lang.security.audit.subprocess-shell-true.subprocess-shell-true",
			path: "fixture/test.py",
			startLine: 3,
			startCol: 32,
			endLine: 3,
			endCol: 36,
			message:
				"Found 'subprocess' function 'call' with 'shell=True'. This is dangerous.",
			severity: "ERROR",
			cwe: [
				"CWE-78: Improper Neutralization of Special Elements used in an OS Command ('OS Command Injection')",
			],
		});
	});

	it("skips entries missing the required fields (check_id / path / start.line)", () => {
		const raw = JSON.stringify({
			results: [
				{ check_id: "valid", path: "a.py", start: { line: 1 } },
				{ path: "missing-check-id.py", start: { line: 2 } },
				{ check_id: "missing-path", start: { line: 3 } },
				{ check_id: "missing-start", path: "b.py" },
				{ check_id: "non-numeric-line", path: "c.py", start: { line: "oops" } },
			],
		});
		const findings = parseOpengrepReport(raw);
		expect(findings).toHaveLength(1);
		expect(findings[0].checkId).toBe("valid");
	});

	it("defaults severity to WARNING and message to a placeholder when extra is missing", () => {
		const raw = JSON.stringify({
			results: [{ check_id: "minimal", path: "x.py", start: { line: 1 } }],
		});
		const findings = parseOpengrepReport(raw);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({
			checkId: "minimal",
			path: "x.py",
			startLine: 1,
			severity: "WARNING",
			message: "opengrep finding",
		});
		expect(findings[0].cwe).toBeUndefined();
	});

	it("preserves multiple findings in order", () => {
		const raw = JSON.stringify({
			results: [
				{ check_id: "rule-a", path: "x.py", start: { line: 1 } },
				{ check_id: "rule-b", path: "y.py", start: { line: 2 } },
				{ check_id: "rule-c", path: "z.py", start: { line: 3 } },
			],
		});
		const findings = parseOpengrepReport(raw);
		expect(findings.map((f) => f.checkId)).toEqual([
			"rule-a",
			"rule-b",
			"rule-c",
		]);
	});

	it("falls back endLine/endCol to start when `end` is absent", () => {
		const raw = JSON.stringify({
			results: [
				{ check_id: "no-end", path: "x.py", start: { line: 5, col: 3 } },
			],
		});
		const findings = parseOpengrepReport(raw);
		expect(findings[0]).toMatchObject({ endLine: 5, endCol: 1, startCol: 3 });
	});
});

describe("opengrep coverage evidence (#2887)", () => {
	it("real client transports paths.scanned as analyzedFiles", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-opengrep-"));
		const client = new OpengrepClient();
		client.ensureAvailable = vi.fn().mockResolvedValue(true);
		vi.spyOn(safeSpawn, "safeSpawnAsync").mockImplementationOnce(
			async (_command, args: string[]) => {
				const report = args[args.indexOf("--json-output") + 1];
				fs.writeFileSync(
					report,
					JSON.stringify({ results: [], paths: { scanned: ["src/a.py"] } }),
				);
				return { status: 0, stdout: "", stderr: "" };
			},
		);
		try {
			const result = await client.scan(root);
			expect(result.analyzed).toBe(true);
			expect(result.analyzedFiles).toEqual([path.resolve(root, "src/a.py")]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
