/**
 * Shared "finding identity" primitive (#1816 item 2, unifying the #533
 * canonicalization fix that only reached one of three copies).
 *
 * Three call sites independently hand-rolled the same shape — a hash over
 * `relativeFile|tool|rule|...|normalizedMessage` — to derive a stable id for
 * a diagnostic/finding: `diagnostic-dispositions.ts` (dd:/ddw:),
 * `actionable-warnings.ts` (aw:), and `code-quality-warnings.ts` (cq:). Only
 * `diagnostic-dispositions.ts`'s `relativeFile` routed both `cwd` and
 * `filePath` through `normalizeMapKey` before computing the relative path
 * (see the #1024/#210-class comment this module's `relativeFile` carries
 * forward) — the other two hashed the RAW inputs, so a drive-letter-case or
 * slash-variant `filePath` produced a different id in the warning stores
 * than dispositions would compute for the identical file. This module is the
 * single source for all three: one canonicalizing `relativeFile`, one
 * `normalizeMessage`, one `hashText`, and one hash length.
 *
 * Hash length: dispositions used 12 hex chars, the two warning builders used
 * 10. This module picks 12 (dispositions' length — dispositions is the older,
 * more heavily-audited call site) for every finding id going forward.
 * Callers that persist ids in a keyed on-disk store (only
 * `actionable-warnings.ts` does; see its own module doc) are responsible for
 * back-compat lookups against ids computed under their PRE-#1816 formula —
 * this module does not attempt migration itself, since it has no way to know
 * which callers persist and which are ephemeral-per-turn.
 *
 * Which key answers which question (#6085). "Is this the same finding" has
 * three answers, because three things ask it; a fourth key outside this module
 * answers a question none of them does and says so where it lives.
 *
 * 1. The same finding from ANOTHER LANE, at one look: {@link crossLaneKey}
 *    (place and normalized rule), and {@link standingFindings} over a whole
 *    collected set. The dispatcher's overlap dedupe and delta and the
 *    `lens_diagnostics` merge read them.
 * 2. The same finding at a LATER LOOK, wherever it moved: {@link findingIdentity}
 *    (tool, rule, normalized message), {@link foldedFindingIdentity} where the
 *    message cites its own line. The widget's retention match, the recorded
 *    blocker carry, the replay latch and the cited-row retire read it.
 * 3. The MARK ANCHOR, what a disposition binds: {@link stableFindingId} and
 *    the anchors `clients/diagnostic-dispositions.ts` builds on it.
 *
 * Kept outside it, by decision (#6085): `laneCopyStandsFor`'s key (a rule on a
 * line, ranked by severity, scoped to one file's lane list: "does the
 * answering lane already deliver this", not "is this the same finding") and
 * `cascadeErrorKey` (the id, position and EXACT message of one lane's output
 * across turns: the line the agent read, so a reworded line is another line;
 * a late answer's told findings are kept by it plus the severity, #6471).
 * `tests/clients/finding-identity-table.test.ts` runs the keys over the same
 * cells; a new key of this shape joins that table.
 */

import { createHash } from "node:crypto";
import { normalizeRuleId } from "./dispatch/rule-id-normalize.js";
import { normalizeMapKey, relativeInside } from "./path-utils.js";

/** Every finding id in this codebase truncates its sha256 hex digest to this
 * many characters. Single source so the three call sites this module
 * unifies (and any future one) can't drift back apart the way the pre-#1816
 * 10-vs-12 split did. */
export const FINDING_ID_HASH_LENGTH = 12;

/**
 * A message with its spacing folded and its case KEPT: what tells two findings
 * at one place apart (#6085). PHPStan names `$foo` and `$Foo` there, two
 * variables, so {@link normalizeMessage}'s case fold would hide one.
 */
export function foldSpace(message: string): string {
	return message.replace(/\s+/g, " ").trim();
}

/** Exported so a cross-check against a live diagnostic's message (e.g.
 * lens-diagnostic-mark's widget match) folds whitespace/case the same way id
 * derivation does — a second, slightly different normalizer would make a
 * real match invisible. */
