/**
 * #1756 stage 1 — the declared per-server trait table, registered-or-fail.
 *
 * Stage 1's acceptance is "the trait table populated for every current server,
 * the #1488 predicates converted, and the sweep red-first on an undeclared
 * trait". This is that sweep. It derives every population from the registry at
 * runtime rather than hand-listing it, which is also #1488's acceptance
 * criterion for the auxiliary list: a test that names the four scanners in a
 * literal keeps passing after a fifth one is registered with no trait row.
 *
 * What it holds:
 *   1. every registry row DECLARES a role (the field is non-optional, so this
 *      is the runtime half of the compile gate — a row reaching the registry
 *      through a factory or a cast still has to answer);
 *   2. the trait projection is total: no field comes back `undefined`, so no
 *      consumer can re-derive a default inline;
 *   3. the auxiliary population and the diagnostic-profile population are the
 *      SAME set — an auxiliary with no profile produces untagged findings, and
 *      a profile with no auxiliary row is dead policy;
 *   4. the server-definition traits and the measured wait-policy strategy
 *      traits stay DISJOINT, so no trait has two declared homes and therefore
 *      two sources of truth;
 *   5. the stated defaults are the fail-safe ones and are unchanged by the
 *      fold.
 */

import { describe, expect, it } from "vitest";
import { LSP_SERVERS } from "../../clients/lsp/server.js";
import {
	DEFAULT_LSP_SERVER_ROLE,
	DEFAULT_NOTIFY_INFLIGHT_LIMIT,
	DEFAULT_REPLY_ORDERING,
	DEFAULT_RESEND_RECHECK,
	isAuxiliary,
	serverTraits,
	STRATEGY_TABLE_TRAITS,
	type LspServerTraits,
} from "../../clients/lsp/server-traits.js";
import { SERVER_DIAGNOSTIC_STRATEGIES } from "../../clients/lsp/wait-policy/strategies.js";
import { AUXILIARY_LSP_PROFILES } from "../../clients/dispatch/auxiliary-lsp.js";
import { assertNonEmptyScan } from "../support/sweep-kit.js";

/** The traits whose declared home IS the server definition (#1756 stage 1). */
const SERVER_DEFINITION_TRAITS = [
	"role",
	"notifyInflightLimit",
	"replyOrdering",
	"resendRecheck",
	"createdFileNotice",
	"timedOutPull",
] as const;

/**
 * #1714's shared ceiling and #1488's stated default, pinned to the values the
 * fold moved rather than to fresh measurements: this slice is
 * behaviour-preserving, so a default that changed here changed behaviour.
 */
const PRE_FOLD_NOTIFY_INFLIGHT_DEFAULT = 8;

