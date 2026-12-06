/**
 * opengrep CLI client for pi-lens — bulk/full-workspace project-diagnostics
 * extractor (#584).
 *
 * opengrep already runs as an always-on LSP auxiliary (`clients/lsp/server.ts`
 * `OpengrepServer`) for real-time per-edit feedback, and this client does NOT
 * touch that path. It exists solely so `lens_diagnostics mode=full` /
 * `lsp_diagnostics` full-workspace scans can read opengrep's findings from a
 * single project-wide CLI scan instead of one LSP touch per file.
 *
 * Why: opengrep has no `workspace/diagnostic` pull support (push-only, per
 * `docs/servercapabilities.md`), and `reopenOnResync: true`
 * (`clients/lsp/wait-policy/strategies.ts`) means every LSP touch already forces a
 * full re-scan of that one file — there's no incremental efficiency lost by
 * moving bulk scans off the per-file touch loop. On a full sweep the old path
 * instead paid opengrep's full per-file wait-tier budget serially, one file at
 * a time within its server group (#387's deliberate single-flight-per-server
 * serialization) — on a real 50-file sweep this produced 49/50 files reporting
 * "unconfirmed (timed out)".
 *
 * Lifecycle mirrors gitleaks/trivy/knip:
 *   - session_start scan (via `runTask`/`runHeavyweightTask` in
 *     runtime-session.ts), cached via `cacheManager`
 *   - `lens_diagnostics mode=full` reads the cache through the extractor
 *     registry (`project-diagnostics/extractors.ts`) — never launches a scan
 *   - per-edit LSP path (real-time feedback) is untouched
 *
 * Enablement mirrors the LSP server (`opengrepInitialization` in server.ts):
 * opengrep is structurally always-on — `resolveOpengrepConfig` only chooses
 * WHICH rules run (a local `.opengrep.yml`/`.semgrep.yml` rule file if
 * present, else the registry pack pi-lens refreshed into its cache, else the `auto`
 * registry ruleset, #4765), not whether it runs at all.
 *
 * `// nosemgrep` / `# nosemgrep` suppression: unlike opengrep's LSP mode
 * (which does NOT honor it natively — that gap is exactly why
 * `isNosemgrepSuppressed`/`applyAuxiliarySuppressions` exist in
 * `clients/dispatch/auxiliary-lsp.ts`, #441/#586/#587), the CLI `scan --json`
 * path DOES suppress `nosemgrep`-annotated findings itself, before they ever
 * reach `--json` output — verified empirically against the real installed
 * opengrep 1.25.0 binary (see the captured raw JSON in
 * `tests/clients/opengrep-client.test.ts`: an annotated line's finding is
 * absent from `results` while an identical unannotated twin still appears).
 * So `opengrepResultToProjectDiagnostics` deliberately applies NO suppression
 * filtering of its own — doing so would be redundant at best.
 *
 * Scope note (#1562 class fix): the CLI scan is handed `--exclude` per shared
 * scratch/cache tree (`scratch-tree-policy.ts`) so a directory that isn't
 * gitignored still doesn't reach the agent as a finding. Linked worktrees are
 * deliberately not added to that argv list: opengrep's git-mode walk already
 * skips nested checkouts, avoiding one expensive wcmatch pattern per checkout.
 *
 * Refs: #584, #111 (opengrep adoption), #387 (workspace-sweep serialization), #1562
 */

import type { AnalysedRootSignal } from "./analysed-root.js";
import * as path from "node:path";
import { resolveOpengrepConfig } from "./opengrep-config.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { stripPackRuleIdPrefix } from "./opengrep-rule-pack.js";
import { getScratchTreeDirNames } from "./scratch-tree-policy.js";
import { LEDGER_FIELD_MAX } from "./ledger-bounds.js";
import { redactSecrets } from "./redact/secrets.js";
import { realpathOrResolve, toPosix } from "./path-utils.js";
import type { ReportScanFailure, ReportScanOutcome } from "./report-scan.js";
import { runReportScan } from "./report-scan.js";
import { safeSpawnAsync } from "./safe-spawn.js";
import { SecurityScanClient } from "./security-scan-client.js";

// --- Types ---

/** A single opengrep finding location (semgrep-compatible JSON schema). */
export interface OpengrepPosition {
	line: number;
	col: number;
}

