/**
 * The judging half of the standalone-pi smoke (refs #6475). Recurrence: #6794,
 * where a green run on a Node-hosted pi said nothing about the standalone one.
 * A judge that passes on the wrong evidence would repeat that silently.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	isStandaloneHost,
	judgeBadCommit,
	judgeCleanCommit,
	judgeGraphWorker,
	judgeInstall,
	judgeMarkdown,
	judgeNoNodeFresh,
	judgeNoNodeInstalled,
	judgeRun,
	judgeTypeScript,
	type Row,
	type SessionEvidence,
} from "../../scripts/lib/standalone-pi-rows.mjs";
import { pinnedRelease } from "../../scripts/standalone-pi-smoke.mjs";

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
	it("accepts pi with Bun inside and refuses a Node or Bun host", () => {
		expect(isStandaloneHost({ execPath: "/x/pi/pi", bun: "1.4.4" })).toBe(true);
		expect(isStandaloneHost({ execPath: "/usr/bin/node" })).toBe(false);
		expect(isStandaloneHost({ execPath: "/usr/bin/bun", bun: "1.4.4" })).toBe(
			false,
		);
		expect(isStandaloneHost({})).toBe(false);
		expect(isStandaloneHost({ bun: "1.4.4" })).toBe(false);
	});
});

describe("the rows", () => {
	const md = (
		status: string,
		count: number,
		text: string,
	): SessionEvidence => ({
		steps: { md: step(text) },
		latency: [runner("markdownlint", "doc.md", status, count)],
	});

	it("needs both the runner's finding and the rule on the agent's screen", () => {
		expect(judgeMarkdown(md("succeeded", 2, "[MD012] x")).status).toBe("pass");
		expect(judgeMarkdown(md("failed", 0, "[MD012] x")).status).toBe("fail");
		expect(judgeMarkdown(md("succeeded", 2, "wrote doc.md")).status).toBe(
			"fail",
		);
	});

	it("reads a type error from the fallback server as a failure", () => {
		const evidence = (extra: Array<Record<string, unknown>>) => ({
			steps: { ts: step("Type 'string' is not assignable to type 'number'.") },
			latency: [
				{
					phase: "lsp_server_spawned",
					metadata: { serverId: "typescript", launchVariant: "native-ts7" },
				},
				...extra,
			],
		});
		expect(judgeTypeScript(evidence([])).status).toBe("pass");
		expect(
			judgeTypeScript(
				evidence([
					{
						phase: "degradation_ledger",
						metadata: { subject: "typescript-native-alias:g1:/p" },
					},
				]),
			).status,
		).toBe("fail");
		expect(
			judgeTypeScript({ ...evidence([]), steps: { ts: step("wrote") } }).status,
		).toBe("fail");
		expect(judgeTypeScript({ ...evidence([]), latency: [] }).status).toBe(
			"fail",
		);
	});

	it("tells a refusal for the lint error from a refusal for no answer", () => {
		const commit = (text: string, isError: boolean) => ({
			steps: {
				commitClean: step(text, isError),
				commitBroken: step(text, isError),
			},
		});
		const blocked = commit("COMMIT BLOCKED: L3 [MD012/x]", true);
		const unknown = commit("COMMIT BLOCKED: markdownlint gave no answer", true);
		expect(judgeBadCommit(blocked).status).toBe("pass");
		expect(judgeBadCommit(unknown).status).toBe("fail");
		expect(judgeBadCommit(commit("done", false)).status).toBe("fail");
		expect(judgeBadCommit(commit("COMMIT BLOCKED: MD012", false)).status).toBe(
			"fail",
		);
		expect(judgeCleanCommit(unknown).status).toBe("fail");
		expect(judgeCleanCommit(commit("done", false)).status).toBe("pass");
	});

	it("reds a save on the main thread and a session with no save", () => {
		const save = (offloaded: boolean) => ({
			phase: "review_graph_persist",
			metadata: { offloaded },
		});
		expect(judgeGraphWorker({ latency: [save(true)] }).status).toBe("pass");
		expect(
			judgeGraphWorker({ latency: [save(true), save(false)] }).status,
		).toBe("fail");
		expect(judgeGraphWorker({ latency: [] }).status).toBe("fail");
	});

	it("needs every managed tool npm was asked for", () => {
		const install = (installedTools: string[]) =>
			judgeInstall({ expectedTools: ["stylelint"], installedTools }).status;
		expect(install(["stylelint"])).toBe("pass");
		expect(install([])).toBe("fail");
	});

	it("turns a known-defect row red once Node is named", () => {
		const files = (text: string): SessionEvidence => ({
			steps: {
				md: step(text),
				css: step(`${text} stylelint: not installed`),
				ts: step(text),
			},
			latency: [
				runner("markdownlint", "doc.md", "skipped", 0, "not-installed"),
			],
		});
		expect(judgeNoNodeFresh(files("wrote")).status).toBe("known-defect");
		expect(judgeNoNodeInstalled(files("✓ Markdown clean")).status).toBe(
			"known-defect",
		);
		expect(judgeNoNodeFresh(files("no Node.js found")).detail).toContain(
			"required row",
		);
		expect(judgeNoNodeInstalled(files("something else")).status).toBe("fail");
		expect(judgeNoNodeFresh(files("markdownlint did not run")).status).toBe(
			"fail",
		);
	});
});

describe("judgeRun", () => {
	const rows: Row[] = [["a", "s", () => ({ status: "pass", detail: "" })]];
	const ok = { s: { leftovers: [] } };

	it("is green only when every session gave evidence", () => {
		expect(judgeRun(ok, rows).code).toBe(0);
		expect(judgeRun({}, rows).code).toBe(1);
		expect(judgeRun({ s: { error: "boom" } }, rows).code).toBe(1);
		expect(judgeRun({ s: { leftovers: ["node"] } }, rows).code).toBe(1);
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
