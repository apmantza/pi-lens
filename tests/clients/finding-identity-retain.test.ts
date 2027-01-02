/**
 * #4484 round 3 (R3): a recorded finding is kept by an observation only of
 * the same identity at its own position.
 *
 * Recurrence it prevents: identity alone let an untouched occurrence of the
 * same rule keep a fixed blocker alive and hold the commit gate shut on a line
 * the agent never touched (review F1, TLC MutTwinIdentity).
 */
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import {
	ANY_POSITION,
	foldedFindingIdentity,
	type LineKeys,
	retainRecordedFindings,
} from "../../clients/finding-identity.js";
import { lineReader } from "../../clients/line-alignment.js";
import { anchorToPriorAnalysis } from "../../clients/prior-analysis-anchor.js";

type F = { tool: string; rule: string; message: string; line: number };
const f = (line: number, message = "returns unknown"): F => ({
	tool: "ast-grep-napi",
	rule: "no-unknown-returns",
	message,
	line,
});
const never = () => false;
/** Line keys under which `other` alone holds other text than the prior's. */
const textOf = (other: F) => ({
	prior: () => 1,
	observed: (d: F) => (d === other ? 2 : 1),
});

describe("retainRecordedFindings", () => {
	it("retires a fixed finding although the same rule still matches elsewhere", () => {
		const fixed = f(6);
		const untouched = f(3);
		const { kept, retired } = retainRecordedFindings([fixed], [untouched], {
			positionOf: (d) => d.line,
			keepUnobserved: never,
		});
		expect(kept).toEqual([]);
		expect(retired).toEqual([fixed]);
	});

	it("keeps a moved finding as its observed copy at the mapped line", () => {
		const recorded = f(6);
		const observed = f(7);
		const { kept } = retainRecordedFindings([recorded], [f(4), observed], {
			positionOf: (d) => d.line + 1,
			keepUnobserved: never,
		});
		expect(kept).toEqual([observed]);
		expect(kept[0]).toBe(observed);
	});

	it("matches nothing for a finding whose line was edited", () => {
		const recorded = f(6);
		const { kept, retired } = retainRecordedFindings([recorded], [f(6)], {
			positionOf: () => undefined,
			keepUnobserved: never,
		});
		expect(kept).toEqual([]);
		expect(retired).toEqual([recorded]);
	});

	it("keeps an unmatched finding whose source reached no verdict", () => {
		const recorded = f(6);
		const { kept } = retainRecordedFindings([recorded], [], {
			positionOf: (d) => d.line,
			keepUnobserved: () => true,
		});
		expect(kept).toEqual([recorded]);
	});

	// helm-lint cites its own line in the message: after an edit above it the
	// message changes with the line, and the moved finding must still match.
	it("folds the digits of a message that cites its own line", () => {
		const recorded = f(4, "deploy.yaml:4: nil pointer");
		const observed = f(5, "deploy.yaml:5: nil pointer");
		const { kept } = retainRecordedFindings([recorded], [observed], {
			positionOf: (d) => d.line + 1,
			keepUnobserved: never,
		});
		expect(kept).toEqual([observed]);
	});

	it("does not let a different message at the same line stand in", () => {
		const recorded = f(2, "Cannot find name 'BAD_CALL'.");
		const { kept } = retainRecordedFindings(
			[recorded],
			[f(2, "Cannot find name 'BAD_OTHER'.")],
			{ positionOf: (d) => d.line, keepUnobserved: never },
		);
		expect(kept).toEqual([]);
	});

	// Round 4 (G1, verify probes P11c, P11d, P18): with no alignment the carry
	// read the recorded line number as it was, found nothing there, and
	// retired a blocker still on disk. Without a position it matches its
	// identity anywhere instead, which fails closed.
	it("matches an unaligned finding by its identity at any line", () => {
		const recorded = f(3);
		const moved = f(1103);
		const { kept, retired } = retainRecordedFindings([recorded], [moved], {
			positionOf: () => ANY_POSITION,
			keepUnobserved: never,
		});
		expect(kept).toEqual([moved]);
		expect(retired).toEqual([]);
	});

	it("retires an unaligned finding whose identity nothing observes", () => {
		const recorded = f(3);
		const { kept, retired } = retainRecordedFindings(
			[recorded],
			[f(9, "returns any")],
			{ positionOf: () => ANY_POSITION, keepUnobserved: never },
		);
		expect(kept).toEqual([]);
		expect(retired).toEqual([recorded]);
	});

	it("lets a positioned finding take its own match before an unaligned one", () => {
		const positioned = f(6);
		const unaligned = f(2);
		const atSix = f(6);
		const { kept, retired } = retainRecordedFindings(
			[unaligned, positioned],
			[atSix],
			{
				positionOf: (d) => (d === unaligned ? ANY_POSITION : d.line),
				keepUnobserved: never,
			},
		);
		expect(kept).toEqual([atSix]);
		expect(retired).toEqual([unaligned]);
	});
	// Round 5 (K1, verify probe P22): identity anywhere let an untouched,
	// never-delivered occurrence with other text take over a fixed blocker.
	// Only an observed finding its line keys admit (its line holds the
	// recorded text) stands in.
	it("matches an unplaced finding only where its own text is", () => {
		const recorded = f(2);
		const otherText = f(5);
		const sameText = f(9);
		const { kept, retired } = retainRecordedFindings(
			[recorded],
			[otherText, sameText],
			{
				positionOf: () => ANY_POSITION,
				keepUnobserved: never,
				lineKeys: textOf(otherText),
			},
		);
		expect(kept).toEqual([sameText]);
		expect(retired).toEqual([]);
		const alone = retainRecordedFindings([recorded], [otherText], {
			positionOf: () => ANY_POSITION,
			keepUnobserved: never,
			lineKeys: textOf(otherText),
		});
		expect(alone.retired).toEqual([recorded]);
	});

	// #6911: a minified file folds hundreds of findings into one identity, and
	// a scan that passes over every taken row again is quadratic in them.
	it("pairs a crowded identity in one pass", () => {
		const count = 500;
		const prior = Array.from({ length: count }, () => f(1));
		const observed = Array.from({ length: count }, () => f(1));
		const has = vi.spyOn(Set.prototype, "has");
		const { kept } = retainRecordedFindings(prior, observed, {
			positionOf: (d) => (prior.indexOf(d) % 2 ? ANY_POSITION : 1),
			keepUnobserved: never,
		});
		const calls = has.mock.calls.length;
		has.mockRestore();
		expect(kept).toHaveLength(count);
		expect(calls).toBeLessThan(5 * count);
	});
});

