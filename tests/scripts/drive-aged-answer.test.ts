// #6863: the `--lsp-aged-answer` rows judge a real server with this driver. It
// must red when the finding is lost, when the ask waits, and when the cross-file
// read returned the aged answer, else the nightly row proves nothing.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AGED_ASK_LIMIT_MS,
	agedAnswerPopulation,
	driveAgedAnswer,
} from "../../scripts/lib/drive-aged-answer.mjs";
import { LAYERS } from "../../scripts/lib/local-nightly.mjs";
import { LSP_FIXTURES } from "../../scripts/smoke-tools.mjs";

const FINDING = { serverId: "typos", message: "a finding" };
const LIMIT_MS = 240_000;

afterEach(() => vi.restoreAllMocks());

/** A service that holds one answer, dropped or kept when it is past the limit. */
function held({ keeps = true, returnsAged = false, waitMs = 0 } = {}) {
	const publishedAt = Date.now();
	let clock = 0;
	vi.spyOn(performance, "now").mockImplementation(() => clock);
	let stored = true;
	let read = false;
	return {
		service: {
			async getAllDiagnostics() {
				read = true;
				const aged = Date.now() - publishedAt > LIMIT_MS;
				if (aged) stored = keeps;
				return new Map(aged && !returnsAged ? [] : [["a.md", FINDING]]);
			},
		},
		ask: async () => {
			if (read) clock += waitMs;
			return stored ? [FINDING, { serverId: "other", message: "x" }] : [];
		},
	};
}
const drive = (options?: Parameters<typeof held>[0]) =>
	driveAgedAnswer({ ...held(options), serverId: "typos", wanted: "finding" });

describe("the aged-answer row (#6863)", () => {
	it("passes a kept finding", async () => {
		expect(await drive()).toMatchObject({ state: "pass", diags: 1 });
	});

	it.each([
		["a lost finding", { keeps: false }, "lost after"],
		["a waited ask", { waitMs: AGED_ASK_LIMIT_MS + 1 }, "kept, but"],
		["an aged row in the read", { returnsAged: true }, "1 aged answers"],
	])("fails %s", async (_name, options, detail) => {
		expect(await drive(options)).toEqual({
			state: "fail",
			detail: expect.stringContaining(detail),
		});
	});

	it("fails a server that never reported", async () => {
		const row = await driveAgedAnswer({
			...held(),
			serverId: "opengrep",
			wanted: "finding",
		});
		expect(row).toMatchObject({ state: "fail" });
	});

	it("runs each default helper and a push-only server every night", () => {
		expect(LAYERS).toContain("lsp-aged-answer");
		expect(
			agedAnswerPopulation(LSP_FIXTURES)
				.map((fx) => fx.finding?.server)
				.sort(),
		).toEqual(["ast-grep", "opengrep", "typos", "yaml"]);
	});
});
