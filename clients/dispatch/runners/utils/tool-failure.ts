/**
 * One wording for a tool that produced no usable result, and the runner gate
 * that emits it to the degradation ledger (#1816).
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { readBoundedFile } from "../../../bounded-file-read.js";
import { incrementDegradationCount } from "../../../degradation-ledger.js";
import { truncateForLedger } from "../../../ledger-bounds.js";
import {
	type BaseDir,
	diskPathForSyscall,
	ownDiskPath,
	pathKeyOf,
	resolveReported,
	toolBaseDir,
} from "../../../path-types.js";
import type { SpawnResult } from "../../../safe-spawn.js";
import {
	cleanResult,
	type Diagnostic,
	type DispatchContext,
	faultResult,
	faultSkip,
	findingsResult,
	hasEntries,
	type RejectedConfig,
	type RunnerResult,
	type RunnerVerdict,
	skipped,
	type UncheckedVerdict,
	type VerdictFields,
} from "../../types.js";
import {
	type ClassifyRunOutcomeInput,
	classifyRunOutcome,
	firstOutputLine,
	processCutShort,
	type RunOutcome,
} from "./spawn-outcome.js";

export interface ToolFailureInput {
	/** The tool as a reader would name it: "vulture", "knip", "markdownlint". */
	tool: string;
	/** Process exit status, or `null` when none ever arrived. */
	status: number | null;
	/** Signal that killed the process. NAMED in the reason when present. */
	signal?: NodeJS.Signals | null;
	stderr?: string;
	stdout?: string;
	/** The tool's report artifact is absent, rather than its stdout empty. */
	reportMissing?: boolean;
	/**
	 * OUR output cap ended the run (#2100). Displaces the signal in the wording
	 * for the same reason the signal displaces a null exit status: it is the
	 * strongest available explanation, and it is the only one that names US as
	 * the cause rather than leaving the tool blamed for a SIGTERM we sent.
	 */
	outputCapped?: boolean;
	/**
	 * Extra discriminating identity to keep in the record — knip's binary
	 * source, the resolved command. Rendered as `key=value` inside the
	 * parenthesis after the tool name. Undefined values are dropped.
	 */
	fields?: Record<string, string | number | undefined>;
}

/**
 * What ended this run, as one clause, most specific cause first.
 *
 * A signal is a stronger explanation than the exit status, so it displaces a
 * `null` one rather than sitting beside it. Our own output cap is stronger
 * still: the signal it killed with is a detail of OUR decision, and naming that
 * signal alone reads as the tool misbehaving (#2100).
 */
function describeEnding(input: ToolFailureInput): string {
	if (input.outputCapped) return "was stopped at its output cap";
	if (input.signal) return `was killed by ${input.signal}`;
	if (input.status === null) return "did not run (spawn failure)";
	return `exited ${input.status}`;
}

/**
 * One wording for "this tool did not produce a usable result" (#1816).
 *
 * Before this, five reason builders spelled the same sentence five ways and
 * twelve sites truncated with their own literal, and NONE of them named the
 * signal — so a SIGKILLed tool read exactly like a clean exit 0. The wording
 * here is fixed, the truncation is the ledger's own `LEDGER_FIELD_MAX` policy
 * applied once at the end, and the signal is always named when present.
 *
 * Shape: `tool (k=v, k=v) <what happened> with <what was missing>: <detail>`
 */
export function formatToolFailure(input: ToolFailureInput): string {
	const entries = Object.entries(input.fields ?? {}).filter(
		([, value]) => value !== undefined && value !== "",
	);
	const identity = entries.length
		? `${input.tool} (${entries.map(([key, value]) => `${key}=${value}`).join(", ")})`
		: input.tool;

	const what = describeEnding(input);
	const missing = input.reportMissing ? "no report file" : "no output";
	const detail =
		firstOutputLine(input.stderr) ||
		firstOutputLine(input.stdout) ||
		"no stderr";

	return truncateForLedger(`${identity} ${what} with ${missing}: ${detail}`);
}

/**
 * `formatToolFailure` fed straight from a `classifyRunOutcome` verdict — the
 * path every migrated runner takes, so the outcome and the wording can never
 * disagree about the status or the signal.
 */
export function formatRunOutcomeFailure(
	tool: string,
	outcome: RunOutcome,
	fields?: ToolFailureInput["fields"],
): string {
	return formatToolFailure({
		tool,
		status: outcome.status,
		signal: outcome.signal,
		outputCapped: outcome.outputCapped,
		stderr: outcome.firstOutputLine,
		reportMissing: outcome.kind === "report-missing",
		fields: { outcome: outcome.kind, ...fields },
	});
}

/**
 * The migrated runners' one call: classify the spawn, and when the tool did
 * NOT run, record a bounded `runner-empty-result` row and hand back the
 * `skipped` verdict. Returns `null` when the tool ran, meaning "carry on and
 * parse".
 *
 * `incrementDegradationCount` keeps the record bounded — one latest-reason
 * entry per (kind, subject) with an exact event tally — so a permanently
 * broken tool costs one ledger row, not one per dispatched file. `subject` is
 * the tool id, which is the discriminating identity a reader needs: WHICH tool
 * is silently contributing nothing.
 */
export function skipUnlessToolRan(
	tool: string,
	input: ClassifyRunOutcomeInput,
	fields?: ToolFailureInput["fields"],
): RunnerVerdict | null {
	const outcome = classifyRunOutcome(input);
	const kind = outcome.kind;
	if (kind === "ran") return null;
	incrementDegradationCount({
		kind: "runner-empty-result",
		subject: tool,
		reason: formatRunOutcomeFailure(tool, outcome, fields),
	});
	return faultSkip(kind);
}

