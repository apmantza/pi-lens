/**
 * The judging half of the standalone-pi smoke (refs #6475). Recurrence: #6794,
 * where a green run on a Node-hosted pi said nothing about the standalone one.
 * A judge that passes on the wrong evidence would repeat that silently.
 *
 * Each table row changes one thing in evidence that passes, so a condition that
 * is dropped from the judge turns its own row red.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	isStandaloneHost,
	judgeBadCommit,
	judgeCleanCommit,
	judgeCss,
	judgeGraphWorker,
	judgeInstall,
	judgeLoad,
	judgeMarkdown,
	judgeNoNodeFresh,
	judgeNoNodeInstalled,
	judgeNoNodeLanguageServer,
	judgeNoNodeUnnamed,
	judgeRun,
	judgeScanner,
	judgeSession,
	judgeSnapshotWorker,
	judgeTypeScript,
	NODE_GONE,
	namedTools,
	ROWS,
	type Judge,
	type Row,
	type SessionEvidence,
	type Verdict,
} from "../../scripts/lib/standalone-pi-rows.mjs";
import { pinnedRelease } from "../../scripts/standalone-pi-smoke.mjs";

type Case = [name: string, evidence: SessionEvidence, want: Verdict["status"]];
const table = (judge: Judge, cases: Case[]) =>
	it.each(cases)("%s", (_name, evidence, want) => {
		expect(judge(evidence).status).toBe(want);
	});

const step = (text: string, isError = false) => ({ text, isError, later: "" });
const runner = (
	runnerId: string,
	file: string,
	status: string,
	diagnosticCount = 0,
	skipReason?: string,
) => ({
	type: "runner",
	runnerId,
	filePath: `/p/${file}`,
	status,
	diagnosticCount,
	metadata: { skipReason },
});

describe("isStandaloneHost", () => {
	it.each([
		["pi with Bun inside", { execPath: "/x/pi/pi", bun: "1.4.4" }, true],
		["Node", { execPath: "/usr/bin/node", bun: "1.4.4" }, false],
		["Bun", { execPath: "/usr/bin/bun", bun: "1.4.4" }, false],
		["pi without Bun", { execPath: "/x/pi/pi" }, false],
		["no execPath", { bun: "1.4.4" }, false],
	])("%s", (_name, host, want) => {
		expect(isStandaloneHost(host)).toBe(want);
	});
});

describe("load", () => {
	table(judgeLoad, [
		["a lens command", { commands: ["lens-tools"] }, "pass"],
		["only other commands", { commands: ["help"] }, "fail"],
		["no answer", {}, "fail"],
	]);
});

describe("a linter's rule reaches the agent", () => {
	const md = (
		row: Record<string, unknown>,
		text = "[MD012] x",
	): SessionEvidence => ({ steps: { md: step(text) }, latency: [row] });
	const found = runner("markdownlint", "doc.md", "succeeded", 2);
	table(judgeMarkdown, [
		["finding and rule", md(found), "pass"],
		["no finding", md({ ...found, diagnosticCount: 0 }), "fail"],
		["skipped row", md({ ...found, status: "skipped" }), "fail"],
		["another runner's row", md({ ...found, runnerId: "lsp" }), "fail"],
		["another file's row", md({ ...found, filePath: "/p/a.md" }), "fail"],
		["not a runner row", md({ ...found, type: "phase" }), "fail"],
		["rule not on screen", md(found, "wrote doc.md"), "fail"],
		["the step never ran", { steps: {}, latency: [found] }, "fail"],
	]);
	it("reads stylelint's rule for the stylesheet", () => {
		const evidence = (text: string) => ({
			steps: { css: step(text) },
			latency: [runner("stylelint", "style.css", "failed", 1)],
		});
		expect(judgeCss(evidence("color-no-invalid-hex")).status).toBe("pass");
		expect(judgeCss(evidence("x")).status).toBe("fail");
	});
});

describe("typescript", () => {
	const error = "Type 'string' is not assignable to type 'number'.";
	const spawned = {
		phase: "lsp_server_spawned",
		metadata: { serverId: "typescript", launchVariant: "native-ts7" },
	};
	const ts = (latency: unknown[], text = error) =>
		({ steps: { ts: step(text) }, latency }) as SessionEvidence;
	const meta = (change: Record<string, string>) => ({
		...spawned,
		metadata: { ...spawned.metadata, ...change },
	});
	const ledger = (subject: string) => ({
		phase: "degradation_ledger",
		metadata: { subject },
	});
	table(judgeTypeScript, [
		["the native server", ts([spawned]), "pass"],
		["an unrelated degradation", ts([spawned, ledger("other:x")]), "pass"],
		[
			"the fallback answered",
			ts([spawned, ledger("typescript-native-alias:g1:/p")]),
			"fail",
		],
		["no error on screen", ts([spawned], "wrote"), "fail"],
		["no spawn row", ts([]), "fail"],
		["another phase", ts([{ ...spawned, phase: "x" }]), "fail"],
		["another server", ts([meta({ serverId: "css" })]), "fail"],
		["another variant", ts([meta({ launchVariant: "default" })]), "fail"],
		["the step never ran", { steps: {}, latency: [spawned] }, "fail"],
	]);
});

describe("the commit gate", () => {
	const clean = (text: string, isError: boolean) => ({
		steps: { commitClean: step(text, isError) },
	});
	const broken = (text: string, isError: boolean) => ({
		steps: { commitBroken: step(text, isError) },
	});
	table(judgeCleanCommit, [
		["goes through", clean("done", false), "pass"],
		["refused", clean("COMMIT BLOCKED", true), "fail"],
		["never ran", { steps: {} }, "fail"],
	]);
	table(judgeBadCommit, [
		["refused for MD012", broken("COMMIT BLOCKED: [MD012]", true), "pass"],
		["went through", broken("COMMIT BLOCKED: MD012", false), "fail"],
		["no answer", broken("COMMIT BLOCKED: no answer", true), "fail"],
		["not the gate", broken("error: MD012", true), "fail"],
		["never ran", { steps: {} }, "fail"],
	]);
});

describe("worker saves", () => {
	const save = (offloaded: unknown, phase = "review_graph_persist") => ({
		phase,
		metadata: { offloaded },
	});
	table(judgeGraphWorker, [
		["offloaded", { latency: [save(true)] }, "pass"],
		["one on the main thread", { latency: [save(true), save(false)] }, "fail"],
		["no save", { latency: [] }, "fail"],
		["another phase", { latency: [save(true, "x")] }, "fail"],
		["no offloaded field", { latency: [save(undefined)] }, "fail"],
		[
			"a row that is no save",
			{ latency: [save(true), save(undefined)] },
			"pass",
		],
	]);
	table(judgeSnapshotWorker, [
		[
			"the snapshot phase",
			{ latency: [save(true, "project_snapshot_persist")] },
			"pass",
		],
		["the graph phase only", { latency: [save(true)] }, "fail"],
	]);
});

describe("install and scanners", () => {
	table(judgeInstall, [
		["all there", { expectedTools: ["a"], installedTools: ["a"] }, "pass"],
		["one missing", { expectedTools: ["a"], installedTools: [] }, "fail"],
		["none expected", { expectedTools: [], installedTools: [] }, "fail"],
	]);
	const waited = (
		serverId: string,
		outcome: string,
		phase = "lsp_aux_wait_outcome",
	): SessionEvidence => ({
		latency: [{ phase, metadata: { outcomes: [{ serverId, outcome }] } }],
	});
	table(judgeScanner("opengrep"), [
		["answered", waited("opengrep", "answered"), "pass"],
		["waited out", waited("opengrep", "timeout"), "fail"],
		["only another scanner", waited("typos", "answered"), "fail"],
		["another phase", waited("opengrep", "answered", "x"), "fail"],
		["no rows", { latency: [] }, "fail"],
	]);
	it("gives each required scanner its own row in the edits session", () => {
		const rows = ROWS.filter(([id]) => id.startsWith("scanner-"));
		expect(rows.map(([id, session]) => [id, session])).toEqual([
			["scanner-opengrep", "edits"],
			["scanner-typos", "edits"],
		]);
		const only = waited("typos", "answered");
		expect(rows.map(([, , judge]) => judge(only).status)).toEqual([
			"fail",
			"pass",
		]);
	});
});

// Recurrence: #6794's final shape. Without Node a skipped linter must say so;
// what still does not is recorded exactly, so any other answer shows.
const RUNTIME = "a runtime it needs (such as Node.js or Java) is not installed";
const TS_SILENT =
	"no primary language server answered (it could not be started, or was still starting)";
const UNCONFIRMED = `Successfully wrote to index.ts⚠ JavaScript/TypeScript unconfirmed — ${TS_SILENT}`;
const BLIND = "\n\n⚠ BLIND WRITE — editing `x`";
const FILES: Array<[string, string]> = [
	["markdownlint", "doc.md"],
	["stylelint", "style.css"],
	["oxlint", "bad.ts"],
];
type Change = Partial<
	Record<"md" | "css" | "ts" | "graph" | "later", string>
> & {
	reason?: [runnerId: string, reason: string];
	noStep?: string;
	noRow?: string;
	notices?: string[];
};
const noNode = (change: Change = {}): SessionEvidence => {
	const steps: Record<string, ReturnType<typeof step>> = {
		md: step(
			change.md ?? "Successfully wrote to doc.md✓ Markdown clean · 25ms",
		),
		css: step(change.css ?? `stylelint: ${RUNTIME}`),
		ts: step(change.ts ?? "analysis unavailable"),
		graph: step(change.graph ?? `${UNCONFIRMED}${BLIND}`),
	};
	steps.md.later = JSON.stringify([change.later ?? "x"]);
	if (change.noStep) delete steps[change.noStep];
	return {
		steps,
		notices: change.notices ?? [`${NODE_GONE}: x`],
		latency: FILES.filter(([id]) => id !== change.noRow).map(([id, file]) =>
			runner(
				id,
				file,
				"skipped",
				0,
				change.reason?.[0] === id ? change.reason[1] : "runtime-missing",
			),
		),
	};
};

describe("without Node: what must hold", () => {
	table(judgeNoNodeFresh, [
		["all told", noNode(), "pass"],
		...["md", "css", "ts", "graph"].map((id): Case => [
			`no ${id} step`,
			noNode({ noStep: id }),
			"fail",
		]),
		...FILES.map(([id]): Case => [
			`no ${id} row`,
			noNode({ noRow: id }),
			"fail",
		]),
		[
			"another skip reason",
			noNode({ reason: ["oxlint", "not-installed"] }),
			"fail",
		],
		["stylelint not named", noNode({ css: "stylelint: x" }), "fail"],
		["user not told", noNode({ notices: [] }), "fail"],
		["told twice", noNode({ notices: [NODE_GONE, NODE_GONE] }), "fail"],
	]);
});

describe("namedTools", () => {
	it.each([
		["name: reason", `markdownlint: ${RUNTIME}`, ["markdownlint"]],
		["name (reason)", "oxlint (timed out)", ["oxlint"]],
		["bare name", "Stated: markdownlint, x", ["markdownlint"]],
		["name after a JSON line break", JSON.stringify("a\noxlint"), ["oxlint"]],
		["a longer word", "Run markdownlint-cli2 --fix", []],
		["still pending", "⏳ Pending runners (reported at turn end): oxlint", []],
	])("%s", (_name, text, want) => {
		expect(namedTools(text, ["markdownlint", "oxlint"])).toEqual(want);
	});
});

describe("known defects accept the recorded answer and no other", () => {
	table(judgeNoNodeInstalled, [
		["the false clean", noNode(), "known-defect"],
		["no clean claim", noNode({ md: "analysis unavailable" }), "fail"],
		[
			"clean and warned in the result",
			noNode({ md: "✓ Markdown clean · 2ms\n\nmarkdownlint: x" }),
			"fail",
		],
		[
			"clean, warned later",
			noNode({ later: "markdownlint (not installed)" }),
			"fail",
		],
		[
			"clean and a scanner silent",
			noNode({ md: "✓ Markdown clean · 2ms\n\ncoverage: typos silent" }),
			"fail",
		],
		["a session that is not right", noNode({ notices: [] }), "fail"],
	]);
	table(judgeNoNodeUnnamed, [
		["neither named", noNode(), "known-defect"],
		["markdownlint named", noNode({ later: "markdownlint: x" }), "fail"],
		["oxlint named", noNode({ ts: "oxlint (timed out)" }), "fail"],
	]);
	table(judgeNoNodeLanguageServer, [
		["Node not named", noNode(), "known-defect"],
		[
			"another graph answer",
			noNode({ graph: "⚠ JavaScript/TypeScript unconfirmed — x" }),
			"fail",
		],
		[
			"the graph says more",
			noNode({ graph: `${UNCONFIRMED} and more` }),
			"fail",
		],
		["ts names Node", noNode({ ts: "needs Node.js" }), "fail"],
		[
			"the graph names Node outside its answer",
			noNode({ graph: `${UNCONFIRMED}${BLIND} Node.js` }),
			"fail",
		],
	]);
});

/** A session that ran as it should. */
const settled: SessionEvidence = {
	execPath: "/x/pi/pi",
	bun: "1.4.4",
	turnsEnded: 2,
	failures: [],
	leftovers: [],
};
const warning = `warning notice: ${NODE_GONE}: x`;
const expectedNotices = [`warning notice: ${NODE_GONE}`];

