/**
 * lens_diagnostic_mark — agent-facing disposition operation (#690, unifying
 * #181/#503/#504's discussion into one triage layer).
 *
 * Four dispositions, given the exact filePath/rule/message/line a
 * lens_diagnostics finding was reported with (same fields shown in that
 * tool's output):
 *   false-positive — the rule misfired. Persists project-wide.
 *   suppress       — real finding, deliberate policy not to fix. Writes an
 *                     inline `pi-lens-ignore: <rule>` comment into the source
 *                     (read by clients/dispatch/inline-suppressions.ts) —
 *                     portable and git-visible, not just a store entry.
 *   defer          — fix later. Session-ephemeral; resurfaces on the next
 *                     process run.
 *   flagged        — mark for the agent to fix. Persists until resolved;
 *                     surfaces in lens_diagnostics mode=full as "flagged-to-fix".
 *
 * Anchoring is content-based, never file:line, but the flavor differs by
 * disposition (see clients/diagnostic-dispositions.ts's module doc):
 * false-positive uses a STRICT anchor (rule + normalized message + a hash of
 * the diagnostic's OWN line — a site-specific judgment that should re-fire
 * if the line is rewritten); defer/suppress/flagged use a WEAK anchor (rule +
 * normalized message only — intent-level judgments that must survive edits to
 * the flagged line). Both are the SAME derivation clients/dispatch/
 * dispatcher.ts and lens-diagnostics.ts's mode=full path use when filtering,
 * so a mark made here is honored on the very next dispatch/query.
 *
 * #802: the caller-supplied `line` is NOT trusted as-is anymore — it's the
 * line a (possibly stale) lens_diagnostics call reported, and the file may
 * have moved on since (an earlier edit, a prior suppress in the same batch
 * shifting later lines down). Before writing anything, `verifyLine` below
 * cross-checks it against live per-file diagnostics recorded in
 * clients/widget-state.ts (same tool/rule/normalizedMessage — reusing
 * diagnostic-dispositions.ts's own normalizer so a match here agrees with the
 * anchor derivation) and reanchors to the CURRENT line when it differs. Where
 * widget-state has nothing for this exact finding, a conservative fuzzy
 * fallback accepts the caller's line if it's in-bounds and non-blank, else
 * searches a small window around it for the nearest non-blank line. See
 * verifyLine's doc for the failure-mode contract (false-positive/defer/
 * flagged degrade to today's trust-the-caller behavior on an internal error;
 * suppress never writes at an unverified position).
 */

import { promises as fs } from "node:fs";
import { Type } from "../clients/deps/typebox.js";
import {
	markDisposition,
	normalizeMessage,
	type Disposition,
} from "../clients/diagnostic-dispositions.js";
import { insertSuppressComment } from "../clients/dispatch/suppress-writer.js";
import { DurableStoreUnreadableError } from "../clients/durable-store.js";
import { getMutationBridge } from "../clients/mutation-bridge.js";
import {
	refuseOutOfRootWrites,
	writeSourceFile,
} from "../clients/write-source-file.js";
import { showPath, toolBaseDir } from "../clients/path-types.js";
import { normalizeMapKey } from "../clients/path-utils.js";
import { resolveHostToolPath } from "../clients/host-tool-path.js";
import { resolveLensToolName } from "../clients/tool-config.js";
import { CONSTRAINED_JSON_SCHEMA_SAMPLING, readFilePath } from "./shared.js";
import type { LineageHandle } from "../clients/session-scope.js";
import {
	countWidgetRowsNamedBy,
	getFileDiagnostics,
	type WidgetDiagnostic,
} from "../clients/widget-state.js";

const DISPOSITIONS = [
	"false-positive",
	"suppress",
	"defer",
	"flagged",
] as const;

// How far ± the caller's line the fuzzy fallback searches for a plausible
// (non-blank) line when there's no widget-state match to reanchor from.
const FUZZY_SEARCH_RADIUS = 5;

function isBlank(text: string | undefined): boolean {
	return text === undefined || text.trim().length === 0;
}