/**
 * The answer to a second question put to a tool that already ran: did it read
 * this file, or its config (#6735)? `undefined` when it did not answer; the
 * caller then skips as `read-unconfirmed`. The caller spawns the question with
 * `cooldown: false`, so a slow answer never pauses the tool itself.
 */
export function secondAnswer(
	tool: string,
	answer: SpawnResult,
	/** Answers a failing exit status may still give. */
	accept?: (answer: SpawnResult) => boolean,
): SpawnResult | undefined {
	if (!processCutShort(answer) && accept?.(answer)) return answer;
	if (skipUnlessToolRan(tool, { result: answer })) return undefined;
	return classifyRunOutcome({ result: answer }).status === 0
		? answer
		: undefined;
}

/**
 * The one rule for a run the process did not complete (killed, timed out,
 * spawn error, no exit status) whose output reached the parser anyway (#4130).
 * Call it right after the parse, before anything reads the diagnostics as a
 * verdict. A cut-short run is never `succeeded`, never `blocking_diagnostics`
 * and never a skip with no fault, whatever it printed before it was cut:
 *
 * - nothing parsed: `faultSkip("did-not-run")`.
 * - findings parsed: `failed` with the findings kept and `failureKind:
 *   "did-not-run"` (the rust-clippy shape). The kind is not
 *   `blocking_diagnostics`, so `hasUsableResult` is false and smoke fails the
 *   row, while the user still sees what the tool reported before it died.
 *
 * Returns `null` when the process completed: the caller carries on with its
 * own reading of the output. A runner that bails before it parses
 * (`skipUnlessToolRan`, a `result.error` guard) drops partial output and
 * returns `faultSkip` directly; that is the same rule with no findings kept.
 */
export function faultIfCutShort(
	result: SpawnResult,
	diagnostics: readonly Diagnostic[],
): RunnerVerdict | null {
	if (!processCutShort(result)) return null;
	if (diagnostics.length === 0) return faultSkip("did-not-run");
	const hasBlocking = diagnostics.some((d) => d.semantic === "blocking");
	return {
		status: "failed",
		diagnostics: [...diagnostics],
		semantic: hasBlocking ? "blocking" : "warning",
		failureKind: "did-not-run",
	};
}

/**
 * The record a runner leaves when its parser read NOTHING out of output the
 * tool did produce (#1948).
 *
 * `skipUnlessToolRan` covers the adjacent case: the tool produced no output at
 * all. The hole it leaves is the one that hid five parser bugs for months —
 * vale (#1933), taplo, stylelint, phpstan (#1946), sqlfluff. Each received a
 * real report, extracted zero diagnostics from it, and reported "succeeded, 0
 * diagnostics", which is byte-for-byte what a genuinely clean file records.
 * A reader could not answer "is this file clean, or did the parser fail?".
 *
 * THE RULE: record only when the exit status is NONZERO, the output handed to
 * the parser is non-empty, and the parse yielded zero diagnostics. A nonzero
 * exit is the tool asserting something is wrong; extracting nothing from that
 * assertion means our reader disagrees with the tool, and one of the two is
 * broken.
 *
 * Exit 0 with zero parsed is deliberately NOT recorded, even with non-empty
 * output: that is the overwhelmingly common clean save. Linters print summary
 * banners, empty JSON arrays, and progress noise on a clean run, so a row per
 * clean save would drown the ledger and bury the real signal. The one
 * exception is output that is no report of the tool (#5258, #6205: the
 * reading's `not-a-report`): `finishParsedRun` records it beside the unchecked
 * verdict it returns, and a runner whose tool prints a banner on a clean run
 * declares the form that admits it, so a clean save still records nothing.
 *
 * FALSE NEGATIVES this rule accepts, stated plainly:
 *   - A tool that reports findings under exit 0. `swiftlint` is the live
 *     example among the adopters: a warning-only run exits 0 and still writes
 *     a full JSON array, so a swiftlint parser break that never trips a
 *     nonzero exit stays invisible here. (`vale` also exits 0 on findings by
 *     default, but its actual #1933 break exited 1, so it is not the example.)
 *     This gap is deliberate and is NOT closed by adding an output-length
 *     threshold for exit 0. That class belongs to the captured-fixture lane —
 *     `tests/clients/dispatch/runners/captured-real-output.test.ts` pins each
 *     parser against real recorded binary output, which catches a broken
 *     parser directly instead of guessing from output size. A length
 *     threshold here would fire on every clean run of every tool that prints
 *     a summary banner.
 *   - A tool whose parser breaks only for a SUBSET of findings still reports
 *     the ones it can read, so `parsedCount` is nonzero and nothing records.
 *
 * FALSE POSITIVES it accepts: a runner that legitimately parses zero
 * diagnostics out of a failing run — `go-vet` exits nonzero for a SIBLING
 * file's problem and then filters to the edited file, and `terragrunt` does
 * the same across a unit directory. Such runners stay off this helper rather
 * than being special-cased inside it; see the runner-family registries in
 * `tests/clients/dispatch/runners/parsed-nothing-sweep.test.ts`.
 *
 * Bounded by `incrementDegradationCount`: one latest-reason entry per
 * (kind, subject) with an exact tally, so a permanently broken parser costs
 * ONE ledger row and not one per dispatched file. `subject` is the tool id
 * because a parser break is a property of the tool and our reader of it, not
 * of the project it ran in; aggregating on the tool keeps exactly the identity
 * a reader needs ("which tool is stuck") while staying bounded across every
 * workspace in the session.
 *
 * @returns true when a row was recorded.
 */
