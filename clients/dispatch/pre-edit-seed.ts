/**
 * #4483: the linter findings a file held before its first edit this session.
 *
 * The delta baseline (`session.baseline.<file>`) exists only after a file's
 * first dispatch, so that dispatch called every finding new and stopped the
 * agent on linter errors it never touched. The `tool_call` of the first
 * classified write or edit runs the file's inline linters over the bytes still
 * on disk (`capturePreEditLinterFindings`, clients/dispatch/seed-lanes.ts)
 * and installs their blocking findings here, once. Every later dispatch of
 * the file reports a blocking linter finding that matches one of them as
 * pre-existing instead of as a blocker.
 *
 * Scope (the maintainer, 2026-10-15): linters only. Language servers, type
 * checkers, the edit-range gated runners (ast-grep, tree-sitter) and scanners
 * keep their first-write behaviour, so the seed is never captured from them
 * and never classifies their findings. One exception (#5553): a writer that
 * names no edit span (`PRE_EDIT_SEED_SPANLESS_RUNNER_IDS`) also seeds the two
 * edit-gated lanes, because those lanes read its whole file; their entries
 * classify only a dispatch that read the whole file too ({@link weigh}).
 *
 * Identity: content, not position. A seeded finding matches a current one of
 * the same `foldedFindingIdentity` on a line with the seeded line's text
 * (`lineHash`), anywhere in the file, one current finding per seeded entry
 * (`retainRecordedFindings`, the recorded-blocker carry's matcher). So an
 * insertion above an old error keeps it pre-existing, an error the edit
 * caused at an unchanged line is new (no seeded entry has its identity), and
 * a second occurrence of an old error is new.
 *
 * Origin: this module alone says whether a blocking linter finding is old, new
 * or of unknown age, and why it is unknown ({@link OriginUnknownReason}). A
 * linter that has not answered about the old text says nothing, never "clean,
 * so new". What it did report on the old text is old. Its other findings at the
 * first dispatch after the edit stand in for the rest, so what a later edit
 * adds is new and not of unknown age.
 *
 * Late answer: it settles the stand-ins only, since what came later is new
 * whatever the old text held. A row stamped {@link withUnknownOrigin} keeps its
 * stamp; the blocker record asks {@link ageNow} each time it is read.
 *
 * Lifetime: the record sits beside the delta baseline in the dispatch session
 * facts and is cleared with it at a primary or sequential `session_start`
 * (`resetDispatchBaselines`). The capture only fills it; each dispatch only
 * shrinks it, dropping an entry once a run of its runner that reached a
 * verdict no longer observes it, so a fixed error that comes back blocks. The
 * record is private: callers ask {@link originReader} or {@link takeOrigins}.
 */
import { recordDegradationOnce } from "../degradation-ledger.js";
import { ANY_POSITION, retainRecordedFindings } from "../finding-identity.js";
import { lineReader, stampLineHashes } from "../line-alignment.js";
import { normalizeMapKey } from "../path-utils.js";
import type { FactStore } from "./fact-store.js";
import type {
	Diagnostic,
	ModifiedRange,
	OriginUnknownReason,
} from "./types.js";

/** The name every seed copy starts with, a package folder's after its dot. */
export const SEED_COPY_PREFIX = "pi-lens-seed-";

/**
 * The dispatch runners whose findings the seed covers: the lanes
 * `tests/clients/dispatch/edit-scope-census.test.ts` classifies as linters.
 * That census fails when the two sets differ.
 */
export const PRE_EDIT_SEED_RUNNER_IDS: ReadonlySet<string> = new Set([
	"actionlint",
	"biome-check-json",
	"credo",
	"detekt",
	"eslint",
	"golangci-lint",
	"hadolint",
	"htmlhint",
	"ktlint",
	"markdownlint",
	"oxlint",
	"psscriptanalyzer",
	"rubocop",
	"ruff-lint",
	"rust-clippy",
	"shellcheck",
	"spellcheck",
	"sqlfluff",
	"stylelint",
	"swiftlint",
	"tflint",
	"vale",
	"yamllint",
]);