/**
 * Look for a live widget-state diagnostic on this file matching
 * tool/rule/normalizedMessage, and return the line it's CURRENTLY recorded
 * at. Never throws — any lookup failure (widget-state unavailable, malformed
 * record) is treated identically to "no match", which safely falls through
 * to the fuzzy fallback below.
 *
 * Multiple matches (same rule/message on different lines, e.g. a copy-pasted
 * violation) are ambiguous; per #802 this picks the match CLOSEST to the
 * caller's line rather than guessing — the conservative choice for suppress,
 * which must never place a comment above the wrong site.
 *
 * #3160: `getFileDiagnostics` keys with `normalizeEphemeralMapKey` — case-
 * preserving on POSIX by design (no filesystem I/O on that hot path) — but
 * the widget's own writers key from `ctx.filePath`, which
 * `createDispatchContext` already canonicalizes to the on-disk casing
 * (#2016/#3098). `absPath` here is the caller's RAW spelling, so on a
 * case-insensitive filesystem a mis-cased mark call must derive the same
 * canonical key the writers used or it silently misses the live diagnostic
 * and falls through to the fuzzy fallback below — do NOT case-fold
 * `normalizeEphemeralMapKey` itself for this: on a case-sensitive filesystem
 * that would merge two genuinely different files.
 */
function widgetCrossCheck(
	absPath: string,
	tool: string | undefined,
	rule: string | undefined,
	message: string,
	callerLine: number,
): { line: number; ambiguous: boolean } | undefined {
	let diagnostics: WidgetDiagnostic[] | undefined;
	try {
		diagnostics = getFileDiagnostics(normalizeMapKey(absPath));
	} catch {
		return undefined;
	}
	if (!diagnostics || diagnostics.length === 0) return undefined;
	const normalized = normalizeMessage(message);
	const matches = diagnostics.filter(
		(d): d is WidgetDiagnostic & { line: number } =>
			d.line !== undefined &&
			normalizeMessage(d.message) === normalized &&
			(rule === undefined || d.rule === rule) &&
			(tool === undefined || d.tool === tool),
	);
	if (matches.length === 0) return undefined;
	if (matches.length === 1) return { line: matches[0].line, ambiguous: false };
	const closest = matches.reduce(
		(best, d) =>
			Math.abs(d.line - callerLine) < Math.abs(best.line - callerLine)
				? d
				: best,
		matches[0],
	);
	return { line: closest.line, ambiguous: true };
}

/**
 * No widget-state match — accept the caller's line as-is if it's in bounds
 * and non-blank (today's behavior, unchanged); otherwise search outward for
 * the nearest non-blank line within FUZZY_SEARCH_RADIUS. Returns undefined
 * when nothing plausible is nearby (caller must be told to re-run
 * lens_diagnostics rather than write at a guessed position).
 */
function fuzzyReanchor(
	lines: string[],
	callerLine: number,
): { line: number; reanchored: boolean } | undefined {
	if (
		callerLine >= 1 &&
		callerLine <= lines.length &&
		!isBlank(lines[callerLine - 1])
	) {
		return { line: callerLine, reanchored: false };
	}
	for (let offset = 1; offset <= FUZZY_SEARCH_RADIUS; offset++) {
		for (const candidate of [callerLine - offset, callerLine + offset]) {
			if (candidate < 1 || candidate > lines.length) continue;
			if (!isBlank(lines[candidate - 1])) {
				return { line: candidate, reanchored: true };
			}
		}
	}
	return undefined;
}

type LineVerification =
	| { line: number; reanchored: boolean; note?: string }
	| { error: string };

/**
 * Verify/reanchor the caller's line against the file's CURRENT content
 * (#802). By construction this function never throws — the widget cross-
 * check and the fuzzy fallback are each internally defensive — so a caller
 * doesn't need to guess whether a thrown exception happened before or after
 * a "the line is wrong" determination; there's always a definitive returned
 * result.
 */
