/**
 * The ONE filter stack a findings surface applies before a diagnostic reaches
 * the agent: inline `pi-lens-ignore` comments (#442), stored dispositions
 * (#690 — false-positive/suppress/defer), and the project's `.pi-lens.json`
 * `rules.<id>.disable`/`select` policy, in that order.
 *
 * The order is load-bearing and is the one the per-edit dispatcher established:
 * inline suppression first (the user's in-file intent), then the stored marks,
 * then the project policy — so the policy filter sees the same set the per-edit
 * path produces, with no double counting and no policy-rejected leftovers.
 *
 * #3088: these were three separate calls open-coded in `lens-diagnostics.ts`'s
 * `mode=full` merge and nothing at all on the `lens_diagnostics source=lsp` /
 * `lsp_diagnostics` probe lane — so a finding an agent had marked
 * `false-positive` was hidden in `mode=delta`/`mode=full` and re-reported on
 * the lane `skills/pi-lens-lsp-navigation` steers agents to as PRIMARY. Both
 * lanes call this module now: `applyFindingPolicy` for surfaces that already
 * hold dispatch `Diagnostic`s, `applyLspFindingPolicy` for the probe lane,
 * which holds raw `LSPDiagnostic`s.
 */

import {
	applyDispositionsMultiFile,
	addDispositionMatch,
	matchedDispositions,
	type StrictSpans,
	hasAnyDispositionMarks,
	trustedCitedOwnerContent,
	type DispositionCandidate,
	type DispositionMatch,
} from "../diagnostic-dispositions.js";
import type { FileRole } from "../file-role.js";
import type { LSPDiagnostic } from "../lsp/client.js";
import { pathsEqual } from "../path-utils.js";
import { retagAuxiliaryDiagnostics } from "./auxiliary-lsp.js";
import { applyInlineSuppressions } from "./inline-suppressions.js";
import { readFileContent } from "./runners/utils.js";
import {
	applyRulePolicy,
	type ProjectRulePolicy,
	projectRulePolicy,
	type RulePolicy,
} from "./rule-policy.js";
import type { Diagnostic } from "./types.js";
import { convertLspDiagnostics } from "./utils/lsp-diagnostics.js";

/** The `(tool, rule)` pair a disposition anchor is derived from. Either half
 * may be absent — `lens_diagnostic_mark` takes both as optional. */
export interface FindingIdentity {
	tool?: string;
	rule?: string;
	/**
	 * #5910 review: the spelling of a STOP row on a finding the dispatch
	 * raises to a blocker after the filter. It matches as a blocker's does,
	 * by the strict anchor of its own line only (#1625 F1).
	 */
	asBlocker?: true;
}

export interface FindingPolicyOptions<T> {
	cwd: string;
	filePath: string;
	/**
	 * The file's CURRENT content. `""` is the documented fail-open input (the
	 * content could not be read): inline suppression becomes a no-op and the
	 * STRICT disposition anchor hashes an empty line, so it cannot match a mark
	 * made against real content and the finding stays VISIBLE. Weak-anchored
	 * suppress/defer never look at content and keep applying either way. Never
	 * hide a finding over an I/O error (AGENTS.md shape 48).
	 */
	content: string;
	policyMap: RulePolicy | undefined;
	/**
	 * Every `(tool, rule)` spelling a mark against THIS surface's rendering of
	 * the diagnostic can carry. Omit for a surface whose rendered identity IS
	 * the diagnostic's own `tool`/`rule` (dispatch, the widget, `mode=full`) —
	 * the default is exactly the behavior those surfaces already had.
	 */
	identities?: (diagnostic: T) => FindingIdentity[];
}

export interface FindingPolicyResult<T> {
	/** Survivors of the whole stack — what the surface renders. */
	kept: T[];
	/**
	 * Survivors of the CONTENT-derived step alone (inline `pi-lens-ignore`).
	 * A content-keyed cache records THIS, not `kept`: an inline comment cannot
	 * change without invalidating the entry, while a disposition mark and a
	 * `.pi-lens.json` rule can be revoked at any moment — caching their effect
	 * would keep a finding hidden long after its mark was removed.
	 */
	inlineKept: T[];
	/**
	 * Survivors of inline suppression AND the disposition filter, before the
	 * rule policy: `inlineKept` minus `disposed` is what marks hid. mode=full
	 * states that count (#1634), so the rule policy's own drops never read as
	 * "suppressed by disposition".
	 */
	disposed: T[];
}

