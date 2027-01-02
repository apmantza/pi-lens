#!/usr/bin/env node
/**
 * Live tool-smoke harness (#209, layer 2).
 *
 * Drives pi-lens's REAL dispatch path (`dispatchLintDetailed` → real file-kind
 * → runner selection → each runner's `run()` → `safeSpawnAsync` → real tool,
 * with each runner's own auto-install) over a minimal real project per language,
 * and reports per-runner outcomes. Unlike the deterministic registry-consistency
 * test (layer 1, runs per-PR), this installs and spawns real tools — so it is
 * opt-in / nightly, never a per-PR gate.
 *
 *   Step 1 (default):  each target tool SPAWNS and EXITS CLEANLY
 *                      (no runner fault).
 *   Step 2 (--step2):  additionally, the tool PRODUCES A PARSEABLE DIAGNOSTIC
 *                      on the fixture's known defect. This is the assertion a
 *                      runner parser written from documentation fails (#1937):
 *                      Step 1 passed the taplo runner for months while its
 *                      parser read an envelope taplo has never emitted.
 *   --tier1:           narrow to the fixtures whose tools need no language
 *                      toolchain, for the scheduled parser lane.
 *   --min-pass=N:      exit nonzero when fewer than N rows passed, so a run
 *                      where every install failed cannot report green.
 *
 * LSP handshake layer (--lsp): for each LSP fixture, drives the SAME production
 * entry the lsp runner uses (`LSPService.touchFile`, with a generous cold-spawn
 * budget) so a pass means the real server installed, spawned, completed the
 * JSON-RPC initialize handshake, and answered — verified via
 * `getDiagnosticsHealth` (serverCountReady > 0), not a hand-rolled handshake.
 *
 * Format layer (--format): for each formatter fixture, drives the SAME entry
 * the format pipeline uses (`getFormattersForFile` → `formatFile`) so a pass
 * means the expected formatter was selected and actually reformatted a
 * deliberately mis-formatted file. The lint dispatch path never runs formatters.
 *
 * Resolution layer (--resolution, #1513): plants stub binaries in a scratch
 * project's `.venv/bin`, `vendor/bin` and `node_modules/.bin` and asserts the
 * production resolvers return THAT path.
 * No install, no network. See `runResolutionSmoke`.
 *
 * Test-runner layer (--test-runners, #5257, #6475): asks the real
 * `TestRunnerClient` for a failing, a passing, a broken and a tool-less answer
 * from every runner it supports. See `scripts/lib/test-runner-smoke.mjs`.
 *
 * Usage:
 *   node scripts/smoke-tools.mjs [lang ...] [--step2] [--tier1] [--install] [--verbose]
 *   node scripts/smoke-tools.mjs --lsp [lang ...] [--install] [--verbose]
 *   node scripts/smoke-tools.mjs --lsp-late-delivery [lang ...] [--parallel=N] (#6475: what the agent reads)
 *   node scripts/smoke-tools.mjs --lsp-aged-answer [lang ...] [--install] (#6863: an old answer, asked for again)
 *   node scripts/smoke-tools.mjs --lsp-budgets [lang ...] [--install] [--verbose]  (#6163: production budgets)
 *   node scripts/smoke-tools.mjs --lsp-gate [lang ...] [--install] [--verbose]
 *   node scripts/smoke-tools.mjs --lsp-cascade [lang ...] [--cascade-step=N] [--install] [--verbose] [--times-out=<file>] [--min-pass=N]
 *   node scripts/smoke-tools.mjs --lens-full [lang ...] [--install] [--verbose]
 *   node scripts/smoke-tools.mjs --format [lang ...] [--install] [--verbose]
 *   node scripts/smoke-tools.mjs --resolution [--verbose]
 *   node scripts/smoke-tools.mjs --test-runners [row ...] [--verbose]
 *   node scripts/smoke-tools.mjs --install --install-registry --installer-root=<path>
 *
 * Requires a built dist/ (run `npm run build:dist` first).
 */

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertEvaluated } from "./lib/assert-evaluated.mjs";
import {
	judgeLargeEdits,
	LARGE_EDITS,
	LARGE_SETTLE_MS,
	LARGE_WARM_DEADLINE_MS,
	requestsBehindWaits,
	importerRows,
	writeLargeProject,
} from "./lib/cascade-large-project.mjs";
import {
	describeReadiness,
	latencyRows,
	loadDeleteDriver,
	loadEditDriver,
} from "./lib/drive-edit.mjs";
import { gitExecFileSync } from "./lib/git-fixture-env.mjs";
import {
	githubHeaders,
	parseOwnerRepoFromGitRemote,
} from "./lib/github-rest.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { outcomeOf } from "./lib/local-nightly.mjs";
import {
	agedAnswerPopulation,
	runLspAgedAnswer,
} from "./lib/drive-aged-answer.mjs";
import { driveLateDelivery } from "./lib/drive-late-delivery.mjs";
import {
	CASCADE_CONCLUSIVE_DEADLINE_MS,
	CASCADE_FIXTURES,
	CASCADE_RETRY_INTERVAL_MS,
	CASCADE_WARM_DEADLINE_MS,
	cascadeRow,
	cascadeTimesRecord,
	classifyCascadeRun,
	classifyRenameImporter,
	describeLastTouch,
	discardedAfterEdit,
	judgeCascadeChoice,
} from "./lib/lsp-cascade-smoke.mjs";
import {
	adoptFixtureProjectTrust,
	bootstrapFixtureWorkspace,
	FIXTURE_COPY,
	heldWorkspaces,
	launchVariantMismatch,
	unexpectedServerExits,
	withScratchHome,
} from "./lib/lsp-fixture-workspace.mjs";
import {
	cellKind,
	gridCitedIssues,
	gridPopulation,
	gridProblems,
	LSP_PHASES,
	PRISMA_NESTED,
	RUN,
	readIssueSnapshot,
	rowRuns,
	writeIssueSnapshot,
} from "./lib/lsp-phase-grid.mjs";
import {
	applyBudgetBaseline,
	budgetBaselineCitedIssues,
	budgetBaselineIssueProblems,
	classifyAuxiliaryPublish,
	classifyLandingUnconfirmed,
	classifyRecheck,
	classifySeededPath,
	classifyServerCeiling,
	classifyTurnEndCell,
	classifyWarmClean,
	describeFindings,
	describeLeftover,
	isValidTiming,
	LSP_BUDGET_KNOWN_RED,
	primaryConfirmed,
	productionBudgetMs,
	seededDiagnosticFound,
	sweepTextHasFinding,
	unconfirmedHelpers,
	VERDICTS_NAMING_LEFTOVER,
} from "./lib/lsp-production-budgets.mjs";
import {
	classifyDirtyTailRow,
	classifyTouchTraceRow,
	DIRTY_TAIL_LANGS,
	DIRTY_TAIL_LOAD_MODE,
	DIRTY_TAIL_SAMPLES,
	dirtyTailSampleConfig,
	EDIT_TIMING_PREFIX,
	TOUCH_TRACE_LANGS,
	TOUCH_TRACE_SAMPLE_CONFIG,
} from "./lib/lsp-touch-measurements.mjs";
import { safeRm } from "./lib/safe-rm.mjs";
import {
	classifyAutofixRow,
	classifyFormatRow,
	FORMAT_EVENTS,
	formatCopy,
	formatterAnswers,
	runFormatEvents,
	settleRow,
} from "./lib/smoke-format-events.mjs";
import {
	claimScratchDir,
	SCRATCH_DIR_ROOT,
	sweepScratchDirs,
} from "./lib/scratch-dir.mjs";
import { runUntilSettled, tracked, usageExit } from "./lib/settle-guard.mjs";
import {
	declare,
	judgeAutofix,
	judgeEvent,
	judgeFolder,
	AWKWARD_ROOT,
	changedPaths,
	LINTER_EVENTS,
	readsClean,
} from "./lib/smoke-linter-events.mjs";
import { nightlyNames, SCANNER_EVENTS } from "./lib/smoke-scanner-events.mjs";
import { runScannerEvents } from "./lib/smoke-scanner-run.mjs";
import { absentEnv } from "./lib/smoke-absent.mjs";
import {
	evaluateTestRunnerRow,
	TEST_RUNNER_EVENTS,
	TEST_RUNNER_ROWS,
} from "./lib/test-runner-smoke.mjs";
import { touchAnsweredDiagnostics } from "./lib/touch-result.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
let commandPathModule;
const LOMBOK_DOWNLOAD_URL = "https://projectlombok.org/downloads/lombok.jar";

class FixtureCommandResolutionError extends Error {
	constructor(detail) {
		super(`fixture command resolution failed: ${detail}`);
		this.name = "FixtureCommandResolutionError";
	}
}

async function loadCommandPathModule() {
	if (commandPathModule !== undefined) return commandPathModule;
	const entry = path.join(repoRoot, "dist", "clients", "command-path.js");
	commandPathModule = fs.existsSync(entry)
		? await import(pathToFileURL(entry).href)
		: undefined;
	return commandPathModule;
}

/**
 * The identity of a path: the spelling the OS names it by, with an 8.3 short
 * name or a link expanded (#5954, #5971). Production keys records and live
 * client roots by this identity (`normalizeMapKey`, which calls
 * `realpathSync.native`). The JS `realpathSync` keeps a Windows short name, so
 * a harness comparison or lookup made with it never finds production's key. A
 * path that does not exist answers its resolved spelling.
 */
function pathIdentity(p) {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return path.resolve(p);
	}
}

/** How a fixture's seeded finding reads in a row. */
const findingName = (finding) =>
	finding
		? `${finding.server} line ${finding.line}: ${finding.code ?? finding.message}`
		: "none declared";

/**
 * An `lsp_diagnostics` answer's rows carry no server id; in primary scope they
 * are the primary's, which the answer names.
 */
const answerDiagnostics = (details) =>
	(details?.diagnostics ?? []).map((d) => ({
		...d,
		serverId: details.primaryServerId,
	}));

/**
 * Partition the LSP fixtures into the clean-gate population (#3217).
 *
 * `eligible` is the phase grid's population (`gridPopulation`, #5949): every
 * fixture that is not a clean counterpart, an auxiliary scanner or an absence
 * contract. A row is `gated` when its `appears` cell runs (`run` or
 * `knownRed`) and `exempt` when that cell is an exemption; the phase-grid
 * census (`tests/config/lsp-phase-grid-census.test.ts`) pins that every row
 * has the cell and that an exemption cites an open issue.
 *
 * The gate runner, the nightly summary line and that governance test all read
 * this one function, so the printed `gated N / handshake-only M / unavailable
 * K` counts cannot drift from the fixture table they describe (#3217 F6).
 */
export function lspGatePopulation(fixtures = LSP_FIXTURES) {
	const eligible = gridPopulation(fixtures);
	return {
		eligible,
		fixtures,
		gated: eligible.filter((f) => rowRuns(f)),
		exempt: eligible.filter((f) => !rowRuns(f)),
	};
}

/** What a `lsp_diagnostics` answer claims about its own completeness. */
const answerConfirmation = (details) =>
	({ true: "unconfirmed", false: "clean" })[details.unconfirmed] ?? "unknown";

/**
 * Classify the lsp_diagnostics clean-gate result (#2780/#2776). The gate
 * deliberately counts the handler's primary bucket, not the raw diagnostic
 * total: a server-authored source must not make an auxiliary finding look like
 * proof that the configured primary answered.
 */
export function classifyLspGateResult(result, fx, unavailable = false) {
	if (unavailable || result?.details?.unavailable) {
		return {
			state: "skip",
			detail:
				result?.details?.unavailable ??
				`${fx.serverHint} unavailable (handshake did not complete)`,
			diags: 0,
		};
	}
	if (!result) {
		return {
			state: "fail",
			detail: "lsp_diagnostics returned no result",
			diags: 0,
		};
	}
	const details = result.details ?? {};
	const diags = Number(
		details.totalDiagnostics ?? details.diagnostics?.length ?? 0,
	);
	const primary = Number(details.primaryDiagnosticsCount ?? 0);
	const found = answerDiagnostics(details);
	if (primary > 0 && seededDiagnosticFound(found, fx)) {
		return {
			state: "pass",
			detail: `lsp_diagnostics returned the seeded finding (${findingName(fx.finding)}) among ${primary} primary finding${primary === 1 ? "" : "s"}`,
			diags,
		};
	}
	// #6475: the counts alone cannot tell "not computed yet" from "clean".
	const why = [
		`confirmation=${answerConfirmation(details)}`,
		...["timedOut", "skipReason", "primaryUnavailable"].flatMap((key) =>
			details[key] ? [`${key}=${details[key]}`] : [],
		),
	];
	return {
		state: "fail",
		detail: `lsp_diagnostics returned ${diags} diagnostic(s), ${primary} primary findings (auxiliary=${details.auxiliaryDiagnosticsCount ?? 0}), none the seeded one (${findingName(fx.finding)}); got: ${describeFindings(found) || "nothing"} | answer: ${why.join(", ")}`,
		diags,
	};
}

/**
 * Classify the official Docker server's BuildKit-backed smoke row (#3939).
 * An empty result is only an honest skip when the runner cannot provide the
 * BuildKit check command; otherwise it is a regression in the rule witness.
 */
export function classifyOfficialDockerGateResult(result, fx, buildxAvailable) {
	const diagnostics = result?.details?.diagnostics ?? [];
	if (result?.details?.unavailable) {
		return {
			state: "skip",
			detail: result.details.unavailable,
			diags: diagnostics.length,
		};
	}
	if (seededDiagnosticFound(answerDiagnostics(result?.details), fx)) {
		return {
			state: "pass",
			detail: `official Docker server returned the seeded finding (${findingName(fx.finding)})`,
			diags: diagnostics.length,
		};
	}
	if (!buildxAvailable) {
		return {
			state: "skip",
			detail: "buildx unavailable",
			diags: diagnostics.length,
		};
	}
	return {
		state: "fail",
		detail: `official Docker server did not return the seeded finding (${findingName(fx.finding)})`,
		diags: diagnostics.length,
	};
}

function hasDockerBuildx() {
	try {
		execFileSync("docker", ["buildx", "version"], {
			stdio: "ignore",
			timeout: 5000,
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * The nightly `lens_diagnostics mode=full` row's fixture population (#2780).
 * `lens_diagnostics` is the tool agents call by default and its verdict
 * shaping mirrors `lsp_diagnostics`', so ONE cheap seeded fixture is enough to
 * catch a divergence between the two handlers. Opt-in via `lensFull: true`,
 * like a flag of its own; `tests/config/lsp-gate-population.test.ts` pins that
 * exactly one gate-eligible fixture opts in.
 */
export function lensFullPopulation(fixtures = LSP_FIXTURES) {
	return fixtures.filter((f) => f.lensFull === true);
}

/**
 * Classify the nightly `lens_diagnostics mode=full` row (#2780). Mirrors
 * `classifyLspGateResult`: it counts the fresh LSP sweep's PRIMARY bucket
 * (`lspPrimaryDiagnosticsCount`) so an auxiliary-only result (ast-grep,
 * opengrep, ...) cannot be mistaken for the configured primary answering —
 * exactly the #2776 provenance shape. Handshake availability is admitted by
 * the census in `runLensFull`, before this classifier is called.
 */
export function classifyLensFullResult(result, fx) {
	if (!result) {
		return {
			state: "fail",
			detail: "lens_diagnostics mode=full returned no result",
			diags: 0,
		};
	}
	const details = result.details ?? {};
	const primary = Number(details.lspPrimaryDiagnosticsCount ?? 0);
	const auxiliary = Number(details.lspAuxiliaryDiagnosticsCount ?? 0);
	const projectFindings =
		Number(details.totalBlocking ?? 0) + Number(details.totalErrors ?? 0);
	const renderedText = result.content?.[0]?.text ?? "";
	const seededMissing = !sweepTextHasFinding(renderedText, fx);
	if (primary > 0 && projectFindings > 0 && !seededMissing) {
		return {
			state: "pass",
			detail: `lens_diagnostics mode=full returned ${primary} primary finding${primary === 1 ? "" : "s"}`,
			diags: primary + auxiliary,
		};
	}
	return {
		state: "fail",
		detail: `lens_diagnostics mode=full returned ${projectFindings} finding(s) but ${primary} primary LSP findings (auxiliary=${auxiliary}, lspFilesUnconfirmed=${details.lspFilesUnconfirmed ?? 0}, auxPartial=${details.lspFilesPartiallyCovered ?? 0}${seededMissing ? `, rendered text missing the seeded finding (${findingName(fx.finding)})` : ""})`,
		diags: primary + auxiliary,
	};
}

/**
 * Fixtures in the tier-1 parser lane (#1937): the ones whose tools install as a
 * pip package, an npm package, or a single GitHub-release binary, with no
 * language toolchain step. Those are the tools a scheduled job can install
 * quickly and reproducibly, so they are the ones whose parsers can be held to
 * "a planted violation MUST produce findings" on every run.
 *
 * Derived from the `tier1` flag on the fixture rows below. The scheduled
 * workflow calls `--step2 --tier1` and names no languages of its own — a list
 * in the workflow would be a second copy of this one.
 */
export function tier1Fixtures() {
	return FIXTURES.filter((f) => f.tier1 === true);
}

/**
 * One minimal real project per language. `targets` are the runner ids whose
 * tool we are smoke-testing; `expectDiagnostic` is the fixture's known defect
 * (used by --step2).
 */
const FIXTURES = [
	{
		lang: "yaml-cwd",
		dir: "tests/fixtures/tool-smoke/yaml-cwd",
		file: "repo/bad.yaml",
		cwd: "repo",
		// #2691 recurrence: yamllint reads .yamllint from the process cwd.
		targets: ["yamllint"],
		tools: ["yamllint"],
		tier1: true,
		expectDiagnostic: true,
		expectRule: "key-ordering",
	},
	{
		// #2777 recurrence: a nested package's yamllint config must win over
		// the dispatch root, and the smoke must retain the resolution witness.
		lang: "yaml-nested-config",
		dir: "tests/fixtures/tool-smoke/yaml-nested-config",
		file: "packages/app/bad.yaml",
		targets: ["yamllint"],
		tools: ["yamllint"],
		tier1: true,
		expectDiagnostic: true,
		expectRule: "key-ordering",
		expectedCwd: "packages/app",
		expectedReason: "marker:.yamllint",
	},
	{
		lang: "typescript",
		dir: "tests/fixtures/tool-smoke/typescript",
		file: "bad.ts",
		targets: ["lsp"],
		tools: ["typescript-language-server"],
		expectDiagnostic: true,
	},
	{
		lang: "python",
		dir: "tests/fixtures/tool-smoke/python",
		file: "bad.py",
		targets: ["ruff-lint"],
		tools: ["ruff", "pyright"],
		tier1: true,
		expectDiagnostic: true,
	},
	{
		lang: "yaml",
		dir: "tests/fixtures/tool-smoke/yaml",
		file: "bad.yaml",
		targets: ["yamllint"],
		tools: ["yamllint", "yaml-language-server"],
		tier1: true,
		expectDiagnostic: true,
	},
	{
		lang: "helm",
		dir: "tests/fixtures/tool-smoke/helm",
		file: "templates/bad.yaml",
		targets: ["helm-lint"],
		tools: ["helm"],
		expectDiagnostic: true,
	},
	{
		lang: "javascript",
		dir: "tests/fixtures/tool-smoke/javascript",
		file: "bad.js",
		targets: ["oxlint"],
		tools: ["oxlint", "typescript-language-server"],
		tier1: true,
		expectDiagnostic: true,
	},
	{
		lang: "markdown",
		dir: "tests/fixtures/tool-smoke/markdown",
		file: "bad.md",
		targets: ["markdownlint"],
		tools: ["markdownlint"],
		tier1: true,
		expectDiagnostic: true,
	},
	{
		lang: "shell",
		dir: "tests/fixtures/tool-smoke/shell",
		file: "bad.sh",
		targets: ["shellcheck", "shfmt"],
		tools: ["shellcheck", "shfmt", "bash-language-server"],
		tier1: true,
		expectDiagnostic: true,
	},
	{
		lang: "css",
		dir: "tests/fixtures/tool-smoke/css",
		file: "bad.css",
		targets: ["stylelint"],
		tools: ["stylelint", "vscode-css-languageserver"],
		tier1: true,
		expectDiagnostic: true,
	},
	{
		lang: "html",
		dir: "tests/fixtures/tool-smoke/html",
		file: "bad.html",
		targets: ["htmlhint"],
		tools: ["htmlhint", "vscode-html-languageserver-bin"],
		tier1: true,
		expectDiagnostic: true,
	},
	{
		lang: "toml",
		dir: "tests/fixtures/tool-smoke/toml",
		file: "bad.toml",
		targets: ["taplo"],
		tools: ["taplo"],
		tier1: true,
		expectDiagnostic: true,
	},
	{
		lang: "sql",
		dir: "tests/fixtures/tool-smoke/sql",
		file: "bad.sql",
		targets: ["sqlfluff"],
		tools: ["sqlfluff"],
		tier1: true,
		expectDiagnostic: true,
	},
	{
		lang: "dockerfile",
		dir: "tests/fixtures/tool-smoke/dockerfile",
		file: "Dockerfile",
		targets: ["hadolint"],
		tools: ["hadolint", "dockerfile-language-server-nodejs"],
		tier1: true,
		expectDiagnostic: true,
	},
	{
		lang: "terraform",
		dir: "tests/fixtures/tool-smoke/terraform",
		file: "bad.tf",
		targets: ["tflint"],
		tools: ["tflint", "terraform-ls"],
		tier1: true,
		expectDiagnostic: true,
	},
	// Toolchain-dependent (run only where the language toolchain is present —
	// ⚠ skip otherwise). No installer `tools`: go vet ships with Go, and the
	// PSScriptAnalyzer module is installed by its own runner.
	{
		lang: "go",
		dir: "tests/fixtures/tool-smoke/go",
		file: "bad.go",
		targets: ["go-vet"],
		tools: [],
		expectDiagnostic: true,
		// #6475: the Windows subset runs without --step2, where a vet that read
		// nothing passed. The type error is the one finding.
		expectDiagnosticCount: 1,
	},
	{
		lang: "powershell",
		dir: "tests/fixtures/tool-smoke/powershell",
		file: "bad.ps1",
		targets: ["psscriptanalyzer"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "rust",
		dir: "tests/fixtures/tool-smoke/rust",
		file: "src/main.rs",
		targets: ["rust-clippy"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "csharp",
		dir: "tests/fixtures/tool-smoke/csharp",
		file: "Program.cs",
		targets: ["dotnet-build"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "zig",
		dir: "tests/fixtures/tool-smoke/zig",
		file: "bad.zig",
		targets: ["zig-check"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "java",
		dir: "tests/fixtures/tool-smoke/java",
		file: "Bad.java",
		targets: ["javac"],
		// javac is the fallback behind lsp in the java group: it runs only when
		// jdtls does not answer. Its own row runs under --linters.
		coveredBy: "lsp",
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "dart",
		dir: "tests/fixtures/tool-smoke/dart",
		file: "bad.dart",
		targets: ["dart-analyze"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "php",
		dir: "tests/fixtures/tool-smoke/php",
		file: "syntax-error.php",
		targets: ["php-lint"],
		tools: [],
		expectDiagnostic: true,
	},
	// rubocop (gem) is no longer auto-installed by its runner: `tools` lists it
	// so --install prefetches it. ktlint (github binary) is still auto-installed
	// by its own runner; listed in `tools` so --install prefetches it too.
	{
		lang: "ruby",
		dir: "tests/fixtures/tool-smoke/ruby",
		file: "bad.rb",
		targets: ["rubocop"],
		tools: ["rubocop"],
		expectDiagnostic: true,
	},
	{
		lang: "kotlin",
		dir: "tests/fixtures/tool-smoke/kotlin",
		file: "Bad.kt",
		targets: ["ktlint"],
		tools: ["ktlint"],
		expectDiagnostic: true,
	},
	// `gleam check` compiles the whole project, so the fixture is a minimal
	// gleam package (gleam.toml + src/), not a loose file.
	{
		lang: "gleam",
		dir: "tests/fixtures/tool-smoke/gleam",
		file: "src/smoke.gleam",
		targets: ["gleam-check"],
		tools: ["gleam"],
		expectDiagnostic: true,
	},
	// cue-vet (#1522): an evaluation error (conflicting concrete value) — the
	// class cuelsp deliberately does not publish (syntax/parse only).
	{
		lang: "cue-vet",
		dir: "tests/fixtures/tool-smoke/cue-vet",
		file: "bad.cue",
		targets: ["cue-vet"],
		tools: ["cue"],
		expectDiagnostic: true,
	},
	{
		lang: "elixir",
		dir: "tests/fixtures/tool-smoke/elixir",
		file: "bad.ex",
		targets: ["elixir-check"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "actionlint",
		dir: "tests/fixtures/tool-smoke/actionlint",
		file: ".github/workflows/ci.yml",
		targets: ["actionlint"],
		tools: ["actionlint"],
		expectDiagnostic: true,
		// actionlint reads .github/actionlint.yaml only inside a git repository.
		setup: "git init -q",
	},
	{
		lang: "biome-check",
		dir: "tests/fixtures/tool-smoke/biome-check",
		file: "bad.js",
		targets: ["biome-check-json"],
		tools: ["biome"],
		expectDiagnostic: true,
	},
	{
		lang: "cpp-check",
		dir: "tests/fixtures/tool-smoke/cpp",
		file: "main.cpp",
		targets: ["cpp-check"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "credo",
		dir: "tests/fixtures/tool-smoke/credo",
		file: "lib/bad.ex",
		targets: ["credo"],
		tools: [],
		expectDiagnostic: true,
		setup: "mix deps.get",
	},
	{
		lang: "detekt",
		dir: "tests/fixtures/tool-smoke/detekt",
		file: "Bad.kt",
		targets: ["detekt"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "eslint",
		dir: "tests/fixtures/tool-smoke/eslint",
		file: "bad.js",
		targets: ["eslint"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "fish-indent",
		dir: "tests/fixtures/tool-smoke/fish-indent",
		file: "unformatted.fish",
		targets: ["fish-indent"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "golangci-lint",
		dir: "tests/fixtures/tool-smoke/golangci-lint",
		file: "bad.go",
		targets: ["golangci-lint"],
		tools: ["golangci-lint"],
		expectDiagnostic: true,
	},
	// #6775: a file the config's build tags leave out, and one beside a test
	// package that does not compile.
	{
		lang: "golangci-lint-left-out",
		dir: "tests/fixtures/tool-smoke/golangci-lint-left-out",
		file: "bad.go",
		targets: ["golangci-lint"],
		tools: ["golangci-lint"],
		expectDiagnostic: true,
	},
	{
		lang: "golangci-lint-broken-sibling",
		dir: "tests/fixtures/tool-smoke/golangci-lint-broken-sibling",
		file: "bad.go",
		targets: ["golangci-lint"],
		tools: ["golangci-lint"],
		expectDiagnostic: true,
	},
	// #6775: a sibling that does not compile stops `go vet` for the package.
	{
		lang: "go-vet-broken-sibling",
		dir: "tests/fixtures/tool-smoke/go-vet-broken-sibling",
		file: "bad.go",
		targets: ["go-vet"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "helm-render",
		dir: "tests/fixtures/tool-smoke/helm-render",
		file: "templates/bad.yaml",
		targets: ["helm-render"],
		tools: ["helm"],
		expectDiagnostic: true,
	},
	{
		lang: "mypy",
		dir: "tests/fixtures/tool-smoke/python-types",
		file: "bad.py",
		targets: ["mypy"],
		tools: ["mypy"],
		expectDiagnostic: true,
	},
	{
		lang: "phpstan",
		dir: "tests/fixtures/tool-smoke/phpstan",
		file: "bad.php",
		targets: ["phpstan"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "prisma-validate",
		dir: "tests/fixtures/tool-smoke/prisma",
		file: "schema.prisma",
		targets: ["prisma-validate"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "pyright",
		dir: "tests/fixtures/tool-smoke/python-types",
		file: "bad.py",
		targets: ["pyright"],
		tools: ["pyright"],
		expectDiagnostic: true,
	},
	{
		lang: "spellcheck",
		dir: "tests/fixtures/tool-smoke/typos-aux",
		file: "notes.md",
		targets: ["spellcheck"],
		tools: [],
		expectDiagnostic: true,
	},
	{
		lang: "spotbugs",
		dir: "tests/fixtures/tool-smoke/spotbugs",
		file: "Bad.java",
		targets: ["spotbugs"],
		tools: ["spotbugs"],
		expectDiagnostic: true,
		// The runner reads classes, not source: build them from the row's file.
		setup: "javac -d target/classes Bad.java",
		flags: ["lens-spotbugs"],
	},
	{
		lang: "swiftlint",
		dir: "tests/fixtures/tool-smoke/swiftlint",
		file: "bad.swift",
		targets: ["swiftlint"],
		tools: ["swiftlint"],
		expectDiagnostic: true,
	},
	{
		lang: "terragrunt",
		dir: "tests/fixtures/tool-smoke/terragrunt",
		file: "terragrunt.hcl",
		targets: ["terragrunt"],
		tools: ["terragrunt"],
		expectDiagnostic: true,
	},
	{
		lang: "trivy-config",
		dir: "tests/fixtures/tool-smoke/trivy-config",
		file: "bad.yaml",
		targets: ["trivy-config"],
		tools: ["trivy"],
		expectDiagnostic: true,
	},
	{
		lang: "vale",
		dir: "tests/fixtures/tool-smoke/vale",
		file: "bad.md",
		targets: ["vale"],
		tools: ["vale"],
		expectDiagnostic: true,
	},
];

/**
 * #5949: a phase-grid cell for a phase whose runner this row does not have
 * yet. Every row carries a cell for every phase (`scripts/lib/lsp-phase-grid.mjs`).
 */
const NOT_BUILT = {
	exempt: "the phase runner is not built for this row yet #6475",
};

/**
 * #5835: the created-module kit of every TypeScript-family row: an importer of
 * a module that does not exist yet, and the TS2307 text that says so.
 */
const TS_CREATED_MODULE = {
	ext: ".ts",
	importerText: (name) =>
		`import { VALUE } from "./${name}";\n\nexport const total: number = VALUE;\n`,
	moduleText: "export const VALUE = 1;\n",
	reportsMissing: (text, name) =>
		text.includes(`Cannot find module './${name}'`),
};

/**
 * #6541: the deleted-module kits: a module, a file that uses it, and the text
 * the server reports in that file once the module is gone. Paths
 * are relative to the row's own file.
 */
const TS_DELETED_MODULE = {
	module: { file: "gate_gone.ts", text: TS_CREATED_MODULE.moduleText },
	importer: {
		file: "gate_user.ts",
		text: TS_CREATED_MODULE.importerText("gate_gone"),
	},
	reportsMissing: (text) => TS_CREATED_MODULE.reportsMissing(text, "gate_gone"),
};
// The Swift files are in the fixture too: SwiftPM compiles only the sources its
// manifest lists. gopls answers "No packages found" for a file written after its
// start, so the Go pair is a module of its own (`gate/go.mod` in the fixture)
// whose client starts at this phase. Its files are not in the fixture: any other
// Go file there moves a 6.5 s gopls wait into `repeatWriteSilent`.
// The importer calls from `init`, because an unused function keeps a finding of
// its own. It lives in `born/`, a module of its own: a gopls left stale here
// (#6712) must not fail the deleted-module pair in `gate/`.
const GO_CREATED_MODULE = {
	ext: ".go",
	dir: "born",
	importerText: (name) =>
		`package born\n\nfunc init() { println(${name}()) }\n`,
	moduleText: (name) => `package born\n\nfunc ${name}() int { return 1 }\n`,
	reportsMissing: (text, name) => text.includes(`undefined: ${name}`),
};
const GO_DELETED_MODULE = {
	module: {
		file: "gate/gone.go",
		text: "package gate\n\nfunc gateGone() int { return 1 }\n",
	},
	importer: {
		file: "gate/user.go",
		text: "package gate\n\nfunc init() { println(gateGone()) }\n",
	},
	reportsMissing: (text) => text.includes("undefined: gateGone"),
};
const SWIFT_DELETED_MODULE = {
	module: {
		file: "GateGone.swift",
		text: "func gateGone() -> Int { return 1 }\n",
	},
	importer: {
		file: "GateUser.swift",
		text: "func gateUser() -> Int { return gateGone() }\n",
	},
	reportsMissing: (text) => text.includes("Cannot find 'gateGone' in scope"),
};
// rust-analyzer and rustc report the missing file where `mod` declares it and
// say nothing in a file that uses it, on any event (measured for #6541), so
// the right answer for the user file is an unconfirmed one.
const RUST_DELETED_MODULE = {
	module: {
		file: "gate_gone.rs",
		text: "pub fn value() -> i32 {\n    1\n}\n",
	},
	importer: {
		file: "gate_user.rs",
		text: "use crate::gate_gone::value;\n\npub fn total() -> i32 {\n    value()\n}\n",
	},
	declaredBy:
		'mod gate_gone;\nmod gate_user;\n\nfn main() {\n    println!("{}", gate_user::total());\n}\n',
	reportsMissing: (text) => text.includes("a deleted module is still declared"),
};

/**
 * The Deno created-module kit: Deno resolves only a spelled-out extension and
 * names the missing file in its "Module not found" message.
 */
const DENO_CREATED_MODULE = {
	ext: ".ts",
	importerText: (name) =>
		`import { VALUE } from "./${name}.ts";\n\nconsole.log(VALUE);\n`,
	moduleText: "export const VALUE = 1;\n",
	reportsMissing: (text, name) => text.includes(`${name}.ts`),
};

/**
 * #4320/#4346: the Python created-module kit (pyright caches a failed import
 * lookup, measured on #4320 and #4346).
 */
const PY_CREATED_MODULE = {
	ext: ".py",
	importerText: (name) => `import ${name}\n\nprint(${name}.VALUE)\n`,
	moduleText: "VALUE = 1\n",
	reportsMissing: (text, name) =>
		text.includes(`Import "${name}" could not be resolved`),
};

/**
 * #6671 (#6637): a project (`app`) whose dependency (`dep`) is a folder beside
 * it. `changed` alters the dependency so `main` has a type error.
 */
const RUST_OUTSIDE_DEPENDENCY = {
	files: {
		"app/Cargo.toml":
			'[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\ndep = { path = "../dep" }\n',
		"app/src/main.rs":
			'fn main() {\n    let value: u32 = dep::value();\n    println!("{value}");\n}\n',
		"dep/Cargo.toml":
			'[package]\nname = "dep"\nversion = "0.1.0"\nedition = "2021"\n',
		"dep/src/lib.rs": "pub fn value() -> u32 {\n    1\n}\n",
	},
	main: "app/src/main.rs",
	changed: {
		file: "dep/src/lib.rs",
		text: "pub fn value() -> bool {\n    true\n}\n",
	},
	reportsChange: (text) =>
		text.includes("mismatched types") || text.includes("expected u32"),
};

const TS_OUTSIDE_DEPENDENCY = {
	files: {
		"app/tsconfig.json":
			'{ "compilerOptions": { "strict": true, "noEmit": true }, "include": ["src", "../dep"] }\n',
		"app/package.json": "{}\n",
		"app/src/main.ts":
			'import { value } from "../../dep/lib";\n\nexport const count: number = value;\n',
		"dep/lib.ts": "export const value: number = 1;\n",
	},
	main: "app/src/main.ts",
	changed: {
		file: "dep/lib.ts",
		text: 'export const value: string = "one";\n',
	},
	reportsChange: (text) => text.includes("is not assignable to type 'number'"),
};

const GO_OUTSIDE_DEPENDENCY = {
	files: {
		"app/go.mod":
			"module app\n\ngo 1.21\n\nrequire dep v0.0.0\n\nreplace dep => ../dep\n",
		"app/main.go":
			'package main\n\nimport "dep"\n\nfunc main() {\n\tvar count int = dep.Value\n\tprintln(count)\n}\n',
		"dep/go.mod": "module dep\n\ngo 1.21\n",
		"dep/lib.go": "package dep\n\nvar Value int = 1\n",
	},
	main: "app/main.go",
	changed: {
		file: "dep/lib.go",
		text: 'package dep\n\nvar Value string = "one"\n',
	},
	reportsChange: (text) => text.includes("cannot use"),
};

/**
 * #6665: python has no deleted-module phase; its recreated-module pair.
 */
const PY_RECREATED_MODULE = {
	module: { file: "gate_gone.py", text: PY_CREATED_MODULE.moduleText },
	importer: {
		file: "gate_user.py",
		text: PY_CREATED_MODULE.importerText("gate_gone"),
	},
	reportsMissing: (text) => PY_CREATED_MODULE.reportsMissing(text, "gate_gone"),
};

/**
 * #6547: an importer that reads `VALUE` through a file that re-exports it, for
 * `runStoredReplayWitness`. `reportsBroken` reads the server's error on the
 * importer once the module is gone or no longer has the name.
 */
const TS_STORED_REPLAY = {
	ext: ".ts",
	importerText: (name) =>
		`import { VALUE } from "./${name}_mid";\n\nexport const total: number = VALUE;\n`,
	barrelText: (name) => `export * from "./${name}";\n`,
	moduleText: "export const VALUE = 1;\n",
	brokenText: "export const OTHER = 1;\n",
	reportsBroken: (text) => text.includes("has no exported member 'VALUE'"),
};
const PY_STORED_REPLAY = {
	ext: ".py",
	importerText: (name) => `from ${name}_mid import VALUE\n\nprint(VALUE)\n`,
	barrelText: (name) => `from ${name} import *\n`,
	moduleText: "VALUE = 1\n",
	brokenText: "OTHER = 1\n",
	reportsBroken: (text) => text.includes('"VALUE" is unknown import symbol'),
};

/**
 * LSP handshake fixtures: a file whose extension routes to the LSP server under
 * test, plus the installer tool id for that server (--install). `lang` is the
 * filter key; `serverHint` is shown in the report.
 */
/** True when a fixture's custom server runs the fake LSP test double. */
export function isFakeLspFixture(fx) {
	const args = Array.isArray(fx?.customServer?.args)
		? fx.customServer.args
		: [];
	return args.some((arg) => {
		if (typeof arg !== "string") return false;
		const normalised = arg.replace(/\\/g, "/");
		return (
			normalised === "tests/fixtures/fake-lsp-server.mjs" ||
			normalised.endsWith("/tests/fixtures/fake-lsp-server.mjs")
		);
	});
}

const LSP_FIXTURES = [
	{
		lang: "typescript",
		finding: {
			server: "typescript",
			line: 3,
			message: "Type 'string' is not assignable to type 'number'.",
		},
		// #5949: the first full row of the phase grid, on the classic server
		// (typescript-language-server over the managed TypeScript 5.9.3).
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: RUN,
			deletedModule: RUN,
			recreatedModule: RUN,
			outsideDependency: RUN,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			outsideDependency: TS_OUTSIDE_DEPENDENCY,
			cleanText:
				"export const count: number = 1;\n\nexport function double(n: number): number {\n\treturn n * 2;\n}\n",
			createdModule: TS_CREATED_MODULE,
			deletedModule: TS_DELETED_MODULE,
		},
		serverId: "typescript",
		dir: "tests/fixtures/tool-smoke/typescript",
		file: "bad.ts",
		serverHint: "typescript-language-server",
		tools: ["typescript-language-server"],
		disableServers: ["deno", "vue"],
		expectServerId: "typescript",
		lspGateMarker: '"not a number"',
		// The single fixture the nightly `lens_diagnostics mode=full` row drives
		// (#2780). Cheap (typescript-language-server, no toolchain setup) and
		// seeded with a type error only the real LSP can see, so a zero primary
		// bucket means the tool's verdict shaping diverged.
		lensFull: true,
		storedReplay: TS_STORED_REPLAY,
	},
	{
		// #2777: the nested package marker must become the LSP root for this file.
		lang: "typescript-nested-root-markers",
		finding: {
			server: "typescript-nested-root",
			line: 1,
			message: "Type 'string' is not assignable to type 'number'.",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: RUN,
			deletedModule: RUN,
			recreatedModule: RUN,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "export const count: number = 1;\n",
			createdModule: TS_CREATED_MODULE,
			deletedModule: TS_DELETED_MODULE,
		},
		lspGateMarker: '"not a number"',
		dir: "tests/fixtures/tool-smoke/typescript-nested-root-markers",
		file: "packages/app/bad.ts",
		serverHint: "typescript-language-server (nested rootMarkers)",
		tools: ["typescript-language-server"],
		rootMarkers: ["package.json"],
		expectedCwd: "packages/app",
		expectedReason: "marker:package.json",
		expectedTool: "typescript-nested-root",
		// The built-in servers come first for `.ts` and would answer for it.
		disableServers: ["typescript", "deno"],
		// The install is not on PATH, so bootstrap writes its path (#6475).
		customServerTool: "typescript-language-server",
		customServer: {
			id: "typescript-nested-root",
			name: "typescript-language-server (nested rootMarkers)",
			extensions: [".ts"],
			command: "typescript-language-server",
			args: ["--stdio"],
			rootMarkers: ["package.json"],
		},
	},
	{
		lang: "python",
		finding: {
			server: "python",
			line: 14,
			message: 'is not assignable to declared type "int"',
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: RUN,
			deletedModule: NOT_BUILT,
			recreatedModule: RUN,
			// pyright leaves `extraPaths` unwatched and re-reads it only by
			// chance: 8 of 9 runs passed, so the cell is not a gate.
			outsideDependency: {
				exempt:
					"pyright extraPaths answer flips between stale clean and the finding (measured 2026-12-29) #6637",
			},
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				'"""Tool-smoke fixture, clean variant (#5949)."""\n\n\ndef add(a: int, b: int) -> int:\n    return a + b\n\n\nresult = add(1, 2)\n',
			createdModule: PY_CREATED_MODULE,
			recreatedModule: PY_RECREATED_MODULE,
		},
		serverId: "python",
		lspGateMarker: 'gate_seed: int = "not a number"',
		dir: "tests/fixtures/tool-smoke/python",
		file: "bad.py",
		serverHint: "pyright",
		tools: ["pyright"],
		disableServers: ["python-jedi"],
		expectServerId: "python",
		// #4521/#4532: `runBornAfterStartConfigWitness` (pyright reads its
		// `pyrightconfig.json` once, at the root it is hosted at, measured on
		// 1.1.414).
		bornAfterStartConfig: {
			ext: ".py",
			importerText: (name) => `import ${name}\n\nprint(${name}.VALUE)\n`,
			moduleText: "VALUE = 1\n",
			reportsMissing: (text, name) =>
				text.includes(`Import "${name}" could not be resolved`),
			moduleDir: "libs",
			configFile: "pyrightconfig.json",
			configText: JSON.stringify({ extraPaths: ["libs"] }),
			ancestorMarker: "requirements.txt",
		},
		storedReplay: PY_STORED_REPLAY,
		// #4532 gap 3: `runVenvInstallWitness` (a `pip install` into a project
		// `.venv` with no lockfile wrote nothing the look stamped, so pyright kept
		// its cached missing import for the server's life).
		venvInstall: {
			ext: ".py",
			importerText: (name) => `import ${name}\n\nprint(${name}.VALUE)\n`,
			packageText: "VALUE = 1\n",
			reportsMissing: (text, name) =>
				text.includes(`Import "${name}" could not be resolved`),
			// pyright reads a venv through its own config, so the fixture needs no
			// interpreter (and no `pip`): `venvPath`/`venv` point at a directory
			// tree shaped exactly like the one `python -m venv` writes, and the
			// install is the two entries `pip install` adds to `site-packages`.
			configFile: "pyrightconfig.json",
			configText: JSON.stringify({ venvPath: ".", venv: ".venv" }),
			sitePackages: [".venv", "lib", "python3.12", "site-packages"],
			rootMarker: "setup.py",
		},
	},
	// #6117: the same Pyright the row above auto-discovers, launched through an
	// explicit `lsp.serverOverrides.python.command` — the shape #6114 regressed
	// on: a first clean check waited out the pull budget (~21 s on 4.6.1 vs
	// ~2.7 s on 4.6.0, the verdict right either way, so no verdict-only gate
	// caught it). The handshake layer's `expectLaunchVariant: "override"`
	// proves the explicit command launched instead of a silent fallback to
	// auto-discovery. The confirmedClean phase (a never-dirty file on the
	// nested copy's own freshly started client — the #6114 repro shape) carries
	// this row's first clean check and its time budget: a night slower than
	// `firstCleanBudget.multiple` x the recorded baseline reds with both
	// numbers, and a budgeted row with no baseline entry reds "no baseline",
	// never green. The callback also discovers an already-managed or PATH
	// command for importers that do not pass resolvedTools. A missing command
	// fails this row instead of launching the wrong server silently.
	// Not in the Windows opt-in subset: the override names the
	// POSIX `.bin` shim absolutely; a Windows row would need its `.cmd` shim.
	{
		lang: "python-explicit-command",
		finding: {
			server: "python",
			line: 14,
			message: 'is not assignable to declared type "int"',
		},
		// Give the measured nested copy its own root so confirmedClean starts a
		// fresh Python client instead of reusing the warmed session client.
		confirmedCleanProjectBoundary: true,
		phases: {
			appears: RUN,
			fixToClean: NOT_BUILT,
			repeatWriteSilent: NOT_BUILT,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: NOT_BUILT,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				'"""Tool-smoke fixture, clean variant (#5949)."""\n\n\ndef add(a: int, b: int) -> int:\n    return a + b\n\n\nresult = add(1, 2)\n',
		},
		lspGateMarker: 'gate_seed: int = "not a number"',
		dir: "tests/fixtures/tool-smoke/python",
		file: "bad.py",
		serverHint: "pyright (explicit serverOverrides command)",
		tools: ["pyright"],
		disableServers: ["python-jedi"],
		expectLaunchVariant: "override",
		// #6117: the confirmedClean phase's first clean check is the budgeted
		// measurement. The baseline lives per row in
		// scripts/lib/smoke-first-clean-baselines.json; this row states the
		// multiple only.
		firstCleanBudget: { multiple: 3 },
		serverOverrides: async ({ resolvedTools }) => {
			// The explicit command names the managed `pyright-langserver`
			// absolutely — the shape a user's `.venv/bin/basedpyright-langserver`
			// takes (#6114's repro). `ensureTool("pyright")` resolved the
			// package's `pyright` bin; the langserver bin ships beside it in the
			// same `.bin` directory. A missing resolution is an error: the row
			// must not silently handshake without its explicit override.
			const commandPath = await loadCommandPathModule();
			if (!commandPath) {
				throw new FixtureCommandResolutionError(
					"dist/clients/command-path.js is unavailable",
				);
			}
			// Use the installer's store lookup before PATH; callers need no map
			// when --install populated pi-lens's private tools directory.
			const { getToolPath } = await import(
				pathToFileURL(path.join(repoRoot, "dist/clients/installer/index.js"))
					.href
			);
			const resolved =
				resolvedTools?.get("pyright") ??
				(await getToolPath("pyright", { storeOnly: true })) ??
				"pyright";
			const pathCandidate =
				resolved && !path.isAbsolute(resolved)
					? commandPath.findCommandOnPath(resolved, false)
					: resolved;
			const pyright = pathCandidate ? path.resolve(pathCandidate) : undefined;
			if (!pyright || !path.isAbsolute(pyright)) {
				throw new FixtureCommandResolutionError(
					"pyright was not found on PATH",
				);
			}
			const langserver = path.join(path.dirname(pyright), "pyright-langserver");
			if (!fs.existsSync(langserver)) {
				throw new FixtureCommandResolutionError(
					`pyright-langserver is missing beside ${pyright}`,
				);
			}
			return { python: { command: langserver } };
		},
	},
	// Clean (no-diagnostic) counterpart — bench-only signal for the clean-file edit
	// path (#240). Every other fixture is intentionally broken, which masks how long
	// a clean-file warm edit takes when the server has nothing fresh to publish.
	{
		lang: "typescript-clean",
		dir: "tests/fixtures/tool-smoke/typescript-clean",
		file: "clean.ts",
		serverHint: "typescript-language-server (clean file)",
		tools: ["typescript-language-server"],
		clean: true,
		expectCleanConfirmation: "tsserverRequest",
	},
	// Native TypeScript 7 launch path (#524/#526, live-guarded by #530). The repo
	// pins typescript 6.x, so the native `tsc --lsp --stdio` selection can't be
	// exercised by a committed fixture — `setup` installs a real typescript@7
	// into the COPIED temp workspace first. `expectLaunchVariant` fails the
	// fixture if selection silently fell back to classic, even though the
	// native and classic servers share the same "typescript" server id (so the
	// diagnostic alone can't tell them apart).
	{
		lang: "typescript7",
		finding: {
			server: "typescript",
			line: 4,
			message: "Type 'string' is not assignable to type 'number'.",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: RUN,
			deletedModule: RUN,
			recreatedModule: RUN,
			outsideDependency: RUN,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			outsideDependency: TS_OUTSIDE_DEPENDENCY,
			cleanText:
				"export const count: number = 1;\n\nexport function double(n: number): number {\n\treturn n * 2;\n}\n",
			createdModule: TS_CREATED_MODULE,
			deletedModule: TS_DELETED_MODULE,
		},
		lspGateMarker: '"not a number"',
		dir: "tests/fixtures/tool-smoke/typescript7",
		file: "bad.ts",
		serverHint: "typescript native (tsc --lsp --stdio, TS7+)",
		tools: [],
		setup: "npm install typescript@7 --no-save --no-audit --no-fund",
		expectLaunchVariant: "native-ts7",
	},
	// Clean counterpart — doubles as the future #529 clean-signal probe
	// workspace for the native variant's publish-on-clean behavior.
	{
		lang: "typescript7-clean",
		dir: "tests/fixtures/tool-smoke/typescript7-clean",
		file: "clean.ts",
		serverHint: "typescript native (clean file)",
		tools: [],
		setup: "npm install typescript@7 --no-save --no-audit --no-fund",
		expectLaunchVariant: "native-ts7",
		clean: true,
	},
	// #4914: a project that installed `@effect/tsgo` on TypeScript 7+ gets its
	// own `effect-tsgo tsc --lsp --stdio`. Both packages are pinned (the issue's
	// measured pair) and installed into the COPIED workspace, as the typescript7
	// row does. `expectLaunchVariant` fails the row if selection fell back to the
	// native or classic launch; `handshakeJudgesFinding` fails it on a handshake
	// that publishes nothing, so a real `effect-tsgo` must publish the finding.
	{
		lang: "effect-tsgo",
		finding: {
			server: "typescript",
			line: 4,
			message: "Type 'string' is not assignable to type 'number'.",
		},
		handshakeJudgesFinding: true,
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: RUN,
			deletedModule: RUN,
			recreatedModule: RUN,
			outsideDependency: RUN,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			outsideDependency: TS_OUTSIDE_DEPENDENCY,
			cleanText:
				"export const count: number = 1;\n\nexport function double(n: number): number {\n\treturn n * 2;\n}\n",
			createdModule: TS_CREATED_MODULE,
			deletedModule: TS_DELETED_MODULE,
		},
		lspGateMarker: '"not a number"',
		dir: "tests/fixtures/tool-smoke/effect-tsgo",
		file: "bad.ts",
		serverHint: "effect-tsgo (@effect/tsgo on TypeScript 7+)",
		tools: [],
		setup:
			"npm install typescript@7.0.2 @effect/tsgo@0.62.0 --no-save --no-audit --no-fund",
		expectLaunchVariant: "effect-tsgo",
	},
	{
		lang: "yaml",
		finding: {
			server: "yaml",
			line: 5,
			message: "Map keys must be unique",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "---\nservice:\n  name: demo\n",
		},
		lspGateMarker: "name: demo2",
		dir: "tests/fixtures/tool-smoke/yaml",
		file: "bad.yaml",
		serverHint: "yaml-language-server",
		tools: ["yaml-language-server"],
	},
	{
		lang: "json",
		finding: {
			server: "json",
			line: 4,
			message: "Trailing comma",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: '{\n  "name": "tool-smoke",\n  "count": 1\n}\n',
		},
		dir: "tests/fixtures/tool-smoke/json",
		file: "bad.json",
		serverHint: "vscode-json-language-server",
		tools: ["vscode-json-language-server"],
		lspGateMarker: '"nested": { "ok": true },',
	},
	{
		lang: "shell",
		finding: {
			severity: "hint",
			server: "bash",
			line: 6,
			message: "Double quote to prevent globbing and word splitting.",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: '#!/bin/bash\necho "hello"\n',
		},
		lspGateMarker: "echo $f",
		dir: "tests/fixtures/tool-smoke/shell",
		file: "bad.sh",
		serverHint: "bash-language-server",
		tools: ["bash-language-server"],
	},
	{
		lang: "shuck",
		finding: {
			server: "shuck",
			line: 12,
			message: "variable `undefined_var` is referenced before assignment",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: 'echo "hello"\n',
		},
		serverId: "shuck",
		// #3968: real zsh-only constructs a bash-semantic analyzer misreports,
		// plus the seeded C006 error the gate looks for. `tools: []` — shuck has
		// no managed install (brew/cargo distribution, #3968 AC 5 non-goal); on
		// a host without the binary the row discloses `unavailable` and skips.
		lspGateMarker: "echo $undefined_var",
		dir: "tests/fixtures/tool-smoke/shuck",
		file: "bad.zsh",
		serverHint: "shuck",
		tools: [],
		optionalHostBinary: "shuck",
	},
	{
		lang: "css",
		finding: {
			server: "css",
			line: 3,
			message: "property value expected",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "a {\n  color: #fff;\n}\n",
		},
		dir: "tests/fixtures/tool-smoke/css",
		file: "bad.css",
		serverHint: "vscode-css-language-server",
		tools: ["vscode-css-languageserver"],
		lspGateMarker: "#zzz",
	},
	{
		lang: "html",
		finding: {
			severity: "warning",
			server: "html",
			line: 9,
			message: "Unknown property: 'colr'",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				'<!DOCTYPE html>\n<html lang="en">\n  <head>\n    <title>tool-smoke</title>\n    <style>b { color: red; }</style>\n  </head>\n  <body></body>\n</html>\n',
		},
		lspGateMarker: "colr: red;",
		dir: "tests/fixtures/tool-smoke/html",
		file: "bad.html",
		serverHint: "vscode-html-language-server",
		tools: ["vscode-html-languageserver-bin"],
	},
	{
		lang: "dockerfile",
		finding: {
			server: "docker",
			line: 6,
			message: "COPY requires at least two arguments",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: 'FROM alpine:3.20\nCMD ["ls"]\n',
		},
		serverId: "docker",
		lspGateMarker: "COPY only-one-argument",
		dir: "tests/fixtures/tool-smoke/dockerfile",
		file: "Dockerfile",
		serverHint: "docker-langserver",
		tools: ["dockerfile-language-server-nodejs"],
		expectServerId: "docker",
	},
	{
		// #3939: BuildKit owns this official server's Dockerfile diagnostics. The
		// binary is provisioned by the nightly workflow, not the installer registry.
		lang: "dockerfile-official",
		finding: {
			told: "JSON arguments recommended for ENTRYPOINT/CMD",
			severity: "warning",
			server: "docker-official",
			line: 2,
			code: "JSONArgsRecommended",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: 'FROM alpine:3.16.1\nCMD ["ls"]\n',
		},
		serverId: "docker-official",
		lspGateMarker: "CMD ls",
		dir: "tests/fixtures/tool-smoke/dockerfile-official",
		file: "Dockerfile",
		serverHint: "docker-language-server (official)",
		tools: [],
		disableServers: ["docker"],
		expectServerId: "docker-official",
	},
	{
		lang: "toml",
		finding: {
			server: "toml",
			line: 2,
			message: 'expected "]"',
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: '[package]\nname = "demo"\n',
		},
		dir: "tests/fixtures/tool-smoke/toml",
		file: "bad.toml",
		serverHint: "taplo",
		tools: ["taplo"],
		lspGateMarker: "[package",
	},
	{
		lang: "terraform",
		finding: {
			server: "terraform",
			line: 3,
			message: 'No declaration found for "var.does_not_exist_gate_seed"',
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: {
				knownRed:
					"a never-dirty .tf file answers check timed out at every call #5955",
			},
		},
		kit: {
			cleanText:
				'variable "name" {\n  type    = string\n  default = "demo"\n}\n\noutput "greeting" {\n  value = var.name\n}\n',
			watchedControlText:
				'variable "control" {\n  type    = string\n  default = "demo"\n}\n\noutput "control_greeting" {\n  value = var.does_not_exist_control\n}\n',
		},
		lspGateMarker: "var.does_not_exist_gate_seed",
		dir: "tests/fixtures/tool-smoke/terraform",
		file: "bad.tf",
		smokeHintPlaceholder: undefined,
		serverHint: "terraform-ls",
		tools: ["terraform-ls"],
	},
	{
		// #274: marksman ships a bare per-platform binary (github single-binary).
		// The fixture's bad.md carries a broken intra-repo link so a provisioned run
		// also exercises marksman's cross-file check, not just the handshake.
		lang: "markdown",
		finding: {
			severity: "warning",
			server: "marksman",
			line: 7,
			message: "Link to non-existent document './does-not-exist.md'",
		},
		// marksman publishes only when its diagnostics change, so a tail edit
		// has to move the seeded finding's line to draw an answer (#6175).
		dirtyTailShiftsFinding: true,
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "# Tool-smoke Fixture\n\nNo links here.\n",
		},
		lspGateMarker: "./does-not-exist.md",
		gitInit: true,
		dir: "tests/fixtures/tool-smoke/markdown",
		file: "bad.md",
		serverHint: "marksman",
		tools: ["marksman"],
	},
	{
		// The only lane member that must PROVE a diagnostic fires. cuelsp's
		// coverage is narrow (parse errors only, and only when the package
		// clause is on line 1), so a handshake alone says nothing about whether
		// pi-lens can see a CUE defect at all — the bare-pass default let this
		// fixture ship broken twice.
		lang: "cue",
		finding: {
			server: "cue",
			line: 1,
			message: "expected '}', found 'EOF'",
		},
		handshakeJudgesFinding: true,
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: {
				knownRed:
					"a never-dirty file answers check timed out at every call #5960",
			},
		},
		kit: {
			cleanText: "package smoke\n\na: {}\n",
		},
		dir: "tests/fixtures/tool-smoke/cue",
		file: "bad.cue",
		serverHint: "CUE Language Server (cue lsp serve)",
		tools: ["cue"],
		lspGateMarker: "a: {",
	},
	{
		lang: "prisma",
		finding: {
			server: "prisma",
			line: 16,
			message: "This field declaration is invalid.",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: PRISMA_NESTED,
			confirmedClean: PRISMA_NESTED,
		},
		kit: {
			cleanText:
				'datasource db {\n  provider = "postgresql"\n}\n\nmodel User {\n  id   Int    @id\n  name String\n}\n',
		},
		lspGateMarker: "  id   Int @id\n  name\n}",
		dir: "tests/fixtures/tool-smoke/prisma",
		file: "schema.prisma",
		serverHint: "@prisma/language-server",
		tools: ["@prisma/language-server"],
	},
	{
		lang: "php",
		finding: {
			server: "php",
			line: 6,
			message: "Undefined variable '$naem'.", // spellchecker:disable-line
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				'<?php\nfunction greet(string $name): string\n{\n    return "Hello " . $name;\n}\n',
		},
		// #3310: intelephense publishes an EMPTY set on didOpen, before its
		// whole-workspace index is warm, and the real "Undefined variable"
		// finding once indexing ends. The push wait used to early-return on that
		// first publish, so this row read 0 primary findings — a false clean, not
		// a fixture defect, which is why it was exempt rather than given a longer
		// budget. The handler now holds an indexing server's empty first publish
		// and php carries the measured budget for the index window, so the row is
		// gated again.
		// The undefined-variable read itself, spelled without the fixture's
		// deliberate misspelling: `scripts/` is not excluded from the `typos`
		// check the way `tests/fixtures/**` is, and a marker has to be a literal
		// substring of the fixture so removing it proves the red direction.
		lspGateMarker: '"Hello " . $',
		dir: "tests/fixtures/tool-smoke/php",
		file: "bad.php",
		serverHint: "intelephense",
		tools: ["intelephense"],
	},
	{
		lang: "rust",
		finding: {
			server: "rust",
			line: 3,
			message: "&'static str",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: RUN,
			recreatedModule: RUN,
			outsideDependency: RUN,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			outsideDependency: RUST_OUTSIDE_DEPENDENCY,
			cleanText:
				'fn main() {\n    let v: Vec<i32> = Vec::new();\n    println!("{}", v.len());\n}\n',
			deletedModule: RUST_DELETED_MODULE,
		},
		// The lane-C runner measurement found a rustup proxy on PATH that never
		// completed initialize (#3311). #5949 re-measured the real binary on
		// 2026-12-09: every phase passes (fix confirmed clean on call 1).
		lspGateMarker: '"not a vector"',
		dir: "tests/fixtures/tool-smoke/rust",
		file: "src/main.rs",
		serverHint: "rust-analyzer",
		tools: ["rust-analyzer"],
	},
	{
		// #6012: the error only `cargo check` finds, which rust-analyzer PUSHES and
		// follows with `workspace/diagnostic/refresh`. The pull answer is empty,
		// so a client that clears push state on that request reads this row clean:
		// the `rust` row's own error (a type mismatch) is native analysis and
		// arrives by pull, which is why it never saw the defect.
		lang: "rust-borrow",
		finding: {
			server: "rust",
			line: 7,
			message: "borrow of moved value: `s`",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				'fn main() {\n    let s = String::from("a");\n    println!("{}", s);\n}\n',
		},
		lspGateMarker: 'println!("{}{}", s, t);',
		// #6094: cargo check can publish after the first answer gave up.
		lspGateReadiness: { deadlineMs: 30_000, intervalMs: 1000 },
		dir: "tests/fixtures/tool-smoke/rust-borrow",
		file: "src/main.rs",
		serverHint: "rust-analyzer (cargo check)",
		recheckManifest: "Cargo.toml",
		tools: ["rust-analyzer"],
	},
	{
		// #278: PowerShell Editor Services — a pwsh-bootstrapped module bundle
		// (archive tree bundle), not a binary. Needs pwsh on the runner (present on
		// the nightly ubuntu image); installs the bundle via the archive strategy.
		lang: "powershell",
		finding: {
			severity: "warning",
			server: "powershell",
			line: 3,
			code: "PSUseDeclaredVarsMoreThanAssignments",
			message: "The variable 'unused' is assigned but never used.",
		},
		phases: {
			appears: {
				exempt:
					"PowerShell Editor Services lands its PSScriptAnalyzer pass inside the wait only intermittently #5958",
			},
			fixToClean: NOT_BUILT,
			repeatWriteSilent: NOT_BUILT,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: NOT_BUILT,
			confirmedClean: NOT_BUILT,
		},
		kit: {
			cleanText: "Write-Output 'done'\n",
		},
		// Flaky on ubuntu-latest, measured both ways on the same head: run
		// 35831976090 returned 1 primary finding, run 35833100670 returned 0 with
		// the identical fixture and marker. PowerShell Editor Services bootstraps
		// through pwsh and its PSScriptAnalyzer pass does not always land inside
		// the gate's wait. A row that reds one night in two is worse than no row.
		dir: "tests/fixtures/tool-smoke/powershell",
		file: "bad.ps1",
		serverHint:
			"PowerShell Editor Services (pwsh Start-EditorServices.ps1 -Stdio)",
		tools: ["powershell-editor-services"],
	},
	// Capability-matrix fixtures (#240): one fixture per remaining registered
	// server so `characterize-lsp.mjs` can record each server's diagnostic mode
	// (pull vs push). The mode comes from the server's advertised capabilities at
	// `initialize` — it is content-independent — so for languages that ALREADY
	// have a tool-layer fixture we reuse that file (the deliberately-dirty
	// `bad.*` source the tool layer asserts on) rather than adding a colliding
	// clean duplicate (two `func main`, two `.csproj` would break compilation).
	// New languages (no prior fixture) get a minimal clean source + root marker.
	// Servers needing a toolchain report "unavailable" where it's absent; the
	// fixture stays durable so a provisioned CI run completes the matrix.
	{
		lang: "go",
		finding: {
			server: "go",
			line: 8,
			message:
				'cannot use "not a number" (untyped string constant) as int value',
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: RUN,
			deletedModule: RUN,
			recreatedModule: RUN,
			outsideDependency: RUN,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			outsideDependency: GO_OUTSIDE_DEPENDENCY,
			cleanText: "package main\n\nfunc main() {}\n",
			createdModule: GO_CREATED_MODULE,
			deletedModule: GO_DELETED_MODULE,
		},
		lspGateMarker: 'var gateSeed int = "not a number"',
		dir: "tests/fixtures/tool-smoke/go",
		file: "bad.go",
		serverHint: "gopls",
		tools: ["gopls"],
	},
	{
		lang: "ruby",
		finding: {
			server: "ruby",
			line: 6,
			message: "unterminated string meets end of file",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: {
				exempt:
					"intermittent: the nested fix kept 5 findings for 20 s on run 48269691860, confirmed clean on the two before #5964",
			},
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				"# frozen_string_literal: true\n\ndef greet\n  puts 'hello'\nend\n",
			rangedChanges: true,
		},
		lspGateMarker: "x = 'unterminated",
		dir: "tests/fixtures/tool-smoke/ruby",
		file: "bad.rb",
		serverHint: "ruby-lsp",
		tools: ["ruby-lsp"],
	},
	{
		lang: "csharp",
		finding: {
			server: "csharp",
			line: 7,
			message: "Cannot implicitly convert type 'string' to 'int'",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				"class Program\n{\n    static void Main()\n    {\n        System.Console.WriteLine(1);\n    }\n}\n",
		},
		serverId: "csharp",
		setup: "dotnet restore",
		lspGateMarker: 'int x = "not a number";',
		dir: "tests/fixtures/tool-smoke/csharp",
		file: "Program.cs",
		serverHint: "csharp-ls",
		tools: ["csharp-ls"],
		disableServers: ["omnisharp"],
		expectServerId: "csharp",
	},
	{
		// #6498: the fallback for csharp-ls. No managed install; the shared recipe
		// (scripts/provision-lsp-servers.sh) provides it to the local nightly.
		lang: "omnisharp",
		finding: {
			server: "omnisharp",
			line: 10,
			message: "Cannot implicitly convert type 'string' to 'int'",
		},
		handshakeJudgesFinding: true,
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				"namespace Tally;\n\nclass Counter\n{\n    static void Main()\n    {\n        System.Console.WriteLine(3);\n    }\n}\n",
		},
		serverId: "omnisharp",
		lspGateMarker: 'int total = "three words here";',
		dir: "tests/fixtures/tool-smoke/omnisharp",
		file: "Counter.cs",
		serverHint: "OmniSharp (alternate of csharp-ls)",
		tools: [],
		optionalHostBinary: "OmniSharp",
		disableServers: ["csharp"],
		expectServerId: "omnisharp",
	},
	{
		// #6498: provided by the shared recipe, like OmniSharp above. The server
		// compiles to the phase that resolves names, so an unknown class is its
		// finding and a type mismatch is not.
		lang: "groovy",
		finding: {
			severity: "warning",
			server: "groovy",
			line: 2,
			message: "unable to resolve class MissingTemplate",
		},
		handshakeJudgesFinding: true,
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				"class Greeter {\n    String greet(String name) {\n        return 'Hello, ' + name\n    }\n}\n",
		},
		lspGateMarker: "MissingTemplate template",
		noCleanAnswer:
			"groovy-language-server publishes nothing for a clean file (INV 2026-12-23, #6475)",
		dir: "tests/fixtures/tool-smoke/groovy",
		file: "src/main/groovy/Greeter.groovy",
		serverHint: "groovy-language-server",
		tools: [],
		optionalHostBinary: "groovy-language-server",
	},
	{
		lang: "fsharp",
		finding: {
			server: "fsharp",
			line: 5,
			message: "This expression was expected to have type",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: {
				exempt:
					"a nested copy skips the row's dotnet restore, so fsautocomplete loads no project for it #6475",
			},
			confirmedClean: {
				exempt:
					"a nested copy skips the row's dotnet restore, so fsautocomplete loads no project for it #6475",
			},
		},
		kit: {
			cleanText: "module Program\nlet main = 0\n",
		},
		setup: "dotnet restore",
		// #5904 (fixed by #5916): fsautocomplete loads its project only with
		// AutomaticWorkspaceInit. The cold gate call answered on its first call
		// in every run read for #6050 (nine nightly and branch runs, 4.1 to 6.1 s
		// after the restore, inside the gate's own 8000 ms), so the readiness
		// poll that expert needs (#3405) is not set here.
		lspGateMarker: 'let gateSeed : int = "not a number"',
		dir: "tests/fixtures/tool-smoke/fsharp",
		file: "Program.fs",
		serverHint: "fsautocomplete",
		tools: ["fsautocomplete"],
	},
	// #6050: a script gets an empty publish before its type check, a project
	// file does not, so the fsharp row above cannot see that false clean. The
	// script sits beside a project: with no project root an empty answer reads
	// unconfirmed for another reason and hides it.
	{
		lang: "fsharp-script",
		finding: {
			server: "fsharp",
			line: 5,
			message: "'Array.sum' does not support the type 'string'",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				"let rows: int[] = [| 1; 2 |]\nlet total = rows |> Array.sum\n",
		},
		setup: "dotnet restore",
		lspGateMarker: "let total = rows |> Array.sum",
		dir: "tests/fixtures/tool-smoke/fsharp-script",
		file: "tool.fsx",
		serverHint: "fsautocomplete (script)",
		tools: ["fsautocomplete"],
	},
	{
		lang: "java",
		finding: {
			server: "java",
			line: 4,
			message: "Type mismatch: cannot convert from String to int",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				"public class Bad {\n    public static void main(String[] args) {\n    }\n}\n",
		},
		lspGateMarker: 'int x = "not a number";',
		dir: "tests/fixtures/tool-smoke/java",
		file: "Bad.java",
		serverHint: "jdtls",
		tools: ["jdtls"],
	},
	{
		// The ONLY fixture whose contract is the ABSENCE of a diagnostic
		// (`expectNoMessageMatch`): it proves the lombok javaagent makes the
		// generated getter resolvable. Opting it into the clean gate would assert
		// the opposite of what it exists to prove, and `java` above already gates
		// jdtls. #3217 F7: two java fixtures, one gated row; the phase grid
		// leaves an absence contract out of its population (#5949).
		lang: "java-lombok",
		dir: "tests/fixtures/tool-smoke/java-lombok",
		file: "src/main/java/App.java",
		serverHint: "jdtls + lombok javaagent",
		tools: ["jdtls"],
		lombokJar: true,
		expectNoMessageMatch:
			"getName|undefined|cannot be resolved|cannot find symbol",
	},
	{
		lang: "kotlin",
		finding: {
			server: "kotlin",
			line: 8,
			message: "Type mismatch: inferred type is String but Int was expected",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			// #5962 / #6039: file-private and stdlib-free so (a) a workspace with no
			// build file / kotlin-stdlib reports 0 diagnostics (naming `Int` triggers
			// MISSING_BUILT_IN_DECLARATION without stdlib), and (b) `confirmedClean`
			// sharing the workspace client with `Bad.kt` does not collide with a
			// root-package REDECLARATION.
			cleanText: "private fun ok() {}\n",
		},
		lspGateMarker: 'val gateSeed: Int = "not a number"',
		dir: "tests/fixtures/tool-smoke/kotlin",
		file: "Bad.kt",
		serverHint: "kotlin-language-server",
		tools: ["kotlin-language-server"],
	},
	{
		// #4119: the Lean 4 language server is `lake serve`, supplied by the
		// project's elan/Lake toolchain. pi-lens does not install or manage Lean
		// (see docs/dependencies.md), and the nightly runner carries no elan, so
		// the gate cannot drive a primary finding; the committed Lake project
		// keeps the row durable so a provisioned host completes the handshake.
		// The launch executes the project's `lakefile.lean` (project code) under
		// host trust — the shared field for that class is #4269, not a
		// Lean-specific branch, so this row stays exempt with the same
		// availability limit elixir/rust record (#3311).
		lspGateMarker: '"not a natural number"',
		lang: "lean",
		finding: {
			server: "lean",
			line: 4,
			message: "Type mismatch",
		},
		phases: {
			appears: {
				exempt:
					"the runner provisions no elan/Lake toolchain, so lake serve never starts #5370",
			},
			fixToClean: NOT_BUILT,
			repeatWriteSilent: NOT_BUILT,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: NOT_BUILT,
			confirmedClean: NOT_BUILT,
		},
		kit: {
			cleanText: "def right : Nat := 1\n",
		},
		dir: "tests/fixtures/tool-smoke/lean",
		file: "Main.lean",
		serverHint: "lake serve (Lean 4)",
		tools: [],
		optionalHostBinary: "lake",
	},
	{
		lang: "swift",
		finding: {
			server: "swift",
			line: 4,
			message: "Cannot convert value of type 'String' to specified type 'Int'",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: RUN,
			recreatedModule: RUN,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: 'print("hi")\n',
			deletedModule: SWIFT_DELETED_MODULE,
		},
		lspGateMarker: 'let gateSeed: Int = "not a number"',
		dir: "tests/fixtures/tool-smoke/swift",
		file: "main.swift",
		serverHint: "sourcekit-lsp",
		tools: ["sourcekit-lsp"],
	},
	{
		lang: "dart",
		finding: {
			server: "dart",
			line: 3,
			message:
				"A value of type 'String' can't be assigned to a variable of type 'int'.",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: {
				knownRed:
					"a never-dirty file answers check timed out at every call #5960",
			},
		},
		kit: {
			cleanText: "void main() {\n  print(1);\n}\n",
		},
		lspGateMarker: "int x = 'not a number';",
		dir: "tests/fixtures/tool-smoke/dart",
		file: "bad.dart",
		serverHint: "dart language-server",
		tools: ["dart"],
	},
	{
		lang: "lua",
		finding: {
			severity: "warning",
			server: "lua",
			line: 5,
			code: "undefined-global",
			message: "Undefined global `undefined_global_for_gate`.",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "local x = 1\nreturn x\n",
		},
		lspGateMarker: "undefined_global_for_gate()",
		dir: "tests/fixtures/tool-smoke/lua",
		file: "main.lua",
		serverHint: "lua-language-server",
		tools: ["lua-language-server"],
	},
	{
		lang: "lua-custom-provenance",
		finding: {
			server: "emmylua",
			line: 1,
			message: "diagnostic from pushed custom server",
		},
		phases: {
			appears: RUN,
			fixToClean: NOT_BUILT,
			repeatWriteSilent: NOT_BUILT,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: NOT_BUILT,
			confirmedClean: NOT_BUILT,
		},
		dir: "tests/fixtures/tool-smoke/lua",
		file: "main.lua",
		serverHint: "fake custom lua server",
		tools: [],
		disableServers: ["lua"],
		lspGateMarker: "diagnostic from pushed custom server",
		customServer: {
			id: "emmylua",
			name: "probe custom emmylua",
			extensions: [".lua"],
			command: process.execPath,
			args: [path.join(repoRoot, "tests/fixtures/fake-lsp-server.mjs")],
			rootMarkers: [".git"],
			env: {
				FAKE_LSP_IGNORE_PULL: "1",
				FAKE_LSP_PUSH_DIAGNOSTIC: "1",
			},
		},
	},
	{
		lang: "cpp",
		finding: {
			server: "cpp",
			line: 2,
			message:
				"Cannot initialize a variable of type 'int' with an lvalue of type",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "int main() { return 0; }\n",
		},
		lspGateMarker: 'int gate_seed = "not a number";',
		dir: "tests/fixtures/tool-smoke/cpp",
		file: "main.cpp",
		serverHint: "clangd",
		tools: ["clangd"],
	},
	{
		lang: "zig",
		finding: {
			server: "zig",
			line: 3,
			message: "unused local constant",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "pub fn main() void {}\n",
		},
		lspGateMarker: "const x: u32 = 5;",
		dir: "tests/fixtures/tool-smoke/zig",
		file: "bad.zig",
		serverHint: "zls",
		tools: ["zls"],
	},
	{
		lang: "haskell",
		finding: {
			server: "haskell",
			line: 7,
			message: "Couldn't match type",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			// `main` leads the file: the liveness hover reads line 1, and HLS
			// answers none on the `module` keyword.
			cleanText: "main :: IO ()\nmain = return ()\n",
		},
		lspGateMarker: 'gateSeed = "not a number"',
		noCleanAnswer:
			"haskell-language-server publishes nothing while the set stays empty (INV 2026-12-23, #6475)",
		// HLS refuses a module the enclosing package's cabal file does not list.
		confirmedCleanProjectBoundary: true,
		dir: "tests/fixtures/tool-smoke/haskell",
		file: "Main.hs",
		serverHint: "haskell-language-server",
		tools: ["haskell-language-server"],
	},
	{
		lang: "elixir",
		finding: {
			server: "elixir",
			line: 4,
			message: "undefined function undefined_function/0",
		},
		phases: {
			appears: RUN,
			fixToClean: NOT_BUILT,
			repeatWriteSilent: NOT_BUILT,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: NOT_BUILT,
			confirmedClean: NOT_BUILT,
		},
		kit: {
			cleanText: "defmodule Smoke do\n  def greet do\n    :ok\n  end\nend\n",
			rangedChanges: true,
		},
		setup: "mix deps.get",
		lspGateMarker: "undefined_function()",
		serverId: "elixir",
		// Same fixture as Expert's row: tool-smoke/elixir keeps bad.ex at the
		// project root, which Mix never compiles (#3405).
		dir: "tests/fixtures/tool-smoke/elixir-mix",
		file: "lib/bad.ex",
		serverHint: "elixir-ls",
		tools: ["elixir-ls"],
		disableServers: ["expert"],
		expectServerId: "elixir",
	},
	{
		// Expert is an alternate Elixir primary. Disabling ElixirLS makes this
		// fixture exercise Expert's managed GitHub binary through initialize.
		// The seeded error sits under lib/ (#3405): Mix compiles only
		// `elixirc_paths` (["lib"]), so the old fixture's root-level bad.ex was
		// never compiled and Expert had nothing to publish for it.
		setup: "mix deps.get",
		// Expert compiles only once its Mix project is active, which boots a
		// separate BEAM node: the cold call answers 0 and a later call answers
		// the seeded error (#3405). The deadline is a measurement; see the PR
		// body.
		lspGateReadiness: {
			deadlineMs: 150_000,
			intervalMs: 1000,
			retriesConfirmedClean:
				"Expert answers the cold call empty before its project node is up",
		},
		lspGateMarker: "undefined_function()",
		lang: "expert",
		finding: {
			server: "expert",
			line: 4,
			message: "undefined function undefined_function/0",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: {
				knownRed:
					"Expert gives a file that was only opened no compiled answer, so it reads check timed out until its next edit #5960",
			},
		},
		kit: {
			cleanText: "defmodule Smoke do\n  def greet do\n    :ok\n  end\nend\n",
			watchedControlText:
				"defmodule SmokeControl do\n  def greet do\n    undefined_function()\n  end\nend\n",
		},
		serverId: "expert",
		dir: "tests/fixtures/tool-smoke/elixir-mix",
		file: "lib/bad.ex",
		serverHint: "Expert (alternate of ElixirLS)",
		tools: ["expert"],
		disableServers: ["elixir"],
		expectServerId: "expert",
	},
	{
		lang: "gleam",
		finding: {
			server: "gleam",
			line: 4,
			message: "Type mismatch",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: {
				knownRed:
					"a never-dirty file answers check timed out at every call #5960",
			},
		},
		kit: {
			cleanText: "pub fn main() -> Int {\n  1\n}\n",
			conformanceCleanText: "pub fn main() -> Int {\n  2\n}\n",
			watchedControlText: 'pub fn control() -> Int {\n  "not an int"\n}\n',
		},
		lspGateMarker: '"not an int"',
		dir: "tests/fixtures/tool-smoke/gleam",
		file: "src/smoke.gleam",
		serverHint: "gleam lsp",
		tools: ["gleam"],
	},
	{
		lang: "typst",
		finding: {
			server: "tinymist",
			line: 6,
			message: "unknown variable: undefined_function",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: {
				knownRed:
					"a never-dirty file answers check timed out at every call #5960",
			},
		},
		kit: {
			cleanText:
				"#let answer = 1 + 1\n\nThis is a Typst smoke fixture: #answer.\n",
		},
		// #3405: the fixture's lang is the file family, the server is tinymist.
		// Declared here so a script that keys a row by SERVER id (the save-verdict
		// probe's table) resolves the fixture to "tinymist" without a second
		// alias table.
		serverId: "tinymist",
		dir: "tests/fixtures/tool-smoke/typst",
		file: "main.typ",
		serverHint: "tinymist",
		tools: ["tinymist"],
		lspGateMarker: "#undefined_function",
	},
	{
		lang: "ocaml",
		finding: {
			server: "ocaml",
			line: 4,
			message:
				"This expression has type string but an expression was expected of type",
		},
		// ocamllsp reports "No config found" until the project is built. The
		// seeded type error fails `dune build`, so the merlin config it writes
		// is the proof that the build reached main.ml.
		setup: {
			command: ["dune", "build"],
			proof: "_build/default/.merlin-conf/exe-main",
			// A nested copy (`nestedFixtureCopy`) is built from the workspace root.
			nestedProof: "_build/default/{name}/.merlin-conf/exe-main",
			server: "ocamllsp",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "let () = ()\n",
		},
		lspGateMarker: 'let _gate_seed : int = "not a number"',
		dir: "tests/fixtures/tool-smoke/ocaml",
		file: "main.ml",
		serverHint: "ocamllsp",
		tools: ["ocaml-lsp-server"],
	},
	{
		lang: "clojure",
		finding: {
			server: "clojure",
			line: 2,
			message: "Found an opening ( with no matching )",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "(ns main)\n\n(defn -main [& _args]\n  nil)\n",
		},
		lspGateMarker: "(defn broken [x",
		dir: "tests/fixtures/tool-smoke/clojure",
		file: "main.clj",
		serverHint: "clojure-lsp",
		tools: ["clojure-lsp"],
	},
	{
		lang: "fish",
		finding: {
			server: "fish",
			line: 1,
			message: "extra closing token",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "if true\n    echo hi\nend\n",
		},
		// Local and ubuntu probes could not establish a ready client. The
		// documented alternate defects are unknown command, unreachable code,
		// deprecated syntax, and missing block terminators.
		lspGateMarker: "function; end; end;",
		dir: "tests/fixtures/tool-smoke/fish",
		file: "bad.fish",
		serverHint: "fish-lsp",
		tools: ["fish-lsp"],
	},
	{
		lang: "cmake",
		// #6175 (2026-12-23): no row of this server can name a finding.
		noDiagnostics:
			"cmake-language-server 0.1.11 has no diagnostics: the word does not occur in its source and it sends no publishDiagnostics",
		phases: {
			appears: {
				exempt: "cmake-language-server documents no diagnostics provider #6475",
			},
			fixToClean: NOT_BUILT,
			repeatWriteSilent: NOT_BUILT,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: NOT_BUILT,
			confirmedClean: NOT_BUILT,
		},
		kit: {
			cleanText: "cmake_minimum_required(VERSION 3.20)\nproject(smoke)\n",
		},
		// The local probe resolved cmake-language-server but could not establish
		// a ready client. Its upstream README documents completion, hover, and
		// formatting, but no diagnostics provider.
		dir: "tests/fixtures/tool-smoke/cmake",
		file: "CMakeLists.txt",
		serverHint: "cmake-language-server",
		tools: ["cmake-language-server"],
	},
	{
		lang: "nix",
		finding: {
			server: "nix",
			line: 2,
			message: "undefined variable `undefinedVariableForGate`",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "{ outputs = _: { gateSeed = 1; }; }\n",
		},
		lspGateMarker: "undefinedVariableForGate",
		dir: "tests/fixtures/tool-smoke/nix",
		file: "flake.nix",
		serverHint: "nixd",
		tools: ["nixd"],
	},
	{
		lang: "vue",
		finding: {
			server: "typescript",
			line: 3,
			message: "Type 'string' is not assignable to type 'number'.",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				'<template><div>{{ count }}</div></template>\n<script setup lang="ts">\nconst count: number = 1;\n</script>\n',
		},
		setup: "npm i vue typescript@5.9.3 --no-audit --no-fund",
		lspGateMarker: 'const count: number = "not a number";',
		dir: "tests/fixtures/tool-smoke/vue",
		file: "App.vue",
		serverHint: "@vue/language-server",
		tools: ["@vue/language-server", "typescript-language-server"],
		expectLaunchVariant: "classic",
	},
	{
		lang: "svelte",
		finding: {
			server: "svelte",
			line: 2,
			message: "Type 'string' is not assignable to type 'number'.",
		},
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText:
				'<script lang="ts">\n  const count: number = 1;\n</script>\n\n<div>{count}</div>\n',
		},
		lspGateMarker: 'let count: number = "not a number"',
		dir: "tests/fixtures/tool-smoke/svelte",
		file: "App.svelte",
		serverHint: "svelte-language-server",
		tools: ["svelte-language-server"],
	},
	// Auxiliary LSP (cross-cutting, diagnostic-only) — attaches alongside the
	// primary language server. `auxiliaryServerIds` switches the touch to the
	// with-auxiliary scope; `auxiliarySourceMatch` asserts the auxiliary actually
	// produced a finding (proves install→spawn→scan→publish). `gitInit` gives the
	// temp workspace a .git so opengrep's repo-rooted server treats the fixture as
	// in-workspace. Generic: add a server-def + profile and a fixture entry here.
	{
		lang: "opengrep",
		finding: {
			server: "opengrep",
			line: 7,
			message: "Avoid eval() on untrusted input",
		},
		kit: {
			cleanText:
				'// Fixture for the auxiliary-LSP harness layer: the sibling `.opengrep.yml` rule\n// flags an `eval(userInput)` (code injection) — a hermetic local rule, so the\n// scan needs no network `auto` ruleset. The harness drives this through the\n// with-auxiliary touchFile path and asserts the opengrep (source "Semgrep")\n// diagnostic comes back.\nfunction run(userInput) {\n\treturn userInput;\n}\n\nrun(1);\n',
		},
		dir: "tests/fixtures/tool-smoke/opengrep-aux",
		file: "danger.js",
		serverHint: "opengrep (auxiliary)",
		tools: ["opengrep"],
		auxiliaryServerIds: ["opengrep"],
		auxiliarySourceMatch: "semgrep|opengrep",
		gitInit: true,
	},
	// ast-grep structural linter (auxiliary, sgconfig-gated). The fixture carries an
	// sgconfig.yml + a rule dir, so the ast-grep LSP roots on it and scans the team's
	// own rule (#239 Phase 1). Proves install→spawn→compile-rules→scan→publish.
	{
		lang: "ast-grep",
		finding: {
			server: "ast-grep",
			line: 2,
			message: "Avoid console.log in committed code",
		},
		kit: {
			cleanText: "function run() {\n\treturn 1;\n}\n\nrun();\n",
		},
		dir: "tests/fixtures/tool-smoke/ast-grep-aux",
		file: "danger.js",
		serverHint: "ast-grep (auxiliary)",
		tools: ["ast-grep"],
		auxiliaryServerIds: ["ast-grep"],
		auxiliarySourceMatch: "ast[-_]?grep",
		gitInit: true,
	},
	// zizmor GitHub Actions security scanner (auxiliary, #272). The fixture is a
	// workflow that interpolates an attacker-controllable issue title into a `run:`
	// step — zizmor's offline `template-injection` audit (no token needed) flags it.
	// Proves install→spawn→scan→publish on the with-auxiliary path.
	{
		lang: "zizmor",
		finding: {
			server: "zizmor",
			line: 17,
			message: "code injection via template expansion",
		},
		kit: {
			cleanText:
				"name: ci\non:\n  issues:\n    types: [opened]\n\npermissions: {}\n\njobs:\n  echo-title:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Print the issue title\n        run: echo hello\n",
		},
		dir: "tests/fixtures/tool-smoke/zizmor-aux",
		file: ".github/workflows/ci.yml",
		serverHint: "zizmor (auxiliary)",
		tools: ["zizmor"],
		auxiliaryServerIds: ["zizmor"],
		auxiliarySourceMatch: "zizmor",
		gitInit: true,
	},
	// typos source-code spell checker (auxiliary, #283). The fixture is a markdown
	// doc with several known misspellings — typos' compiled-in dictionary flags
	// them with NO config (allow-list based). A markdown fixture deliberately
	// exercises the option-B prose coverage (the novel scope vs the code-only
	// auxiliaries). Proves install→spawn→scan→publish on the with-auxiliary path.
	{
		lang: "typos",
		finding: {
			severity: "hint",
			server: "typos",
			line: 3,
			message: "`recieve` should be `receive`", // spellchecker:disable-line
		},
		kit: {
			cleanText:
				"# Release notes\n\nWe receive the payload and process it before the response is sent.\nThis sentence has a known typo so the spell checker has something to flag.\n",
		},
		dir: "tests/fixtures/tool-smoke/typos-aux",
		file: "notes.md",
		serverHint: "typos (auxiliary)",
		tools: ["typos-lsp"],
		auxiliaryServerIds: ["typos"],
		auxiliarySourceMatch: "typos",
		gitInit: true,
	},
	// fallow-lsp (auxiliary, opt-in, language-scoped to JS/TS; #4929). The fixture
	// exports a function nothing imports, which fallow reports as `unused-export`.
	// The harness names the server in `auxiliaryServerIds` directly, so this proves
	// the pinned download -> sha256 check -> spawn -> scan -> publish path without
	// the `fallow.enabled` gate (the gate has its own tests and verify scenario).
	{
		lang: "fallow",
		finding: {
			// fallow publishes unused code as an LSP hint.
			severity: "hint",
			server: "fallow",
			line: 4,
			message: "Export 'unusedExport' is unused",
		},
		kit: {
			cleanText:
				"export function used(): number {\n\treturn 1;\n}\n\nused();\n",
		},
		dir: "tests/fixtures/tool-smoke/fallow-aux",
		file: "src/util.ts",
		serverHint: "fallow-lsp (auxiliary)",
		tools: ["fallow-lsp"],
		auxiliaryServerIds: ["fallow"],
		auxiliarySourceMatch: "fallow",
		// The late-delivery layer turns it on as a user does: the flag (the
		// config key is global-scope, so a project file cannot set it).
		lateFlags: ["lens-fallow"],
		gitInit: true,
	},
	// ast-grep no-sgconfig BASELINE (#239 Phase 2). NO sgconfig in the fixture, so
	// the server must attach everywhere and launch with `lsp --config <shipped
	// baseline>` to run pi-lens's bundled ruleset (`arr.sort()` → the shipped
	// `no-sort-without-comparator`). Proves the baseline path, distinct from the
	// sgconfig-gated team-rules path above.
	{
		lang: "ast-grep-baseline",
		finding: {
			severity: "warning",
			server: "ast-grep",
			line: 5,
			code: "no-sort-without-comparator",
			message: ".sort()/.toSorted() without a compare function",
		},
		dir: "tests/fixtures/tool-smoke/ast-grep-baseline",
		file: "bad.ts",
		serverHint: "ast-grep (no-sgconfig baseline)",
		tools: ["ast-grep"],
		auxiliaryServerIds: ["ast-grep"],
		auxiliarySourceMatch: "ast[-_]?grep",
		gitInit: true,
	},
	// Alternate primary servers — a second language server for a language whose
	// default is registered ahead of it (deno↔typescript, jedi↔pyright). They are
	// reached only when the default is unavailable/disabled, so the harness writes
	// a `.pi-lens/lsp.json` disabling the default into the temp workspace (the real
	// user-facing selection mechanism) → getClientForFile falls through to the
	// alternate. The alternate must spawn + handshake + diagnose; `finding.server` proves
	// the alternate (not the default) produced it. Both auto-install via their `tools` ids under --install.
	{
		lang: "deno",
		finding: {
			server: "deno",
			line: 6,
			message: "Type 'string' is not assignable to type 'number'.",
		},
		handshakeJudgesFinding: true,
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: RUN,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "export const greeting: number = 1;\n",
			createdModule: DENO_CREATED_MODULE,
		},
		serverId: "deno",
		lspGateMarker: '"not a number"',
		dir: "tests/fixtures/tool-smoke/deno-alt",
		file: "bad.ts",
		serverHint: "deno (alternate of typescript)",
		tools: ["deno"],
		disableServers: ["typescript"],
		expectServerId: "deno",
	},
	{
		lang: "jedi",
		finding: {
			server: "python-jedi",
			line: 5,
			message: "SyntaxError: expected ':'",
		},
		handshakeJudgesFinding: true,
		phases: {
			appears: RUN,
			fixToClean: RUN,
			repeatWriteSilent: RUN,
			createdModule: NOT_BUILT,
			deletedModule: NOT_BUILT,
			recreatedModule: NOT_BUILT,
			outsideDependency: NOT_BUILT,
			secondProject: RUN,
			confirmedClean: RUN,
		},
		kit: {
			cleanText: "def greet(name):\n    print(name)\n",
		},
		serverId: "python-jedi",
		lspGateMarker: "def greet(name)",
		dir: "tests/fixtures/tool-smoke/jedi-alt",
		file: "bad.py",
		serverHint: "jedi (alternate of pyright)",
		tools: ["jedi-language-server"],
		disableServers: ["python"],
		expectServerId: "python-jedi",
	},
];

/**
 * The real-server fixture population (#6247 S2): `LSP_FIXTURES` minus the
 * repository's fake LSP test double (`lua-custom-provenance`). Every consumer
 * that publishes or judges real-server data reads this selector and nothing
 * else; the smoke gate and phase grid keep the full list because the fake
 * custom server is the #2776 provenance regression they drive.
 */
export function realServerFixtures() {
	return LSP_FIXTURES.filter((fx) => !isFakeLspFixture(fx));
}

/**
 * Formatter fixtures (--format): a deliberately mis-formatted but otherwise
 * valid file per language. The expected `formatter` (by name, per
 * `listAllFormatters()`) must be selected by `getFormattersForFile` and, when
 * run via the real `formatFile`, must reformat the file (`changed === true`).
 * `tools` are installer ids to prefetch under --install (formatters auto-install
 * via their own resolveCommand otherwise). Toolchain-gated entries only pass
 * where the language toolchain is present (⚠ skip otherwise).
 *
 * STYLE-PRESERVING CONTRACT (#1144). biome/prettier/ruff/shfmt refuse to format
 * when the workspace has NO formatter config AND the file offers no indentation
 * evidence to pin — formatting would otherwise impose the tool's stock style.
 * A `reformat` fixture for one of those four must therefore ship a config OR
 * contain indented lines, else it legitimately no-ops and the row fails. The
 * `expect: "preserve"` fixture pins the refusal itself.
 */
const FORMAT_FIXTURES = [
	{
		// biome is pi-lens's smart-default JS/TS formatter (not prettier, which
		// only wins with explicit project config).
		lang: "javascript",
		dir: "tests/fixtures/format-smoke/javascript",
		file: "messy.js",
		formatter: "biome",
		tools: ["biome"],
	},
	{
		lang: "python",
		dir: "tests/fixtures/format-smoke/python",
		file: "messy.py",
		formatter: "ruff",
		tools: ["ruff"],
	},
	{
		lang: "toml",
		dir: "tests/fixtures/format-smoke/toml",
		file: "messy.toml",
		formatter: "taplo",
		tools: ["taplo"],
	},
	{
		lang: "shell",
		dir: "tests/fixtures/format-smoke/shell",
		file: "messy.sh",
		formatter: "shfmt",
		tools: ["shfmt"],
	},
	{
		// css keeps a smart-default formatter policy (biome), so the formatter
		// is auto-selected without project config.
		lang: "css",
		dir: "tests/fixtures/format-smoke/css",
		file: "messy.css",
		formatter: "biome",
		tools: ["biome"],
	},
	{
		// html/yaml have NO unconfigured default (#2384: template markers) —
		// prettier is only selected with explicit config, so the fixtures ship
		// a `.prettierrc`, like markdown/json below.
		lang: "html",
		dir: "tests/fixtures/format-smoke/html",
		file: "messy.html",
		formatter: "prettier",
		tools: ["prettier"],
	},
	{
		// #2777: the nested ignore is discovered from the formatter child cwd.
		// The harness classifies the intentional no-change result as a visible
		// preservation pass when the nested ignore is honored.
		lang: "prettier-nested-ignore",
		dir: "tests/fixtures/format-smoke/prettier-nested-ignore",
		file: "packages/app/ignored.ts",
		formatter: "prettier",
		expect: "preserve",
		tools: ["prettier"],
		expectedCwd: "packages/app",
		expectedReason: "marker:.prettierignore",
	},
	{
		lang: "yaml",
		dir: "tests/fixtures/format-smoke/yaml",
		file: "messy.yaml",
		formatter: "prettier",
		tools: ["prettier"],
	},
	{
		// markdown/json have NO smart-default policy — prettier is only selected
		// with explicit config, so the fixture ships a `.prettierrc`.
		lang: "markdown",
		dir: "tests/fixtures/format-smoke/markdown",
		file: "messy.md",
		formatter: "prettier",
		tools: ["prettier"],
	},
	{
		lang: "json",
		dir: "tests/fixtures/format-smoke/json",
		file: "messy.json",
		formatter: "prettier",
		tools: ["prettier"],
	},
	// Toolchain-gated (skip where the toolchain is absent).
	{
		lang: "go",
		dir: "tests/fixtures/format-smoke/go",
		file: "messy.go",
		formatter: "gofmt",
		tools: [],
	},
	{
		lang: "rust",
		dir: "tests/fixtures/format-smoke/rust",
		file: "messy.rs",
		formatter: "rustfmt",
		tools: [],
	},
	{
		lang: "dart",
		dir: "tests/fixtures/format-smoke/dart",
		file: "messy.dart",
		formatter: "dart",
		tools: [],
	},
	{
		lang: "zig",
		dir: "tests/fixtures/format-smoke/zig",
		file: "messy.zig",
		formatter: "zig",
		tools: [],
	},
	{
		lang: "cue",
		dir: "tests/fixtures/format-smoke/cue",
		file: "messy.cue",
		formatter: "cue",
		tools: ["cue"],
	},
	{
		// ktlint is a smart-default (auto-installs); elixir's `mix format` is
		// toolchain-detected. No project config required.
		lang: "kotlin",
		dir: "tests/fixtures/format-smoke/kotlin",
		file: "messy.kt",
		formatter: "ktlint",
		tools: ["ktlint"],
	},
	{
		// ktfmt wins over the ktlint smart-default when the project ships its
		// .ktfmt opt-in marker (#129).
		lang: "kotlin",
		dir: "tests/fixtures/format-smoke/kotlin-ktfmt",
		file: "messy.kt",
		formatter: "ktfmt",
		tools: ["ktfmt"],
	},
	{
		lang: "elixir",
		dir: "tests/fixtures/format-smoke/elixir",
		file: "messy.ex",
		formatter: "mix",
		tools: [],
	},
	{
		// Config-gated formatters: the fixture ships the config each one's detect()
		// requires (gleam.toml / .rubocop.yml / .sqlfluff). csharpier needs the
		// `dotnet csharpier` tool installed (no config).
		lang: "gleam",
		dir: "tests/fixtures/format-smoke/gleam",
		file: "messy.gleam",
		formatter: "gleam",
		tools: ["gleam"],
	},
	{
		lang: "typst",
		dir: "tests/fixtures/format-smoke/typst",
		file: "messy.typ",
		formatter: "typstyle",
		tools: ["typstyle"],
	},
	{
		lang: "ruby",
		dir: "tests/fixtures/format-smoke/ruby",
		file: "messy.rb",
		formatter: "rubocop",
		tools: ["rubocop"],
	},
	{
		lang: "sql",
		dir: "tests/fixtures/format-smoke/sql",
		file: "messy.sql",
		formatter: "sqlfluff",
		tools: ["sqlfluff"],
	},
	{
		lang: "csharp",
		dir: "tests/fixtures/format-smoke/csharp",
		file: "messy.cs",
		formatter: "csharpier",
		tools: [],
	},
	{
		lang: "terraform",
		dir: "tests/fixtures/format-smoke/terraform",
		file: "messy.tf",
		formatter: "terraform",
		tools: [],
	},
	{
		lang: "fsharp",
		dir: "tests/fixtures/format-smoke/fsharp",
		file: "messy.fs",
		formatter: "fantomas",
		tools: [],
	},
	{
		lang: "powershell",
		dir: "tests/fixtures/format-smoke/powershell",
		file: "messy.ps1",
		formatter: "psscriptanalyzer-format",
		tools: [],
	},
	{
		// Config-gated alternates: black is selected over ruff via pyproject
		// [tool.black]; standardrb over rubocop via .standard.yml; cmake-format
		// needs a .cmake-format.yaml. Each fixture ships that config.
		lang: "python-black",
		dir: "tests/fixtures/format-smoke/python-black",
		file: "messy.py",
		formatter: "black",
		tools: ["black"],
	},
	{
		lang: "ruby-standard",
		dir: "tests/fixtures/format-smoke/ruby-standard",
		file: "messy.rb",
		formatter: "standardrb",
		tools: [],
	},
	{
		lang: "cmake",
		dir: "tests/fixtures/format-smoke/cmake",
		file: "messy.cmake",
		formatter: "cmake-format",
		tools: ["cmake-format"],
	},
	{
		// oxfmt (the JS Oxidation Compiler formatter) is selected over biome via a
		// package.json `oxfmt` devDependency — the real npm package name (the
		// scoped `@oxc-project/oxfmt` the code used to look for doesn't exist).
		lang: "js-oxfmt",
		dir: "tests/fixtures/format-smoke/js-oxfmt",
		file: "messy.js",
		formatter: "oxfmt",
		tools: ["oxfmt"],
	},
	// Standalone-binary formatters (no language runtime needed) — each fixture
	// ships the config its detect() requires (stylua.toml / .cljfmt.edn /
	// .php-cs-fixer.php / .editorconfig); ormolu needs none.
	{
		lang: "lua",
		dir: "tests/fixtures/format-smoke/lua",
		file: "messy.lua",
		formatter: "stylua",
		tools: ["stylua"],
	},
	{
		lang: "haskell",
		dir: "tests/fixtures/format-smoke/haskell",
		file: "Messy.hs",
		formatter: "ormolu",
		tools: [],
	},
	{
		lang: "clojure",
		dir: "tests/fixtures/format-smoke/clojure",
		file: "messy.clj",
		formatter: "cljfmt",
		tools: ["cljfmt"],
	},
	{
		lang: "php",
		dir: "tests/fixtures/format-smoke/php",
		file: "messy.php",
		formatter: "php-cs-fixer",
		tools: ["php-cs-fixer"],
	},
	{
		lang: "java-gjf",
		dir: "tests/fixtures/format-smoke/java-gjf",
		file: "Messy.java",
		formatter: "google-java-format",
		tools: ["google-java-format"],
	},
	{
		lang: "cpp",
		dir: "tests/fixtures/format-smoke/cpp",
		file: "messy.cpp",
		formatter: "clang-format",
		tools: [],
	},
	{
		lang: "nix",
		dir: "tests/fixtures/format-smoke/nix",
		file: "messy.nix",
		formatter: "nixfmt",
		tools: [],
	},
	{
		lang: "terragrunt",
		dir: "tests/fixtures/format-smoke/terragrunt",
		file: "terragrunt.hcl",
		formatter: "terragrunt-hcl",
		tools: ["terragrunt"],
	},
	{
		lang: "swift",
		dir: "tests/fixtures/format-smoke/swift",
		file: "messy.swift",
		formatter: "swiftformat",
		tools: [],
	},
	{
		lang: "ocaml",
		dir: "tests/fixtures/format-smoke/ocaml",
		file: "messy.ml",
		formatter: "ocamlformat",
		tools: [],
	},
	// No evidence, one row per bucket that needs some: pi-lens must not write.
	{
		lang: "no-evidence-node",
		dir: "tests/fixtures/format-smoke/no-evidence-node",
		file: "messy.js",
		formatter: "biome",
		expect: "decline",
		tools: ["biome"],
	},
	{
		lang: "no-evidence-config",
		dir: "tests/fixtures/format-smoke/no-evidence-config",
		file: "messy.py",
		formatter: "ruff",
		expect: "decline",
		tools: ["ruff"],
	},
	{
		// Inverse of every row above: the project has biome (lockfile) but no
		// style config and the file has no indented line, so #1144's style-preserving
		// refusal must leave it byte-identical. A rewrite here means the stock
		// style is being imposed on repos that never chose it.
		lang: "preserve-unconfigured",
		dir: "tests/fixtures/format-smoke/preserve-unconfigured",
		file: "messy.js",
		formatter: "biome",
		expect: "preserve",
		tools: ["biome"],
	},
];

/**
 * Autofix fixtures (--autofix): a file with a SAFELY-autofixable lint violation.
 * The pipeline's safe-autofix phase (`runAutofix`) must select the expected
 * `tool` (per the autofix policy) and apply its fix (`fixedCount > 0`). This is
 * the pipeline path that mutates files via `--fix`/`--write` — distinct from
 * lint dispatch (lint-only) and the formatter pipeline (--format). Config-gated
 * tools ship the config their policy needs. `tools` are installer ids to
 * prefetch under --install.
 */
const AUTOFIX_FIXTURES = [
	{
		// ruff is a smart-default autofix for Python; F401 (unused import) is a
		// safe fix.
		lang: "python",
		expected: '\nprint("hello")\n',
		dir: "tests/fixtures/autofix-smoke/python",
		file: "messy.py",
		tool: "ruff",
		tools: ["ruff"],
	},
	{
		// biome is the smart-default JS/TS autofix (eslint only with .eslintrc).
		lang: "javascript",
		expected: "const x = 1;\nconsole.log(x);\n",
		dir: "tests/fixtures/autofix-smoke/javascript",
		file: "messy.js",
		tool: "biome",
		tools: ["biome"],
	},
	{
		lang: "ruby",
		expected: "# frozen_string_literal: true\n\nx = 1\nputs x\n",
		dir: "tests/fixtures/autofix-smoke/ruby",
		file: "messy.rb",
		tool: "rubocop",
		tools: ["rubocop"],
	},
	{
		// sqlfluff is smart-default for .sql, but the tool needs a dialect to run,
		// so the fixture ships a minimal .sqlfluff.
		lang: "sql",
		expected: "select a from mytable\n",
		dir: "tests/fixtures/autofix-smoke/sql",
		file: "messy.sql",
		tool: "sqlfluff",
		tools: ["sqlfluff"],
	},
	{
		// rust-clippy is smart-default for .rs; needless_return is a
		// MachineApplicable fix `cargo clippy --fix` rewrites. Needs a cargo project.
		lang: "rust",
		expected:
			'fn f() -> i32 {\n    1\n}\n\nfn main() {\n    println!("{}", f());\n}\n',
		packageWide: true,
		dir: "tests/fixtures/autofix-smoke/rust",
		file: "src/main.rs",
		tool: "rust-clippy",
		tools: [],
	},
	{
		// dart-analyze is smart-default for .dart; `dart fix --apply` applies the
		// prefer_const_declarations fix enabled in analysis_options.yaml.
		lang: "dart",
		expected: "void main() {\n  const x = 1;\n  print(x);\n}\n",
		packageWide: true,
		dir: "tests/fixtures/autofix-smoke/dart",
		file: "lib/messy.dart",
		tool: "dart-analyze",
		// Not a command id: production runs `dart` straight from PATH.
		command: "dart",
		tools: [],
	},
	{
		// stylelint is smart-default for .css but needs a config to run; the
		// fixture ships .stylelintrc.json (color-hex-length:short fixes #ffffff).
		lang: "css",
		expected: "a {\n  color: #fff;\n}\n",
		dir: "tests/fixtures/autofix-smoke/css",
		file: "messy.css",
		tool: "stylelint",
		tools: ["stylelint"],
	},
	{
		// eslint is config-first: only selected when an eslint config is present
		// (eslint.config.js here). semi fixes the missing semicolons. eslint is
		// not auto-installed, so it must be on PATH.
		lang: "javascript-eslint",
		expected: "const x = 1;\nconsole.log(x);\n",
		dir: "tests/fixtures/autofix-smoke/javascript-eslint",
		file: "messy.js",
		tool: "eslint",
		tools: [],
	},
	{
		// golangci-lint is config-first (.golangci.yml); the gofmt fixer reformats.
		lang: "go",
		expected: "package main\n\nfunc main() {\n\tx := 1\n\t_ = x\n}\n",
		dir: "tests/fixtures/autofix-smoke/go",
		file: "main.go",
		tool: "golangci-lint",
		tools: ["golangci-lint"],
	},
	{
		// #6775: a package of two files. Only the edited one is rewritten; the
		// folder event fails on any change to lib.go.
		lang: "go-package",
		expected: "package main\n\nfunc main() {\n\tx := helper()\n\t_ = x\n}\n",
		dir: "tests/fixtures/autofix-smoke/go-package",
		file: "main.go",
		tool: "golangci-lint",
		tools: ["golangci-lint"],
	},
	{
		// markdownlint is smart-default; --fix strips trailing whitespace (MD009).
		lang: "markdown",
		expected: "# Title\n\nHello world\n",
		dir: "tests/fixtures/autofix-smoke/markdown",
		file: "messy.md",
		tool: "markdownlint",
		tools: ["markdownlint"],
	},
	{
		// oxlint is config-first (.oxlintrc.json); --fix rewrites eqeqeq (no-var has no safe fix).
		lang: "js-oxlint",
		expected: 'console.log(typeof 1 === "number");\n',
		dir: "tests/fixtures/autofix-smoke/js-oxlint",
		file: "messy.js",
		tool: "oxlint",
		tools: ["oxlint"],
	},
	{
		// ktfmt is config-first (.ktfmt opt-in marker); it reformats the collapsed
		// body in place. Auto-installs via the maven-JAR strategy (#129).
		lang: "kotlin-ktlint",
		expected: "fun main() {\n    val x = 1\n    println(x)\n}\n",
		dir: "tests/fixtures/autofix-smoke/kotlin-ktlint",
		file: "messy.kt",
		tool: "ktlint",
		tools: ["ktlint"],
	},
	{
		lang: "kotlin-ktfmt",
		dir: "tests/fixtures/autofix-smoke/kotlin-ktfmt",
		file: "messy.kt",
		tool: "ktfmt",
		tools: ["ktfmt"],
	},
];

/**
 * The same rows with the file excluded by the tool's own config: nothing to do,
 * never a failed fixer (#6839). ktfmt has no exclusion, and rust-clippy reads
 * only what the crate reaches.
 */
const AUTOFIX_EXCLUSIONS = {
	javascript: {
		"biome.json": '{ "files": { "includes": ["**", "!messy.js"] } }\n',
	},
	python: { "ruff.toml": 'line-length = 88\nexclude = ["messy.py"]\n' },
	ruby: {
		".rubocop.yml":
			"AllCops:\n  NewCops: disable\n  Exclude:\n    - messy.rb\n",
	},
	sql: { ".sqlfluffignore": "messy.sql\n" },
	dart: {
		"analysis_options.yaml":
			"analyzer:\n  exclude:\n    - lib/messy.dart\nlinter:\n  rules:\n    - prefer_const_declarations\n",
	},
	css: { ".stylelintignore": "messy.css\n" },
	"javascript-eslint": {
		"eslint.config.js":
			'module.exports = [{ ignores: ["messy.js"] }, { rules: { semi: ["error", "always"] } }];\n',
	},
	go: {
		".golangci.yml":
			'version: "2"\nformatters:\n  enable:\n    - gofmt\n  exclusions:\n    paths:\n      - main.go\n',
	},
	markdown: { ".markdownlint-cli2.jsonc": '{ "ignores": ["messy.md"] }\n' },
	"js-oxlint": {
		".oxlintrc.json":
			'{ "rules": { "eqeqeq": "error" }, "ignorePatterns": ["messy.js"] }\n',
	},
	"kotlin-ktlint": {
		".editorconfig": "root = true\n[messy.kt]\nktlint = disabled\n",
	},
};
AUTOFIX_FIXTURES.push(
	...AUTOFIX_FIXTURES.filter((f) => AUTOFIX_EXCLUSIONS[f.lang]).map(
		({ expected: _expected, ...f }) => ({
			...f,
			lang: `${f.lang}-excluded`,
			excluded: AUTOFIX_EXCLUSIONS[f.lang],
		}),
	),
);

// Generous cold-spawn / handshake budgets — the harness is not on the hot path,
// so give a cold server time to install (when --install), spawn, and initialize.
const LSP_CLIENT_WAIT_MS = 30000;
/**
 * The gate/handshake layers pass this as `waitMs`, which `touchFile` applies as
 * a CEILING over each server's `aggregateWaitMs` (`clients/lsp/index.ts`
 * `perServerTimeout`), never as a floor. Exported so
 * `tests/config/lsp-gate-population.test.ts` can pin the one-directional
 * relation it creates: a server that declares MORE than this can never have
 * that budget witnessed here, so the extra is pure production latency (#3402).
 */
export const LSP_DIAGNOSTICS_WAIT_MS = 8000;

// Auxiliary scanners (opengrep, ast-grep, zizmor) compile their rules on the
// FIRST scan of a session and may cache a late result that — by design —
// "surfaces on the next edit" (see the opengrep strategy in
// clients/lsp/wait-policy/strategies.ts: a cold scan that overruns aggregateWaitMs
// isn't lost, it lands on the next touch). The smoke does a single touch, so a
// cold rule-load that overran the deadline left this layer asserting 0
// diagnostics and reddening the nightly (a flake, not a real break). We instead
// touch up to AUX_TOUCH_ATTEMPTS times: the first touch warms the rule-load, and
// each later touch re-syncs the auxiliary (reopenOnResync → didClose+didOpen) so
// the now-warm scan re-runs and its diagnostic comes back. We stop early the
// moment the expected finding appears. The per-server aggregateWaitMs still
// bounds each attempt; this only adds attempts, it doesn't lengthen a passing one.
const AUX_TOUCH_ATTEMPTS = 3;
// Settle between retries so each re-touch actually re-opens the document. The LSP
// service skips the didOpen (shouldSkipNotify) when an identical-content touch
// lands within PI_LENS_LSP_TOUCH_DEBOUNCE_MS (default 1500ms) of the prior one;
// without re-opening, the auxiliary never re-scans and the retry just re-reads the
// same empty result. We can't disable the debounce from here — TOUCH_DEBOUNCE_MS
// is captured when clients/lsp is imported, which (ESM hoisting) runs before this
// module's body — so instead we wait just past the active debounce window. Read
// the same env + default the LSP uses, then add a margin, so this stays correct if
// the default changes.
const AUX_RETRY_SETTLE_MS =
	(Number.parseInt(process.env.PI_LENS_LSP_TOUCH_DEBOUNCE_MS ?? "1500", 10) ||
		1500) + 250;
/** #6592: checks of the unchanged file before its finding counts as lost. */
const RECHECK_LIMIT = 8;
// Total bounds for the budget layer's own polls (run 49394921505: the
// r3 landing poll and the instant-unconfirmed re-touch loops had no
// wall-clock ceiling — the re-touch loop counted only touch time toward
// the budget, so the 1750 ms settle between instant answers was free
// and a 1500 ms budget spun ~60 iterations, ~2 min per cell). Every
// poll here now has a ceiling: the landing gives up at
// LANDING_CEILING_MS, a judged re-touch loop stops when its wall time
// (touches + counted settles) reaches the cell budget plus one settle,
// and no cell starts once the per-server total is spent. A cell that
// exhausts a ceiling records landing-unconfirmed / server-ceiling.
export const LANDING_CEILING_MS = 20_000;
export const SERVER_TOTAL_CEILING_MS = 90_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
	const langs = [];
	let step2 = false;
	let verbose = false;
	let install = false;
	let lsp = false;
	let lspBudgets = false;
	let lspAgedAnswer = false;
	let lspGate = false;
	let opengrepEdits = false;
	let lspCascade = false;
	let lspLateDelivery = false;
	let parallel;
	let cascadeStep = null;
	let timesOut = null;
	let lensFull = false;
	let format = false;
	let resolution = false;
	let testRunners = false;
	let autofix = false;
	let linters = false;
	let tier1 = false;
	let minPass = null;
	let installRegistry = false;
	let installerRoot = null;
	let gridIssues = null;
	let budgetIssues = null;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--step2") step2 = true;
		else if (arg === "--verbose" || arg === "-v") verbose = true;
		else if (arg === "--install") install = true;
		else if (arg === "--lsp") lsp = true;
		else if (arg === "--lsp-budgets") lspBudgets = true;
		else if (arg === "--lsp-aged-answer") lspAgedAnswer = true;
		else if (arg === "--lsp-gate") lspGate = true;
		else if (arg === "--opengrep-edits") opengrepEdits = true;
		else if (arg === "--lsp-cascade") lspCascade = true;
		else if (arg === "--lsp-late-delivery") lspLateDelivery = true;
		else if (arg.startsWith("--parallel="))
			parallel = Number.parseInt(arg.slice("--parallel=".length), 10);
		else if (arg.startsWith("--cascade-step="))
			cascadeStep = Number(arg.slice("--cascade-step=".length));
		else if (arg.startsWith("--times-out="))
			timesOut = arg.slice("--times-out=".length);
		else if (arg === "--lens-full") lensFull = true;
		else if (arg === "--format") format = true;
		else if (arg === "--resolution") resolution = true;
		else if (arg === "--test-runners") testRunners = true;
		else if (arg === "--tier1") tier1 = true;
		else if (arg === "--install-registry") installRegistry = true;
		else if (arg.startsWith("--installer-root="))
			installerRoot = arg.slice("--installer-root=".length);
		else if (arg.startsWith("--min-pass="))
			minPass = Number.parseInt(arg.slice("--min-pass=".length), 10);
		else if (arg === "--autofix") autofix = true;
		else if (arg === "--linters") linters = true;
		else if (arg.startsWith("--grid-issues="))
			gridIssues = arg.slice("--grid-issues=".length);
		else if (arg.startsWith("--budget-issues="))
			budgetIssues = arg.slice("--budget-issues=".length);
		else langs.push(arg);
	}
	return {
		langs,
		step2,
		verbose,
		install,
		lsp,
		lspBudgets,
		lspAgedAnswer,
		lspGate,
		opengrepEdits,
		lspCascade,
		lspLateDelivery,
		parallel,
		cascadeStep,
		timesOut,
		lensFull,
		format,
		resolution,
		testRunners,
		autofix,
		linters,
		tier1,
		minPass,
		installRegistry,
		installerRoot,
		gridIssues,
		budgetIssues,
	};
}

const TMP_PREFIX = "pi-lens-smoke-";

/**
 * Throws unless the extension log holds the fixture's cwd resolution line for
 * this tool. `extensionLog` is the module the production code logs through;
 * the dist build by default, injectable so a test writes the line it judges.
 */
export async function assertCwdResolutionLog(
	fixture,
	workspace,
	kind,
	tool,
	extensionLog = undefined,
) {
	const resolvedLog =
		extensionLog ??
		(await import(
			pathToFileURL(path.join(repoRoot, "dist", "clients", "extension-log.js"))
				.href
		));
	await resolvedLog.flushExtensionLog();
	const logPath = resolvedLog.getExtensionLogPath();
	const lines = fs.existsSync(logPath)
		? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean)
		: [];
	// #5954: production logs the cwd's path identity, while `workspace` keeps
	// the spelling the scratch root was claimed under (an 8.3 TEMP on a Windows
	// runner, a link on POSIX), so both sides are compared as identities.
	const want = pathIdentity(path.resolve(workspace, fixture.expectedCwd));
	const prefix = `cwd ${kind} ${tool} cwd=`;
	const suffix = ` reason=${fixture.expectedReason}`;
	const logged = (line) => {
		try {
			const message = JSON.parse(line)?.message;
			return typeof message === "string" &&
				message.startsWith(prefix) &&
				message.endsWith(suffix)
				? message.slice(prefix.length, -suffix.length)
				: undefined;
		} catch {
			return undefined;
		}
	};
	if (
		!lines.some((line) => {
			const cwd = logged(line);
			return cwd !== undefined && pathIdentity(cwd) === want;
		})
	) {
		throw new Error(`missing cwd resolution log: ${prefix}${want}${suffix}`);
	}
}

/** Sweep prior runs without deleting a workspace owned by a live process. */
export function sweepLeftovers() {
	return sweepScratchDirs(SCRATCH_DIR_ROOT, TMP_PREFIX);
}

function copyDirToTemp(srcRel) {
	const src = path.join(repoRoot, srcRel);
	const dest = claimScratchDir(SCRATCH_DIR_ROOT, TMP_PREFIX);
	fs.cpSync(src, dest, { recursive: true });
	return dest;
}

function downloadFile(url, dest) {
	return new Promise((resolve, reject) => {
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		const request = https.get(url, (response) => {
			if (
				response.statusCode >= 300 &&
				response.statusCode < 400 &&
				response.headers.location
			) {
				response.resume();
				downloadFile(response.headers.location, dest).then(resolve, reject);
				return;
			}
			if (response.statusCode !== 200) {
				response.resume();
				reject(new Error(`download failed ${response.statusCode}: ${url}`));
				return;
			}
			const out = fs.createWriteStream(dest);
			response.pipe(out);
			out.on("finish", () => out.close(resolve));
			out.on("error", reject);
		});
		request.on("error", reject);
	});
}

// Bounded timeout for a fixture's `setup` step (#530): typescript7's `npm
// install typescript@7` downloads a platform binary, so this is generous but
// still bounded — a hung install must not hang the whole nightly run.
const FIXTURE_SETUP_TIMEOUT_MS = 120000;

/**
 * Run a fixture's optional `setup` step (string command or argv array) in the
 * COPIED temp workspace, before the touchFile. Used for fixtures whose
 * workspace-local state (e.g. a real `node_modules/typescript@7` install)
 * can't be a committed static fixture. Returns `{ ok: true }` on success, or
 * `{ ok: false, detail }` on failure/timeout — callers must report a distinct
 * `setup-failed` status and skip the rest of that fixture, never a false pass.
 *
 * A `{ command, proof }` setup is judged by the file it must leave (#6475): a
 * build over a seeded error exits non-zero, and a zero exit that built nothing
 * is still a failure. `server` names the language server the build serves: a
 * host without it runs no setup, and the row reads unavailable as before.
 */
function runFixtureSetup(setup, cwd, verbose) {
	const { command, proof, server } =
		typeof setup === "string" || Array.isArray(setup)
			? { command: setup }
			: setup;
	const windows = process.platform === "win32";
	if (server) {
		// Loaded here so that an importer (the probes) gets the same gate.
		commandPathModule ??= createRequire(path.join(repoRoot, "package.json"))(
			path.join(repoRoot, "dist", "clients", "command-path.js"),
		);
		if (commandPathModule.findCommandOnPath(server, windows) === null)
			return { ok: true };
	}
	// A proof left in a copied tree would pass a build that never ran.
	if (proof) fs.rmSync(path.join(cwd, proof), { force: true });
	const [cmd, ...args] = Array.isArray(command)
		? command
		: command.split(/\s+/);
	const built = () => fs.existsSync(path.join(cwd, proof));
	const failed = (detail) => ({
		ok: false,
		detail: proof ? `${detail} (setup left no ${proof})` : detail,
	});
	try {
		// Windows resolves npm/npx/etc. via the .cmd shim, which `execFileSync`
		// cannot spawn directly without a shell (EINVAL) — `shell: true` is the
		// same convention the installer already uses for tool spawns (see
		// `spawn(..., { shell: process.platform === "win32" })` in
		// clients/installer/index.ts). Fixture `setup` strings are hand-authored
		// in this file, not attacker-controlled, so shell interpretation is safe
		// here.
		const output = execFileSync(cmd, args, {
			cwd,
			timeout: FIXTURE_SETUP_TIMEOUT_MS,
			stdio: verbose ? "inherit" : "pipe",
			shell: process.platform === "win32",
		});
		if (verbose && output) {
			console.error(output.toString());
		}
		if (proof && !built())
			return failed(`setup exited 0: ${cmd} ${args.join(" ")}`);
		return { ok: true };
	} catch (err) {
		const stderr = err?.stderr ? err.stderr.toString().slice(0, 500) : "";
		const timedOut = err?.signal === "SIGTERM" || err?.killed === true;
		if (proof && !timedOut && built()) return { ok: true };
		const detail = timedOut
			? `setup timed out after ${FIXTURE_SETUP_TIMEOUT_MS}ms: ${cmd} ${args.join(" ")}`
			: `setup failed (${err?.status ?? err?.message ?? err}): ${cmd} ${args.join(" ")}${stderr ? ` — ${stderr}` : ""}`;
		return failed(detail);
	}
}

/** How long a server declared to report no diagnostics is watched (#6475). */
const NO_DIAGNOSTICS_WINDOW_MS = 30_000;

/**
 * #6475: why a `noDiagnostics` declaration is not proven, or null. Silence
 * counts only from a server that is still there and answers a request.
 */
async function silentServerFault(lsp, absFile, diags, wait) {
	const got = (found) =>
		`declared to report no diagnostics, got: ${describeFindings(found)}`;
	if (diags.length > 0) return got(diags);
	await wait(NO_DIAGNOSTICS_WINDOW_MS);
	const active = await lsp.getWarmClientForFile(absFile);
	if (!active) return "no live client after didOpen";
	const late = active.client.getDiagnostics(absFile);
	if (late.length > 0) return got(late);
	const answer = await active.client.hover(absFile, 0, 2).catch(() => null);
	return answer ? null : "the live client did not answer a hover";
}

/** `runFixtureSetup` for a caller with no row state: a failed build throws. */
export function requireFixtureSetup(setup, cwd) {
	const built = runFixtureSetup(setup, cwd, false);
	if (!built.ok) throw new Error(built.detail);
}

async function ensureSmokeLombokJar(workspace, verbose) {
	const cached = path.join(os.tmpdir(), "pi-lens-smoke-cache", "lombok.jar");
	if (!fs.existsSync(cached) || fs.statSync(cached).size === 0) {
		if (verbose)
			console.error(`[java-lombok] downloading ${LOMBOK_DOWNLOAD_URL}`);
		await downloadFile(LOMBOK_DOWNLOAD_URL, cached);
	}
	const dest = path.join(workspace, ".lombok", "lombok.jar");
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	fs.copyFileSync(cached, dest);
	return dest;
}

/**
 * The message for a run that passed too few rows, or null when the floor holds.
 *
 * An unavailable tool reports the harmless-looking warning state, never a
 * failure, so a run where EVERY install failed exits 0 with a clean report —
 * an unspawnable prober delivering a durable green verdict, which is the shape
 * AGENTS.md tells us to screen for. `--min-pass` is the floor that separates
 * "one tool could not install tonight", still a warning, from "the lane
 * installed nothing and proved nothing", which must be red.
 */
export function passFloorBreach(rows, minPass) {
	if (minPass === null || minPass === undefined || minPass <= 0) return null;
	// The comparison is the shared proof-of-work helper's (#4518); a NaN floor
	// (`--min-pass=abc`) makes it throw, which main() turns into exit 2: red.
	// A `known-defect` row (a fixture's declared defect, reached only after its
	// server answered the warm-up) counts as work done, as the declared java row
	// did before it had a state of its own (#1712); a `skip` (unavailable) never.
	const verdict = assertEvaluated({
		producer: "smoke-tools",
		evaluated: rows.filter(
			(r) => r.state === "pass" || r.state === "known-defect",
		).length,
		expectedAtLeast: minPass,
	});
	if (verdict.ok) return null;
	const unavailable = rows.filter((r) => r.state === "skip").length;
	// The sentence follows what happened: "installs nothing" is only true when
	// nothing passed (#5021 verify F10).
	const conclusion =
		verdict.evaluated === 0
			? "A lane that installs nothing proves nothing"
			: "A lane that proves fewer servers than its floor proves too little";
	return `
✗ pass floor: ${verdict.evaluated} runner(s) passed, at least ${verdict.floor} required (${unavailable} unavailable). ${conclusion} — treat this as red, not as flaky tooling.`;
}

// A transient/offline registry condition — the runner has no network, or the
// registry itself is down, neither of which is "this runner lacks a
// toolchain" or "the installer has a defect" (#2661 review F2). E5xx covers
// the registry's own 5xx responses; the rest are Node's own connect-failure
// errno strings.
const TRANSIENT_NETWORK_PATTERN =
	/ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|E5\d\d/;

/**
 * The first non-empty line of `text`, capped at 200 chars — the same bound
 * `describeInstallAttempt` (`clients/dispatch/runners/utils/availability-
 * policy.ts`) uses for a free-text installer reason, so a row detail is one
 * line long instead of spilling a whole `npm ERR!` transcript into the table
 * (#2661 review F5).
 */
function firstLine(text) {
	const line = String(text ?? "")
		.split(/\r?\n/)
		.find((l) => l.trim().length > 0);
	if (!line) return "";
	return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/**
 * Is `command --version` runnable on this runner? Best-effort, synchronous.
 */
function commandOnPath(command) {
	try {
		execFileSync(command, ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/**
 * Is THIS pip candidate actually usable — not just present? `pip`/`pip3`
 * answering `--version` IS proof; `python`/`python3` answering `--version`
 * is NOT (#2661 review round 2, R2-F2: a python3-without-pip runner —
 * Debian slim, manylinux base images — has a working `python3` but no `pip`
 * module, so `installPipTool`'s OWN `python3 -m pip …` candidate fails while
 * a bare `python3 --version` probe would misreport the toolchain as
 * present). Probe the exact invocation the installer would run.
 */
export function pipCandidateUsable(command) {
	const args =
		command === "pip" || command === "pip3"
			? ["--version"]
			: ["-m", "pip", "--version"];
	try {
		execFileSync(command, args, { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/**
 * Is a pip or gem toolchain reachable on this runner? For pip, tries every
 * candidate the installer itself would try (`pipCommandCandidates()`, #2661
 * review S5 — probing bare `pip` alone missed a `pip3`-only runner),
 * verifying the pip MODULE specifically for a python-family command (R2-F2);
 * for gem, the installer uses a single `gem` command. Cached per run in
 * `toolchainPresence` (keyed by strategy) since this only needs to run once
 * even if several pip/gem tools are unavailable.
 */
function toolchainPresent(strategy, toolchainPresence, pipCandidates) {
	const cached = toolchainPresence[strategy];
	if (cached !== undefined) return cached;
	const present =
		strategy === "gem"
			? commandOnPath("gem")
			: pipCandidates.some((cmd) => pipCandidateUsable(cmd));
	toolchainPresence[strategy] = present;
	return present;
}

/**
 * Classify why `toolId` (one of a fixture's declared `tools`) never resolved
 * via `ensureTool`, using the installer's own ATTEMPT record — never the
 * `getInstallFailureReason` refusal map alone, which (per its own doc comment
 * in `clients/installer/index.ts`) cannot answer whether an install even RAN
 * (#2661 review F1: the previous version of this function inferred
 * "genuine" from strategy + that map alone, so `PI_LENS_DISABLE_TOOL_INSTALL`,
 * an install-lock timeout, and a project-trust decline — none of which ran an
 * install at all — were all misclassified as a genuine installer defect).
 *
 * `{ row: "fail", detail }` only when ALL of:
 *  - `getInstallAttempt(toolId).outcome === "failed"` — an install genuinely
 *    RAN and did not succeed (excludes `declined`/`skipped`/no attempt);
 *  - the reason isn't a transient/offline registry condition (F2) — a runner
 *    with no network is a runner condition, not an installer defect;
 *  - the strategy needed no toolchain this runner lacks: `npm` is always
 *    genuine (this harness itself runs under Node, so Node can never be
 *    "absent" for it); `pip`/`gem` only when `toolchainPresent` confirms the
 *    runtime was actually there; every other strategy (`github`/`maven`/
 *    `archive`) keeps the pre-#2638 skip semantics — a missing platform/arch
 *    release asset is a real "this runner cannot install this" case.
 *
 * Every other case is `{ row: "skip", detail }` — the historical behavior.
 *
 * `toolchainPresent`'s pip probe (#2661 review round 2, R2-F2) runs the exact
 * invocation `installPipTool` would for each candidate — `-m pip --version`
 * for a python-family command, not a bare `--version` — so a python3-
 * without-pip runner (Debian slim, manylinux base images: `python3` present,
 * `pip` module absent) is correctly graded toolchain-ABSENT. Deliberately
 * NOT short-circuited on `installPipTool`'s thrown message text: that
 * function wraps EVERY pip failure — a truly-absent toolchain AND a genuine
 * "package not found" error on an otherwise-working pip alike — in the same
 * "no usable pip command found" prefix, so pattern-matching on it would
 * reclassify every genuine pip install defect as toolchain-absent, exactly
 * backwards from what this function exists to fix.
 */
export function classifyInstallOutcome(toolId, deps) {
	const { getInstallAttempt, toolsById, toolchainPresence, pipCandidates } =
		deps;
	const attempt = getInstallAttempt(toolId);
	if (attempt?.outcome !== "failed") {
		return {
			row: "skip",
			networkUnreachable: false,
			detail: `${toolId} unavailable (${attempt?.outcome ?? "no install attempt"}${attempt?.reason ? `: ${firstLine(attempt.reason)}` : ""})`,
		};
	}
	const reason = attempt.reason ?? "install failed (no reason recorded)";
	if (TRANSIENT_NETWORK_PATTERN.test(reason)) {
		return {
			row: "skip",
			networkUnreachable: true,
			detail: `${toolId} unavailable (transient registry/network condition: ${firstLine(reason)})`,
		};
	}
	const strategy = toolsById.get(toolId)?.installStrategy;
	const genuine =
		strategy === "npm"
			? true
			: strategy === "pip" || strategy === "gem"
				? toolchainPresent(strategy, toolchainPresence, pipCandidates)
				: false;
	if (!genuine) {
		return {
			row: "skip",
			networkUnreachable: false,
			detail: `${toolId} unavailable (no ${strategy ?? "known"} toolchain on this runner)`,
		};
	}
	return {
		row: "fail",
		networkUnreachable: false,
		detail: `ensureTool(${toolId}) failed (${strategy} toolchain present): ${firstLine(reason)}`,
	};
}

/**
 * The row this fixture's `ensureTool` step should report: the first GENUINE
 * install failure among `toolIds` (see `classifyInstallOutcome`), or the
 * given fallback "skip" detail when every unavailable tool in the list is
 * legitimately declined/skipped/toolchain-absent/transient. The single call
 * site all three `runLspHandshake` unavailability branches share (#2661
 * review F3 — three near-identical inline blocks collapsed to one).
 *
 * `attemptSnapshots` is the actual `Map` `ensureFixtureTools` returned — not
 * a `deps`-shaped object carrying its own `getInstallAttempt` closure that a
 * future edit could reassemble either way. #2670 (from the #2661 r3 verify):
 * the previous signature took a `deps` object whose caller built
 * `{ ...classifyDeps, getInstallAttempt: (id) => attemptSnapshots.get(id) }`
 * at the call site — nothing stopped a later edit from swapping that closure
 * for the module-global `getInstallAttempt` (mutation E, #2661), which
 * stayed green because no test exercised the call site's own wiring. Taking
 * the snapshot Map as its own positional parameter and deriving
 * `getInstallAttempt` from it INTERNALLY (always overriding anything a
 * caller's `restDeps` might carry under that key) removes the shape that
 * mutation needs to exist in.
 */
export function resolveUnavailabilityRow(
	toolIds,
	unavailableTools,
	attemptSnapshots,
	restDeps,
	fallbackSkipDetail,
) {
	for (const id of toolIds) {
		if (!unavailableTools.has(id)) continue;
		const outcome = classifyInstallOutcome(id, {
			...restDeps,
			getInstallAttempt: (toolId) => attemptSnapshots.get(toolId),
		});
		if (outcome.row === "fail") return outcome;
	}
	return { row: "skip", detail: fallbackSkipDetail };
}

/**
 * Ensure every tool in `toolIds`, returning which never resolved AND a
 * SNAPSHOT (not a live reference) of each one's `getInstallAttempt` record
 * taken the instant it was found unavailable (#2661 round 2 R2-F3).
 *
 * `getInstallAttempt` reads a module-global the installer keeps mutating —
 * a later `{allowInstall:false}` re-ensure (e.g. from a DIFFERENT fixture
 * whose `tools` overlaps this one) can rewrite `failed` → `declined` in
 * place. Reading it live at classification time, potentially hundreds of
 * lines and several `await`s after this loop ran, is a last-writer-wins race
 * that can turn a real E404 into a false ⚠ skip. Snapshotting here, at the
 * one moment this function KNOWS the record is fresh, removes the class —
 * not reachable in today's single-pass nightly config, but a real one after
 * #2606 lets tool-smoke's install lane run overlapping fixtures concurrently.
 *
 * `onEnsured(toolId, resolvedPathOrUndefined)`, when given, fires after each
 * `ensureTool` call — the caller's own verbose-logging hook, kept out of this
 * function so it stays testable without capturing console output.
 */
export async function ensureFixtureTools(
	toolIds,
	ensureTool,
	getInstallAttempt,
	onEnsured,
) {
	const unavailableTools = new Set();
	const attemptSnapshots = new Map();
	if (ensureTool) {
		for (const toolId of toolIds) {
			const resolved = await ensureTool(toolId);
			if (!resolved) {
				unavailableTools.add(toolId);
				attemptSnapshots.set(toolId, getInstallAttempt?.(toolId));
			}
			onEnsured?.(toolId, resolved);
		}
	}
	return { unavailableTools, attemptSnapshots };
}

/**
 * Registry install lane (--install-registry, #2663): install every TOOLS
 * entry whose installStrategy is npm or pip — the two strategies whose
 * toolchain this harness itself guarantees (#2661: npm runs under Node, so it
 * is always "present"; pip is probed through the installer's own
 * `pipCommandCandidates` ladder) — and classify each unavailability with the
 * SAME `classifyInstallOutcome` the fixture lanes use, so a dead registry
 * entry (the #2638 `vscode-css-languageserver` shape) is one red row here
 * instead of a ⚠ skip folded into "toolchain absent".
 *
 * The fixture lanes only exercise the registry entries their fixtures name;
 * this lane sweeps the whole npm/pip registry, which is what the release gate
 * (`scripts/release-qa.mjs`'s `tool-smoke-install` row) consumes.
 *
 * Output contract: ONE JSON document on stdout, human progress on stderr.
 * Exit code (decided by the caller in main()): 0 when no genuine install
 * failure, 1 otherwise. A network-unreachable classification is a SKIP here —
 * the smoke's own semantics (#2661 F2: a runner with no network is a runner
 * condition, not an installer defect) — and carries `networkUnreachable: true`
 * so the release-qa consumer can refuse a ship verdict on an unmeasured lane
 * instead of reading the skips as green.
 *
 * `deps` injects the installer surface for tests (the seam `runFormatSmoke`
 * uses); production resolves it from dist/probes/installer.js. `toolchainPresence`
 * is injectable for the same reason — the production value starts empty and
 * caches probe results per strategy.
 */
export async function runInstallRegistrySmoke({
	verbose,
	deps,
	installerRoot,
} = {}) {
	let ensureTool;
	let TOOLS = [];
	let getInstallAttempt;
	let pipCommandCandidatesFn;
	let toolchainPresence = {};
	if (deps) {
		({
			ensureTool,
			TOOLS,
			getInstallAttempt,
			pipCommandCandidates: pipCommandCandidatesFn,
			toolchainPresence,
		} = deps);
	} else {
		if (!installerRoot) {
			console.error(
				"installer root missing: --installer-root=<path> is required for the installed registry smoke",
			);
			usageExit();
		}
		// #3219: the bundled registry entry — an installed package no longer
		// ships the unbundled dist/clients/ tree.
		const installerEntry = path.join(
			installerRoot,
			"dist",
			"probes",
			"installer.js",
		);
		if (!fs.existsSync(installerEntry)) {
			console.error(
				`dist build missing: ${installerEntry}\nRun \`npm run build:dist\` first.`,
			);
			usageExit();
		}
		({
			ensureTool,
			TOOLS,
			getInstallAttempt,
			pipCommandCandidates: pipCommandCandidatesFn,
		} = await import(pathToFileURL(installerEntry).href));
	}
	const toolsById = new Map(TOOLS.map((t) => [t.id, t]));
	const pipCandidates = pipCommandCandidatesFn?.() ?? [];
	const targets = TOOLS.filter(
		(t) => t.installStrategy === "npm" || t.installStrategy === "pip",
	);
	const { unavailableTools, attemptSnapshots } = await ensureFixtureTools(
		targets.map((t) => t.id),
		ensureTool,
		getInstallAttempt,
		(toolId, resolved) => {
			if (verbose) {
				console.error(`ensureTool(${toolId}) → ${resolved ?? "UNAVAILABLE"}`);
			}
		},
	);
	const results = [];
	for (const tool of targets) {
		if (!unavailableTools.has(tool.id)) {
			results.push({
				toolId: tool.id,
				installStrategy: tool.installStrategy,
				state: "pass",
				detail: "resolved",
				networkUnreachable: false,
			});
			continue;
		}
		const outcome = classifyInstallOutcome(tool.id, {
			toolsById,
			toolchainPresence,
			pipCandidates,
			getInstallAttempt: (toolId) => attemptSnapshots.get(toolId),
		});
		results.push({
			toolId: tool.id,
			installStrategy: tool.installStrategy,
			state: outcome.row,
			detail: outcome.detail,
			networkUnreachable: outcome.networkUnreachable,
		});
	}
	const genuineFailures = results.filter((r) => r.state === "fail");
	return {
		lane: "install-registry",
		toolCount: results.length,
		installed: results.filter((r) => r.state === "pass").length,
		genuineFailures: genuineFailures.map((r) => r.toolId),
		networkUnreachable: results
			.filter((r) => r.networkUnreachable)
			.map((r) => r.toolId),
		ok: genuineFailures.length === 0,
		results,
	};
}

/** Classify one target runner's outcome against the Step-1 bar. */
export function classify(outcome, runners = [], coveredBy = undefined) {
	if (!outcome) {
		// Only a fixture that declares its fallback may read as covered: any other
		// row that never ran is a check we lost (#6735).
		const primaryAnswered = runners.some(
			(r) =>
				coveredBy !== undefined &&
				r?.runnerId === coveredBy &&
				(r.result?.status === "succeeded" ||
					(r.result?.status === "failed" &&
						r.result?.failureKind === "blocking_diagnostics")),
		);
		if (primaryAnswered) {
			return {
				state: "covered-by-primary",
				detail: `covered by primary (${coveredBy})`,
				diags: 0,
			};
		}
		return {
			state: "skip",
			detail: "not executed (filtered / when-skipped)",
			diags: 0,
		};
	}
	const { status, failureKind, failureMessage, diagnostics } = outcome.result;
	const diags = diagnostics.length;
	if (status === "failed" && failureKind !== "blocking_diagnostics") {
		return {
			state: "fail",
			detail: `${failureKind ?? "unknown"}${failureMessage ? `: ${failureMessage}` : ""}`,
			diags,
		};
	}
	// #4130: a skip that carries a fault kind invoked the tool and the tool
	// broke (timeout, signal death, rejected invocation, no report). Only a skip
	// with no kind means "nothing to invoke" and stays a skip.
	if (status === "skipped" && outcome.result.skipFault) {
		return {
			state: "fail",
			detail: `${outcome.result.skipFault}: tool was invoked and produced no result`,
			diags,
		};
	}
	if (
		status === "skipped" &&
		outcome.result.skipReason === "covered-by-primary"
	) {
		const by = outcome.result.coveredBy?.serverId;
		return {
			state: "covered-by-primary",
			detail: by ? `covered by primary (${by})` : "covered by primary",
			diags,
		};
	}
	if (status === "skipped") {
		return {
			state: "skip",
			detail: "runner skipped (tool/config unavailable)",
			diags,
		};
	}
	// succeeded, or failed with blocking_diagnostics → the tool ran and exited cleanly.
	return {
		state: "pass",
		detail: `${status}${failureKind ? ` (${failureKind})` : ""}`,
		diags,
	};
}

/** Resolve the dispatch directory declared by a smoke row. */
export function fixtureDispatchCwd(fixture, workspace) {
	return path.resolve(workspace, fixture.cwd ?? ".");
}

// `setup-failed` (#530) is a distinct terminal state from `fail`: it means the
// fixture's pre-touch setup step (e.g. `npm install typescript@7`) itself
// broke — infrastructure, not the assertion under test — but it still counts
// toward the failure exit code so it can't silently pass the nightly.
const ICON = {
	pass: "✓",
	fail: "✗",
	skip: "⚠",
	"known-defect": "≈",
	// The answer is right and over its budget (#6475).
	late: "◷",
	"setup-failed": "✗",
	// The server reports no diagnostics, so there is no finding to judge (#6475).
	"no-diagnostics": "∅",
	// The finding was in the write's own result: late delivery was not seen.
	inline: "↵",
	// Covered by the file's primary language server (#6735).
	"covered-by-primary": "↪",
};

/**
 * Rows declared absent per runner profile, each with its reason (#6735).
 * Installing them on the GitHub runner is the maintainer's decision; a declared
 * row that runs fails the report so this list can only shrink on purpose.
 */
export const DECLARED_ABSENT_PROFILES = {
	github: {
		omnisharp: "not provisioned on GitHub runner (maintainer decision, #6735)",
		groovy: "not provisioned on GitHub runner (maintainer decision, #6735)",
		swift: "not provisioned on GitHub runner (maintainer decision, #6735)",
		haskell: "not provisioned on GitHub runner (maintainer decision, #6735)",
		nix: "not provisioned on GitHub runner (maintainer decision, #6735)",
	},
};

function resolveDeclaredAbsent(
	profile = process.env.PI_LENS_SMOKE_DECLARED_ABSENT,
) {
	if (!profile) return {};
	if (!Object.hasOwn(DECLARED_ABSENT_PROFILES, profile))
		throw new Error(
			`unknown PI_LENS_SMOKE_DECLARED_ABSENT profile: "${profile}"`,
		);
	return DECLARED_ABSENT_PROFILES[profile];
}

function declaredAbsentReason(allowedAbsent, lang) {
	if (!allowedAbsent || !Object.hasOwn(allowedAbsent, lang)) return null;
	const reason = allowedAbsent[lang];
	return typeof reason === "string" ? reason.trim() || null : null;
}

const pad = (s, n) => String(s).padEnd(n);
const formatRow = (r) =>
	`${ICON[r.state] ?? ICON.fail}  ${pad(r.lang, 12)} ${pad(r.runner, 28)} ${pad(r.diags, 5)} ${r.detail}`;

/**
 * A row list that prints each row as it is pushed (#6475), in the table's own
 * format, so a run killed before `report()` still shows its verdicts.
 */
function liveRows() {
	const rows = [];
	Object.defineProperties(rows, {
		push: {
			value: (...added) => {
				for (const r of added) console.log(formatRow(r));
				return Array.prototype.push.apply(rows, added);
			},
		},
	});
	return rows;
}

/**
 * The rows a run was asked for: the fixtures the layer selected, plus any name
 * on the command line that is no row of the layer's table (a typo or a rename).
 */
const asked = (langs, selected, table) => [
	...selected.map((f) => ({ lang: f.lang })),
	...langs
		.filter((lang) => !table.some((f) => f.lang === lang))
		.map((lang) => ({ lang })),
];

export function report(
	rows,
	title,
	{
		failOnSkipOnly = false,
		failOnSkip = process.env.PI_LENS_SMOKE_FAIL_ON_SKIP === "1",
		allowedAbsent,
		expected = [],
		summaryFile = process.env.PI_LENS_SMOKE_SUMMARY_FILE,
	} = {},
) {
	const absentMap = allowedAbsent ?? resolveDeclaredAbsent();
	// #6475: a run that lost a row, or produced none, is never a pass.
	const missing = expected.filter(
		(e) =>
			!rows.some(
				(r) =>
					r.lang === e.lang &&
					(e.runner === undefined || r.runner === e.runner),
			),
	);
	if (rows.length === 0 && missing.length === 0)
		missing.push({ lang: "(none)" });
	rows = [
		...rows,
		...missing.map((e) => ({
			lang: e.lang,
			runner: e.runner ?? "(no row)",
			state: "fail",
			detail: "asked for, produced no row",
			diags: 0,
			noRow: true,
		})),
	];
	// #6498: the rows as data, one table per line, so a program that reads the
	// verdicts (scripts/local-nightly.mjs) never parses the printed table.
	if (process.env.PI_LENS_SMOKE_ROWS)
		fs.appendFileSync(
			process.env.PI_LENS_SMOKE_ROWS,
			`${JSON.stringify({ title, rows })}\n`,
		);
	// #6735: reuse local-nightly's `outcomeOf` rule for what did not run.
	const declaredAbsentSeen = new Map();
	rows = rows.map((r) => {
		const reason = declaredAbsentReason(absentMap, r.lang);
		if (r.state === "skip" && !r.noRow) {
			if (reason) {
				declaredAbsentSeen.set(r.lang, reason);
				return r;
			}
			if (failOnSkip) {
				return { ...r, state: "fail", detail: `undeclared skip: ${r.detail}` };
			}
			return r;
		}
		if (reason && outcomeOf(r) !== "not-run") {
			return {
				...r,
				state: "fail",
				detail: `stale declared-absent (${reason}): row ran (${r.state})`,
			};
		}
		return r;
	});
	console.log(`\nLive tool-smoke (#209) — ${title}\n`);
	console.log(
		`${pad("", 2)} ${pad("LANG", 12)} ${pad("RUNNER/SERVER", 28)} ${pad("DIAG", 5)} DETAIL`,
	);
	for (const r of rows) console.log(formatRow(r));
	lateRows.push(...rows.filter((r) => r.state === "late"));
	const counts = {
		pass: 0,
		fail: 0,
		skip: 0,
		"known-defect": 0,
		"setup-failed": 0,
		"no-diagnostics": 0,
		late: 0,
		inline: 0,
		"covered-by-primary": 0,
	};
	// A state this summary does not know is a failure (#6475).
	for (const r of rows)
		counts[Object.hasOwn(counts, r.state) ? r.state : "fail"]++;
	// The known-defect clause trails the line `tool-smoke-drift.mjs` parses, and
	// appears only when a row has that state (#1712).
	const summary = `${counts.pass} passed · ${counts.fail} failed · ${counts["setup-failed"]} setup-failed · ${counts.skip} skipped (tool/config unavailable)${counts["known-defect"] ? ` · ${counts["known-defect"]} known-defect (declared, not a pass)` : ""}${counts["no-diagnostics"] ? ` · ${counts["no-diagnostics"]} no-diagnostics (nothing to judge, not a pass)` : ""}${counts.late ? ` · ${counts.late} late (over budget, not a pass)` : ""}${counts.inline ? ` · ${counts.inline} inline (never late, not a pass)` : ""}${counts["covered-by-primary"] ? ` · ${counts["covered-by-primary"]} covered-by-primary` : ""}`;
	const skippedOnly =
		counts.pass === 0 &&
		counts.fail === 0 &&
		counts["setup-failed"] === 0 &&
		counts["known-defect"] === 0 &&
		counts.late === 0 &&
		counts.inline === 0 &&
		counts["covered-by-primary"] === 0 &&
		counts.skip > 0;
	console.log(`\n${skippedOnly ? "SKIPPED: " : ""}${summary}`);
	if (declaredAbsentSeen.size > 0) {
		const absentLine = `Declared absent (${declaredAbsentSeen.size}): ${[...declaredAbsentSeen.entries()].map(([lang, reason]) => `${lang} (${reason})`).join(", ")}`;
		console.log(absentLine);
		if (summaryFile) fs.appendFileSync(summaryFile, `${absentLine}\n`);
	}
	console.log(
		`Legend: ✓ ok  ✗ failure/setup-failed  ⚠ unavailable (not a failure)${counts["known-defect"] ? "  ≈ known defect (declared, not a failure)" : ""}${counts.late ? "  ◷ late (not a pass, not a failure)" : ""}\n`,
	);
	return failOnSkipOnly && skippedOnly
		? 1
		: counts.fail + counts["setup-failed"];
}

/**
 * Born-after-start phase deadline and cadence (#4521). A language server
 * answers a file that did not exist at start on its own schedule (index
 * latency, a debounced push), so the phase polls to a deadline instead of
 * sleeping a fixed time or trusting one call: a single call red-flaked the
 * witness (2 of 5 local pyright runs) while the same defect never clears at
 * all, which only a deadline tells apart.
 */
export const BORN_AFTER_START_DEADLINE_MS = 20_000;
export const BORN_AFTER_START_POLL_MS = 500;

/** The marker the diagnostics tool prints when a check could not vouch for the file. */
const INCONCLUSIVE_ANSWER = /NOT the same as 0 diagnostics/;

/**
 * One `lsp_diagnostics` call on `file`, as the born-after-start phases read it
 * (the primary server's answer, as text). `before` runs first: the host's
 * `tool_call` look, when the phase stands in for the pi hook (#4532). `cwd` is
 * the session directory the call runs from, which is also the root the answer
 * route's own look keys on (`tools/lsp-diagnostics.ts`); a phase whose fixture
 * root is not the workspace passes its own (#4532 gap 3).
 */
function diagnoseFile(execute, workspace, lang, file, before, cwd = workspace) {
	return async () => {
		if (before) await before();
		const result = await execute(
			`smoke-lsp-created-${lang}`,
			{ path: file, waitMs: LSP_DIAGNOSTICS_WAIT_MS, serverScope: "primary" },
			undefined,
			null,
			{ cwd },
		);
		return {
			text: String(result?.content?.[0]?.text ?? ""),
			// The answer's status, not only its text: an error result ("LSP service
			// not available.") is no diagnostic answer, so a witness that reads only
			// the text can count it as cleared on its first call (review 5009).
			isError: result?.isError === true,
		};
	};
}

/**
 * The live client roots as a witness row prints them: relative to the
 * workspace's real path, which the roots are (#5954). Relative to its spelling,
 * an 8.3 or linked workspace printed every root climbing out of it
 * (`..\..\..\runneradmin\...`, #5974).
 */
export function clientRootsDetail(workspace, entries) {
	const real = pathIdentity(workspace);
	return entries.map((entry) => path.relative(real, entry.root) || ".");
}

/** Call `probe` until it returns true or `deadlineMs` passes. */
export async function pollUntil(probe, { deadlineMs, intervalMs }) {
	const startedAt = Date.now();
	let polls = 0;
	for (;;) {
		polls += 1;
		if (await probe()) {
			return { ok: true, polls, elapsedMs: Date.now() - startedAt };
		}
		if (Date.now() - startedAt + intervalMs > deadlineMs) {
			return { ok: false, polls, elapsedMs: Date.now() - startedAt };
		}
		await sleep(intervalMs);
	}
}

/** A kit's module text, built from the module's name when it needs it. */
function moduleTextOf(witness, name) {
	return typeof witness.moduleText === "function"
		? witness.moduleText(name)
		: witness.moduleText;
}

/**
 * Born-after-start phase for a module (recurrence: #4320, where a module
 * created after the language server started stayed unresolved in its importer
 * for the server's life; #4346 found the same for a module created outside
 * pi-lens; #4521 made the phase poll). Once the fixture's server is up, the
 * importer is written and polled until the server reports its missing import
 * (the server is ready for this file, else the row proves nothing). Only then
 * is the module created, twice: through pi-lens's write path (written, then
 * synced by the LSP service as the post-write pipeline does) and from outside
 * pi-lens (copied in, no tool call). The missing import must clear within the
 * deadline. One row per case, reported apart from the clean gate's census.
 */
export async function runCreatedModuleWitness(
	fx,
	{
		workspace,
		execute,
		edit,
		// Where the importer and module are written: the row's own source
		// directory, so the case runs in the row's client (review 5966 B3: at the
		// workspace root the nested-markers row hosted a second client at `.`).
		dir = workspace,
		deadlineMs = BORN_AFTER_START_DEADLINE_MS,
		intervalMs = BORN_AFTER_START_POLL_MS,
	},
) {
	const witness = fx.kit.createdModule;
	const tag = `${process.pid}_${Date.now().toString(36)}`;
	const diagnose = (file) => diagnoseFile(execute, workspace, fx.lang, file)();
	const cases = [
		{
			label: "pi write",
			create: (modulePath, moduleText) => edit(modulePath, moduleText),
		},
		{
			label: "outside pi-lens",
			create: async (modulePath, moduleText) => {
				const staged = `${modulePath}.staged`;
				fs.writeFileSync(staged, moduleText);
				fs.copyFileSync(staged, modulePath);
				fs.rmSync(staged, { force: true });
			},
		},
	];
	const rows = [];
	for (const [index, created] of cases.entries()) {
		const name = `witness_mod_${index}_${tag}`;
		const importer = path.join(dir, `witness_user_${index}${witness.ext}`);
		const modulePath = path.join(dir, `${name}${witness.ext}`);
		const runner = `${fx.serverHint} created (${created.label})`;
		try {
			fs.writeFileSync(importer, witness.importerText(name));
			const ready = await pollUntil(
				async () =>
					witness.reportsMissing((await diagnose(importer)).text, name),
				{ deadlineMs, intervalMs },
			);
			if (!ready.ok) {
				rows.push({
					lang: fx.lang,
					runner,
					state: "fail",
					precondition: true,
					detail: `precondition: the missing import of ${name} was not reported in ${ready.polls} calls over ${ready.elapsedMs} ms before it was created`,
					diags: 0,
				});
				continue;
			}
			await created.create(modulePath, moduleTextOf(witness, name));
			const cleared = await pollUntil(
				async () => {
					const answer = await diagnose(importer);
					// An unanswered check is not a clean answer: the tool says so in
					// every rendering that cannot vouch for the file (#4533 review).
					// Nor is an error result ("LSP service not available.") or an
					// empty one: neither is a diagnostic answer (review 5966 R4).
					return (
						!answer.isError &&
						answer.text.trim() !== "" &&
						!INCONCLUSIVE_ANSWER.test(answer.text) &&
						!witness.reportsMissing(answer.text, name)
					);
				},
				{ deadlineMs, intervalMs },
			);
			rows.push({
				lang: fx.lang,
				runner,
				state: cleared.ok ? "pass" : "fail",
				detail: cleared.ok
					? `the importer's missing import cleared on call ${cleared.polls} (${cleared.elapsedMs} ms after the module was created)`
					: `the importer still reports ${name} missing, or answers inconclusively, after ${cleared.polls} calls over ${cleared.elapsedMs} ms (#4320/#4346)`,
				diags: cleared.ok ? 0 : 1,
			});
		} catch (err) {
			rows.push({
				lang: fx.lang,
				runner,
				state: "fail",
				// A thrown case never reached the step a knownRed mark names.
				precondition: true,
				detail: `witness error: ${err?.message ?? err}`,
				diags: 0,
			});
		}
	}
	return rows;
}

/**
 * Born-after-start phase for what configures the server rather than what the
 * file imports (#4521; the gap is #4532 gap 12). Two cases, each polled to the
 * deadline like the module phase, each only after the importer's finding is
 * reported (the server is ready for the file, else the row proves nothing):
 *
 *  - config file: the module sits in `moduleDir` from the start and the
 *    importer cannot see it; the server's config file, which puts the directory
 *    on its search path, is created only then. pyright reads that file once:
 *    before #4532 the finding stayed for the server's life. The phase stands in
 *    for pi's hook: `look` is the out-of-band look pi runs at every `tool_call`
 *    (`lookForOutOfBandChanges`), called before each poll, so its first call
 *    records the baseline the later one is compared with;
 *  - root marker: the workspace has a project marker of its own
 *    (`ancestorMarker`), so a subdirectory without one shares the workspace's
 *    client, which cannot see the module in the subdirectory's `moduleDir`.
 *    The born marker is the server's config, created in the subdirectory: a
 *    checker's own config is a Python root marker (#5978), so it makes the
 *    subdirectory a project root of its own, and a second client hosted there
 *    reads the config at initialize. Before #5978 the config sat there from the
 *    start and a generic marker was born; a config is now the root on its own,
 *    so that layout had no root left to be born. This needs no look: the root
 *    is resolved at each call;
 *  - root marker, no ancestor marker (#4532 gap 14): the same subdirectory and
 *    born config, in a workspace with NO marker of its own, so the client is
 *    hosted at the workspace because a file directly in it was answered first.
 *    Before the fix the boundary verdict was cached for the registry's life, so
 *    the subdirectory kept sharing that client after its own marker appeared:
 *    no second client, and the importer stayed stale (real pyright 1.1.414,
 *    40 calls over 20.25 s). The row names the live client roots, so a pass
 *    also shows the second client being hosted.
 *
 * One row per case, reported with the module phase's rows.
 */
export async function runBornAfterStartConfigWitness(
	fx,
	{
		workspace,
		execute,
		look,
		clientRoots,
		deadlineMs = BORN_AFTER_START_DEADLINE_MS,
		intervalMs = BORN_AFTER_START_POLL_MS,
	},
) {
	const witness = fx.bornAfterStartConfig;
	const tag = `${process.pid}_${Date.now().toString(36)}`;
	const runner = (label) => `${fx.serverHint} born after start (${label})`;
	const seedModule = (dir, name) => {
		fs.mkdirSync(path.join(dir, witness.moduleDir), { recursive: true });
		fs.writeFileSync(
			path.join(dir, witness.moduleDir, `${name}${witness.ext}`),
			moduleTextOf(witness, name),
		);
	};
	const bornConfig = (dir) =>
		fs.writeFileSync(path.join(dir, witness.configFile), witness.configText);
	const cases = [
		{
			label: "config file",
			root: workspace,
			seed: (dir, name) => seedModule(dir, name),
			before: () => look(workspace),
			birth: bornConfig,
			cleanup: (dir) => {
				fs.rmSync(path.join(dir, witness.configFile), { force: true });
				return look(workspace);
			},
			what: witness.configFile,
		},
		{
			label: "root marker",
			root: path.join(workspace, `witness_root_${tag}`),
			seed: (dir, name) => {
				seedModule(dir, name);
				fs.writeFileSync(path.join(workspace, witness.ancestorMarker), "");
			},
			before: undefined,
			birth: bornConfig,
			cleanup: () =>
				fs.rmSync(path.join(workspace, witness.ancestorMarker), {
					force: true,
				}),
			what: `${witness.configFile} in a subdirectory`,
		},
		{
			label: "root marker, no ancestor marker",
			root: path.join(workspace, `witness_sub_${tag}`),
			// A file directly in the workspace, answered before the importer: it is
			// what hosts a client at the workspace root, which has no marker of its
			// own. Without it the first call would host the client in the
			// subdirectory and the row would prove nothing.
			host: {
				file: path.join(workspace, `witness_host_${tag}${witness.ext}`),
				text: "host_marker = 1\n",
			},
			seed: (dir, name) => seedModule(dir, name),
			before: undefined,
			birth: bornConfig,
			cleanup: () => undefined,
			what: `${witness.configFile} in a subdirectory of a workspace with no marker`,
		},
	];
	const rows = [];
	for (const [index, born] of cases.entries()) {
		const name = `witness_cfg_${index}_${tag}`;
		fs.mkdirSync(born.root, { recursive: true });
		const importer = path.join(
			born.root,
			`witness_user_cfg_${index}${witness.ext}`,
		);
		const diagnose = diagnoseFile(
			execute,
			workspace,
			fx.lang,
			importer,
			born.before,
		);
		try {
			born.seed(born.root, name);
			fs.writeFileSync(importer, witness.importerText(name));
			if (born.host) {
				fs.writeFileSync(born.host.file, born.host.text);
				await diagnoseFile(execute, workspace, fx.lang, born.host.file)();
			}
			const ready = await pollUntil(
				async () => witness.reportsMissing((await diagnose()).text, name),
				{ deadlineMs, intervalMs },
			);
			if (!ready.ok) {
				rows.push({
					lang: fx.lang,
					runner: runner(born.label),
					state: "fail",
					detail: `precondition: the missing import of ${name} was not reported in ${ready.polls} calls over ${ready.elapsedMs} ms before ${born.what} was created`,
					diags: 0,
				});
				continue;
			}
			born.birth(born.root);
			const cleared = await pollUntil(
				async () => {
					const text = (await diagnose()).text;
					return (
						!INCONCLUSIVE_ANSWER.test(text) &&
						!witness.reportsMissing(text, name)
					);
				},
				{ deadlineMs, intervalMs },
			);
			const roots = clientRoots
				? `; client roots: ${clientRoots().join(", ")}`
				: "";
			rows.push({
				lang: fx.lang,
				runner: runner(born.label),
				state: cleared.ok ? "pass" : "fail",
				detail: cleared.ok
					? `the importer's missing import cleared on call ${cleared.polls} (${cleared.elapsedMs} ms after ${born.what} was created)${roots}`
					: `the importer still reports ${name} missing, or answers inconclusively, after ${cleared.polls} calls over ${cleared.elapsedMs} ms (${born.what} created after start; #4532)${roots}`,
				diags: cleared.ok ? 0 : 1,
			});
		} catch (err) {
			rows.push({
				lang: fx.lang,
				runner: runner(born.label),
				state: "fail",
				detail: `witness error: ${err?.message ?? err}`,
				diags: 0,
			});
		} finally {
			try {
				await born.cleanup(born.root);
			} catch {
				// none: the workspace is removed with the run; a failed cleanup look
				// only leaves the next case a baseline with this case's config in it.
			}
		}
	}
	return rows;
}

/**
 * Born-after-start phase for a package installed into a project `.venv` that
 * keeps no lockfile (#4532 gap 3). The lockfile and `node_modules` install
 * stamp was blind to `pip install` in this shape, so nothing published, no
 * primary client restarted and pyright kept the `Import "x" could not be
 * resolved` it had cached for its whole life (real pyright 1.1.414: stale
 * through 40 calls over 20 s on the pre-fix tree; the same install behind a
 * published change cleared on call 1).
 *
 * The workspace is hosted as its own root with its config and its empty venv
 * written BEFORE the first call (the server reads both once, at start), so the
 * import is genuinely unresolved when the phase starts. The install is then
 * written from outside pi-lens, as `pip install` leaves it: the package's
 * directory and its `<name>-1.0.dist-info` entry inside `site-packages`, which
 * is what moves the directory's own identity. One row.
 */
export async function runVenvInstallWitness(
	fx,
	{
		workspace,
		execute,
		deadlineMs = BORN_AFTER_START_DEADLINE_MS,
		intervalMs = BORN_AFTER_START_POLL_MS,
	},
) {
	const lang = fx?.lang ?? "unknown";
	const runner = `${fx?.serverHint} venv install (no lockfile)`;
	try {
		// Inside the try: a caller with no `venvInstall` fixture gets a red row, not
		// a rejection out of the helper (review 5009).
		const witness = fx.venvInstall;
		const tag = `${process.pid}_${Date.now().toString(36)}`;
		const root = path.join(workspace, `witness_venv_${tag}`);
		const name = `witness_pkg_${tag}`;
		const importer = path.join(root, `witness_user_venv${witness.ext}`);
		const site = path.join(root, ...witness.sitePackages);
		fs.mkdirSync(root, { recursive: true });
		fs.mkdirSync(site, { recursive: true });
		fs.writeFileSync(path.join(root, witness.configFile), witness.configText);
		fs.writeFileSync(path.join(root, witness.rootMarker), "");
		fs.writeFileSync(importer, witness.importerText(name));
		const diagnose = diagnoseFile(
			execute,
			workspace,
			fx.lang,
			importer,
			undefined,
			root,
		);
		const ready = await pollUntil(
			async () => witness.reportsMissing((await diagnose()).text, name),
			{ deadlineMs, intervalMs },
		);
		if (!ready.ok) {
			return [
				{
					lang,
					runner,
					state: "fail",
					detail: `precondition: the missing import of ${name} was not reported in ${ready.polls} calls over ${ready.elapsedMs} ms before it was installed`,
					diags: 0,
				},
			];
		}
		fs.mkdirSync(path.join(site, name));
		fs.writeFileSync(path.join(site, name, "__init__.py"), witness.packageText);
		fs.mkdirSync(path.join(site, `${name}-1.0.dist-info`));
		const cleared = await pollUntil(
			async () => {
				const answer = await diagnose();
				// An error result is not an answer: it is neither "cleared" nor a
				// missing-import report, so the poll keeps waiting (review 5009).
				return (
					!answer.isError &&
					!INCONCLUSIVE_ANSWER.test(answer.text) &&
					!witness.reportsMissing(answer.text, name)
				);
			},
			{ deadlineMs, intervalMs },
		);
		return [
			{
				lang,
				runner,
				state: cleared.ok ? "pass" : "fail",
				detail: cleared.ok
					? `the importer's missing import cleared on call ${cleared.polls} (${cleared.elapsedMs} ms after the package was installed into the venv)`
					: `the importer still reports ${name} missing, or answers inconclusively, after ${cleared.polls} calls over ${cleared.elapsedMs} ms (installed into a lockfile-less .venv; #4532 gap 3)`,
				diags: cleared.ok ? 0 : 1,
			},
		];
	} catch (err) {
		return [
			{
				lang,
				runner,
				state: "fail",
				detail: `witness error: ${err?.message ?? err}`,
				diags: 0,
			},
		];
	}
}

/**
 * Stored-answer phase (recurrence: #6547, where a check of several files kept
 * a file clean after another program broke a module it reads through a
 * re-export). The importer is checked through the cached route (`paths`) until
 * it is clean twice, so the second answer can come from the store. Then the
 * module changes on disk with no tool call and the importer is not touched. An
 * answer that calls it clean fails the row at once; an unanswered one is asked
 * again until the deadline. One row per change.
 */
export async function runStoredReplayWitness(
	fx,
	{
		workspace,
		execute,
		deadlineMs = BORN_AFTER_START_DEADLINE_MS,
		intervalMs = BORN_AFTER_START_POLL_MS,
	},
) {
	const witness = fx.storedReplay;
	const tag = `${process.pid}_${Date.now().toString(36)}`;
	const changes = {
		deleted: (file) => fs.rmSync(file),
		renamed: (file) => fs.renameSync(file, `${file}.away`),
		"export removed": (file) => fs.writeFileSync(file, witness.brokenText),
	};
	const rows = [];
	for (const [index, [label, change]] of Object.entries(changes).entries()) {
		const name = `witness_kept_${index}_${tag}`;
		const file = (part) => path.join(workspace, `${name}${part}${witness.ext}`);
		const row = (state, detail) =>
			rows.push({
				lang: fx.lang,
				runner: `${fx.serverHint} stored answer (module ${label})`,
				state,
				detail,
				diags: state === "pass" ? 0 : 1,
			});
		const ask = async () => {
			const result = await execute(
				`smoke-lsp-stored-${fx.lang}`,
				{
					paths: [file("_user")],
					waitMs: LSP_DIAGNOSTICS_WAIT_MS,
					serverScope: "primary",
				},
				undefined,
				null,
				{ cwd: workspace },
			);
			const text = String(result?.content?.[0]?.text ?? "");
			return { text, clean: /^Outcomes: clean=1,/m.test(text) };
		};
		try {
			fs.writeFileSync(file(""), witness.moduleText);
			fs.writeFileSync(file("_mid"), witness.barrelText(name));
			fs.writeFileSync(file("_user"), witness.importerText(name));
			const stored = await pollUntil(
				async () => (await ask()).clean && (await ask()).clean,
				{ deadlineMs, intervalMs },
			);
			if (!stored.ok) {
				row(
					"fail",
					`precondition: the importer was not clean twice in ${stored.polls} polls over ${stored.elapsedMs} ms`,
				);
				continue;
			}
			change(file(""));
			let answer;
			const answered = await pollUntil(
				async () => {
					answer = await ask();
					return answer.clean || witness.reportsBroken(answer.text);
				},
				{ deadlineMs, intervalMs },
			);
			if (answered.ok && !answer.clean)
				row(
					"pass",
					`the importer's error was reported on call ${answered.polls}`,
				);
			else
				row(
					"fail",
					answered.ok
						? `the importer reads clean on call ${answered.polls} after its module changed (#6547)`
						: `no answer named the importer's error in ${answered.polls} calls over ${answered.elapsedMs} ms`,
				);
		} catch (err) {
			row("fail", `witness error: ${err?.message ?? err}`);
		}
	}
	return rows;
}

/**
 * Gating LSP layer (#2780): run the real lsp_diagnostics handler against each
 * installed primary fixture and require at least one primary finding. This is
 * intentionally separate from the handshake layer, whose contract is only
 * initialize-and-answer and therefore passed the #2776 provenance regression.
 */
/** The primary line `lsp_diagnostics` renders only from an answered check. */
const CONFIRMED_CLEAN_ANSWER = /: confirmed clean\./;

/** What one `lsp_diagnostics` answer says, as the grid phases read it. */
function phaseAnswer(result) {
	const text = String(result?.content?.[0]?.text ?? "");
	const primary = Number(result?.details?.primaryDiagnosticsCount ?? 0);
	const isError = result?.isError === true;
	return {
		text,
		primary,
		isError,
		confirmedClean:
			!isError && primary === 0 && CONFIRMED_CLEAN_ANSWER.test(text),
		// The tool's own record of a check no server answered in time.
		noAnswer: primary === 0 && result?.details?.timedOut === true,
		summary: isError
			? "an error result"
			: primary > 0
				? `${primary} primary finding${primary === 1 ? "" : "s"}`
				: (text.split("\n").find((line) => line.startsWith("Primary LSP")) ??
					firstLine(text)),
	};
}

/** A copy of the row's committed project nested in the session workspace. */
function nestedFixtureCopy(fx, workspace, name, initRepo = gitExecFileSync) {
	const root = path.join(workspace, name);
	fs.cpSync(path.join(repoRoot, fx.dir), root, FIXTURE_COPY);
	const liveConfig = path.join(workspace, ".pi-lens", "lsp.json");
	if (fs.existsSync(liveConfig)) {
		fs.mkdirSync(path.join(root, ".pi-lens"), { recursive: true });
		fs.copyFileSync(liveConfig, path.join(root, ".pi-lens", "lsp.json"));
	}
	if (fx.setup?.nestedProof) {
		const proof = fx.setup.nestedProof.replace("{name}", name);
		const built = runFixtureSetup({ ...fx.setup, proof }, workspace, false);
		if (!built.ok) throw new Error(built.detail);
	}
	if (fx.confirmedCleanProjectBoundary) {
		try {
			initRepo(root);
		} catch (err) {
			throw new Error(
				`fresh project boundary setup failed for ${fx.lang}: ${err?.message ?? err}`,
				{ cause: err },
			);
		}
	}
	return path.join(root, fx.file);
}

/**
 * #6117: the per-row first-clean-check baselines, committed beside the phase
 * grid's issue snapshot. A budgeted row (a fixture carrying `firstCleanBudget`)
 * reds when its file holds no usable entry for the row's `lang`: the baseline
 * is measured evidence, and a row nobody measured must never read green.
 */
const FIRST_CLEAN_BASELINES_PATH = path.join(
	repoRoot,
	"scripts",
	"lib",
	"smoke-first-clean-baselines.json",
);

/**
 * The committed baseline table, as `{ "<lang>": { baselineMs, note } }`. An
 * unreadable or malformed file reads as empty, so every budgeted row reds
 * "no baseline" rather than passing on a file nobody can parse.
 */
export function readFirstCleanBaselines(file = FIRST_CLEAN_BASELINES_PATH) {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed
			: {};
	} catch {
		return {};
	}
}

/**
 * #6117: one budgeted row's first-clean-check verdict, through the real gate
 * on `runGridPhases`. A `run` cell's phase verdict says clean or not; this says
 * whether the clean check arrived inside the row's stated multiple of its
 * recorded baseline — the #6114 shape (verdict right, time ~8x the healthy
 * value) that every verdict-only layer passed. Fail-closed in both directions:
 * a missing or unusable baseline entry, or a non-positive `multiple`, reads
 * `no-baseline` (never green), and an elapsed time over `multiple` x the
 * baseline reads `over-budget` with both numbers in the detail, so a slow
 * night is readable from the row alone.
 */
export function evaluateFirstCleanBudget({
	lang,
	multiple,
	elapsedMs,
	baselines,
}) {
	const entry = baselines?.[lang];
	const baselineMs = entry?.baselineMs;
	const usable = (value) =>
		typeof value === "number" && Number.isFinite(value) && value > 0;
	if (!usable(baselineMs) || !usable(multiple)) {
		return {
			verdict: "no-baseline",
			detail: `no usable baseline for ${lang} in scripts/lib/smoke-first-clean-baselines.json (first clean check took ${elapsedMs} ms; record a baseline of more than 0 ms and a positive multiple before this row can pass)`,
		};
	}
	const limitMs = Math.round(baselineMs * multiple);
	if (elapsedMs > limitMs) {
		return {
			verdict: "over-budget",
			detail: `first clean check took ${elapsedMs} ms, over the ${multiple}x baseline of ${baselineMs} ms (limit ${limitMs} ms)`,
		};
	}
	return {
		verdict: "within-budget",
		detail: `first clean check took ${elapsedMs} ms, within the ${multiple}x baseline of ${baselineMs} ms (limit ${limitMs} ms)`,
	};
}

/** The grid cells whose answer is also timed (#6475). */
const TIMED_GRID_PHASES = new Set([
	"fixToClean",
	"repeatWriteSilent",
	"secondProject",
]);

/**
 * The issue a late row of each phase belongs to (#6475); by phase, not by
 * server. A phase without one prints "no issue".
 */
const LATE_ISSUES = {
	fixToClean: "#6508",
	repeatWriteSilent: "#6508",
	secondProject: "#6508",
	sweep: "#6475",
};

/**
 * #6475: a right answer over its production budget is `late`, never a plain
 * pass and never a failure. A time that cannot be compared fails.
 */
export function judgeLatency({ tookMs, budgetMs }) {
	if (!isValidTiming(tookMs, budgetMs))
		return {
			state: "fail",
			detail: `latency cannot be judged (took=${tookMs}ms, budget=${budgetMs}ms) (invalid-timing)`,
		};
	if (tookMs <= budgetMs) return { state: "pass" };
	return {
		state: "late",
		detail: `late: took ${tookMs}ms, over the ${budgetMs}ms budget`,
	};
}

/** Every late row `report()` printed in this process. */
const lateRows = [];

/** The run's last table (#6475): its late rows, on stdout and the job summary. */
function printLateRows() {
	if (lateRows.length === 0) return;
	const head = ["ROW", "TOOK", "BUDGET", "ISSUE"];
	const table = [
		head,
		head.map(() => "---"),
		...lateRows.map((r) => [
			`${r.lang} ${r.runner}`,
			`${r.tookMs}ms`,
			`${r.budgetMs}ms`,
			LATE_ISSUES[r.phase] ?? "no issue",
		]),
	]
		.map((cells) => `| ${cells.join(" | ")} |`)
		.join("\n");
	// `tool-smoke-drift.mjs` counts from the `late rows:` line.
	const text = `late rows: ${lateRows.length}\n\n${table}\n`;
	console.log(text);
	if (process.env.GITHUB_STEP_SUMMARY)
		fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

/** The identity of the client that answers `file`, as the wait policy keys it. */
async function answeringClient(lsp, file) {
	const warm = await lsp.getWarmClientForFile?.(file);
	return {
		id: warm?.info?.id,
		variant: warm?.client?.getLaunchVariant?.() ?? warm?.info?.launchVariant,
	};
}

/**
 * Ask `file` after a change on disk until the answer reports it. A confirmed
 * clean answer in between is the stale answer the phase exists for, so a later
 * right one does not pass it; an unconfirmed or inconclusive one keeps polling.
 */
async function pollForFinding(ctx, file, reports) {
	const startedAt = Date.now();
	let calls = 0;
	let falseClean = 0;
	let first = "";
	let last;
	const told = await pollUntil(async () => {
		calls += 1;
		last = phaseAnswer(await ctx.check(file));
		if (last.confirmedClean && falseClean++ === 0)
			first = `, first on call ${calls} (${Date.now() - startedAt} ms)`;
		return !last.isError && reports(last.text);
	}, ctx.poll);
	return {
		told,
		last,
		ok: told.ok && falseClean === 0,
		cleanNote: `${falseClean} answer(s) read confirmed clean${first}`,
	};
}

/**
 * The delete half that the deleted-module and recreated-module phases share: a
 * module and its clean importer, the module deleted as the agent deletes it,
 * the importer asked until it says so. `then` runs once it has.
 */
async function withDeletedModule(fx, ctx, kit, then) {
	const dir = path.dirname(ctx.absFile);
	const module = path.join(dir, kit.module.file);
	const importer = path.join(dir, kit.importer.file);
	try {
		// Both are on disk before the first edit starts a server for them.
		fs.writeFileSync(module, kit.module.text);
		fs.writeFileSync(importer, kit.importer.text);
		await ctx.edit(module, kit.module.text);
		await ctx.edit(importer, kit.importer.text);
		if (kit.declaredBy) await ctx.edit(ctx.absFile, kit.declaredBy);
		const before = await ctx.untilClean(importer);
		if (!before.ok)
			return {
				ok: false,
				precondition: true,
				detail: `precondition: the importer with its module there: ${before.detail}`,
			};
		await ctx.remove(module);
		const { told, last, ok, cleanNote } = await pollForFinding(
			ctx,
			importer,
			kit.reportsMissing,
		);
		const gone = {
			ok,
			detail: `after the delete the importer ${told.ok ? "reads" : `never read (${last?.summary})`} as missing its module, call ${told.polls} (${told.elapsedMs} ms); ${cleanNote}`,
		};
		if (!then) return gone;
		// The recreated half starts only from a delete the server answered
		// rightly: a module read as still there was never seen to go.
		if (!ok)
			return {
				ok: false,
				precondition: true,
				detail: `precondition: ${gone.detail}`,
			};
		return await then(module, importer);
	} finally {
		// The rest of the row reads the project whole again.
		for (const left of [importer, module])
			if (fs.existsSync(left)) fs.unlinkSync(left);
		await ctx.edit(ctx.absFile, fx.kit.cleanText);
	}
}

/**
 * The grid phases after `appears` (#5949), each a real `lsp_diagnostics`
 * answer in the server lifetime the `appears` call started. Each returns
 * `{ ok, detail }`; `runGridPhases` turns that into a row by the cell's kind.
 * `ctx.check(file)` is one call; `ctx.untilClean(file)` polls a file to a
 * confirmed clean answer; `ctx.recorded(file)` is the in-process record's live
 * rows for the file (what `lens_diagnostics source=session` and the footer
 * read); `ctx.retired` holds every file the retire hook named.
 */
const GRID_PHASE_RUNNERS = {
	// #5932/#5784: a fixed file must read confirmed clean, and the record the
	// finding left must retire, or the agent keeps a blocker on a clean file.
	async fixToClean(fx, ctx) {
		const before = ctx.recorded(ctx.absFile).length;
		if (before === 0)
			return {
				ok: false,
				precondition: true,
				detail:
					"precondition: the finding left no record, so its retirement proves nothing",
			};
		// `ctx.retired` is empty here: this is the row's first grid call.
		const startedAt = Date.now();
		await ctx.edit(ctx.absFile, fx.kit.cleanText);
		const clean = await ctx.untilClean(ctx.absFile);
		const after = ctx.recorded(ctx.absFile).length;
		const hooked = ctx.retired.has(pathIdentity(ctx.absFile));
		return {
			ok: clean.ok && after === 0 && hooked,
			tookMs: Date.now() - startedAt,
			detail: `${clean.detail}; record ${before} → ${after} row(s); retire hook ${hooked ? "fired" : "did not fire"}`,
		};
	},
	// #5784's answer half: an identical rewrite of the clean bytes leaves the
	// `lsp_diagnostics` answer confirmed clean and the record empty, so no
	// finding comes back from a carried record. It does not read the write
	// tool's result, where #5784's replayed `withheld` line is emitted: that
	// line comes from the post-write pipeline over the session's inline-blocker
	// record, which this harness does not host (review 5966 B4).
	async repeatWriteSilent(fx, ctx) {
		const startedAt = Date.now();
		await ctx.edit(ctx.absFile, fx.kit.cleanText);
		const clean = await ctx.untilClean(ctx.absFile);
		const after = ctx.recorded(ctx.absFile).length;
		return {
			ok: clean.ok && after === 0,
			tookMs: Date.now() - startedAt,
			detail: `after an identical rewrite, ${clean.detail}; record holds ${after} row(s)`,
		};
	},
	// #5835/#4320: a module created after the server started resolves for its
	// importer, written through pi-lens and from outside it.
	async createdModule(fx, ctx) {
		const rows = await runCreatedModuleWitness(fx, {
			workspace: ctx.workspace,
			execute: ctx.execute,
			edit: ctx.edit,
			dir: fx.kit.createdModule.dir
				? path.join(ctx.workspace, fx.kit.createdModule.dir)
				: path.dirname(ctx.absFile),
			...ctx.poll,
		});
		return {
			ok: rows.length === 2 && rows.every((row) => row.state === "pass"),
			// One case that reached its step and failed there is that step failing:
			// a server left stale by it then fails the next case's setup (gopls).
			precondition: rows
				.filter((row) => row.state !== "pass")
				.every((row) => row.precondition),
			detail: rows
				.map((row) => `${row.runner.split("created ")[1]}: ${row.detail}`)
				.join("; "),
		};
	},
	// #6541 (#6538): the agent deletes a module, and a file that uses it, clean
	// until then, is asked again. No answer after the delete may read confirmed
	// clean, and one must say the module is missing.
	async deletedModule(fx, ctx) {
		return withDeletedModule(fx, ctx, fx.kit.deletedModule);
	},
	// #6665 (#6660): the same path comes back with its good content, written by
	// another program, and the importer must read clean again. Nothing tells
	// the server but what pi-lens sees on disk.
	// On Linux this guards the general behaviour only: #6665 is about Windows
	// file times, and its unit test is what proves that fix.
	async recreatedModule(fx, ctx) {
		const kit = fx.kit.recreatedModule ?? fx.kit.deletedModule;
		return withDeletedModule(fx, ctx, kit, async (module, importer) => {
			fs.writeFileSync(module, kit.module.text);
			const back = await ctx.untilClean(importer);
			return {
				ok: back.ok,
				detail: `after the module came back, ${back.detail}`,
			};
		});
	},
	// #6671 (#6637): another program changes a dependency folder beside the
	// project, and the next answer about the importer must follow it.
	async outsideDependency(fx, ctx) {
		const kit = fx.kit.outsideDependency;
		const base = path.join(ctx.workspace, "outside-dependency");
		for (const [relative, text] of Object.entries(kit.files)) {
			const target = path.join(base, relative);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, text);
		}
		ctx.initRepo(path.join(base, "app"));
		const main = path.join(base, kit.main);
		await ctx.edit(main, kit.files[kit.main]);
		const before = await ctx.untilClean(main);
		if (!before.ok)
			return {
				ok: false,
				precondition: true,
				detail: `precondition: the importer before the change: ${before.detail}`,
			};
		fs.writeFileSync(path.join(base, kit.changed.file), kit.changed.text);
		const { told, last, ok, cleanNote } = await pollForFinding(
			ctx,
			main,
			kit.reportsChange,
		);
		return {
			ok,
			detail: `after the dependency changed the importer ${told.ok ? "reports it" : `never did (${last?.summary})`}, call ${told.polls} (${told.elapsedMs} ms); ${cleanNote}`,
		};
	},
	// #5937: a second project in the same session gets a client of its own,
	// its seeded finding appears on first touch, and its fix confirms clean.
	// The copy is a nested Git checkout: `.git` is a project boundary for
	// every server (`hasProjectBoundaryMarker`), where a plain subdirectory
	// joins the first project's client (typescript and pyright both answered
	// it from `.`, review 5966 R3). The cell passes only when a live primary
	// client is rooted inside the copy.
	async secondProject(fx, ctx) {
		const project = path.join(ctx.workspace, "second-project");
		const file = nestedFixtureCopy(
			fx,
			ctx.workspace,
			"second-project",
			ctx.initRepo,
		);
		ctx.initRepo(project);
		let found;
		const startedAt = Date.now();
		const appeared = await pollUntil(async () => {
			const answer = await ctx.check(file);
			found = phaseAnswer(answer);
			return seededDiagnosticFound(answerDiagnostics(answer?.details), fx);
		}, ctx.poll);
		if (!appeared.ok)
			return {
				ok: false,
				detail: `the second project's seeded finding never appeared (${found?.summary}, ${appeared.polls} calls over ${appeared.elapsedMs} ms)`,
			};
		const projectKey = pathIdentity(project);
		const roots = ctx.clientRoots();
		const own = roots.filter(
			(root) => root === projectKey || root.startsWith(projectKey + path.sep),
		);
		const named = (list) =>
			list.map(
				(root) => path.relative(pathIdentity(ctx.workspace), root) || ".",
			);
		if (own.length === 0)
			return {
				ok: false,
				detail: `the second project's finding was answered with no client rooted in it (live roots: ${named(roots).join(", ") || "none"})`,
			};
		await ctx.edit(file, fx.kit.cleanText);
		const clean = await ctx.untilClean(file);
		return {
			ok: clean.ok,
			// The first appearance counts too: the agent waits for it.
			tookMs: Date.now() - startedAt,
			detail: `finding appeared on call ${appeared.polls} from its own client at ${named(own).join(", ")}; fix: ${clean.detail}`,
		};
	},
	// #5943: a file that was never dirty must read confirmed clean, not only
	// complete a handshake. For kotlin (#6039), the copy shares the workspace
	// client so the cell covers a file created after startup under a running
	// kotlin-language-server client. The result also carries the poll's
	// `elapsedMs`/`polls`: on a budgeted row (#6117) this is the first clean
	// check's time, and `runGridPhases` compares it with the row's recorded
	// baseline.
	async confirmedClean(fx, ctx) {
		const file = nestedFixtureCopy(
			fx,
			ctx.workspace,
			"clean-project",
			ctx.initRepo,
		);
		fs.writeFileSync(file, fx.kit.cleanText);
		return { file, ...(await ctx.untilClean(file)) };
	},
};

/**
 * Run the row's grid phases after `appears` (#5949), in `LSP_PHASES` order.
 * A `run` cell reds on a failed phase; a `knownRed` cell prints a failed
 * phase as a known defect and reds a passing one as stale (its issue is
 * fixed and the cell must flip); an `exempt` cell does not run. When
 * `appears` did not pass, no later phase can mean anything, so each is
 * reported as not reached. `firstCleanBaselines` is the committed baseline
 * table (#6117): a row carrying `firstCleanBudget` has its confirmedClean
 * phase's first-clean-check time compared with its recorded baseline, and
 * the budget verdict joins the cell's.
 */
export async function runGridPhases(
	fx,
	appearsPassed,
	ctx,
	firstCleanBaselines = readFirstCleanBaselines(),
) {
	const rows = liveRows();
	for (const phase of LSP_PHASES) {
		if (phase === "appears") continue;
		const cell = fx.phases?.[phase];
		const kind = cellKind(cell);
		if (kind !== "run" && kind !== "knownRed") continue;
		const runner = `${fx.serverHint} ${phase}`;
		if (!appearsPassed) {
			rows.push({
				lang: fx.lang,
				runner,
				state: "skip",
				detail: "not reached: appears did not pass",
				diags: 0,
			});
			continue;
		}
		let result;
		try {
			result = await GRID_PHASE_RUNNERS[phase](fx, ctx);
		} catch (err) {
			// A thrown phase is a broken harness, not the cell's known defect: it
			// reds whatever the cell's kind (review 5966 R6).
			rows.push({
				lang: fx.lang,
				runner,
				state: "fail",
				detail: `phase error: ${err?.message ?? err}`,
				diags: 0,
			});
			continue;
		}
		// #6117: a budgeted row's first clean check reds over the stated
		// multiple of its recorded baseline, and a budgeted row with no usable
		// baseline entry reds "no baseline" — never green. The budget reads the
		// phase only when it confirmed clean; a phase that never confirmed is
		// already a failed row, and comparing its time would double-count.
		if (
			phase === "confirmedClean" &&
			fx.firstCleanBudget &&
			result.ok &&
			typeof result.elapsedMs === "number"
		) {
			const budget = evaluateFirstCleanBudget({
				lang: fx.lang,
				multiple: fx.firstCleanBudget.multiple,
				elapsedMs: result.elapsedMs,
				baselines: firstCleanBaselines,
			});
			if (budget.verdict !== "within-budget") {
				result = { ok: false, detail: `${budget.detail}; ${result.detail}` };
			}
		}
		let verdict =
			phase === "confirmedClean" && fx.noCleanAnswer
				? await noCleanAnswerVerdict(fx, result, ctx)
				: cellVerdict(cell, result.ok, result.detail, result.precondition);
		let timing;
		if (verdict.state === "pass" && TIMED_GRID_PHASES.has(phase)) {
			const budgetMs = await ctx.budgetMs?.(ctx.absFile);
			const latency = judgeLatency({ tookMs: result.tookMs, budgetMs });
			timing = { phase, tookMs: result.tookMs, budgetMs };
			if (latency.state !== "pass")
				verdict = {
					state: latency.state,
					detail: `${latency.detail}; ${verdict.detail}`,
				};
		}
		rows.push({ lang: fx.lang, runner, ...verdict, ...timing, diags: 0 });
	}
	return rows;
}

/**
 * A row declared `noCleanAnswer` (#6475) has one good outcome for its never
 * dirty file: the server got it, still answers a hover, published nothing, and
 * pi-lens says it got no answer. Anything else fails.
 */
async function noCleanAnswerVerdict(fx, result, ctx) {
	const fail = (why) => ({
		state: "fail",
		detail: `${why} (${fx.noCleanAnswer}): ${result.detail}`,
	});
	if (!result.noAnswer) return fail("pi-lens did not report a missing answer");
	const lsp = ctx.getLSPService();
	const fault = await silentServerFault(lsp, result.file, [], ctx.wait);
	if (fault) return fail(fault);
	const active = await lsp.getWarmClientForFile(result.file);
	const counts = active?.client.getPublicationCountsForPath?.(result.file);
	if (!(counts?.sent > 0)) return fail("the server was never sent the file");
	if (counts.published !== 0)
		return fail(`the server published for a clean file (${counts.published})`);
	return {
		state: "no-diagnostics",
		detail: `${fx.noCleanAnswer}: ${result.detail}`,
	};
}

/**
 * A phase result read through its cell (#5949): a `run` cell passes or fails
 * with the phase; a `knownRed` cell prints a failure as a known defect and
 * reds a pass as stale, so a fixed issue's cell cannot stay red-with-issue.
 * A failed precondition is a plain fail in either kind: the phase never
 * reached the step the knownRed mark names.
 */
function cellVerdict(cell, ok, detail, precondition) {
	if (cellKind(cell) !== "knownRed" || (precondition && !ok))
		return { state: ok ? "pass" : "fail", detail };
	return ok
		? {
				state: "fail",
				detail: `now passes, so the knownRed cell is stale: flip it to run, and close its issue only when no other cell cites it (${cell.knownRed}): ${detail}`,
			}
		: { state: "known-defect", detail: `${detail} (known: ${cell.knownRed})` };
}

/**
 * The grid's one-line count over the rows a run selected (#5949). The
 * denominator is every run or knownRed cell after `appears` on those rows,
 * so the cells of a row that never reached the grid (its server unavailable,
 * its setup failed) count as not reached rather than vanishing from both
 * numbers (review 5966 R7).
 */
function formatGridCensus(fixtures, rows) {
	const cells = { run: 0, knownRed: 0, exempt: 0 };
	let declared = 0;
	for (const fx of fixtures) {
		for (const phase of LSP_PHASES) {
			const kind = cellKind(fx.phases?.[phase]);
			if (kind) cells[kind] += 1;
			if (phase !== "appears" && (kind === "run" || kind === "knownRed"))
				declared += 1;
		}
	}
	const reached = rows.filter((row) => row.state !== "skip").length;
	return `LSP phase grid: ${fixtures.length} rows, cells run ${cells.run} / known-red ${cells.knownRed} / exempt ${cells.exempt}; phases reached ${reached} of ${declared}`;
}

/**
 * #6506: opengrep keeps the text it first read for a path, so a rule whose
 * message quotes `$X` answered later edits from old bytes, and a file it skips
 * read as clean. Drives the real `lsp_diagnostics` handler: an open, two edits
 * and a fix, exact messages each time, then an ignored file three times, which
 * opengrep has nothing to say about. Returns the
 * number of failed cells.
 */
export async function runOpengrepEditWitness({ install, deps } = {}) {
	const load = async (...parts) =>
		import(pathToFileURL(path.join(repoRoot, "dist", ...parts)).href);
	const { createLspDiagnosticsTool } =
		deps ?? (await load("tools", "lsp-diagnostics.js"));
	const { initLSPConfig } = deps ?? (await load("clients", "lsp", "config.js"));
	const { ensureTool } =
		deps ?? (await load("clients", "installer", "index.js"));
	await adoptFixtureProjectTrust({
		repoRoot,
		adopt: deps?.adoptProjectTrustFromContext,
	});
	await ensureTool("opengrep", { allowInstall: install });
	const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-og-edits-"));
	const write = (name, text) => {
		const file = path.join(workspace, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
		return file;
	};
	fs.mkdirSync(path.join(workspace, ".git"));
	write(
		".opengrep.yml",
		"rules:\n  - id: eval-argument\n    languages: [javascript]\n    severity: ERROR\n    message: eval of $X\n    pattern: eval($X)\n",
	);
	write(".semgrepignore", "vendor/\n");
	await initLSPConfig(workspace);
	const ask = async (file) => {
		const result = await createLspDiagnosticsTool().execute(
			"smoke-opengrep-edits",
			{ path: file, waitMs: LSP_DIAGNOSTICS_WAIT_MS, serverScope: "all" },
			undefined,
			null,
			{ cwd: workspace },
		);
		const text = String(result?.content?.[0]?.text ?? "");
		return {
			messages: [...new Set(text.match(/eval of \w+/g) ?? [])].sort(),
			// The notice opengrep earns when it gave no answer for this text.
			incomplete: text.includes("Auxiliary coverage INCOMPLETE — opengrep"),
		};
	};
	const steps = [
		["open", "eval(argZero);\n", ["eval of argZero"]],
		[
			"edit 1",
			"eval(argZero);\neval(argOne);\n",
			["eval of argOne", "eval of argZero"],
		],
		["edit 2", "eval(argTwo);\n", ["eval of argTwo"]],
		// One finding stays: an empty expectation would also pass with no scan,
		// since a not-covered file reads complete.
		["fix", "eval(argKept);\n", ["eval of argKept"]],
	];
	let failed = 0;
	const report = (label, ok, got) => {
		if (!ok) failed += 1;
		const verdict = ok ? "pass" : "fail";
		console.log(
			verdict + " opengrep edits (" + label + "): " + JSON.stringify(got),
		);
	};
	try {
		for (const [label, text, expected] of steps) {
			const got = await ask(write("a.js", text));
			report(
				label,
				!got.incomplete && got.messages.join() === expected.join(),
				got,
			);
		}
		// Asked again unchanged: a repeat takes other paths than the first ask, and
		// each must stay quiet (#6512 V1).
		const file = write("vendor/b.js", "eval(argIgnored);\n");
		const skipped = [await ask(file), await ask(file), await ask(file)];
		report(
			"ignored file",
			skipped.every((got) => !got.incomplete && got.messages.length === 0),
			skipped,
		);
	} finally {
		const owned = heldWorkspaces();
		owned.hold(() => fs.rmSync(workspace, { recursive: true, force: true }));
		await owned.release(
			(deps ?? (await load("clients", "lsp", "index.js"))).getLSPService(),
		);
	}
	return failed;
}

export async function runLspGate({ langs = [], install, verbose, deps } = {}) {
	await loadCommandPathModule();
	const lspToolEntry = path.join(
		repoRoot,
		"dist",
		"tools",
		"lsp-diagnostics.js",
	);
	const configEntry = path.join(
		repoRoot,
		"dist",
		"clients",
		"lsp",
		"config.js",
	);
	if (!deps && (!fs.existsSync(lspToolEntry) || !fs.existsSync(configEntry))) {
		console.error(
			`dist build missing: ${lspToolEntry}\nRun \`npm run build:dist\` first.`,
		);
		usageExit();
	}
	let createLspDiagnosticsTool;
	let initLSPConfig;
	if (deps) {
		({ createLspDiagnosticsTool, initLSPConfig } = deps);
	} else {
		({ createLspDiagnosticsTool } = await import(
			pathToFileURL(lspToolEntry).href
		));
		({ initLSPConfig } = await import(pathToFileURL(configEntry).href));
	}
	// The nightly harness is a standalone host, not pi itself. Its copied
	// fixtures intentionally represent a trusted project, so the real
	// lsp_diagnostics path must consume the same host trust seam as the
	// handshake layer before resolving project-local server configuration.
	await adoptFixtureProjectTrust({
		repoRoot,
		adopt: deps?.adoptProjectTrustFromContext,
	});
	let ensureTool;
	let getInstallAttempt;
	if (deps) {
		({ ensureTool, getInstallAttempt } = deps);
	} else {
		const installerEntry = path.join(
			repoRoot,
			"dist",
			"clients",
			"installer",
			"index.js",
		);
		({ ensureTool, getInstallAttempt } = await import(
			pathToFileURL(installerEntry).href
		));
	}
	const population = deps?.population ?? lspGatePopulation();
	const selected = population.gated.filter(
		(f) => !langs.length || langs.includes(f.lang),
	);
	// #6475: one row list serves several layers (the Windows smoke), so a
	// fixture this layer does not run is named, and only a name that is no
	// fixture fails below.
	const fixtures = population.fixtures ?? population.eligible;
	for (const lang of langs)
		if (
			fixtures.some((f) => f.lang === lang) &&
			!selected.some((f) => f.lang === lang)
		)
			console.log(`- ${lang}: a fixture the LSP gate does not run`);
	if (selected.length === 0) {
		console.log(`No opted-in LSP gate fixtures matched: ${langs.join(", ")}`);
		return 1;
	}
	const workspaces = heldWorkspaces();
	const rows = liveRows();
	const witnessRows = liveRows();
	const gridRows = [];
	let handshakeCensus = {};
	const censusPath = process.env.PI_LENS_HOME
		? path.join(process.env.PI_LENS_HOME, "lsp-handshake-census.json")
		: undefined;
	if (censusPath && fs.existsSync(censusPath)) {
		try {
			handshakeCensus = JSON.parse(fs.readFileSync(censusPath, "utf8"));
		} catch {
			// A missing or malformed census cannot admit a gate row.
		}
	}
	// #6117: the committed first-clean-check baselines, read once per run and
	// injected through `deps` by the tests that drive a budgeted row.
	const firstCleanBaselines =
		deps?.firstCleanBaselines ?? readFirstCleanBaselines();
	for (const fx of tracked(selected)) {
		// #6117: a fixture's `serverOverrides` may name a binary this row's
		// `ensureTool` step resolved; the map feeds the override resolution at
		// bootstrap (and the handshake layer, which launches the same server).
		const resolvedTools = new Map();
		await ensureFixtureTools(
			fx.tools ?? [],
			install
				? ensureTool
				: (toolId) => ensureTool(toolId, { allowInstall: false }),
			getInstallAttempt,
			(toolId, resolved) => {
				if (resolved) resolvedTools.set(toolId, resolved);
				if (verbose)
					console.error(
						`[${fx.lang}] ensureTool(${toolId}) → ${resolved ?? "UNAVAILABLE"}`,
					);
			},
		);
		const handshakeUnavailable = handshakeCensus[fx.lang]?.state !== "pass";
		if (handshakeUnavailable) {
			rows.push({
				lang: fx.lang,
				runner: fx.serverHint,
				state: "skip",
				detail: `${fx.serverHint} unavailable (handshake did not complete)`,
				diags: 0,
			});
			continue;
		}
		let workspace;
		let absFile;
		let cleanup;
		try {
			({ workspace, absFile, cleanup } = await (
				deps?.bootstrapFixtureWorkspace ?? bootstrapFixtureWorkspace
			)(fx, {
				initLSPConfig,
				repoRoot,
				tmpPrefix: "pi-lens-smoke-gate-",
				resolvedTools,
			}));
			if (fx.setup) {
				const setupResult = runFixtureSetup(fx.setup, workspace, verbose);
				if (!setupResult.ok) {
					rows.push({
						lang: fx.lang,
						runner: fx.serverHint,
						state: "setup-failed",
						detail: setupResult.detail,
						diags: 0,
					});
					continue;
				}
			}
			const diagnose = () =>
				createLspDiagnosticsTool().execute(
					`smoke-lsp-gate-${fx.lang}`,
					{
						path: absFile,
						waitMs: LSP_DIAGNOSTICS_WAIT_MS,
						serverScope: "primary",
					},
					undefined,
					null,
					{ cwd: workspace },
				);
			const classify = (answer) =>
				fx.serverId === "docker-official"
					? classifyOfficialDockerGateResult(
							answer,
							fx,
							deps?.hasDockerBuildx?.() ?? hasDockerBuildx(),
						)
					: classifyLspGateResult(answer, fx);
			const first = await diagnose();
			let verdict = classify(first);
			// #6475: only an answer that says it is incomplete is worth asking
			// again. A retry after a confirmed clean, or after an answer that
			// does not say, would hide a false clean.
			const retryable = (answer) =>
				answer?.details?.unconfirmed === true ||
				Boolean(fx.lspGateReadiness.retriesConfirmedClean);
			if (fx.lspGateReadiness && verdict.state === "fail" && retryable(first)) {
				let answered = "still unanswered";
				// #3405: a server that compiles the project (Expert) publishes for the
				// file only once its project is active, which boots a separate BEAM
				// node, so the cold call answers 0 and a later call answers the finding.
				// Poll the same real handler to a deadline (the born-after-start
				// witness's seam), never a fixed sleep: a server that never publishes
				// still reds, and the detail names the calls it took.
				const ready = await pollUntil(async () => {
					const answer = await diagnose();
					const next = classify(answer);
					if (verbose)
						console.error(`[${fx.lang}] readiness poll: ${next.detail}`);
					// An unavailable poll never replaces the cold failure: a red the
					// gate recorded must not become a skip (exit 0) because the server
					// died while its project booted.
					if (next.state !== "skip") verdict = next;
					if (next.state === "pass") answered = "answered";
					else if (next.state === "fail" && !retryable(answer))
						answered = "answered without a finding";
					return answered !== "still unanswered";
				}, fx.lspGateReadiness);
				// A pass on a retry still shows what the first answer claimed, so a
				// false "confirmed clean" from the product stays visible.
				const stated =
					first.details?.unconfirmed === true
						? ""
						: `, retried because: ${fx.lspGateReadiness.retriesConfirmedClean}`;
				const claimed =
					verdict.state === "pass"
						? `; first answer: confirmation=${answerConfirmation(first.details ?? {})}${stated}`
						: "";
				verdict = {
					...verdict,
					detail: `${verdict.detail} (${answered} on call ${ready.polls + 1}, ${ready.elapsedMs} ms after the cold call${claimed})`,
				};
			}
			// An unavailable server stays a skip; a knownRed appears cell (#5949)
			// reads the answered verdict as a known defect or a stale cell.
			rows.push({
				lang: fx.lang,
				runner: fx.serverHint,
				...verdict,
				...(verdict.state === "skip"
					? {}
					: cellVerdict(
							fx.phases?.appears,
							verdict.state === "pass",
							verdict.detail,
						)),
			});
			if (verbose) console.error(`[${fx.lang}] ${verdict.detail}`);
			// The witness phases below read the live primary client roots (#4532 gap
			// 14: a row that passes also shows the subdirectory hosting its own
			// client), so the service is resolved once here.
			const getLSPService = fx.bornAfterStartConfig
				? (deps?.getLSPService ??
					(
						await import(
							pathToFileURL(
								path.join(repoRoot, "dist", "clients", "lsp", "index.js"),
							).href
						)
					).getLSPService)
				: undefined;
			if (fx.bornAfterStartConfig && verdict.state === "pass") {
				// The look pi runs at every `tool_call` (#4532): this host has no hooks.
				const lookForOutOfBandChanges =
					deps?.lookForOutOfBandChanges ??
					(
						await import(
							pathToFileURL(
								path.join(
									repoRoot,
									"dist",
									"clients",
									"out-of-band-changes.js",
								),
							).href
						)
					).lookForOutOfBandChanges;
				witnessRows.push(
					...(await runBornAfterStartConfigWitness(fx, {
						workspace,
						execute: (...args) => createLspDiagnosticsTool().execute(...args),
						look: (root) => lookForOutOfBandChanges(root, "tool_call"),
						// #4532 gap 14: the row names the live primary roots, so a pass
						// also shows the subdirectory's own client being hosted.
						clientRoots: () =>
							clientRootsDetail(
								workspace,
								getLSPService?.()?.livePrimaryClientRoots?.() ?? [],
							),
						...deps?.createdModulePoll,
					})),
				);
			}
			if (fx.storedReplay && verdict.state === "pass") {
				witnessRows.push(
					...(await runStoredReplayWitness(fx, {
						workspace,
						execute: (...args) => createLspDiagnosticsTool().execute(...args),
						...deps?.createdModulePoll,
					})),
				);
			}
			if (fx.venvInstall && verdict.state === "pass") {
				witnessRows.push(
					...(await runVenvInstallWitness(fx, {
						workspace,
						execute: (...args) => createLspDiagnosticsTool().execute(...args),
						...deps?.createdModulePoll,
					})),
				);
			}
			gridRows.push(
				...(await (deps?.runGridPhases ?? runGridPhases)(
					fx,
					verdict.state === "pass",
					await gridPhaseContext(fx, {
						workspace,
						absFile,
						createLspDiagnosticsTool,
						getLSPService,
						deps,
					}),
					firstCleanBaselines,
				)),
			);
		} catch (err) {
			rows.push({
				lang: fx.lang,
				runner: fx.serverHint,
				state: "fail",
				detail: `lsp_diagnostics error: ${err?.message ?? err}`,
				diags: 0,
			});
		} finally {
			workspaces.hold(cleanup);
		}
	}
	await workspaces.release(await layerLspService(deps));
	const failures = report(
		rows,
		"LSP clean-gate (lsp_diagnostics primary findings)",
		{
			failOnSkipOnly: true,
			expected: asked(langs, selected, fixtures),
		},
	);
	console.log(formatGateCensus(population, rows, langs));
	let total = failures;
	// A fixture whose row is red or unavailable has named why its phases are
	// absent; every other one owes each declared phase a row (#6475).
	const expectedPhases = selected.flatMap((fx) =>
		rows.some(
			(r) =>
				r.lang === fx.lang && r.state !== "pass" && r.state !== "known-defect",
		)
			? []
			: LSP_PHASES.filter(
					(phase) =>
						phase !== "appears" &&
						["run", "knownRed"].includes(cellKind(fx.phases?.[phase])),
				).map((phase) => ({
					lang: fx.lang,
					runner: `${fx.serverHint} ${phase}`,
				})),
	);
	if (gridRows.length > 0 || expectedPhases.length > 0)
		total += report(gridRows, "LSP phase grid (#5949)", {
			expected: expectedPhases,
		});
	// Printed even when no row reached the grid, so a night of unavailable
	// servers reads "0 of N", not nothing (review 5966 R7).
	if (selected.some((fx) => fx.phases))
		console.log(formatGridCensus(selected, gridRows));
	if (witnessRows.length === 0) return total;
	return (
		total + report(witnessRows, "LSP created-module witness (#4320/#4346)")
	);
}

/** The service a layer's end shuts down; a test's `deps` names its own. */
async function layerLspService(deps) {
	if (deps) return deps.getLSPService?.();
	const entry = path.join(repoRoot, "dist", "clients", "lsp", "index.js");
	return (await import(pathToFileURL(entry).href)).getLSPService();
}

/**
 * The context the grid phases share for one row (#5949): one
 * `lsp_diagnostics` tool whose retire hook records the files it retired, the
 * in-process record's blocking rows, and the poll to a confirmed clean answer.
 * Built only for a row with a phase to run.
 */
async function gridPhaseContext(
	fx,
	{ workspace, absFile, createLspDiagnosticsTool, getLSPService, deps },
) {
	const runs = LSP_PHASES.some(
		(phase) =>
			phase !== "appears" &&
			["run", "knownRed"].includes(cellKind(fx.phases?.[phase])),
	);
	if (!runs) return undefined;
	const retired = new Set();
	const tool = createLspDiagnosticsTool(undefined, (info) =>
		retired.add(pathIdentity(info.filePath)),
	);
	const execute = (...args) => tool.execute(...args);
	const check = (file) =>
		execute(
			`smoke-lsp-grid-${fx.lang}`,
			{ path: file, waitMs: LSP_DIAGNOSTICS_WAIT_MS, serverScope: "primary" },
			undefined,
			null,
			{ cwd: workspace },
		);
	const widgetState =
		deps?.widgetState ??
		(await import(
			pathToFileURL(path.join(repoRoot, "dist", "clients", "widget-state.js"))
				.href
		));
	const poll = deps?.createdModulePoll ?? {
		deadlineMs: BORN_AFTER_START_DEADLINE_MS,
		intervalMs: BORN_AFTER_START_POLL_MS,
	};
	const service =
		getLSPService ??
		deps?.getLSPService ??
		(
			await import(
				pathToFileURL(path.join(repoRoot, "dist", "clients", "lsp", "index.js"))
					.href
			)
		).getLSPService;
	const driveEdit =
		deps?.driveEdit ?? (await loadEditDriver(repoRoot, service()));
	let budgets;
	return {
		workspace,
		absFile,
		execute,
		check,
		/** The production wait of the client that answers `file` (#6475). */
		async budgetMs(file) {
			if (deps) return deps.budgetForFile?.(file);
			const { id, variant } = await answeringClient(service(), file);
			if (!id) return undefined;
			budgets ??= await loadProductionBudgets();
			return budgets.budgetForIdentity(id, variant);
		},
		wait: deps?.sleep ?? sleep,
		/** A write as the agent's tool makes it (#6475). */
		edit: (file, content) => driveEdit(file, content, { cwd: workspace }),
		/** A delete as the agent's bash call makes it (#6541). */
		remove: async (file) =>
			(deps?.driveDelete ?? (await loadDeleteDriver(repoRoot)))(
				file,
				workspace,
			),
		retired,
		poll,
		getLSPService: service,
		/** Make a directory a Git checkout of its own (git is the boundary). */
		initRepo:
			deps?.initRepo ??
			((dir) => gitExecFileSync(["init", "-q"], { cwd: dir, stdio: "ignore" })),
		/** The live primary client roots, by their identity (#5971). */
		clientRoots: () =>
			(service()?.livePrimaryClientRoots?.() ?? []).map((entry) =>
				pathIdentity(entry.root),
			),
		/** The record the file's findings left, keyed by its identity (#5971). */
		recorded: (file) =>
			(widgetState.getFileDiagnostics(pathIdentity(file)) ?? []).filter(
				(d) => d.disposition === undefined,
			),
		async untilClean(file) {
			let last;
			const result = await pollUntil(async () => {
				last = phaseAnswer(await check(file));
				return last.confirmedClean;
			}, poll);
			return {
				ok: result.ok,
				// #6117: the raw measurement travels with the verdict, so a
				// budgeted row's confirmedClean cell can compare it with the
				// recorded baseline instead of reading the rendered string.
				elapsedMs: result.elapsedMs,
				polls: result.polls,
				noAnswer: last?.noAnswer === true,
				detail: result.ok
					? `confirmed clean on call ${result.polls} (${result.elapsedMs} ms)`
					: `never confirmed clean: ${last?.summary} after ${result.polls} calls over ${result.elapsedMs} ms`,
			};
		},
	};
}

/**
 * The rename phase of the live cascade layer (#1677, #1712): restore the
 * exporter and wait until its importers are clean again, move it through
 * `LSPService.renameFile` (the rename tool's own service call, which sends the
 * bounded `didClose` and `didRenameFiles` notifies), then ask the importers
 * until each one's verdict matches its file (`classifyRenameImporter`). The
 * time runs from the start of the rename call, so the notify's own bound is
 * part of the number.
 *
 * Returns the `rename` measurement `cascadeRow` reads: `concluded` or the
 * stage that failed, with a detail naming the cause.
 */
async function runCascadeRename(
	fx,
	{
		lsp,
		workspace,
		exporterBefore,
		touchOptions,
		deadlineMs,
		intervalMs = 500,
	},
) {
	const abs = (rel) => path.join(workspace, rel);
	const exporter = abs(fx.file);
	const answerOf = async (rel) => {
		const content = fs.readFileSync(abs(rel), "utf8");
		const touched = await lsp.touchFile(abs(rel), content, touchOptions);
		const diags = touchAnsweredDiagnostics(touched, touchOptions, lsp);
		return {
			content,
			messages:
				diags === undefined || touched?.inconclusive
					? undefined
					: diags.map((d) => d.message),
		};
	};
	// Baseline: the exporter as it was, every importer clean, so the next
	// finding is the rename's and not the edit cascade's leftover.
	fs.writeFileSync(exporter, exporterBefore);
	await lsp.touchFile(exporter, exporterBefore, touchOptions);
	const baseline = await pollUntil(
		async () => {
			for (const rel of fx.neighbours) {
				const { messages } = await answerOf(rel);
				if (messages === undefined || messages.length > 0) return false;
			}
			return true;
		},
		{ deadlineMs, intervalMs: 1000 },
	);
	if (!baseline.ok)
		return {
			state: "no-baseline",
			detail: `the importers did not return to clean after the exporter was restored (${baseline.elapsedMs} ms), so a rename finding would prove nothing`,
		};
	const started = Date.now();
	let result;
	try {
		result = await lsp.renameFile(exporter, abs(fx.rename.to), {
			cwd: workspace,
			apply: true,
		});
	} catch (err) {
		return {
			state: "rename-failed",
			detail: `renameFile threw: ${err?.message ?? err}`,
		};
	}
	const measured = { renameMs: Date.now() - started };
	const failures = [
		...result.willRenameFailures.map(
			(f) => `willRename ${f.serverId}: ${f.error}`,
		),
		...result.didRenameFailures.map(
			(f) => `didRename ${f.serverId} (${f.disposition}): ${f.error}`,
		),
	];
	if (failures.length > 0)
		return {
			...measured,
			state: "notify-failed",
			detail: `the rename notify failed: ${failures.join("; ")}`,
		};
	const importers = {};
	const concluded = await pollUntil(
		async () => {
			for (const rel of fx.neighbours)
				importers[rel] = classifyRenameImporter(fx.rename, await answerOf(rel));
			return fx.neighbours.every((rel) => importers[rel] === "concluded");
		},
		{ deadlineMs, intervalMs },
	);
	const timeToConclusiveMs = Date.now() - started;
	const rewritten = fx.neighbours.filter(
		(rel) =>
			!fs.readFileSync(abs(rel), "utf8").includes(fx.rename.staleSpecifier),
	).length;
	const base = {
		...measured,
		importers,
		timeToConclusiveMs,
		// How many importers the server's own willRenameFiles edit rewrote.
		importersRewritten: rewritten,
	};
	return concluded.ok
		? {
				...base,
				state: "concluded",
				detail: `importers concluded ${timeToConclusiveMs} ms after the rename (${measured.renameMs} ms in renameFile; ${rewritten} of ${fx.neighbours.length} rewritten by the server)`,
			}
		: {
				...base,
				state: "unconcluded",
				detail: `after ${timeToConclusiveMs} ms the importers read ${JSON.stringify(importers)}: stale-clean means the server never learned the file moved`,
			};
}

/**
 * The large project's phase of the live cascade layer (#6627): warm the
 * generated importers, then edit the exporter in quick succession and judge the
 * first cascade after each edit, with the waits production uses and no second
 * try (`scripts/lib/cascade-large-project.mjs`).
 */
async function runLargeProject(
	fx,
	{
		lsp,
		workspace,
		neighbours,
		contents,
		touchOptions,
		driveEdit,
		cascade,
		readCascadeLog,
		verbose,
	},
) {
	const abs = (rel) => path.join(workspace, rel);
	const exporter = abs(fx.file);
	const warm = await pollUntil(
		async () => {
			for (const rel of neighbours) {
				const touched = await lsp.touchFile(
					abs(rel),
					fs.readFileSync(abs(rel), "utf8"),
					touchOptions,
				);
				if (
					touched?.inconclusive ||
					touchAnsweredDiagnostics(touched, touchOptions, lsp) === undefined
				)
					return false;
			}
			return true;
		},
		{ deadlineMs: LARGE_WARM_DEADLINE_MS, intervalMs: 1000 },
	);
	if (!warm.ok)
		return {
			state: "failed",
			detail: `large project: the importers did not all answer the warm-up (${warm.elapsedMs} ms)`,
		};
	await sleep(LARGE_SETTLE_MS);
	const snapshots = await lsp.getCapabilitySnapshots(exporter);
	const modes = snapshots
		.filter((s) => !driveEdit.auxiliaryIds.has(s.serverId))
		.map((s) => s.workspaceDiagnosticsSupport?.mode);
	const edits = [];
	for (const { edit, startMs } of LARGE_EDITS) {
		const mark = await driveEdit.rows.mark();
		const wroteAt = Date.now();
		await driveEdit(exporter, contents[edit], { cwd: workspace });
		await sleep(Math.max(0, startMs - (Date.now() - wroteAt)));
		const cascadeAt = Date.now();
		const run = await cascade(contents[edit]);
		const step = {
			edit,
			startedMs: cascadeAt - wroteAt,
			cascadeMs: Date.now() - cascadeAt,
			...classifyCascadeRun(run, { ...fx, neighbours }, workspace, edit),
			...requestsBehindWaits(
				await driveEdit.rows.since(mark),
				neighbours,
				// This step's rows alone: an earlier cascade's snapshot answers nothing.
				importerRows(await readCascadeLog(), workspace, neighbours).filter(
					({ row }) => Date.parse(row.ts) >= cascadeAt,
				),
			),
		};
		edits.push(step);
		if (verbose)
			console.error(
				`[${fx.lang}] large ${edit} +${step.startedMs} ms: ${step.state} in ${step.cascadeMs} ms (${step.detail}) waits=${step.waits.length} cut=${step.cut.length} unlogged=${step.unlogged.length} snapshot=${step.snapshot.length}`,
			);
	}
	return judgeLargeEdits(edits, { expected: fx.large.mode, modes });
}

/**
 * Read a cascade fixture file and apply its edit. An edit that replaces nothing
 * is fixture drift: the row fails, and the file is not cascaded unchanged as if
 * it had been edited (#6897 F1).
 */
function applyCascadeEdit(absFile, relFile, edit) {
	const before = fs.readFileSync(absFile, "utf8");
	const after = before.replace(edit.from, edit.to);
	if (after === before)
		return { drift: `fixture drift: '${edit.from}' not found in ${relFile}` };
	return { before, after };
}

/**
 * Live cascade layer (`--lsp-cascade`, #1712). Per `CASCADE_FIXTURES` row:
 * warm the exporter and its importers through `LSPService.touchFile`, break the
 * exporter's signature on disk, then call the production
 * `computeCascadeForFile` (repeated until the neighbours conclude or the
 * deadline passes) and classify the run (`scripts/lib/lsp-cascade-smoke.mjs`).
 * A server that handshook and never concludes reds the lane. The measured
 * times are the lane's telemetry (`--times-out`).
 */
export async function runLspCascade({
	langs = [],
	install,
	verbose,
	cascadeStep = null,
	timesOut = null,
	minPass = null,
	deps,
} = {}) {
	const lspEntry = path.join(repoRoot, "dist", "clients", "lsp", "index.js");
	const cascadeEntry = path.join(
		repoRoot,
		"dist",
		"clients",
		"dispatch",
		"integration.js",
	);
	const configEntry = path.join(
		repoRoot,
		"dist",
		"clients",
		"lsp",
		"config.js",
	);
	if (!deps && !(fs.existsSync(lspEntry) && fs.existsSync(cascadeEntry))) {
		console.error(
			`dist build missing: ${lspEntry}\nRun \`npm run build:dist\` first.`,
		);
		usageExit();
	}
	let getLSPService;
	let computeCascadeForFile;
	let initLSPConfig;
	let ensureTool;
	let getInstallAttempt;
	if (deps) {
		({
			getLSPService,
			computeCascadeForFile,
			initLSPConfig,
			ensureTool,
			getInstallAttempt,
		} = deps);
	} else {
		({ getLSPService } = await import(pathToFileURL(lspEntry).href));
		({ computeCascadeForFile } = await import(
			pathToFileURL(cascadeEntry).href
		));
		({ initLSPConfig } = await import(pathToFileURL(configEntry).href));
		({ ensureTool, getInstallAttempt } = await import(
			pathToFileURL(
				path.join(repoRoot, "dist", "clients", "installer", "index.js"),
			).href
		));
	}
	// A standalone host, as the other LSP layers: the copied fixture is a
	// trusted project, through the seam pi uses.
	await adoptFixtureProjectTrust({
		repoRoot,
		adopt: deps?.adoptProjectTrustFromContext,
	});
	const selected = (deps?.fixtures ?? CASCADE_FIXTURES).filter(
		(f) =>
			(!langs.length || langs.includes(f.lang)) &&
			(cascadeStep === null || (f.step ?? 1) === cascadeStep),
	);
	if (selected.length === 0) {
		console.error(`No cascade fixtures matched: ${langs.join(", ")}`);
		return 1;
	}
	let handshakeCensus;
	const censusPath = process.env.PI_LENS_HOME
		? path.join(process.env.PI_LENS_HOME, "lsp-handshake-census.json")
		: undefined;
	if (censusPath && fs.existsSync(censusPath)) {
		try {
			handshakeCensus = JSON.parse(fs.readFileSync(censusPath, "utf8"));
		} catch {
			// A malformed census says nothing about the handshake.
		}
	}
	const lsp = getLSPService();
	const driveEdit = deps?.driveEdit ?? (await loadEditDriver(repoRoot, lsp));
	const readCascadeLog =
		deps?.readCascadeLog ??
		(async () => {
			const load = (name) =>
				import(
					pathToFileURL(path.join(repoRoot, "dist", "clients", name)).href
				);
			await (await load("ndjson-logger.js")).flushAllNdjsonWriters();
			const dir = (await load("probe-home-state.js")).getGlobalPiLensLogDir();
			try {
				return fs.readFileSync(path.join(dir, "cascade.log"), "utf8");
			} catch {
				// No log, no discarded answer: the row stays red.
				return "";
			}
		});
	const touchOptions = {
		diagnostics: "document",
		collectDiagnostics: true,
		clientScope: "primary",
		maxClientWaitMs: LSP_CLIENT_WAIT_MS,
		maxDiagnosticsWaitMs: LSP_DIAGNOSTICS_WAIT_MS,
		source: "smoke-lsp-cascade",
	};
	const workspaces = heldWorkspaces();
	const rows = liveRows();
	const measurements = {};
	let seq = 0;
	for (const cascadeFx of tracked(selected)) {
		const base = LSP_FIXTURES.find((f) => f.lang === cascadeFx.lang);
		const fx = { ...base, ...cascadeFx };
		const push = (state, detail, diags = 0, choice) =>
			rows.push({
				lang: fx.lang,
				runner: fx.serverHint,
				state,
				detail,
				diags,
				...(choice && { choice }),
			});
		await ensureFixtureTools(
			fx.tools ?? [],
			install
				? ensureTool
				: (toolId) => ensureTool(toolId, { allowInstall: false }),
			getInstallAttempt,
			(toolId, resolved) =>
				verbose &&
				console.error(
					`[${fx.lang}] ensureTool(${toolId}) → ${resolved ?? "UNAVAILABLE"}`,
				),
		);
		// A server the workflow provisions itself (`provisionedBy`) was not started
		// by the handshake step, so the census says nothing about it: the variable
		// is the claim that it is there.
		const handshook = fx.provisionedBy
			? Boolean(process.env[fx.provisionedBy]?.trim())
			: handshakeCensus
				? handshakeCensus[fx.lang]?.state === "pass"
				: undefined;
		let workspace;
		let cleanup;
		try {
			let absPrimary;
			({
				workspace,
				absFile: absPrimary,
				cleanup,
			} = await (deps?.bootstrapFixtureWorkspace ?? bootstrapFixtureWorkspace)(
				fx,
				{
					initLSPConfig,
					repoRoot,
					tmpPrefix: "pi-lens-smoke-cascade-",
				},
			));
			if (fx.setup) {
				const setupResult = runFixtureSetup(fx.setup, workspace, verbose);
				if (!setupResult.ok) {
					push("setup-failed", setupResult.detail);
					continue;
				}
			}
			const measured = { handshook, answered: false, warmMs: 0, attempts: 0 };
			measurements[fx.lang] = measured;
			const largeNeighbours = fx.large ? writeLargeProject(fx, workspace) : [];
			// A server the handshake step could not start is unavailable on this
			// runner (the gate's rule): waiting out the warm-up deadline for it
			// would spend minutes proving nothing.
			if (handshook === false) {
				const row = cascadeRow(fx, measured);
				push(row.state, row.detail);
				continue;
			}
			// Warm: every file open, with a snapshot from before the edit.
			const abs = (rel) => path.join(workspace, rel);
			const warmDeadlineMs = fx.warmDeadlineMs ?? CASCADE_WARM_DEADLINE_MS;
			const warmStart = Date.now();
			for (const rel of [fx.file, ...fx.neighbours]) {
				const content = fs.readFileSync(abs(rel), "utf8");
				const left = Math.max(0, warmDeadlineMs - (Date.now() - warmStart));
				const ready = await pollUntil(
					async () => {
						const touched = await lsp.touchFile(
							abs(rel),
							content,
							touchOptions,
						);
						const diags = touchAnsweredDiagnostics(touched, touchOptions, lsp);
						if (diags !== undefined) measured.answered = true;
						return diags !== undefined && !touched?.inconclusive;
					},
					{ deadlineMs: left, intervalMs: 1000 },
				);
				if (verbose)
					console.error(
						`[${fx.lang}] warm ${rel}: ${ready.ok ? "answered" : "no conclusive answer"} after ${ready.polls} touch(es), ${ready.elapsedMs} ms`,
					);
				if (!measured.answered) break;
			}
			measured.warmMs = Date.now() - warmStart;
			if (measured.answered && fx.expectLaunchVariant) {
				const mismatch = launchVariantMismatch(
					fx.expectLaunchVariant,
					await lsp.getCapabilitySnapshots(absPrimary),
				);
				if (mismatch) {
					push("fail", mismatch);
					continue;
				}
			}
			if (!measured.answered) {
				try {
					const logDir = process.env.PI_LENS_HOME ?? "";
					const readLog = (name) => {
						try {
							return fs.readFileSync(path.join(logDir, name), "utf8");
						} catch {
							return "";
						}
					};
					measured.why = describeLastTouch(
						readLog("latency.log"),
						absPrimary,
						readLog("extension.log"),
					);
				} catch {
					// No latency log to read: the row keeps its plain wording.
				}
				const row = cascadeRow(fx, measured);
				push(row.state, row.detail);
				continue;
			}
			// The edit: the exporter's signature changes, as an agent's write would.
			// The probes' edits are read here too, before any edit runs: a drifted
			// probe fails the row as the main edit does (#6897 F1).
			const edits = [
				applyCascadeEdit(absPrimary, fx.file, fx.edit),
				...(fx.probes ?? []).map((probe) =>
					applyCascadeEdit(abs(probe.file), probe.file, probe.edit),
				),
			];
			const drifted = edits.find((edit) => edit.drift);
			if (drifted) {
				push("fail", drifted.drift);
				continue;
			}
			const [{ before, after }, ...probeEdits] = edits;
			const deadlineMs =
				fx.conclusiveDeadlineMs ?? CASCADE_CONCLUSIVE_DEADLINE_MS;
			const cascade = (fileContent) => {
				seq += 1;
				return computeCascadeForFile(absPrimary, workspace, {
					// The bytes the edit sent, as the pipeline passes them (#6500).
					fileContent,
					turnSeq: seq,
					writeSeq: seq,
					projectRoot: workspace,
				});
			};
			const editStart = Date.now();
			await driveEdit(absPrimary, after, { cwd: workspace });
			const runs = [];
			for (;;) {
				measured.attempts += 1;
				const cascadeStart = Date.now();
				const run = await cascade(after);
				runs.push(run);
				if (measured.attempts === 1)
					measured.firstCascadeMs = Date.now() - cascadeStart;
				const prior = measured.concluded?.detail;
				measured.concluded = classifyCascadeRun(run, fx, workspace);
				measured.neighbours = measured.concluded.neighbours;
				measured.elapsedMs = Date.now() - editStart;
				if (verbose && measured.concluded.detail !== prior)
					console.error(
						`[${fx.lang}] cascade attempt ${measured.attempts}: ${measured.concluded.state} (${measured.concluded.detail}) skipReason=${run.skipReason ?? "-"} observed=${JSON.stringify(run.observedNeighborPaths ?? [])} unconfirmed=${run.unconfirmed?.count ?? 0}${measured.concluded.state === "wrong-verdict" ? `\n${run.result?.formatted ?? "(no cascade output)"}` : ""}`,
					);
				if (measured.concluded.state === "conclusive") {
					measured.timeToConclusiveMs = measured.elapsedMs;
					break;
				}
				if (measured.elapsedMs + CASCADE_RETRY_INTERVAL_MS > deadlineMs) break;
				await sleep(CASCADE_RETRY_INTERVAL_MS);
			}
			// The choice is judged on its own, whatever the server answered. Each
			// probe exporter is cascaded once: its choice is the graph's.
			const probeRuns = [];
			for (const [i, probe] of (fx.probes ?? []).entries()) {
				const absProbe = abs(probe.file);
				const edited = probeEdits[i].after;
				await driveEdit(absProbe, edited, { cwd: workspace });
				seq += 1;
				probeRuns.push(
					await computeCascadeForFile(absProbe, workspace, {
						fileContent: edited,
						turnSeq: seq,
						writeSeq: seq,
						projectRoot: workspace,
					}),
				);
			}
			measured.choice = judgeCascadeChoice(fx, workspace, {
				runs,
				extra: largeNeighbours,
				probeRuns,
			});
			if (verbose)
				console.error(
					`[${fx.lang}] choice: ${measured.choice.state} (${measured.choice.detail})`,
				);
			if (fx.large && measured.concluded.state === "conclusive")
				measured.large = await runLargeProject(fx, {
					lsp,
					workspace,
					neighbours: largeNeighbours,
					contents: { break: after, fix: before },
					touchOptions,
					driveEdit,
					cascade,
					readCascadeLog,
					verbose,
				});
			if (fx.rename && measured.concluded.state === "conclusive") {
				measured.rename = await runCascadeRename(fx, {
					lsp,
					workspace,
					exporterBefore: before,
					touchOptions,
					deadlineMs,
				});
				if (verbose)
					console.error(
						`[${fx.lang}] rename: ${measured.rename.state} (${measured.rename.detail})`,
					);
			}
			if (
				fx.expectDefect?.intermittent &&
				measured.concluded.state === "inconclusive"
			)
				measured.discarded = discardedAfterEdit(
					await readCascadeLog(),
					workspace,
					fx.neighbours,
					editStart,
				);
			const row = cascadeRow(fx, measured);
			push(row.state, row.detail, row.diags, row.choice);
		} catch (err) {
			push("fail", `cascade error: ${err?.message ?? err}`);
		} finally {
			workspaces.hold(cleanup);
		}
	}
	await workspaces.release(lsp);
	const failures = report(
		rows,
		"LSP cascade (edit the exporter → importers conclude)",
		{
			failOnSkipOnly: true,
			expected: asked(langs, selected, deps?.fixtures ?? CASCADE_FIXTURES),
		},
	);
	if (timesOut) {
		fs.writeFileSync(
			timesOut,
			`${JSON.stringify(cascadeTimesRecord(rows, measurements), null, 2)}\n`,
		);
		if (verbose) console.error(`[lsp-cascade] times written to ${timesOut}`);
	}
	const floorBreach = passFloorBreach(rows, minPass);
	if (floorBreach) console.error(floorBreach);
	return failures + (floorBreach ? 1 : 0);
}

/**
 * The drift line criterion 4 of #3217 asks for: `gated N / handshake-only M /
 * unavailable K`, derived from `lspGatePopulation()` and this run's own rows so
 * a new fixture added without a flag is visible in the nightly summary instead
 * of being silently absent from the gate. Exported for the governance test.
 *
 * `unavailable` counts the opted-in rows this runner could not install (the
 * existing ⚠ path), so N + M + K is the whole eligible population on a full
 * run — that identity is what makes a missing flag show up as a shortfall.
 */
export function formatGateCensus(population, rows, langs = []) {
	const scoped = langs.length
		? population.eligible.filter((f) => langs.includes(f.lang))
		: population.eligible;
	const unavailable = rows.filter((r) => r.state === "skip").length;
	const gated = rows.length - unavailable;
	const handshakeOnly = scoped.length - rows.length;
	return `LSP clean-gate census: gated ${gated} / handshake-only ${handshakeOnly} / unavailable ${unavailable}`;
}

/**
 * Nightly `lens_diagnostics mode=full` row (#2780, recurrence #2776 shape).
 * The clean gate above drives `lsp_diagnostics`; this drives
 * `lens_diagnostics`, the tool agents call by default, over ONE cheap seeded
 * fixture with `mode=full refreshRunners=cheap`. It requires a fresh
 * LSP-sweep PRIMARY finding, so a divergence between the two handlers'
 * verdict shaping reds the nightly. One row, not per server: the clean gate
 * already owns the per-server provenance question.
 */
export async function runLensFull({ langs = [], install, verbose, deps } = {}) {
	const lensToolEntry = path.join(
		repoRoot,
		"dist",
		"tools",
		"lens-diagnostics.js",
	);
	const configEntry = path.join(
		repoRoot,
		"dist",
		"clients",
		"lsp",
		"config.js",
	);
	const cacheManagerEntry = path.join(
		repoRoot,
		"dist",
		"clients",
		"cache-manager.js",
	);
	if (
		!deps &&
		(!fs.existsSync(lensToolEntry) ||
			!fs.existsSync(configEntry) ||
			!fs.existsSync(cacheManagerEntry))
	) {
		console.error(
			`dist build missing: ${lensToolEntry}\nRun \`npm run build:dist\` first.`,
		);
		usageExit();
	}
	let createLensDiagnosticsTool;
	let initLSPConfig;
	let CacheManager;
	if (deps) {
		({ createLensDiagnosticsTool, initLSPConfig, CacheManager } = deps);
	} else {
		({ createLensDiagnosticsTool } = await import(
			pathToFileURL(lensToolEntry).href
		));
		({ initLSPConfig } = await import(pathToFileURL(configEntry).href));
		({ CacheManager } = await import(pathToFileURL(cacheManagerEntry).href));
	}
	let ensureTool;
	let getInstallAttempt;
	if (deps) {
		({ ensureTool, getInstallAttempt } = deps);
	} else {
		const installerEntry = path.join(
			repoRoot,
			"dist",
			"clients",
			"installer",
			"index.js",
		);
		({ ensureTool, getInstallAttempt } = await import(
			pathToFileURL(installerEntry).href
		));
	}
	const population = deps?.population ?? lensFullPopulation();
	const selected = population.filter(
		(f) => !langs.length || langs.includes(f.lang),
	);
	if (selected.length === 0) {
		console.log(
			`No lens_diagnostics mode=full fixture matched: ${langs.join(", ")}`,
		);
		return 1;
	}
	const workspaces = heldWorkspaces();
	const rows = liveRows();
	let handshakeCensus = {};
	const censusPath = process.env.PI_LENS_HOME
		? path.join(process.env.PI_LENS_HOME, "lsp-handshake-census.json")
		: undefined;
	if (censusPath && fs.existsSync(censusPath)) {
		try {
			handshakeCensus = JSON.parse(fs.readFileSync(censusPath, "utf8"));
		} catch {
			// A missing or malformed census cannot admit a row.
		}
	}
	for (const fx of tracked(selected)) {
		await ensureFixtureTools(
			fx.tools ?? [],
			install
				? ensureTool
				: (toolId) => ensureTool(toolId, { allowInstall: false }),
			getInstallAttempt,
			(toolId, resolved) =>
				verbose &&
				console.error(
					`[${fx.lang}] ensureTool(${toolId}) → ${resolved ?? "UNAVAILABLE"}`,
				),
		);
		const handshakeUnavailable = handshakeCensus[fx.lang]?.state !== "pass";
		if (handshakeUnavailable) {
			rows.push({
				lang: fx.lang,
				runner: fx.serverHint,
				state: "skip",
				detail: `${fx.serverHint} unavailable (handshake did not complete)`,
				diags: 0,
			});
			continue;
		}
		let workspace;
		let absFile;
		let cleanup;
		try {
			({ workspace, absFile, cleanup } = await (
				deps?.bootstrapFixtureWorkspace ?? bootstrapFixtureWorkspace
			)(fx, {
				initLSPConfig,
				repoRoot,
				tmpPrefix: "pi-lens-smoke-lens-full-",
			}));
			if (fx.setup) {
				const setupResult = runFixtureSetup(fx.setup, workspace, verbose);
				if (!setupResult.ok) {
					rows.push({
						lang: fx.lang,
						runner: fx.serverHint,
						state: "setup-failed",
						detail: setupResult.detail,
						diags: 0,
					});
					continue;
				}
			}
			const tool = createLensDiagnosticsTool(
				new CacheManager(false),
				() => workspace,
			);
			const result = await tool.execute(
				`smoke-lens-full-${fx.lang}`,
				{
					mode: "full",
					refreshRunners: "cheap",
					paths: [absFile],
				},
				undefined,
				null,
				{ cwd: workspace },
			);
			const verdict = classifyLensFullResult(result, fx);
			rows.push({ lang: fx.lang, runner: fx.serverHint, ...verdict });
			if (verbose) console.error(`[${fx.lang}] ${verdict.detail}`);
		} catch (err) {
			rows.push({
				lang: fx.lang,
				runner: fx.serverHint,
				state: "fail",
				detail: `lens_diagnostics error: ${err?.message ?? err}`,
				diags: 0,
			});
		} finally {
			workspaces.hold(cleanup);
		}
	}
	await workspaces.release(await layerLspService(deps));
	const failures = report(
		rows,
		"lens_diagnostics mode=full (LSP primary findings)",
		{ failOnSkipOnly: true, expected: asked(langs, selected, population) },
	);
	return failures;
}

/**
 * #6163 population: fixtures that can carry a production-budget row — a
 * phase-kit fixture (its `kit.cleanText` seeds the warm-clean cell) or an
 * auxiliary fixture (its seeded finding seeds the auxiliary cell). Clean
 * counterparts and absence contracts carry neither and stay out.
 */
export function productionBudgetPopulation(fixtures = LSP_FIXTURES) {
	return fixtures.filter(
		(f) => Boolean(f.kit?.cleanText) || (f.auxiliaryServerIds?.length ?? 0) > 0,
	);
}

export async function loadProductionBudgets() {
	const strategiesEntry = path.join(
		repoRoot,
		"dist",
		"clients",
		"lsp",
		"wait-policy",
		"strategies.js",
	);
	const runnerEntry = path.join(
		repoRoot,
		"dist",
		"clients",
		"dispatch",
		"runners",
		"lsp.js",
	);
	const { getStrategy } = await import(pathToFileURL(strategiesEntry).href);
	const { LSP_DIAGNOSTICS_WAIT_MS } = await import(
		pathToFileURL(runnerEntry).href
	);
	const { strategyKeyForLang } = await import(
		pathToFileURL(path.join(repoRoot, "scripts", "lib", "clean-signal.mjs"))
			.href
	);
	const ceilingMs = LSP_DIAGNOSTICS_WAIT_MS;
	// The budget is derived from the ANSWERING client's identity: getStrategy
	// keys native TS7 / effect-tsgo by launch variant off the shared
	// "typescript" server id, so a fixture label (typescript7, fsharp-script)
	// resolves to the default strategy and misjudges the row.
	const budgetFor = (serverId, launchVariant) =>
		productionBudgetMs(
			getStrategy(serverId, launchVariant)?.aggregateWaitMs,
			ceilingMs,
		);
	return {
		ceilingMs,
		// The strategy's own wait, uncapped: what the night's time is set against.
		waitForIdentity: (id, variant) => getStrategy(id, variant)?.aggregateWaitMs,
		budgetForIdentity: budgetFor,
		budgetsFor: (fx) => {
			const primaryId =
				fx.serverId ?? fx.expectServerId ?? strategyKeyForLang(fx.lang);
			return {
				primaryMs: budgetFor(primaryId),
				auxiliaries: (fx.auxiliaryServerIds ?? []).map((id) => ({
					id,
					budgetMs: budgetFor(id),
				})),
			};
		},
	};
}

const SWEEP_CEILING_TIMEOUT = Symbol("sweep-server-ceiling-timeout");

/**
 * Single unavailability classifier for `runLspBudgets` (primary warm-up and
 * auxiliary rows, #6164 F2/F8/F9). Admits known-good skip forms only:
 *   1. Managed tool(s) in `fx.tools` failed to resolve during
 *      `ensureFixtureTools` — delegated to `resolveUnavailabilityRow` so a
 *      genuine non-transient install failure returns `fail` and only
 *      declined/transient/toolchain-absent outcomes return `skip`.
 *   2. Primary row with `tools: []`, no `setup`, no `expectLaunchVariant`,
 *      and a declared `optionalHostBinary` verified absent on PATH — returns
 *      `skip`.
 * Everything else refuses (returns `null`, so warm-up emits `fail` and an
 * auxiliary check proceeds to judge the touch).
 */
function classifyBudgetUnavailability({
	fx,
	unavailableTools,
	attemptSnapshots,
	classifyDeps,
	hasHostBinary,
	fallbackSkipDetail,
	allowOptionalHostBinary = false,
}) {
	const toolList = fx.tools ?? [];
	if (toolList.some((t) => unavailableTools.has(t))) {
		return resolveUnavailabilityRow(
			toolList,
			unavailableTools,
			attemptSnapshots,
			classifyDeps,
			fallbackSkipDetail,
		);
	}
	if (
		allowOptionalHostBinary &&
		toolList.length === 0 &&
		!fx.setup &&
		!fx.expectLaunchVariant &&
		typeof fx.optionalHostBinary === "string" &&
		fx.optionalHostBinary.length > 0 &&
		!hasHostBinary(fx.optionalHostBinary)
	) {
		return {
			row: "skip",
			detail: `${fx.serverHint} unavailable (no managed install; host binary absent (${fx.optionalHostBinary}))`,
		};
	}
	return null;
}

/**
 * The languages whose late answer about a dependent file is driven (#6745):
 * servers that publish it, from the cascade layer's project.
 */
const LATE_DEPENDENT_LANGS = ["go"];

/** The budget layer's fixtures, and the dependent-file rows. */
export function lateDeliveryPopulation() {
	const dependents = CASCADE_FIXTURES.filter((f) =>
		LATE_DEPENDENT_LANGS.includes(f.lang),
	).map((cascadeFx) => {
		const base = LSP_FIXTURES.find((f) => f.lang === cascadeFx.lang);
		const cleanText = fs.readFileSync(
			path.join(repoRoot, cascadeFx.dir, cascadeFx.file),
			"utf8",
		);
		return {
			...base,
			dir: cascadeFx.dir,
			file: cascadeFx.file,
			serverHint: base.serverHint + " (dependent file, push server)",
			finding: { message: cascadeFx.expectFindings },
			kit: { cleanText },
			dirtyText: cleanText.replace(cascadeFx.edit.from, cascadeFx.edit.to),
			dependent: cascadeFx.neighbours[0],
		};
	});
	return [...productionBudgetPopulation(), ...dependents];
}

/** Servers driven at once; attempts of one server stay in order. */
const LATE_DELIVERY_PARALLEL = 2;

/**
 * Late-delivery layer (#6475, #6171 R4): for each server, a real pi session
 * edits the seeded file and the row judges what the agent reads when the answer
 * is late (`scripts/lib/drive-late-delivery.mjs`). A fixture whose answer was
 * in the write's own result after both attempts is `inline`, never a pass. The
 * rows come from the budget layer's population and the handshake census.
 */
export async function runLspLateDelivery({
	langs = [],
	install,
	verbose,
	minPass = null,
	parallel = LATE_DELIVERY_PARALLEL,
	timesOut = null,
	deps,
} = {}) {
	let initLSPConfig = deps?.initLSPConfig;
	let ensureTool = deps?.ensureTool;
	let getInstallAttempt = deps?.getInstallAttempt;
	if (!deps) {
		const lspEntry = path.join(repoRoot, "dist", "clients", "lsp", "index.js");
		if (!fs.existsSync(lspEntry)) {
			console.error(
				`dist build missing: ${lspEntry}\nRun \`npm run build:dist\` first.`,
			);
			usageExit();
		}
		await loadCommandPathModule();
		await adoptFixtureProjectTrust({ repoRoot });
		({ initLSPConfig } = await import(
			pathToFileURL(path.join(repoRoot, "dist", "clients", "lsp", "config.js"))
				.href
		));
		({ ensureTool, getInstallAttempt } = await import(
			pathToFileURL(
				path.join(repoRoot, "dist", "clients", "installer", "index.js"),
			).href
		));
	}
	const population = deps?.population ?? lateDeliveryPopulation();
	const selected = population.filter(
		(f) => !langs.length || langs.includes(f.lang),
	);
	if (selected.length === 0) {
		console.error(`No late-delivery fixture matched: ${langs.join(", ")}`);
		return 1;
	}
	const census = deps?.census ?? readHandshakeCensus();
	const rows = liveRows();
	const times = [];
	// Before the pool: two fixtures may share a tool, and installs do not.
	for (const fx of selected) {
		await ensureFixtureTools(
			fx.tools ?? [],
			install
				? ensureTool
				: (toolId) => ensureTool?.(toolId, { allowInstall: false }),
			getInstallAttempt,
			(toolId, resolved) =>
				verbose &&
				console.error(
					`[${fx.lang}] ensureTool(${toolId}) → ${resolved ?? "UNAVAILABLE"}`,
				),
		);
	}
	const drive = deps?.driveLateDelivery ?? driveLateDelivery;
	const judge = async (fx) => {
		const startedAt = Date.now();
		const push = (state, detail) => {
			const tookMs = Date.now() - startedAt;
			times.push({ lang: fx.lang, state, ms: tookMs });
			rows.push({
				lang: fx.lang,
				runner: fx.serverHint,
				state,
				detail: `late-delivery: ${detail}`,
				diags: 0,
				tookMs,
			});
		};
		// `told`: the words production prints, where `message` is a rule code.
		const wanted = fx.finding?.told ?? fx.finding?.message ?? fx.finding?.code;
		// First: a server with no diagnostics never has a `pass` row either.
		if (fx.noDiagnostics || !wanted) {
			push("no-diagnostics", "no seeded finding to deliver");
			return;
		}
		if (census[fx.lang]?.state !== "pass") {
			push("skip", "unavailable (handshake did not complete)");
			return;
		}
		let setupFailed;
		try {
			const result = await drive({
				repoRoot,
				dirtyText:
					fx.dirtyText ??
					fs.readFileSync(path.join(repoRoot, fx.dir, fx.file), "utf8"),
				cleanText: fx.kit?.cleanText,
				wanted,
				severity: fx.finding?.severity,
				code: fx.finding?.code,
				auxiliaryServerId: fx.auxiliaryServerIds?.[0],
				flags: fx.lateFlags,
				dependent: fx.dependent,
				prepare: async () => {
					const made = await (
						deps?.bootstrapFixtureWorkspace ?? bootstrapFixtureWorkspace
					)(fx, {
						initLSPConfig,
						repoRoot,
						tmpPrefix: "pi-lens-smoke-late-",
					});
					if (fx.setup) {
						const setup = runFixtureSetup(fx.setup, made.workspace, verbose);
						if (!setup.ok) {
							setupFailed = setup.detail;
							await made.cleanup?.();
							throw new Error(setup.detail);
						}
					}
					return {
						workspace: made.workspace,
						file: made.absFile,
						cleanup: made.cleanup,
					};
				},
			});
			push(result.state, result.detail);
			if (result.state !== "fail") return;
			for (const attempt of result.attempts) {
				const read = (attempt.record.messages ?? []).map((m) => [
					m.role,
					m.tool ?? m.customType ?? "",
					String(m.text).slice(0, 600),
				]);
				console.log(
					`LSP_LATE_DELIVERY ${fx.lang} ${attempt.mode} ${JSON.stringify(read)}`,
				);
				for (const error of attempt.record.errors ?? [])
					console.log(
						`LSP_LATE_DELIVERY ${fx.lang} ${attempt.mode} extension error: ${error}`,
					);
			}
		} catch (err) {
			if (setupFailed !== undefined) push("setup-failed", setupFailed);
			else push("fail", `driver error: ${err?.message ?? err}`);
		}
	};
	const queue = tracked(selected);
	await Promise.all(
		Array.from({ length: parallel || 1 }, async () => {
			for (const fx of queue) await judge(fx);
		}),
	);
	const failures = report(
		rows,
		"LSP late delivery (what the agent reads when the answer is late)",
		{ failOnSkipOnly: true, expected: asked(langs, selected, population) },
	);
	if (timesOut)
		fs.writeFileSync(timesOut, `${JSON.stringify(times, null, 2)}\n`);
	const floorBreach = passFloorBreach(rows, minPass);
	if (floorBreach) console.error(floorBreach);
	return failures + (floorBreach ? 1 : 0);
}

/** The handshake layer's verdicts, from `PI_LENS_HOME`; none admits no row. */
function readHandshakeCensus() {
	const home = process.env.PI_LENS_HOME;
	if (!home) return {};
	try {
		return JSON.parse(
			fs.readFileSync(path.join(home, "lsp-handshake-census.json"), "utf8"),
		);
	} catch {
		return {};
	}
}

/**
 * Production-budget layer (#6163): for each fixture, warm the server under
 * the generous handshake budgets, then judge it at production budgets —
 * (a) a warm clean edit (budget burn when the wall time equals the budget),
 * (b) a seeded finding on the edit path, the `mode=full` sweep and turn end
 * (a lost path is reported), (c) an auxiliary seeded finding in ONE touch
 * within the auxiliary budget. Budgets come from the built wait policy and
 * dispatch ceilings (`loadProductionBudgets`), never a copy here. The
 * nightly step gates (no continue-on-error): a fail row reds the night,
 * except the declared known-red baseline (`LSP_BUDGET_KNOWN_RED`, #6161/
 * #6162), whose stale pass reds as stale.
 */
export async function runLspBudgets({
	langs = [],
	install,
	verbose,
	deps,
} = {}) {
	await loadCommandPathModule();
	const hasHostBinary =
		deps?.hasHostBinary ??
		((cmd) => {
			if (!commandPathModule?.findCommandOnPath) return true;
			return Boolean(commandPathModule.findCommandOnPath(cmd));
		});
	let lsp = deps?.lsp;
	let initLSPConfig = deps?.initLSPConfig;
	let createLensDiagnosticsTool = deps?.createLensDiagnosticsTool;
	let CacheManager = deps?.CacheManager;
	let ensureTool = deps?.ensureTool;
	let getInstallAttempt = deps?.getInstallAttempt;
	let drainPending = deps?.drainPendingAuxiliaryCoverage;
	// A double that names no opt-in server exempts none.
	let isOptInServer = deps?.isOptInAuxiliaryServerId ?? (() => false);
	let backlogPublished = deps?.isAuxBacklogPublished;
	let classifyDeps = deps?.classifyDeps ?? {
		toolsById: new Map(),
		toolchainPresence: {},
		pipCandidates: [],
	};
	let budgets;
	let collectSettled = deps?.collectSettledLateAnswers;
	let settleRuntime;
	let latency = deps?.latency;
	let setLspWireTap = deps?.setLspWireTap;
	let onWire;
	let onWireServerInfo;
	if (!deps) {
		const lspEntry = path.join(repoRoot, "dist", "clients", "lsp", "index.js");
		if (!fs.existsSync(lspEntry)) {
			console.error(
				`dist build missing: ${lspEntry}\nRun \`npm run build:dist\` first.`,
			);
			usageExit();
		}
		await adoptFixtureProjectTrust({ repoRoot });
		const { getLSPService } = await import(pathToFileURL(lspEntry).href);
		lsp = getLSPService();
		({ initLSPConfig } = await import(
			pathToFileURL(path.join(repoRoot, "dist", "clients", "lsp", "config.js"))
				.href
		));
		({ createLensDiagnosticsTool } = await import(
			pathToFileURL(path.join(repoRoot, "dist", "tools", "lens-diagnostics.js"))
				.href
		));
		({ CacheManager } = await import(
			pathToFileURL(path.join(repoRoot, "dist", "clients", "cache-manager.js"))
				.href
		));
		const installerEntry = path.join(
			repoRoot,
			"dist",
			"clients",
			"installer",
			"index.js",
		);
		let toolsRegistry = [];
		let pipCandidatesFn;
		({
			ensureTool,
			getInstallAttempt,
			TOOLS: toolsRegistry,
			pipCommandCandidates: pipCandidatesFn,
		} = await import(pathToFileURL(installerEntry).href));
		classifyDeps = {
			toolsById: new Map((toolsRegistry ?? []).map((t) => [t.id, t])),
			toolchainPresence: {},
			pipCandidates: pipCandidatesFn?.() ?? [],
		};
		({
			drainPendingAuxiliaryCoverage: drainPending,
			isAuxBacklogPublished: backlogPublished,
		} = await import(
			pathToFileURL(
				path.join(
					repoRoot,
					"dist",
					"clients",
					"lsp",
					"pending-aux-coverage.js",
				),
			).href
		));
		({ isOptInAuxiliaryServerId: isOptInServer } = await import(
			pathToFileURL(
				path.join(repoRoot, "dist", "clients", "dispatch", "auxiliary-lsp.js"),
			).href
		));
		budgets = await loadProductionBudgets();
		({ collectSettledLateAnswers: collectSettled } = await import(
			pathToFileURL(
				path.join(repoRoot, "dist", "clients", "late-answer-drain.js"),
			).href
		));
		const { RuntimeCoordinator } = await import(
			pathToFileURL(
				path.join(repoRoot, "dist", "clients", "runtime-coordinator.js"),
			).href
		);
		settleRuntime = new RuntimeCoordinator();
		const logger = await import(
			pathToFileURL(path.join(repoRoot, "dist", "clients", "latency-logger.js"))
				.href
		);
		const { normalizeLoggedPath, pathToUri, realpathOrResolve } = await import(
			pathToFileURL(path.join(repoRoot, "dist", "clients", "path-utils.js"))
				.href
		);
		latency = { ...logger, normalizeLoggedPath, pathToUri, realpathOrResolve };
		({ setLspWireTap } = await import(
			pathToFileURL(path.join(repoRoot, "dist", "clients", "lsp", "client.js"))
				.href
		));
	}
	const population = deps?.population ?? productionBudgetPopulation();
	const selected = population.filter(
		(f) => !langs.length || langs.includes(f.lang),
	);
	if (selected.length === 0) {
		console.error(`No production-budget fixture matched: ${langs.join(", ")}`);
		return 1;
	}
	setLspWireTap?.((client, record) => {
		onWireServerInfo?.(client, record);
		onWire?.(client, record);
	});
	const budgetSpec = deps?.budgetsFor ? null : budgets;
	const waitFor = budgetSpec?.waitForIdentity ?? deps?.waitForIdentity;
	const ceilingMs = budgetSpec?.ceilingMs ?? deps?.ceilingMs;
	const driveEdit = deps?.driveEdit ?? (await loadEditDriver(repoRoot, lsp));
	const elapsedQueue = deps?.elapsedSequence ? [...deps.elapsedSequence] : null;
	const tailElapsedQueue = deps?.dirtyTailElapsedSequence
		? [...deps.dirtyTailElapsedSequence]
		: null;
	const dirtyTailsEnabled = deps?.dirtyTails !== false;
	const tailSamples = deps?.dirtyTailSamples ?? DIRTY_TAIL_SAMPLES;
	// Counted settles remain in cell bounds; artifact I/O is outside touch time.
	let traceCollectionMs = 0;
	const budgetNow = () => Date.now() - traceCollectionMs;
	const measure = async (fn) => {
		const start = budgetNow();
		const value = await fn();
		const scripted = Boolean(elapsedQueue?.length);
		return {
			value,
			scripted,
			elapsedMs: scripted ? elapsedQueue.shift() : budgetNow() - start,
		};
	};
	// #6475: one judged cell's tries, and the one owner of which of them decides
	// and what the row says. A user makes one edit, so the first try alone is
	// judged, with its answer state and its time; later tries only say whether
	// and when an answer came.
	const cellTiming = () => {
		const tries = [];
		const listed = [];
		// The server the cell judged and its own answer, for the stored timings.
		let judgedServer;
		return {
			// `attempt`: what this one edit's answer and wire said. `afterMs`: the
			// cell's wall time up to this try's answer, settles included.
			add(measured, timing, attempt, { touched, diags, afterMs, wire }) {
				const primaryMs = measured.scripted
					? measured.elapsedMs
					: (timing.primaryMs ?? 0);
				tries.push({
					primaryMs,
					wallMs: measured.elapsedMs,
					afterMs: afterMs ?? measured.elapsedMs,
					timing,
					touched,
					diags,
					// The wire as this try left it: a retry writes over the live one.
					wire,
					confirmed: attempt.confirmed,
					arrivalMs: (serverId) => timing.auxArrivalMs?.[serverId],
					auxOutcome: (serverId) => timing.auxOutcome?.[serverId],
				});
				listed.push({
					primaryMs: timing.unreadable ? null : primaryMs,
					wholeMs: timing.wholeMs,
					auxMs: timing.auxMs,
					...attempt,
				});
			},
			// What the judged server did on that try. An unread time stays absent.
			judged(t, { serverId, auxiliary, serverVersion, launchVariant }) {
				const own = t.timing.unreadable ? undefined : t.primaryMs;
				const outcome = auxiliary
					? t.auxOutcome(serverId)
					: t.timing.unreadable
						? undefined
						: t.confirmed
							? "answered"
							: "silent";
				judgedServer = {
					serverId,
					launchVariant,
					serverVersion,
					serverMs: auxiliary ? t.arrivalMs(serverId) : own,
					outcome: outcome ?? "unreadable",
				};
			},
			// `classify` judges the first try. A later try that `answered` is named
			// on the row; after an unconfirmed first try it is its own red. An edit
			// is answered by its finding alone: a confirmed empty retry lost it.
			judge({ classify, answered = (t) => t.confirmed }) {
				const [first] = tries;
				const verdict = classify(first);
				const next = tries.findIndex((t, i) => i > 0 && answered(t));
				if (verdict.state === "pass" || next < 0) return verdict;
				const shown = tries[next].diags?.length ?? 0;
				const note = `answered on try ${next + 1} after ${tries[next].afterMs}ms${shown ? ` showing ${shown} finding(s)` : ""}`;
				return first.confirmed
					? { ...verdict, detail: `${verdict.detail}; ${note}` }
					: {
							state: "fail",
							verdict: "first-unconfirmed",
							detail: `first try got no confirmed answer in ${first.primaryMs}ms; ${note} (first-unconfirmed)`,
						};
			},
			record() {
				const [first] = tries;
				const { unreadable, wholeMs, auxMs, readiness } = first.timing;
				return {
					primaryMs: unreadable ? null : first.primaryMs,
					wholeMs,
					auxMs: auxMs ?? 0,
					unreadable: unreadable ?? null,
					readiness,
					retries: tries.length - 1,
					retryMs: tries.at(-1).afterMs - first.wallMs,
					attempts: listed,
					...judgedServer,
				};
			},
		};
	};
	const doSleep = deps?.sleep ?? sleep;
	// #6475: what the current fixture's warm-up waited for, on its warm row.
	let warmReadiness;
	let warmUpMs;
	const workspaces = heldWorkspaces();
	const rows = liveRows();
	const knownRedBaseline = deps?.budgetKnownRed ?? LSP_BUDGET_KNOWN_RED;
	// #6475: the auxiliary that owns the current fixture's finding is not
	// installed, so no seeded cell can be judged.
	let ownerMissing = null;
	const pushCell = (
		fx,
		cell,
		verdict,
		diags = 0,
		timing,
		evidence = "",
		serverVersion = null,
	) => {
		if (ownerMissing && ["edit", "sweep", "turn-end"].includes(cell)) {
			rows.push({
				lang: fx.lang,
				runner: `${fx.serverHint} [${cell}]`,
				// The auxiliary cell carries an install failure's red.
				state: "skip",
				detail: `${cell}: unavailable — ${ownerMissing.detail}`,
				diags,
			});
			return;
		}
		let judged = verdict;
		let timed = "";
		if (timing) {
			const { readiness, ...fields } = timing.record();
			const { primaryMs, wholeMs, auxMs, unreadable, retries, retryMs } =
				fields;
			if (unreadable && !cell.startsWith("auxiliary:"))
				judged = {
					state: "fail",
					verdict: "primary-unreadable",
					detail: `the primary server's answer time could not be read: ${unreadable} (primary-unreadable)`,
				};
			timed = ` primary=${unreadable ? "?" : `${primaryMs}ms`} whole=${wholeMs}ms aux=${auxMs}ms retries=${retries} retry=${retryMs}ms`;
			if (readiness) timed += ` readiness=${describeReadiness(readiness)}`;
			const { serverId, launchVariant } = fields;
			const waitMs = serverId && waitFor?.(serverId, launchVariant);
			console.log(
				`${EDIT_TIMING_PREFIX}${JSON.stringify({ fixture: fx.lang, launch: fx.serverHint, cell, serverVersion, ...fields, platform: process.platform, waitMs, ceilingMs })}`,
			);
		}
		let applied = applyBudgetBaseline(
			judged,
			knownRedBaseline[`${fx.serverHint}|${cell}`],
		);
		let timedRow;
		if (applied.state === "pass" && verdict.tookMs !== undefined) {
			const { tookMs, budgetMs } = verdict;
			const latency = judgeLatency({ tookMs, budgetMs });
			timedRow = { phase: cell, tookMs, budgetMs };
			if (latency.state !== "pass")
				applied = {
					state: latency.state,
					verdict: latency.state === "late" ? "late" : "late-refused",
					detail: `${latency.detail}; ${applied.detail}`,
				};
		}
		rows.push({
			lang: fx.lang,
			runner: `${fx.serverHint} [${cell}]`,
			state: applied.state,
			detail: `${cell}: ${applied.verdict} — ${applied.detail}${timed}${
				cell === "warm-clean" && warmReadiness
					? ` warm-up-readiness=${describeReadiness(warmReadiness)}`
					: ""
			}${cell === "edit" ? ` warm-up=${warmUpMs}ms` : ""}${evidence}`,
			...timedRow,
			diags,
		});
	};
	for (const fx of tracked(selected)) {
		const { unavailableTools, attemptSnapshots } = await ensureFixtureTools(
			fx.tools ?? [],
			deps && !install
				? ensureTool
				: install
					? ensureTool
					: (toolId) => ensureTool?.(toolId, { allowInstall: false }),
			getInstallAttempt,
			(toolId, resolved) =>
				verbose &&
				console.error(
					`[${fx.lang}] ensureTool(${toolId}) → ${resolved ?? "UNAVAILABLE"}`,
				),
		);
		let workspace;
		let absFile;
		let cleanup;
		const serverInfos = new Map();
		// Never another server's serverInfo: null for a server that sent none.
		const serverInfoOf = (serverId) => {
			let info = null;
			for (const [key, value] of serverInfos)
				if (JSON.parse(key)[0] === serverId) info = value;
			return info;
		};
		const firstServerInfo = () => [...serverInfos.values()][0] ?? null;
		const infoForWireSends = (wireSends) => {
			for (const send of wireSends) {
				const found = serverInfos.get(
					JSON.stringify([send.serverId, send.root]),
				);
				if (found) return found;
			}
			return firstServerInfo();
		};
		// #6475: what a red clean row names beside its verdict, all from the
		// wire: the version last sent for the judged file, and the failed pulls
		// for it since the judged window opened.
		let judgedUris = [];
		const sentVersions = new Map();
		const pendingPulls = new Map();
		const pullFailures = [];
		// The last messages of the servers on the judged file, for a landing
		// that fails only on a runner (CUE).
		const wireTail = [];
		const keepWire = (client, record) => {
			const message = record?.message;
			const params = message?.params;
			const uri = params?.textDocument?.uri ?? params?.uri;
			if (uri && !judgedUris.includes(uri)) return;
			const text =
				message?.error?.message ?? params?.message ?? params?.value?.kind;
			wireTail.push({
				at: Date.now(),
				server: client.serverId,
				type: record?.type,
				method: message?.method,
				id: message?.id,
				version: params?.textDocument?.version ?? params?.version,
				diagnostics: params?.diagnostics?.length,
				...(text && { text: String(text).slice(0, 200) }),
			});
			if (wireTail.length > 40) wireTail.shift();
		};
		const openJudgedWindow = () => {
			wireTail.length = 0;
			pendingPulls.clear();
			pullFailures.length = 0;
		};
		// The client keeps an in-root spelling, or opens through the identity
		// when the caller's spelling sits outside its root.
		const documentUris = (file) =>
			[file, latency?.realpathOrResolve?.(file) ?? file].map(
				(candidate) =>
					latency?.pathToUri?.(candidate) ?? pathToFileURL(candidate).href,
			);
		const publishedVersions = new Map();
		const diagnosticKey = (serverId, d) =>
			JSON.stringify([serverId, d.range?.start?.line, d.message]);
		const wireEvidence = () => ({
			judged: [...sentVersions],
			published: new Map(publishedVersions),
			pullFailures: [...pullFailures],
		});
		const leftoverEvidence = (verdict, touched, diags, wire = wireEvidence()) =>
			VERDICTS_NAMING_LEFTOVER.has(verdict.verdict)
				? ` | ${describeLeftover({
						touched,
						diags,
						judged: wire.judged,
						versionOf: (d) => wire.published.get(diagnosticKey(d.serverId, d)),
						pullFailures: wire.pullFailures,
					})}`
				: "";
		// #6499: the judged file's full texts, per server, in the order sent.
		const sentTexts = [];
		// Who published a finding for the judged file, in the order received.
		const findingPublishers = [];
		// #6475: the latest edit's primary wire, in ms from its write: when the
		// primary was sent the text and what it published, at which versions. A
		// publication during the settle before the next edit is still this one's.
		let editWire;
		const recordEditWire = (client, record) => {
			if (!editWire || driveEdit.auxiliaryIds?.has(client.serverId)) return;
			const { method, params } = record?.message ?? {};
			const ms = Date.now() - editWire.startedAt;
			const sent = params?.textDocument;
			if (
				(method === "textDocument/didOpen" ||
					method === "textDocument/didChange") &&
				judgedUris.includes(sent?.uri)
			)
				editWire.sent ??= { ms, version: sent.version ?? null };
			if (
				method === "textDocument/publishDiagnostics" &&
				judgedUris.includes(params?.uri) &&
				editWire.published.length < 4
			)
				editWire.published.push({ ms, version: params.version ?? null });
		};
		onWireServerInfo = (client, record) => {
			recordEditWire(client, record);
			keepWire(client, record);
			const message = record?.message;
			const doc = message?.params?.textDocument;
			const key = JSON.stringify([client.serverId, client.root, message?.id]);
			if (record?.type?.startsWith("send-") && judgedUris.includes(doc?.uri)) {
				if (typeof doc.version === "number")
					sentVersions.set(client.serverId, doc.version);
				if (message.method === "textDocument/diagnostic")
					pendingPulls.set(key, message.method);
				const change = message.params.contentChanges?.[0];
				// Only content sends: save and close sit between the two opens of a
				// double send. A ranged change is no full text, but it separates.
				if (
					message.method === "textDocument/didOpen" ||
					message.method === "textDocument/didChange"
				)
					sentTexts.push({
						server: client.serverId,
						text: doc.text ?? (change?.range ? undefined : change?.text),
					});
			}
			if (record?.type === "receive-response" && pendingPulls.has(key)) {
				if (message.error)
					pullFailures.push({
						server: client.serverId,
						method: pendingPulls.get(key),
						...message.error,
					});
				pendingPulls.delete(key);
			}
			if (message?.method === "textDocument/publishDiagnostics") {
				const { uri, version, diagnostics } = message.params ?? {};
				if (judgedUris.includes(uri) && diagnostics?.length > 0)
					findingPublishers.push(client.serverId);
				if (judgedUris.includes(uri))
					for (const d of diagnostics ?? [])
						publishedVersions.set(diagnosticKey(client.serverId, d), version);
			}
			const info = record?.message?.result?.serverInfo;
			if (record?.type !== "receive-response" || !info) return;
			serverInfos.set(JSON.stringify([client.serverId, client.root]), {
				name: typeof info.name === "string" ? info.name : null,
				version: typeof info.version === "string" ? info.version : null,
			});
		};
		const isDirtyTailFixture =
			dirtyTailsEnabled && DIRTY_TAIL_LANGS.has(fx.lang);
		const tailSampleConfig = dirtyTailSampleConfig(tailSamples);
		let dirtyTailEmitted = false;
		let dirtyTailSkipReason = "not-measured";
		// The primary server, which owns every tail fixture's seeded finding.
		let tailOwnerId = null;
		let tailVariant;
		// The edit the tail sent: an owner that publishes only on change
		// (marksman) has a different latency per shape. Null if none was sent.
		let tailEditShape = null;
		const emitDirtyTail = (samples = [], incompleteReason = null) => {
			if (!isDirtyTailFixture || dirtyTailEmitted) return;
			dirtyTailEmitted = true;
			// An owner that sends no serverInfo is named by its pi-lens server id.
			const info = serverInfoOf(tailOwnerId);
			const row = classifyDirtyTailRow({
				fixture: fx.lang,
				launch: fx.serverHint,
				serverName: info?.name ?? tailOwnerId,
				serverVersion: info?.version ?? null,
				loadMode: DIRTY_TAIL_LOAD_MODE,
				sampleConfig: tailSampleConfig,
				expectedN: tailSamples,
				samples,
				incompleteReason,
				editShape: tailEditShape,
			});
			console.log(
				`LSP_DIRTY_TAIL ${JSON.stringify({ ...row, serverId: tailOwnerId, launchVariant: tailVariant, platform: process.platform, waitMs: tailOwnerId ? waitFor?.(tailOwnerId, tailVariant) : undefined, ceilingMs })}`,
			);
		};
		try {
			({ workspace, absFile, cleanup } = await (
				deps?.bootstrapFixtureWorkspace ?? bootstrapFixtureWorkspace
			)(fx, {
				initLSPConfig,
				repoRoot,
				tmpPrefix: "pi-lens-smoke-budgets-",
				resolvedTools: undefined,
			}));
			judgedUris = documentUris(absFile);
			// #6475: a helper is an auxiliary the fixture does not test. Its own
			// auxiliary is its subject, and a silent subject is not confirmed.
			const helperIds = new Set(
				[...(driveEdit.auxiliaryIds ?? [])].filter(
					(id) => !fx.auxiliaryServerIds?.includes(id),
				),
			);
			const wireAttempt = (touched) => ({
				confirmed: primaryConfirmed(touched, helperIds),
				sent: editWire?.sent ?? null,
				published: editWire?.published ?? [],
			});
			// Measurement only: sources distinguish sequential touches even when
			// another writer appends a late row inside this touch's sink window.
			let touchNumber = 0;
			// Set for the judged touches whose times a cell sums.
			let tracedCell = null;
			// Fixture-local counters: one document and the clients acquired by its
			// bounded touch sequence. These are wire ordinals, not evidence ids.
			const wireOrdinals = new Map();
			// Unjudged: the warm-up and the landing give a cold server generous
			// waits, which no edit does. The file is written first (#6469: a
			// buffer the disk does not hold gets a drift resync).
			// #6475: an identical rewrite reaches no server, so a judged edit
			// sends bytes the servers do not hold, not the landed clean text and
			// not an earlier judged edit's. Added newlines keep a clean text clean;
			// a fixture whose server republishes only for a moved finding gets
			// them above its seeded text.
			let heldText;
			const judgedTexts = new Set([fx.kit?.cleanText]);
			const newBytes = (base) => {
				let text = base;
				for (let n = 1; text === heldText || judgedTexts.has(text); n++)
					text =
						fx.dirtyTailShiftsFinding && base === dirtyText
							? "\n".repeat(n) + base
							: base + "\n".repeat(n);
				judgedTexts.add(text);
				heldText = text;
				return text;
			};
			const warmUp = (file, content) => (source) => {
				heldText = content;
				fs.writeFileSync(file, content);
				return lsp.touchFile(file, content, {
					...warmOptions,
					saved: true,
					...(source && { source }),
				});
			};
			// Judged: the production edit (#6475). `judgedOptions` is what the
			// runner's touch was sent, for reading its answer.
			let judgedOptions;
			let lastTiming;
			const editing =
				(file, content, { primaryOnly = false } = {}) =>
				async (source) => {
					editWire = { startedAt: Date.now(), sent: null, published: [] };
					const driven = await driveEdit(file, content, {
						cwd: workspace,
						auxiliaryServerIds: fx.auxiliaryServerIds,
						primaryOnly,
						traceSource: source,
					});
					judgedOptions = driven.options;
					lastTiming = driven.timing;
					return driven.touched;
				};
			const touch = async (file, send) => {
				if (!TOUCH_TRACE_LANGS.has(fx.lang)) return send();
				const collectionStarted = Date.now();
				const source = `smoke-lsp-budgets:${fx.lang}:${++touchNumber}`;
				const subject = {
					pid: process.pid,
					filePath: latency?.normalizeLoggedPath(file) ?? file,
					source,
				};
				const wireSends = [];
				let wireTruncated = false;
				const fileUris = documentUris(file);
				let collectionFailed = false;
				const rows = latency && latencyRows(latency);
				let mark;
				try {
					mark = await rows?.mark();
				} catch {
					collectionFailed = true;
				}
				traceCollectionMs += Date.now() - collectionStarted;
				onWire = (client, record) => {
					const message = record?.message;
					const doc = message?.params?.textDocument;
					if (
						record?.type !== "send-notification" ||
						![
							"textDocument/didOpen",
							"textDocument/didChange",
							"textDocument/didSave",
						].includes(message?.method) ||
						!fileUris.includes(doc?.uri)
					)
						return;
					const key = JSON.stringify([client.serverId, client.root, doc.uri]);
					const wireOrdinal = (wireOrdinals.get(key) ?? 0) + 1;
					wireOrdinals.set(key, wireOrdinal);
					if (wireSends.length >= 128) {
						wireTruncated = true;
						return;
					}
					wireSends.push({
						serverId: client.serverId,
						root: client.root,
						uri: doc.uri,
						method: message.method,
						version: doc.version ?? null,
						wireOrdinal,
						ordinalKind: "wire",
					});
				};
				let result;
				const touchStarted = Date.now();
				try {
					result = await send(source);
				} finally {
					const touchMs = Date.now() - touchStarted;
					onWire = undefined;
					const collectionStarted = Date.now();
					let own = [];
					try {
						own = (mark ? await rows.since(mark, file) : []).filter(
							(entry) =>
								entry.type === "phase" &&
								entry.phase === "lsp_touch_file" &&
								entry.metadata?.source === subject.source,
						);
					} catch {
						collectionFailed = true;
					}
					const info = infoForWireSends(wireSends);
					const row = classifyTouchTraceRow({
						fixture: fx.lang,
						launch: fx.serverHint,
						serverName: info?.name ?? null,
						serverVersion: info?.version ?? null,
						loadMode: DIRTY_TAIL_LOAD_MODE,
						sampleConfig: TOUCH_TRACE_SAMPLE_CONFIG,
						subject,
						wireSends,
						wireTruncated,
						metadata: own.length === 1 ? (own[0].metadata ?? null) : null,
						ownCount: own.length,
					});
					if (collectionFailed) {
						row.evidence = "inconclusive";
						row.inconclusiveReason = "trace-collection-failed";
						row.stage = null;
					}
					console.log(
						`LSP_PRODUCTION_TRACE ${JSON.stringify({ ...row, cell: tracedCell, touchMs })}`,
					);
					traceCollectionMs += Date.now() - collectionStarted;
				}
				return result;
			};
			if (fx.setup) {
				const setupResult = runFixtureSetup(fx.setup, workspace, verbose);
				if (!setupResult.ok) {
					if (isDirtyTailFixture) dirtyTailSkipReason = "setup-failed";
					rows.push({
						lang: fx.lang,
						runner: fx.serverHint,
						state: "setup-failed",
						detail: setupResult.detail,
						diags: 0,
					});
					continue;
				}
			}
			if (!lsp.supportsLSP(absFile)) {
				if (isDirtyTailFixture) dirtyTailSkipReason = "no-lsp-server";
				rows.push({
					lang: fx.lang,
					runner: fx.serverHint,
					state: "skip",
					detail: "no LSP server registered for this file",
					diags: 0,
				});
				continue;
			}
			let spec = deps?.budgetsFor?.(fx) ?? budgetSpec.budgetsFor(fx);
			const auxList =
				spec.auxiliaries ??
				(spec.auxiliaryMs != null
					? (fx.auxiliaryServerIds ?? []).map((id) => ({
							id,
							budgetMs: spec.auxiliaryMs,
						}))
					: []);
			const useAux = (fx.auxiliaryServerIds?.length ?? 0) > 0;
			const warmOptions = {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: useAux ? "with-auxiliary" : "primary",
				...(useAux ? { auxiliaryServerIds: fx.auxiliaryServerIds } : {}),
				maxClientWaitMs: LSP_CLIENT_WAIT_MS,
				maxDiagnosticsWaitMs: LSP_DIAGNOSTICS_WAIT_MS,
				source: "smoke-lsp-budgets",
			};
			const dirtyText = fs.readFileSync(absFile, "utf8");
			// Lines the harness put above the seeded text in `text`.
			const shiftOf = (text) =>
				text?.endsWith(dirtyText) ? text.length - dirtyText.length : 0;
			const seededIn = (diags, text = heldText) =>
				seededDiagnosticFound(diags, fx, { lineShift: shiftOf(text) });
			// Per-server total ceiling (run 49394921505): wall time since this
			// fixture started, plus the settle sleeps counted nominally (a
			// conservative overstatement when the real sleep already elapsed).
			// No judged cell starts once it is spent; each records
			// server-ceiling instead of spending more of the step.
			const landingCeilingMs = deps?.landingCeilingMs ?? LANDING_CEILING_MS;
			const serverCeilingMs = deps?.serverCeilingMs ?? SERVER_TOTAL_CEILING_MS;
			let serverStartedAt = Date.now();
			let countedSettleMs = 0;
			const countedSleep = async (ms) => {
				countedSettleMs += ms;
				await doSleep(ms);
			};
			const serverWallMs = () => Date.now() - serverStartedAt + countedSettleMs;
			const serverExhausted = () => serverWallMs() >= serverCeilingMs;
			const pushCeiling = (cell, started = false) =>
				pushCell(
					fx,
					cell,
					classifyServerCeiling({
						cell,
						started,
						elapsedMs: serverWallMs(),
						ceilingMs: serverCeilingMs,
					}),
				);
			ownerMissing = fx.auxiliaryServerIds?.includes(fx.finding?.server)
				? classifyBudgetUnavailability({
						fx,
						unavailableTools,
						attemptSnapshots,
						classifyDeps,
						hasHostBinary,
						fallbackSkipDetail: `auxiliary ${fx.finding.server} unavailable (tool not installed; pass --install)`,
					})
				: null;
			// Warm-up (not judged): generous budgets until the seeded finding
			// appears, so a cold spawn/rule-load cannot pose as a production red.
			let warmDiags;
			const warmed = async () => {
				const touched = await touch(absFile, warmUp(absFile, dirtyText));
				warmDiags = touchAnsweredDiagnostics(touched, warmOptions, lsp);
				return Boolean(warmDiags && (fx.noDiagnostics || seededIn(warmDiags)));
			};
			let sawFinding = await warmed();
			if (fx.lspGateReadiness) {
				// #6634: such a server answers empty until its project is ready
				// (Expert builds its engine for 34-59 s), so it gets the gate's
				// deadline. Three touches timed the cells against the build.
				if (!sawFinding)
					sawFinding = (await pollUntil(warmed, fx.lspGateReadiness)).ok;
			} else {
				for (
					let attempt = 2;
					!sawFinding && attempt <= AUX_TOUCH_ATTEMPTS;
					attempt++
				) {
					await countedSleep(AUX_RETRY_SETTLE_MS);
					sawFinding = await warmed();
				}
			}
			if (!warmDiags) {
				if (isDirtyTailFixture) dirtyTailSkipReason = "no-client-ready";
				const unavailable = classifyBudgetUnavailability({
					fx,
					unavailableTools,
					attemptSnapshots,
					classifyDeps,
					hasHostBinary,
					fallbackSkipDetail: `${fx.serverHint} unavailable (no client ready; pass --install)`,
					allowOptionalHostBinary: true,
				});
				rows.push({
					lang: fx.lang,
					runner: fx.serverHint,
					state: unavailable ? unavailable.row : "fail",
					detail: unavailable
						? unavailable.detail
						: `no client ready under generous warm-up budgets`,
					diags: 0,
				});
				continue;
			}
			if (fx.lspGateReadiness && !sawFinding) {
				rows.push({
					lang: fx.lang,
					runner: `${fx.serverHint} [warm-up]`,
					state: "fail",
					detail: `warm-up: warm-up never saw the finding in ${serverWallMs()}ms (deadline ${fx.lspGateReadiness.deadlineMs}ms); no cell was timed`,
					diags: warmDiags.length,
				});
				continue;
			}
			// #6475: a server that reports no diagnostics has no seeded finding to
			// time. A finding from it makes the declaration stale.
			if (fx.noDiagnostics) {
				const fault = await silentServerFault(lsp, absFile, warmDiags, doSleep);
				for (const cell of [
					...(fx.kit?.cleanText ? ["warm-clean"] : []),
					"edit",
					"sweep",
					"turn-end",
				]) {
					rows.push({
						lang: fx.lang,
						runner: `${fx.serverHint} [${cell}]`,
						state: fault ? "fail" : "no-diagnostics",
						detail: `${cell}: ${fault ?? fx.noDiagnostics}`,
						diags: warmDiags.length,
					});
				}
				continue;
			}
			// #6475: the judged edit waits for every auxiliary the flags allow, so
			// the warm-up starts them all, not only the fixture's own.
			warmReadiness = undefined;
			const editAux = driveEdit.auxiliariesFor?.(absFile, {
				auxiliaryServerIds: fx.auxiliaryServerIds,
			});
			if (editAux?.length) {
				const source = "smoke-lsp-budgets-aux-warm";
				({ readiness: warmReadiness } = await driveEdit.warmAuxiliaries(
					absFile,
					source,
					editAux,
					() =>
						lsp.touchFile(absFile, dirtyText, {
							...warmOptions,
							clientScope: "with-auxiliary",
							auxiliaryServerIds: editAux,
							saved: true,
							source,
						}),
				));
			}
			// Derive the primary budget from the client that ANSWERED the
			// warm-up (its live server id + launch variant, the same inputs
			// touchFile uses), not the fixture label. A declared
			// expectLaunchVariant that the answering client violates is a
			// fail row here too, not only in the clean gate.
			let primaryVariant;
			if (budgetSpec?.budgetForIdentity) {
				const { id: liveId, variant: liveVariant } = await answeringClient(
					lsp,
					absFile,
				);
				primaryVariant = liveVariant;
				if (liveId) {
					spec = {
						...spec,
						primaryMs: budgetSpec.budgetForIdentity(liveId, liveVariant),
					};
				}
				if (fx.expectLaunchVariant && lsp.getCapabilitySnapshots) {
					const mismatch = launchVariantMismatch(
						fx.expectLaunchVariant,
						await lsp.getCapabilitySnapshots(absFile),
					);
					if (mismatch) {
						rows.push({
							lang: fx.lang,
							runner: fx.serverHint,
							state: "fail",
							detail: mismatch,
							diags: 0,
						});
						continue;
					}
				}
			}
			// The ceiling times measurement: a warm-up installs and cold-starts
			// the server (gopls took about 55 s of 90, run 51373132456), so it
			// is bounded on its own, by the same ceiling or its longer readiness
			// deadline.
			warmUpMs = serverWallMs();
			const warmUpBoundMs = Math.max(
				serverCeilingMs,
				fx.lspGateReadiness?.deadlineMs ?? 0,
			);
			if (warmUpMs > warmUpBoundMs) {
				rows.push({
					lang: fx.lang,
					runner: `${fx.serverHint} [warm-up]`,
					state: "fail",
					detail: `warm-up: took ${warmUpMs}ms, over its ${warmUpBoundMs}ms bound`,
					diags: 0,
				});
			}
			serverStartedAt = Date.now();
			countedSettleMs = 0;
			// The primary's version, for a cell's row.
			const primaryId =
				(await lsp.getWarmClientForFile?.(absFile))?.info?.id ?? null;
			const primaryVersion = () => serverInfoOf(primaryId)?.version ?? null;
			const helperNote = (touched) => {
				const ids = unconfirmedHelpers(touched, helperIds);
				return ids.length ? ` helper-unconfirmed=${ids.join("+")}` : "";
			};
			// The judged edit of one cell: repeat it, with new bytes, until
			// `settled` or until its wall time (touches plus counted settles,
			// run 49394921505) reaches the budget plus one settle. `timing` holds
			// every try; its `judge` decides on the first.
			const judgedEdit = async (base, settled) => {
				const timing = cellTiming();
				const cellCeilingMs = spec.primaryMs + AUX_RETRY_SETTLE_MS;
				let wallMs = 0;
				for (;;) {
					const text = newBytes(base);
					const judged = await measure(() =>
						touch(absFile, editing(absFile, text)),
					);
					wallMs += judged.elapsedMs;
					const touched = judged.value;
					const diags = touchAnsweredDiagnostics(touched, judgedOptions, lsp);
					timing.add(judged, lastTiming, wireAttempt(touched), {
						touched,
						diags,
						afterMs: wallMs,
						wire: wireEvidence(),
					});
					const last = { timing, diags };
					if (settled(touched, diags) || wallMs >= cellCeilingMs) return last;
					const settleFrom = budgetNow();
					await countedSleep(AUX_RETRY_SETTLE_MS);
					// The elapsed settle; a sleep double returns early.
					wallMs += Math.max(AUX_RETRY_SETTLE_MS, budgetNow() - settleFrom);
					if (wallMs >= cellCeilingMs) return last;
				}
			};
			// (a) Warm clean edit at production budget. The judged touch is
			// clean→clean (#6161): a dirty→clean transition may publish the
			// empty set and end the wait early, which would hide the burn a
			// silent server charges on every clean edit. So first land the
			// clean text (warm-up, unjudged), then judge a byte-changing
			// clean→clean touch.
			if (fx.kit?.cleanText && serverExhausted()) {
				pushCeiling("warm-clean");
			} else if (fx.kit?.cleanText) {
				// HARNESS (#6164 triage): land the clean text under the generous
				// warm-up budgets until it reads confirmed clean. One production
				// touch left the seeded dirty answer attached on pyright (explicit
				// command), fsautocomplete and jedi, and the judged touch then
				// reported that stale finding as `unexpected-findings` — the
				// clean text itself is clean (the clean-gate's confirmedClean /
				// fixToClean phases pass it on the same servers). The poll has
				// a wall-clock ceiling (run 49394921505): a landing that never
				// reads confirmed clean records landing-unconfirmed and the
				// judged touch is not spent on a text that never landed.
				await countedSleep(AUX_RETRY_SETTLE_MS);
				let landedClean = false;
				let landingWallMs = 0;
				let landingAttempts = 0;
				let lastLanding;
				openJudgedWindow();
				// The ceiling is the landing poll's only bound (run 49412838944:
				// rust stopped after 3 touches over 3595 ms against a printed
				// 20000 ms ceiling — the warm-up attempt cap was binding, so the
				// printed ceiling was not the bound that stopped the poll). Each
				// iteration counts its touch and its settle toward the ceiling.
				for (;;) {
					landingAttempts += 1;
					const touchStartedAt = budgetNow();
					const landed = await touch(
						absFile,
						warmUp(absFile, fx.kit.cleanText),
					);
					landingWallMs += budgetNow() - touchStartedAt;
					const landedDiags = touchAnsweredDiagnostics(
						landed,
						warmOptions,
						lsp,
					);
					lastLanding = { touched: landed, diags: landedDiags };
					if (
						landed?.confirmation === "confirmed" &&
						landedDiags !== undefined &&
						landedDiags.length === 0
					) {
						landedClean = true;
						break;
					}
					if (landingWallMs >= landingCeilingMs) break;
					await countedSleep(AUX_RETRY_SETTLE_MS);
					landingWallMs += AUX_RETRY_SETTLE_MS;
					if (landingWallMs >= landingCeilingMs) break;
				}
				if (!landedClean) {
					console.log(
						`LSP_LANDING_WIRE ${fx.lang} ${JSON.stringify(wireTail)}`,
					);
					const verdict = classifyLandingUnconfirmed({
						elapsedMs: landingWallMs,
						ceilingMs: landingCeilingMs,
						attempts: landingAttempts,
						diags: lastLanding.diags,
					});
					const { touched, diags } = lastLanding;
					pushCell(
						fx,
						"warm-clean",
						verdict,
						diags?.length ?? 0,
						undefined,
						leftoverEvidence(verdict, touched, diags),
					);
				} else {
					await countedSleep(AUX_RETRY_SETTLE_MS);
					// HARNESS (#6164 triage): a pull server can answer a judged touch
					// instantly and unconfirmed (rust: 23-33 ms), and a stale dirty
					// publish can survive the landing (run 49412838944). Both get
					// another edit inside the same wall bound; a clean text that is
					// genuinely dirty exhausts it and reports unexpected-findings.
					// An unconfirmed helper alone does not (#6475).
					tracedCell = "warm-clean";
					openJudgedWindow();
					const answeredClean = (answer, found) =>
						primaryConfirmed(answer, helperIds) && (found?.length ?? 0) === 0;
					const { timing } = await judgedEdit(fx.kit.cleanText, answeredClean);
					let judgedTry;
					let own;
					const verdict = timing.judge({
						classify: (first) => {
							judgedTry = first;
							// A fixture that tests an auxiliary is judged on that server's
							// answer, not on the primary's wait (typos under marksman).
							own = auxList.find(
								(aux) =>
									aux.id === fx.finding?.server &&
									first.arrivalMs(aux.id) !== undefined,
							);
							timing.judged(first, {
								serverId: own?.id ?? primaryId,
								auxiliary: Boolean(own),
								serverVersion:
									serverInfoOf(own?.id ?? primaryId)?.version ?? null,
								launchVariant: own ? undefined : primaryVariant,
							});
							return classifyWarmClean({
								elapsedMs: own ? first.arrivalMs(own.id) : first.primaryMs,
								budgetMs: own ? own.budgetMs : spec.primaryMs,
								confirmed: first.confirmed,
								diagCount: first.diags?.length ?? 0,
							});
						},
					});
					const { touched, diags, wire } = judgedTry;
					tracedCell = null;
					pushCell(
						fx,
						"warm-clean",
						verdict,
						diags?.length ?? 0,
						timing,
						`${own ? ` own=${own.id}` : ""}${helperNote(touched)}${leftoverEvidence(verdict, touched, diags, wire)}`,
						primaryVersion(),
					);
				}
			}
			// (b) Seeded finding: edit path at production budget. Same retry
			// rule as warm-clean: only while the primary has not confirmed. A
			// confirmed empty answer for dirty text is a real lost-path.
			let editDiags;
			let editFound = false;
			let editTry = 1;
			if (serverExhausted()) {
				pushCeiling("edit");
			} else {
				await countedSleep(AUX_RETRY_SETTLE_MS);
				const { timing, diags } = await judgedEdit(
					dirtyText,
					(answer, found) =>
						seededIn(found) || primaryConfirmed(answer, helperIds),
				);
				// Delivery, for the turn-end cell: whatever try got it.
				editDiags = diags;
				editFound = seededIn(diags);
				editTry = timing.record().retries + 1;
				let judgedTry;
				const verdict = timing.judge({
					answered: (t) => seededIn(t.diags),
					classify: (first) => {
						judgedTry = first;
						// #6475: a finding only an auxiliary reported arrived when that
						// server answered, after the primary's time.
						const seeded = (first.diags ?? []).filter((d) => seededIn([d]));
						const arrived = seeded.every((d) =>
							driveEdit.auxiliaryIds?.has(d.serverId),
						)
							? seeded.find((d) => first.arrivalMs(d.serverId))?.serverId
							: undefined;
						timing.judged(first, {
							serverId: arrived ?? primaryId,
							auxiliary: Boolean(arrived),
							serverVersion:
								serverInfoOf(arrived ?? primaryId)?.version ?? null,
							launchVariant: arrived ? undefined : primaryVariant,
						});
						return {
							...classifySeededPath({
								pathCell: "edit",
								found: seededIn(first.diags),
								elapsedMs: arrived ? first.arrivalMs(arrived) : first.primaryMs,
								budgetMs: spec.primaryMs,
								from: arrived,
							}),
							tookMs: first.wallMs,
							budgetMs: spec.primaryMs,
						};
					},
				});
				pushCell(
					fx,
					"edit",
					verdict,
					judgedTry.diags?.length ?? 0,
					timing,
					helperNote(judgedTry.touched),
					primaryVersion(),
				);
			}
			// (b) Seeded finding: mode=full sweep. The sweep has no internal
			// timeout, so it races the remaining per-server ceiling, applied
			// with a real timer (never the injected test sleep); losing the
			// race records server-ceiling for this cell.
			const sweepTool = createLensDiagnosticsTool(
				new CacheManager(false),
				() => workspace,
			);
			let sweep = null;
			let sweepTimedOut = false;
			if (serverExhausted()) {
				pushCeiling("sweep");
				sweepTimedOut = true;
			} else {
				const remainingMs = Math.max(1, serverCeilingMs - serverWallMs());
				let sweepTimer;
				try {
					sweep = await measure(() =>
						Promise.race([
							sweepTool.execute(
								`smoke-lsp-budgets-${fx.lang}`,
								{
									mode: "full",
									refreshRunners: "cheap",
									paths: [absFile],
									// The default lists helper findings as counts per rule;
									// this row looks for the planted one by line.
									auxiliary: "full",
								},
								undefined,
								null,
								{ cwd: workspace },
							),
							new Promise((_, reject) => {
								sweepTimer = setTimeout(
									() => reject(SWEEP_CEILING_TIMEOUT),
									remainingMs,
								);
							}),
						]),
					);
				} catch (err) {
					if (err === SWEEP_CEILING_TIMEOUT) {
						sweepTimedOut = true;
					} else {
						throw err;
					}
				} finally {
					clearTimeout(sweepTimer);
				}
				if (sweepTimedOut) pushCeiling("sweep", true);
			}
			// #6475: the sweep never asks an opt-in server, so its finding is not
			// the sweep's to return (#6537 may show one stored by the edit cell).
			const unasked = fx.finding?.server;
			if (!sweepTimedOut && unasked && isOptInServer(unasked)) {
				rows.push({
					lang: fx.lang,
					runner: `${fx.serverHint} [sweep]`,
					state: "no-diagnostics",
					detail: `sweep: exempt — ${unasked} is opt-in and mode=full does not ask it`,
					diags: 0,
				});
			} else if (!sweepTimedOut) {
				const sDetails = sweep.value?.details ?? {};
				const sweepText = String(sweep.value?.content?.[0]?.text ?? "");
				const sweepFound = sweepTextHasFinding(sweepText, fx, {
					lineShift: shiftOf(heldText),
				});
				pushCell(
					fx,
					"sweep",
					{
						...classifySeededPath({
							pathCell: "sweep",
							found: sweepFound,
							elapsedMs: sweep.elapsedMs,
							budgetMs: spec.primaryMs,
							// #6475: the answer's own word that it is incomplete, for
							// the file or for the finding's own auxiliary lane.
							unconfirmed:
								sDetails.lspFilesUnconfirmed > 0 ||
								Boolean(
									sDetails.unconfirmedLspServerIds?.includes(
										fx.finding?.server,
									),
								),
						}),
						tookMs: sweep.elapsedMs,
						budgetMs: spec.primaryMs,
					},
					Number(sDetails.lspPrimaryDiagnosticsCount ?? 0),
				);
			}
			// (b) Turn end: inline, or pending coverage drained and read back
			// through the read-only cache seam production turn-end uses — a
			// fresh publish for the drained (server, file) pair past its mark
			// with no outstanding backlog. No second touch: a new scan's
			// finding is not evidence the drained entry was collectable.
			let pendingCollected = false;
			let settleNote = "";
			let collectionStarted = false;
			// Production's own wait for a late answer (`agent_before_settle`),
			// before the drain that would empty its pairs.
			if (!editFound && collectSettled && !serverExhausted()) {
				try {
					collectionStarted = true;
					const late = await collectSettled({
						cwd: workspace,
						sessionId: "smoke-lsp-budgets",
						signal: undefined,
						isCurrent: () => true,
						runtime: settleRuntime,
						cacheManager: new CacheManager(false),
						lensGuardEnabled: false,
					});
					pendingCollected = sweepTextHasFinding(late, fx, {
						lineShift: shiftOf(heldText),
						at: (line) => `${path.basename(absFile)}:${line}:`,
					});
				} catch (err) {
					settleNote = ` settle-failed=${err?.message ?? err}`;
				}
			}
			const drained = drainPending?.() ?? [];
			const drainedPairs = drained.filter((e) => e.filePath === absFile);
			if (
				!editFound &&
				!pendingCollected &&
				drainedPairs.length &&
				!serverExhausted()
			) {
				try {
					const cached = await lsp.readCachedDiagnosticsForServers?.(
						absFile,
						new Set(drainedPairs.map((p) => p.serverId)),
					);
					pendingCollected = drainedPairs.some((pair) => {
						const entry = cached?.get(pair.serverId);
						if (!entry?.diags?.length) return false;
						if (
							entry.publishedAt === undefined ||
							entry.publishedAt <= (pair.markedAtMs ?? 0)
						)
							return false;
						if (backlogPublished && !backlogPublished(pair)) return false;
						// A cached entry is one server's and names none.
						return seededIn(
							entry.diags.map((d) => ({ ...d, serverId: pair.serverId })),
						);
					});
				} catch {
					pendingCollected = false;
				}
			}
			if (!editFound && serverExhausted()) {
				pushCeiling("turn-end", collectionStarted);
			} else {
				pushCell(
					fx,
					"turn-end",
					classifyTurnEndCell({
						inlineFound: editFound,
						inlineTry: editTry,
						pendingCollected,
					}),
					editDiags?.length ?? 0,
					undefined,
					settleNote,
				);
			}
			// #6592: the full check's touch, repeated on the unchanged broken file
			// after its manifest got a new date, as a build or a checkout does.
			// The touch is judged and not the tool's text, which also prints a
			// finding an earlier check stored. Keep the fixture copy fresh: its new
			// date is what makes the server read the manifest again.
			if (fx.recheckManifest) {
				if (serverExhausted()) {
					pushCeiling("recheck");
				} else {
					const now = new Date();
					fs.utimesSync(path.join(workspace, fx.recheckManifest), now, now);
					const answers = [];
					const recheckOptions = { ...judgedOptions, saved: false };
					for (;;) {
						const answer = await lsp.touchFile(
							absFile,
							heldText,
							recheckOptions,
						);
						answers.push(
							seededIn(touchAnsweredDiagnostics(answer, recheckOptions, lsp))
								? "found"
								: answer?.inconclusive
									? "unconfirmed"
									: "empty",
						);
						if (answers.length >= RECHECK_LIMIT || serverExhausted()) break;
						if (answers.length < 2) continue;
						if (answers.at(-1) === "found") break;
						await countedSleep(AUX_RETRY_SETTLE_MS);
					}
					pushCell(fx, "recheck", classifyRecheck(answers));
				}
			}
			// (c) Auxiliary: ONE production touch, no retries. An auxiliary
			// whose tool never installed is a skip/fail by its own install
			// outcome, never a lost-path the primary's answer manufactured;
			// the judged touch carries a NEW byte revision (trailing newline,
			// seeded content unchanged) so a warm-up finding carried over by
			// content binding cannot satisfy the measured touch.
			for (const aux of auxList) {
				const unavailable = classifyBudgetUnavailability({
					fx,
					unavailableTools,
					attemptSnapshots,
					classifyDeps,
					hasHostBinary,
					fallbackSkipDetail: `auxiliary ${aux.id} unavailable (tool not installed; pass --install)`,
				});
				if (unavailable) {
					rows.push({
						lang: fx.lang,
						runner: `${fx.serverHint} [auxiliary:${aux.id}]`,
						state: unavailable.row,
						detail: `auxiliary:${aux.id}: unavailable — ${unavailable.detail}`,
						diags: 0,
					});
					continue;
				}
				if (serverExhausted()) {
					pushCeiling(`auxiliary:${aux.id}`);
					continue;
				}
				await countedSleep(AUX_RETRY_SETTLE_MS);
				const auxText = newBytes(`${dirtyText}\n`);
				const publishedBefore = findingPublishers.length;
				const sentBefore = sentTexts.filter((s) => s.server === aux.id).length;
				const auxTouch = await measure(() =>
					touch(absFile, editing(absFile, auxText)),
				);
				const auxDiags = touchAnsweredDiagnostics(
					auxTouch.value,
					judgedOptions,
					lsp,
				);
				const timing = cellTiming();
				timing.add(auxTouch, lastTiming, wireAttempt(auxTouch.value), {
					touched: auxTouch.value,
					diags: auxDiags,
				});
				const verdict = timing.judge({
					classify: (first) => {
						const arrival = first.arrivalMs(aux.id);
						timing.judged(first, {
							serverId: aux.id,
							auxiliary: true,
							serverVersion: serverInfoOf(aux.id)?.version ?? null,
						});
						return classifyAuxiliaryPublish({
							found: seededIn(first.diags),
							// This server's own answer: another auxiliary's wait is in the
							// whole edit (opengrep on fallow's row, run 51373132456). With
							// no arrival read, the whole edit, the longer time.
							elapsedMs: arrival ?? first.wallMs,
							budgetMs: aux.budgetMs,
						});
					},
				});
				const sent = sentTexts.filter((s) => s.server === aux.id);
				const resent = sent.some(
					(s, i) =>
						i >= sentBefore &&
						s.text !== undefined &&
						s.text === sent[i - 1]?.text,
				);
				// The double send explains the loss only if the server did answer.
				const published = findingPublishers
					.slice(publishedBefore)
					.includes(aux.id);
				pushCell(
					fx,
					`auxiliary:${aux.id}`,
					verdict.verdict === "lost-path" && resent && published
						? { ...verdict, verdict: "lost-path-resent" }
						: verdict,
					auxDiags?.length ?? 0,
					timing,
					helperNote(auxTouch.value),
					serverInfoOf(aux.id)?.version ?? null,
				);
			}
			if (isDirtyTailFixture) {
				const samples = [];
				let stopReason = null;
				tailOwnerId =
					(await lsp.getWarmClientForFile?.(absFile))?.info?.id ?? null;
				tailVariant = primaryVariant;
				for (let i = 0; i < tailSamples; i++) {
					if (serverExhausted()) {
						stopReason = "server-ceiling";
						break;
					}
					const content = fx.dirtyTailShiftsFinding
						? "\n".repeat(1 + (i % 2)) + dirtyText
						: dirtyText + "\n".repeat(2 + (i % 2));
					tailEditShape = content.startsWith(dirtyText)
						? "appends-after-seeded-text"
						: "shifts-seeded-text";
					const startedAt = Date.now();
					let touched;
					let error = null;
					try {
						// The owner alone (`primaryOnly`): a slower auxiliary would set
						// the touch's time, and its finding would pass for the
						// seeded one.
						touched = await editing(absFile, content, {
							primaryOnly: true,
						})();
					} catch (err) {
						error = err;
					}
					const ms = error
						? null
						: tailElapsedQueue?.length
							? tailElapsedQueue.shift()
							: Date.now() - startedAt;
					const diags = error
						? undefined
						: touchAnsweredDiagnostics(touched, judgedOptions, lsp);
					samples.push({
						ms,
						confirmed: touched?.confirmation === "confirmed",
						found: seededIn(diags, content),
						error: error ? String(error?.message ?? error) : null,
					});
					if (error) {
						stopReason = "touch-error";
						break;
					}
				}
				emitDirtyTail(samples, stopReason);
			}
		} catch (err) {
			if (isDirtyTailFixture) dirtyTailSkipReason = "fixture-error";
			rows.push({
				lang: fx.lang,
				runner: fx.serverHint,
				state: "fail",
				detail: `error: ${err?.message ?? err}`,
				diags: 0,
			});
		} finally {
			if (isDirtyTailFixture)
				emitDirtyTail([], dirtyTailSkipReason ?? "not-measured");
			onWire = undefined;
			onWireServerInfo = undefined;
			workspaces.hold(cleanup);
		}
	}
	setLspWireTap?.(undefined);
	await workspaces.release(lsp);
	return report(rows, "LSP production budgets (#6163)", {
		expected: asked(langs, selected, population),
	});
}

/**
 * LSP handshake layer — drives the real `LSPService.touchFile` (same entry the
 * lsp runner uses) per fixture, then asserts the handshake via
 * `getDiagnosticsHealth` (serverCountReady > 0). Returns the failure count.
 */
async function runLspHandshake({ langs, install, verbose, minPass = null }) {
	const lspEntry = path.join(repoRoot, "dist", "clients", "lsp", "index.js");
	if (!fs.existsSync(lspEntry)) {
		console.error(
			`dist build missing: ${lspEntry}\nRun \`npm run build:dist\` first.`,
		);
		usageExit();
	}
	const { getLSPService } = await import(pathToFileURL(lspEntry).href);
	// The nightly harness is a standalone host, not pi itself. Its copied
	// fixtures intentionally represent a trusted project so rows that exercise
	// project-local executables (custom servers and TS7's local `tsc`) measure
	// their production behavior. This goes through the same host accessor seam
	// pi uses; it does not add a pi-lens trust policy or bypass the LSP gate.
	await adoptFixtureProjectTrust({ repoRoot });
	const configEntry = path.join(
		repoRoot,
		"dist",
		"clients",
		"lsp",
		"config.js",
	);
	const { initLSPConfig } = await import(pathToFileURL(configEntry).href);

	let ensureTool;
	let TOOLS_REGISTRY = [];
	let getInstallAttempt;
	let pipCandidates = [];
	if (install) {
		const installerEntry = path.join(
			repoRoot,
			"dist",
			"clients",
			"installer",
			"index.js",
		);
		let pipCommandCandidatesFn;
		({
			ensureTool,
			TOOLS: TOOLS_REGISTRY,
			getInstallAttempt,
			pipCommandCandidates: pipCommandCandidatesFn,
		} = await import(pathToFileURL(installerEntry).href));
		// The SAME candidate ladder `installPipTool` tries (#2661 review S5) —
		// never a second, independently-maintained guess.
		pipCandidates = pipCommandCandidatesFn?.() ?? [];
	}
	const toolsById = new Map(TOOLS_REGISTRY.map((t) => [t.id, t]));
	// Computed lazily, once per run, the first time a pip/gem tool actually
	// fails — most runs never touch this.
	const toolchainPresence = {};
	// `getInstallAttempt` is intentionally NOT included here — each fixture
	// below overrides it with a per-fixture snapshot (R2-F3); this base object
	// carries only the parts that are safe to share across the whole run.
	const classifyDeps = { toolsById, toolchainPresence, pipCandidates };

	const selected = langs.length
		? LSP_FIXTURES.filter((f) => langs.includes(f.lang))
		: LSP_FIXTURES;
	if (selected.length === 0) {
		console.error(`No LSP fixtures matched: ${langs.join(", ")}`);
		usageExit();
	}

	const lsp = getLSPService();
	const workspaces = heldWorkspaces();
	const rows = liveRows();
	for (const fx of tracked(selected)) {
		// #6117: a fixture's `serverOverrides` may name a binary this row's
		// `ensureTool` step resolved; the map feeds the override resolution at
		// bootstrap, so the handshake launches the same explicit command the
		// gate's row does.
		const resolvedTools = new Map();
		const { unavailableTools, attemptSnapshots } = await ensureFixtureTools(
			fx.tools ?? [],
			ensureTool,
			getInstallAttempt,
			(toolId, resolved) => {
				if (resolved) resolvedTools.set(toolId, resolved);
				if (verbose) {
					console.error(
						`[${fx.lang}] ensureTool(${toolId}) → ${resolved ?? "UNAVAILABLE"}`,
					);
				}
			},
		);
		const auxIds = fx.auxiliaryServerIds ?? [];
		const useAux = auxIds.length > 0;
		const push = (state, detail, diags = 0) =>
			rows.push({ lang: fx.lang, runner: fx.serverHint, state, detail, diags });
		// #6129/F7: the bootstrap (and the setup that consumes it) sits INSIDE the
		// per-row try, in `runLspGate`'s exact shape: `workspace`/`absFile`/
		// `cleanup` are declared before the try, `finally` owns `cleanup?.()`, and
		// one row's rejection — a `FixtureCommandResolutionError` from an
		// unresolvable `serverOverrides` command — pushes one named fail row while
		// the loop still runs the next row and still reaches the shutdown, the
		// census write and the report below. Before the fold, a throw here escaped
		// to `main().catch`, exited 2, and skipped every later fixture.
		let workspace;
		let absFile;
		let cleanup;
		try {
			// #2369/#2655/#2658: every fixture's temp workspace registers itself as a
			// served session root unconditionally (not only for `disableServers`
			// fixtures) — see lib/lsp-fixture-workspace.mjs / lib/lsp-fixture-
			// session-guard.mjs for why this can't be conditional. `fx.setup`/
			// `fx.lombokJar` (below) don't touch git/LSP-config state, so running
			// them after registration+gitInit+disable+assert is order-safe.
			({ workspace, absFile, cleanup } = await bootstrapFixtureWorkspace(fx, {
				initLSPConfig,
				repoRoot,
				tmpPrefix: "pi-lens-smoke-",
				resolvedTools,
			}));
			if (verbose && fx.disableServers) {
				console.error(
					`[${fx.lang}] disabled [${fx.disableServers.join(",")}] via .pi-lens/lsp.json → expecting ${fx.expectServerId}`,
				);
			}
			if (fx.setup) {
				if (verbose) {
					const command = fx.setup.command ?? fx.setup;
					const desc = Array.isArray(command) ? command.join(" ") : command;
					console.error(`[${fx.lang}] setup: ${desc}`);
				}
				const setupResult = runFixtureSetup(fx.setup, workspace, verbose);
				if (!setupResult.ok) {
					rows.push({
						lang: fx.lang,
						runner: fx.serverHint,
						state: "setup-failed",
						detail: setupResult.detail,
						diags: 0,
					});
					continue;
				}
			}
			if (fx.lombokJar) {
				try {
					const jar = await ensureSmokeLombokJar(workspace, verbose);
					if (verbose) console.error(`[${fx.lang}] lombok.jar → ${jar}`);
				} catch (err) {
					rows.push({
						lang: fx.lang,
						runner: fx.serverHint,
						state: "skip",
						detail: `lombok.jar unavailable: ${err?.message ?? err}`,
						diags: 0,
					});
					continue;
				}
			}
			if (!lsp.supportsLSP(absFile)) {
				push("skip", "no LSP server registered for this file");
				continue;
			}
			const content = fs.readFileSync(absFile, "utf8");
			let touched;
			let touchedDiags;
			let threw;
			// Auxiliary fixtures get up to AUX_TOUCH_ATTEMPTS touches: the first warms
			// the cold rule-load, later ones re-scan and pick up a finding that the
			// first (overrun) scan only cached. Stop the moment the expected source
			// appears. Non-aux fixtures resolve on the primary's first push, so one
			// touch suffices.
			const judgesAux = useAux && Boolean(fx.finding);
			// Don't burn retries on a tool that never installed — a zero result there
			// is "unavailable" (⚠), classified below, not a flake worth re-touching.
			// (Mirrors the `auxUnavailable` check in the assertion: known-unavailable
			// only when every declared tool is missing.)
			const auxToolList = fx.tools ?? [];
			const auxToolUnavailable =
				auxToolList.length > 0 &&
				auxToolList.every((t) => unavailableTools.has(t));
			const maxAttempts =
				judgesAux && !auxToolUnavailable ? AUX_TOUCH_ATTEMPTS : 1;
			const touchOptions = {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: useAux ? "with-auxiliary" : "primary",
				...(useAux ? { auxiliaryServerIds: auxIds } : {}),
				maxClientWaitMs: LSP_CLIENT_WAIT_MS,
				maxDiagnosticsWaitMs: LSP_DIAGNOSTICS_WAIT_MS,
				source: "smoke-lsp",
			};
			for (let attempt = 1; attempt <= maxAttempts; attempt++) {
				try {
					touched = await lsp.touchFile(absFile, content, touchOptions);
				} catch (err) {
					threw = err?.message ?? String(err);
					break;
				}
				// `undefined` means "no client became ready" (skip semantics),
				// a disabled primary included (#4465).
				touchedDiags = touchAnsweredDiagnostics(touched, touchOptions, lsp);
				if (fx.expectedCwd && touchedDiags) {
					await assertCwdResolutionLog(
						fx,
						workspace,
						"lsp",
						fx.expectedTool ?? fx.serverHint,
					);
				}
				if (!judgesAux) break;
				const hit = seededDiagnosticFound(touchedDiags, fx);
				if (hit || attempt === maxAttempts) break;
				if (verbose) {
					console.error(
						`[${fx.lang}] aux=${auxIds.join(",")} attempt ${attempt}/${maxAttempts} no seeded finding yet — re-touching after ${AUX_RETRY_SETTLE_MS}ms`,
					);
				}
				// Wait past the touch-notify debounce so the next touch re-opens the
				// document and forces a fresh auxiliary scan (not a deduped no-op).
				await sleep(AUX_RETRY_SETTLE_MS);
			}
			if (fx.noDiagnostics && touchedDiags && !threw) {
				const fault = await silentServerFault(
					lsp,
					absFile,
					touchedDiags,
					sleep,
				);
				push(
					fault ? "fail" : "no-diagnostics",
					fault ?? fx.noDiagnostics,
					touchedDiags.length,
				);
				continue;
			}
			// Auxiliary fixtures assert the cross-cutting server produced the seeded
			// finding (proves install→spawn→scan→publish).
			if (judgesAux && !threw) {
				const list = touchedDiags ?? [];
				const auxDiags = list.filter((d) => d.serverId === fx.finding.server);
				if (verbose) {
					console.error(
						`[${fx.lang}] aux=${auxIds.join(",")} matched=${auxDiags.length}/${list.length} sources=${JSON.stringify([...new Set(list.map((d) => d.source))])}`,
					);
				}
				// If the auxiliary server's tool never installed, a zero result is
				// "unavailable" (⚠), not a failure — mirrors the primary/alternate
				// readiness handling so a missing optional tool can't red the nightly.
				// (A tool that DID install but produced nothing is still a real fail.)
				const toolList = fx.tools ?? [];
				const auxUnavailable =
					toolList.length > 0 && toolList.every((t) => unavailableTools.has(t));
				if (auxDiags.length === 0 && auxUnavailable) {
					// #2638/#2661 review: a genuine install failure (npm/pip with its
					// toolchain present) is a RED row, not the same "unavailable"
					// bucket a declined/skipped/toolchain-absent install uses.
					const outcome = resolveUnavailabilityRow(
						toolList,
						unavailableTools,
						attemptSnapshots,
						classifyDeps,
						`auxiliary ${auxIds.join(",")} unavailable (tool not installed; pass --install)`,
					);
					push(outcome.row, outcome.detail);
					continue;
				}
				const hit = seededDiagnosticFound(list, fx);
				push(
					hit ? "pass" : "fail",
					hit
						? `auxiliary ${auxIds.join(",")} returned the seeded finding among ${auxDiags.length} diagnostic(s)`
						: `auxiliary ${auxIds.join(",")} did not return the seeded finding (${findingName(fx.finding)}); got: ${describeFindings(list) || "nothing"}`,
					list.length,
				);
				continue;
			}
			// touchFile returns the diagnostics array once a client is ready (spawn
			// + initialize handshake completed), or undefined if none became ready
			// in the budget. (getDiagnosticsHealth is populated by getDiagnostics,
			// not touchFile, so it's only an extra hint when present.)
			const diags = touchedDiags?.length ?? 0;
			if (verbose) {
				console.error(
					`[${fx.lang}] touched=${touchedDiags?.length ?? touched?.inconclusiveReason ?? touched} health=${JSON.stringify(lsp.getDiagnosticsHealth(absFile))}`,
				);
			}
			// Alternate fixtures disable the default server in the workspace. Verify the
			// actual warm client first, then optionally fingerprint its diagnostics when
			// a server reliably reports a distinctive source.
			if (fx.expectServerId && !threw) {
				if (!touchedDiags) {
					// No client became ready — the alternate isn't installed (and
					// --install wasn't passed or its install failed). Skip, unless
					// the failure was genuine (#2638/#2661 review) — then it's a
					// real installer defect, not an absent toolchain.
					const outcome = resolveUnavailabilityRow(
						fx.tools ?? [],
						unavailableTools,
						attemptSnapshots,
						classifyDeps,
						`${fx.expectServerId} unavailable (no client ready; pass --install or install ${(fx.tools ?? []).join(",")})`,
					);
					push(outcome.row, outcome.detail);
					continue;
				}
				const active = await lsp.getWarmClientForFile(absFile);
				if (active?.info.id !== fx.expectServerId) {
					push(
						"fail",
						`expected alternate ${fx.expectServerId}, got ${active?.info.id ?? "no warm client"}`,
						touchedDiags.length,
					);
					continue;
				}
				// A fixture's seeded finding is judged below, after this check.
				if (!fx.handshakeJudgesFinding) {
					push(
						"pass",
						`alternate ${fx.expectServerId} handshook`,
						touchedDiags.length,
					);
					continue;
				}
			}
			if (threw) {
				push("fail", `handshake/server error: ${threw}`, diags);
			} else if (touchedDiags) {
				// #530: assert the server that actually answered is the expected launch
				// variant (e.g. "native-ts7") via the live capability snapshot. A silent
				// fallback to classic must FAIL even though diagnostics arrived — the
				// diagnostic alone can't distinguish which concrete server produced it
				// (native-ts7 and classic share the same server id).
				if (fx.expectLaunchVariant) {
					const snapshots = await lsp.getCapabilitySnapshots(absFile);
					if (verbose) {
						console.error(
							`[${fx.lang}] capability snapshots launchVariant=${JSON.stringify(snapshots.map((s) => s.launchVariant ?? "(unset)"))}`,
						);
					}
					const mismatch = launchVariantMismatch(
						fx.expectLaunchVariant,
						snapshots,
					);
					if (mismatch) {
						push("fail", mismatch, diags);
						continue;
					}
				}
				// A fixture whose whole point is that a diagnostic fires. The
				// layer's default verdict is "handshook — server replied", which
				// passes on zero diagnostics; that is right for fixtures proving a
				// server starts, and backwards for one proving pi-lens sees a defect.
				if (fx.handshakeJudgesFinding) {
					const hit = seededDiagnosticFound(touchedDiags, fx);
					push(
						hit ? "pass" : "fail",
						hit
							? `served the seeded finding (${findingName(fx.finding)})`
							: `did not serve the seeded finding (${findingName(fx.finding)}); got: ${describeFindings(touchedDiags) || "nothing"} — a handshake alone does not prove this fixture works`,
						touchedDiags.length,
					);
					continue;
				}
				if (fx.expectNoMessageMatch) {
					const re = new RegExp(fx.expectNoMessageMatch, "i");
					const matched = touchedDiags.filter((d) => re.test(d.message || ""));
					push(
						matched.length === 0 ? "pass" : "fail",
						matched.length === 0
							? `handshook — Lombok-generated symbols resolved (${diags} diagnostic${diags === 1 ? "" : "s"})`
							: `Lombok unresolved diagnostic(s): ${matched.map((d) => d.message).join("; ")}`,
						diags,
					);
					continue;
				}
				// #5943: a clean-file row that relies on tsserverRequest must prove
				// a direct re-check reaches confirmation=clean through tsserverRequest,
				// not merely that the server handshook.
				if (fx.expectCleanConfirmation === "tsserverRequest") {
					const tsserverSyncEntry = path.join(
						repoRoot,
						"dist",
						"clients",
						"lsp",
						"tsserver-sync.js",
					);
					const lspDiagEntry = path.join(
						repoRoot,
						"dist",
						"tools",
						"lsp-diagnostics.js",
					);
					const { attemptTsserverSyncDiagnostics } = await import(
						pathToFileURL(tsserverSyncEntry).href
					);
					const { createLspDiagnosticsTool } = await import(
						pathToFileURL(lspDiagEntry).href
					);
					const syncDiags = await attemptTsserverSyncDiagnostics(absFile, lsp);
					if (syncDiags === undefined) {
						push(
							"fail",
							"tsserverRequest sync re-check returned undefined (unconfirmed)",
							diags,
						);
						continue;
					}
					if (syncDiags.length > 0) {
						push(
							"fail",
							`tsserverRequest sync re-check returned ${syncDiags.length} unexpected diagnostic(s) on clean fixture`,
							syncDiags.length,
						);
						continue;
					}
					const recheck = await createLspDiagnosticsTool().execute(
						"smoke-ts-clean",
						{ paths: [absFile], serverScope: "primary" },
						undefined,
						undefined,
						{ cwd: workspace },
					);
					const cleanCount = recheck?.details?.outcomeCounts?.clean ?? 0;
					const inconclusiveCount =
						recheck?.details?.outcomeCounts?.inconclusive ?? 0;
					const totalDiagnostics = recheck?.details?.totalDiagnostics ?? 0;
					const confirmedClean =
						cleanCount === 1 &&
						inconclusiveCount === 0 &&
						totalDiagnostics === 0;
					push(
						confirmedClean ? "pass" : "fail",
						confirmedClean
							? "confirmed clean via tsserverRequest (0 diagnostics)"
							: `direct re-check did not confirm clean (clean=${cleanCount}, inconclusive=${inconclusiveCount}, totalDiagnostics=${totalDiagnostics})`,
						totalDiagnostics,
					);
					continue;
				}
				push(
					"pass",
					`handshook — server replied${diags ? ` (${diags} diagnostic${diags === 1 ? "" : "s"})` : ""}${fx.expectLaunchVariant ? ` [launchVariant=${fx.expectLaunchVariant}]` : ""}`,
					diags,
				);
			} else {
				// No client ready — either the toolchain this server needs isn't
				// on this runner (⚠ skip, unchanged), or ensureTool RAN and FAILED
				// even though its toolchain was present (a real installer defect:
				// #2638, `vscode-css-languageserver`'s E404 sat in this exact
				// "skip" bucket every night the nightly ran).
				const outcome = resolveUnavailabilityRow(
					fx.tools ?? [],
					unavailableTools,
					attemptSnapshots,
					classifyDeps,
					`no client ready in ${LSP_CLIENT_WAIT_MS}ms (server missing/slow; try --install)`,
				);
				push(outcome.row, outcome.detail);
			}
		} catch (err) {
			push("fail", `error: ${err?.message ?? err}`);
		} finally {
			workspaces.hold(cleanup);
		}
	}

	await workspaces.release(lsp);
	if (process.env.PI_LENS_HOME) {
		fs.writeFileSync(
			path.join(process.env.PI_LENS_HOME, "lsp-handshake-census.json"),
			JSON.stringify(
				Object.fromEntries(rows.map((row) => [row.lang, row])),
				null,
				2,
			),
		);
	}
	const failures = report(
		rows,
		"LSP handshake (install → spawn → initialize)",
		{
			expected: asked(langs, selected, LSP_FIXTURES),
		},
	);
	// #4514: an unavailable server reports a warning, never a failure, so a run
	// where every install failed would exit 0 having proved nothing. The same
	// `--min-pass` floor the tier-1 parser lane carries (parser-smoke.yml).
	const floorBreach = passFloorBreach(rows, minPass);
	if (floorBreach) console.error(floorBreach);
	return failures + (floorBreach ? 1 : 0);
}

/**
 * Format layer — drives the REAL pipeline entry `FormatService.formatFile`
 * (exactly what `runFormatPhase` calls: enabled gate + `fileTime` external-mod
 * guard + `getFormattersForFile` selection + concurrent `formatFile` exec +
 * telemetry), which the lint dispatch never touches. A pass means the expected
 * formatter was selected for the file and actually reformatted the
 * deliberately-mangled fixture (`changed === true`). In pi-lens the "autofix"
 * for fixable linters IS their formatter (rubocop -a, ruff format, ktlint -F,
 * sqlfluff fix, biome, dart …), so this also covers the safe-autofix path.
 * Returns the failure count.
 */
export async function runFormatSmoke({ langs, install, verbose, deps }) {
	const fmtEntry = path.join(repoRoot, "dist", "clients", "format-service.js");
	if (!deps && !fs.existsSync(fmtEntry)) {
		console.error(
			`dist build missing: ${fmtEntry}\nRun \`npm run build:dist\` first.`,
		);
		usageExit();
	}
	const formatService = deps?.getFormatService
		? deps.getFormatService()
		: (await import(pathToFileURL(fmtEntry).href)).getFormatService();

	let ensureTool;
	let getInstallAttempt;
	if (install) {
		const installerEntry = path.join(
			repoRoot,
			"dist",
			"clients",
			"installer",
			"index.js",
		);
		if (deps) {
			({ ensureTool, getInstallAttempt } = deps);
		} else {
			({ ensureTool, getInstallAttempt } = await import(
				pathToFileURL(installerEntry).href
			));
		}
	}

	const selected = langs.length
		? FORMAT_FIXTURES.filter((f) => langs.includes(f.lang))
		: FORMAT_FIXTURES;
	if (selected.length === 0) {
		console.error(`No format fixtures matched: ${langs.join(", ")}`);
		usageExit();
	}

	const rows = liveRows();
	const events = deps?.events ?? FORMAT_EVENTS;
	const expected = asked(langs, selected, FORMAT_FIXTURES);
	const answered = new Map();
	const answers = (formatter) => {
		if (!answered.has(formatter))
			answered.set(
				formatter,
				formatterAnswers(repoRoot, formatService, FORMAT_FIXTURES, formatter),
			);
		return answered.get(formatter);
	};
	for (const fx of tracked(selected)) {
		await ensureFixtureTools(
			install ? (fx.tools ?? []) : [],
			ensureTool,
			getInstallAttempt,
			(toolId, resolved) => {
				deps?.onEnsure?.(toolId, resolved);
				if (verbose) {
					console.error(
						`[${fx.lang}] ensureTool(${toolId}) → ${resolved ?? "UNAVAILABLE"}`,
					);
				}
			},
		);
		const push = async (status, detail, idle) =>
			rows.push({
				lang: fx.lang,
				runner: fx.formatter,
				...settleRow(
					fx.lang,
					"format",
					{ status, detail, idle },
					{ answers: idle && (await answers(fx.formatter)) },
				),
				diags: 0,
			});
		let workspace;
		try {
			const run = await formatCopy(repoRoot, formatService, fx);
			const { summary, target } = run;
			workspace = run.workspace;
			const names = summary.formatters.map((f) => f.name);
			if (verbose) {
				console.error(
					`[${fx.lang}] formatters selected: ${names.join(", ") || "(none)"} | anyChanged=${summary.anyChanged} allSucceeded=${summary.allSucceeded}`,
				);
			}
			if (!target) {
				await push(
					"skip",
					names.length
						? `expected '${fx.formatter}' not selected (got: ${names.join(", ")})`
						: "no formatter selected for this file (toolchain/config missing?)",
				);
				continue;
			}
			let verdict = classifyFormatRow(target, fx);
			if (fx.expectedCwd && target.outcome !== "unavailable") {
				try {
					await assertCwdResolutionLog(
						fx,
						workspace,
						"formatter",
						fx.formatter,
					);
				} catch (err) {
					verdict = { status: "fail", detail: err?.message ?? String(err) };
				}
			}
			await push(verdict.status, verdict.detail, verdict.idle);
		} catch (err) {
			await push("fail", `error: ${err?.message ?? err}`);
		} finally {
			if (workspace) safeRm(workspace);
			await runFormatEvents(repoRoot, formatService, fx, {
				events,
				rows,
				expected,
				answers,
			});
		}
	}

	return report(rows, "Format (select → reformat)", { expected });
}

/**
 * Resolution layer (#1513): which BINARY a project-local tool resolves to.
 *
 * Every other layer proves a tool RAN; none proves WHERE it came from. A
 * regression in the project-local resolvers (a mangled bin-dir list, a broken
 * walk-up, a dropped rung) silently falls through to PATH or an install, so
 * the runner is green while every project's own `.venv` / `vendor/bin` /
 * `node_modules/.bin` binary is ignored. This layer plants a stub executable in
 * each project-local bin dir of a scratch project and asserts the production
 * resolvers hand back THAT path (never spawned: the formatter agreement gate
 * in front of `formatFile` needs project-evidence fixtures that are not this
 * layer's subject).
 *
 * The three rungs are the shared `findLocalBinUpwards` walker's three bin-dir
 * shapes (`clients/package-manager.ts` `VENV_BIN_DIRS`, `VENDOR_BIN_DIRS`,
 * `NODE_MODULES_BIN_DIRS`) seen through formatters (the venv at the project
 * root the formatter spawns in, #5410; the other two by ancestor walk, file in
 * a nested dir) plus the dispatch-runner venv rung (`createVenvFinder`, fixed
 * at `cwd`, reports `rung: "venv"`). Each chosen formatter's resolver returns
 * `null` / `FORMATTER_UNAVAILABLE` / a different path when its rung is
 * disabled and never auto-installs, so a red here is a resolution defect and
 * never a network failure.
 *
 * Deferred rungs, named: the package-manager global-bin walk
 * (`findGlobalBinary` shells out to the runner's real npm/pnpm/yarn/bun and
 * answers from the machine, not from a plantable fixture) and the managed
 * install dir (`ensureTool`'s own tool tree, already exercised by every
 * `--install` layer above).
 *
 * The stubs are spelled the way each package manager writes its launcher on
 * the host (#5944): `sh` scripts on POSIX; on Windows pip's `Scripts\x.exe`,
 * npm's `.bin\x.cmd` and Composer's `vendor\bin\x.bat`, because the Windows
 * candidate order (a mapped extension, then `.cmd`, then the bare name) is
 * the part of the walk a POSIX run never reaches.
 */
const RESOLUTION_STUB = "#!/bin/sh\nexit 0\n";
const RESOLUTION_STUB_WINDOWS = "@exit /b 0\r\n";
const RESOLUTION_CASE_BUDGET_MS = 30_000;

/** @type {ReadonlyArray<{id: string, source: string, seam: "formatter" | "runner", tool: string, bin: string, winBin: string, file?: string, marker?: string}>} */
export const RESOLUTION_CASES = [
	{
		id: "formatter-venv",
		source: "venv",
		seam: "formatter",
		tool: "sqlfluff",
		bin: path.join(".venv", "bin", "sqlfluff"),
		winBin: path.join(".venv", "Scripts", "sqlfluff.exe"),
		file: path.join("src", "deep", "query.sql"),
		// A formatter finds a `.venv` only at the project root it spawns in
		// (#5410), so the root carries sqlfluff's own marker.
		marker: ".sqlfluff",
	},
	{
		id: "formatter-vendor-bin",
		source: "vendor/bin",
		seam: "formatter",
		tool: "php-cs-fixer",
		bin: path.join("vendor", "bin", "php-cs-fixer"),
		winBin: path.join("vendor", "bin", "php-cs-fixer.bat"),
		file: path.join("src", "deep", "index.php"),
	},
	{
		id: "formatter-node-modules-bin",
		source: "node_modules/.bin",
		seam: "formatter",
		tool: "oxfmt",
		bin: path.join("node_modules", ".bin", "oxfmt"),
		winBin: path.join("node_modules", ".bin", "oxfmt.cmd"),
		file: path.join("src", "deep", "index.js"),
	},
	{
		id: "runner-venv",
		source: "venv",
		seam: "runner",
		tool: "ruff",
		bin: path.join(".venv", "bin", "ruff"),
		winBin: path.join(".venv", "Scripts", "ruff.exe"),
	},
];

/** The planted binary's project-relative spelling on this host. */
export function resolutionBin(c, platform = process.platform) {
	return platform === "win32" ? c.winBin : c.bin;
}

/** Write each case's stub executable (and its nested start dir) under `root`. */
export function plantResolutionFixture(root, cases = RESOLUTION_CASES) {
	for (const c of cases) {
		const bin = path.join(root, resolutionBin(c));
		fs.mkdirSync(path.dirname(bin), { recursive: true });
		if (process.platform !== "win32")
			fs.writeFileSync(bin, RESOLUTION_STUB, { mode: 0o755 });
		// A launcher the resolver may run for a version probe, so `.exe` is a
		// real executable (node, which answers `--version`) and the rest a
		// batch file that exits 0.
		else if (bin.endsWith(".exe")) fs.copyFileSync(process.execPath, bin);
		else fs.writeFileSync(bin, RESOLUTION_STUB_WINDOWS);
		if (c.file)
			fs.mkdirSync(path.dirname(path.join(root, c.file)), { recursive: true });
		if (c.marker) fs.writeFileSync(path.join(root, c.marker), "");
	}
}

async function withResolutionDeadline(promise, label) {
	let timer;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => {
				timer = setTimeout(
					() =>
						reject(
							new Error(`${label} exceeded ${RESOLUTION_CASE_BUDGET_MS}ms`),
						),
					RESOLUTION_CASE_BUDGET_MS,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

// `pathIdentity` answers a missing path with its spelling, so existence is
// checked first: two missing paths are never the same file.
const sameFile = (a, b) =>
	fs.existsSync(a) && fs.existsSync(b) && pathIdentity(a) === pathIdentity(b);

/**
 * One case → one smoke row. `deps` = `{ formatters: {<tool>: FormatterInfo},
 * createVenvFinder }` (the dist modules in production).
 */
export async function evaluateResolutionCase(deps, root, c) {
	const row = (state, detail) => ({
		state,
		lang: c.source,
		runner: `${c.seam}:${c.tool}`,
		diags: 0,
		detail,
	});
	const expected = path.join(root, resolutionBin(c));
	const bin = resolutionBin(c);
	try {
		if (c.seam === "runner") {
			// The arguments the production checker passes (`toolBinaryChecker` in
			// runner-helpers.ts): without the per-dir Windows extension map the
			// finder looks for a bare `ruff` in `.venv\Scripts` and never an `.exe`.
			const found = await withResolutionDeadline(
				deps.createVenvFinder(
					c.tool,
					"",
					["--version"],
					true,
					deps.projectBinDirs,
					deps.projectBinDirWindowsExt,
				)(root),
				c.id,
			);
			if (found.rung !== "venv" || !sameFile(found.path, expected)) {
				return row(
					"fail",
					`expected ${bin} via rung "venv", got ${JSON.stringify(found.path)} via rung "${found.rung}"`,
				);
			}
			return row("pass", `${bin} via rung "venv"`);
		}
		const formatter = deps.formatters[c.tool];
		const file = path.join(root, c.file);
		const argv = await withResolutionDeadline(
			formatter.resolveCommand(file, path.dirname(file)),
			c.id,
		);
		const resolved = Array.isArray(argv) ? argv[0] : undefined;
		if (!resolved || !sameFile(resolved, expected)) {
			return row(
				"fail",
				`expected ${bin} (walk-up from ${path.dirname(c.file)}), resolver returned ${JSON.stringify(argv)}`,
			);
		}
		return row(
			"pass",
			`${bin} resolved by walk-up from ${path.dirname(c.file)}`,
		);
	} catch (err) {
		return row("fail", `${err instanceof Error ? err.message : String(err)}`);
	}
}

/** Resolution layer entry. Returns the failure count. */
export async function runResolutionSmoke({ verbose, deps } = {}) {
	let resolved = deps;
	if (!resolved) {
		// #4300/#4301: like the handshake and diagnostics layers, this harness is a
		// standalone host, not pi, and its fixtures represent a trusted project.
		// Without this the #4268 gate refuses every project-local resolver rung.
		await adoptFixtureProjectTrust({ repoRoot });
		const formattersEntry = path.join(
			repoRoot,
			"dist",
			"clients",
			"formatters.js",
		);
		const helpersEntry = path.join(
			repoRoot,
			"dist",
			"clients",
			"dispatch",
			"runners",
			"utils",
			"runner-helpers.js",
		);
		for (const e of [formattersEntry, helpersEntry]) {
			if (!fs.existsSync(e)) {
				console.error(
					`dist build missing: ${e}\nRun \`npm run build:dist\` first.`,
				);
				usageExit();
			}
		}
		const fmt = await import(pathToFileURL(formattersEntry).href);
		const helpers = await import(pathToFileURL(helpersEntry).href);
		const repository = await import(
			pathToFileURL(
				path.join(repoRoot, "dist", "clients", "session-repository.js"),
			).href
		);
		resolved = {
			projectBinDirs: [
				...repository.VENV_BIN_DIRS,
				...repository.NODE_MODULES_BIN_DIRS,
			],
			projectBinDirWindowsExt: repository.PROJECT_BIN_DIR_WINDOWS_EXT,
			formatters: {
				sqlfluff: fmt.sqlfluffFormatter,
				"php-cs-fixer": fmt.phpCsFixerFormatter,
				oxfmt: fmt.oxfmtFormatter,
			},
			createVenvFinder: helpers.createVenvFinder,
		};
	}
	const root = pathIdentity(
		fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}resolution-`)),
	);
	try {
		plantResolutionFixture(root);
		const rows = liveRows();
		for (const c of tracked(RESOLUTION_CASES)) {
			const r = await evaluateResolutionCase(resolved, root, c);
			if (verbose) console.error(`[resolution] ${c.id}: ${r.state}`);
			rows.push(r);
		}
		return report(rows, "Resolution (project-local bin dirs → resolved path)", {
			expected: RESOLUTION_CASES.map((c) => ({
				lang: c.source,
				runner: `${c.seam}:${c.tool}`,
			})),
		});
	} finally {
		safeRm(root);
	}
}

/** The rows a `--test-runners=` ask may name (scripts/local-nightly/plan.mjs). */
export const TEST_RUNNER_FIXTURES = TEST_RUNNER_ROWS.map((row) => ({
	lang: row.id,
}));

/**
 * Test-runner layer entry (#5257, #6475): the events of every runner, or of the
 * rows named. Returns the failure count.
 */
async function runTestRunnerSmoke({ langs, verbose }) {
	await adoptFixtureProjectTrust({ repoRoot });
	const entry = path.join(repoRoot, "dist", "clients", "test-runner-client.js");
	if (!fs.existsSync(entry)) {
		console.error(
			`dist build missing: ${entry}\nRun \`npm run build:dist\` first.`,
		);
		usageExit();
	}
	const asked = langs.length ? langs : TEST_RUNNER_ROWS.map((row) => row.id);
	const results = liveRows();
	for (const rowDef of tracked(
		TEST_RUNNER_ROWS.filter((row) => asked.includes(row.id)),
	)) {
		const roots = [];
		const newRoot = () => {
			const root = pathIdentity(
				fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}testrunner-`)),
			);
			roots.push(root);
			return root;
		};
		try {
			const rows = await evaluateTestRunnerRow(rowDef, { newRoot });
			if (verbose)
				for (const r of rows)
					console.error(
						`[test-runners] ${r.lang} ${r.runner}: ${r.state} ${r.detail}`,
					);
			results.push(...rows);
		} finally {
			for (const root of roots) safeRm(root);
		}
	}
	return report(results, "Test runners (what the agent is told)", {
		expected: asked.flatMap((lang) =>
			TEST_RUNNER_EVENTS.map((runner) => ({ lang, runner })),
		),
	});
}

/** Every path under `dir` with a digest of its bytes (a link: its target). */
export function snapshotTree(dir, rel = "", out = new Map()) {
	for (const entry of fs.readdirSync(path.join(dir, rel), {
		withFileTypes: true,
	})) {
		const name = rel ? `${rel}/${entry.name}` : entry.name;
		const full = path.join(dir, name);
		if (entry.isDirectory()) {
			out.set(`${name}/`, "");
			snapshotTree(dir, name, out);
		} else {
			out.set(
				name,
				entry.isSymbolicLink()
					? fs.readlinkSync(full)
					: createHash("sha256").update(fs.readFileSync(full)).digest("hex"),
			);
		}
	}
	return out;
}

/**
 * A copy of the fixture for the `awkward` event: under `build/`, in a folder with
 * a space and brackets, with the linted file moved to `at`, or to a subfolder of
 * the same kind under a leading-dash name.
 */
function awkwardCopy(fixture, { at, setup } = {}) {
	const workspace = claimScratchDir(SCRATCH_DIR_ROOT, TMP_PREFIX);
	const root = path.join(workspace, AWKWARD_ROOT);
	fs.cpSync(path.join(repoRoot, fixture.dir), root, { recursive: true });
	const file =
		at ??
		path.posix.join(
			path.posix.dirname(fixture.file),
			"[1] sub dir",
			`-${path.posix.basename(fixture.file)}`,
		);
	if (file !== fixture.file) {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.renameSync(path.join(root, fixture.file), path.join(root, file));
	}
	return {
		workspace,
		root,
		fixture: { ...fixture, file, setup: setup ?? fixture.setup },
	};
}

/**
 * One row's real dispatch: a copy of the fixture, `files` written over it (a
 * linter event's overlay), then `inspect` while the copy exists.
 */
export async function dispatchRow(
	dispatchLintDetailed,
	fixture,
	files,
	inspect,
	{ lsp = true, awkward } = {},
) {
	const copy = awkward
		? awkwardCopy(fixture, awkward)
		: { fixture, root: copyDirToTemp(fixture.dir) };
	const scratch = copy.workspace ?? copy.root;
	const workspace = copy.root;
	fixture = copy.fixture;
	const previousProcessCwd = process.cwd();
	try {
		for (const [rel, content] of Object.entries(files)) {
			const target = path.join(workspace, rel);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, content);
		}
		const absFile = path.join(workspace, fixture.file);
		if (fixture.lang === "yaml-cwd") {
			// #2691 recurrence: the host cwd is a decoy. The runner must use
			// the dispatch cwd when yamllint discovers its configuration.
			const decoy = path.join(workspace, "host-cwd-decoy");
			fs.mkdirSync(decoy);
			fs.writeFileSync(
				path.join(decoy, ".yamllint"),
				"rules:\n  key-ordering: disable\n",
			);
			process.chdir(decoy);
		}
		// A row whose tool reads built output (classes, fetched deps) builds it
		// after the overlay. Without its build the row says nothing of the linter.
		if (fixture.setup) {
			const built = runFixtureSetup(fixture.setup, workspace, false);
			if (!built.ok) throw new Error(built.detail);
		}
		// Disable delta filtering so every applicable runner reports its full output.
		const flags = [
			"no-delta",
			...(lsp ? [] : ["no-lsp"]),
			...(fixture.flags ?? []),
		];
		const pi = { getFlag: (flag) => (flags.includes(flag) ? true : undefined) };
		const before = snapshotTree(scratch);
		const ran = await dispatchLintDetailed(
			absFile,
			fixtureDispatchCwd(fixture, workspace),
			pi,
			{ blockingOnly: false },
		);
		return await inspect(ran, workspace, {
			before,
			after: snapshotTree(scratch),
		});
	} finally {
		process.chdir(previousProcessCwd);
		safeRm(scratch);
	}
}

function logRunners(label, runners) {
	const desc = runners
		.map((r) => {
			const { status, failureKind, failureMessage } = r.result;
			const skipWhy =
				status === "skipped"
					? [
							r.result.skipReason,
							r.result.skipFault,
							r.result.primaryUnavailableCause,
						]
							.filter(Boolean)
							.join("/")
					: "";
			const why =
				status === "failed" && failureKind
					? `(${failureKind}: ${(failureMessage ?? "").slice(0, 100)})`
					: skipWhy
						? `(${skipWhy})`
						: "";
			return `${r.runnerId}:${status}${why}`;
		})
		.join(", ");
	console.error(`[${label}] executed runners: ${desc || "(none)"}`);
}

/** Prefetch a row's managed tools, as `--install` asks. */
async function installTools(ensureTool, label, tools, verbose) {
	for (const toolId of tools ?? []) {
		const resolved = await ensureTool(toolId);
		if (verbose) {
			console.error(
				`[${label}] ensureTool(${toolId}) → ${resolved ?? "UNAVAILABLE"}`,
			);
		}
	}
}

const distClient = (...parts) =>
	import(pathToFileURL(path.join(repoRoot, "dist", "clients", ...parts)).href);

const loadEnsureTool = async () =>
	(await distClient("installer", "index.js")).ensureTool;

async function loadAutofix() {
	const [{ runAutofix }, { BiomeClient }, { RuffClient }] = await Promise.all([
		distClient("pipeline.js"),
		distClient("biome-client.js"),
		distClient("ruff-client.js"),
	]);
	return { runAutofix, BiomeClient, RuffClient };
}

/** Whether a tool production runs straight from PATH answers at all. */
async function commandAnswers(command) {
	const { probeToolAsync } = await import(
		pathToFileURL(path.join(repoRoot, "dist", "clients", "tool-probe.js")).href
	);
	const check = await probeToolAsync(command, ["--version"], {
		timeout: 30_000,
	});
	return !check.error && check.status === 0;
}

/** Run production's safe autofix over a copy of one autofix row. */
async function autofixRow(
	{ runAutofix, BiomeClient, RuffClient },
	fx,
	verbose,
) {
	const workspace = copyDirToTemp(fx.dir);
	try {
		// Some autofixers refuse to run outside a VCS (cargo clippy --fix errors
		// "no VCS found"). In production the file lives in the user's repo, so
		// git-init the workspace to mirror that faithfully.
		try {
			gitExecFileSync(["init", "-q"], { cwd: workspace, stdio: "ignore" });
		} catch {
			// git unavailable — VCS-gated autofixers will just skip
		}
		for (const [name, text] of Object.entries(fx.excluded ?? {}))
			fs.writeFileSync(path.join(workspace, name), text);
		const absFile = path.join(workspace, fx.file);
		const before = fs.readFileSync(absFile, "utf8");
		const deps = {
			biomeClient: new BiomeClient(),
			ruffClient: new RuffClient(),
			fixedThisTurn: new Set(),
		};
		const dbg = verbose ? (m) => console.error(`  ${m}`) : () => {};
		// A package-wide fixer runs only when the project opted in.
		const getFlag = (flag) =>
			flag === "lens-package-wide-autofix" ? fx.packageWide : undefined;
		const tree = snapshotTree(workspace);
		const result = await runAutofix(absFile, workspace, getFlag, dbg, deps);
		const after = fs.readFileSync(absFile, "utf8");
		const trees = { before: tree, after: snapshotTree(workspace) };
		if (verbose) {
			console.error(
				`[${fx.lang}] attempted=[${result.attemptedTools.join(",")}] applied=[${result.autofixTools.join(",")}] fixedCount=${result.fixedCount}${result.skipReason ? ` skip=${result.skipReason}` : ""}`,
			);
		}
		return { before, after, result, trees };
	} finally {
		safeRm(workspace);
	}
}

/** One linter's `absent` event: its row in a process that cannot find it. */
async function observeAbsent(linter, hidden) {
	const root = claimScratchDir(SCRATCH_DIR_ROOT, TMP_PREFIX);
	try {
		const { mergeWindowsEnvironment } = await import(
			pathToFileURL(path.join(repoRoot, "dist", "clients", "safe-spawn.js"))
				.href
		);
		const out = path.join(root, "seen.json");
		execFileSync(
			process.execPath,
			[path.join(repoRoot, "scripts", "smoke-absent-child.mjs"), linter, out],
			{
				env: absentEnv(process.env, hidden, root, mergeWindowsEnvironment),
				stdio: ["ignore", "ignore", "pipe"],
				timeout: 120_000,
			},
		);
		return JSON.parse(fs.readFileSync(out, "utf8"));
	} finally {
		safeRm(root);
	}
}

/** How many linters run at once: one child each, with its own ledger and cwd. */
const LINTER_SHARDS = 2;
/** A shard child writes its rows here instead of reporting them. */
const LINTER_SHARD_OUT = "PI_LENS_SMOKE_LINTER_OUT";

/** Run `linters` in one child of this script; a child that dies reds each. */
async function runLinterShard(linters, verbose) {
	const root = claimScratchDir(SCRATCH_DIR_ROOT, TMP_PREFIX);
	const out = path.join(root, "rows.json");
	try {
		const error = await new Promise((resolve) => {
			const child = execFile(
				process.execPath,
				[
					path.join(repoRoot, "scripts", "smoke-tools.mjs"),
					"--linters",
					...(verbose ? ["--verbose"] : []),
					...linters,
				],
				{
					env: { ...process.env, [LINTER_SHARD_OUT]: out },
					maxBuffer: 64 * 1024 * 1024,
				},
				resolve,
			);
			child.stdout.pipe(process.stdout, { end: false });
			child.stderr.pipe(process.stderr, { end: false });
		});
		if (fs.existsSync(out)) return JSON.parse(fs.readFileSync(out, "utf8"));
		const detail = `FAIL the run died: ${error?.message ?? "it wrote no rows"}`;
		return {
			rows: linters.map((lang) => ({
				lang,
				runner: "shard",
				diags: 0,
				state: "fail",
				detail,
			})),
			expected: [],
		};
	} finally {
		safeRm(root);
	}
}

/** Report the rows of a whole run, judged against what it was asked for. */
function reportLinterRows(selected, rows, expected, minPass) {
	const failures = report(rows, "Linter events", {
		expected: [
			...expected,
			...selected
				.filter((lang) => !expected.some((e) => e.lang === lang))
				.map((lang) => ({ lang })),
		],
	});
	const floorBreach = passFloorBreach(rows, minPass);
	if (floorBreach) console.error(floorBreach);
	return failures > 0 || floorBreach ? 1 : 0;
}

/**
 * Every event of one linter, its rows pushed onto `rows` and the asked ones
 * onto `expected`. `dispatch` and the other tools are the caller's.
 */
export async function runLinterEvents(
	linter,
	{
		dispatchLintDetailed,
		autofix,
		ledger,
		ensureTool,
		verbose,
		rows,
		expected,
		absent = observeAbsent,
		autofixed = autofixRow,
	},
) {
	const spec = LINTER_EVENTS[linter];
	const fixtures = FIXTURES.filter((f) => f.targets.includes(linter));
	const main = fixtures.find((f) => f.lang === spec.row);
	if (ensureTool) {
		for (const fx of fixtures) {
			await installTools(ensureTool, fx.lang, fx.tools, verbose);
		}
	}
	const push = (event, judged) =>
		rows.push({
			lang: linter,
			runner: event,
			diags: 0,
			...declare(linter, event, judged),
		});
	const changes = new Set();
	let compared = 0;
	const note = (event, { before, after }, allowed) => {
		compared += 1;
		for (const change of changedPaths(before, after, linter, allowed))
			changes.add(`${change} (${event})`);
	};
	const see = async (
		fixture,
		event,
		files,
		context,
		{ row = true, awkward } = {},
	) => {
		if (row) expected.push({ lang: linter, runner: event });
		ledger.resetDegradationLedger();
		try {
			return await dispatchRow(
				dispatchLintDetailed,
				fixture,
				files,
				({ runners }, _workspace, trees) => {
					note(event, trees);
					if (verbose) logRunners(`${linter} ${event}`, runners);
					const seen = runners.find((r) => r.runnerId === linter)?.result;
					const notRun = ledger
						.getDegradationSummary()
						.find((g) => g.kind === "runner-empty-result")
						?.latestReasons.map((r) => r.reason)
						.join("\n");
					const name = event.split(":")[0];
					if (row) push(event, judgeEvent(name, seen, { ...context, notRun }));
					return seen;
				},
				// #6475: the linter layer starts no language server.
				{ lsp: false, awkward },
			);
		} catch (err) {
			push(event, {
				kind: "threw",
				detail: `dispatch threw: ${err?.message ?? err}`,
			});
		}
	};

	for (const fx of fixtures) {
		const main = fx.lang === spec.row;
		await see(
			fx,
			main ? "planted" : `planted:${fx.lang}`,
			{},
			{
				rule: fx.expectRule ?? (main ? spec.rule : undefined),
				expected: main ? spec.planted : spec.otherPlanted?.[fx.lang],
			},
		);
	}
	for (const [label, extra] of Object.entries(spec.alsoPlanted ?? {})) {
		await see({ ...main, file: extra.file }, `planted:${label}`, extra.files, {
			rule: spec.rule,
			expected: extra.planted,
		});
	}
	await see(
		main,
		"awkward",
		{},
		{ rule: main.expectRule ?? spec.rule, expected: spec.planted },
		{ awkward: spec.awkward ?? {} },
	);
	const { above } = spec;
	if (above.files) {
		const nested = { ...main, file: above.file, cwd: undefined };
		// The same files with the root config leaving the rule on: without
		// that telling it, its absence with the config proves nothing.
		const control = await see(
			nested,
			"above-control",
			{ ...above.files, ...above.control },
			{},
			{ row: false },
		);
		await see(nested, "above", above.files, {
			rule: above.rule,
			off: above.off,
			proven: Boolean(
				control?.diagnostics.some(
					(d) =>
						(above.off.rule === undefined || d.rule === above.off.rule) &&
						(above.off.line === undefined || d.line === above.off.line),
				),
			),
		});
	}
	let proven = false;
	if (spec.fixed.files) {
		proven = readsClean(await see(main, "fixed", spec.fixed.files));
	}
	for (const event of ["ignored", "broken"]) {
		if (spec[event].files) {
			await see(main, event, spec[event].files, {
				proven,
				rule: spec.rule,
				didNotRun: spec[event].didNotRun,
				sameRule: spec[event].sameRule,
			});
		}
	}
	if (spec.absent.hide) {
		expected.push({ lang: linter, runner: "absent" });
		try {
			const { seen, trees } = await absent(linter, spec.absent.hide);
			note("absent", {
				before: new Map(trees.before),
				after: new Map(trees.after),
			});
			if (verbose) console.error(`[${linter} absent] ${JSON.stringify(seen)}`);
			push("absent", judgeEvent("absent", seen));
		} catch (err) {
			push("absent", {
				kind: "threw",
				detail: `absent run threw: ${err?.message ?? err}`,
			});
		}
	}
	if (spec.autofix.row) {
		expected.push({ lang: linter, runner: "autofix" });
		const fx = AUTOFIX_FIXTURES.find((f) => f.lang === spec.autofix.row);
		try {
			if (ensureTool) {
				await installTools(ensureTool, fx.lang, fx.tools, verbose);
			}
			const { after, result, trees } = await autofixed(autofix, fx, verbose);
			note("autofix", trees, [fx.file]);
			push(
				"autofix",
				judgeAutofix({
					attempted: result.attemptedTools.includes(fx.tool),
					after,
					expected: fx.expected,
					skipReason: result.skipReason,
				}),
			);
		} catch (err) {
			push("autofix", {
				kind: "threw",
				detail: `autofix threw: ${err?.message ?? err}`,
			});
		}
	}
	expected.push({ lang: linter, runner: "folder" });
	push("folder", judgeFolder([...changes], compared));
}

/**
 * The linter layer (#6475): every linter with a row through the shared events
 * of `scripts/lib/smoke-linter-events.mjs`, on real tools and real dispatch.
 */
async function runLinterSmoke({ langs, install, verbose, minPass }) {
	const selected = langs.length ? langs : nightlyNames();
	const unknown = selected.filter((name) => !nightlyNames().includes(name));
	if (unknown.length > 0) {
		console.error(
			`no linter is named ${unknown.join(", ")}; there are ${nightlyNames().join(", ")}`,
		);
		return 2;
	}
	if (!process.env[LINTER_SHARD_OUT] && selected.length > 1) {
		// Installs are prefetched here: two children must not install at once.
		if (install) {
			const ensureTool = await loadEnsureTool();
			const rows = [
				...FIXTURES.filter((f) => f.targets.some((t) => selected.includes(t))),
				...selected.flatMap((name) => {
					const lang = LINTER_EVENTS[name]?.autofix.row;
					return lang ? [AUTOFIX_FIXTURES.find((f) => f.lang === lang)] : [];
				}),
			];
			for (const fx of rows) {
				await installTools(ensureTool, fx.lang, fx.tools, verbose);
			}
			// One at a time here: two shards installing at once lose a package.
			for (const name of selected.filter((n) => SCANNER_EVENTS[n])) {
				await installTools(
					ensureTool,
					name,
					SCANNER_EVENTS[name].tools,
					verbose,
				);
			}
		}
		const shards = await Promise.all(
			Array.from({ length: LINTER_SHARDS }, (_, shard) =>
				runLinterShard(
					selected.filter((_, i) => i % LINTER_SHARDS === shard),
					verbose,
				),
			),
		);
		const order = (row) => selected.indexOf(row.lang);
		return reportLinterRows(
			selected,
			shards.flatMap((s) => s.rows).sort((a, b) => order(a) - order(b)),
			shards.flatMap((s) => s.expected),
			minPass,
		);
	}
	const { dispatchLintDetailed } = await distClient(
		"dispatch",
		"integration.js",
	);
	// The fixtures are a trusted project, as pi would have told pi-lens;
	// without it autofix and `elixirc` refuse to run project config.
	await adoptFixtureProjectTrust({ repoRoot });
	const autofix = await loadAutofix();
	const ledger = await distClient("degradation-ledger.js");
	const ensureTool = install ? await loadEnsureTool() : undefined;

	const rows = liveRows();
	const expected = [];
	for (const linter of tracked(selected, String)) {
		if (SCANNER_EVENTS[linter]) {
			await runScannerEvents(linter, {
				rows,
				expected,
				snapshotTree,
				verbose,
			});
			continue;
		}
		await runLinterEvents(linter, {
			dispatchLintDetailed,
			autofix,
			ledger,
			ensureTool,
			verbose,
			rows,
			expected,
		});
	}

	const out = process.env[LINTER_SHARD_OUT];
	if (out) {
		fs.writeFileSync(out, JSON.stringify({ rows, expected }));
		return 0;
	}
	return reportLinterRows(selected, rows, expected, minPass);
}

/**
 * Autofix layer — drives the pipeline's safe-autofix phase (`runAutofix`, what
 * `runPipeline` calls), which applies fixable linters in fix mode (ruff --fix,
 * biome --write, eslint --fix, stylelint/sqlfluff/rubocop/ktlint/rust-clippy)
 * gated by the autofix policy. Neither the lint layer (lint-only) nor --format
 * (formatters) exercises it, yet it MUTATES files. A pass means the expected
 * tool was policy-selected and fixed the fixture (`fixedCount > 0`). Returns the
 * failure count.
 */
async function runAutofixSmoke({ langs, install, verbose, minPass }) {
	const pipelineEntry = path.join(repoRoot, "dist", "clients", "pipeline.js");
	const biomeEntry = path.join(repoRoot, "dist", "clients", "biome-client.js");
	const ruffEntry = path.join(repoRoot, "dist", "clients", "ruff-client.js");
	for (const e of [pipelineEntry, biomeEntry, ruffEntry]) {
		if (!fs.existsSync(e)) {
			console.error(
				`dist build missing: ${e}\nRun \`npm run build:dist\` first.`,
			);
			usageExit();
		}
	}
	await adoptFixtureProjectTrust({ repoRoot });
	const autofix = await loadAutofix();
	const ensureTool = install ? await loadEnsureTool() : undefined;
	// The resolver the fixers themselves ask: a version probe, or no command.
	const { resolveToolCommandWithInstallFallback } = await import(
		pathToFileURL(
			path.join(
				repoRoot,
				"dist/clients/dispatch/runners/utils/runner-helpers.js",
			),
		).href
	);

	const selected = langs.length
		? AUTOFIX_FIXTURES.filter((f) => langs.includes(f.lang))
		: AUTOFIX_FIXTURES;
	if (selected.length === 0) {
		console.error(`No autofix fixtures matched: ${langs.join(", ")}`);
		usageExit();
	}

	const rows = liveRows();
	for (const fx of tracked(selected)) {
		if (ensureTool) await installTools(ensureTool, fx.lang, fx.tools, verbose);
		const push = async (status, detail, idle) =>
			rows.push({
				lang: fx.lang,
				runner: fx.tool,
				...settleRow(
					fx.lang,
					"autofix",
					{ status, detail, idle },
					{
						answers:
							(status !== "pass" || idle) &&
							(fx.command
								? await commandAnswers(fx.command)
								: Boolean(
										await resolveToolCommandWithInstallFallback(
											path.join(repoRoot, fx.dir),
											fx.tool,
										),
									)),
					},
				),
				diags: 0,
			});
		try {
			const row = await autofixRow(autofix, fx, verbose);
			const { status, detail, idle } = classifyAutofixRow(row, fx);
			await push(status, detail, idle);
		} catch (err) {
			await push("fail", `error: ${err?.message ?? err}`);
		}
	}

	const failures = report(rows, "Autofix (policy-select → safe --fix)", {
		expected: asked(langs, selected, AUTOFIX_FIXTURES),
	});
	const floorBreach = passFloorBreach(rows, minPass);
	if (floorBreach) console.error(floorBreach);
	return floorBreach ? failures + 1 : failures;
}

/**
 * One issue's live state from the GitHub REST API, `"OPEN"` or `"CLOSED"` (a
 * pull request reads closed once merged). The repository is
 * `GITHUB_REPOSITORY` on a runner, else `package.json`'s; a token in
 * `GITHUB_TOKEN` or `GH_TOKEN` is sent to api.github.com only. Throws on any
 * answer it cannot read, which the caller turns into a red.
 */
async function githubIssueState(n) {
	const slug =
		process.env.GITHUB_REPOSITORY ??
		parseOwnerRepoFromGitRemote(
			JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"))
				.repository?.url,
		);
	if (!slug) throw new Error("no repository slug");
	const response = await fetch(
		`https://api.github.com/repos/${slug}/issues/${n}`,
		{
			headers: githubHeaders(process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN),
			signal: AbortSignal.timeout(30_000),
		},
	);
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return String((await response.json()).state).toUpperCase();
}

/**
 * #5949: the phase grid's issue snapshot against live state. `refresh`
 * rewrites `scripts/lib/lsp-phase-grid-issues.json` with every cited issue's
 * live state; `check` (the nightly) exits nonzero when a cited issue's live
 * state differs from the snapshot, cannot be read, or leaves a cell citing
 * only closed issues. A state it cannot read is a red, never a pass.
 */
export async function runGridIssues(
	mode,
	{
		fixtures = LSP_FIXTURES,
		fetchState = githubIssueState,
		snapshot = undefined,
		write = writeIssueSnapshot,
	} = {},
) {
	if (mode !== "refresh" && mode !== "check") {
		console.error(`--grid-issues takes refresh or check, not ${mode}`);
		return 1;
	}
	const live = new Map();
	const problems = [];
	const cited = gridCitedIssues(fixtures);
	for (const n of cited) {
		let state;
		try {
			state = await fetchState(n);
		} catch (err) {
			state = undefined;
			problems.push(`#${n}: live state unreadable (${err?.message ?? err})`);
		}
		if (state === "OPEN" || state === "CLOSED") live.set(n, state);
		else if (state !== undefined)
			problems.push(
				`#${n}: live state ${JSON.stringify(state)} is not OPEN or CLOSED`,
			);
	}
	if (mode === "refresh") {
		if (problems.length === 0) write(live);
	} else {
		const recorded = (snapshot ?? readIssueSnapshot()).issues ?? {};
		for (const [n, state] of live) {
			if (recorded[String(n)] !== state)
				problems.push(
					`#${n}: live ${state}, snapshot ${recorded[String(n)] ?? "absent"}; refresh with --grid-issues=refresh and fix its cells`,
				);
		}
		// The cells are judged on the live state where it was read and on the
		// snapshot where it was not: an unreadable issue is already one red
		// above, and judging it as absent would add a misleading "absent from
		// the issue snapshot" line for every cell citing it (review 5966 R9).
		problems.push(
			...gridProblems(fixtures, {
				issues: {
					...recorded,
					...Object.fromEntries(
						[...live].map(([n, state]) => [String(n), state]),
					),
				},
			}),
		);
	}
	for (const problem of problems) console.error(`phase grid: ${problem}`);
	console.log(
		`LSP phase-grid issues (${mode}): ${cited.length} cited, ${live.size} read live, ${problems.length} problem${problems.length === 1 ? "" : "s"}`,
	);
	return problems.length;
}

/**
 * #6164 F5: live closed-issue check for `LSP_BUDGET_KNOWN_RED` (mirroring
 * `runGridIssues`). Every baseline entry — including `intermittent: true`
 * rows that never trigger `stale-known-red` on a single pass — must cite an
 * OPEN issue; a CLOSED or unreadable issue exits nonzero so a fixed issue
 * stops masking future regressions.
 */
export async function runBudgetIssues(
	mode,
	{ baseline = LSP_BUDGET_KNOWN_RED, fetchState = githubIssueState } = {},
) {
	if (mode !== "check") {
		console.error(`--budget-issues takes check, not ${mode}`);
		return 1;
	}
	const live = new Map();
	const fetchProblems = [];
	const cited = budgetBaselineCitedIssues(baseline);
	for (const n of cited) {
		let state;
		try {
			state = await fetchState(n);
		} catch (err) {
			state = undefined;
			fetchProblems.push(
				`#${n}: live state unreadable (${err?.message ?? err})`,
			);
		}
		if (state === "OPEN" || state === "CLOSED") live.set(n, state);
		else if (state !== undefined)
			fetchProblems.push(
				`#${n}: live state ${JSON.stringify(state)} is not OPEN or CLOSED`,
			);
	}
	const problems = [
		...fetchProblems,
		...budgetBaselineIssueProblems(baseline, live),
	];
	for (const problem of problems) console.error(`budget baseline: ${problem}`);
	console.log(
		`LSP budget-baseline issues (${mode}): ${cited.length} cited, ${live.size} read live, ${problems.length} problem${problems.length === 1 ? "" : "s"}`,
	);
	return problems.length;
}

async function main() {
	// #2670/#2506-shape: pin PI_LENS_HOME/PILENS_DATA_DIR to a scratch temp
	// dir BEFORE the first dist/ import any lane below performs —
	// dist/clients/latency-logger.js reads its log dir into a top-level const
	// at module load, not lazily per write.
	withScratchHome();
	await loadCommandPathModule();

	const {
		langs,
		step2,
		verbose,
		install,
		lsp,
		lspBudgets,
		lspAgedAnswer,
		lspGate,
		opengrepEdits,
		lspCascade,
		lspLateDelivery,
		parallel,
		cascadeStep,
		timesOut,
		lensFull,
		format,
		resolution,
		testRunners,
		autofix,
		linters,
		tier1,
		minPass,
		installRegistry,
		installerRoot,
		gridIssues,
		budgetIssues,
	} = parseArgs(process.argv.slice(2));

	// `!== null`: an empty `--grid-issues=` must reach the mode check and be
	// refused, not fall through to the default smoke (review 5966 R8).
	if (gridIssues !== null) {
		return (await runGridIssues(gridIssues)) > 0 ? 1 : 0;
	}
	if (budgetIssues !== null) {
		return (await runBudgetIssues(budgetIssues)) > 0 ? 1 : 0;
	}

	// Clean leftovers from prior runs (their file locks are released now).
	const swept = sweepLeftovers();
	if (verbose && swept > 0)
		console.error(`swept ${swept} leftover temp workspace(s)`);

	if (installRegistry) {
		const result = await runInstallRegistrySmoke({ verbose, installerRoot });
		console.log(JSON.stringify(result));
		return result.ok ? 0 : 1;
	}

	if (lsp) {
		return (await runLspHandshake({ langs, install, verbose, minPass })) > 0
			? 1
			: 0;
	}

	if (lspBudgets) {
		return (await runLspBudgets({ langs, install, verbose })) > 0 ? 1 : 0;
	}

	if (lspAgedAnswer) {
		const harness = {
			adoptFixtureProjectTrust,
			asked,
			bootstrapFixtureWorkspace,
			heldWorkspaces,
			population: agedAnswerPopulation(LSP_FIXTURES),
			repoRoot,
			report,
			rows: liveRows(),
			tracked,
		};
		return (await runLspAgedAnswer({ langs, install, harness })) > 0 ? 1 : 0;
	}

	if (lspLateDelivery) {
		const failures = await runLspLateDelivery({
			langs,
			install,
			verbose,
			minPass,
			parallel,
			timesOut,
		});
		return failures > 0 ? 1 : 0;
	}

	if (opengrepEdits) {
		return (await runOpengrepEditWitness({ install })) > 0 ? 1 : 0;
	}

	if (lspGate) {
		return (await runLspGate({ langs, install, verbose })) > 0 ? 1 : 0;
	}

	if (lspCascade) {
		return (await runLspCascade({
			langs,
			install,
			verbose,
			cascadeStep,
			timesOut,
			minPass,
		})) > 0
			? 1
			: 0;
	}

	if (lensFull) {
		return (await runLensFull({ langs, install, verbose })) > 0 ? 1 : 0;
	}

	if (format) {
		return (await runFormatSmoke({ langs, install, verbose })) > 0 ? 1 : 0;
	}

	if (resolution) {
		return (await runResolutionSmoke({ verbose })) > 0 ? 1 : 0;
	}

	if (testRunners) {
		return (await runTestRunnerSmoke({ langs, verbose })) > 0 ? 1 : 0;
	}

	if (linters) {
		return runLinterSmoke({ langs, install, verbose, minPass });
	}

	if (autofix) {
		return (await runAutofixSmoke({ langs, install, verbose, minPass })) > 0
			? 1
			: 0;
	}

	const distEntry = path.join(
		repoRoot,
		"dist",
		"clients",
		"dispatch",
		"integration.js",
	);
	if (!fs.existsSync(distEntry)) {
		console.error(
			`dist build missing: ${distEntry}\nRun \`npm run build:dist\` first.`,
		);
		return 2;
	}
	const { dispatchLintDetailed } = await import(pathToFileURL(distEntry).href);

	let ensureTool;
	if (install) {
		const installerEntry = path.join(
			repoRoot,
			"dist",
			"clients",
			"installer",
			"index.js",
		);
		({ ensureTool } = await import(pathToFileURL(installerEntry).href));
	}

	// `--tier1` narrows to the fixtures whose tools install without a language
	// toolchain (#1937). The list lives on the fixtures themselves, so the
	// scheduled lane that consumes it holds no second copy to drift from.
	const pool = tier1 ? tier1Fixtures() : FIXTURES;
	const selected = langs.length
		? pool.filter((f) => langs.includes(f.lang))
		: pool;
	if (selected.length === 0) {
		console.error(
			`No fixtures matched: ${langs.join(", ") || (tier1 ? "--tier1" : "(all)")}`,
		);
		return 2;
	}

	const rows = liveRows();
	for (const fixture of tracked(selected)) {
		if (install && ensureTool) {
			for (const toolId of fixture.tools ?? []) {
				const resolved = await ensureTool(toolId);
				if (verbose) {
					console.error(
						`[${fixture.lang}] ensureTool(${toolId}) → ${resolved ?? "UNAVAILABLE"}`,
					);
				}
			}
		}
		try {
			await dispatchRow(
				dispatchLintDetailed,
				fixture,
				{},
				async ({ runners }, workspace) => {
					if (verbose) logRunners(fixture.lang, runners);
					for (const target of fixture.targets) {
						const outcome = runners.find((r) => r.runnerId === target);
						const verdict = classify(outcome, runners, fixture.coveredBy);
						if (fixture.expectedCwd && verdict.state !== "skip") {
							try {
								await assertCwdResolutionLog(
									fixture,
									workspace,
									"runner",
									target,
								);
							} catch (err) {
								verdict.state = "fail";
								verdict.detail = err?.message ?? String(err);
							}
						}
						// Step 2: a tool that ran clean but found nothing on a known defect fails.
						if (
							step2 &&
							verdict.state === "pass" &&
							fixture.expectDiagnostic &&
							verdict.diags === 0
						) {
							verdict.state = "fail";
							verdict.detail =
								"ran clean but produced no diagnostic on known defect";
						}
						if (
							step2 &&
							verdict.state === "pass" &&
							fixture.expectRule &&
							!outcome?.result.diagnostics.some(
								(diagnostic) => diagnostic.rule === fixture.expectRule,
							)
						) {
							verdict.state = "fail";
							verdict.detail = `did not produce expected ${fixture.expectRule} diagnostic`;
						}
						if (
							verdict.state === "pass" &&
							fixture.expectDiagnosticCount !== undefined &&
							verdict.diags !== fixture.expectDiagnosticCount
						) {
							verdict.state = "fail";
							verdict.detail = `expected exactly ${fixture.expectDiagnosticCount} diagnostic(s), got ${verdict.diags}`;
						}
						rows.push({ lang: fixture.lang, runner: target, ...verdict });
					}
				},
			);
		} catch (err) {
			for (const target of fixture.targets) {
				rows.push({
					lang: fixture.lang,
					runner: target,
					state: "fail",
					detail: `dispatch threw: ${err?.message ?? err}`,
					diags: 0,
				});
			}
		}
	}

	const failures = report(
		rows,
		step2 ? "Step 2 (spawn + diagnostic)" : "Step 1 (spawn + exit clean)",
		{
			expected: [
				...selected.flatMap((f) =>
					f.targets.map((runner) => ({ lang: f.lang, runner })),
				),
				...asked(langs, [], pool),
			],
		},
	);
	const floorBreach = passFloorBreach(rows, minPass);
	if (floorBreach) console.error(floorBreach);
	return failures > 0 || floorBreach ? 1 : 0;
}

// Run main() only when executed directly, not when imported (the
// smoke-fixture-coverage guard imports the fixture arrays below).
const invokedDirectly = isMainModule(import.meta.url);
if (invokedDirectly) {
	const startedMs = Date.now();
	runUntilSettled("smoke-tools", async () => {
		const code = await main();
		printLateRows();
		// Registered after `dist/` loaded, so the latency log's own exit flush
		// runs before this reads it.
		process.on("exit", () => printUnexpectedExits(startedMs));
		return code;
	});
}

/** #6475: name each server that died on its own, beside the layer's rows. */
function printUnexpectedExits(sinceMs) {
	const home = process.env.PI_LENS_HOME;
	if (!home) return;
	const layer =
		process.argv.slice(2).find((a) => a.startsWith("--")) ?? "tools";
	const exits = unexpectedServerExits(path.join(home, "latency.log"), sinceMs);
	if (exits.length === 0) return;
	const lines = exits.map(
		(e) =>
			`UNEXPECTED EXIT ${layer} ${e.serverId} code=${e.exitCode} signal=${e.exitSignal} root=${e.root}`,
	);
	console.log(lines.join("\n"));
	if (process.env.PI_LENS_SMOKE_ROWS)
		fs.appendFileSync(
			process.env.PI_LENS_SMOKE_ROWS,
			`${JSON.stringify({ title: "", rows: [], unexpectedExits: lines })}\n`,
		);
	if (process.env.GITHUB_STEP_SUMMARY)
		fs.appendFileSync(
			process.env.GITHUB_STEP_SUMMARY,
			`${lines.map((l) => `- ${l}`).join("\n")}\n`,
		);
}

export {
	classifyFormatRow,
	AUTOFIX_FIXTURES,
	ensureSmokeLombokJar,
	FIXTURES,
	FORMAT_FIXTURES,
	LSP_FIXTURES,
	runFixtureSetup,
};
