/**
 * Rust clippy runner for dispatch system
 *
 * Runs `cargo clippy` for Rust files to catch common mistakes.
 */

import { toolAbsentSkip } from "./utils/runner-helpers.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { basename, dirname, join } from "node:path";
import { pathsEqual, findNearestContaining } from "../../path-utils.js";
import { rustClient } from "../../rust-client.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { stripAnsi } from "../../sanitize.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { cleanResult, findingsResult, hasEntries, skipped } from "../types.js";
import { PRIORITY } from "../priorities.js";
import { resolveRunnerCwdWithReason, resolveToolCwd } from "../../tool-cwd.js";
import { toolBaseDir } from "../../path-types.js";
import { createCwdCachedProbe } from "./utils/runner-helpers.js";
import { readOnlyCheckInvocation } from "./utils/read-only-check.js";
import { classifyRunOutcome } from "./utils/spawn-outcome.js";
import {
	EMPTY_REPORT,
	faultIfCutShort,
	finishParsedRun,
	readReport,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
	type ShapedReport,
	skipUnlessToolRan,
	reportedPath,
} from "./utils/tool-failure.js";
import { semanticFor } from "../types.js";

// Cached per-cwd `cargo clippy --version` probe (#120). Before this, the
// probe fired on every Rust file save in a project where clippy was already
// installed.
//
// The probe is keyed by cargo executable and the verdict is governed by the
// shared availability policy (#1494): a probe timeout expires on a cooldown, so
// only a genuinely absent clippy latches. pi-lens never installs clippy itself:
// `rustup component add` rewrites the user's toolchain (#5410 D9).
const CLIPPY_PROBE_BUDGET_MS = 8000;
let clippyProbeRevision = 0;

/** The plain run and the `--all-targets` run that may follow share this. */
const CLIPPY_BUDGET_MS = 60_000;
/** Less than this left, and the test build is not started. */
const CLIPPY_WIDEN_MIN_MS = 5_000;
/** The files clippy reads its own configuration from. */
const CLIPPY_CONFIG_FILES = new Set(["clippy.toml", ".clippy.toml"]);

const makeClippyProbe = (cargoExe: string, flightKeyComponent = cargoExe) =>
	createCwdCachedProbe(
		(cwd) =>
			safeSpawnAsync(cargoExe, ["clippy", "--version"], {
				timeout: CLIPPY_PROBE_BUDGET_MS,
				cwd,
			}),
		{
			tool: "clippy",
			budgetMs: CLIPPY_PROBE_BUDGET_MS,
			flightKeyComponent,
		},
	);

const clippyAvailabilityByCargo = new Map<
	string,
	ReturnType<typeof makeClippyProbe>
>();
function getClippyProbe(cargoExe: string) {
	return (
		clippyAvailabilityByCargo.get(cargoExe) ?? refreshClippyProbe(cargoExe)
	);
}

/** Replace the cached probe so a post-install state is observed. */
function refreshClippyProbe(cargoExe: string) {
	const created = makeClippyProbe(
		cargoExe,
		`${cargoExe}#refresh-${++clippyProbeRevision}`,
	);
	clippyAvailabilityByCargo.set(cargoExe, created);
	return created;
}

/** Session fact: this crate's test build ran out of time. It says how slow a
 *  crate is, never whether clippy is available. */
const slowTestBuildFact = (cargoDir: string) =>
	`session.clippyWideTimedOut:${cargoDir}`;

function noteSlowTestBuild(ctx: DispatchContext, cargoDir: string): void {
	ctx.facts.setSessionFact(slowTestBuildFact(cargoDir), true);
}