describe("#1756 stage 1 — declared server trait table", () => {
	it("registers a population large enough for the assertions to mean something", () => {
		// Floor: an emptied registry would satisfy every `toEqual([])` below and
		// read as clean (#1718).
		assertNonEmptyScan("LSP_SERVERS registry rows", LSP_SERVERS.length, 30);
		assertNonEmptyScan(
			"auxiliary diagnostic profiles",
			AUXILIARY_LSP_PROFILES.length,
			1,
		);
		assertNonEmptyScan(
			"wait-policy strategy rows",
			Object.keys(SERVER_DIAGNOSTIC_STRATEGIES).length,
			5,
		);
	});

	it("requires every registry row to declare its role", () => {
		const undeclared = LSP_SERVERS.filter(
			(server) =>
				!Object.hasOwn(server, "role") ||
				typeof server.role !== "string" ||
				server.role.length === 0,
		).map((server) => server.id);
		assertNonEmptyScan(
			"registry rows scanned for a declared role",
			LSP_SERVERS.length,
			30,
		);
		expect(
			undeclared,
			"A registry row carries no declared role, so every consumer would read " +
				"it by negation — the #1488 defect. Declare `role` on the row, or " +
				"apply DEFAULT_LSP_SERVER_ROLE in the factory that builds it.",
		).toEqual([]);
	});

	it("projects a total trait record for every registry row", () => {
		const partial = LSP_SERVERS.flatMap((server) => {
			const traits: LspServerTraits = serverTraits(server);
			return (Object.keys(traits) as Array<keyof LspServerTraits>)
				.filter((trait) => traits[trait] === undefined)
				.map((trait) => `${server.id}.${String(trait)}`);
		});
		assertNonEmptyScan(
			"trait records projected",
			LSP_SERVERS.length * SERVER_DEFINITION_TRAITS.length,
			90,
		);
		expect(
			partial,
			"A trait came back undefined, which sends its consumer back to " +
				"re-deriving a default inline.",
		).toEqual([]);
		// The projection covers exactly the server-definition traits: a new one
		// joins the record and this list in the same change.
		expect(Object.keys(serverTraits(LSP_SERVERS[0])).sort()).toEqual(
			[...SERVER_DEFINITION_TRAITS].sort(),
		);
	});

	it("derives the auxiliary population from the registry and matches it to the diagnostic profiles", () => {
		// Derived, never hand-listed (#1488 acceptance criterion 4).
		const auxiliaryIds = LSP_SERVERS.filter((server) => isAuxiliary(server))
			.map((server) => server.id)
			.sort();
		const profileIds = AUXILIARY_LSP_PROFILES.map(
			(profile) => profile.serverId,
		).sort();

		expect(auxiliaryIds.length).toBeGreaterThan(0);
		assertNonEmptyScan(
			"registry rows classified by the predicate",
			LSP_SERVERS.length,
			30,
		);
		expect(
			auxiliaryIds,
			"An auxiliary row has no diagnostic profile (its findings would keep " +
				"tool: lsp and lose their semantic policy), or a profile names a " +
				"server the registry does not declare auxiliary (dead policy).",
		).toEqual(profileIds);

		// And the predicate agrees with the declaration on every row, in both
		// directions — the registry is the source, not a hand-kept list.
		expect(LSP_SERVERS.filter((server) => !isAuxiliary(server)).length).toBe(
			LSP_SERVERS.length - auxiliaryIds.length,
		);
	});

	it("keeps the server-definition traits and the measured strategy traits disjoint", () => {
		const strategyKeys = new Set(
			Object.values(SERVER_DIAGNOSTIC_STRATEGIES).flatMap((strategy) =>
				Object.keys(strategy),
			),
		);
		const bothTables = SERVER_DEFINITION_TRAITS.filter((trait) =>
			strategyKeys.has(trait),
		);
		expect(
			bothTables,
			"A trait is declared on both the server definition and the wait-policy " +
				"strategy table, so it has two sources of truth and only one " +
				"measurement behind it.",
		).toEqual([]);

		// The declared-home list is load-bearing: every trait it names is really
		// a strategy key, and no server row carries one as its own field.
		assertNonEmptyScan("strategy-table trait keys", strategyKeys.size, 5);
		for (const trait of STRATEGY_TABLE_TRAITS) {
			expect(
				strategyKeys.has(trait),
				`${trait} is listed as a strategy-table trait but no strategy declares it`,
			).toBe(true);
			expect(
				LSP_SERVERS.filter((server) => Object.hasOwn(server, trait)).map(
					(server) => server.id,
				),
				`${trait} moved onto the server definition; update STRATEGY_TABLE_TRAITS`,
			).toEqual([]);
		}
	});

	it("states fail-safe defaults and keeps the pre-fold values", () => {
		// A row that does not declare a role is a language server: the
		// pre-#1488 behaviour, now stated instead of implied by a negation.
		expect(DEFAULT_LSP_SERVER_ROLE).toBe("language");
		expect(isAuxiliary(undefined)).toBe(false);
		expect(isAuxiliary({})).toBe(false);
		expect(isAuxiliary({ role: "language" })).toBe(false);
		expect(isAuxiliary({ role: "auxiliary" })).toBe(true);
		// An unmeasured server keeps the barrier armed, exactly as before the
		// trait existed — never a pacing change granted by omission.
		expect(DEFAULT_REPLY_ORDERING).toBe("unmeasured");
		expect(serverTraits({ role: "auxiliary" }).replyOrdering).toBe(
			"unmeasured",
		);
		expect(DEFAULT_NOTIFY_INFLIGHT_LIMIT).toBe(
			PRE_FOLD_NOTIFY_INFLIGHT_DEFAULT,
		);
		// #4782: an unmeasured server is never sent a document's unchanged bytes
		// again. One that publishes nothing for them (clangd) would lose its
		// answer for the document with none coming.
		expect(DEFAULT_RESEND_RECHECK).toBe("unmeasured");
		expect(serverTraits({ role: "language" }).resendRecheck).toBe("unmeasured");
		expect(
			serverTraits({ role: "language", notifyInflightLimit: 4 }).resendRecheck,
		).toBe("unmeasured");
		expect(serverTraits({ role: "auxiliary" }).notifyInflightLimit).toBe(
			PRE_FOLD_NOTIFY_INFLIGHT_DEFAULT,
		);
	});

	// #4829 review r1 F1: the whole #4782 re-send is dark unless these rows say
	// "rechecks", and a flipped or deleted declaration left every test green.
	// Each was measured against its binaries (server.ts); a new row joins here
	// with its measurement, never by omission.
	it("declares the unchanged-bytes re-check on exactly the measured rows", () => {
		const rechecks = LSP_SERVERS.filter(
			(server) => serverTraits(server).resendRecheck === "rechecks",
		)
			.map((server) => server.id)
			.sort();
		assertNonEmptyScan(
			"registry rows projected for resendRecheck",
			LSP_SERVERS.length,
			30,
		);
		expect(rechecks).toEqual(["fsharp", "java", "python", "typescript"]);
		// #6574: `silent` keeps a stored clean with no new send, and `when-forced`
		// adds clangd's own fields to a didChange. Either on a server not measured
		// for it is a false clean or an unknown field.
		const having = (value: string) =>
			LSP_SERVERS.filter(
				(server) => serverTraits(server).resendRecheck === value,
			).map((server) => server.id);
		expect(having("silent")).toEqual(["cue"]);
		expect(having("when-forced")).toEqual(["cpp"]);
		// #4829 verify r3 F5: the re-send's model (DependencyResend.cfg) sets
		// `Drain = FALSE` because the phase drains only `single-task-ordered`
		// clients. A re-checking row that turned ordered would drain, and the
		// model would keep proving the undrained design.
		const orderedRechecks = LSP_SERVERS.filter((server) => {
			const traits = serverTraits(server);
			return (
				traits.resendRecheck === "rechecks" &&
				traits.replyOrdering === "single-task-ordered"
			);
		}).map((server) => server.id);
		expect(
			orderedRechecks,
			"A re-checking row is single-task-ordered, so the phase drains it; " +
				"model the drain (Drain = TRUE) in the DependencyResend configs first.",
		).toEqual([]);
	});

	// #6712: a withheld message is a departure from the spec, so only a measured
	// row declares it; flipping the default would starve opengrep (#4787), and
	// dropping go's row brings back the false "undefined".
	it("withholds didCreateFiles from exactly the measured rows", () => {
		expect(serverTraits({ role: "language" }).createdFileNotice).toBe("send");
		expect(
			serverTraits({ role: "language", notifyInflightLimit: 4 })
				.createdFileNotice,
		).toBe("send");
		assertNonEmptyScan(
			"registry rows projected for createdFileNotice",
			LSP_SERVERS.length,
			30,
		);
		expect(
			LSP_SERVERS.filter(
				(server) => serverTraits(server).createdFileNotice === "leaves-stale",
			).map((server) => server.id),
		).toEqual(["go"]);
	});

	// #6162: cancelling is a departure from the default, so only a measured row
	// declares it; dropping ruby's brings back the error lost until the next edit.
	it("cancels a timed-out pull on exactly the measured rows", () => {
		expect(serverTraits({ role: "language" }).timedOutPull).toBe("leave-open");
		expect(
			LSP_SERVERS.filter(
				(server) => serverTraits(server).timedOutPull === "cancel",
			).map((server) => server.id),
		).toEqual(["ruby"]);
	});

	it("orders the notify-inflight trait declaration, then environment, then default", () => {
		const previous = process.env.PI_LENS_LSP_AUX_NOTIFY_INFLIGHT;
		try {
			delete process.env.PI_LENS_LSP_AUX_NOTIFY_INFLIGHT;
			expect(
				serverTraits({ role: "auxiliary", notifyInflightLimit: 4 })
					.notifyInflightLimit,
			).toBe(4);
			// A declaration the projection cannot use falls through to the
			// environment, then to the default — the order the inlined helper had.
			process.env.PI_LENS_LSP_AUX_NOTIFY_INFLIGHT = "3";
			expect(
				serverTraits({ role: "auxiliary", notifyInflightLimit: 4 })
					.notifyInflightLimit,
			).toBe(4);
			expect(serverTraits({ role: "auxiliary" }).notifyInflightLimit).toBe(3);
			process.env.PI_LENS_LSP_AUX_NOTIFY_INFLIGHT = "not-a-number";
			expect(serverTraits({ role: "auxiliary" }).notifyInflightLimit).toBe(
				PRE_FOLD_NOTIFY_INFLIGHT_DEFAULT,
			);
			process.env.PI_LENS_LSP_AUX_NOTIFY_INFLIGHT = "0";
			expect(serverTraits({ role: "auxiliary" }).notifyInflightLimit).toBe(
				PRE_FOLD_NOTIFY_INFLIGHT_DEFAULT,
			);
			delete process.env.PI_LENS_LSP_AUX_NOTIFY_INFLIGHT;
			// A fractional declaration is floored, as the inlined helper floored it.
			expect(
				serverTraits({ role: "auxiliary", notifyInflightLimit: 4.9 })
					.notifyInflightLimit,
			).toBe(4);
		} finally {
			if (previous === undefined) {
				delete process.env.PI_LENS_LSP_AUX_NOTIFY_INFLIGHT;
			} else {
				process.env.PI_LENS_LSP_AUX_NOTIFY_INFLIGHT = previous;
			}
		}
	});

	it("reads an undeclared or misspelled role as the stated default", () => {
		// The untyped path: a config record's `role` reaches the predicate as an
		// arbitrary value, and only a member of the union classifies as
		// auxiliary. A misspelling must not silently become one.
		expect(isAuxiliary({ role: "Auxiliary" })).toBe(false);
		expect(isAuxiliary({ role: "primary" })).toBe(false);
		expect(isAuxiliary({ role: "" })).toBe(false);
		expect(isAuxiliary({ role: null })).toBe(false);
		expect(isAuxiliary({ role: 1 })).toBe(false);
	});
});

