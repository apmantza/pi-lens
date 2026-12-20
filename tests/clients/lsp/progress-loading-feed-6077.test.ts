/**
 * #6077: csharp-ls 0.20/0.21 announce workspace loading only through
 * `$/progress`, answer an empty pull while loading, and pi-lens read that
 * empty answer as confirmed clean.
 *
 * The declared WORKDONE_PROGRESS_READY deviation on the csharp server row
 * resolves into `AnswerRules.progressAnnouncesLoading`; the `$/progress`
 * handler feeds it into the same readiness state `experimental/serverStatus`
 * writes; and the first empty answer of a client is held past the measured
 * begin window.
 */
import { describe, expect, it } from "vitest";
import { answerRulesFor } from "../../../clients/lsp/answer-rules.js";
import { getServerById } from "../../../clients/lsp/server.js";

describe("csharp-ls loading progress (#6077)", () => {
	it("resolves progressAnnouncesLoading only from a declared WORKDONE_PROGRESS_READY deviation", () => {
		const csharp = answerRulesFor(
			"csharp",
			undefined,
			getServerById("csharp")?.deviations,
			undefined,
		);
		expect(csharp.progressAnnouncesLoading).toBe(true);

		const rust = answerRulesFor(
			"rust",
			undefined,
			getServerById("rust")?.deviations,
			undefined,
		);
		expect(rust.progressAnnouncesLoading).toBe(false);

		const python = answerRulesFor(
			"python",
			undefined,
			getServerById("python")?.deviations,
			undefined,
		);
		expect(python.progressAnnouncesLoading).toBe(false);
	});
});
