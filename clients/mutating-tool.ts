/**
 * The inbound mutation-classification seam (#2423).
 *
 * ## Why this module exists
 *
 * Before this seam, every producer in pi-lens decided "is this event a file
 * mutation?" by comparing `event.toolName` against the string literals
 * `"write"` and `"edit"`. Fifteen call sites across `runtime-tool-call.ts`,
 * `runtime-tool-result.ts`, `read-guard-tool-lines.ts`,
 * `runtime-coordinator.ts`, `read-guard.ts` and `agent-behavior-client.ts` each
 * made that decision on their own, so a host or extension that registered an
 * edit tool under ANY other name was dropped before the first bookkeeping
 * call: no read-guard preflight, no `turn-state.json` entry, no deferred
 * autofix, no format at `agent_settled`, no change-log receipt.
 *
 * The READ side already solved the same problem twice — `details.searchReads`
 * is consumed by SHAPE for any tool (#169), and `clients/read-bridge.ts` lets
 * an out-of-band producer record a read directly (#1265). This module plus
 * `clients/mutation-bridge.ts` is the mutation-side equivalent.
 *
 * ## The contract
 *
 * `classifyMutatingTool(event, ctx)` is THE way to ask whether an event mutates
 * a file. It answers with a {@link MutatingToolClassification} or `undefined`;
 * no consumer compares a tool name to `"write"` or `"edit"` itself.
 * `tests/clients/mutating-tool-classification.test.ts` greps `clients/` and
 * fails when such a literal comparison reappears outside this file.
 *
 * Three recognition tiers, applied in this order:
 *
 * 1. **The built-in table** — pi's own `write` and `edit`. Behavior is
 *    unchanged, and `write` short-circuits because its shape is unambiguous.
 * 2. **The shape-adapter registry** ({@link MUTATION_SHAPE_ADAPTERS}), promoted
 *    out of `resolveHashlineEditInput`. An adapter recognizes an INPUT SHAPE,
 *    not a name, so a third-party tool called `replace` or `insert` is
 *    classified on the strength of its arguments. Order is deterministic and
 *    the first non-`undefined` result wins.
 * 3. **The mutation bridge** (`clients/mutation-bridge.ts`) — an in-process
 *    producer that already knows it mutated a file calls `recordMutation` and
 *    gets a `provenance: "bridge"` classification from
 *    {@link classifyBridgeMutation}.
 *
 * ## Telemetry
 *
 * Every adapter stamps its own `source` discriminator into the existing
 * `touched_lines_detected` and `edit_preflight_blocked` read-guard events, so a
 * production log says WHICH shape resolved a range. Adapters log only when the
 * caller supplies `ctx.filePath`. A path-resolution call runs before the path
 * is known, passes no context, and stays silent, exactly as the pre-seam code
 * did.
 *
 * ## Deliberately not here
 *
 * A declarative `tools.mutating` catalog entry and the `FormatQueuedPayload.tool`
 * widening are public-API decisions and belong to the #2421 and #2415 program.
 *
 * ## The fourth tier lives elsewhere (#2430)
 *
 * Recognition tiers 1–3 are finite; the population of third-party edit tools is
 * not. `clients/observed-mutation.ts` therefore WATCHES an unclassified call —
 * a bounded disk diff around it — and `clients/mutation-attribution.ts`
 * remembers what that watching proved. This module consults that memory as tier
 * 4 ({@link MutationProvenance} `"learned"`), so a tool observed once is
 * classified by name from then on with no snapshot at all. The observation
 * itself, and the `agent_settled` sweep for tools that name no path, stay in
 * those modules: this one is the classifier, not the observer.
 */
import { BoundedFifoMap } from "./bounded-cache.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import {
	type HashlineAnchorFailure,
	resolveHashlineAnchor,
} from "./hashline-anchor.js";
import { lookupLearnedMutatingTool } from "./mutation-attribution.js";
import {
	boundedIndexesForCount,
	createReadGuardEditBatchSummary,
	logReadGuardEvent,
	type ReadGuardEditBatchSummary,
} from "./read-guard-logger.js";
import type { LineageHandle } from "./session-scope.js";

/**
 * What the mutation does to the file, independent of the tool's name.
 *
 * - `write` — the whole file is authored or replaced. No prior read is
 *   required, and the autofix pass may run immediately.
 * - `edit` — part of the file changes. The read-before-edit guard applies and
 *   the autofix pass is DEFERRED to `agent_settled`, because a partial edit is
 *   usually one of several and formatting between them fights the agent.
 *
 * An edit-shaped tool pi-lens does not otherwise know defaults to `edit`, the
 * safe timing.
 */
export type MutationKind = "write" | "edit";

/** How the classification was reached. */
type MutationProvenance =
	/** `event.toolName` is in the built-in table. */
	| "builtin"
	/** A synthetic write pi-lens derived from a bash command (#168, #2000). */
	| "bash-derived"
	/** A shape adapter recognized the input of a tool pi-lens does not name. */
	| "declared"
	/** An in-process producer recorded it through `clients/mutation-bridge.ts`. */
	| "bridge"
	/**
	 * #2430: nothing recognized the tool, but the observational net diffed the
	 * disk around the call and SAW the change. This is the first-call verdict —
	 * evidence, not recognition.
	 */
	| "observed"
	/**
	 * #2430: a previous observation attributed this tool name as mutating, in
	 * this session or in a persisted attribution from an earlier one, so the
	 * call is classified with no snapshot at all.
	 */
	| "learned"
	/**
	 * #2430: no tool call could be blamed. The `agent_settled` sweep found the
	 * file's content had drifted from the last baseline pi-lens took.
	 */
	| "settled-sweep";

/**
 * Line information an adapter resolved from a tool's input.
 *
 * Structurally a subset of `GuardLineResult` (`read-guard-tool-lines.ts`), so
 * an adapter result reaches the guard verbatim. It is declared here rather than
 * imported so this module has no dependency, not even a type one, on the
 * consumer that imports it.
 */
