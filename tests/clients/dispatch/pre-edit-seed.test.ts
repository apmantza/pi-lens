/**
 * #4483: the pre-edit seed's bound and filter (clients/dispatch/pre-edit-seed.ts).
 *
 * Recurrence it prevents: a file with thousands of old linter errors growing
 * one session fact without limit (the seed sits in the bounded session facts,
 * whose cap counts records, not their size), and a language-server finding
 * being seeded against the maintainer's linters-only scope. The behaviour
 * through the real host chain is tests/index-4483-first-write-seed-witness.test.ts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	MAX_PRE_EDIT_SEED_FINDINGS,
	ageNow,
	installPreEditAnswer,
	noteMayHaveChanged,
	notePreEditUnknown,
	onlyMayHaveChanged,
	takeOrigins,
	withUnknownOrigin,
} from "../../../clients/dispatch/pre-edit-seed.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { gateCountedRecords } from "../../../clients/blocker-ledger.js";
import { blockerSection } from "../../../clients/open-blockers.js";
import { formatDiagnostics } from "../../../clients/dispatch/utils/format-utils.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import { sessionFacts } from "../../../clients/dispatch/session-facts.js";
import { RuntimeCoordinator } from "../../../clients/runtime-coordinator.js";
import { loadDispatchIntegration } from "../../../clients/dispatch/lazy.js";
import { captureWriterSeeds } from "../../../clients/pre-edit-capture.js";
import type { Diagnostic } from "../../../clients/dispatch/types.js";
import { stampLineHashes } from "../../../clients/line-alignment.js";
import { setupTestEnvironment } from "../../clients/test-utils.js";

function finding(line: number, runnerId: string): Diagnostic {
	return {
		id: `${runnerId}:SC1072:${line}`,
		message: "Unexpected BAD_SH token",
		filePath: "/p/a.sh",
		line,
		column: 1,
		severity: "error",
		semantic: "blocking",
		tool: runnerId,
		runnerId,
		rule: "SC1072",
	};
}

const FILE = "/p/a.sh";
const ALL = ["shellcheck", "tree-sitter", "ast-grep-napi", "lsp"];

/** Facts that hold the linters' answer about `content`. */
function answered(
	content: string,
	blockers: Diagnostic[],
	{ spanless = false, silent = [] as string[], facts = new FactStore() } = {},
) {
	const seeded = installPreEditAnswer(facts, FILE, spanless, {
		content,
		blockers,
		warnings: [],
		asked: ALL,
		answered: new Set(ALL.filter((id) => !silent.includes(id))),
	});
	return { facts, seeded };
}

/** One dispatch that sees `rows` of `content`: the tools of the old ones. */
function dispatched(
	facts: FactStore,
	content: string,
	rows: Diagnostic[],
	ranges?: { start: number; end: number }[],
	withheld?: Diagnostic[],
) {
	const { old, unknown } = takeOrigins(facts, FILE, {
		rows,
		lines: content,
		answered: new Set(ALL),
		reported: [],
		ranges,
		...(withheld && { withheld }),
	});
	return { old: [...old].map((d) => d.runnerId), unknown: [...unknown] };
}