export function recordParsedNothing(input: {
	tool: string;
	/** Process exit status, or null when none arrived. */
	status: number | null;
	/** EXACTLY the string handed to the parser. */
	output: string;
	/** How many diagnostics the parser extracted from `output`. */
	parsedCount: number;
	/**
	 * The exit-0 case (#5258): the output is no report of this tool, so the
	 * clean verdict is withheld (`finishParsedRun`). The one status-0 row, and
	 * the one row for blank output (#6205 F13): a tool that always prints a
	 * report and printed nothing reached no verdict, and that verdict owes its
	 * record like any other.
	 */
	unreadable?: true;
	fields?: ToolFailureInput["fields"];
}): boolean {
	const { tool, status, output, parsedCount } = input;
	// Three conjuncts, one per clause of the rule above. Each is separately
	// load-bearing and separately tested: `parsedCount` keeps a run that DID
	// yield findings silent, `status` keeps the clean-save case silent (0 and a
	// never-arrived null alike — neither is a tool asserting a problem), and
	// `output` keeps "the tool said nothing at all" with `runner-empty-result`
	// rather than double-recording it here.
	if (parsedCount > 0) return false;
	if (!status && !(status === 0 && input.unreadable)) return false;
	const text = output ?? "";
	if (!text.trim() && !input.unreadable) return false;

	const entries = Object.entries(input.fields ?? {}).filter(
		([, value]) => value !== undefined && value !== "",
	);
	const identity = entries.length
		? `${tool} (${entries.map(([key, value]) => `${key}=${value}`).join(", ")})`
		: tool;

	incrementDegradationCount({
		kind: "runner-parsed-nothing",
		subject: tool,
		reason: truncateForLedger(
			`${identity} exited ${status} with ${text.length} chars of output but the parser read 0 diagnostics: ${
				firstOutputLine(text) || "no first line"
			}`,
		),
	});
	return true;
}

/** Type-only brand of a {@link ReportReading}: an ES private name, so only this module builds one. */
declare class OwnedReading {
	// oxlint-disable-next-line no-unused-private-class-members -- a type-only brand: the private name is the nominal type, never read at runtime (#6205).
	#owned: true;
}

/**
 * What a run's output was, as this module reads it (#5258, #6205). Only
 * {@link readReport} and {@link parseToolRun} build one (the brand refuses a
 * literal, a spread copy and a direct cast); `finishParsedRun` judges a clean
 * verdict from it, so a runner never states a reading itself.
 *
 * - `not-a-report`: nothing in the output is a report this tool prints (the
 *   parser answered `null`), the report holds a record that misses a field its
 *   parser declared required (#6216, {@link ReportSink.json}), or the tool
 *   always prints a report and printed nothing.
 * - `nothing`: a report that holds no entry at all, or blank output from a tool
 *   that prints nothing on a clean run.
 * - `entries`: a report that holds at least one finding, for this file or,
 *   in a run over more than the target, for another file ({@link ReportSink}).
 */
export type ReportReading = OwnedReading & {
	readonly kind: "not-a-report" | "nothing" | "entries" | "unplaced";
	/** The config refusal {@link parseToolRun} was given (#6475). */
	readonly rejectedConfig?: ConfigRejection;
};

function reading(
	kind: ReportReading["kind"],
	rejectedConfig?: ConfigRejection,
): ReportReading {
	// SAFETY: the brand is type-only (nothing exists at runtime); this module
	// is the one place a reading is minted, from the kinds it decided itself.
	return {
		kind,
		...(rejectedConfig && { rejectedConfig }),
	} as unknown as ReportReading;
}

/**
 * A parser's answer for a report it read that holds no entry for this file
 * (#6205). An empty list is never one: `[]`, `new Array()` or a loop that
 * matched nothing do not compile as an answer, so a parser that read nothing
 * cannot hand back a clean file by accident. Every reference outside this
 * module is a registered row of the clean-exit census, with the check above it
 * that proves the output is the tool's report.
 */
export const EMPTY_REPORT: unique symbol = Symbol("empty report");

/**
 * What a parser answers: the entries it read for this file, `EMPTY_REPORT`,
 * or `null` for output that is no report of the tool.
 */
export type ReportAnswer<D> = readonly [D, ...D[]] | typeof EMPTY_REPORT | null;

/**
 * One entry a tool printed about another file, its fields as printed (#6205
 * F32). The owner counts it only when it is a finding: `file` a non-empty
 * path, `line` a positive integer and `message` non-empty text. An entry with
 * less (an error that names no file, a wrapper's `{filepath, error}`) is no
 * finding about any file, so it never turns a failing run into a clean one.
 */
export interface OtherFileFinding {
	readonly file: unknown;
	readonly line: unknown;
	readonly message: unknown;
}

/**
 * The kind of one field a tool prints (#6216): `string` is any string, blank
 * included, and `text` a non-blank one: a field the tool's parser passed
 * through blank is `string`, so one blank message never makes a real report
 * unreadable (#6250 F2). `nonempty` is any string but an empty one: a field
 * whose master check refused only `""` keeps a whitespace-only value, and an
 * empty one still makes the report unreadable (#6250 r4). `number` is a finite
 * number, `line` a positive integer, `unknown` any value that is present.
 */