/**
 * Subset of fields opengrep emits per finding in its `--json` report. Schema
 * is semgrep-compatible (opengrep is a semgrep fork) — verified against the
 * real installed binary (opengrep 1.25.0), not assumed from upstream docs.
 */
export interface OpengrepFinding {
	checkId: string;
	path: string;
	startLine: number;
	startCol: number;
	endLine: number;
	endCol: number;
	message: string;
	severity: string;
	/** e.g. ["CWE-78: ..."] — carried through for the diagnostic message. */
	cwe?: string[];
}

export interface OpengrepResult extends AnalysedRootSignal {
	success: boolean;
	findings: OpengrepFinding[];
	scannedAt: string;
	summary?: string;
	reason?:
		| "not-installed"
		| "spawn-failed"
		| "no-report"
		| "refused"
		| "crashed"
		| "partial-no-paths";
	partial?: true;
}

const EMPTY_RESULT: Omit<OpengrepResult, "scannedAt"> = {
	success: false,
	findings: [],
};

/** How each lifecycle failure outcome spells itself in `OpengrepResult.reason`. */
const OPENGREP_FAILURE_REASONS: Record<
	ReportScanOutcome,
	"spawn-failed" | "no-report" | "crashed"
> = {
	"spawn-error": "spawn-failed",
	"no-report": "no-report",
	crashed: "crashed",
};

// opengrep loads/compiles a full rule pack (1000+ rules for `auto`) before
// scanning; generous budget for a large tree, matching trivy's CVE-DB-fetch
// allowance rather than the lighter jscpd/gitleaks scans.
const SCAN_TIMEOUT_MS = 180_000;

// --- Client ---

export class OpengrepClient extends SecurityScanClient<OpengrepResult> {
	constructor(verbose = false) {
		super("opengrep", verbose);
	}

	/**
	 * Structurally always-on (mirrors `opengrepInitialization` in
	 * `clients/lsp/server.ts`) — `resolveOpengrepConfig(cwd, { enabled: true })`
	 * only resolves WHICH rules to run, not whether opengrep runs at all.
	 * Exported as a static so callers can gate/log without constructing.
	 */
	static resolveConfig(cwd: string): ReturnType<typeof resolveOpengrepConfig> {
		return resolveOpengrepConfig(cwd, { enabled: true });
	}

	/**
	 * opengrep's top-level `--version` (no `scan` subcommand) — matches the
	 * installer's `checkArgs: ["--version"]` entry (`installer/index.ts`).
	 */
	protected doEnsureAvailable(): Promise<boolean> {
		return this.ensureViaInstaller(["--version"]);
	}

	/**
	 * Scan a directory tree with opengrep's rule set (local config, else the refreshed pack, else `auto`).
	 * Re-entrancy safe: concurrent calls against the same root share a single
	 * opengrep process (mirrors `GitleaksClient`/`JscpdClient`).
	 */
	async scan(cwd: string): Promise<OpengrepResult> {
		const targetDir = realpathOrResolve(cwd);
		const scannedAt = new Date().toISOString();

		if (!(await this.ensureAvailable())) {
			return {
				...EMPTY_RESULT,
				scannedAt,
				reason: "not-installed",
				summary: "opengrep not installed",
			};
		}

		return this.dedupeScan(targetDir, () => this.runScan(targetDir));
	}