/**
 * Inline suppression → stored dispositions → project rule policy, over
 * diagnostics that already carry dispatch identity (`tool`/`rule`/`line`).
 */
export function applyFindingPolicy<
	T extends DispositionCandidate & {
		rule?: string;
		code?: string;
		id?: string;
	},
>(diagnostics: T[], options: FindingPolicyOptions<T>): FindingPolicyResult<T> {
	const inlineKept = applyInlineSuppressions(diagnostics, options.content);
	const disposed = filterDisposed(inlineKept, options);
	return {
		kept: applyRulePolicy(disposed, options.policyMap, {
			root: options.cwd,
			filePath: options.filePath,
		}),
		inlineKept,
		disposed,
	};
}

/**
 * {@link applyFindingPolicy} over findings that may name files other than the
 * one being edited (#5044, the shape #5011 round 8 fixed for rule policy, F24).
 * A runner reports on several files (helm-lint puts chart-level findings on
 * `Chart.yaml`), so an inline `pi-lens-ignore` comment or a stored disposition
 * belongs to the file a finding NAMES (`filePath`, the key `applyRulePolicy`
 * reads), never to the edited one.
 *
 * - A finding with no path, or on `options.filePath`, takes `options.content`.
 * - A finding on another file is judged by that file's own current content,
 *   read once per call, and its dispositions are anchored on that file.
 * - Fail closed: a file that cannot be read, or that lies outside
 *   `options.cwd` (compared on the identity axis, so a link out is outside),
 *   is never trusted to suppress anything. Its findings pass the inline and
 *   disposition steps, weak-anchored marks included; only the rule policy,
 *   which reads no content, still applies.
 *
 * Results keep input order. A call whose findings all name the edited file
 * is exactly {@link applyFindingPolicy}.
 */
export function applyFindingPolicyByOwner<
	T extends DispositionCandidate & {
		rule?: string;
		code?: string;
		id?: string;
	},
>(diagnostics: T[], options: FindingPolicyOptions<T>): FindingPolicyResult<T> {
	const own: T[] = [];
	const byOwner = new Map<string, T[]>();
	for (const d of diagnostics) {
		const owner = (d as T & { filePath?: string }).filePath;
		if (!owner || owner === options.filePath) {
			own.push(d);
			continue;
		}
		const group = byOwner.get(owner);
		if (group) group.push(d);
		else byOwner.set(owner, [d]);
	}
	// A spelling of the edited file the string compare missed is still it.
	for (const [owner, group] of byOwner) {
		if (!pathsEqual(owner, options.filePath)) continue;
		own.push(...group);
		byOwner.delete(owner);
	}
	if (byOwner.size === 0) return applyFindingPolicy(diagnostics, options);

	const inlineKept = new Set<T>();
	const disposed = new Set<T>();
	const kept = new Set<T>();
	const collect = (result: FindingPolicyResult<T>): void => {
		for (const d of result.inlineKept) inlineKept.add(d);
		for (const d of result.disposed) disposed.add(d);
		for (const d of result.kept) kept.add(d);
	};
	collect(applyFindingPolicy(own, options));
	for (const [owner, group] of byOwner) {
		// The shared owner rule (#5044 r2 F2 moved it to
		// `clients/diagnostic-dispositions.ts` so the two cache-only readers
		// answer it the same way): outside the project root on the identity
		// axis, or unreadable, and this process trusts the file to suppress
		// nothing. The read stays behind the thunk, as the pre-#5044 ternary
		// had it, so a file outside the root is never opened.
		const content = trustedCitedOwnerContent(owner, options.cwd, () =>
			readFileContent(owner),
		);
		if (content === undefined) {
			collect({
				kept: applyRulePolicy(group, options.policyMap, {
					root: options.cwd,
					filePath: owner,
				}),
				inlineKept: group,
				disposed: group,
			});
			continue;
		}
		collect(
			applyFindingPolicy(group, { ...options, filePath: owner, content }),
		);
	}
	const inOrder = (survivors: Set<T>): T[] =>
		diagnostics.flatMap((d) => (survivors.has(d) ? [d] : []));
	return {
		kept: inOrder(kept),
		inlineKept: inOrder(inlineKept),
		disposed: inOrder(disposed),
	};
}