type FieldKind =
	| "string"
	| "text"
	| "nonempty"
	| "number"
	| "line"
	| "boolean"
	| "unknown";

/**
 * The shape of a tool's JSON report as its parser declares it (#6216): each
 * record names its required fields and their kinds. `optional` admits an
 * absent or null field, `nullable` a present one that may be null, `either`
 * any one of its shapes. A field the shape does not name is not read.
 */
export type ReportShape =
	| FieldKind
	| { readonly list: ReportShape }
	| { readonly map: ReportShape }
	| { readonly fields: { readonly [field: string]: ReportShape } }
	| { readonly optional: ReportShape }
	| { readonly nullable: ReportShape }
	| { readonly either: readonly ReportShape[] };

type OptionalFields<F> = {
	[K in keyof F]: F[K] extends { readonly optional: unknown } ? K : never;
}[keyof F];

/** The value a document of shape `S` holds once the owner has read it. */
export type ShapedReport<S> = S extends "string" | "text" | "nonempty"
	? string
	: S extends "number" | "line"
		? number
		: S extends "boolean"
			? boolean
			: S extends "unknown"
				? unknown
				: S extends { readonly list: infer E }
					? readonly ShapedReport<E>[]
					: S extends { readonly map: infer E }
						? { readonly [key: string]: ShapedReport<E> }
						: S extends { readonly fields: infer F }
							? {
									readonly [
										K in Exclude<keyof F, OptionalFields<F>>
									]: ShapedReport<F[K]>;
								} & {
									readonly [K in OptionalFields<F>]?: F[K] extends {
										readonly optional: infer E;
									}
										? ShapedReport<E> | null
										: never;
								}
							: S extends { readonly nullable: infer E }
								? ShapedReport<E> | null
								: S extends { readonly either: readonly (infer E)[] }
									? ShapedReport<E>
									: never;

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` is the container `shape` starts with (an array or an object). */
function sameContainer(value: unknown, shape: ReportShape): boolean {
	if (typeof shape === "string") return false;
	if ("either" in shape)
		return shape.either.some((branch) => sameContainer(value, branch));
	if ("list" in shape) return Array.isArray(value);
	if ("map" in shape || "fields" in shape) return isJsonObject(value);
	return false;
}

function conforms(value: unknown, shape: ReportShape): boolean {
	switch (shape) {
		case "string":
			return typeof value === "string";
		case "text":
			return typeof value === "string" && value.trim() !== "";
		case "nonempty":
			return typeof value === "string" && value !== "";
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "line":
			return Number.isInteger(value) && Number(value) >= 1;
		case "boolean":
			return typeof value === "boolean";
		case "unknown":
			return value !== undefined;
	}
	if ("optional" in shape)
		return (
			value === undefined || value === null || conforms(value, shape.optional)
		);
	if ("nullable" in shape)
		return value === null || conforms(value, shape.nullable);
	if ("either" in shape)
		return shape.either.some((branch) => conforms(value, branch));
	if ("list" in shape)
		return Array.isArray(value) && value.every((v) => conforms(v, shape.list));
	if (!isJsonObject(value)) return false;
	// Own fields only: `JSON.parse` builds plain objects, and an inherited
	// member (`constructor`) is no field the tool printed.
	const own = new Map(Object.entries(value));
	if ("map" in shape)
		return [...own.values()].every((v) => conforms(v, shape.map));
	return Object.entries(shape.fields).every(([field, fieldShape]) =>
		conforms(own.get(field), fieldShape),
	);
}

/** What {@link OtherFileFinding} must carry to count (#6205 F32). */
const OTHER_FILE_FINDING = {
	fields: { file: "text", line: "line", message: "text" },
} as const satisfies ReportShape;

/**
 * Handed to a parser with the output. It is the one way a parser reads a
 * tool's JSON (#6216) and the one way it says a finding was about another
 * file (#3295, #6205).
 */
export interface ReportSink {
	/**
	 * Reads `text` as a JSON document of `shape` (#6216). Text that is no JSON,
	 * or JSON whose top level is not the shape's container (an array for a
	 * `list`, an object for a `map` or `fields`), is no document of this shape:
	 * the answer is null and the parser may try another form. A document of
	 * the right container holding a record that misses a required field, or
	 * carries the wrong kind, at any depth, is a malformed report: the answer
	 * is null and the reading is no report whatever the parser answers next,
	 * so a dropped record can never leave a clean file behind.
	 */
	json<const S extends ReportShape>(
		text: string,
		shape: S,
	): ShapedReport<S> | null;
	/**
	 * The parser calls it for each finding it read and dropped because it
	 * names another file, so the reading can tell a report of other files from
	 * an empty one, and a nonzero exit with only such findings reads clean.
	 * Only a runner whose tool runs over more than the target (a package, a
	 * unit, a directory) calls it: a tool given one file has no other file to
	 * report on, so its failing run with nothing for the target is no verdict
	 * (#6205 F32).
	 */
	otherFile(finding: OtherFileFinding): void;
	/**
	 * Is `reported`, a path as the tool printed it, the file `target`? `base` is
	 * the folder that tool resolves its paths against (#6761). The one answer to
	 * "is this finding about this file" for every runner: when it kept no
	 * finding and no path it turned away names a file, the reading is
	 * `unplaced`, a run without an answer and never a clean file.
	 */
	isTarget(base: string, reported: string, target: string): boolean;
}

/**
 * The file a tool's report names. A relative name belongs to `ranIn`, the
 * folder the tool resolves its paths against; no name means `fallback`, the
 * file it was given (#6375). A refused network path also gets `fallback`, with
 * `note` naming it for the message, so the finding still shows and nothing
 * opens that path.
 */
export function reportedPath(
	ranIn: BaseDir,
	reported: string | null | undefined,
	fallback: string,
): { filePath: string; note: string } {
	if (!reported?.trim()) return { filePath: fallback, note: "" };
	const resolved = resolveReported(
		ranIn,
		reported,
		ownDiskPath(ranIn, fallback),
	);
	if (!resolved.ok)
		return {
			filePath: fallback,
			note: `[reported for network path ${reported}, not opened] `,
		};
	return { filePath: diskPathForSyscall(resolved.disk), note: "" };
}

/**
 * The answer of a parser that never claims an empty report: its entries, or
 * `null` when it read none. For a runner whose exit status is its verdict
 * (`statusIsVerdict`), or whose tool prints no report shape to read.
 */
export function entriesOnly<D>(list: readonly D[]): ReportAnswer<D> {
	return hasEntries(list) ? list : null;
}

/** A parser of one tool's report ({@link ReportAnswer}). */
export type ReportParser<D> = (
	output: string,
	sink: ReportSink,
) => ReportAnswer<D>;

export interface ReadReportOptions {
	/**
	 * The tool prints nothing at all on a clean run (its captured clean run in
	 * `tests/fixtures/runner-output/<runner>/` has empty stdout and stderr), so
	 * blank output is its empty report. Omitted, blank output is no report: a
	 * tool that always prints one and printed nothing reached no verdict (#6205
	 * F11). The tool-state matrix cell `empty output (exit 0)` holds each runner
	 * to its fixture.
	 */
	silentWhenClean?: true;
}

/**
 * The one reading of a tool's report (#5258, #6205): runs `parse` over
 * `output` and answers the diagnostics with the {@link ReportReading} that
 * `finishParsedRun` judges. Blank output never reaches the parser; the
 * `silentWhenClean` option alone decides it.
 */
export function readReport<D>(
	output: string,
	parse: ReportParser<D>,
	options: ReadReportOptions = {},
): { diagnostics: D[]; readonly report: ReportReading } {
	if (!output.trim())
		return {
			diagnostics: [],
			report: reading(options.silentWhenClean ? "nothing" : "not-a-report"),
		};
	let otherFiles = 0;
	let refused = 0;
	let malformed = false;
	const elsewhere: string[] = [];
	const parsed = parse(output, {
		json<const S extends ReportShape>(
			text: string,
			shape: S,
		): ShapedReport<S> | null {
			let value: unknown;
			try {
				value = JSON.parse(text) as unknown;
			} catch {
				// none: text that is no JSON is no document of this shape; the parser may read another form, and a run it reads nothing from leaves its one `runner-parsed-nothing` record.
				return null;
			}
			if (!sameContainer(value, shape)) return null;
			if (!conforms(value, shape)) {
				malformed = true;
				return null;
			}
			// SAFETY: `conforms` just checked every field the shape names, at
			// every depth, and `ShapedReport<S>` states exactly those fields.
			return value as ShapedReport<S>;
		},
		otherFile: (finding) => {
			if (conforms(finding, OTHER_FILE_FINDING)) otherFiles += 1;
		},
		isTarget: (base, reported, target) => {
			const folder = toolBaseDir(base);
			const asked = ownDiskPath(folder, target);
			const named = resolveReported(folder, reported, asked);
			// A refused path is no file of ours and is never looked at.
			if (!named.ok) {
				refused += 1;
				return false;
			}
			if (pathKeyOf(named.disk) === pathKeyOf(asked)) return true;
			elsewhere.push(diskPathForSyscall(named.disk));
			return false;
		},
	});
	// #6761: the disk is asked only when nothing was kept.
	if (
		(parsed === null || parsed === EMPTY_REPORT || parsed.length === 0) &&
		(elsewhere.length > 0 || refused > 0) &&
		!elsewhere.some((named) => existsSync(named))
	)
		return { diagnostics: [], report: reading("unplaced") };
	// #6216: a malformed record makes the report unreadable, whatever the
	// parser answers for the rest. Findings it read from another form of the
	// output still stand.
	if (malformed && parsed === EMPTY_REPORT)
		return { diagnostics: [], report: reading("not-a-report") };
	if (parsed === EMPTY_REPORT)
		return {
			diagnostics: [],
			report: reading(otherFiles > 0 ? "entries" : "nothing"),
		};
	// An empty list reached here only past the type (a cast): it is no claim.
	if (parsed === null || parsed.length === 0)
		return { diagnostics: [], report: reading("not-a-report") };
	return { diagnostics: [...parsed], report: reading("entries") };
}

/**
 * A line of the tool's report that is no finding for the target: a `Summary:`
 * or `note` line, or a finding about another file (#3295), which a tool given
 * one file never owes (#6205 F32).
 */
export const REPORT_LINE: unique symbol = Symbol("report line");

/**
 * The start of a finding line in every line-oriented report pi-lens reads: a
 * path, then `:<line>` and a separator (`a.md:3 `, `a.py:3:`, `C:\x\a.yaml:1:1:`).
 */
const FINDING_SHAPED = /^\s*(?:[A-Za-z]:)?[^\s:][^:]*:\d+(?::\d+)?[:\s]/;

/**
 * Reads a line-oriented report (#6205 F1). `readLine` answers a finding for
 * this file, {@link REPORT_LINE}, or `undefined` for a line its grammar cannot
 * read. The output is no report (`null`) when a
 * finding-shaped line went unread (a finding the grammar does not know, such
 * as a custom rule, must never vanish into a clean file) or when no line was
 * read at all. Other lines (banners, progress) are skipped.
 */
export function readReportLines<D>(
	raw: string,
	readLine: (line: string) => D | typeof REPORT_LINE | undefined,
): ReportAnswer<D> {
	const diagnostics: D[] = [];
	let read = 0;
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const answer = readLine(line);
		if (answer === undefined) {
			if (FINDING_SHAPED.test(line)) return null;
			continue;
		}
		read += 1;
		if (answer !== REPORT_LINE) diagnostics.push(answer as D);
	}
	if (read === 0) return null;
	// The lines read were report lines the runner's grammar names: the claim
	// sits at its `REPORT_LINE` answers.
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

export interface ParseToolRunOptions extends ReadReportOptions {
	fields?: ToolFailureInput["fields"];
	/**
	 * The exact string to hand the parser, when it differs from the string the
	 * outcome classifier judged (`input.output`, else stdout). `spellcheck`
	 * parses stdout+stderr but classifies on stdout alone, and changing what it
	 * classifies would widen its "did it run" verdict.
	 */
	parseOutput?: string;
	/**
	 * Which stream a tool's report arrives on (#5411). `"stdout-else-stderr"`:
	 * the report is stdout; stderr stands in only when stdout is empty and the
	 * run did not exit 0, so a failing tool's own error text still reaches the
	 * parser while a warning printed beside a valid report cannot corrupt it
	 * (real ruff prints its deprecation notice on stderr next to the JSON).
	 * The classifier and the parser judge the same string. Overrides
	 * `input.output` and `parseOutput`.
	 */
	parseStreams?: "stdout-else-stderr";
	/**
	 * The tool's own refusal of its config, as the runner read it. It wins over
	 * a failed run, which some versions exit with (#6475); a cut-short run stays
	 * `did-not-run`. It travels on `report` to `finishParsedRun`.
	 */
	rejectedConfig?: ConfigRejection | undefined;
}

export interface ParsedToolRun<D> {
	/** Non-null when the runner must return it verbatim and stop. */
	skipped: RunnerVerdict | null;
	diagnostics: D[];
	/** What the output was ({@link ReportReading}); hand it to `finishParsedRun`. */
	readonly report: ReportReading;
	/** True when this run tripped the #1948 rule above (record only, not a verdict). */
	parsedNothing: boolean;
}

/**
 * The one seam a runner uses to go from a spawn result to diagnostics (#1948).
 *
 * It composes the two gates that must BOTH hold before a runner may claim a
 * clean file: `skipUnlessToolRan` (the tool produced nothing — #1816) and
 * `recordParsedNothing` (the tool produced something the parser could not
 * read). Runners call this instead of calling `skipUnlessToolRan` and then
 * parsing on their own, so the second gate cannot be forgotten by whoever
 * writes runner 53. `tests/clients/dispatch/runners/parsed-nothing-sweep.test.ts`
 * enforces that.
 *
 * This seam records and hands back the diagnostics and the reading; the
 * VERDICT is `finishParsedRun`'s and no runner picks its own (#5411: vale,
 * swiftlint and spellcheck returned `succeeded`, taplo and detekt `skipped`).
 * The sweep enforces that too.
 */
export function parseToolRun<D>(
	tool: string,
	input: ClassifyRunOutcomeInput,
	parse: ReportParser<D>,
	options: ParseToolRunOptions = {},
): ParsedToolRun<D> {
	const streamed =
		options.parseStreams === undefined
			? undefined
			: stdoutElseStderr(input.result);
	const classified =
		streamed === undefined ? input : { ...input, output: streamed };
	const refused = options.rejectedConfig;
	const toolFailed =
		refused && !processCutShort(input.result)
			? null
			: skipUnlessToolRan(tool, classified, options.fields);
	if (toolFailed)
		return {
			skipped: toolFailed,
			diagnostics: [],
			report: reading("not-a-report"),
			parsedNothing: false,
		};

	const output =
		streamed ??
		options.parseOutput ??
		input.output ??
		input.result.stdout ??
		"";
	const { diagnostics, report } = readReport(output, parse, options);
	const parsedNothing = recordParsedNothing({
		tool,
		status: input.result.status ?? null,
		output,
		parsedCount: diagnostics.length,
		fields: options.fields,
	});
	return {
		skipped: null,
		diagnostics,
		report: reading(report.kind, refused),
		parsedNothing,
	};
}

/** `parseStreams: "stdout-else-stderr"` (#5411): see {@link ParseToolRunOptions}. */
function stdoutElseStderr(result: SpawnResult): string {
	const stdout = result.stdout ?? "";
	if (stdout.length > 0 || result.status === 0) return stdout;
	return result.stderr ?? "";
}

/**
 * The shared tail for CLI lint runners that spawn a tool, parse structured
 * findings, and map them to a result (#1839 consolidation).
 *
 * Thirteen runner files hand-rolled this branch and every copy had the same
 * defect: on a NONZERO exit whose output failed to parse (or parsed to
 * nothing), they reported `succeeded` with zero diagnostics — "we checked,
 * it's clean" — while the tool was saying it found problems or errored. The
 * garbage battery turned the shape up 79 times in one pass; this seam is the
 * single fix.
 *
 * Semantics:
 * - findings present        → `classify` decides (default: any blocking
 *                             diagnostic → `failed`/`blocking`, else
 *                             `succeeded`/`warning`). A `failed` verdict
 *                             carries `failureKind: "blocking_diagnostics"`
 *                             (`findingsResult` in types.ts, #3781).
 * - no findings, the reading ({@link ReportReading}) decides (#5258, #6205):
 *
 *   | reading       | exit 0                        | nonzero exit (or none) |
 *   | ------------- | ----------------------------- | ---------------------- |
 *   | not-a-report  | NOT checked:                  | failed/parser_error    |
 *   |               | `faultSkip("report-unreadable")` + one record;      |
 *   |               | `statusIsVerdict`: clean      |                        |
 *   | nothing       | clean `succeeded`/`none`      | failed/parser_error: a |
 *   |               |                               | tool that failed and   |
 *   |               |                               | reported no entry      |
 *   | entries       | clean                         | clean: findings about  |
 *   |               |                               | OTHER files (#3295) in |
 *   |               |                               | a run over more than   |
 *   |               |                               | the target (F32)       |
 *   | omitted       | not-a-report (only a `statusIsVerdict` runner may omit it) |
 *
 *   failed/parser_error is `failed` + one parse-error warning diagnostic,
 *   `failureKind: "parser_error"` (not findings, #3796), never clean (#1781
 *   shape). A runner whose tool legitimately exits nonzero on a clean file
 *   must normalize the status BEFORE calling this.
 */
interface FinishParsedRunFields {
	/** The tool as a reader would name it — used in the parse-error finding. */
	tool: string;
	/** Only `filePath` is read from the context. */
	ctx: Pick<DispatchContext, "filePath">;
	/** The spawn result whose exit/output the findings came from. */
	result: {
		status?: number | null;
		stdout?: string | undefined;
		stderr?: string | undefined;
	};
	diagnostics: Diagnostic[];
	/**
	 * The one known-good form for an exit-0 run (#5258): the tool's exit status
	 * IS its clean answer and what it prints beside it is free-form (a
	 * compiler's notes, a build banner, a metrics summary), so zero findings at
	 * exit 0 is clean whatever the bytes. Only a tool whose captured clean run
	 * (`tests/fixtures/runner-output/<runner>/*.captured.json`) prints such
	 * text may pass it; `tests/helpers/status-verdict-runners.ts` lists each user
	 * and the fixture line that justifies it, and
	 * `tests/clients/dispatch/clean-exit-census.test.ts` keeps the two in step. A nonzero exit is
	 * unaffected: that arm still judges the reading. A runner that sets it may
	 * omit `report`, which then reads as no report.
	 */
	statusIsVerdict?: true;
	/**
	 * Override the default findings mapping when the runner's convention
	 * differs (e.g. phpstan always reports `failed`/`blocking`). Receives the
	 * non-empty diagnostics array.
	 */
	classify?: (
		diagnostics: Diagnostic[],
	) => Pick<RunnerResult, "status" | "semantic">;
	/**
	 * `false`: the run never analysed this file (the tool's own ignore setting
	 * excluded it, or it matched no file). A clean reading is then a stated
	 * skip, never a checked and clean file (#6733). Absent: the tool analysed it.
	 */
	analysed?: boolean | undefined;
	/**
	 * The tool rejected its config (#6735). The run is then never a clean file:
	 * no findings is a stated skip, and findings (a run on default settings)
	 * are delivered beside the dispatcher's notice.
	 */
	rejectedConfig?: ConfigRejection | undefined;
}

