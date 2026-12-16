/**
 * Rust clippy runner for dispatch system
 *
 * Runs `cargo clippy` for Rust files to catch common mistakes.
 */

import { toolAbsentSkip } from "./utils/runner-helpers.js";
import { isAbsolute, resolve } from "node:path";
import { pathsEqual } from "../../path-utils.js";
import { rustClient } from "../../rust-client.js";
import { safeSpawnAsync } from "../../safe-spawn.js";
import { stripAnsi } from "../../sanitize.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import { cleanResult, findingsResult, hasEntries } from "../types.js";
import { PRIORITY } from "../priorities.js";
import { resolveRunnerCwdWithReason } from "../../tool-cwd.js";
import { createCwdCachedProbe } from "./utils/runner-helpers.js";
import { spawnTimedOut } from "./utils/spawn-outcome.js";
import { faultIfCutShort, skipUnlessToolRan } from "./utils/tool-failure.js";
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

const rustClippyRunner: RunnerDefinition = {
	id: "rust-clippy",
	appliesTo: ["rust"],
	priority: PRIORITY.SPECIALIZED_ANALYSIS,
	timeoutMs: 90_000,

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
				return { status: "skipped", diagnostics: [], semantic: "none" };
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
			return { status: "skipped", diagnostics: [], semantic: "none" };
		}

		// Run cargo clippy on the package
		const result = await safeSpawnAsync(
			cargoExe,
			["clippy", "--message-format=json", "-q"],
			{
				timeout: 60000,
				cwd: cargoDir,
			},
		);

		// #6205 F11: no blank-output shortcut. `--message-format=json` makes cargo
		// print its JSON stream on every run, a clean one included (`compiler-
		// artifact`, `build-finished`; fixture rust-clippy/real, clean run), so
		// exit 0 with nothing printed is no report and goes to the unparsable arm
		// below. It was read as a clean file.
		const raw = stripAnsi(result.stdout + result.stderr);

		// Parse JSON output. span.file is relative to the package root, so pass
		// the cargo dir to resolve diagnostics to absolute paths for filtering.
		const allDiagnostics = parseClippyOutput(raw, ctx.filePath, cargoDir);
		const hasRecognizedCargoOutput = raw.split("\n").some((line) => {
			try {
				const reason = (JSON.parse(line) as { reason?: unknown } | null)
					?.reason;
				return (
					reason === "build-finished" ||
					reason === "compiler-artifact" ||
					reason === "compiler-message" ||
					reason === "build-script-executed"
				);
			} catch {
				return false;
			}
		});

		// Lint-style policy (#265 B1): `cargo clippy` compiles the whole crate, so
		// a crate-mate's pre-existing diagnostic must NOT fail the edited file's
		// turn. Filter to the edited file like golangci-lint — if the edited file
		// is clean, this turn succeeds even when siblings carry warnings/errors.
		// #3278: one seam for reported-path attribution — see javac.ts. This
		// member already had the right BASE (`parseClippyOutput` resolves
		// `span.file` against `cargoDir`); what it lacked was the on-disk
		// identity predicate.
		const absEdited = resolve(ctx.filePath);
		const diagnostics = allDiagnostics.filter((d) =>
			pathsEqual(resolve(cargoDir, d.filePath), absEdited),
		);
		const hasBlocking = diagnostics.some((d) => d.semantic === "blocking");
		const semantic = hasBlocking
			? "blocking"
			: diagnostics.length > 0
				? "warning"
				: "none";

		// A timeout is the budget ending the run: the cut-short rule every seam
		// runner follows (#5411), findings kept as `failed/did-not-run`, nothing
		// parsed as a `did-not-run` skip. It was `failed/timeout`.
		if (spawnTimedOut(result)) {
			// Nothing parsed leaves the seam's one `runner-empty-result` row, as
			// helm does; partial findings are kept as failed/did-not-run.
			const skipped =
				diagnostics.length === 0
					? skipUnlessToolRan("rust-clippy", { result })
					: null;
			const cut = skipped ?? faultIfCutShort(result, diagnostics);
			if (cut) return cut;
		}
		if (result.error || result.failure) {
			return {
				status: "failed",
				diagnostics,
				semantic,
				failureKind: "server_error",
				rawOutput: raw.substring(0, 500),
			};
		}

		if (
			allDiagnostics.length === 0 &&
			!(result.status === 0 && hasRecognizedCargoOutput)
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
		// produce a usable result. Spawn failures remain failed even when their
		// partial output contains parseable diagnostics, with failureKind preserving
		// the cause for consumers. No finding for the edited file is clean: cargo
		// printed its message stream above (or findings for crate-mates only).
		if (!hasEntries(diagnostics)) return cleanResult();
		return findingsResult(diagnostics, { status: "succeeded", semantic });
	},
};

interface ClippySpan {
	file?: string;
	file_name?: string;
	line_start?: number;
	column_start?: number;
	suggested_replacement?: string;
	suggestion_applicability?:
		| "MachineApplicable"
		| "MaybeIncorrect"
		| "HasPlaceholders"
		| "Unspecified";
}

interface ClippyMessage {
	code?: { code?: string };
	message?: string;
	level?: string;
	spans?: ClippySpan[];
}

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
	spans: ClippySpan[],
): ClippySpan | undefined {
	return spans.find(
		(s) =>
			typeof s.suggested_replacement === "string" &&
			s.suggestion_applicability === "MachineApplicable",
	);
}

export function parseClippyOutput(
	raw: string,
	fallbackPath: string,
	cargoDir?: string,
): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];
	const lines = raw.split("\n").filter((l) => l.trim());

	for (const line of lines) {
		try {
			const msg = JSON.parse(line) as {
				reason?: unknown;
				message?: ClippyMessage;
			} | null;
			if (msg?.reason !== "compiler-message") continue;

			const message = msg.message;
			if (!message) continue;

			// Only include messages for this file or project-wide
			const spans = message.spans ?? [];
			const span = spans[0];
			if (!span) continue;

			const fixableSpan = findMachineApplicableSpan(spans);

			// span.file is relative to the package root; resolve to absolute when
			// the cargo dir is known so callers can filter by edited file (#265 B1).
			const rawFile = span.file || span.file_name;
			const filePath = rawFile
				? cargoDir && !isAbsolute(rawFile)
					? resolve(cargoDir, rawFile)
					: rawFile
				: fallbackPath;

			// #1802: preserve clippy's real six-level vocabulary instead of
			// collapsing it. See `normalizeClippyLevel` above for the verified
			// mapping and the repro that falsified the original "two-valued"
			// claim. Blocking is derived from the NORMALIZED severity so an ICE
			// (`"error: internal compiler error"`) is blocking too, not just an
			// exact-match `"error"` string.
			const normalizedSeverity = normalizeClippyLevel(message.level);
			diagnostics.push({
				id: `clippy-${message.code?.code || "unknown"}`,
				message: message.message || "Clippy warning",
				filePath,
				line: span.line_start || 0,
				column: span.column_start || 0,
				severity: normalizedSeverity,
				semantic: semanticFor(normalizedSeverity),
				tool: "rust-clippy",
				rule: message.code?.code,
				defectClass: "correctness",
				fixable: fixableSpan !== undefined,
				fixSuggestion: fixableSpan?.suggested_replacement,
			});
		} catch {
			// Not a JSON line, skip
		}
	}

	return diagnostics;
}

export default rustClippyRunner;