	private runScan(cwd: string): Promise<OpengrepResult> {
		const bin = this.binaryPath ?? "opengrep";
		const resolved = OpengrepClient.resolveConfig(cwd);
		const packPath =
			resolved.source === "pack" ? resolved.configArg : undefined;
		return runReportScan<OpengrepResult>("opengrep", {
			spawn: ({ reportPath }) =>
				safeSpawnAsync(
					bin,
					[
						"scan",
						"--config",
						resolved.configArg ?? "auto",
						"--json",
						"--json-output",
						reportPath,
						// Never fail the scan on findings — this is a read, not a gate
						// (matches gitleaks's `--exit-code 0` intent).
						"--no-error",
						"--quiet",
						"--disable-version-check",
						// #1562 class fix: opengrep's own `.gitignore` respect covers the
						// common case (scratch trees are usually gitignored), but not a
						// scratch/cache tree that ISN'T (e.g. an un-gitignored worktree
						// cache) — `--exclude` is semgrep-compatible, so a slash-free
						// pattern matches that directory name anywhere in the tree,
						// independent of gitignore. Same `EXCLUDED_DIRS`-derived list
						// gitleaks/trivy use, so the three scanners can't drift apart.
						// Opengrep's git-mode walk already omits nested linked checkouts.
						// Do not turn each registration into a wcmatch pattern: hundreds of
						// patterns make the matcher quadratic and can hit its pattern limit.
						...getScratchTreeDirNames().flatMap((pattern) => [
							"--exclude",
							pattern,
						]),
						// A relative target: opengrep matches `--exclude` against the
						// path as scanned, so an absolute `cwd` made a scratch-named
						// ANCESTOR of the project exclude every file (#5500). The spawn
						// `cwd` below is the root, so `.` is the same tree.
						".",
					],
					{ cwd, timeout: SCAN_TIMEOUT_MS },
				),
			// The report's own content is the verdict, whatever the exit status
			// (#5411: the policy `runReportScan` gives gitleaks and trivy): opengrep
			// runs with `--no-error`, and an error that matters is in the report's
			// `errors`, which `readOpengrepReport` refuses or marks partial.
			parse: (raw, scannedAt, run) => {
				const report = readOpengrepReport(raw);
				if (report.verdict === "refused") {
					this.recordRefusal(cwd, report.reason, run.status);
					return {
						...EMPTY_RESULT,
						scannedAt,
						reason: "refused",
						summary: report.reason.slice(0, LEDGER_FIELD_MAX),
					};
				}
				if (report.partial) {
					recordDegradationOnce({
						kind: "opengrep-partial-scan",
						subject: cwd,
						reason: report.partial.reason,
						metadata: { status: run.status },
					});
				}
				// One key for `paths.scanned` and the warned paths (#5906 F2): the
				// spelling the report gives, joined to the root WITHOUT a lexical
				// `..` fold, so `link/../f.js` reaches the kernel as spelled and names
				// the file the OS opens. A backslash spelling (a report written on
				// Windows) is one file with its slash form: folding it can only retire
				// more, never keep a warned file covered.
				const canonical = (file: string) => {
					const spelled = toPosix(file);
					return realpathOrResolve(
						path.isAbsolute(spelled) ? spelled : `${cwd}/${spelled}`,
					);
				};
				const incomplete = new Set(report.partial?.paths.map(canonical));
				// A warning that locates no file (#5906 F4) is a shape the client
				// cannot attribute, so the whole run is partial and no scanned file
				// keeps retirement authority.
				const covered = report.partial?.unlocated
					? []
					: report.scanned
							.map(canonical)
							.filter((file) => !incomplete.has(file));
				// #2154: the one opengrep site that parsed a scan of this root.
				return {
					success: true,
					// A warning-level partial report with no covered paths (none scanned,
					// every one warned, or a warning that locates no file) proves that
					// the producer went cold. A complete empty report still proves a
					// genuine scan, so it is still "analysed" for the render layer's
					// analysed-and-found-nothing state (#2970) — but it carries no
					// FILE-level authority, which `analyzedFiles: []` below is what
					// says.
					analyzed: !report.partial || covered.length > 0,
					// #2962: the set is ALWAYS carried, empty included. "This producer
					// declared its coverage and it was zero files" and "this producer
					// declares no coverage at all" are different facts; dropping the
					// empty array collapses them into the second, and the second is
					// what hands a zero-file scan whole-root retirement authority
					// downstream (`runnerRetirementDecision`, tools/lens-diagnostics.ts).
					analyzedFiles: covered,
					...(report.partial ? { partial: true } : {}),
					...(report.partial ? { summary: report.partial.reason } : {}),
					...(report.partial && covered.length === 0
						? { reason: "partial-no-paths" as const }
						: {}),
					// The cached pack is loaded from a path, so Opengrep prefixes its rule
					// ids with it; report the registry-form id instead.
					findings: packPath
						? report.findings.map((finding) => ({
								...finding,
								checkId: stripPackRuleIdPrefix(finding.checkId, packPath),
							}))
						: report.findings,
					scannedAt,
				};
			},
			fail: (failure) =>
				failure.success
					? {
							// A zero exit that wrote no report is an empty run, and it claims
							// no coverage: `analyzed: false` and an empty declared set, so the
							// render layer shows `opengrep — not run (<summary>)` and a zero-file
							// scan never carries whole-root retirement authority (#2962).
							success: true,
							analyzed: false,
							analyzedFiles: [],
							findings: [],
							scannedAt: failure.scannedAt,
							summary: failure.summary,
						}
					: {
							success: false,
							findings: [],
							scannedAt: failure.scannedAt,
							reason: OPENGREP_FAILURE_REASONS[failure.outcome],
							summary: this.failureReason(failure),
						},
			recordFailure: (failure) =>
				this.recordRefusal(cwd, this.failureReason(failure), failure.status),
			log: this.log,
		});
	}