function verifyLine(
	content: string,
	absPath: string,
	tool: string | undefined,
	rule: string | undefined,
	message: string,
	callerLine: number,
): LineVerification {
	const lines = content.split(/\r?\n/);

	let widgetResult: { line: number; ambiguous: boolean } | undefined;
	try {
		widgetResult = widgetCrossCheck(absPath, tool, rule, message, callerLine);
	} catch {
		widgetResult = undefined;
	}
	if (widgetResult !== undefined) {
		const reanchored = widgetResult.line !== callerLine;
		return {
			line: widgetResult.line,
			reanchored,
			note: reanchored
				? `reanchored from line ${callerLine} to ${widgetResult.line}` +
					(widgetResult.ambiguous
						? " (multiple live matches, chose nearest)"
						: "") +
					" against current diagnostics"
				: undefined,
		};
	}

	try {
		const fuzzy = fuzzyReanchor(lines, callerLine);
		if (!fuzzy) {
			return {
				error:
					`line ${callerLine} looks stale (out of range or blank, and no diagnostic ` +
					"match was found nearby) — re-run lens_diagnostics and retry with the current line.",
			};
		}
		return {
			line: fuzzy.line,
			reanchored: fuzzy.reanchored,
			note: fuzzy.reanchored
				? `reanchored from line ${callerLine} to ${fuzzy.line} (nearest non-blank line)`
				: undefined,
		};
	} catch {
		return {
			error: `could not verify line ${callerLine} — re-run lens_diagnostics and retry.`,
		};
	}
}