/** The project's `.pi-lens.json` `rules.<id>.disable`/`select`/`ignorePaths`
 * policy. One derivation for every surface that filters by it: each file reads
 * its config owner's policy, so a nested `.pi-lens.json` governs the files
 * under it. Resolved lazily and memoized per owner for the life of the
 * returned object. */
export function loadProjectRulePolicy(cwd: string): ProjectRulePolicy {
	return projectRulePolicy(cwd);
}

/**
 * Disposition filter over the candidate identities a mark can carry: the
 * diagnostics no mark drops ({@link findingDispositions}).
 */
function filterDisposed<T extends DispositionCandidate>(
	diagnostics: T[],
	options: FindingPolicyOptions<T>,
): T[] {
	const matched = findingDispositions(diagnostics, options);
	return matched.size === 0
		? diagnostics
		: diagnostics.filter((diagnostic) => !matched.has(diagnostic));
}

/**
 * The mark that drops each diagnostic under any identity a mark can carry
 * (`options.identities`), or no entry for one no mark drops.
 *
 * With no `identities` provider this is `matchedDispositions` on the diagnostics
 * themselves - one anchor pair per diagnostic, the behavior every existing
 * caller has. With one, the SAME `matchedDispositions` runs over the flattened
 * candidate list - no second strict/weak implementation to drift away from it
 * (#1617's single-source rule) - and a diagnostic drops when ANY of its
 * candidate identities was disposed. A reader that must agree with this
 * filter (the widget's mark reconcile and the mark tool's match count,
 * #5967) reads the marks here instead of re-deriving them.
 */
export function findingDispositions<T extends DispositionCandidate>(
	diagnostics: T[],
	options: Pick<
		FindingPolicyOptions<T>,
		"cwd" | "filePath" | "content" | "identities"
	> & {
		/** The caller's split of `content`, when it asks for spans too (#1649). */
		spans?: StrictSpans | undefined;
	},
): Map<T, DispositionMatch> {
	const identities = options.identities;
	if (!identities) {
		return matchedDispositions(
			diagnostics,
			options.cwd,
			options.filePath,
			options.content,
			options.spans,
		);
	}
	const matched = new Map<T, DispositionMatch>();
	// Same zero-I/O hoist the cache-only modes use (#1625 F2): with no matched at
	// all there is nothing a candidate expansion could match, so the probe lane
	// pays no per-finding allocation for the overwhelmingly common empty store.
	if (!diagnostics.length || !hasAnyDispositionMarks(options.cwd)) {
		return matched;
	}
	const expanded = diagnostics.flatMap((diagnostic) =>
		identities(diagnostic).map(({ asBlocker, ...identity }) => ({
			diagnostic,
			candidate: {
				...identity,
				message: diagnostic.message,
				...(diagnostic.rawMessage !== undefined && {
					rawMessage: diagnostic.rawMessage,
				}),
				...(diagnostic.line !== undefined && { line: diagnostic.line }),
				...(asBlocker === true
					? { semantic: "blocking" }
					: diagnostic.semantic !== undefined && {
							semantic: diagnostic.semantic,
						}),
				finding: diagnostic,
			} satisfies DispositionCandidate,
		})),
	);
	const byCandidate = matchedDispositions(
		expanded.map((entry) => entry.candidate),
		options.cwd,
		options.filePath,
		options.content,
		options.spans,
	);
	for (const { diagnostic, candidate } of expanded) {
		const match = byCandidate.get(candidate);
		if (!match) continue;
		// One finding, several spellings: the decision ranks across them as it
		// ranks across one spelling's marks, and every anchor is kept.
		addDispositionMatch(matched, diagnostic, match.anchor, match.disposition);
		const all = matched.get(diagnostic)?.anchors ?? [];
		for (const anchor of match.anchors) {
			if (!all.includes(anchor)) all.push(anchor);
		}
	}
	return matched;
}