const rustClippyRunner: RunnerDefinition = {
	id: "rust-clippy",
	appliesTo: ["rust"],
	priority: PRIORITY.SPECIALIZED_ANALYSIS,
	timeoutMs: 90_000,
	// The same marker walk `run()` gates on, so `effective_config` names no
	// clippy that would only skip.
	requiresConfig: (cwd) =>
		resolveToolCwd("runner", "rust-clippy", join(cwd, "lib.rs"), {
			cwd,
			suppressTelemetry: true,
		}).marker === "Cargo.toml",

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		// Resolve cargo path using platform-aware lookup (handles ~/.cargo/bin on Windows)
		const cargoExe = await rustClient.findCargoPathAsync();
		if (!cargoExe) {
			return toolAbsentSkip(ctx.cwd);
		}

		const clippyProbe = getClippyProbe(cargoExe);
		if (!(await clippyProbe(ctx.cwd))) {
			// A timed-out probe is not evidence that clippy is missing, so it must
			// not drive an install. Skip this turn and let the policy re-probe once
			// its cooldown expires (#1494).
			if (clippyProbe.getVerdict(ctx.cwd).outcome === "transient") {
				return skipped("probe-incomplete");
			}
			return toolAbsentSkip(ctx.cwd, { checker: clippyProbe });
		}

		// The package root (where Cargo.toml is), through the shared cwd seam
		// (#2894): the shared language marker vocabulary includes `Cargo.toml`, so
		// this IS the walk this runner used to do with `findNearestContaining` — plus
		// the seam's dispatch-root and `$HOME` ceilings, which the hand-rolled
		// walk had neither of. The gate then asks about exactly the directory
		// cargo will run in, rather than about a separately-derived one.
		const cargoResolution = resolveRunnerCwdWithReason(ctx, "rust-clippy");
		const cargoDir = cargoResolution.cwd;
		if (cargoResolution.marker !== "Cargo.toml") {
			return skipped("not-configured");
		}

		/** One `cargo clippy` run, read down to the edited file's findings. */
		const runClippy = async (
			targets: readonly string[],
			timeout: number,
			cooldown?: false,
		) => {
			const invocation = await readOnlyCheckInvocation({
				tool: "rust-clippy",
				command: cargoExe,
				cwd: cargoDir,
				args: ["clippy", ...targets, "--message-format=json", "-q"],
			});
			const result = await safeSpawnAsync(invocation.command, invocation.args, {
				timeout,
				cwd: cargoDir,
				...(cooldown === false && { cooldown }),
			});

			// #6205 F11: no blank-output shortcut. `--message-format=json` makes cargo
			// print its JSON stream on every run, a clean one included (`compiler-
			// artifact`, `build-finished`; fixture rust-clippy/real, clean run), so
			// exit 0 with nothing printed is no report and goes to the unparsable arm.
			// It was read as a clean file.
			const raw = stripAnsi(result.stdout + result.stderr);

			// Parse JSON output. span.file is relative to the package root, so pass
			// the cargo dir to resolve diagnostics to absolute paths for filtering.
			const artifacts: CargoArtifact[] = [];
			// #6761: in a workspace member cargo names files from the workspace
			// root, not from the member it ran in.
			// Asked only below another Cargo.toml: nothing else can be a member.
			let root = cargoDir;
			if (
				raw.includes('"compiler-message"') &&
				findNearestContaining(dirname(cargoDir), ["Cargo.toml"])
			) {
				const located = await safeSpawnAsync(
					cargoExe,
					["locate-project", "--workspace", "--message-format", "plain"],
					{ cwd: cargoDir, timeout: 10_000, cooldown: false },
				);
				// Unanswered, a member's paths name no file: the run reads unchecked.
				const manifest = located.stdout.trim();
				if (manifest.endsWith("Cargo.toml")) root = dirname(manifest);
			}
			const absEdited = path.resolve(ctx.filePath);
			let allDiagnostics: Diagnostic[] = [];

			// Lint-style policy (#265 B1): `cargo clippy` compiles the whole crate, so
			// a crate-mate's pre-existing diagnostic must NOT fail the edited file's
			// turn. Filter to the edited file like golangci-lint — if the edited file
			// is clean, this turn succeeds even when siblings carry warnings/errors.
			// #3278: one seam for reported-path attribution — see javac.ts. This
			// member already had the right BASE (`parseClippyOutput` resolves
			// `span.file` against `cargoDir`); what it lacked was the on-disk
			// identity predicate.
			// `--all-targets` compiles a library twice (plain and test), and both
			// report the same finding.
			const { diagnostics, report } = readReport(raw, (output, sink) => {
				const all = parseClippyOutput(
					output,
					ctx.filePath,
					root,
					sink,
					artifacts,
				);
				if (all === null || all === EMPTY_REPORT) return all;
				allDiagnostics = [...all];
				const mine = all.filter((d) =>
					sink.isTarget(root, d.filePath, absEdited),
				);
				const unique = [
					...new Map(
						mine.map((d) => [
							[d.severity, d.id, d.line, d.column, d.message].join(":"),
							d,
						]),
					).values(),
				];
				return hasEntries(unique) ? unique : EMPTY_REPORT;
			});
			const outcome = classifyRunOutcome({ result, output: raw });
			return {
				root,
				result,
				raw,
				artifacts,
				allDiagnostics,
				report,
				diagnostics,
				outcome,
			};
		};

		const absEdited = path.resolve(ctx.filePath);
		const started = Date.now();
		let pass = await runClippy([], CLIPPY_BUDGET_MS);

		// #6733: the default targets never compile `tests/`, `benches/`,
		// `examples/` or `#[cfg(test)]`-only modules. `--all-targets` reaches them,
		// and also builds the test unit of a crate that has none (a `no_std` crate
		// with a `#[panic_handler]` fails it with E0152), so it runs only for a
		// file a successful plain run did not compile.
		const widened =
			pass.outcome.status === 0 &&
			pass.report.kind !== "not-a-report" &&
			!compiledFile(pass.artifacts, absEdited, true);
		if (widened) {
			const left = CLIPPY_BUDGET_MS - (Date.now() - started);
			// #6735: the test build's own timeout pauses nothing. A slow crate is
			// remembered instead, and the plain run keeps working.
			if (
				left < CLIPPY_WIDEN_MIN_MS ||
				ctx.facts.hasSessionFact(slowTestBuildFact(cargoDir))
			)
				return skipped("not-tried");
			pass = await runClippy(["--all-targets"], left, false);
			if (pass.result.failure === "timeout") {
				noteSlowTestBuild(ctx, cargoDir);
				if (pass.diagnostics.length === 0) return skipped("not-tried");
			}
		}
		const { result, raw, artifacts, report, diagnostics, outcome } = pass;
		const allDiagnostics = pass.allDiagnostics;
		const hasRecognizedCargoOutput = report.kind !== "not-a-report";
		const hasBlocking = diagnostics.some((d) => d.semantic === "blocking");
		const semantic = hasBlocking
			? "blocking"
			: diagnostics.length > 0
				? "warning"
				: "none";

		const refused =
			outcome.status === 0 ? undefined : configRefusal(allDiagnostics);
		const rejectedConfig = refused && {
			file: path.resolve(pass.root, refused.filePath),
			detail: refused.message,
		};
		// A cut-short run is `did-not-run` below, whatever it said first.
		if (rejectedConfig && outcome.kind === "ran")
			return finishParsedRun({
				tool: "rust-clippy",
				ctx,
				result,
				diagnostics,
				report,
				rejectedConfig,
			});

		// The shared outcome owner classifies every run: a timeout, signal or
		// spawn error is `did-not-run`, findings kept as `failed/did-not-run`,
		// nothing parsed as a `did-not-run` skip (#5411, #6383).
		if (outcome.kind !== "ran" && diagnostics.length === 0) {
			const toolFailed = skipUnlessToolRan("rust-clippy", {
				result,
				output: raw,
			});
			if (toolFailed) return toolFailed;
		}
		const cutShort = faultIfCutShort(result, diagnostics);
		if (cutShort) return cutShort;
		if (
			allDiagnostics.length === 0 &&
			!(outcome.status === 0 && hasRecognizedCargoOutput)
		) {
			// Non-parseable output
			return {
				status: "failed",
				diagnostics: [],
				semantic: "warning",
				rawOutput: raw.substring(0, 500),
			};
		}

		// #3751: `status` is the execution outcome, not a severity channel. clippy
		// ran and produced parseable output, so the run succeeded even when a
		// deny-level lint is present; severity lives in `semantic` and the
		// diagnostics. The dispatcher derives blocking from `semantic ===
		// "blocking"` (dispatcher.ts), never from `status`. `status: "failed"` is
		// reserved for the unparsable-output arm above — a genuine failure to
		// produce a usable result. Spawn failures remain failed with partial
		// diagnostics, after faultIfCutShort returns failed/did-not-run. No finding
		// for the edited file is clean: cargo printed its message stream above (or
		// findings for crate-mates only).
		if (report.kind === "unplaced")
			return finishParsedRun({
				tool: "rust-clippy",
				ctx,
				result,
				diagnostics: [],
				report,
			});
		if (!hasEntries(diagnostics)) {
			// #6733: a file no compiled target read was not analysed, and a test
			// build that failed elsewhere vouches for nothing.
			const succeeded = outcome.status === 0;
			if (widened && !succeeded) return skipped("build-failed");
			if (compiledFile(artifacts, absEdited, succeeded)) return cleanResult();
			return succeeded ? skipped("not-compiled") : skipped("build-failed");
		}
		return findingsResult(diagnostics, { status: "succeeded", semantic });
	},
};