export function createLensDiagnosticMarkTool(
	getCwd: () => string,
	/** Runtime telemetry identity, when known (#1448 class sweep) — attributed
	 * onto the disposition log alongside the mark. */
	getIdentity?: () => { model?: string; provider?: string },
	captureLineage?: () => LineageHandle,
) {
	return {
		name: "lens_diagnostic_mark" as const,
		label: "Mark Diagnostic",
		description:
			"Record a disposition for a diagnostic. Exact reported identity is required; suppress re-anchors against live diagnostics and writes an inline ignore comment, apply multiple suppressions bottom-up, and defer is session-only. Example: mark a false positive with its reported file, line, rule, and message.",
		// #2535 F3: this snippet registers on pi only (`lens_diagnostic_mark`
		// is declared pi-only in PI_ONLY_TOOL_REASONS — MCP has no such
		// tool), so the host is pinned, not defaulted. The fallback restates
		// the same pi canonical and can only fire if the registry regresses,
		// which the adapter-aware guard reds on first.
		promptSnippet: `Use ${resolveLensToolName("lens_diagnostic_mark", "pi") ?? "lens_diagnostic_mark"} to dismiss a false-positive, suppress a won't-fix, defer, or flag a finding to fix later`,
		constrainedSampling: CONSTRAINED_JSON_SCHEMA_SAMPLING,
		parameters: Type.Object({
			path: Type.Optional(
				Type.String({
					description:
						"The file the diagnostic was reported on (relative or absolute).",
				}),
			),
			filePath: Type.Optional(
				Type.String({ description: "Alias for `path`." }),
			),
			line: Type.Number({
				description: "The 1-based line the diagnostic was reported at.",
			}),
			message: Type.String({
				description:
					"The diagnostic's message, exactly as lens_diagnostics reported it.",
			}),
			rule: Type.Optional(
				Type.String({
					description:
						"The diagnostic's rule id, if it has one (shown in lens_diagnostics as [rule]). Required for disposition=suppress.",
				}),
			),
			tool: Type.Optional(
				Type.String({
					description: "The tool that produced the diagnostic, if known.",
				}),
			),
			disposition: Type.String({
				enum: DISPOSITIONS,
				description:
					"false-positive = the rule misfired. suppress = real finding, won't fix (writes an inline ignore comment). defer = fix later, this session only. flagged = mark for you to fix.",
			}),
			reason: Type.Optional(
				Type.String({
					description: "Optional short reason, kept alongside the disposition.",
				}),
			),
		}),
		async execute(
			_toolCallId: string,
			params: Record<string, unknown>,
			_signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: { cwd?: string; sessionManager?: { getSessionId?: () => string } },
		) {
			const lineage = captureLineage?.();
			// #4943: the calling session owns the deferred pass of a suppress write.
			const sessionId = ctx.sessionManager?.getSessionId?.();
			const cwd = ctx.cwd ?? getCwd();
			// #5041: `path` is canonical; `filePath` stays accepted (#2418).
			const fileRead = readFilePath(params);
			if (fileRead.refusal) {
				return {
					content: [{ type: "text" as const, text: fileRead.refusal }],
					isError: true,
					details: {},
				};
			}
			const filePathArg = fileRead.path;
			const line = params.line;
			const message = params.message;
			const disposition = params.disposition as Disposition;
			const rule = params.rule as string | undefined;
			const tool = params.tool as string | undefined;
			const reason = params.reason as string | undefined;

			if (
				!filePathArg ||
				typeof line !== "number" ||
				typeof message !== "string" ||
				!DISPOSITIONS.includes(disposition as (typeof DISPOSITIONS)[number])
			) {
				return {
					content: [
						{
							type: "text" as const,
							text: "path, line, message, and a valid disposition are required.",
						},
					],
					isError: true,
					details: {},
				};
			}
			if (disposition === "suppress" && !rule) {
				return {
					content: [
						{
							type: "text" as const,
							text: "disposition=suppress requires `rule` — the inline pi-lens-ignore comment names a rule id.",
						},
					],
					isError: true,
					details: {},
				};
			}

			// #4577 M2: `path` is a host-supplied tool path, so it resolves through
			// the shared host resolver (it follows the running pi version).
			// The bare join pinned `~/x` under the cwd and then
			// failed to read a file that does exist (#4576).
			const absPath = resolveHostToolPath(filePathArg, cwd);

			// The read, the line check and (for suppress) the write are ONE
			// read-modify-write: it runs inside pi's mutation queue for suppress, so a
			// concurrent agent edit or deferred format cannot land between this read
			// and the write-back and be erased by it (#5417). The other dispositions
			// only read and run unqueued.
			const refuse = (text: string) => ({
				content: [{ type: "text" as const, text }],
				isError: true as const,
				details: {},
			});
			const readVerifyWrite = async (): Promise<
				| { refusal: ReturnType<typeof refuse> }
				| {
						content: string;
						verifiedLine: number;
						reanchorNote: string | undefined;
						wrote: boolean;
				  }
			> => {
				let content: string;
				try {
					content = await fs.readFile(absPath, "utf-8");
				} catch (err) {
					return {
						refusal: refuse(
							`Could not read ${showPath(toolBaseDir(cwd), absPath)}: ${err instanceof Error ? err.message : String(err)}`,
						),
					};
				}

				// #802: verify/reanchor before anything is written. `verifyLine` never
				// throws by construction (see its doc), but this is still wrapped so an
				// unforeseen failure can never leave `verifiedLine` in an inconsistent
				// state — on any exception here, suppress refuses to write (the failure
				// mode that must stay safe) while false-positive/defer/flagged fall back
				// to trusting the caller's line, matching today's pre-#802 behavior.
				let verifiedLine = line;
				let reanchorNote: string | undefined;
				try {
					const verification = verifyLine(
						content,
						absPath,
						tool,
						rule,
						message,
						line,
					);
					if ("error" in verification) {
						if (disposition === "suppress") {
							return {
								refusal: refuse(
									`Refusing to suppress at ${showPath(toolBaseDir(cwd), absPath)}:${line} — ${verification.error}`,
								),
							};
						}
						// false-positive/defer/flagged: same worst-case as before #802 — a
						// stale line produces a rotted (never-matching) anchor rather than a
						// blocked mark.
					} else {
						verifiedLine = verification.line;
						reanchorNote = verification.note;
					}
				} catch {
					if (disposition === "suppress") {
						return {
							refusal: refuse(
								`Refusing to suppress at ${showPath(toolBaseDir(cwd), absPath)}:${line} — could not verify the line; re-run lens_diagnostics and retry.`,
							),
						};
					}
				}

				if (disposition !== "suppress") {
					return { content, verifiedLine, reanchorNote, wrote: false };
				}
				let updated: string;
				try {
					updated = insertSuppressComment(
						content,
						absPath,
						verifiedLine,
						// biome-ignore lint/style/noNonNullAssertion: validated above
						rule!,
					);
				} catch (err) {
					return {
						refusal: refuse(err instanceof Error ? err.message : String(err)),
					};
				}
				await fs.writeFile(absPath, updated, "utf-8");
				return { content, verifiedLine, reanchorNote, wrote: true };
			};

			let step: Awaited<ReturnType<typeof readVerifyWrite>>;
			if (disposition === "suppress") {
				// A suppress comment is a source write: the workspace root is the one
				// this tool resolves its cwd from, and a file outside the session's
				// writable roots (a sibling repo, a vendor path) is refused and the
				// refusal recorded, as the formatter and autofix do.
				if (
					refuseOutOfRootWrites([absPath], getCwd(), "lens_diagnostic_mark")
						.length > 0
				) {
					return refuse(
						`Refusing to suppress at ${showPath(toolBaseDir(cwd), absPath)}:${line} — the file is outside the session's writable roots.`,
					);
				}
				step = await writeSourceFile(
					{
						filePaths: [absPath],
						record: (exit) => {
							if (!exit.ok || !("wrote" in exit.value) || !exit.value.wrote)
								return;
							const { verifiedLine } = exit.value;
							getMutationBridge()?.recordMutation({
								filePath: absPath,
								kind: "edit",
								editRanges: [[Math.max(1, verifiedLine - 1), verifiedLine]],
								consumer: "lens_diagnostic_mark",
								provenance: "observed",
								...(lineage && { lineage }),
								...(sessionId !== undefined && { sessionId }),
								// #4187 R4-1: this suppress wrote the file its own `tool_call`
								// checked, so it may advance that file's authorship. Without
								// the id the guard cannot tell it from a write no call
								// produced, and ends the authorship instead.
								toolCallId: _toolCallId,
							});
						},
					},
					readVerifyWrite,
				);
			} else {
				step = await readVerifyWrite();
			}
			if ("refusal" in step) return step.refusal;
			const { content, verifiedLine, reanchorNote } = step;

			// The store refuses to publish over a file it cannot read as itself
			// (#5983): the mark did not land, and the caller is told why, not given a
			// success the next dispatch would contradict. A suppress has already written
			// its inline comment, which is the real enforcement, so say so.
			let anchor: string;
			try {
				anchor = markDisposition(
					cwd,
					{
						cwd,
						// The tool is the entry point for this path: the widget mirror keys
						// syntactically (#1020), so it gets the identity the pipeline
						// recorded the finding under, not the spelling the model typed
						// (#4689 item 3). The file IO above keeps the spelling.
						filePath: normalizeMapKey(absPath),
						tool,
						rule,
						message,
						line: verifiedLine,
						content,
					},
					disposition,
					reason,
					getIdentity?.(),
				);
			} catch (err) {
				// none: the refusal is returned to the caller below, and the seam
				// recorded it once; any other failure is not this refusal.
				if (!(err instanceof DurableStoreUnreadableError)) throw err;
				const suppressNote =
					disposition === "suppress"
						? " The inline pi-lens-ignore comment was already written and still applies."
						: "";
				return refuse(
					`${disposition} was not recorded: ${err.message}${suppressNote}`,
				);
			}

			const verb =
				disposition === "suppress"
					? `suppressed (inline pi-lens-ignore comment written above line ${verifiedLine})`
					: disposition === "defer"
						? "deferred for this session"
						: disposition === "flagged"
							? "flagged to fix"
							: "marked false-positive";
			const reanchorSuffix = reanchorNote ? ` (${reanchorNote})` : "";
			// #5967: a mark that names none of the findings pi-lens holds for the
			// file does not answer "marked". It stays stored: it may name a
			// finding pi-lens does not hold yet. The count comes from the filter
			// every reader applies, so it agrees with the gate, and it counts the
			// rows this mark names whatever other mark names them too (r2 F5). A
			// suppress wrote its inline comment, which is the enforcement whatever
			// the store matched. A flagged mark hides nothing by design, so when
			// it names no row it says that it matched none (r2 F6).
			const named =
				disposition === "suppress"
					? undefined
					: countWidgetRowsNamedBy(
							cwd,
							normalizeMapKey(absPath),
							anchor,
							content,
							disposition,
						);
			const where = `${showPath(toolBaseDir(cwd), absPath)}:${verifiedLine}`;
			const missed =
				disposition === "flagged"
					? "matched no finding pi-lens holds for this file"
					: "hides none of the findings pi-lens holds for this file";
			const text =
				named === 0
					? `${where} ${disposition} was recorded but ${missed}.${reanchorSuffix} Copy the line, message, rule and tool from lens_diagnostics and mark again.`
					: `${where} ${verb}.${reanchorSuffix}`;
			return {
				content: [{ type: "text" as const, text }],
				details: { anchor, disposition, line: verifiedLine, named },
			};
		},
	};
}
