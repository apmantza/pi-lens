/**
 * #6704: one owner decides whether an importer is asked again. Each case is a
 * row of the PR's state table; only the server's touches are scripted.
 *
 * Recurrence it prevents: an answer held past the touch got no second ask
 * (#6704), and a second ask that is sent for ever, or to a server that cannot
 * answer it, spends turn_end's settle window (#6709).
 */
import { describe, expect, it } from "vitest";
import { askUntilAnswered } from "../../../clients/dispatch/cascade-reask.js";
import type { TouchFileResult } from "../../../clients/lsp/diagnostic-binding.js";

const ranOut = {
	diags: [],
	inconclusive: true,
	inconclusiveReason: "diagnostics-wait",
	primaryAnswered: false,
} satisfies TouchFileResult;
const held = {
	...ranOut,
	heldEmptyAnswer: { serverId: "java", forMs: 8000 },
} satisfies TouchFileResult;
const preEdit = {
	diags: [],
	primaryAnswered: true,
	reusedAnswer: { serverId: "java", publishedAt: 1, rechecks: true },
} satisfies TouchFileResult;
const answer = { diags: [], primaryAnswered: true } satisfies TouchFileResult;

async function ask(
	touches: [TouchFileResult, ...(TouchFileResult | undefined)[]],
	{ leftMs = 5000, answeredResend = [] as string[] } = {},
) {
	const [first, ...later] = touches;
	const events: unknown[] = [];
	const result = await askUntilAnswered(first, {
		resend: async (maxWaitMs) => {
			events.push(maxWaitMs ?? "whole budget");
			return later.shift();
		},
		preEditAnswer: async ({ reusedAnswer }) =>
			reusedAnswer && {
				serverId: reusedAnswer.serverId,
				rechecks: reusedAnswer.rechecks === true,
			},
		endOfFirstRound: async () => {
			events.push("round ended");
		},
		timeLeftMs: () => leftMs,
		budgetMs: 2000,
		answeredResend: new Set(answeredResend),
	});
	return { ...result, events };
}

describe("asking an importer again (#6704)", () => {
	it("asks once for a held answer, inside the time that is left", async () => {
		expect(await ask([held, answer], { leftMs: 1500 })).toMatchObject({
			touch: answer,
			reasons: ["held-empty"],
			serverId: "java",
			answered: true,
			events: [1500],
		});
		expect((await ask([held, answer])).events).toEqual([2000]);
	});

	it("asks a second time when the answer to a pre-edit ask is held", async () => {
		// No importer answered a re-send, but this one did: its answer is held.
		expect(await ask([preEdit, held, answer])).toMatchObject({
			reasons: ["pre-edit", "held-empty"],
			answered: true,
			events: ["whole budget", "round ended", 2000],
		});
	});

	it.each([
		["held again", held],
		["not given", ranOut],
		["not possible", undefined],
	])(
		"does not ask again when the held answer's ask is %s",
		async (_, again) => {
			expect(
				await ask([held, again, answer], { answeredResend: ["java"] }),
			).toMatchObject({
				touch: again ?? held,
				reasons: ["held-empty"],
				answered: false,
			});
		},
	);

	it("keeps the first touch and stops when the second send was not possible", async () => {
		expect(
			await ask([preEdit, undefined, answer], { answeredResend: ["java"] }),
		).toMatchObject({
			touch: preEdit,
			reasons: ["pre-edit"],
			answered: false,
		});
	});

	it("never asks a third time", async () => {
		expect(
			(await ask([preEdit, ranOut, held, answer], { answeredResend: ["java"] }))
				.reasons,
		).toEqual(["pre-edit", "no-answer"]);
	});

	const notAsked: [string, TouchFileResult, number][] = [
		["too little time is left", held, 999],
		[
			"the server answered another way",
			{ ...held, primaryAnswered: true },
			5000,
		],
		[
			"the document write stalled",
			{ ...held, inconclusiveReason: "notify-write" },
			5000,
		],
		[
			"the primary is unavailable",
			{ ...preEdit, inconclusiveReason: "primary-unavailable" },
			5000,
		],
		[
			"the server does not re-check",
			{ ...preEdit, reusedAnswer: { serverId: "gopls", publishedAt: 1 } },
			5000,
		],
		["nothing came", ranOut, 5000],
	];
	it.each(notAsked)("does not ask when %s", async (_, first, leftMs) => {
		expect(
			await ask([first, answer], { leftMs, answeredResend: ["java"] }),
		).toMatchObject({ touch: first, reasons: [], events: [] });
	});
});