interface MutationLineResult {
	touchedLines: [number, number] | undefined;
	/**
	 * #3650: the raw target path the adapter read from its own shape,
	 * unresolved, exactly as the tool spelled it. Omitted when the adapter
	 * names no path, so the classifier falls back to the static field list.
	 */
	path?: string;
	/**
	 * Per-range detail for an edit, including a single range; the guard checks
	 * each one and a range-only producer needs it when `touchedLines` is absent.
	 */
	editRanges?: [number, number][];
	preflightError?: string;
	editBatchSummary?: ReadGuardEditBatchSummary;
	/**
	 * Why an adapter that RECOGNIZED the shape could not name the lines. It is a
	 * report, not a verdict: the mutation is still classified, and the caller
	 * proceeds exactly as it does for a host edit whose schema it cannot read.
	 */
	unresolvedReason?: string;
}
/** Optional context an adapter uses for telemetry and file probing. */
export interface MutatingToolContext {
	/** Resolved absolute path. When it is absent, adapters do not log. */
	filePath?: string;
	sessionId?: string;
	correlationId?: string;
	/**
	 * "Answer the shape question only." An adapter must not read the file and
	 * must not log.
	 *
	 * The `tool_result` side sets this (#2423 review round 1, finding F5). By
	 * then the edit HAS been applied, so resolving an anchor against the file on
	 * disk would resolve it against post-edit content — and re-running the
	 * adapter's telemetry there logged a second `touched_lines_detected` for
	 * every edit, plus an `edit_preflight_blocked` for edits that were never
	 * blocked. The ranges the tool_call side resolved are carried forward by
	 * `toolCallId` instead.
	 */
	recognizeOnly?: boolean;
}

/**
 * Recognizes one tool-input SHAPE. Returns `undefined` when the input is not
 * its shape, so the registry falls through to the next adapter.
 */
type ShapeAdapter = (
	input: Record<string, unknown>,
	ctx: MutatingToolContext,
) => MutationLineResult | undefined;

/** One registry entry. */
export interface MutationShapeAdapter {
	/** Stable identity, used by the mutation-proof tests and in reports. */
	readonly name: string;
	/** What a match means for timing and for the read-before-edit guard. */
	readonly kind: MutationKind;
	readonly resolve: ShapeAdapter;
}

/** The answer `classifyMutatingTool` gives. */
export interface MutatingToolClassification {
	/** The tool name as the host reported it. */
	toolName: string;
	/** Path the tool targets, unresolved, as the tool spelled it. */
	path: string | undefined;
	kind: MutationKind;
	touchedLines?: [number, number];
	editRanges?: [number, number][];
	authorshipUnknown?: boolean;
	preflightError?: string;
	editBatchSummary?: ReadGuardEditBatchSummary;
	/** Set when an adapter recognized the shape but could not name the lines. */
	unresolvedReason?: string;
	provenance: MutationProvenance;
	/** Adapter that resolved the lines. `undefined` for a built-in shape. */
	source?: string;
}

/**
 * pi's own mutating tools. This table is the ONLY place those two names are
 * compared against an event.
 */
const BUILTIN_MUTATING_TOOLS: ReadonlyMap<string, MutationKind> = new Map<
	string,
	MutationKind
>([
	["write", "write"],
	["edit", "edit"],
]);

/**
 * Header marker for an adapter's blocking verdict. Identical to the marker the
 * promoted `resolveHashlineEditInput` used, so the agent-facing text does not
 * change. It is a constant because this module's delivery surface is registered
 * in `clients/finding-delivery-gate.ts`.
 */
const BLOCKED_MARKER = "\u{1F534} BLOCKED —";

/**
 * `true` when the NAME alone identifies a pi built-in mutating tool.
 *
 * Name-only consumers use this: the agent-behavior heuristics see a tool name
 * and a path but never the event. It cannot see a third-party tool, because
 * that needs the input shape, so a consumer takes `classifyMutatingTool`'s
 * answer wherever the event is in hand.
 */
export function isMutatingToolName(toolName: string): boolean {
	return BUILTIN_MUTATING_TOOLS.has(toolName);
}

/** Built-in mutating tool names, for reports and tests. */
export function getBuiltinMutatingToolNames(): string[] {
	return [...BUILTIN_MUTATING_TOOLS.keys()];
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object"
		? (value as Record<string, unknown>)
		: {};
}

/**
 * Path field, in a fixed order. `path` is pi's spelling; `filePath` and
 * `file_path` are the two spellings third-party edit tools use in practice;
 * `file` is the alias pi-lens's own single-file tools accept beside `path`
 * (#5041), so `lsp_navigation {file}` arms and credits like `{path}` (#5047 F4).
 *
 * Exported for #2430: the observational net arms only for a call whose input
 * carries a path-shaped field, and it must ask that question with the SAME
 * field list the seam classifies with — a second spelling list would arm on
 * inputs the seam cannot resolve, and miss ones it can.
 */