/**
 * The identities a mark against a row of a session-wide surface (the widget,
 * the session read) can carry: a blocker also takes the STOP block's spellings
 * ({@link inlineBlockerIdentities}), any other finding only its own, the rule
 * the dispatcher applies to a finding it does not promote (#5711 review r1 F1).
 */
export function renderedDispositionIdentities(diagnostic: {
	tool?: string;
	rule?: string;
	semantic?: string;
}): FindingIdentity[] {
	if (diagnostic.semantic === "blocking")
		return inlineBlockerIdentities(diagnostic);
	return [
		{
			...(diagnostic.tool !== undefined && { tool: diagnostic.tool }),
			...(diagnostic.rule !== undefined && { rule: diagnostic.rule }),
		},
	];
}

/**
 * #3088 / AGENTS.md shape 26: the identity spellings a mark against a probe
 * finding can carry, derived from the surfaces that RENDER it rather than
 * guessed:
 *
 *  - `convertLspDiagnostics` + `retagAuxiliaryDiagnostics` — the canonical
 *    dispatch identity (`tool: "lsp"`, or the auxiliary's own id, and
 *    `rule: "<source>:<code>"`). This is what the widget footer, `mode=delta`
 *    and `mode=full` render, so it is the spelling of a mark made anywhere
 *    else in the session.
 *  - `formatDiag` in `tools/lsp-diagnostics.ts` — the probe's OWN text render
 *    is `[<source>] (<code>)`, so a mark made from THIS lane's output carries
 *    `tool: "<source>"`, `rule: "<code>"`.
 *
 * plus, for each, the form with `tool` omitted: `lens_diagnostic_mark`'s
 * `tool` parameter is optional and #3088's own reproduction omits it. A
 * single-spelling filter honors a mark made on one surface while re-reporting
 * the same finding when the mark was made on the other, which is exactly the
 * non-convergence #3088 reported.
 */
function probeIdentities(
	canonical: DispositionCandidate,
	raw: LSPDiagnostic | undefined,
): FindingIdentity[] {
	const rendered: Array<[string | undefined, string | undefined]> = [
		[canonical.tool, canonical.rule],
	];
	if (
		raw !== undefined &&
		(raw.source !== undefined || raw.code !== undefined)
	) {
		rendered.push([
			raw.source,
			raw.code === undefined ? undefined : String(raw.code),
		]);
	}
	return expandRenderedIdentities(rendered);
}

/**
 * #3102: the identity spellings a mark against a surface that renders a
 * finding's RULE but never its TOOL can carry — the turn-end late-auxiliary
 * advisory (`<file>:<line>:<col> [<rule>] <message>`) and the cold-neighbour
 * cascade run (`line N, col M rule=<rule>: <message>`). Both print the
 * canonical dispatch `rule`, so a mark made ELSEWHERE (the widget, `mode=full`)
 * carries the full `(tool, rule)` pair while a mark made from the surface's own
 * output has no tool to pass on — and `lens_diagnostic_mark`'s `tool` parameter
 * is optional. Honoring only one of the two spellings is exactly the
 * non-convergence #3088 reported, so both go through the SAME expansion
 * `probeIdentities` uses.
 */
export function renderedRuleIdentities(diagnostic: {
	tool?: string;
	rule?: string;
}): FindingIdentity[] {
	return expandRenderedIdentities([[diagnostic.tool, diagnostic.rule]]);
}

/**
 * #3246: the identity spellings a mark against a surface that renders NEITHER
 * the tool NOR the rule can carry — the turn-end unresolved-inline-blocker
 * body, whose every line is `formatDiagnostics`' `  L<n>: <message>` (plus an
 * optional fix hint). An agent marking from that text has only the message and
 * the line to give `lens_diagnostic_mark`, whose `tool` AND `rule` parameters
 * are both optional, so the mark's anchor carries neither; a mark made from the
 * widget or `mode=full` carries the full canonical pair for the same finding.
 * Honoring one spelling and not the other is exactly the non-convergence #3088
 * reported, so both go through the SAME expansion `probeIdentities` uses. The
 * bare spelling stays safe for this STOP-tier surface because a `"blocking"`
 * diagnostic can only ever be dropped by the STRICT, content-bound
 * false-positive anchor (`applyDispositions`' F1 rule), which still binds the
 * normalized message and the flagged line's content hash.
 */