/** A `compiler-artifact` record: the unit's root source and what it built. */
interface CargoArtifact {
	source: string | undefined;
	files: readonly string[];
}

/** The dep-info rustc wrote beside `built`, if it is there. */
function depInfoOf(built: string): string | undefined {
	const dir = dirname(built);
	const name = basename(built).replace(/\.[^.]+$/, "");
	// A build script is `build-script-build` in `<pkg>-<hash>/`; its dep-info
	// is `build_script_build-<hash>.d`. A library is `lib<name>-<hash>`.
	const stem = name.startsWith("build-script-")
		? `${name.replaceAll("-", "_")}-${basename(dir).split("-").at(-1)}`
		: name.replace(/^lib/, "");
	const depInfo = join(dir, `${stem}.d`);
	return fs.existsSync(depInfo) ? depInfo : undefined;
}

/**
 * Whether rustc read `file` in this run, from the dep-info it writes beside
 * each artifact cargo names, a cached unit's included. Its relative paths are
 * relative to the workspace root, which is what is left of the unit's root
 * source once the entry that names it is taken off. With no dep-info to read,
 * a successful run that built something is taken at its word, and a failed one
 * is not.
 */
function compiledFile(
	artifacts: readonly CargoArtifact[],
	file: string,
	succeeded: boolean,
): boolean {
	let read = false;
	for (const artifact of artifacts) {
		for (const built of artifact.files) {
			const depInfo = depInfoOf(built);
			if (!depInfo || !artifact.source) continue;
			// Each source also stands alone as `path:`, its spaces escaped as
			// `\ `. rustc puts that one `\` before every space and escapes no
			// other character, so a Windows separator before a space reads
			// `\\ ` and keeps its own `\`: unescape first, then swap.
			const sources = fs
				.readFileSync(depInfo, "utf8")
				.split("\n")
				.filter((line) => line.endsWith(":"))
				.map((line) =>
					line.slice(0, -1).replaceAll("\\ ", " ").replaceAll("\\", "/"),
				);
			const unit = artifact.source.replaceAll("\\", "/");
			const own = sources
				.filter((source) => unit === source || unit.endsWith(`/${source}`))
				.sort((a, b) => b.length - a.length)[0];
			if (own === undefined) continue;
			read = true;
			const root = unit.slice(0, unit.length - own.length) || ".";
			if (
				sources.some((source) => pathsEqual(path.resolve(root, source), file))
			)
				return true;
		}
	}
	// #6735: a run that built nothing (an unmet `required-features`) compiled
	// no file.
	return !read && succeeded && artifacts.length > 0;
}