	/**
	 * opengrep's reason for a scan that never reached its parse: the spawn
	 * classification beside the spawn error's message when the child never ran,
	 * and the lifecycle's own `formatToolFailure` reason (#1816) for every other
	 * cell. The result's `summary` and the `opengrep-scan-refused` row carry the
	 * same string, so both read it from here.
	 */
	private failureReason(failure: ReportScanFailure): string {
		if (failure.outcome !== "spawn-error") return failure.summary;
		return `${failure.spawnFailure ?? "spawn-failed"}: ${failure.errorMessage ?? ""}`.slice(
			0,
			LEDGER_FIELD_MAX,
		);
	}

	private recordRefusal(
		cwd: string,
		reason: string,
		status: number | null | undefined,
	): void {
		recordDegradationOnce({
			kind: "opengrep-scan-refused",
			subject: cwd,
			reason,
			metadata: { status },
		});
	}
}

type ParsedOpengrepReport = {
	errors?: unknown;
	results?: unknown;
	paths?: { scanned?: unknown };
};

function readOpengrepReport(raw: string):
	| { verdict: "refused"; reason: string }
	| {
			verdict: "usable";
			partial?: { reason: string; paths: string[]; unlocated: boolean };
			findings: OpengrepFinding[];
			scanned: string[];
	  } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { verdict: "refused", reason: "unparseable opengrep report" };
	}
	if (!parsed || typeof parsed !== "object")
		return { verdict: "refused", reason: "unparseable opengrep report" };
	const report = parsed as ParsedOpengrepReport;
	if (!Array.isArray(report.results) && !Array.isArray(report.errors))
		return { verdict: "refused", reason: "unparseable opengrep report" };
	const errors = (Array.isArray(report.errors) ? report.errors : []).map(
		(error): { level?: string; message: string; paths: string[] } => {
			if (typeof error === "string") return { message: error, paths: [] };
			if (!error || typeof error !== "object")
				return { message: "unrecognised opengrep error entry", paths: [] };
			const entry = error as {
				level?: unknown;
				message?: unknown;
				path?: unknown;
				spans?: unknown;
			};
			const level = typeof entry.level === "string" ? entry.level : undefined;
			const message =
				typeof entry.message === "string" ? entry.message : undefined;
			// The files a warning names: its own `path` plus every `spans[].file`
			// (semgrep-shaped errors may carry the file only in a span). Anything
			// that is not a non-empty string locates nothing.
			const spanFiles = (Array.isArray(entry.spans) ? entry.spans : []).map(
				(span: { file?: unknown } | null) => span?.file,
			);
			const paths = [
				...new Set(
					[entry.path, ...spanFiles].flatMap((file) =>
						typeof file === "string" && file !== "" ? [file] : [],
					),
				),
			];
			return {
				...(level ? { level } : {}),
				paths,
				message: message ?? level ?? "unrecognised opengrep error entry",
			};
		},
	);
	const refusal = errors.find((error) => error.level !== "warn");
	if (refusal) return { verdict: "refused", reason: refusal.message };
	const scanned = Array.isArray(report.paths?.scanned)
		? report.paths.scanned.filter(
				(file): file is string => typeof file === "string",
			)
		: [];
	const display = (value: string) =>
		value.replace(/[\p{Cc}\u2028\u2029]/gu, " ");
	const byPath = new Map<string, number>();
	const pathless = errors.filter((entry) => entry.paths.length === 0);
	for (const { paths } of errors) {
		for (const file of paths) byPath.set(file, (byPath.get(file) ?? 0) + 1);
	}
	const files = [...byPath].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	// The message is the whole summary for one pathless warning and the first 40
	// characters of the tail otherwise. The shared redactor runs before either
	// (#5906). Redacting after the 40-character cut can miss a token it cut short.
	const message = display(
		redactSecrets(pathless[0]?.message.split(/[\r\n\u2028\u2029]/, 1)[0] ?? ""),
	).trim();
	const lead = `${errors.length} Opengrep ${errors.length === 1 ? "warning" : "warnings"}`;
	let summary =
		errors.length === 1 ? message : `${lead}${message ? `: ${message}` : ""}`;
	if (files.length) {
		const prefix = `${lead} across ${files.length} ${files.length === 1 ? "file" : "files"}${pathless.length ? `, ${pathless.length} without a path` : ""}: `;
		const tail = message ? `; ${message.slice(0, 40)}` : "";
		const detail: string[] = [];
		const omitted = (shown: number) =>
			shown < files.length ? `+${files.length - shown} more` : "";
		const render = (items: string[]) =>
			prefix +
			[...items, omitted(items.length)].filter(Boolean).join(", ") +
			tail;
		for (const [file, count] of files.slice(0, 3)) {
			// The label reaches `partial.reason` and the degradation record, so the
			// shared redactor runs before the truncation below (#5906).
			// Coverage keys on the raw `file` (`byPath`, `paths`), never on this label.
			const name = display(redactSecrets(file));
			const label = `${name.length > 60 ? `…${name.slice(-59)}` : name} (${count})`;
			if (render([...detail, label]).length > LEDGER_FIELD_MAX) break;
			detail.push(label);
		}
		summary = render(detail);
	}
	return {
		verdict: "usable",
		...(errors.length
			? {
					partial: {
						paths: [...byPath.keys()],
						unlocated: pathless.length > 0,
						reason: (summary || "Opengrep reported a warning").slice(
							0,
							LEDGER_FIELD_MAX,
						),
					},
				}
			: {}),
		findings: parseOpengrepReport(parsed),
		scanned,
	};
}