describe("the pre-edit record", () => {
	it("keeps at most MAX_PRE_EDIT_SEED_FINDINGS entries", () => {
		const lines = MAX_PRE_EDIT_SEED_FINDINGS + 5;
		const content = Array.from({ length: lines }, () => "BAD_SH").join("\n");
		const findings = Array.from({ length: lines }, (_, i) =>
			finding(i + 1, "shellcheck"),
		);
		const { facts, seeded } = answered(content, findings);
		expect(seeded).toBe(MAX_PRE_EDIT_SEED_FINDINGS);
		expect(dispatched(facts, content, findings).old).toHaveLength(
			MAX_PRE_EDIT_SEED_FINDINGS,
		);
	});

	// Recurrence prevented (#5553): a writer that names no edit span leaves the
	// edit-gated lanes reading the whole file, so their findings join the seed;
	// language servers still do not.
	it.each([
		[false, ["shellcheck"]],
		[true, ["shellcheck", "ast-grep-napi", "tree-sitter"]],
	])("holds only linter findings (spanless %s)", (spanless, tools) => {
		const rows = [...tools, "lsp"].map((id) => finding(1, id));
		const { facts, seeded } = answered("BAD_SH\n", rows, { spanless });
		expect(seeded).toBe(tools.length);
		expect(dispatched(facts, "BAD_SH\n", rows).old).toEqual(tools);
	});

	// Recurrence prevented (#5583 review F1): a whole-file seed entry of an
	// edit-gated lane excused an identical blocker a host `edit` added 30 lines
	// away, because that edit's dispatch reports only its touched lines.
	describe("an edit-gated lane's whole-file entry", () => {
		const content = "BAD_SH\nok\nBAD_SH";
		const seeded = (rows: Diagnostic[]) =>
			answered(content, rows, { spanless: true }).facts;

		// No span and an empty one both mean the whole file
		// (`spanOverlapsModifiedRanges`); a write's span is every line.
		it.each([[undefined], [[]], [[{ start: 1, end: 3 }]]])(
			"is read by a dispatch of the whole file (span %j)",
			(span) => {
				const rows = [finding(3, "tree-sitter")];
				const facts = seeded(rows);
				expect(dispatched(facts, content, rows, span).old).toEqual([
					"tree-sitter",
				]);
				expect(dispatched(facts, content, rows, span).old).toHaveLength(1);
			},
		);

		// #5583 review F4: a span one line short of the last line gates.
		it("is neither read nor kept by a dispatch with an edit span", () => {
			const rows = [finding(3, "tree-sitter"), finding(1, "shellcheck")];
			const facts = seeded(rows);
			const span = [{ start: 1, end: 2 }];
			expect(dispatched(facts, content, rows, span).old).toEqual([
				"shellcheck",
			]);
			expect(dispatched(facts, content, rows).old).toEqual(["shellcheck"]);
		});
	});

	// Recurrence prevented (#6790 review B1): a first look at a file a silent
	// linter floods stored every row in one session fact.
	// Recurrence prevented (#4483): a linter that reported one old error and then
	// broke off had it both known and standing in, and the spare copy took a new
	// equal error for one of unknown age.
	it("counts an error a ranged edit withheld once", () => {
		const row = finding(9, "tree-sitter");
		const text = `${"ok\n".repeat(8)}BAD_SH\n`;
		const { facts } = answered(text, [row], {
			spanless: true,
			silent: ["tree-sitter"],
		});
		const two = [row, finding(10, "tree-sitter")];
		// The first whole-file look: one error is old, the other stands in.
		expect(dispatched(facts, `${text}BAD_SH\n`, two)).toMatchObject({
			old: ["tree-sitter"],
			unknown: [[two[1], "no-answer"]],
		});
		// One of the two is gone, and a ranged edit elsewhere withholds the other.
		dispatched(facts, text, [], [{ start: 1, end: 1 }], [row]);
		expect(dispatched(facts, `${text}BAD_SH\n`, two)).toEqual({
			old: ["tree-sitter"],
			unknown: [],
		});
	});

	it("stores at most that many first-look entries, and judges every row", () => {
		const lines = MAX_PRE_EDIT_SEED_FINDINGS + 5;
		const content = Array.from({ length: lines }, () => "BAD_SH").join("\n");
		const rows = Array.from({ length: lines }, (_, i) =>
			finding(i + 1, "shellcheck"),
		);
		const { facts } = answered(content, [], { silent: ["shellcheck"] });
		expect(dispatched(facts, content, rows).unknown).toHaveLength(lines);
		expect(dispatched(facts, content, rows).unknown).toHaveLength(
			MAX_PRE_EDIT_SEED_FINDINGS,
		);
	});

	// Recurrence prevented (#6790 review B2): one finding given as a row and as
	// reported was stored twice, so a second copy an edit added read as not new.
	it("stores a finding that is both blocking and reported once", () => {
		const { facts } = answered("a\na", [], { silent: ["shellcheck"] });
		const row = finding(1, "shellcheck");
		takeOrigins(facts, FILE, {
			rows: [row],
			reported: [row],
			lines: "a\nb",
			answered: new Set(ALL),
		});
		const both = [finding(1, "shellcheck"), finding(2, "shellcheck")];
		expect(dispatched(facts, "a\na", both).unknown).toHaveLength(1);
	});

	// Recurrence prevented (#6790 review F5): an advisory warning was marked and
	// recorded as of unknown age; only what holds is.
	it.each([
		["no-answer", ["shellcheck"]],
		["answered", []],
		["no-answer, first look", ["shellcheck"], false],
	])(
		"names no origin for a reported warning (%s)",
		(_, silent, seen = true) => {
			const warning = {
				...finding(1, "shellcheck"),
				semantic: "warning" as const,
			};
			const facts = new FactStore();
			installPreEditAnswer(facts, FILE, false, {
				content: "BAD_SH\n",
				blockers: [],
				warnings: seen ? [warning] : [],
				asked: ALL,
				answered: new Set(ALL.filter((id) => !silent.includes(id))),
			});
			const { old, unknown } = takeOrigins(facts, FILE, {
				rows: [],
				reported: [warning],
				lines: "BAD_SH\n",
				answered: new Set(ALL),
			});
			expect([old.size, unknown.size]).toEqual([0, 0]);
		},
	);

	// Recurrence prevented: a reported finding also took the first look's place
	// for its line, so a second copy the edit added read as new.
	it("gives the first look to the copy the capture did not report", () => {
		const { facts } = answered("BAD_SH\n", [finding(1, "shellcheck")], {
			silent: ["shellcheck"],
		});
		const rows = [finding(1, "shellcheck"), finding(2, "shellcheck")];
		expect(dispatched(facts, "BAD_SH\nBAD_SH\n", rows)).toEqual({
			old: ["shellcheck"],
			unknown: [[rows[1], "no-answer"]],
		});
	});

	// A linter nobody asked reads as it did before the record: no mark.
	it("does not mark a finding of a linter nobody asked", () => {
		const facts = new FactStore();
		notePreEditUnknown(facts, FILE, "no-capture", false);
		const row = finding(1, "shellcheck");
		const origins = takeOrigins(facts, FILE, {
			rows: [row],
			reported: [],
			lines: "BAD_SH\n",
			answered: new Set(ALL),
		});
		resetDegradationLedger();
		const empty = getDegradationSummary();
		expect(withUnknownOrigin(row, origins)).toBe(row);
		expect(getDegradationSummary()).toEqual(empty);
	});

	// #4483: a linter with no verdict on the old text read as "clean, so new".
	it("does not call a finding new when its linter gave no verdict on the old text", () => {
		const rows = [finding(1, "shellcheck")];
		const { facts } = answered("BAD_SH\n", [], { silent: ["shellcheck"] });
		expect(dispatched(facts, "BAD_SH\n", rows)).toEqual({
			old: [],
			unknown: [[rows[0], "no-answer"]],
		});
		// One the next dispatch does not see is gone: seen again, it is new.
		dispatched(facts, "ok\n", []);
		expect(dispatched(facts, "BAD_SH\n", rows).unknown).toEqual([]);
	});
});