export function inlineBlockerIdentities(diagnostic: {
	tool?: string;
	rule?: string;
}): FindingIdentity[] {
	return expandRenderedIdentities([
		[diagnostic.tool, diagnostic.rule],
		[undefined, undefined],
	]);
}

/**
 * The whole stack for a turn-end PUSH surface that renders dispatch
 * diagnostics for ONE file — the late-auxiliary drain (#3102) and the
 * late-runner drain (#3248), which are the same shape: a post-freshness-gate
 * `Diagnostic[]`, a `<file>:<line>:<col> [<rule>] <message>` rendering that
 * prints the rule but never the tool, and a suppressed count the caller
 * surfaces once per delivery (#1616).
 *
 * It exists so those two lanes cannot drift apart: this used to be open-coded
 * at the late-auxiliary site, and #3248 would have made a second copy of the
 * identical four arguments — the single-source rule's exact failure shape. The
 * caller still owns its own content read, because the two lanes read on
 * different schedules (the auxiliary drain reads once per FILE across several
 * server pairs; the runner drain reads once per pending runner).
 *
 * `content` is `undefined` when the file could not be read: it becomes `""`,
 * `FindingPolicyOptions.content`'s documented fail-open input, so the STRICT
 * anchor cannot match and nothing is hidden over an I/O error (shape 48).
 */
export function applyPushedFindingPolicy<
	T extends DispositionCandidate & {
		rule?: string;
		code?: string;
		id?: string;
	},
>(
	findings: T[],
	options: { cwd: string; filePath: string; content: string | undefined },
): { kept: T[]; suppressed: number } {
	const { kept } = applyFindingPolicyByOwner(findings, {
		cwd: options.cwd,
		filePath: options.filePath,
		content: options.content ?? "",
		// The file's own config owner decides, so a nested `.pi-lens.json` applies.
		policyMap: loadProjectRulePolicy(options.cwd),
		identities: renderedRuleIdentities,
	});
	return { kept, suppressed: findings.length - kept.length };
}

/**
 * {@link applyPushedFindingPolicy} over findings from several files: grouped by
 * `filePath` in first-seen order, one content read per file, one summed
 * suppressed count. `kept` keeps that grouping (each file's survivors in input
 * order), which is the order the turn-end code-quality advisory has always
 * rendered.
 */
export function applyPushedFindingPolicyByFile<
	T extends DispositionCandidate & {
		filePath: string;
		rule?: string;
		code?: string;
		id?: string;
	},
>(findings: readonly T[], cwd: string): { kept: T[]; suppressed: number } {
	const byFile = new Map<string, T[]>();
	for (const finding of findings) {
		const group = byFile.get(finding.filePath);
		if (group) group.push(finding);
		else byFile.set(finding.filePath, [finding]);
	}
	const kept: T[] = [];
	let suppressed = 0;
	for (const [filePath, group] of byFile) {
		const policy = applyPushedFindingPolicy(group, {
			cwd,
			filePath,
			content: readFileContent(filePath),
		});
		kept.push(...policy.kept);
		suppressed += policy.suppressed;
	}
	return { kept, suppressed };
}

/** Every rendered `(tool, rule)` spelling plus the `tool`-omitted form of
 * each, de-duplicated, in order. One derivation for both callers. */