/** What a runner saw: the config file, if the tool named it, and its own words. */
export interface ConfigRejection {
	file?: string | undefined;
	detail: string;
}

function rejectedConfigFacts(
	tool: string,
	cwd: string,
	{ file, detail }: ConfigRejection,
): RejectedConfig {
	const line = firstOutputLine(detail, 200) || "no detail";
	// A file we cannot read, or a huge one: the tool's own words identify it.
	const content =
		(file ? readBoundedFile(path.resolve(cwd, file)).text : undefined) ??
		`${tool}\0${line}`;
	const key = createHash("sha1").update(content).digest("hex");
	incrementDegradationCount({
		kind: "runner-empty-result",
		subject: tool,
		reason: `${tool} rejected ${file ?? "its config"}: ${line}`,
	});
	return { ...(file && { file }), detail: line, key };
}

/**
 * `report` is the owner's reading: `run.report` from {@link parseToolRun} or
 * {@link readReport}, never a value the runner builds (its type is branded).
 * Only a runner whose exit status is its verdict may omit it.
 */
export type FinishParsedRunInput = FinishParsedRunFields &
	(
		| { report: ReportReading; statusIsVerdict?: true }
		| { report?: ReportReading; statusIsVerdict: true }
	);

export function finishParsedRun(input: FinishParsedRunInput): RunnerVerdict {
	const raw = `${input.result.stdout ?? ""}${input.result.stderr ?? ""}`;
	const status = input.result.status ?? null;

	const refusal = input.report?.rejectedConfig ?? input.rejectedConfig;
	const rejectedConfig =
		refusal &&
		rejectedConfigFacts(input.tool, path.dirname(input.ctx.filePath), refusal);
	if (rejectedConfig && !hasEntries(input.diagnostics))
		return { ...skipped("config-rejected"), rejectedConfig };

	if (!hasEntries(input.diagnostics)) {
		// #6205: no reading is no report. A status-verdict runner's blank output
		// at a nonzero exit is a parse error, never the clean file it read as.
		const kind = input.report?.kind ?? "not-a-report";
		if (status !== 0 && kind !== "entries") {
			const message =
				kind === "nothing"
					? `${input.tool} exited ${status} but its report named no finding`
					: `${input.tool} exited ${status} but its output could not be parsed`;
			return faultResult(
				{ kind: "parser_error", failureMessage: message },
				{
					id: `${input.tool}:parse-error:1`,
					message,
					filePath: input.ctx.filePath,
					line: 1,
					column: 1,
					tool: input.tool,
				},
			);
		}
		// #5258: exit 0 is a clean answer only for a report the runner read, a
		// silent tool's blank output (`silentWhenClean`), or a tool whose status
		// alone is the answer.
		// A nonzero exit with no report returned above, so this is exit 0.
		// #6761: `unplaced` is no answer whatever the exit status says.
		if (
			kind === "unplaced" ||
			(kind === "not-a-report" && !input.statusIsVerdict)
		) {
			recordParsedNothing({
				tool: input.tool,
				status,
				output: raw,
				parsedCount: 0,
				unreadable: true,
			});
			return faultSkip("report-unreadable");
		}
		if (input.analysed === false) return skipped("no-files-matched");
		return cleanResult();
	}

	const fields = rejectedConfig ? { rejectedConfig } : {};
	const mapped = input.classify?.(input.diagnostics);
	if (mapped) {
		return findingsResult(input.diagnostics, mapped, fields);
	}
	const hasBlocking = input.diagnostics.some((d) => d.semantic === "blocking");
	return findingsResult(
		input.diagnostics,
		{
			status: hasBlocking ? "failed" : "succeeded",
			semantic: hasBlocking ? "blocking" : "warning",
		},
		fields,
	);
}