// Recurrence prevented (#6790 review F2): the commit check put the age sentence
// above the rows, so its 160 characters named no finding.
describe("the commit check of a finding of unknown age", () => {
	it("quotes the finding first and says the age once, below it", () => {
		const row: Diagnostic = {
			...finding(1, "shellcheck"),
			originUnknown: "no-answer",
		};
		const [record] = gateCountedRecords([
			{
				filePath: FILE,
				summary: formatDiagnostics([row], "blocking"),
				diagnostics: [row],
			} as never,
		]);
		const text = record?.summary ?? "";
		expect(text.split("does not know whether")).toHaveLength(2);
		expect(text.indexOf(row.message)).toBeLessThan(
			text.indexOf("does not know whether"),
		);
	});
});

// Recurrence prevented (#6790 review F4): a replayed blocker said the age in
// its body and again in the note below it.
describe("a replayed blocker of unknown age", () => {
	it("says the age once", () => {
		const row: Diagnostic = {
			...finding(1, "shellcheck"),
			originUnknown: "no-answer",
		};
		const { whole } = blockerSection(
			"/p",
			{ filePath: FILE },
			{
				body: formatDiagnostics([row], "blocking"),
				keptDiagnostics: [row],
				suppressed: 0,
			} as never,
			"pi",
			undefined,
		);
		expect(whole.split("does not know whether")).toHaveLength(2);
	});
});