/**
 * #5553 r2: the two lanes whose findings a dispatch with an edit span reports
 * only near the touched lines. Their seed entries describe the whole file, so
 * they classify a dispatch that read the whole file and no other
 * ({@link weigh}).
 */
const PRE_EDIT_EDIT_GATED_RUNNER_IDS: ReadonlySet<string> = new Set([
	"ast-grep-napi",
	"tree-sitter",
]);

/**
 * #5553: the lanes a writer with no edit span seeds. A host `edit` carries its
 * touched lines, so the two edit-span-gated lanes (ast-grep, tree-sitter) judge
 * only those lines and need no seed. `ast_grep_replace`, `sed -i`, an
 * unclassified tool and an LSP rename name no span, so those lanes read the
 * whole file and report a blocker the file already held; they join the linters
 * in the seed. Language servers and the other scanners stay out, as for an
 * `edit` (the maintainer, 2026-10-15). `tests/clients/dispatch/edit-scope-census.test.ts`
 * fails when this set differs from the linter lanes plus the span-gated
 * registry lanes.
 */
export const PRE_EDIT_SEED_SPANLESS_RUNNER_IDS: ReadonlySet<string> = new Set([
	...PRE_EDIT_SEED_RUNNER_IDS,
	...PRE_EDIT_EDIT_GATED_RUNNER_IDS,
]);

/**
 * #5616: the bytes a file held before a write that already happened, for the
 * capture's `before`: `absent` when it had none (the write created it).
 */
export type PreEditBytes = { content: string } | "absent" | "unreadable";

/** Whether `runnerId`'s findings are seeded for a writer with or without a span. */
export function isPreEditSeedRunner(
	runnerId: string,
	spanless: boolean,
): boolean {
	return spanless
		? PRE_EDIT_SEED_SPANLESS_RUNNER_IDS.has(runnerId)
		: PRE_EDIT_SEED_RUNNER_IDS.has(runnerId);
}

/**
 * Seeded entries kept per file. Past it the rest are not seeded, so they
 * block as they did before the seed (the direction of today's behaviour).
 */
export const MAX_PRE_EDIT_SEED_FINDINGS = 1_000;

/**
 * What pi-lens knows of a file's linter findings before its first edit.
 * `entries` are what the linters reported on the old text: old. A linter in
 * `answered` judged all of it. Any other did not, for the reason in `silent`,
 * else `rest`; `standIns` are what each dispatch since the edit has seen of it
 * beside `entries`, once it `looked`.
 */
interface PreEditRecord {
	entries: readonly Diagnostic[];
	standIns: readonly Diagnostic[];
	answered: ReadonlySet<string>;
	silent: ReadonlySet<string>;
	rest: OriginUnknownReason;
	looked: ReadonlySet<string>;
	/** Whether the edit-gated lanes were asked too. */
	spanless: boolean;
}

const recordKey = (filePath: string) => `session.preEdit.${filePath}`;
const absentKey = (filePath: string) => `session.preEditAbsent.${filePath}`;

const recordOf = (facts: FactStore, filePath: string) =>
	facts.getBoundedSessionFact<PreEditRecord>(recordKey(filePath));

const releasedKey = (filePath: string) =>
	`session.releasedForSize.${normalizeMapKey(filePath)}`;
export function noteReleased<T>(
	facts: FactStore,
	filePath: string,
	rows: readonly T[],
): void {
	const key = releasedKey(filePath);
	const prior = facts.getBoundedSessionFact<readonly T[]>(key) ?? [];
	// A record that stays hands over the same rows on every later check.
	if (rows.length > 0)
		facts.setBoundedSessionFact(key, [...new Set([...prior, ...rows])]);
}
export function takeReleased<T>(
	facts: FactStore,
	filePath: string,
): readonly T[] {
	const key = releasedKey(filePath);
	const rows = facts.getBoundedSessionFact<readonly T[]>(key) ?? [];
	if (rows.length > 0) facts.setBoundedSessionFact(key, []);
	return rows;
}