/**
 * A JSON object line of the run's output. cargo names each one's `reason`;
 * stderr shares the stream, so an object without one is read past, as before.
 */
const CARGO_RECORD = {
	fields: {
		reason: { optional: "unknown" },
		filenames: { optional: { list: "string" } },
		target: { optional: { fields: { src_path: { optional: "string" } } } },
	},
} as const satisfies ReportShape;

/** The `reason`s cargo prints on every run, a clean one included. */
const CARGO_REASONS = new Set([
	"build-finished",
	"compiler-artifact",
	"compiler-message",
	"build-script-executed",
]);

/**
 * A `compiler-message` line: it carries the rustc diagnostic as `message`,
 * whose own `message` text a finding is never built without. A line without
 * them makes the stream unreadable (#6216); it was skipped, or read as a
 * finding with a made-up message, so a stream of only such lines read as a
 * clean crate. The fields the parser defaults stay optional: a `failure-note`
 * has no spans, and `code` is null for a plain rustc message.
 */
const CLIPPY_MESSAGE = {
	fields: {
		reason: "string",
		message: {
			fields: {
				code: { optional: { fields: { code: { optional: "string" } } } },
				message: "nonempty",
				level: { optional: "string" },
				spans: {
					optional: {
						list: {
							fields: {
								file: { optional: "string" },
								file_name: { optional: "string" },
								line_start: { optional: "number" },
								column_start: { optional: "number" },
								suggested_replacement: { optional: "string" },
								suggestion_applicability: { optional: "string" },
							},
						},
					},
				},
			},
		},
	},
} as const satisfies ReportShape;