describe("writer seed flag forwarding (#6418)", () => {
	it("forwards the target file to getFlag for the capture's first flag read", async () => {
		const env = setupTestEnvironment("pi-lens-pre-edit-flag-6418-");
		try {
			// Pay the cold dispatch-graph import outside the bounded capture: the
			// first flag read then happens in the capture's opening microtask, with
			// no wall-clock dependency on an import landing inside the 1500 ms budget.
			await loadDispatchIntegration();
			const file = path.join(env.tmpDir, "nested.ts");
			fs.writeFileSync(file, "export const x = 1;\n");
			const calls: Array<[string, string | undefined]> = [];
			await captureWriterSeeds(
				[file],
				{
					projectRoot: env.tmpDir,
					session: { isCurrent: () => true },
					getFlag: (name, filePath) => {
						calls.push([name, filePath]);
						return name === "no-delta" ? true : undefined;
					},
					signal: undefined,
					hook: "tool_call",
				},
				true,
				"disk",
			);
			expect(calls).toContainEqual(["no-delta", file]);
		} finally {
			env.cleanup();
		}
	});
});

// #4483: what a late answer says of the rows a blocker record holds.
describe("the age of a recorded row after a late answer", () => {
	const content = "BAD_SH\nBAD_SH\nBAD_SH\n";
	/** Rows as the record keeps them: with their line's hash. */
	const recorded = (runnerId: string, ...lines: number[]) =>
		stampLineHashes(
			lines.map((line) => finding(line, runnerId)),
			content,
			() => true,
		);
	const unknown = (rows: Diagnostic[]) =>
		rows.map((d) => ({ ...d, originUnknown: "no-answer" as const }));
	/** A capture with no answer, one dispatch that saw `rows`, the answer. */
	function late(rows: Diagnostic[], before: Diagnostic[], silent?: string[]) {
		const facts = new FactStore();
		notePreEditUnknown(facts, FILE, "no-answer", false);
		dispatched(facts, content, rows);
		answered(content, before, { facts, silent });
		return facts;
	}

	// Trap 4: an equal row whose age was known once left with the old one.
	it("never releases a row whose age was known", () => {
		const [first, second] = recorded("shellcheck", 1, 2);
		const facts = late([first, second], [finding(1, "shellcheck")]);
		const now = ageNow(facts, FILE, [second, ...unknown([first])]);
		expect(now).toEqual({ held: [second], old: unknown([first]) });
		expect(ageNow(facts, FILE, [second])).toBeUndefined();
	});

	it("releases no more rows than the old text held", () => {
		const rows = recorded("shellcheck", 1, 2, 3);
		const facts = late(rows, [finding(1, "shellcheck")]);
		const now = ageNow(facts, FILE, unknown(rows));
		expect(now?.old).toHaveLength(1);
		// The answer named the old one: the others are new, not unknown.
		expect(now?.held.map((d) => d.originUnknown)).toEqual([
			undefined,
			undefined,
		]);
	});

	// Decision 6: a linter that cannot judge the given bytes says nothing.
	it("leaves the rows of a linter with no answer as they are", () => {
		const rows = recorded("shellcheck", 1);
		const facts = late(rows, [], ["shellcheck"]);
		expect(ageNow(facts, FILE, unknown(rows))).toBeUndefined();
	});

	it("keeps a row unknown when its line's text is not known", () => {
		const facts = late(recorded("shellcheck", 1), [finding(1, "shellcheck")]);
		const bare = unknown([finding(1, "shellcheck")]);
		expect(ageNow(facts, FILE, bare)).toBeUndefined();
	});

	it("leaves the rows of a linter nobody asked as they are", () => {
		const rows = recorded("eslint", 1);
		const facts = late(rows, []);
		expect(ageNow(facts, FILE, unknown(rows))).toBeUndefined();
	});

	// An error the agent adds is new, also when the linter gave no full verdict
	// or was not asked again: its first look at the file is over.
	it.each([
		[
			"a partial answer",
			(facts: FactStore) =>
				answered(content, [finding(1, "shellcheck")], {
					facts,
					silent: ["shellcheck"],
				}),
			["shellcheck"],
		],
		[
			"no second run",
			(facts: FactStore) =>
				notePreEditUnknown(facts, FILE, "over-limit", false),
			[],
		],
	])("counts an error added after %s as new", (_name, end, old) => {
		const facts = new FactStore();
		notePreEditUnknown(facts, FILE, "no-answer", false);
		dispatched(facts, content, [finding(1, "shellcheck")]);
		end(facts);
		const rows = [finding(1, "shellcheck"), finding(2, "shellcheck")];
		const now = dispatched(facts, content, rows);
		expect(now.old).toEqual(old);
		expect(now.unknown.map(([d]) => d)).toEqual(
			old.length > 0 ? [] : [rows[0]],
		);
	});

	// The recurrence (#6807 review C3): a finding of a linter that gave no full
	// verdict in time was stored twice, and excused two errors.
	it("keeps one entry of a finding that a dispatch saw first", () => {
		const facts = new FactStore();
		notePreEditUnknown(facts, FILE, "no-answer", false);
		const rows = [finding(1, "shellcheck"), finding(2, "shellcheck")];
		takeOrigins(facts, FILE, {
			rows,
			lines: content,
			answered: new Set(),
			reported: [],
		});
		const { seeded } = answered(content, [rows[0] as Diagnostic], { facts });
		expect(seeded).toBe(1);
		expect(dispatched(facts, content, rows).old).toHaveLength(1);
	});

	// A linter with no full verdict still named an old error, and the next check
	// paired it: its rows may not be paired with the same entry again.
	it("takes no age from a linter that gave no full verdict", () => {
		const rows = recorded("shellcheck", 1, 2);
		const facts = late(rows, [finding(1, "shellcheck")], ["shellcheck"]);
		expect(ageNow(facts, FILE, unknown(rows))).toBeUndefined();
	});

	// The recurrence: an import rule read the old text's importers as they are
	// now, and its late answer called the agent's error old.
	it("takes no late answer from a linter with a finding that rests on more", () => {
		const rows = recorded("shellcheck", 1, 2);
		const install = (judgedApart?: true) => {
			const facts = new FactStore();
			notePreEditUnknown(facts, FILE, "no-answer", false);
			dispatched(facts, content, rows);
			installPreEditAnswer(facts, FILE, false, {
				content,
				blockers: [
					{ ...finding(1, "shellcheck"), judgedApart: true },
					{ ...finding(2, "shellcheck"), ...(judgedApart && { judgedApart }) },
				],
				warnings: [],
				asked: ALL,
				answered: new Set(ALL),
				late: true,
			});
			return ageNow(facts, FILE, unknown(rows))?.old.length;
		};
		expect(install(true)).toBe(2);
		expect(install()).toBeUndefined();
	});
});