export function normalizeMessage(message: string): string {
	return foldSpace(message).toLowerCase();
}

/** How many characters a rendered finding line prints of its message before
 * cutting. `displayedMessage` owns it so the render and the disposition alias
 * cannot report two different budgets. */
export const DISPLAYED_MESSAGE_MAX_CHARS = 100;

/**
 * The message a rendered finding LINE shows: its first line, cut at
 * {@link DISPLAYED_MESSAGE_MAX_CHARS} characters.
 *
 * It lives beside {@link normalizeMessage} because it answers the same
 * question from the other side: which spelling of a message the agent has in
 * hand when it marks. `formatCascadeNeighborDiagnostics` renders every cascade
 * line through it, so an agent marking what it was SHOWN spells the DISPLAYED
 * form, while the anchor hashed the whole message — for a multiline or
 * over-budget error those are different strings and the mark anchored on a
 * message no finding carries (#5367). The disposition seam therefore accepts
 * this form as an alias of the message it was cut from, through this ONE
 * derivation: a second spelling of the 100-character, first-line rule is how
 * the two sides drifted apart in the first place.
 */
export function displayedMessage(message: string): string {
	const [firstLine = ""] = message.split("\n");
	return firstLine.slice(0, DISPLAYED_MESSAGE_MAX_CHARS);
}

/**
 * True when {@link displayedMessage} may say something the full message does
 * not: the display form is a possible CUT, so a mark spelled from it needs the
 * #5367 alias. The test is the structure that cuts — a newline, or more than
 * the budget — never a second normalization, because `applyDispositions` runs
 * it per finding on the per-edit dispatch path. It errs towards `true` (a
 * trailing whitespace-only line is cut by structure and identical after
 * folding), which costs one redundant anchor pair and can never drop a finding
 * the message itself would have kept.
 */
export function messageIsCutWhenDisplayed(message: string): boolean {
	return message.length > DISPLAYED_MESSAGE_MAX_CHARS || message.includes("\n");
}

/**
 * The message without the `[<rule>] ` prefix a runner folded into it, or
 * `undefined` when the message does not open with the finding's own rule.
 *
 * Many runners write their code into the message (`[import-not-found] Cannot
 * find ...` from mypy; shellcheck, hadolint, yamllint, tflint and others do the
 * same), and a rendered finding line prints that message whole. An agent that
 * marks what it was shown passes the bracket as `rule` and the rest as
 * `message`, so its anchor hashes a message no finding carries. The
 * disposition seam accepts this form as an alias of the message it came from,
 * through this one derivation. Only the finding's OWN rule is stripped: a
 * bracket naming anything else (a category, another rule) is message text.
 */
export function messageWithoutRulePrefix(
	message: string,
	rule: string | undefined,
): string | undefined {
	if (!rule) return undefined;
	const prefix = `[${rule}]`;
	if (!message.startsWith(prefix)) return undefined;
	const rest = message.slice(prefix.length).trim();
	return rest.length > 0 ? rest : undefined;
}

/**
 * #6085: the same finding as another lane reports it. A language server and
 * its CLI (#4640), or two tools that word one finding differently (#5816),
 * report it at one place under one rule, so the key is the place and the
 * normalized rule: the server's `Pyright:<code>` and the CLI's `<code>` are
 * one rule (`normalizeRuleId`, #4629).
 *
 * Not in it, each for a reason the table in
 * `tests/clients/finding-identity-table.test.ts` pins:
 *
 * - the tool and the message: they are what differs between lanes. A caller
 *   that must keep ONE lane's messages at one place apart (#5816) adds them
 *   on top of this key, as the dispatcher's dedupe and the `lens_diagnostics`
 *   merge do; it never reads the key as "one finding" alone.
 * - the defect class: `classifyDiagnostic` reads the rule, the tool NAME and
 *   the message TEXT, so it is the one field of the old dispatcher key that
 *   a second lane's wording can change while the finding stays the same: a
 *   copy whose wording tripped a hint split from its twin and was listed
 *   twice. The price, accepted: two tools whose rule strings are equal at one
 *   place are one finding even when they mean different things (no shipped
 *   runner's rule literal collides across tools today).
 * - a missing line or column reads as unknown (`?`), never as 1: a lane that
 *   states no column says nothing about where, and a pair that may be two
 *   findings stays apart (a duplicate costs a line, a merge can hide a
 *   blocker).
 *
 * `filePath` is the file's path identity (`normalizeMapKey`), which the
 * caller holds already: the dispatcher's runner executor resolves every
 * diagnostic's path (`resolveRunnerPath`) before any key reads it, and
 * `lens_diagnostics` keys by its own `fileKey`. The key does not realpath it
 * again, since the dispatcher reads it per finding on the per-edit path. A
 * rule-less finding falls back to its `id`, then its `tool`, so two tools'
 * rule-less findings at one place are two findings.
 */