/** Why nobody knows how old this linter's findings are; `undefined`: it answered. */
function unknownReason(
	seed: PreEditRecord | undefined,
	runnerId: string,
): OriginUnknownReason | undefined {
	if (!seed || !isPreEditSeedRunner(runnerId, seed.spanless))
		return "no-capture";
	if (seed.answered.has(runnerId)) return undefined;
	return seed.silent.has(runnerId) ? "no-answer" : seed.rest;
}

/**
 * Whether the file's first writer came by, whatever it learned: from then on
 * the bytes on disk may be the agent's own.
 */
export function wasEditSeen(facts: FactStore, filePath: string): boolean {
	return (
		recordOf(facts, filePath) !== undefined ||
		wasAbsentBeforeEdit(facts, filePath)
	);
}

/** The linters' answer about the old text is not in, for this reason. */
export function notePreEditUnknown(
	facts: FactStore,
	filePath: string,
	reason: OriginUnknownReason,
	spanless: boolean,
): void {
	facts.setBoundedSessionFact(recordKey(filePath), {
		entries: [],
		standIns: [],
		answered: new Set(),
		silent: new Set(),
		looked: new Set(),
		...recordOf(facts, filePath),
		rest: reason,
		spanless,
	} satisfies PreEditRecord);
}

/**
 * #6625: the file did not exist when its first writer was about to run, so
 * every finding of its first dispatch is new.
 */
export function notePreEditAbsent(facts: FactStore, filePath: string): void {
	facts.setBoundedSessionFact(absentKey(filePath), true);
}

/** Whether {@link notePreEditAbsent} was said of the file. */
export function wasAbsentBeforeEdit(
	facts: FactStore,
	filePath: string,
): boolean {
	return facts.hasBoundedSessionFact(absentKey(filePath));
}

const CHANGED = "session.mayHaveChanged";

/**
 * #4483: these files may hold other bytes than when the session started: a tool
 * is about to write them, or pi-lens saw them change. `unknown`: nobody can name
 * them all. It is never taken back, since a linter may have read them meanwhile.
 */
export function noteMayHaveChanged(
	facts: FactStore,
	paths: readonly string[] | "unknown",
): void {
	const known = facts.getSessionFact<string>(CHANGED);
	const keys = paths === "unknown" ? [paths] : paths.map(normalizeMapKey);
	const all = new Set(known === undefined ? keys : [known, ...keys]);
	if (all.size > 0)
		facts.setSessionFact(CHANGED, all.size === 1 ? [...all][0] : "unknown");
}

/**
 * Whether a linter that reads the project now, but the old text of `filePath`,
 * reads what it would have read before the session: only then does an error it
 * reports there prove that the session did not cause it.
 */
export const onlyMayHaveChanged = (facts: FactStore, filePath: string) =>
	[undefined, filePath].includes(facts.getSessionFact<string>(CHANGED));

/** What the linters said of the old text. */
export interface PreEditAnswer {
	content: string;
	blockers: readonly Diagnostic[];
	/** The warnings `--lens-warnings-as-errors` raises on an edited line. */
	warnings: readonly Diagnostic[];
	/** The linters that were asked, and those of them that gave a verdict. */
	asked: readonly string[];
	answered: ReadonlySet<string>;
	/** The new text was on disk: what may rest on that is no answer. */
	late?: boolean;
}

/**
 * Put the linters' answer in the record, before the first dispatch or after it.
 * Returns how many findings are old.
 */