/**
 * A package that did not build, judged as far as one file alone can be
 * (#6775): most checks do not run behind a compile error, so the file is not
 * checked; what was found is delivered.
 */
export function notWhollyBuilt(verdict: RunnerVerdict): RunnerVerdict {
	const { diagnostics, semantic } = verdict;
	return { ...skipped("build-failed"), diagnostics, semantic };
}

/** Type-only brand of a completed {@link LaneCheck}: an ES private name, so a literal cannot state one. */
declare class OwnedCheck {
	// oxlint-disable-next-line no-unused-private-class-members -- a type-only brand: the private name is the nominal type, never read at runtime (#5258).
	#owned: true;
}

/**
 * How an in-process lane's check of this file ended (#5258): the counterpart
 * of {@link ReportReading} for a lane with no exit status and no report (the
 * language server, tree-sitter, the fact rules). `completed` is the positive
 * proof that the lane's check of this file's kind ran to its end on these
 * bytes, and only {@link checkCompleted} states it. An unchecked check carries
 * the verdict the lane answers instead, which is never `succeeded`
 * ({@link UncheckedVerdict}): a skip with its stated reason, a fault, or a
 * `deferred` run whose findings may still arrive.
 */
export type LaneCheck =
	| (OwnedCheck & { readonly completed: true })
	| {
			readonly completed: false;
			readonly unchecked: UncheckedVerdict;
	  };