function expandRenderedIdentities(
	rendered: Array<[string | undefined, string | undefined]>,
): FindingIdentity[] {
	const out: FindingIdentity[] = [];
	const seen = new Set<string>();
	for (const [tool, rule] of rendered) {
		// Both spellings also in the `tool`-omitted form the mark tool admits.
		for (const candidateTool of [tool, undefined]) {
			const key = `${candidateTool ?? ""}\u0000${rule ?? ""}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({
				...(candidateTool !== undefined && { tool: candidateTool }),
				...(rule !== undefined && { rule }),
			});
		}
	}
	return out;
}

export interface LspFindingPolicyResult {
	/** The surviving raw diagnostics, in input order. */
	kept: LSPDiagnostic[];
	/** Survivors of inline suppression alone — what a content-keyed cache
	 * records; see `FindingPolicyResult.inlineKept`. */
	inlineKept: LSPDiagnostic[];
}

/* No drop COUNT is returned here on purpose (round 2 F1): the number an agent
 * is shown has to be scoped to that caller's severity threshold, and this
 * module must not learn about a threshold its other caller (`mode=full`) does
 * not have. `kept` versus the input is all a caller needs to derive its own. */

/**
 * The probe lane's entry point: the same stack, over RAW LSP diagnostics.
 *
 * Identity comes from the two shared converters the widget footer already runs
 * on this very path (`convertLspDiagnostics` + `retagAuxiliaryDiagnostics`),
 * never a third derivation — a second copy of the conversion giving the same
 * finding a different `rule`, and orphaning every mark against it, is the #692
 * defect itself.
 *
 * `retagAuxiliaryDiagnostics` is used for its in-place re-tag only; its own
 * drop set (native aux comments, `skipTestFiles`) is deliberately ignored here
 * because `applyAuxiliarySuppressions` already applied exactly that filter to
 * these diagnostics at collection time — re-dropping would double-apply a
 * filter this route owns upstream.
 */
export function applyLspFindingPolicy(
	diagnostics: LSPDiagnostic[],
	options: {
		cwd: string;
		filePath: string;
		/** `undefined` when the content could not be read — see `content` above. */
		content: string | undefined;
		policyMap: RulePolicy | undefined;
		fileRole: FileRole;
	},
): LspFindingPolicyResult {
	if (!diagnostics.length)
		return { kept: diagnostics, inlineKept: diagnostics };
	const content = options.content ?? "";
	// `convertLspDiagnostics` drops entries with no start line, which would
	// break the 1:1 index alignment `retagAuxiliaryDiagnostics` and the map-back
	// below depend on. Partition first so the converted array IS aligned with
	// `anchored`; a line-less entry passes straight through (it carries no line
	// for an anchor to bind to, and dropping it would silently lose a finding
	// this filter has no claim over).
	const anchored: LSPDiagnostic[] = [];
	for (const diagnostic of diagnostics) {
		if (diagnostic.range?.start?.line !== undefined) anchored.push(diagnostic);
	}
	if (!anchored.length) return { kept: diagnostics, inlineKept: diagnostics };
	const converted = convertLspDiagnostics(anchored, options.filePath);
	retagAuxiliaryDiagnostics(converted, anchored, content, {
		cwd: options.cwd,
		fileRole: options.fileRole,
	});
	// `convertLspDiagnostics` maps its (pre-filtered) input 1:1, so `converted[i]`
	// belongs to `anchored[i]`. Pair them up front and work from the pairing: a
	// converted entry with no counterpart is simply never paired, so it can never
	// be dropped — fail open, never hide a finding this filter could not identify.
	const rawByConverted = new Map<Diagnostic, LSPDiagnostic>();
	for (const [index, diagnostic] of converted.entries()) {
		const raw = anchored[index];
		if (raw !== undefined) rawByConverted.set(diagnostic, raw);
	}
	const { kept, inlineKept } = applyFindingPolicy(converted, {
		cwd: options.cwd,
		filePath: options.filePath,
		content,
		policyMap: options.policyMap,
		identities: (diagnostic) =>
			probeIdentities(diagnostic, rawByConverted.get(diagnostic)),
	});
	const survivorsOf = (survivors: Diagnostic[]): LSPDiagnostic[] => {
		if (survivors.length === converted.length) return diagnostics;
		const keptConverted = new Set(survivors);
		const dropped = new Set<LSPDiagnostic>();
		for (const [diagnostic, raw] of rawByConverted) {
			if (!keptConverted.has(diagnostic)) dropped.add(raw);
		}
		return diagnostics.filter((d) => !dropped.has(d));
	};
	return { kept: survivorsOf(kept), inlineKept: survivorsOf(inlineKept) };
}

/**
 * The identity {@link filterFindingsByDisposition} reads off a finding: the
 * disposition-anchor fields plus the path a mark binds. A caller holding a
 * full `ProjectDiagnostic` satisfies it unchanged; a caller whose own store
 * already kept just these fields — the cascade's pending neighbour errors
 * (#5344) — passes them through instead of fabricating the analyser-only
 * fields (`severity`, `runner`, `source`) that no anchor reads.
 */
export type DispositionIdentitySource = DispositionCandidate & {
	filePath: string;
};

/**
 * #1617: turn_end reads gitleaks/govulncheck/trivy straight from their
 * session-scan caches and formats them into advisory/blocker text — a
 * reporting lane parallel to (and, before this fix, entirely bypassing)
 * `dispatcher.ts:924`'s `applyDispositions` filter. An agent-marked
 * false-positive/won't-fix on one of these findings never suppressed it
 * here, so it re-reported on every turn.
 *
 * Filters `findings` through the SAME anchor derivation the dispatch path
 * and `lens_diagnostics mode=full` use (`applyDispositionsMultiFile` in
 * `diagnostic-dispositions.ts`), keyed off each lane's own canonical
 * `ProjectDiagnostic` adapter (`toDiagnostic`) — the exact tool/rule/message
 * identity `lens_diagnostics` already surfaces and `lens_diagnostic_mark`
 * already anchors a mark against, not a second, cloned identity that would
 * silently diverge from what the agent actually marked.
 *
 * Returns the surviving findings plus how many were dropped, so a caller can
 * still surface a "suppressed by disposition: N" trace (the #1616
 * suppressed-bucket rule — a security finding must never vanish with no
 * trace, even when the disposition that dropped it is working as intended).
 */
export function filterFindingsByDisposition<F>(
	findings: F[],
	cwd: string,
	toDiagnostic: (finding: F) => DispositionIdentitySource,
): { kept: F[]; suppressed: number } {
	if (findings.length === 0) return { kept: findings, suppressed: 0 };
	// #3248: every `(tool, rule)` spelling a mark against these findings can
	// carry, not just the canonical one. NONE of these turn-end surfaces prints
	// a tool — knip renders `<file>:<line> — <type>: <name>`, dead-code
	// `unused <kind> <name>`, the security lanes `Potential secret: <rule>` —
	// so an agent marking from what it was SHOWN has no tool to pass, and
	// `lens_diagnostic_mark`'s `tool` parameter is optional. Honouring only the
	// spelling `lens_diagnostics` happens to show is the #3088 non-convergence,
	// and it is fixed HERE, once, for every caller of this helper rather than
	// per lane. Widening is safe for the blocking members because a
	// `semantic: "blocking"` finding can still only be dropped by the STRICT,
	// content-bound false-positive anchor, which keeps binding the normalized
	// message and the flagged line's content.
	// The expanded candidate is a `DispositionCandidate` with a path, NOT a
	// `ProjectDiagnostic`: the tool-omitted spelling has no `tool`, which that
	// type requires. Only the anchor derivation reads it.
	const candidates = findings.flatMap((finding) => {
		const diagnostic = toDiagnostic(finding);
		return renderedRuleIdentities(diagnostic).map((identity) => ({
			finding,
			candidate: {
				filePath: diagnostic.filePath,
				message: diagnostic.message,
				...(diagnostic.line !== undefined && { line: diagnostic.line }),
				...(diagnostic.semantic !== undefined && {
					semantic: diagnostic.semantic,
				}),
				...(identity.tool !== undefined && { tool: identity.tool }),
				...(identity.rule !== undefined && { rule: identity.rule }),
				finding: diagnostic,
			} satisfies DispositionCandidate & { filePath: string },
		}));
	});
	const survivors = new Set(
		applyDispositionsMultiFile(
			candidates.map((c) => c.candidate),
			cwd,
			(d) => d.filePath,
		),
	);
	const disposed = new Set<F>();
	for (const candidate of candidates) {
		if (!survivors.has(candidate.candidate)) disposed.add(candidate.finding);
	}
	const kept =
		disposed.size === 0
			? findings
			: findings.filter((finding) => !disposed.has(finding));
	return { kept, suppressed: findings.length - kept.length };
}