export function installPreEditAnswer(
	facts: FactStore,
	filePath: string,
	spanless: boolean,
	answer: PreEditAnswer,
): number {
	const { content, asked, late = false } = answer;
	const apart = (d: Diagnostic) => !late || d.judgedApart === true;
	const [blockers, warnings] = [answer.blockers, answer.warnings].map((all) =>
		all.filter(apart),
	) as [Diagnostic[], Diagnostic[]];
	const mixed = [...answer.blockers, ...answer.warnings]
		.filter((d) => !apart(d))
		.map(runnerOf);
	const answered = new Set(
		[...answer.answered].filter((id) => !mixed.includes(id)),
	);
	// A run that reached no full verdict still saw what it reported.
	const seen = seedFromCapture(blockers, content, spanless, warnings);
	const { looked = new Set<string>(), standIns = [] } =
		recordOf(facts, filePath) ?? {};
	// Of a linter whose findings a dispatch has read, only those still stand.
	const taken = matchByLine(seen, standIns, () => false);
	const entries = [
		...seen.filter((d) => !looked.has(runnerOf(d))),
		...taken.filter((d) => looked.has(runnerOf(d))),
	];
	facts.setBoundedSessionFact(recordKey(filePath), {
		entries,
		standIns: standIns.filter((d) => !taken.includes(d)),
		answered,
		silent: new Set(asked.filter((id) => !answered.has(id))),
		rest: "no-capture",
		looked,
		spanless,
	} satisfies PreEditRecord);
	return entries.length;
}

/**
 * The seed a capture installs: its blocking findings from seeded runners,
 * each stamped with the hash of its own line in the captured bytes, bounded.
 * #5910 review: `warnings` are the capture's warnings that
 * `--lens-warnings-as-errors` raises on an edited line. They are seeded as
 * its blocking findings are, so a warning the line already had is
 * pre-existing at the first write, as a linter error there is (#4483).
 */
function seedFromCapture(
	findings: readonly Diagnostic[],
	content: string,
	spanless = false,
	warnings: readonly Diagnostic[] = [],
): Diagnostic[] {
	const seeded = [...findings, ...warnings].filter(
		(d) =>
			(d.semantic === "blocking" || warnings.includes(d)) &&
			d.runnerId !== undefined &&
			isPreEditSeedRunner(d.runnerId, spanless) &&
			d.line !== undefined,
	);
	return stampLineHashes(
		seeded.slice(0, MAX_PRE_EDIT_SEED_FINDINGS),
		content,
		() => true,
	).filter((d) => d.lineHash !== undefined);
}

/** Whether `ranges` together cover lines 1 to `lineCount`. */
export function coversEveryLine(
	ranges: readonly ModifiedRange[],
	lineCount: number,
): boolean {
	let next = 1;
	for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
		if (r.start > next) return false;
		next = Math.max(next, r.end + 1);
	}
	return next > lineCount;
}

/** The lines of the bytes findings were observed in, by their text's hash. */
export interface HashedLines {
	count: number;
	hashAt: (line: number) => number | undefined;
}

/** The findings of one answer that are not new. */
export interface Origins {
	/** The file held them before its first edit this session. */
	old: ReadonlySet<Diagnostic>;
	/** Nobody knows, and why. */
	unknown: ReadonlyMap<Diagnostic, OriginUnknownReason>;
}

/** One answer about the file, as {@link weigh} reads it. */
interface OriginQuestion {
	rows: readonly Diagnostic[];
	/** The text, or its lines: a late answer's evidence keeps no file text. */
	lines: string | HashedLines;
	/** The runners that reached a verdict in it. */
	answered: ReadonlySet<string>;
	/**
	 * The edit span. One that leaves lines of the file out (a host `edit`)
	 * makes the edit-gated lanes report only the lines it touched, so their
	 * whole-file entries cannot tell an inherited finding from an identical one
	 * the edit added 30 lines away, and a stale entry would excuse it. Such an
	 * answer does not read them (fail closed, #5583 review F1), and keeps only
	 * those the lane saw again outside the span (`withheld`).
	 */
	ranges?: readonly ModifiedRange[] | undefined;
	withheld?: readonly Diagnostic[];
}