describe("a session, whatever its rows say", () => {
	table(judgeSession, [
		["settled and quiet", settled, "pass"],
		["an error notice", { ...settled, failures: ["error notice: x"] }, "fail"],
		[
			"an extension error",
			{ ...settled, failures: ["extension_error: boom (turn_end)"] },
			"fail",
		],
		["an unexpected warning", { ...settled, failures: [warning] }, "fail"],
		[
			"the warning it expects",
			{ ...settled, failures: [warning], expectedNotices },
			"pass",
		],
		[
			"another failure beside the expected one",
			{
				...settled,
				failures: [warning, "error notice: x"],
				expectedNotices,
			},
			"fail",
		],
		["one turn unsettled", { ...settled, turnsEnded: 1 }, "fail"],
		["no turn count", { ...settled, turnsEnded: undefined }, "fail"],
		["an early exit", { ...settled, exitedEarly: "code 1" }, "fail"],
		["a Node host", { ...settled, execPath: "/usr/bin/node" }, "fail"],
		["a process left", { ...settled, leftovers: ["node"] }, "fail"],
		["no evidence", { error: "boom" }, "fail"],
		["an error beside good evidence", { ...settled, error: "boom" }, "fail"],
	]);
});

describe("judgeRun", () => {
	const rows: Row[] = [["a", "s", () => ({ status: "pass", detail: "" })]];
	const ok = { s: settled };

	it("is green only when every session gave evidence and ran as it should", () => {
		expect(judgeRun(ok, rows).code).toBe(0);
		expect(judgeRun({}, rows).code).toBe(1);
		const bad = judgeRun({ s: { ...settled, turnsEnded: 1 } }, rows);
		expect(bad.code).toBe(1);
		expect(bad.results.map((r) => r.id)).toEqual(["a", "session:s"]);
	});

	it("does not run a row's judge on a session that errored", () => {
		const { results } = judgeRun({ s: { error: "boom" } }, rows);
		expect(results[0].status).toBe("fail");
	});

	it("counts a skip as a failure unless it is declared", () => {
		const skipping: Row[] = [
			["a", "s", () => ({ status: "skip", detail: "" })],
		];
		expect(judgeRun(ok, skipping).code).toBe(1);
		expect(judgeRun(ok, skipping, { a: "no runner for it" }).code).toBe(0);
	});
});

describe("the pinned release", () => {
	it("is read from install-smoke.yml and refused without both values", () => {
		const workflow = fs.readFileSync(
			path.resolve(__dirname, "../../.github/workflows/install-smoke.yml"),
			"utf8",
		);
		expect(pinnedRelease(workflow).version).toMatch(/^\d+\.\d+\.\d+$/);
		expect(() =>
			pinnedRelease('env:\n  PI_STANDALONE_VERSION: "1.12.0"\n'),
		).toThrow(/PI_STANDALONE_SHA256/);
	});
});