// The recurrence (#6807 review F7): telling the old errors of one file dropped
// those of another before anyone heard of them.
it("tells the old errors of one file without dropping another's", () => {
	const facts = sessionFacts;
	facts.clearAll();
	const runtime = new RuntimeCoordinator();
	for (const filePath of ["/p/a.sh", "/p/b.sh"]) {
		const row = { ...finding(1, "shellcheck"), filePath };
		const before = { content: "BAD_SH\n", warnings: [], asked: ALL };
		notePreEditUnknown(facts, filePath, "no-answer", false);
		const rows = stampLineHashes([row], before.content, () => true);
		runtime.blockers.recordInlineBlockers(
			filePath,
			"STOP",
			1,
			["shellcheck"],
			[1],
			undefined,
			rows.map((d) => ({ ...d, originUnknown: "no-answer" as const })),
		);
		const answer = { blockers: [row], answered: new Set(ALL) };
		installPreEditAnswer(facts, filePath, false, { ...before, ...answer });
	}
	const older = () =>
		runtime.blockers.errorsOlderThanSession(undefined).map((o) => o.filePath);
	expect(older()).toEqual(["/p/a.sh", "/p/b.sh"]);
	runtime.blockers.errorsOlderThanSession(undefined)[0]?.told();
	expect(older()).toEqual(["/p/b.sh"]);
	facts.clearAll();
});

// #4483: a late answer may call an error old only while no other file changed.
describe("what may have changed in the session", () => {
	it("knows one file, however often it is noted, and never forgets another", () => {
		const facts = new FactStore();
		const only = (file = FILE) => onlyMayHaveChanged(facts, file);
		expect(only()).toBe(true);
		noteMayHaveChanged(facts, []);
		noteMayHaveChanged(facts, [FILE]);
		noteMayHaveChanged(facts, [FILE]);
		expect(only()).toBe(true);
		expect(only("/p/b.sh")).toBe(false);
		noteMayHaveChanged(facts, ["/p/b.sh"]);
		noteMayHaveChanged(facts, [FILE]);
		expect(only()).toBe(false);
	});

	it("is no file alone once a change could not be named", () => {
		const facts = new FactStore();
		noteMayHaveChanged(facts, "unknown");
		noteMayHaveChanged(facts, [FILE]);
		expect(onlyMayHaveChanged(facts, FILE)).toBe(false);
	});
});