const runnerOf = (d: Diagnostic) => d.runnerId ?? "";

/**
 * `prior` as `seen` holds it now, by identity and line text and one for one. An
 * unmatched one goes, unless `keep` says that its runner gave no verdict.
 */
const matchByLine = (
	prior: readonly Diagnostic[],
	seen: readonly Diagnostic[],
	keep: (d: Diagnostic) => boolean,
): Diagnostic[] =>
	retainRecordedFindings(prior, seen, {
		positionOf: () => ANY_POSITION,
		keepUnobserved: keep,
		lineKeys: { prior: (d) => d.lineHash, observed: (d) => d.lineHash },
	}).kept;

/**
 * The one place that decides a finding's origin. A finding is matched to an
 * entry by identity and line text, one finding per entry, then to a stand-in if
 * no entry took it. One whose runner did not answer stays; a matched one is
 * replaced by its current copy.
 */
function weigh(
	seed: PreEditRecord | undefined,
	question: OriginQuestion,
): Origins & Pick<PreEditRecord, "entries" | "standIns"> {
	const lines =
		typeof question.lines === "string"
			? lineReader(question.lines)
			: question.lines;
	const spanGated =
		question.ranges !== undefined &&
		question.ranges.length > 0 &&
		!coversEveryLine(question.ranges, lines.count);
	const readsFile = (d: Diagnostic) =>
		!spanGated || !PRE_EDIT_EDIT_GATED_RUNNER_IDS.has(runnerOf(d));
	const reasonFor = (d: Diagnostic) => unknownReason(seed, runnerOf(d));
	const stamp = (d: Diagnostic) => {
		const lineHash = d.line === undefined ? undefined : lines.hashAt(d.line);
		return {
			d,
			stamped: { ...d, ...(lineHash !== undefined && { lineHash }) },
		};
	};
	const rows = question.rows
		.filter(
			(d) => PRE_EDIT_SEED_SPANLESS_RUNNER_IDS.has(runnerOf(d)) && readsFile(d),
		)
		.map(stamp);
	const observed = rows.map(({ stamped }) => stamped);
	const match = (prior: readonly Diagnostic[], seen: readonly Diagnostic[]) =>
		matchByLine(prior, seen, (d) => !question.answered.has(runnerOf(d)));
	// What an edit-gated lane saw outside the span and withheld.
	const withheld = (question.withheld ?? []).map(stamp);
	const unread = withheld.map(({ stamped }) => stamped);
	const priorOf = (rows: readonly Diagnostic[] = [], read = true) =>
		rows.filter((d) => readsFile(d) === read);
	const entries = [
		...match(priorOf(seed?.entries), observed),
		...match(priorOf(seed?.entries, false), unread),
	];
	const reported = new Set(entries);
	const rest = observed.filter((d) => !reported.has(d));
	const firstLook = (d: Diagnostic) =>
		reasonFor(d) !== undefined && !seed?.looked.has(runnerOf(d));
	const standIns = [
		...match(
			[
				...priorOf(seed?.standIns).filter((d) => !firstLook(d)),
				...rest.filter(firstLook),
			],
			rest,
		),
		...match(
			priorOf(seed?.standIns, false),
			unread.filter((d) => !reported.has(d)),
		),
	];
	const stoodIn = new Set(standIns);
	const old = new Set<Diagnostic>();
	const unknown = new Map<Diagnostic, OriginUnknownReason>();
	for (const { d, stamped } of [...rows, ...withheld]) {
		if (reported.has(stamped)) old.add(d);
		const reason = stoodIn.has(stamped) ? reasonFor(d) : undefined;
		if (reason !== undefined) unknown.set(d, reason);
	}
	return { old, unknown, entries, standIns };
}

/**
 * The file's origins as they stand now, for an answer that comes later: a write
 * may replace them first. It changes nothing.
 */