function resolveMutationPath(
	input: Record<string, unknown>,
): string | undefined {
	for (const key of ["path", "filePath", "file_path", "file"]) {
		const value = input[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

/**
 * The path-shaped field on an event's input, or `undefined` (#2430).
 *
 * This is the arming predicate for the observational net. It deliberately
 * answers only "does this input name a file", never "does this tool mutate" —
 * the whole point of the net is that the second question has no static answer.
 */
export function readMutationPathField(event: unknown): string | undefined {
	return resolveMutationPath(asRecord((event as { input?: unknown })?.input));
}
/**
 * #3650: this helper owns the bookkeeping `tool_result` path (the value
 * `handleToolResult` feeds written-this-session, deferred formatting, and
 * post-mutation diagnostics). The `tool_result_received` latency marker keeps
 * its own label-only cascade in `index.ts`; this helper does not answer for it.
 *
 * Precedence: pi's own `path` spelling wins first — that fast path keeps the
 * common case to a single field read with no adapter probing, and it assumes
 * no registered adapter declares `path` (none does today; such an adapter
 * would agree with `classifyMutatingTool` below, which prefers the
 * adapter-declared path). Otherwise the event is classified with
 * `recognizeOnly: true` (the edit already landed; adapters must not read
 * the file or log) and the classification's path — adapter-declared first,
 * then the static `path`/`filePath`/`file_path` fallback — is returned.
 *
 * Non-mutating events keep today's value: `read` carries `input.path` (fast
 * path, unchanged), and an unrecognized shape without `input.path` answers
 * `undefined`, exactly as the hardcoded `.path` read did before.
 */
export function readToolResultPathField(event: unknown): string | undefined {
	const input = asRecord((event as { input?: unknown })?.input);
	for (const key of ["path", "file"]) {
		const ownPath = input[key];
		if (typeof ownPath === "string" && ownPath.length > 0) return ownPath;
	}
	return classifyMutatingTool(event, { recognizeOnly: true })?.path;
}

/**
 * Parse a `pi-hashline-readmap` anchor (`"42"` or `"42: some code"`) to its
 * 1-based line. Moved here from `read-guard-tool-lines.ts` with the adapters
 * that use it.
 *
 * This is the READMAP form and it is decimal. `pi-hashline-edit-pro` is a
 * different extension with a different addressing scheme — a bare three-char
 * base62 anchor — handled by `clients/hashline-anchor.ts`. Do not reach for
 * this function there.
 */
function parseHashlineAnchor(anchor: unknown): number | undefined {
	if (typeof anchor !== "string") return undefined;
	const trimmed = anchor.trim();
	const separator = trimmed.indexOf(":");
	const lineText = separator === -1 ? trimmed : trimmed.slice(0, separator);
	if (!/^\d+$/.test(lineText)) return undefined;
	const line = Number(lineText);
	return Number.isInteger(line) && line > 0 ? line : undefined;
}

/**
 * Bounding box plus per-range detail for an edit. A single range is kept: the
 * guard's range-only producers consume `editRanges` when they report no box.
 */
function combineRanges(ranges: [number, number][]): MutationLineResult {
	const starts = ranges.map(([start]) => start);
	const ends = ranges.map(([, end]) => end);
	return {
		touchedLines: [Math.min(...starts), Math.max(...ends)],
		editRanges: ranges.length > 0 ? ranges : undefined,
	};
}

/**
 * A 1-indexed closed `[start, end]` line range. The one range check every
 * producer shares: `clients/mutation-bridge.ts`'s v1 entries,
 * `clients/io-bridge.ts`'s v2 facets (#3654), and the resolved-range adapter
 * below (#5920). It lives here because the bridge imports this module. The
 * end, and so the start, must be a safe integer: a bridge read can hash the
 * lines of its range, the read guard steps `lineNo += 1` from one hashed line
 * to the next, and at 2 ** 53 that stops advancing (#5920).
 */
export function isValidRange(value: unknown): value is [number, number] {
	if (!Array.isArray(value) || value.length !== 2) return false;
	const [start, end] = value;
	return (
		typeof start === "number" &&
		typeof end === "number" &&
		Number.isInteger(start) &&
		Number.isSafeInteger(end) &&
		start >= 1 &&
		end >= start
	);
}

/**
 * Shared blocking result for an adapter that recognized its shape but could not
 * resolve every operation to a range. Blocking is the safe outcome: an edit
 * whose target lines are unknown cannot be checked against what the agent read.
 *
 * Every blocking verdict ends with one concrete next-action line so the agent
 * recovers in a single turn (#328).
 */
export function blockedByAdapter(args: {
	adapterSource: string;
	reasonKind: string;
	title: string;
	errors: string[];
	operationCount: number;
	retryHint: string;
	ctx: MutatingToolContext;
}): MutationLineResult {
	const indexes = boundedIndexesForCount(args.operationCount);
	const editBatchSummary = createReadGuardEditBatchSummary({
		requestedIndexes: indexes,
		requestedTotal: args.operationCount,
		rejectedReasons: indexes.map((index) => ({
			index,
			code: "preflight_blocked" as const,
		})),
		rejectedTotal: args.operationCount,
		durationMs: 0,
		terminalStatus: "blocked",
	});
	if (args.ctx.filePath && !args.ctx.recognizeOnly) {
		logReadGuardEvent({
			event: "edit_preflight_blocked",
			correlationId: args.ctx.correlationId,
			sessionId: args.ctx.sessionId,
			filePath: args.ctx.filePath,
			metadata: {
				tool: "edit",
				source: args.adapterSource,
				reasonKind: args.reasonKind,
				operationCount: args.operationCount,
				errorCount: args.errors.length,
				errors: args.errors.slice(0, 10),
			},
		});
		logReadGuardEvent({
			event: "edit_batch_summary",
			correlationId: args.ctx.correlationId,
			filePath: args.ctx.filePath,
			metadata: { tool: "edit", editBatchSummary },
		});
	}
	return {
		touchedLines: undefined,
		preflightError: `${BLOCKED_MARKER} ${args.title}\n\n${args.errors.join("\n")}\n\n${args.retryHint}`,
		editBatchSummary,
	};
}

function logTouchedLines(args: {
	adapterSource: string;
	result: MutationLineResult;
	operationCount: number;
	ctx: MutatingToolContext;
	extra?: Record<string, unknown>;
}): void {
	if (!args.ctx.filePath || args.ctx.recognizeOnly) return;
	logReadGuardEvent({
		event: "touched_lines_detected",
		correlationId: args.ctx.correlationId,
		sessionId: args.ctx.sessionId,
		filePath: args.ctx.filePath,
		metadata: {
			tool: "edit",
			source: args.adapterSource,
			touchedLines: args.result.touchedLines,
			editRanges: args.result.editRanges,
			operationCount: args.operationCount,
			...args.extra,
		},
	});
}

// ---------------------------------------------------------------------------
// Adapter: hashline-readmap (the shape `resolveHashlineEditInput` recognized)
// ---------------------------------------------------------------------------

/**
 * One recognized hashline operation: a record carrying one of the three
 * operation keys the readmap tool defines.
 *
 * This is what separates RECOGNIZING the shape from RESOLVING the range
 * (#2423 review round 1, finding F2). `operations` and `ops` are generic enough
 * that an unrelated tool carries them — a batch runner, a refactoring tool, a
 * migration tool — and claiming those and then BLOCKING turned the seam into a
 * denial-of-service for any tool that happened to name an array `operations`.
 */
function isHashlineOperation(value: unknown): boolean {
	const op = asRecord(value);
	return (
		op.set_line !== undefined ||
		op.replace_lines !== undefined ||
		op.replace_symbol !== undefined
	);
}

/**
 * The readmap batch, or `undefined` when this input is not one. A batch is
 * claimed only when at least one entry is a recognized hashline operation.
 */
function getHashlineOperations(
	input: Record<string, unknown>,
): unknown[] | undefined {
	const operations = Array.isArray(input.operations)
		? input.operations
		: Array.isArray(input.ops)
			? input.ops
			: isHashlineOperation(input)
				? [input]
				: undefined;
	if (operations === undefined || operations.length === 0) return undefined;
	return operations.some(isHashlineOperation) ? operations : undefined;
}

const hashlineReadmapAdapter: ShapeAdapter = (input, ctx) => {
	const operations = getHashlineOperations(input);
	if (operations === undefined) return undefined;
	const ranges: [number, number][] = [];
	const errors: string[] = [];

	for (let index = 0; index < operations.length; index += 1) {
		const op = asRecord(operations[index]);
		if (op.set_line) {
			const payload = asRecord(op.set_line);
			const line = parseHashlineAnchor(payload.anchor);
			if (!line) {
				errors.push(`operation[${index}].set_line.anchor is malformed`);
				continue;
			}
			ranges.push([line, line]);
			continue;
		}
		if (op.replace_lines) {
			const payload = asRecord(op.replace_lines);
			const start = parseHashlineAnchor(payload.start_anchor);
			const end = parseHashlineAnchor(payload.end_anchor);
			if (!start || !end) {
				errors.push(`operation[${index}].replace_lines anchors are malformed`);
				continue;
			}
			if (start > end) {
				errors.push(`operation[${index}].replace_lines range is inverted`);
				continue;
			}
			ranges.push([start, end]);
			continue;
		}
		if (op.replace_symbol) {
			errors.push(
				`operation[${index}].replace_symbol cannot be resolved safely yet; use line anchors or a native ranged edit`,
			);
			continue;
		}
		errors.push(`operation[${index}] is not a recognized hashline edit`);
	}

	if (errors.length > 0) {
		const target = ctx.filePath ? `\`${ctx.filePath}\`` : "the file";
		return blockedByAdapter({
			adapterSource: "hashline_edit",
			reasonKind: "unsupported_hashline_edit_target",
			title: "Unsupported hashline edit target",
			errors,
			operationCount: operations.length,
			retryHint: `Re-read ${target} to get current #line anchors, then retry using set_line / replace_lines with those anchors — or use a native ranged edit.`,
			ctx,
		});
	}
	if (ranges.length === 0) return undefined;
	const result = combineRanges(ranges);
	logTouchedLines({
		adapterSource:
			ranges.length === 1 && ranges[0][0] === ranges[0][1]
				? "hashline_set_line"
				: "hashline_replace_lines",
		result,
		operationCount: operations.length,
		ctx,
	});
	return result;
};

// ---------------------------------------------------------------------------
// Adapter: hashline-edit-pro
// ---------------------------------------------------------------------------

function isStringArray(value: unknown): value is string[] {
	return (
		Array.isArray(value) && value.every((entry) => typeof entry === "string")
	);
}

/**
 * The `replace` request, or `undefined` when this is not one.
 *
 * Recognition needs ALL THREE required fields of the upstream schema
 * (`src/payload-contract.ts` `ROOT_KS` / `assertReq`): two anchor strings and a
 * `replacement_lines` array of strings. `remove_from` alone is not enough
 * (#2423 review round 1, finding F2) — the fields are common English and a
 * navigation or query tool can carry one without editing anything.
 */
function readHashlineProReplace(
	input: Record<string, unknown>,
): { removeFrom: string; removeTo: string } | undefined {
	if (
		typeof input.remove_from !== "string" ||
		typeof input.remove_to !== "string" ||
		!isStringArray(input.replacement_lines)
	) {
		return undefined;
	}
	return { removeFrom: input.remove_from, removeTo: input.remove_to };
}

/**
 * The `insert` request, or `undefined` when this is not one.
 *
 * `assertInsertReq` in `src/insert.ts` requires a non-empty `anchor` string, a
 * `direction` that is exactly `"before"` or `"after"`, and `lines` as an array
 * of strings. An `anchor` + `direction` pair alone is a shape plenty of
 * non-mutating tools carry (a scroll, a cursor move, a jump-to-symbol), so all
 * three are required here too.
 */
function readHashlineProInsert(
	input: Record<string, unknown>,
): { anchor: string; direction: "before" | "after" } | undefined {
	if (typeof input.anchor !== "string" || input.anchor.length === 0)
		return undefined;
	if (input.direction !== "before" && input.direction !== "after")
		return undefined;
	if (!isStringArray(input.lines)) return undefined;
	return { anchor: input.anchor, direction: input.direction };
}

/** One `unresolvedReason` string, so the telemetry vocabulary stays fixed. */
function anchorUnresolved(
	field: string,
	failure: HashlineAnchorFailure,
): string {
	return `${field}:${failure}`;
}

/**
 * `hashline-edit-pro` ships two operations, both addressed by a bare three-char
 * base62 ANCHOR — `"aB3"`, never a line number:
 *
 * - `replace`: `{path, remove_from, remove_to, replacement_lines}` — the two
 *   anchors bound an inclusive line range.
 * - `insert`: `{path, anchor, direction, lines}` — a zero-width insertion
 *   before or after one anchor line. The anchor line itself is the range the
 *   guard checks, because that is the line the agent must have read to name it.
 *
 * A drifted edit-pro anchor gets NO relocation (review round 3, finding F5).
 * The #505 auto-apply runs through `relocateEditRange`, which rewrites the
 * line numbers inside a `oldRange` or an `edits[].range` — neither of which an
 * edit-pro request has. So for `{anchor, direction, lines}` the relocation
 * call is a structural no-op, and this adapter deliberately does not build a
 * second search to cover it: re-deriving "where did that content go" from a
 * hash pi-lens cannot verify is exactly the guessing that finding F1 removed.
 * A drifted anchor stays unresolved and observable; giving that shape a real
 * net is #2430's job.
 *
 * Anchors are resolved by `clients/hashline-anchor.ts`, which reproduces the
 * extension's own hash function against the file's current content and answers
 * only when the match is unique AND the matched line's content occurs once in
 * the file. An anchor that does not resolve leaves the mutation classified
 * with its lines unknown — never a block. See that module's header for the
 * measurement behind the content-uniqueness gate, and for why blocking on
 * pi-lens's disagreement with a third-party tool would be wrong.
 *
 * Upstream `swapReversedRanges` (`src/hashline/resolve.ts`) AUTOCORRECTS a
 * reversed pair rather than refusing it, so a resolved pair is normalized here
 * the same way instead of being treated as an error.
 */
const hashlineEditProAdapter: ShapeAdapter = (input, ctx) => {
	const replace = readHashlineProReplace(input);
	if (replace) {
		if (ctx.recognizeOnly || !ctx.filePath) {
			return {
				touchedLines: undefined,
				unresolvedReason: ctx.recognizeOnly
					? "replace:recognize_only"
					: "replace:no_file_path",
			};
		}
		const from = resolveHashlineAnchor(ctx.filePath, replace.removeFrom);
		const to = resolveHashlineAnchor(ctx.filePath, replace.removeTo);
		if (from.line === undefined || to.line === undefined) {
			return {
				touchedLines: undefined,
				unresolvedReason:
					from.line === undefined
						? anchorUnresolved(
								"remove_from",
								from.failure ?? "anchor_not_found",
							)
						: anchorUnresolved("remove_to", to.failure ?? "anchor_not_found"),
			};
		}
		const result = combineRanges([
			[Math.min(from.line, to.line), Math.max(from.line, to.line)],
		]);
		logTouchedLines({
			adapterSource: "hashline_pro_replace",
			result,
			operationCount: 1,
			ctx,
			extra: {
				anchors: [replace.removeFrom, replace.removeTo],
				swapped: from.line > to.line,
			},
		});
		return result;
	}

	const insert = readHashlineProInsert(input);
	if (insert) {
		if (ctx.recognizeOnly || !ctx.filePath) {
			return {
				touchedLines: undefined,
				unresolvedReason: ctx.recognizeOnly
					? "insert:recognize_only"
					: "insert:no_file_path",
			};
		}
		const anchor = resolveHashlineAnchor(ctx.filePath, insert.anchor);
		if (anchor.line === undefined) {
			return {
				touchedLines: undefined,
				unresolvedReason: anchorUnresolved(
					"anchor",
					anchor.failure ?? "anchor_not_found",
				),
			};
		}
		const result = combineRanges([[anchor.line, anchor.line]]);
		logTouchedLines({
			adapterSource: "hashline_pro_insert",
			result,
			operationCount: 1,
			ctx,
			extra: { direction: insert.direction, anchors: [insert.anchor] },
		});
		return result;
	}

	return undefined;
};

// ---------------------------------------------------------------------------
// Adapter: pi-better-edit resolved ranges (#5920)
// ---------------------------------------------------------------------------

/**
 * The widest span one resolved range may name. `range` is input from another
 * extension; a wider span is refused as a signal and the call is judged as it
 * was before this adapter existed. It is not what bounds the read guard's
 * walks: those stop at, or jump over, the lines no read hashed.
 */
const RESOLVED_RANGE_MAX_SPAN_LINES = 10_000;

/** Why a present, non-null `range` was refused as a signal. */
type ResolvedRangeRefusal =
	| "not-an-object"
	| "unexpected-keys"
	| "bad-bounds"
	| "span-too-wide";

/**
 * One `range` as pi-better-edit's `prepareArguments` writes it:
 * `{ from, to }`, 1-based inclusive, in the lines of the read snapshot the
 * item's anchors came from. The gate admits that one form and refuses every
 * other: a missing or extra key, a non-safe integer, a value below 1, `from > to`,
 * a native-reader `{ start, end }`, an array, a string.
 */
function readResolvedRange(
	value: unknown,
): { range: [number, number] } | { refusal: ResolvedRangeRefusal } {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return { refusal: "not-an-object" };
	const keys = Object.keys(value);
	if (keys.length !== 2 || !keys.includes("from") || !keys.includes("to"))
		return { refusal: "unexpected-keys" };
	const { from, to } = value as { from: unknown; to: unknown };
	const pair: unknown = [from, to];
	if (!isValidRange(pair)) return { refusal: "bad-bounds" };
	if (pair[1] - pair[0] + 1 > RESOLVED_RANGE_MAX_SPAN_LINES)
		return { refusal: "span-too-wide" };
	return { range: pair };
}

/**
 * An `edits[]` item in pi-better-edit's wire: both anchors are strings, and no
 * built-in edit key is present. pi-better-edit's item never carries `oldText`
 * or `newText` (its item key sets are fixed upstream), so an item that does is
 * a built-in edit that also names anchors. This adapter does not claim it
 * (#5920 review r1, F1).
 */
function isAnchoredEditItem(value: unknown): value is Record<string, unknown> {
	const item = asRecord(value);
	return (
		typeof item.anchor_from === "string" &&
		typeof item.anchor_to === "string" &&
		!("oldText" in item) &&
		!("newText" in item)
	);
}

/**
 * `pi-better-edit` addresses edits by anchor, never by line:
 * `{ file, edits: [{ anchor_from, anchor_to, text | text_ref, range? }] }`.
 * Anchors are opaque to pi-lens, so the read guard used to see no line
 * information and could clear a stale disk binding only by a whole-file
 * re-read (#5920). The extension resolves each item to its served line range
 * in `prepareArguments` (synchronous, before pi validates the call and emits
 * the `tool_call` this classifies) and writes it on the item as `range`. This
 * adapter turns those into `editRanges`, and the guard then asks, per range,
 * whether a newer read delivered those exact lines with hashes that still
 * match disk.
 *
 * It claims the call only when every item carries a valid range (I2): the
 * ranges are a signal that narrows what the guard checks, so a partial one
 * would let the items that carried it speak for the items that did not. Every
 * other outcome returns `undefined` and the call is classified and judged as
 * before: an input that is not this shape, an item that carries `oldText` or
 * `newText` (a built-in edit, not pi-better-edit's wire), a `null` or absent
 * `range` (the contract's "no signal": a mixed-snapshot batch, `dry_run`), and
 * a malformed one. A malformed one also leaves one record per reason per
 * session, and is judged as if it named no range. A value that also carries
 * native range keys still reaches the native reader.
 *
 * The `tool_result` side (`recognizeOnly`) never reads it: the ranges are a
 * read-guard signal, in the read snapshot's lines, not post-edit lines for
 * turn-state attribution.
 */
const piBetterEditAdapter: ShapeAdapter = (input, ctx) => {
	if (ctx.recognizeOnly) return undefined;
	const edits = input.edits;
	if (!Array.isArray(edits) || edits.length === 0) return undefined;
	if (!edits.every(isAnchoredEditItem)) return undefined;
	const ranges: [number, number][] = [];
	let refused: { reason: ResolvedRangeRefusal; item: number } | undefined;
	let unsignalled = false;
	for (const [index, entry] of edits.entries()) {
		const value = (entry as Record<string, unknown>).range;
		if (value === undefined || value === null) {
			unsignalled = true;
			continue;
		}
		const read = readResolvedRange(value);
		if ("refusal" in read) refused ??= { reason: read.refusal, item: index };
		else ranges.push(read.range);
	}
	if (refused !== undefined) {
		// Silent without a path, like every adapter: the path-less asks
		// (`getToolCallRawFilePath` and friends) must not count as the event.
		if (ctx.filePath)
			recordDegradationOnce({
				kind: "read-guard-edit-range-malformed",
				subject: refused.reason,
				reason: `edits[${refused.item}].range refused (${refused.reason}); the call is judged as if it named no range`,
			});
		return undefined;
	}
	if (unsignalled) return undefined;
	const result = combineRanges(ranges);
	logTouchedLines({
		adapterSource: "pi_better_edit_ranges",
		result,
		operationCount: edits.length,
		ctx,
	});
	return result;
};

// ---------------------------------------------------------------------------
// Carrying a tool_call resolution to its tool_result
// ---------------------------------------------------------------------------

/**
 * Ranges an adapter resolved on the `tool_call` side, keyed by `toolCallId`.
 *
 * By `tool_result` the edit has ALREADY been applied, so an anchor can no
 * longer be resolved against the file: the lines a `replace` named are gone,
 * and an `insert`'s anchor has moved. The classification still needs those
 * ranges — they are what `runtime-tool-result.ts` hands to
 * `cacheManager.addModifiedRange`, i.e. the `turn-state.json` entry whose
 * absence is the bug #2423 reports.
 *
 * Reads do not consume the entry: several call sites classify the same event,
 * and a consuming read would hand the ranges to whichever asked first. The map
 * drains by capacity instead.
 */
const RESOLVED_RANGE_CARRY_LIMIT = 64;
const RESOLVED_RANGE_CARRY = new BoundedFifoMap<
	string,
	{ touchedLines: [number, number]; editRanges?: [number, number][] }
>(RESOLVED_RANGE_CARRY_LIMIT);

function readToolCallId(event: unknown): string | undefined {
	const id = (event as { toolCallId?: unknown } | undefined)?.toolCallId;
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

function carryResolvedRanges(event: unknown, result: MutationLineResult): void {
	const toolCallId = readToolCallId(event);
	if (!toolCallId || result.touchedLines === undefined) return;
	RESOLVED_RANGE_CARRY.set(toolCallId, {
		touchedLines: result.touchedLines,
		editRanges: result.editRanges,
	});
}

function readCarriedRanges(
	event: unknown,
):
	| { touchedLines: [number, number]; editRanges?: [number, number][] }
	| undefined {
	const toolCallId = readToolCallId(event);
	return toolCallId ? RESOLVED_RANGE_CARRY.get(toolCallId) : undefined;
}

/** Test seam: the carry map is process-global, so a suite must be able to clear it. */
export function _resetMutationRangeCarryForTests(): void {
	RESOLVED_RANGE_CARRY.clear();
}

/** #2442 test seam: exercise RESOLVED_RANGE_CARRY's capacity eviction through
 *  the exact production write/read paths. */
export function _carryResolvedRangesForTests(
	toolCallId: string,
	touchedLines: [number, number],
): void {
	carryResolvedRanges({ toolCallId }, { touchedLines, editRanges: undefined });
}
export function _hasCarriedRangeForTests(toolCallId: string): boolean {
	return readCarriedRanges({ toolCallId }) !== undefined;
}
export const RESOLVED_RANGE_CARRY_LIMIT_FOR_TESTS = RESOLVED_RANGE_CARRY_LIMIT;

/**
 * The registry. ORDER IS THE CONTRACT: adapters run top to bottom and the first
 * non-`undefined` result wins, so a narrower shape must precede a broader one.
 * `hashline-readmap` is first because it keys off explicit `operations`,
 * `set_line` and `replace_lines` fields that no other shape carries.
 *
 * Each entry is covered by its own case in
 * `tests/clients/mutating-tool-classification.test.ts`; deleting an entry turns
 * that case red.
 */
export const MUTATION_SHAPE_ADAPTERS: readonly MutationShapeAdapter[] = [
	{ name: "hashline-readmap", kind: "edit", resolve: hashlineReadmapAdapter },
	{ name: "hashline-edit-pro", kind: "edit", resolve: hashlineEditProAdapter },
	{ name: "pi-better-edit", kind: "edit", resolve: piBetterEditAdapter },
];

function readToolName(event: unknown): string | undefined {
	const name = (event as { toolName?: unknown } | undefined)?.toolName;
	return typeof name === "string" && name.length > 0 ? name : undefined;
}

/**
 * pi-lens's own marker on a `tool_result` it SYNTHESIZED from a bash command
 * (`runtime-tool-result.ts`'s recognized-write and opaque-recovery dispatch).
 * The event carries `toolName: "write"` so the pipeline treats it as one, but
 * the provenance is not the host's write tool, and a consumer that attributes
 * changes to the model must be able to tell them apart.
 */
export const PI_LENS_SYNTHETIC_MUTATION_FIELD = "piLensSyntheticMutation";

/** The per-file `write` result pi-lens synthesizes from a bash command's. */
export function bashDerivedWrite<T extends object>(event: T, filePath: string) {
	return {
		...event,
		toolName: "write",
		input: { path: filePath },
		isError: false,
		// #2423: pi-lens SYNTHESIZED this write from a bash command, so the
		// seam reports `provenance: "bash-derived"` and a consumer can tell
		// it apart from the host's own write tool.
		[PI_LENS_SYNTHETIC_MUTATION_FIELD]: "bash",
	};
}

/**
 * Whether `event` is a per-file `tool_result` pi-lens synthesized from a bash
 * command (the marker's value is exactly `"bash"`), not a call the host made.
 *
 * This module owns what the marker's value means, so every consumer asks here
 * instead of comparing the field itself: {@link classifyMutatingTool} maps it
 * to `"bash-derived"` provenance, and `runtime-tool-result.ts` keeps such a
 * replay out of the agent-behavior history (#4623, after #4619).
 */
export function isBashDerivedReplay(event: unknown): boolean {
	return (
		(event as Record<string, unknown> | undefined)?.[
			PI_LENS_SYNTHETIC_MUTATION_FIELD
		] === "bash"
	);
}

/**
 * Id prefix pi-cursor-sdk gives the display-only tool calls it replays after
 * Cursor's own native tools already ran (#5160). pi's `tool_call` and
 * `tool_result` events carry no replay or display-only marker (`toolCallId`
 * and `parentToolCallId` are the only identity fields), so the id is the one
 * signal there is. Keep this list to prefixes a provider extension mints for
 * calls it replays after the work happened.
 */
const PROVIDER_REPLAY_TOOL_CALL_ID_PREFIX = "cursor-replay-";

/**
 * Whether `event` is a provider's display-only replay of work that already
 * ran (#5160). Such a call has nothing left to guard: the write happened
 * before the replay arrived, so an "Edit without read" refusal protects
 * nothing and only turns the replay card into an error. It must also never
 * teach tier-4 learning that its tool name mutates, because the learned name
 * would then misclassify every later replay (and, persisted, every later
 * session). Three consumers ask here: {@link classifyMutatingTool} skips the
 * tier-4 learned lookup, and `runtime-tool-call.ts` neither arms the
 * observational net nor runs the read guard's edit check, for built-in `edit`
 * replays too. The match is the full prefix at the start of the id: a real
 * execution of the same provider (`cursor-pi-bridge-*`) is not a replay.
 */
export function isProviderReplayCall(event: unknown): boolean {
	return (
		readToolCallId(event)?.startsWith(PROVIDER_REPLAY_TOOL_CALL_ID_PREFIX) ===
		true
	);
}

/**
 * Classify an inbound `tool_call` or `tool_result` event.
 *
 * Returns `undefined` for every event that is not a file mutation pi-lens
 * recognizes. That is the "not our business" answer every consumer keys off.
 *
 * Cost: one map lookup for `write`, plus at most one shallow shape probe per
 * registered adapter for everything else. The PR body carries the measurement.
 */
export function classifyMutatingTool(
	event: unknown,
	ctx: MutatingToolContext = {},
	adapters: readonly MutationShapeAdapter[] = MUTATION_SHAPE_ADAPTERS,
): MutatingToolClassification | undefined {
	const toolName = readToolName(event);
	if (toolName === undefined) return undefined;
	const input = asRecord((event as { input?: unknown }).input);
	const builtinKind = BUILTIN_MUTATING_TOOLS.get(toolName);
	const builtinProvenance: MutationProvenance = isBashDerivedReplay(event)
		? "bash-derived"
		: "builtin";

	// A full-file write has no shape ambiguity, so it never pays for the
	// adapter probes.
	if (builtinKind === "write") {
		return {
			toolName,
			path: resolveMutationPath(input),
			kind: "write",
			provenance: builtinProvenance,
		};
	}

	// #3650: the adapter list is injectable for tests only (Part 3's runtime
	// registration API is explicitly out of scope); production callers use the
	// default registry.
	for (const adapter of adapters) {
		let resolved = adapter.resolve(input, ctx);
		// #3650: read through optional chaining BEFORE the guard, so this
		// branch adds no new possibly-undefined use under the strict-optional
		// ratchet (which pins the five pre-existing ones below).
		const adapterPath = resolved?.path;
		if (resolved === undefined) continue;
		if (resolved.touchedLines !== undefined) {
			carryResolvedRanges(event, resolved);
		} else if (!resolved.preflightError) {
			// The tool_result side cannot re-resolve an anchor against a file the
			// edit has already rewritten; reuse what the tool_call side resolved.
			const carried = readCarriedRanges(event);
			if (carried)
				resolved = { ...resolved, ...carried, unresolvedReason: undefined };
		}
		return {
			toolName,
			path: adapterPath ?? resolveMutationPath(input),
			kind: adapter.kind,
			touchedLines: resolved.touchedLines,
			editRanges: resolved.editRanges,
			preflightError: resolved.preflightError,
			editBatchSummary: resolved.editBatchSummary,
			unresolvedReason: resolved.unresolvedReason,
			// A built-in name that an adapter resolved is still built-in; only a
			// name pi-lens does not know is a declared third-party shape.
			provenance: builtinKind !== undefined ? builtinProvenance : "declared",
			source: adapter.name,
		};
	}

	if (builtinKind !== undefined) {
		return {
			toolName,
			path: resolveMutationPath(input),
			kind: builtinKind,
			provenance: builtinProvenance,
		};
	}

	// #2430, tier 4: nothing NAMED or SHAPED this tool, but a previous
	// observation attributed it. `edit` is the kind, because a partial rewrite
	// is the safe timing assumption for a tool whose semantics are unknown, and
	// the deferred pass is what a wrong guess costs least.
	//
	// A path field is required. Without one there is no target to record, and
	// the settled sweep — not this branch — is the net for that shape.
	//
	// A provider's display-only replay is excluded (#5160): it ran before the
	// replay arrived, and a persisted entry that already names its tool is
	// ignored here rather than rewritten.
	const learnedPath = resolveMutationPath(input);
	if (learnedPath !== undefined && !isProviderReplayCall(event)) {
		const learned = lookupLearnedMutatingTool(toolName);
		if (learned !== undefined) {
			return {
				toolName,
				path: learnedPath,
				kind: "edit",
				provenance: "learned",
				source: `attribution:${learned}`,
			};
		}
	}

	return undefined;
}

/** Payload the mutation bridge validates and hands to the seam. */
export interface BridgeMutationEntry {
	filePath: string;
	kind: MutationKind;
	/** Stable activation identity for durable turn-state attribution. */
	sessionId?: string;
	touchedLines?: [number, number];
	editRanges?: [number, number][];
	authorshipUnknown?: boolean;
	/** Producer identity, surfaced as the tool name on the classification. */
	consumer?: string;
	/**
	 * Whether this write changed the file's import/require statements —
	 * gates `cache-manager.ts`'s madge re-scan filter (#2450 review round 2,
	 * F1). Omitted defaults to `false`, matching every bridge producer's
	 * behavior before this field existed (e.g. `ast_grep_replace`, which does
	 * not compute this and should not change behavior by omission). A
	 * producer that DOES know the real value (the LSP mutation-bridge
	 * fallback, `clients/lsp-mutation.ts`, threads the same
	 * `AppliedWorkspaceEdit.fileDetails[].importsChanged` its direct path
	 * uses) should pass it explicitly.
	 */
	importsChanged?: boolean;
	/**
	 * Whether this write should queue a deferred autofix/format pass at
	 * `agent_settled` (#2450 review round 2, F3). Omitted defaults to `true`
	 * — every existing bridge producer (`ast_grep_replace`, a third-party
	 * extension) still gets the deferred pass it always has. The LSP
	 * mutation-bridge fallback passes `false`: `bookkeepLspMutation`'s direct
	 * path never enqueues a deferred pass for an LSP-applied edit (that is
	 * not this seam's job), so the fallback must not either — the two
	 * branches have to be behaviorally equivalent for the same write.
	 */
	deferAutofix?: boolean;
	/**
	 * #2430: how the producer knows. The observational net replays through the
	 * bridge and its evidence is a disk diff, not a producer's own statement, so
	 * the classification must not claim `"bridge"` for it — a report that says
	 * "an extension told us" about something pi-lens INFERRED is a lie about
	 * provenance. Only the two observational values are accepted; anything else
	 * falls back to `"bridge"`.
	 */
	provenance?: "observed" | "settled-sweep";
	/**
	 * #4187 R4-1: the pi tool call this write belongs to, when one exists. The
	 * read guard licenses an authorship advance per call
	 * (`ReadGuard.noteCheckedPaths`), and a bytes-less record advances only a
	 * path its OWN call checked: a producer with no call of its own (a
	 * server-initiated `workspace/applyEdit`, a drain, a co-process extension)
	 * names none, so its write can only end an authorship. The guard sanitizes
	 * it, so a producer passes the host's raw id.
	 */
	toolCallId?: string;
	/**
	 * #3521: the read guard's branch epoch the producer captured before it
	 * awaited (the agent_settled sweep). A `/tree` in between means the write
	 * is not credited to the new branch. Absent: the write is current.
	 */
	readGuardBranchEpoch?: number;
	/**
	 * #3620/#3709: the lineage handle an in-process producer captured before it
	 * awaited (the settled sweep, the tool_result settle). Once its scope has
	 * retired, the bridge writes none of the live session's state. External
	 * producers omit it and are handled as before.
	 */
	lineage?: LineageHandle;
}

/**
 * Build the classification for a mutation an in-process producer recorded
 * directly. The bridge does not guess a shape, because the producer states the
 * kind, so this is a construction rather than a recognition.
 */
export function classifyBridgeMutation(
	entry: BridgeMutationEntry,
): MutatingToolClassification {
	const provenance: MutationProvenance =
		entry.provenance === "observed" || entry.provenance === "settled-sweep"
			? entry.provenance
			: "bridge";
	return {
		toolName: entry.consumer ?? "unknown",
		path: entry.filePath,
		kind: entry.kind,
		touchedLines: entry.touchedLines,
		editRanges: entry.editRanges,
		authorshipUnknown: entry.authorshipUnknown,
		provenance,
		source: provenance === "bridge" ? "mutation-bridge" : "observed-mutation",
	};
}