/**
 * Strategy keys that name no registry server (#5485). Pure, so the live table
 * and the state-table fixture below run the SAME predicate. Admission is the
 * runtime registry's exact ids and nothing else: every other string is
 * reported, whatever it resembles (a display name, a runner id, a re-cased id).
 */
function unregisteredStrategyKeys(
	keys: readonly string[],
	registeredIds: ReadonlySet<string>,
): string[] {
	return keys.filter((key) => !registeredIds.has(key));
}

describe("#5485 — every wait-strategy key is a registry server id", () => {
	// Recurrence: the 2026-05-04 table was keyed by display name (`rust-analyzer`)
	// and a runner id (`eslint`) while the registry ids are `rust` and no
	// server `eslint`, so both rows were dead for 6 months and rust, a
	// mode=pull server, waited on DEFAULT_STRATEGY (#5485, found by #5464).
	it("keys no strategy row by a name the registry does not know", () => {
		const keys = Object.keys(SERVER_DIAGNOSTIC_STRATEGIES);
		const ids = new Set(LSP_SERVERS.map((server) => server.id));
		// Floors: an emptied table or registry would satisfy `toEqual([])`.
		assertNonEmptyScan("strategy keys", keys.length, 15);
		assertNonEmptyScan("registry ids", ids.size, 30);
		expect(
			unregisteredStrategyKeys(keys, ids),
			"A SERVER_DIAGNOSTIC_STRATEGIES key matches no LSP_SERVERS id, so " +
				"getStrategy never returns its row and that server waits on " +
				"DEFAULT_STRATEGY. Re-key it to the registry id (with a measurement), " +
				"or delete it.",
		).toEqual([]);
	});

	// State table: key form × verdict. One admitted form (an exact id), every
	// other spelling reported, including the ones nobody designed for.
	it("admits an exact registry id and reports every other spelling", () => {
		const ids = new Set(["rust", "python-jedi", "typescript"]);
		expect(unregisteredStrategyKeys(["rust", "python-jedi"], ids)).toEqual([]);
		const planted = [
			"rust-analyzer", // the server's display name, the live defect
			"eslint", // a runner id from another registry
			"Rust", // re-cased
			"rust ", // padded
			"toString", // an inherited name, not a registered id
			"",
		];
		expect(unregisteredStrategyKeys(planted, ids)).toEqual(planted);
	});
});