export function originReader(
	facts: FactStore,
	filePath: string,
): (question: OriginQuestion) => Origins {
	const seed = recordOf(facts, filePath);
	return (question) => weigh(seed, question);
}

/**
 * The origins of one dispatch's findings. `reported` (G3, PR #5909 verify) is
 * what it still reports below the blocking tier: such a finding keeps its entry
 * and blocks nothing to excuse. The next dispatch reads what this one kept.
 */
export function takeOrigins(
	facts: FactStore,
	filePath: string,
	question: OriginQuestion & { reported: readonly Diagnostic[] },
): Origins & { asked: boolean } {
	const seed = recordOf(facts, filePath);
	const { old, unknown, entries, standIns } = weigh(seed, {
		...question,
		// One finding may be in both, and is one finding.
		rows: [...new Set([...question.rows, ...question.reported])],
	});
	if (seed)
		facts.setBoundedSessionFact(recordKey(filePath), {
			...seed,
			entries,
			// Bounds what is stored, never how this answer is judged.
			standIns: standIns.slice(0, MAX_PRE_EDIT_SEED_FINDINGS),
			looked: new Set([...seed.looked, ...question.answered]),
		} satisfies PreEditRecord);
	const blocking = new Set([...question.rows, ...(question.withheld ?? [])]);
	return {
		old: new Set([...old].filter((d) => blocking.has(d))),
		// Only what holds is told its age.
		unknown: new Map([...unknown].filter(([d]) => blocking.has(d))),
		asked: seed !== undefined,
	};
}

/**
 * `d`, saying that nobody knows whether it is new and why. One pi-lens never
 * asked about (`no-capture`) reads as it always did.
 */
export function withUnknownOrigin(
	d: Diagnostic,
	{ unknown }: Origins,
): Diagnostic {
	const reason = unknown.get(d);
	if (reason === undefined || reason === "no-capture") return d;
	recordDegradationOnce({
		kind: "pre-edit-capture-incomplete",
		subject: `${d.filePath}:${d.runnerId ?? d.tool}`,
		reason,
	});
	return { ...d, originUnknown: reason };
}

/** `from` without the rows that were there before the first edit. */
export function notOld(from: Diagnostic[], origins: Origins): Diagnostic[] {
	return from.flatMap((d) =>
		origins.old.has(d) ? [] : [withUnknownOrigin(d, origins)],
	);
}

/**
 * `rows` of the file's blocker record as the linters' answer has them by now:
 * `held` still block, `old` were there before the first edit. Only a row whose
 * age was unknown can change. `undefined`: none did. One entry excuses one row:
 * the caller that drops an `old` row keeps `held` as it is given.
 */
export function ageNow(
	facts: FactStore,
	filePath: string,
	rows: readonly Diagnostic[],
): { held: Diagnostic[]; old: Diagnostic[] } | undefined {
	// Without its line's text a row cannot be matched, so it stays unknown.
	const open = rows.filter((d) => d.originUnknown && d.lineHash !== undefined);
	const seed = open.length > 0 ? recordOf(facts, filePath) : undefined;
	if (!seed) return undefined;
	// A check since the answer paired the entries of a linter that never gave a
	// full verdict; only that linter's rows are still recorded as unknown.
	const { entries, answered } = seed;
	const told = entries.filter((d) => answered.has(runnerOf(d)));
	const old = new Set(matchByLine(told, open, () => false));
	let changed = old.size > 0;
	const held = rows.flatMap((d) => {
		if (old.has(d)) return [];
		const reason = unknownReason(seed, runnerOf(d));
		if (!open.includes(d) || reason === "no-capture") return [d];
		if (reason === d.originUnknown) return [d];
		changed = true;
		const { originUnknown: _was, ...row } = d;
		return [reason ? { ...row, originUnknown: reason } : row];
	});
	return changed ? { held, old: [...old] } : undefined;
}