export function crossLaneKey(d: {
	filePath: string;
	line?: number | undefined;
	column?: number | undefined;
	rule?: string | undefined;
	id?: string | undefined;
	tool?: string | undefined;
}): string {
	const rule = normalizeRuleId(d.rule || d.id || d.tool || "unknown");
	return `${d.filePath}:${d.line ?? "?"}:${d.column ?? "?"}:${rule}`;
}

/**
 * Which findings of one collected set stand, when lanes report the same place
 * (#6085). The one rule the dispatcher's overlap dedupe and the
 * `lens_diagnostics` merge both apply, over the WHOLE set, never row by row:
 * a decision taken as rows arrive depends on their order (a merge that did so
 * listed one message twice and dropped another for 42 of 135 orders).
 *
 * Per {@link crossLaneKey}, one tool's findings are one per message
 * (`foldSpace`; the best-ranked copy stands, the first on a tie), and
 * another tool's are copies of the standing lane's: the lane holding the
 * best-ranked copy stands (the first lane on a tie), and another lane is
 * dropped unless it reports MORE messages there than the standing one, because
 * wordings differ between tools and which of its findings is uncopied is then
 * unknown (#5816). Over the lanes that stand, a message is listed once, whatever
 * tool reports it: its best-ranked copy stands, the standing lane's on a tie,
 * else the first in input order, so a larger lane adds the messages the
 * standing lane lacks and never a second row of one it holds. The kept rows
 * come back in input order.
 */
export function standingFindings<T>(
	rows: readonly T[],
	read: (row: T) => {
		filePath: string;
		line?: number | undefined;
		column?: number | undefined;
		rule?: string | undefined;
		id?: string | undefined;
		tool?: string | undefined;
		message: string;
	},
	rank: (row: T) => number,
): T[] {
	// crossLaneKey -> tool -> message -> the standing copy's index
	const byKey = new Map<string, Map<string, Map<string, number>>>();
	const kept = new Set<number>();
	const score = (index: number): number => rank(rows[index] as T);
	rows.forEach((row, index) => {
		const d = read(row);
		const key = crossLaneKey(d);
		const tools = byKey.get(key) ?? new Map<string, Map<string, number>>();
		byKey.set(key, tools);
		const lane = tools.get(d.tool ?? "") ?? new Map<string, number>();
		tools.set(d.tool ?? "", lane);
		const message = foldSpace(d.message);
		const current = lane.get(message);
		if (current === undefined || score(index) > score(current))
			lane.set(message, index);
	});
	const best = (lane: Map<string, number>) =>
		[...lane.values()].reduce((top, index) => Math.max(top, score(index)), 0);
	for (const tools of byKey.values()) {
		const lanes = [...tools.values()];
		const standing = lanes.reduce(
			(a, b) => (best(b) > best(a) ? b : a),
			lanes[0] as (typeof lanes)[number],
		);
		// The lanes that stand: the standing lane, then each lane of more
		// messages in input order. Over them each message is listed once, so the
		// larger lane's copy of the standing lane's row is not a second row: the
		// best-ranked copy stands, the standing lane's on a tie (it comes first
		// and only a strictly better copy replaces it), else the first in input.
		const larger = lanes
			.flatMap((lane) =>
				lane !== standing && lane.size > standing.size ? [...lane] : [],
			)
			.sort(([, a], [, b]) => a - b);
		const chosen = new Map<string, number>();
		for (const [message, index] of [...standing, ...larger]) {
			const held = chosen.get(message);
			if (held === undefined || score(index) > score(held))
				chosen.set(message, index);
		}
		for (const index of chosen.values()) kept.add(index);
	}
	return rows.flatMap((row, index) => (kept.has(index) ? [row] : []));
}