// --- Parser ---

/**
 * Map opengrep's `--json` report (semgrep-compatible schema: top-level
 * `results: [{ check_id, path, start:{line,col}, end:{line,col}, extra:{
 * message, severity, metadata:{cwe} } }]`) to our structured
 * `OpengrepFinding[]` shape. Exported for unit tests.
 *
 * Verified against the real installed opengrep 1.25.0 binary's own `--json`
 * output (not assumed from upstream semgrep docs — opengrep is a fork and its
 * CLI surface has drifted in places, e.g. `--files-with-matches` requires
 * `--experimental` where semgrep's doesn't).
 */
export function parseOpengrepReport(
	rawOrParsed: string | ParsedOpengrepReport,
): OpengrepFinding[] {
	if (typeof rawOrParsed === "string" && !rawOrParsed.trim()) return [];
	let parsed: unknown = rawOrParsed;
	if (typeof rawOrParsed === "string") {
		try {
			parsed = JSON.parse(rawOrParsed);
		} catch {
			return [];
		}
	}
	if (!parsed || typeof parsed !== "object") return [];
	const results = (parsed as Record<string, unknown>).results;
	if (!Array.isArray(results)) return [];
	const findings: OpengrepFinding[] = [];
	for (const entry of results) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as Record<string, unknown>;
		const checkId = typeof e.check_id === "string" ? e.check_id : undefined;
		const filePath = typeof e.path === "string" ? e.path : undefined;
		const start = e.start as { line?: unknown; col?: unknown } | undefined;
		const end = e.end as { line?: unknown; col?: unknown } | undefined;
		const startLine = typeof start?.line === "number" ? start.line : undefined;
		if (!checkId || !filePath || !Number.isFinite(startLine)) continue;
		const extra = (e.extra as Record<string, unknown> | undefined) ?? {};
		const metadata =
			(extra.metadata as Record<string, unknown> | undefined) ?? {};
		const cwe = Array.isArray(metadata.cwe)
			? metadata.cwe.filter((c): c is string => typeof c === "string")
			: undefined;
		findings.push({
			checkId,
			path: filePath,
			startLine: startLine as number,
			startCol: typeof start?.col === "number" ? start.col : 1,
			endLine: typeof end?.line === "number" ? end.line : (startLine as number),
			endCol: typeof end?.col === "number" ? end.col : 1,
			message:
				typeof extra.message === "string" ? extra.message : "opengrep finding",
			severity: typeof extra.severity === "string" ? extra.severity : "WARNING",
			cwe,
		});
	}
	return findings;
}