/** The matcher as it was before #6911: the oracle for the keyed one. */
function retainByPredicate(
	prior: readonly Diagnostic[],
	observed: readonly Diagnostic[],
	options: {
		positionOf: (d: Diagnostic) => number | undefined | typeof ANY_POSITION;
		keepUnobserved: (d: Diagnostic) => boolean;
		matchesAnywhere?: (prior: Diagnostic, observed: Diagnostic) => boolean;
	},
): { kept: Diagnostic[]; retired: Diagnostic[] } {
	const identity = foldedFindingIdentity;
	const byPlace = new Map<string, Diagnostic[]>();
	const byIdentity = new Map<string, Diagnostic[]>();
	const file = (map: Map<string, Diagnostic[]>, key: string, d: Diagnostic) => {
		const bucket = map.get(key);
		if (bucket) bucket.push(d);
		else map.set(key, [d]);
	};
	for (const d of observed) {
		file(byIdentity, identity(d), d);
		if (d.line !== undefined) file(byPlace, identity(d) + "@" + d.line, d);
	}
	const taken = new Set<Diagnostic>();
	const take = (
		bucket: Diagnostic[] | undefined,
		accepts: (d: Diagnostic) => boolean = () => true,
	) => {
		const match = bucket?.find((d) => !taken.has(d) && accepts(d));
		if (match !== undefined) taken.add(match);
		return match;
	};
	const positions = prior.map((d) => options.positionOf(d));
	const matches = prior.map((d, i) => {
		const at = positions[i];
		return typeof at === "number"
			? take(byPlace.get(identity(d) + "@" + at))
			: undefined;
	});
	prior.forEach((d, i) => {
		if (positions[i] === ANY_POSITION)
			matches[i] = take(
				byIdentity.get(identity(d)),
				(o) => options.matchesAnywhere?.(d, o) ?? true,
			);
	});
	const kept: Diagnostic[] = [];
	const retired: Diagnostic[] = [];
	prior.forEach((d, i) => {
		const match = matches[i];
		if (match !== undefined) kept.push(match);
		else if (options.keepUnobserved(d)) kept.push(d);
		else retired.push(d);
	});
	return { kept, retired };
}