/**
 * A finding's line-agnostic identity: `[tool, rule, normalised message]`. The
 * same finding keeps it when an edit above it moves its line, and two
 * occurrences of one rule with one message share it, so callers that must
 * tell occurrences apart count matches (see {@link retainRecordedFindings}).
 * Shared by the widget's retention match (`widget-state.ts`) and the
 * recorded-blocker carry (#4484 round 2).
 */
export function findingIdentity(d: {
	tool?: string | undefined;
	rule?: string | undefined;
	message: string;
}): string {
	return JSON.stringify([
		d.tool ?? "",
		d.rule ?? "",
		normalizeMessage(d.message),
	]);
}

/**
 * #4484 round 3: {@link findingIdentity} with digit runs folded, so a message
 * that cites its own line (helm-lint's `deploy.yaml:4: …`) keeps it when the
 * line moves. The recorded-blocker carry matches on it, and round 5's record
 * merge dedupes on it.
 */
export function foldedFindingIdentity(d: {
	tool?: string | undefined;
	rule?: string | undefined;
	message: string;
}): string {
	return findingIdentity({ ...d, message: d.message.replace(/\d+/g, "#") });
}

/**
 * #4484 round 4: the position a carry reads when a recorded finding has no
 * usable position (no alignment, or round 5's stale line). The finding then
 * matches its identity anywhere its {@link LineKeys} allow.
 */
export const ANY_POSITION = "anywhere";

/** The line-text key of a finding that any line text matches. */
export const ANY_LINE_TEXT = "any-text";

/**
 * Which line text a finding stands on, for a match at {@link ANY_POSITION}: a
 * prior finding takes an observed one of its own key. `ANY_LINE_TEXT` on either
 * side matches; `undefined` matches nothing, except that a prior
 * `ANY_LINE_TEXT` takes any observed finding. A key, not a test of a pair, so
 * pairing reads each finding once (#6911).
 */
export interface LineKeys<T> {
	prior: (finding: T) => number | typeof ANY_LINE_TEXT | undefined;
	observed: (finding: T) => number | typeof ANY_LINE_TEXT | undefined;
}

/** Observed findings of one key, in observed order. */
interface Row<T> {
	d: T;
	order: number;
}
interface Queue<T> {
	rows: Row<T>[];
	next: number;
}
function file<K, T>(map: Map<K, Queue<T>>, key: K, d: T, order: number): void {
	const queue = map.get(key);
	if (queue) queue.rows.push({ d, order });
	else map.set(key, { rows: [{ d, order }], next: 0 });
}

/**
 * #4484: which recorded findings a fresh observation leaves standing (R3 in
 * PR #4491's round-3 table). A prior finding is matched by an observed finding
 * of the same {@link findingIdentity} that sits at the prior finding's
 * position (`positionOf`: its line, aligned to the observed bytes), and is
 * replaced by that observed copy, one per prior entry. Identity alone is not
 * enough: two occurrences of one rule share it, so an untouched occurrence
 * elsewhere would stand in for a fixed one. Digit runs in the message are
 * folded, so a message that cites its own line (helm-lint's
 * `deploy.yaml:4: …`) still matches after the line moves. A prior finding
 * with no position (its line was edited or deleted) is matched by nothing.
 * Round 4: a prior finding at {@link ANY_POSITION} (no usable position) is
 * matched by its identity at any line, after every positioned prior finding
 * took its match; that fails closed. Round 5: only by an observed finding
 * `lineKeys` accept (its line holds the prior finding's text), so a
 * same-rule finding on another line's text never stands in. An unmatched prior entry
 * survives only when `keepUnobserved` says its source gave no verdict;
 * otherwise the observation retired it. Observed findings no prior entry
 * matched are not returned: an observation keeps a recorded finding, it never
 * records one by itself.
 */