type ClippySpan = NonNullable<
	ShapedReport<typeof CLIPPY_MESSAGE>["message"]["spans"]
>[number];

/**
 * #1802 fix round: the original review claimed rustc/clippy's top-level
 * `compiler-message.level` is genuinely two-valued (error/warning). A live
 * `cargo clippy --message-format=json` repro falsified that: rustc_errors's
 * `Level` serializes SIX values, and top-level messages with a real primary
 * span are NOT limited to error/warning —
 *
 *   - `"error"` — a hard compiler/lint error.
 *   - `"warning"` — the common clippy-lint case.
 *   - `"note"` — DOES appear as a top-level message with a non-empty primary
 *     span (repro: an erroneous-constant note pointing at the offending
 *     expression), not only as a `message.children[].level` annotation.
 *   - `"help"` — a top-level suggestion-carrying message.
 *   - `"failure-note"` — observed with an empty `spans` array, so it is
 *     already filtered out by the `if (!span) continue` guard below; no
 *     diagnostic is ever built from it. Verified, not assumed.
 *   - `"error: internal compiler error"` — an ICE. The old `level === "error"`
 *     exact-match ternary silently mapped this to `"warning"`, because the
 *     string doesn't equal `"error"` — an ICE must never be under-reported,
 *     so it is normalized to `"error"` here explicitly.
 *
 * `note`/`help` don't have a `"blocking"`-worthy tier of their own in the
 * four-valued `Diagnostic.severity`, so they land on the two quiet tiers:
 * `note` → `hint`, `help` → `info`. Blocking stays derived from the
 * *normalized* severity (not the raw string), which is what makes the ICE
 * case blocking too instead of silently passing.
 */
export function normalizeClippyLevel(
	raw: string | undefined,
): Diagnostic["severity"] {
	if (raw === "error") return "error";
	if (
		typeof raw === "string" &&
		raw.startsWith("error: internal compiler error")
	) {
		return "error";
	}
	if (raw === "note") return "hint";
	if (raw === "help") return "info";
	// "warning", "failure-note" (unreachable here, see above), and anything
	// unrecognized fall back to "warning" — the tier every clippy diagnostic
	// reported at before this fix.
	return "warning";
}

/**
 * Find a machine-applicable suggested replacement across the message's spans.
 * Clippy emits one diagnostic per warning but can attach the auto-fix to a
 * span other than the primary one (e.g. a fix that rewrites a use-site AND
 * removes the now-unused import). We treat the diagnostic as fixable if any
 * span carries a MachineApplicable suggestion — that's the applicability
 * level clippy promises is safe for `cargo clippy --fix` to apply without
 * human review.
 */
function findMachineApplicableSpan(
	spans: readonly ClippySpan[],
): ClippySpan | undefined {
	return spans.find(
		(s) =>
			typeof s.suggested_replacement === "string" &&
			s.suggestion_applicability === "MachineApplicable",
	);
}

