/**
 * #5062: the bot-opened refresh PRs (the nightly LSP-docs refresh and the
 * idle-eviction promotion) are linted by `PR body (advisory)` like any other
 * PR, so the bodies their composers write must pass the real body lint.
 *
 * ## The recurrence this guards
 *
 * PR #4945 (head 1b7930bc1, run 41648177678) opened with a body that had none
 * of the template's required sections and a 25-line flips fence over the
 * 20-line cap, so the advisory check was red on the first push of every
 * nightly refresh. The composers (`buildRefreshPrBody`, `renderPromotionBody`)
 * had only ever been asserted on their own substrings, never on the lint the
 * PR meets.
 *
 * The cases run each real composer and pipe its output through the real
 * entry `lintLocalPrBody` (what `--lint-local` runs), with the diff the
 * workflow's `add-paths` produces for that PR.
 */
import { describe, expect, it } from "vitest";
import { lintLocalPrBody, testCorpus } from "../../scripts/check-pr-body.mjs";
import { renderPromotionBody } from "../../scripts/lib/lsp-idle-eviction-promote.mjs";
import { buildRefreshPrBody } from "../../scripts/lib/refresh-flips.mjs";

const fileDiff = (file: string) =>
	`diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`;

// The paths each workflow step stages through `add-paths`.
const REFRESH_DIFF = [
	"docs/lsp-capability-matrix.md",
	"docs/servercapabilities.md",
	"docs/lsp-idle-eviction.md",
]
	.map(fileDiff)
	.join("");
const PROMOTE_DIFF = [
	"clients/lsp/servers/simple.ts",
	"tests/config/lsp-idle-eviction-reasons.json",
	"tests/config/lsp-idle-eviction-registry.test.ts",
	".changelog/3989-lsp-idle-eviction-promote.md",
]
	.map(fileDiff)
	.join("");

const REFRESH_TITLE = "docs(nightly): refresh LSP capability docs (refs #3217)";
const PROMOTE_TITLE =
	"perf(lsp): promote measured idle-eviction servers (refs #3989)";

// The post-image of each file the diff names, so the diff-keyed rows read the
// same bytes the diff adds without needing the real promotion edit on disk.
const postImages = (diff: string) =>
	new Map([...diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => [m[1], "new\n"]));

// Walk tests/ once per file rather than once per lint() call (#6044): each
// rendered body cites real census/registry test files under tests/, and a
// per-call in-process walk timed out at 5000 ms on CI shard 1.
const noGit = (() => {
	throw new Error("git is not available in this test");
}) as never;
const sharedCorpus = testCorpus({
	cwd: process.cwd(),
	workingTree: true,
	git: noGit,
});

function lint(
	body: string,
	title: string,
	diff: string,
	corpusOverride = sharedCorpus,
) {
	// Only the PR diff is the workflow's. Every other git read throws, so no
	// git process is spawned (the real-process-spawn ratchet,
	// tests/clients/flake-shape-ratchet.test.ts). Citations are checked against
	// the real tests/ tree via `sharedCorpus`, walked once for the whole file.
	const git = ((args: string[]) => {
		if (args[0] === "diff") return diff;
		throw new Error("git is not available in this test");
	}) as never;
	// These are the tracker/umbrella titles returned by the real issue reader at
	// the process boundary. No synthetic Remaining line is inserted into the
	// composers' output.
	const trackers = title.includes("#3217")
		? ["460", "390", "529", "3217"]
		: ["3989", "3645", "3622", "1332"];
	return lintLocalPrBody(body, process.cwd(), git, {
		title,
		headFiles: postImages(diff),
		bugClosing: false,
		bugReferenced: false,
		refsRemainderTrackers: trackers.map(Number),
		testCorpus: corpusOverride,
	});
}

// The Tests section alone, so a phrase in another section (the verdict bullet
// also says "could not run") cannot satisfy an assertion about this one.
const testsSection = (body: string) =>
	body.slice(body.indexOf("### Tests"), body.indexOf("### Class sweep"));

const flipLines = (n: number) =>
	Array.from(
		{ length: n },
		(_, i) => `docs/lsp-capability-matrix.md: + | lang${i} | server${i} |`,
	);