export function retainRecordedFindings<
	T extends {
		tool?: string | undefined;
		rule?: string | undefined;
		message: string;
		line?: number | undefined;
	},
>(
	prior: readonly T[],
	observed: readonly T[],
	options: {
		positionOf: (finding: T) => number | undefined | typeof ANY_POSITION;
		keepUnobserved: (finding: T) => boolean;
		lineKeys?: LineKeys<T>;
	},
): { kept: T[]; retired: T[] } {
	const identity = foldedFindingIdentity;
	const byPlace = new Map<string, Queue<T>>();
	const byIdentity = new Map<string, Queue<T>>();
	observed.forEach((d, order) => {
		const key = identity(d);
		file(byIdentity, key, d, order);
		if (d.line !== undefined) file(byPlace, `${key}@${d.line}`, d, order);
	});
	const taken = new Set<T>();
	// The first row of a queue nobody took. A row is passed over once.
	const head = (queue: Queue<T> | undefined): Row<T> | undefined => {
		if (!queue) return undefined;
		let row = queue.rows[queue.next];
		while (row && taken.has(row.d)) row = queue.rows[++queue.next];
		return row;
	};
	const take = (row: Row<T> | undefined): T | undefined => {
		if (row) taken.add(row.d);
		return row?.d;
	};
	const byText = new Map<string, Map<unknown, Queue<T>>>();
	const takeOnText = (d: T): T | undefined => {
		const key = identity(d);
		const keys = options.lineKeys;
		const wanted = keys ? keys.prior(d) : ANY_LINE_TEXT;
		if (wanted === undefined) return undefined;
		// No keys, or a prior any text matches: the first of its identity.
		if (!keys || wanted === ANY_LINE_TEXT)
			return take(head(byIdentity.get(key)));
		let texts = byText.get(key);
		if (!texts) {
			texts = new Map();
			for (const row of byIdentity.get(key)?.rows ?? []) {
				const text = keys.observed(row.d);
				if (text !== undefined) file(texts, text, row.d, row.order);
			}
			byText.set(key, texts);
		}
		const same = head(texts.get(wanted));
		const any = head(texts.get(ANY_LINE_TEXT));
		return take(any && !(same && same.order < any.order) ? any : same);
	};
	const positions = prior.map((d) => options.positionOf(d));
	const matches = prior.map((d, i) => {
		const at = positions[i];
		return typeof at === "number"
			? take(head(byPlace.get(`${identity(d)}@${at}`)))
			: undefined;
	});
	prior.forEach((d, i) => {
		if (positions[i] === ANY_POSITION) matches[i] = takeOnText(d);
	});
	const kept: T[] = [];
	const retired: T[] = [];
	prior.forEach((d, i) => {
		const match = matches[i];
		if (match !== undefined) kept.push(match);
		else if (options.keepUnobserved(d)) kept.push(d);
		else retired.push(d);
	});
	return { kept, retired };
}

/**
 * #5910 review: the recorded findings that an observed finding of the same
 * {@link foldedFindingIdentity} still stands for, each observed finding once,
 * with each recorded finding paired to the copy that matched it. It is
 * {@link retainRecordedFindings} with no unobserved finding kept, so a
 * recorded finding is matched only at its own position (PR #5909 verify G1:
 * an identical finding on another line is another occurrence).
 */
export function recordedFindingsStillReported<
	T extends {
		tool?: string | undefined;
		rule?: string | undefined;
		message: string;
		line?: number | undefined;
	},
>(
	recorded: readonly T[],
	observed: readonly T[],
	place: {
		positionOf: (finding: T) => number | undefined | typeof ANY_POSITION;
		lineKeys?: LineKeys<T>;
	},
): Array<{ recorded: T; observed: T }> {
	if (recorded.length === 0 || observed.length === 0) return [];
	const { kept, retired } = retainRecordedFindings(recorded, observed, {
		...place,
		keepUnobserved: () => false,
	});
	// `kept` holds the matches in the order of `recorded`, less the retired.
	const unmatched = new Set(retired);
	const matches = kept.values();
	return recorded.flatMap((d) => {
		if (unmatched.has(d)) return [];
		const match = matches.next().value as T;
		return [{ recorded: d, observed: match }];
	});
}