/**
 * The one claim that a lane's check completed. Every call is a registered row
 * of `tests/clients/dispatch/clean-exit-census.test.ts` with the evidence above
 * it: the language server's confirmed answer for these bytes, a tree the
 * queries ran over, every applicable rule's facts present.
 */
export function checkCompleted(): LaneCheck {
	// SAFETY: the brand is type-only (nothing exists at runtime); this is its one mint.
	return { completed: true } as unknown as LaneCheck;
}

/** A check that did not complete, and what the lane answers instead. */
export function checkUnchecked(unchecked: UncheckedVerdict): LaneCheck {
	return { completed: false, unchecked };
}

export interface FinishLaneRunInput {
	check: LaneCheck;
	findings: readonly Diagnostic[];
	/** Fields the verdict carries beside its status (a coverage note, an out-of-scope carry). */
	fields?: VerdictFields;
	/**
	 * Override the default findings mapping (blocking findings fail the run,
	 * the rest succeed). Receives the non-empty findings.
	 */
	classify?: (
		findings: [Diagnostic, ...Diagnostic[]],
	) => Pick<RunnerResult, "status" | "semantic">;
}

/**
 * The one place an in-process lane's answer is built (#5258), as
 * {@link finishParsedRun} is for a CLI runner:
 *
 * | findings | check completed                | check unchecked               |
 * | -------- | ------------------------------ | ----------------------------- |
 * | none     | clean `succeeded`              | the lane's unchecked verdict  |
 * | some     | the findings                   | the findings, `inconclusive`  |
 *
 * Findings are kept either way (they were read), but an unchecked check never
 * retires a recorded blocker (`inconclusive`, `reachedNoVerdict`). A lane
 * cannot return the clean arm without {@link checkCompleted}.
 */
export function finishLaneRun(input: FinishLaneRunInput): RunnerVerdict {
	const { check, findings } = input;
	if (!hasEntries(findings)) {
		if (check.completed) return cleanResult(input.fields);
		// A blocker seen outside the edit is still observed by an unchecked run.
		const outOfEditScope = input.fields?.outOfEditScope;
		return outOfEditScope
			? { ...check.unchecked, outOfEditScope }
			: check.unchecked;
	}
	const hasBlocking = findings.some((d) => d.semantic === "blocking");
	const mapped = input.classify?.(findings) ?? {
		status: hasBlocking ? "failed" : "succeeded",
		semantic: hasBlocking ? "blocking" : "warning",
	};
	return findingsResult(
		findings,
		mapped,
		check.completed ? input.fields : { ...input.fields, inconclusive: true },
	);
}