/**
 * Every finding in cargo's JSON stream, whatever file it names. `null` is a
 * stream with no line cargo prints on every run (#6205 F11: a clean run prints
 * `compiler-artifact` and `build-finished` too), or one holding a
 * `compiler-message` the owner rejects; `EMPTY_REPORT` is a stream that names
 * no finding.
 */
export function parseClippyOutput(
	raw: string,
	fallbackPath: string,
	cargoDir: string | undefined,
	sink: ReportSink,
	artifacts: CargoArtifact[] = [],
): ReportAnswer<Diagnostic> {
	const diagnostics: Diagnostic[] = [];
	let cargoLines = 0;
	for (const line of raw.split("\n").filter((l) => l.trim())) {
		const entry = sink.json(line, CARGO_RECORD);
		if (!entry) continue;
		if (typeof entry.reason !== "string") continue;
		if (CARGO_REASONS.has(entry.reason)) cargoLines += 1;
		if (entry.reason === "compiler-artifact")
			artifacts.push({
				source: entry.target?.src_path ?? undefined,
				files: entry.filenames ?? [],
			});
		if (entry.reason !== "compiler-message") continue;
		const msg = sink.json(line, CLIPPY_MESSAGE);
		// A compiler-message the owner rejected makes the whole stream unreadable
		// (#6250 r5). Skipped, it left a crate-mate's message to keep the stream
		// readable, and the runner's filter to the edited file read it clean.
		if (!msg) return null;
		const message = msg.message;

		// Only include messages for this file or project-wide
		const spans = message.spans ?? [];
		const span = spans[0];
		if (!span) continue;

		const fixableSpan = findMachineApplicableSpan(spans);

		// span.file is relative to the package root; resolve to absolute when
		// the cargo dir is known so callers can filter by edited file (#265 B1).
		const rawFile = span.file || span.file_name;
		const { filePath, note } = cargoDir
			? reportedPath(toolBaseDir(cargoDir), rawFile, fallbackPath)
			: { filePath: rawFile || fallbackPath, note: "" };

		// #1802: preserve clippy's real six-level vocabulary instead of
		// collapsing it. See `normalizeClippyLevel` above for the verified
		// mapping and the repro that falsified the original "two-valued"
		// claim. Blocking is derived from the NORMALIZED severity so an ICE
		// (`"error: internal compiler error"`) is blocking too, not just an
		// exact-match `"error"` string.
		const normalizedSeverity = normalizeClippyLevel(message.level ?? undefined);
		diagnostics.push({
			id: `clippy-${message.code?.code || "unknown"}`,
			message: note + message.message,
			filePath,
			line: span.line_start || 0,
			column: span.column_start || 0,
			severity: normalizedSeverity,
			semantic: semanticFor(normalizedSeverity),
			tool: "rust-clippy",
			rule: message.code?.code ?? undefined,
			defectClass: "correctness",
			fixable: fixableSpan !== undefined,
			fixSuggestion: fixableSpan?.suggested_replacement ?? undefined,
		});
	}
	if (hasEntries(diagnostics)) return diagnostics;
	return cargoLines > 0 ? EMPTY_REPORT : null;
}

/**
 * #6735: a clippy.toml clippy cannot read fails the run with a
 * `compiler-message` whose span is that file.
 */
function configRefusal(all: readonly Diagnostic[]): Diagnostic | undefined {
	return all.find(
		(d) =>
			d.severity === "error" && CLIPPY_CONFIG_FILES.has(basename(d.filePath)),
	);
}

/** Why a failed `clippy --fix` refused its config, from the same report (#6839). */
export function clippyFixConfigRefusal(
	stdout: string,
	filePath: string,
	cargoDir: string,
): string | undefined {
	let all: readonly Diagnostic[] = [];
	readReport(stdout, (output, sink) => {
		const answer = parseClippyOutput(output, filePath, cargoDir, sink);
		if (answer !== null && answer !== EMPTY_REPORT) all = [...answer];
		return answer;
	});
	const refused = configRefusal(all);
	return refused && `${basename(refused.filePath)}: ${refused.message}`;
}

export default rustClippyRunner;