export function hashText(
	value: string,
	length: number = FINDING_ID_HASH_LENGTH,
): string {
	return createHash("sha256").update(value).digest("hex").slice(0, length);
}

/**
 * #5816: ids for a parser whose tool names a finding by its message alone. The
 * id is the caller's prefix, the message with its line citations (`x.yaml:4:2`,
 * `rendered manifest:4`, `line 4`) folded, and which occurrence of that it is.
 * So a finding that moved lines keeps its id, while another message, or one
 * more occurrence, is new.
 */
export function withMessageIds<T extends { id: string; message: string }>(
	findings: readonly T[],
): T[] {
	const occurrences = new Map<string, number>();
	return findings.map((d) => {
		const cited = d.message.replace(
			/(\.(?:ya?ml|tpl|json|txt):|\brendered manifest:|\bline )\d+(?::\d+)?/g,
			"$1#",
		);
		const name = `${d.id}-${hashText(cited)}`;
		const occurrence = (occurrences.get(name) ?? 0) + 1;
		occurrences.set(name, occurrence);
		return { ...d, id: `${name}-${occurrence}` };
	});
}

/**
 * Canonicalize BOTH `filePath` and `cwd` through `normalizeMapKey` (the path
 * identity: realpath on every platform, #4689, plus the win32 case fold)
 * BEFORE computing the relative path, so two callers holding different path
 * FORMS of the same file (raw vs. already-normalized, a link spelling, a
 * Windows drive/segment case difference, a slash variant) converge on the
 * identical relative-path component instead of silently diverging into two
 * different finding ids for the same file (the #533 orphaned-record class).
 * `normalizeMapKey` is idempotent, so an already-canonical caller pays no
 * behavior change, only the realpath I/O — acceptable here because finding
 * ids are computed far less often than a per-write hot-path map key.
 */
export function relativeFile(filePath: string, cwd: string): string {
	const canonicalCwd = normalizeMapKey(cwd);
	const canonicalFile = normalizeMapKey(filePath);
	// `relativeInside` owns "is it inside": a bare `startsWith("..")` read a
	// directory called `..foo` as outside the root (shape 32).
	return relativeInside(canonicalCwd, canonicalFile) || canonicalFile;
}

/**
 * Shared finding-id builder. `prefix` carries the caller's own namespace
 * (`"dd:"`, `"ddw:"`, `"aw:"`, `"cq:"`, ...) so distinct finding families
 * never collide in a shared store. `parts` is the caller's own ordered,
 * domain-specific identity fields (tool/rule/code/normalizedMessage/line/
 * lineContentHash/...) — this function only supplies the canonical
 * `relativeFile` component and the hash/prefix wiring.
 *
 * Both `undefined` AND `null` entries fold to `""` (review-round F4,
 * #1816), matching the `String(x ?? "")` idiom every pre-#1816 id builder
 * used. `null` is in the parts type despite every caller's field being
 * declared `T | undefined` in TypeScript: those fields (`Diagnostic.code`,
 * `.rule`, etc.) are frequently assigned straight from `JSON.parse`'d tool
 * output, which defeats the static type at runtime — a runner that emits
 * `"code": null` produces a real `null`, not `undefined`. Folding only
 * `undefined` would silently hash that as the string `"null"` instead of
 * `""`, diverging from every other id-construction path for the exact same
 * finding — a fresh, narrower instance of the #533 divergence class this
 * module exists to eliminate.
 */
export function stableFindingId(
	prefix: string,
	args: {
		cwd: string;
		filePath: string;
		parts: Array<string | number | null | undefined>;
	},
): string {
	const joined = [
		relativeFile(args.filePath, args.cwd),
		...args.parts.map((part) =>
			part === undefined || part === null ? "" : String(part),
		),
	].join("|");
	return `${prefix}${hashText(joined)}`;
}