describe("the LSP-docs refresh PR body passes the body lint (#5062)", () => {
	const landings = ["automerge", "ci-only", "manual"] as const;

	for (const landing of landings) {
		it(`flip-free, landing ${landing}`, () => {
			const body = buildRefreshPrBody({ flips: [], landing });
			expect(lint(body, REFRESH_TITLE, REFRESH_DIFF).errors).toEqual([]);
			expect(testsSection(body)).toContain("classified the flips above");
		});
	}

	// Recurrence: #5304 carried no remainder line for its one open Refs issue,
	// so the land gate refused it, and adding the line by hand put the Summary
	// over its three-sentence cap.
	it("names what #4512 leaves open, inside the Summary cap", () => {
		// One landing: the remainder line does not depend on it, and each lint
		// walks tests/ (a loop over all three timed out on CI shard 1).
		const body = buildRefreshPrBody({ flips: flipLines(2), landing: "manual" });
		expect(body).toMatch(/^Remaining #4512: \S.+$/m);
		expect(lint(body, REFRESH_TITLE, REFRESH_DIFF).errors).toEqual([]);
	});

	it("with a few flips and the drift link", () => {
		const body = buildRefreshPrBody({
			flips: flipLines(3),
			landing: "ci-only",
			issuesUrl: "https://example.test/issues?q=label%3Anightly-drift",
		});
		expect(lint(body, REFRESH_TITLE, REFRESH_DIFF).errors).toEqual([]);
		expect(body).toContain("lang2");
	});

	// Recurrence: #4945 listed 25 flips in one fence (cap 20). The 6 not listed
	// are named by their exact count and by where their full rows live.
	it("with more flips than the fence cap, naming how many are not listed", () => {
		const body = buildRefreshPrBody({
			flips: flipLines(25),
			landing: "automerge",
			issuesUrl: "https://example.test/issues",
		});
		expect(lint(body, REFRESH_TITLE, REFRESH_DIFF).errors).toEqual([]);
		expect(body).toContain(
			`\`\`\`diff\n${flipLines(19).join("\n")}\n... 6 more, in the Files changed diff\n\`\`\``,
		);
	});

	it("with long flip lines, inside the visible-text budget", () => {
		const body = buildRefreshPrBody({
			flips: flipLines(70).map((line) => line + "x".repeat(300)),
			landing: "ci-only",
		});
		expect(lint(body, REFRESH_TITLE, REFRESH_DIFF).errors).toEqual([]);
	});

	// Recurrence: the Tests section said the landing script classified the flips
	// on this path, when the flip check had not run (review r1 F1).
	it("when the flip check could not run", () => {
		const body = buildRefreshPrBody({
			flips: [],
			landing: "automerge",
			checkFailed: true,
		});
		expect(lint(body, REFRESH_TITLE, REFRESH_DIFF).errors).toEqual([]);
		expect(testsSection(body)).not.toContain("classified the flips");
		expect(testsSection(body)).toContain("The flip check could not run");
	});

	// #6044: lintLocalPrBody must forward a caller-supplied testCorpus instead
	// of re-walking tests/ on every call. An empty corpus proves the forwarded
	// value is used rather than falling back to a full tree walk.
	it("uses the supplied testCorpus without re-walking tests/ (#6044)", () => {
		const body = buildRefreshPrBody({ flips: [], landing: "manual" });
		const emptyCorpus = { paths: new Set<string>(), titles: new Set<string>() };
		const result = lint(body, REFRESH_TITLE, REFRESH_DIFF, emptyCorpus);
		expect(result.valid).toBe(false);
		expect(result.errors.join("\n")).toContain(
			"tests/config/lsp-first-publish-census.test.ts",
		);
	});
});

describe("the idle-eviction promotion PR body passes the body lint (#5062)", () => {
	const night = (day: string) => ({ day, rssMb: 120, coldMs: 40 });
	const promoted = (id: string) => ({
		serverId: id,
		minRssMb: 120,
		worstColdMs: 40,
		nights: [night("2026-11-01"), night("2026-11-02")],
	});

	it("one server", () => {
		const body = renderPromotionBody([promoted("json")], [], null);
		expect(lint(body, PROMOTE_TITLE, PROMOTE_DIFF).errors).toEqual([]);
	});

	it("many servers, a skipped list and a run link", () => {
		const body = renderPromotionBody(
			Array.from({ length: 12 }, (_, i) => promoted(`server${i}`)),
			Array.from({ length: 12 }, (_, i) => ({
				serverId: `held${i}`,
				reason: "a promotion PR containing this server was closed unmerged",
			})),
			"https://example.test/actions/runs/1",
		);
		expect(lint(body, PROMOTE_TITLE, PROMOTE_DIFF).errors).toEqual([]);
		// The marker the next night's closed-PR scan reads must survive.
		expect(body).toContain("<!-- idle-evict-set: ");
	});
});
