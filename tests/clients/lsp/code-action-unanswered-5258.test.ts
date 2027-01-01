// flake-shape: real-process-spawn — a server that dies or answers -32801 mid-codeAction is observed through a real JSON-RPC connection to a real child.
/**
 * #5258 (shape 10): `LSPClient.codeAction` answered `[]` for a request nobody
 * answered, so "could not ask" read as "no actions". The persistent re-verify
 * retires a carried warning whose lookup returns no action, so a server that
 * died or answered ContentModified mid-lookup retired a warning that was never
 * re-observed (the false clean this issue tracks).
 *
 * The contract now: an array (empty included, and a server's own `null`) is
 * the server's answer; `undefined` is no answer. These cases drive the real
 * client and, through the real LSPService and `runPersistentReverify`, the
 * verdict that retires a warning, against the shared fake server
 * (`FAKE_LSP_CODE_ACTION_REPLY`).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getServersForFileWithConfig } = vi.hoisted(() => ({
	getServersForFileWithConfig: vi.fn(),
}));

import { resetDegradationLedger } from "../../../clients/degradation-ledger.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import type { ActionableWarningsReport } from "../../../clients/actionable-warnings.js";
import { createLSPClient } from "../../../clients/lsp/client.js";
import { LSPService } from "../../../clients/lsp/index.js";
import { runPersistentReverify } from "../../../clients/persistent-reverify.js";
import { getLSPService, resetLSPService } from "../../../clients/lsp/index.js";
import { createLspNavigationTool } from "../../../tools/lsp-navigation.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { removeTempDirSync } from "../test-utils.js";

type Reply =
	| "default"
	| "null"
	| "exit"
	| "content-modified"
	| "malformed"
	| "per-diagnostic";

const row = (code: string, from: [number, number], to: [number, number]) => ({
	severity: 1,
	code,
	message: code,
	range: {
		start: { line: from[0], character: from[1] },
		end: { line: to[0], character: to[1] },
	},
});

const ROWS = [
	row("LEFT", [0, 0], [0, 5]),
	row("RIGHT", [0, 10], [0, 15]),
	row("NEXT", [0, 15], [0, 18]),
	row("ZERO", [1, 4], [1, 4]),
	row("MULTI", [2, 2], [4, 3]),
	row("LAST", [6, 0], [6, 4]),
];

describe("a codeAction nobody answered is not an empty list (#5258)", () => {
	let tmp: string;
	let service: LSPService;

	beforeEach(() => {
		_setServersForFileForTests(getServersForFileWithConfig);
		tmp = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-codeaction-5258-")),
		);
		resetDegradationLedger();
		service = new LSPService();
	});
	afterEach(async () => {
		_setServersForFileForTests(undefined);
		await service.shutdown();
		removeTempDirSync(tmp);
	});

	const env = (reply: Reply) => ({
		...process.env,
		FAKE_LSP_CODE_ACTION_REPLY: reply,
		// A warning the actionable-warnings lane carries, keyed `fake-rust:FAKE1001`.
		FAKE_LSP_DIAGNOSTIC_SEVERITY: "2",
		FAKE_LSP_DIAGNOSTIC_SOURCE: "fake-rust",
		FAKE_LSP_DIAGNOSTIC_MESSAGE: "unused",
	});

	function register(reply: Reply, extra: NodeJS.ProcessEnv = {}): string {
		const filePath = path.join(tmp, "main.fkr");
		fs.writeFileSync(filePath, "fn main() {}\n");
		const server = {
			id: "fake-rust",
			name: "fake-rust",
			extensions: [".fkr"],
			idleEviction: "resident",
			root: async () => tmp,
			spawn: async () => ({
				process: await spawnFakeLspServer({
					cwd: tmp,
					env: { ...env(reply), ...extra },
				}),
				source: "test",
			}),
		};
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(".fkr") ? [server] : [],
		);
		return filePath;
	}

	function carriedReport(filePath: string): ActionableWarningsReport {
		const stamp = new Date().toISOString();
		return {
			generatedAt: stamp,
			scope: "turn_delta",
			sessionId: "s1",
			turnIndex: 1,
			deltaOnly: true,
			includeLspCodeActions: false,
			files: [
				{
					filePath,
					displayPath: "main.fkr",
					origin: "deferred",
					generatedAt: stamp,
					warnings: [
						{
							id: "w1",
							filePath,
							displayPath: "main.fkr",
							line: 1,
							severity: "warning",
							tool: "fake-rust",
							source: "fake-rust",
							code: "FAKE1001",
							rule: "fake-rust:FAKE1001",
							message: "unused",
							actions: [],
							suppressed: false,
							origin: "lsp",
						},
					],
				},
			],
			summary: {
				warnings: 1,
				unsuppressed: 1,
				suppressed: 0,
				files: 1,
				actions: 0,
				autoFixEligible: 0,
			},
		};
	}

	async function reverify(reply: Reply) {
		const filePath = register(reply);
		const past = new Date(Date.now() - 60_000);
		fs.utimesSync(filePath, past, past);
		return runPersistentReverify({
			report: carriedReport(filePath),
			cwd: tmp,
			lspService: service as never,
			budgetMs: 10_000,
		});
	}

	async function clientAnswer(reply: Reply) {
		const file = path.join(tmp, "a.ts");
		fs.writeFileSync(file, "function greet() {}\n");
		fs.writeFileSync(path.join(tmp, "package.json"), "{}");
		const proc = await spawnFakeLspServer({ cwd: tmp, env: env(reply) });
		const client = await createLSPClient({
			serverId: "fake",
			process: proc,
			root: tmp,
		});
		try {
			await client.notify.open(file, "function greet() {}\n", "typescript");
			return await client.codeAction(file, 0, 0, 0, 5);
		} finally {
			await client.shutdown();
		}
	}

	// The control and the three unanswered shapes, at the wire.
	it("an answered list, or the server's own null, is an answer", async () => {
		expect((await clientAnswer("default"))?.map((a) => a.title)).toEqual([
			"Replace greeting",
		]);
		expect(await clientAnswer("null")).toEqual([]);
	}, 20_000);

	it("a server that exits mid-request is no answer, not an empty list", async () => {
		expect(await clientAnswer("exit")).toBeUndefined();
	}, 20_000);

	it("a ContentModified reply is no answer, not an empty list", async () => {
		expect(await clientAnswer("content-modified")).toBeUndefined();
	}, 20_000);

	it("a reply that is not a list is no answer, not an empty list", async () => {
		expect(await clientAnswer("malformed")).toBeUndefined();
	}, 20_000);

	it("a dead client is no answer, not an empty list", async () => {
		const file = path.join(tmp, "a.ts");
		fs.writeFileSync(file, "function greet() {}\n");
		const proc = await spawnFakeLspServer({ cwd: tmp, env: env("default") });
		const client = await createLSPClient({
			serverId: "fake",
			process: proc,
			root: tmp,
		});
		await client.shutdown();
		expect(await client.codeAction(file, 0, 0, 0, 5)).toBeUndefined();
	}, 20_000);

	// The verdict that retires a carried warning.
	it("the re-verify retires a warning whose lookup the server answered with no action", async () => {
		const result = await reverify("null");
		expect(result.outcomes.map((o) => o.outcome)).toEqual(["clean"]);
		expect(result.replacementFiles[0]?.warnings).toEqual([]);
	}, 30_000);

	async function expectKept(reply: Reply) {
		const result = await reverify(reply);
		expect(result.outcomes.map((o) => o.outcome)).toEqual(["unconfirmed"]);
		expect(result.replacementFiles[0]?.warnings).toHaveLength(1);
	}

	it("the re-verify keeps a carried warning when the server exits mid-lookup", async () => {
		await expectKept("exit");
	}, 30_000);

	it("the re-verify keeps a carried warning when the server answers ContentModified", async () => {
		await expectKept("content-modified");
	}, 30_000);

	// #6866: the context was every stored diagnostic of the file, so a server
	// that answers for each of them (as typescript-language-server does) put
	// other errors' quick fixes under each blocking error. LSP 3.18
	// CodeActionContext.diagnostics: the rows overlapping the asked range.
	it("sends only the diagnostics that overlap the asked range (#6866)", async () => {
		const filePath = register("per-diagnostic", {
			FAKE_LSP_PULL_DIAGNOSTIC_ITEMS: JSON.stringify(ROWS),
		});
		const content = "abcdefghijklmnopqrstuvwxyz\n".repeat(8);
		fs.writeFileSync(filePath, content);
		await service.touchFile(filePath, content, {
			diagnostics: "document",
			source: "test",
		});
		// Premise: the server really published every row before the lookups.
		expect(await service.getDiagnostics(filePath)).toHaveLength(ROWS.length);

		const cases: [string, [number, number, number, number], string[]][] = [
			["a row's own range", [0, 0, 0, 5], ["LEFT"]],
			["a neighbour that only touches", [0, 10, 0, 15], ["RIGHT"]],
			["a cursor inside a row", [0, 12, 0, 12], ["RIGHT"]],
			["a cursor at a row's start", [0, 0, 0, 0], ["LEFT"]],
			["a cursor at a row's end", [0, 5, 0, 5], ["LEFT"]],
			["a cursor between rows", [0, 7, 0, 7], []],
			["a zero-width row's own range", [1, 4, 1, 4], ["ZERO"]],
			["a range that ends at a zero-width row", [1, 0, 1, 4], ["ZERO"]],
			["a range around a zero-width row", [1, 0, 1, 9], ["ZERO"]],
			["a cursor inside a multi-line row", [3, 0, 3, 0], ["MULTI"]],
			["a multi-line range over two rows", [4, 0, 6, 2], ["MULTI", "LAST"]],
			[
				"a range that holds several rows",
				[0, 0, 0, 20],
				["LEFT", "RIGHT", "NEXT"],
			],
			["a line with no row", [7, 0, 7, 5], []],
		];
		const got: Record<string, string[] | undefined> = {};
		for (const [name, [line, character, endLine, endCharacter]] of cases) {
			const actions = await service.codeAction(
				filePath,
				line,
				character,
				endLine,
				endCharacter,
			);
			got[name] = actions?.map((a) => a.title);
		}
		expect(got).toEqual(
			Object.fromEntries(
				cases.map(([name, , codes]) => [
					name,
					codes.map((code) => "Fix " + code),
				]),
			),
		);
	});

	// #6866 r2: `lsp_navigation` filled a missing column with 1, so a line-only
	// codeAction on an indented error asked a cursor that touches nothing and
	// answered "no quick fixes" once the context was filtered by range.
	it("asks about whole lines when lsp_navigation gets no column (#6866)", async () => {
		const rows = [
			row("FIRST", [0, 4], [0, 8]),
			row("SECOND", [1, 4], [1, 8]),
			// after an astral character: inside the line only by UTF-16 length
			row("LAST", [1, 11], [1, 12]),
			row("OTHER", [2, 4], [2, 8]),
		];
		const filePath = register("per-diagnostic", {
			FAKE_LSP_PULL_DIAGNOSTIC_ITEMS: JSON.stringify(rows),
		});
		const content = "    indented\r\n    next \u{1F600}x\r\n    last\r\n";
		fs.writeFileSync(filePath, content);
		await getLSPService().touchFile(filePath, content, {
			diagnostics: "document",
			source: "test",
		});
		expect(await getLSPService().getDiagnostics(filePath)).toHaveLength(
			rows.length,
		);
		const tool = createLspNavigationTool((flag) => flag === "lens-lsp");
		const cases: [string, Record<string, unknown>, string[]][] = [
			["a line", { line: 1 }, ["FIRST"]],
			["a line, UTF-16 end", { line: 2 }, ["SECOND", "LAST"]],
			["two lines", { line: 1, endLine: 2 }, ["FIRST", "SECOND", "LAST"]],
			["no line or column", {}, ["FIRST"]],
			["an explicit column", { line: 1, character: 1 }, []],
			["an end column", { line: 1, endCharacter: 3 }, []],
			["a symbol", { line: 2, symbol: "next" }, ["SECOND"]],
			["a symbol not on the line", { line: 2, symbol: "absent" }, ["SECOND"]],
			["a line past the end", { line: 99 }, []],
		];
		const got: Record<string, string[]> = {};
		for (const [name, params] of cases) {
			const result = await tool.execute(
				name,
				{ operation: "codeAction", path: filePath, ...params },
				new AbortController().signal,
				null,
				{ cwd: tmp },
			);
			expect(result.isError).toBeUndefined();
			if (name === "a line") {
				// the note on the resolved column must not still say "column 1"
				expect(JSON.stringify(result.details)).toContain("whole lines");
			}
			got[name] = [
				...new Set(String(result.content[0]?.text).match(/Fix [A-Z]+/g)),
			];
		}
		resetLSPService();
		expect(got).toEqual(
			Object.fromEntries(
				cases.map(([name, , codes]) => [
					name,
					codes.map((code) => "Fix " + code),
				]),
			),
		);
	});
});