describe("retainRecordedFindings keeps the predicate's answers (#6911)", () => {
	// Lines 4 and 5 are past the text: unread, so any prior matches them.
	const TEXT = "a();\nb();\nc();";
	const textHashes = [1, 2, 3].map(
		(line) => lineReader(TEXT).hashAt(line) as number,
	);
	const row = fc.record(
		{
			tool: fc.constantFrom("t", "u"),
			message: fc.constantFrom("m 1", "m 2", "other"),
			line: fc.constantFrom(1, 2, 3, 4, 5),
			lineHash: fc.constantFrom(...textHashes, 7),
		},
		{ requiredKeys: ["tool", "message"] },
	) as fc.Arbitrary<Diagnostic>;
	const placed = fc.tuple(
		row,
		fc.constantFrom(undefined, ANY_POSITION, ANY_POSITION, 1, 2, 4),
		fc.boolean(),
	);
	const anchorKeys = () =>
		anchorToPriorAnalysis(undefined, TEXT, Buffer.from(TEXT), "/f.js").lineKeys;
	const onText = (line: number | undefined) =>
		line === undefined ? undefined : textHashes[line - 1];
	// Each caller's predicate as it was, beside the keys it passes now.
	const callers: Array<
		[
			string,
			((p: Diagnostic, o: Diagnostic) => boolean) | undefined,
			(() => LineKeys<Diagnostic>) | undefined,
		]
	> = [
		["no text test", undefined, undefined],
		[
			"the anchor",
			(p, o) =>
				p.lineHash === undefined ||
				o.line === undefined ||
				onText(o.line) === undefined ||
				onText(o.line) === p.lineHash,
			anchorKeys,
		],
		[
			"the pre-edit seed",
			(p, o) => p.lineHash !== undefined && p.lineHash === o.lineHash,
			() => ({ prior: (d) => d.lineHash, observed: (d) => d.lineHash }),
		],
		[
			"the late delta",
			(p, o) =>
				p.lineHash !== undefined &&
				o.line !== undefined &&
				onText(o.line) === p.lineHash,
			() => ({ prior: (d) => d.lineHash, observed: (d) => onText(d.line) }),
		],
	];

	it.each(callers)("%s", (_name, matchesAnywhere, lineKeys) => {
		void fc.assert(
			fc.property(
				fc.array(placed, { maxLength: 12 }),
				fc.array(row, { maxLength: 12 }),
				// The same object observed twice.
				fc.array(fc.nat(11), { maxLength: 3 }),
				(rows, fresh, repeats) => {
					const prior = rows.map(([d]) => d);
					const observed = [
						...fresh,
						...repeats.flatMap((i) => fresh.slice(i, i + 1)),
					];
					const place = new Map(rows.map(([d, at]) => [d, at]));
					const keep = new Set(rows.flatMap(([d, , k]) => (k ? [d] : [])));
					const options = {
						positionOf: (d: Diagnostic) =>
							place.get(d) as number | typeof ANY_POSITION | undefined,
						keepUnobserved: (d: Diagnostic) => keep.has(d),
					};
					const now = retainRecordedFindings(prior, observed, {
						...options,
						...(lineKeys && { lineKeys: lineKeys() }),
					});
					const was = retainByPredicate(prior, observed, {
						...options,
						...(matchesAnywhere && { matchesAnywhere }),
					});
					expect(now.kept).toHaveLength(was.kept.length);
					now.kept.forEach((d, i) => expect(d).toBe(was.kept[i]));
					expect(now.retired).toHaveLength(was.retired.length);
					now.retired.forEach((d, i) => expect(d).toBe(was.retired[i]));
				},
			),
			{ numRuns: 1000 },
		);
	});
});
