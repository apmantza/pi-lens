// flake-shape: raw-timer-wait — the census polls the real MCP child's background review-graph build before classifying the project_report JSON cell
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// #3567: load the extension graph once at collection, outside any budget.
// The fork's first load measured 6.6 s of the `beforeAll` below's 7.2 s
// (0.85 s in plain node; the rest is Vitest transforming each module the
// first time), and it scales with CPU contention, so it timed that hook out
// at Vitest's 10 s default on a loaded host. The hook still evaluates its own
// copy after `chdir`, because module state captured at evaluation differs by
// cwd; re-evaluating an already-transformed graph costs about 0.2 s.
import "../../index.js";
import { TOOL_REGISTRY } from "../../clients/tool-config.js";
import { WARN_ONLY_STALE_TOOLS } from "../../mcp/build-staleness.js";
import {
	MAX_RESULT_BYTES,
	stripContractFooter,
} from "../../tools/render-compact.js";
import { McpHarness } from "../mcp/harness.js";
import { scaledTestTimeout } from "../support/test-timeout-scale.js";
import { removeTempDirSync } from "../clients/test-utils.js";
import { bindSession, retireBoundSessions } from "../support/bound-sessions.js";
import { createPiMock, makeCtx } from "../support/pi-mock.js";

// #4151: parity must not race two independent cold ast-grep starts against
// the product's 1800 ms strategy budget; this test is about rendered results.

type ToolResult = {
	content?: { type: string; text?: string }[];
	isError?: boolean;
};

// The Windows lane declares PI_LENS_TEST_TIMEOUT_SCALE=3 for exactly this: the
// sweep took 25.6-26.9 s there (and passed or timed out at 30 s from run to
// run), against ~3 s on Linux (#4019).
const SWEEP_TIMEOUT_MS = scaledTestTimeout(30_000);

const EXACT_PARITY_TOOLS = new Set([
	"ast_grep_search",
	"ast_grep_replace",
	"lsp_navigation",
	"lens_diagnostics",
	"module_report",
]);

describe("result contract across registered tool surfaces", () => {
	let cwd: string;
	const originalCwd = process.cwd();
	let mcp: McpHarness;
	let pi: ReturnType<typeof createPiMock>;
	// Env both MCP children run with (the registry tools' LSP waits). The census
	// child needs the same waits as the shared one.
	let mcpEnv: Record<string, string>;

	beforeAll(async () => {
		// #4019: canonicalize the fixture cwd. `os.tmpdir()` is a symlink on macOS
		// (`/tmp` -> `/private/tmp`), and the two surfaces resolve the same directory
		// through different spellings: the pi surface joins the `ctx.cwd` STRING, while
		// the MCP child's OS cwd (and the pi extension's own `getProjectRoot()`) is the
		// realpath. `toProjectRelativePath` cannot relativize across that mismatch on
		// POSIX today (its canonical rescue is win32-only), so pi rendered the file
		// absolute while MCP rendered it relative. Realpath makes both surfaces observe
		// one spelling; this is a fixture artifact, and the parity assertion is kept.
		cwd = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-result-contract-")),
		);
		const fixtureRoot = path.resolve("tests/fixtures");
		fs.copyFileSync(
			path.join(fixtureRoot, "tool-smoke/ast-grep-baseline/bad.ts"),
			path.join(cwd, "bad.ts"),
		);
		fs.writeFileSync(
			path.join(cwd, "fixture.ts"),
			"export const fixture = 1;\nfunction enclosing() { return fixture; }\n",
		);
		// Oversized fixture (refs #2852 N3): one huge symbol whose read_symbol
		// body exceeds MAX_RESULT_BYTES, so the pi surface's only byte bound —
		// the one inside finalizeToolResult — has to engage.
		const bigLines = [
			"// Oversized fixture: the symbol body below must exceed MAX_RESULT_BYTES.",
			"export function bigSymbol(): string[] {",
			"\tconst acc: string[] = [];",
		];
		for (let i = 0; i < 1500; i++) {
			bigLines.push(`\tacc.push("line-${i}-${"x".repeat(80)}");`);
		}
		bigLines.push("\treturn acc;", "}");
		fs.writeFileSync(path.join(cwd, "big.ts"), `${bigLines.join("\n")}\n`);
		process.chdir(cwd);
		const parityWaitMs = String(scaledTestTimeout(10_000));
		mcpEnv = {
			PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS: parityWaitMs,
			PI_LENS_AUX_GRACE_MS: parityWaitMs,
		};
		vi.stubEnv("PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS", parityWaitMs);
		vi.stubEnv("PI_LENS_AUX_GRACE_MS", parityWaitMs);
		pi = createPiMock();
		vi.resetModules();
		const { default: extension } = await import("../../index.js");
		extension(pi.asExtensionAPI());
		mcp = new McpHarness({ cwd, env: mcpEnv });
		await mcp.request(1, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "result-contract", version: "0" },
		});
	});

	afterAll(async () => {
		// #5146: the registered tools spawned an `ast-grep lsp` child; no
		// `session_start` ran, so the shared teardown has no session to end, and
		// the extension's own shutdown resets the LSP fleet the tools started.
		await pi.emit("session_shutdown", { reason: "quit" }, makeCtx({ cwd }));
		retireBoundSessions();
		mcp?.dispose();
		process.chdir(originalCwd);
		// `dispose()` signals the MCP child but does not wait for it to exit; on
		// Windows its cwd handle on this directory outlives the call and a bare
		// `rmSync` threw EBUSY (#4019). The shared helper retries while it drains.
		removeTempDirSync(cwd);
		vi.unstubAllEnvs();
	});

	// Whole-roster sweep: drives every paired registry tool through a real pi
	// call AND a real MCP child (#2800 item 5). Under CI load it crossed
	// vitest's 5 s default twice on #2852 r6 (run 34442664966, both
	// attempts); the budget mirrors the other whole-tree sweeps (#2857).
	it(
		"keeps every paired registry tool's real rendered text identical",
		async () => {
			const fixtures: Record<string, Record<string, unknown>> = {
				ast_grep_search: {
					pattern: "$A.sort()",
					lang: "typescript",
					paths: ["bad.ts"],
				},
				ast_grep_replace: {
					pattern: "$A.sort()",
					rewrite: "$A.sort((a, b) => a - b)",
					lang: "typescript",
					paths: ["bad.ts"],
					apply: false,
				},
				lsp_navigation: { operation: "documentSymbol", path: "fixture.ts" },
				lens_diagnostics: { source: "lsp", scope: "paths", paths: ["bad.ts"] },
				symbol_search: { query: "fixture", paths: ["fixture.ts"] },
				module_report: { path: "fixture.ts" },
				project_report: { limit: 1 },
				read_symbol: {
					path: path.join(cwd, "fixture.ts"),
					symbol: "enclosing",
				},
				read_enclosing: { path: path.join(cwd, "fixture.ts"), line: 2 },
				effective_config: { path: "fixture.ts" },
			};

			// #3749: the MCP dispatcher reports any argument key a tool's schema does
			// not declare, and that report leads the result text. Send each MCP tool
			// only the keys it advertises, so the parity comparison below stays a
			// comparison of the two surfaces' renderings.
			const advertised = (
				(await mcp.request(99, "tools/list", {})).result as {
					tools: {
						name: string;
						inputSchema: { properties?: Record<string, unknown> };
					}[];
				}
			).tools;
			for (const entry of TOOL_REGISTRY) {
				if (!entry.piName || !entry.mcpName) continue;
				const args = fixtures[entry.name];
				expect(args, `${entry.name}: missing real fixture`).toBeDefined();
				const piTool = pi.getTool(entry.piName) as {
					execute?: (...args: unknown[]) => Promise<ToolResult>;
				};
				expect(
					piTool?.execute,
					`missing pi handler for ${entry.name}`,
				).toBeTypeOf("function");
				const piResult = await piTool.execute?.(
					"governance",
					args,
					new AbortController().signal,
					undefined,
					{ cwd },
				);
				const mcpResult = await mcp.request(
					100 + entry.name.length,
					"tools/call",
					{
						name: entry.mcpName,
						arguments: Object.fromEntries(
							Object.entries({
								...args,
								...(args.path ? { file: args.path } : {}),
							}).filter(([key]) =>
								Object.hasOwn(
									advertised.find((tool) => tool.name === entry.mcpName)
										?.inputSchema.properties ?? {},
									key,
								),
							),
						),
					},
				);
				const mcpText = (mcpResult.result as ToolResult).content?.[0]?.text;
				const piText = piResult?.content?.[0]?.text;
				if (EXACT_PARITY_TOOLS.has(entry.name)) {
					// #5150 R2: the old project_report-only `"when"` normalization went
					// with its JSON default, and project_report is not an
					// EXACT_PARITY_TOOLS member. Its text parity is pinned by
					// tests/mcp/project-report-text-parity.smoke.test.ts instead.
					// #6680: the auxiliary inspect line names the host's own
					// diagnostics tool (`lens_diagnostics` on pi,
					// `pilens_diagnostics` on MCP, via `resolveLensToolName`) —
					// the one sanctioned surface difference (#2535: MCP text must
					// never name the pi-only callable). Normalize exactly that
					// name, and the footer `bytes=` figure its length shifts,
					// before the complete-text comparison; the pin right below
					// keeps the normalization from masking a wrong-surface name.
					const piName = entry.piName ?? "";
					const mcpName = entry.mcpName ?? "";
					const mcpSurfaceText = mcpText ?? "";
					if (
						piName.length > 0 &&
						mcpName.length > 0 &&
						(piName as string) !== (mcpName as string)
					) {
						const occurrences = mcpSurfaceText.split(mcpName).length - 1;
						const delta = occurrences * (mcpName.length - piName.length);
						const normalizedMcpText = mcpSurfaceText
							.replaceAll(mcpName, piName)
							.replace(
								/bytes=(\d+)/,
								(_match, figure: string) => `bytes=${Number(figure) - delta}`,
							);
						expect(
							normalizedMcpText,
							`${entry.name}: complete rendered text`,
						).toBe(piText ?? "");
						if ((piText ?? "").includes(`run ${piName} with`)) {
							expect(
								mcpSurfaceText,
								`${entry.name}: MCP text names its own callable tool`,
							).toContain(`run ${mcpName} with`);
							expect(
								piText ?? "",
								`${entry.name}: pi text names its own callable tool`,
							).toContain(`run ${piName} with`);
						}
					} else {
						expect(
							mcpSurfaceText,
							`${entry.name}: complete rendered text`,
						).toBe(piText ?? "");
					}
				}
				const mcpResultValue = mcpResult.result as ToolResult;
				expect(mcpText, `${entry.name}: MCP result`).toMatch(
					/result (?:ok|error)\n(?:diag severity=.*\n)?usage tokens=\d+ elapsed-ms=\d+ bytes=\d+ truncated=(?:true|false)$/,
				);
				expect(
					mcpText?.includes("result error"),
					`${entry.name}: MCP verdict matches isError`,
				).toBe(mcpResultValue.isError === true);
				expect(mcpText, `${entry.name}: MCP usage`).toMatch(
					/usage tokens=\d+ elapsed-ms=\d+ bytes=\d+ truncated=(?:true|false)/,
				);
				expect(piText, `${entry.name}: pi result`).toMatch(
					/result (?:ok|error)\n(?:diag severity=.*\n)?usage tokens=\d+ elapsed-ms=\d+ bytes=\d+ truncated=(?:true|false)$/,
				);
				expect(
					piText?.includes("result error"),
					`${entry.name}: pi verdict matches isError`,
				).toBe(piResult?.isError === true);
				expect(piText, `${entry.name}: pi usage`).toMatch(
					/usage tokens=\d+ elapsed-ms=\d+ bytes=\d+ truncated=(?:true|false)/,
				);
			}
		},
		SWEEP_TIMEOUT_MS,
	);

	it("covers every pi-only registry tool through pi and proves MCP absence", async () => {
		const piOnlyFixtures: Record<string, Record<string, unknown>> = {
			ast_grep_outline: { paths: ["fixture.ts"], lang: "typescript" },
			ast_grep_dump: {
				source: "function fixture() { return 1; }",
				lang: "typescript",
			},
			lens_diagnostic_mark: {
				filePath: "bad.ts",
				line: 4,
				message: "a real fixture disposition",
				disposition: "defer",
			},
			pi_lens_activate_tools: { tools: ["ast_grep_outline"] },
		};
		const listed = (await mcp.request(2, "tools/list", {})).result as {
			tools?: { name?: string }[];
		};
		const mcpNames = new Set(listed.tools?.map((tool) => tool.name));
		for (const entry of TOOL_REGISTRY) {
			if (!entry.piName || entry.mcpName) continue;
			const args = piOnlyFixtures[entry.name];
			expect(
				args,
				`${entry.name}: untested pi-only registry row`,
			).toBeDefined();
			expect(
				mcpNames.has(`pilens_${entry.name}`),
				`${entry.name}: MCP side is absent`,
			).toBe(false);
			const piTool = pi.getTool(entry.piName) as {
				execute?: (...args: unknown[]) => Promise<ToolResult>;
			};
			expect(piTool?.execute, `${entry.name}: missing pi handler`).toBeTypeOf(
				"function",
			);
			const result = await piTool.execute?.(
				"governance",
				args,
				new AbortController().signal,
				undefined,
				{ cwd },
			);
			const text = result?.content?.[0]?.text;
			expect(text, `${entry.name}: pi rendering`).toMatch(
				/result (?:ok|error)\n(?:diag severity=.*\n)?usage tokens=\d+ elapsed-ms=\d+ bytes=\d+ truncated=(?:true|false)$/,
			);
			expect(
				text?.includes("result error"),
				`${entry.name}: pi verdict matches isError`,
			).toBe(result?.isError === true);
		}
		// An erroring pi-only call exercises that verdict⟺isError pin in the
		// failing direction: every registry fixture above succeeds, so a
		// hard-coded `result ok` footer would pass the loop unchecked.
		const markTool = pi.getTool("lens_diagnostic_mark") as {
			execute?: (...args: unknown[]) => Promise<ToolResult>;
		};
		const badMark = await markTool.execute?.(
			"governance",
			{
				filePath: "bad.ts",
				line: 4,
				message: "a real fixture disposition",
				disposition: "not-a-disposition",
			},
			new AbortController().signal,
			undefined,
			{ cwd },
		);
		expect(badMark?.isError, "invalid disposition errors").toBe(true);
		expect(badMark?.content?.[0]?.text ?? "").toContain("result error");
	});

	it("bounds an oversized pi result through the real index.ts wrapper", async () => {
		// N3 (refs #2852): the byte bound inside finalizeToolResult is the pi
		// surface's only bound. Drive the real index.ts registration wrapper
		// (createPiMock + extension factory above) with a >MAX_RESULT_BYTES
		// read_symbol body and assert the delivered text is bounded — dropping
		// boundToolResultText from finalizeToolResult reds here.
		const piTool = pi.getTool("read_symbol") as {
			execute?: (...args: unknown[]) => Promise<ToolResult>;
		};
		expect(piTool?.execute).toBeTypeOf("function");
		const result = await piTool.execute?.(
			"governance",
			{ path: path.join(cwd, "big.ts"), symbol: "bigSymbol" },
			new AbortController().signal,
			undefined,
			{ cwd },
		);
		const text = result?.content?.[0]?.text ?? "";
		expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
			MAX_RESULT_BYTES,
		);
		expect(text).toContain("characters omitted");
		// Item 7 (refs #2800): the footer reports the delivered payload, and the
		// bound reserves the footer's own size, so footer included the text stays
		// inside the budget. Dropping the reserve reds the byteLength assert;
		// reporting pre-bound bytes reds the bytes= assert below.
		const delivered = Number(text.match(/bytes=(\d+)/)?.[1]);
		expect(Number.isFinite(delivered), "bytes= present").toBe(true);
		expect(delivered).toBeLessThanOrEqual(MAX_RESULT_BYTES);
		expect(text).toMatch(/truncated=true$/);
	});

	it("stamps exact delivered bytes on a normal result through both surfaces", async () => {
		// Item 7 (refs #2800): bytes= is the UTF-8 byte count of the delivered
		// payload text (the footer excluded), measured here independently from
		// the rendered text on both real surfaces.
		const args = { path: path.join(cwd, "fixture.ts"), symbol: "enclosing" };
		const readByteFigures = (text: string | undefined) => {
			const match = text?.match(
				/\n\nresult ok\nusage tokens=\d+ elapsed-ms=\d+ bytes=(\d+) truncated=(true|false)$/,
			);
			expect(match, "footer with bytes=/truncated=").not.toBeNull();
			const payload = text?.slice(0, text.indexOf("\n\nresult ok")) as string;
			return {
				bytes: Number(match?.[1]),
				truncated: match?.[2],
				measured: Buffer.byteLength(payload, "utf8"),
			};
		};
		const piTool = pi.getTool("read_symbol") as {
			execute?: (...args: unknown[]) => Promise<ToolResult>;
		};
		const piResult = await piTool.execute?.(
			"governance",
			args,
			new AbortController().signal,
			undefined,
			{ cwd },
		);
		const piFigures = readByteFigures(piResult?.content?.[0]?.text);
		expect(piFigures.truncated).toBe("false");
		expect(piFigures.bytes).toBe(piFigures.measured);
		const mcpResult = await mcp.request(150, "tools/call", {
			name: "pilens_read_symbol",
			arguments: args,
		});
		const mcpFigures = readByteFigures(
			(mcpResult.result as ToolResult).content?.[0]?.text,
		);
		expect(mcpFigures.truncated).toBe("false");
		expect(mcpFigures.bytes).toBe(mcpFigures.measured);
	});

	it("sums the turn's tool calls onto the real cache_usage row (refs #2800 item 7)", async () => {
		// Real sinks: no cache-observability mock. Two normal calls plus one
		// oversized call close a turn; the emitted message_end writes the real
		// `cache_usage` latency row whose toolResultBytes must equal the sum of
		// the delivered footers' bytes= figures, and whose toolResultsTruncated
		// must count the oversized call. Dropping the wrapper aggregation reds
		// both asserts with 0.
		const { flushLatencyLog, getLatencyLogPath } =
			await import("../../clients/latency-logger.js");
		const sessionId = `row-bytes-${Date.now().toString(36)}`;
		// #4965: the row's figures live on the session's scope, which production
		// begins and binds at session_start. This session id was never started,
		// so begin its scope the way session_start does (a delivery for an unbound
		// session is dropped and counted, not held with no owner).
		bindSession(sessionId);
		const ctx = {
			cwd,
			sessionManager: { getSessionId: () => sessionId },
		};
		const readSymbol = pi.getTool("read_symbol") as {
			execute?: (...args: unknown[]) => Promise<ToolResult>;
		};
		const executed = [
			await readSymbol.execute?.(
				"row-1",
				{ path: path.join(cwd, "fixture.ts"), symbol: "enclosing" },
				new AbortController().signal,
				undefined,
				ctx,
			),
			await readSymbol.execute?.(
				"row-2",
				{ path: path.join(cwd, "fixture.ts"), symbol: "enclosing" },
				new AbortController().signal,
				undefined,
				ctx,
			),
			await readSymbol.execute?.(
				"row-3",
				{ path: path.join(cwd, "big.ts"), symbol: "bigSymbol" },
				new AbortController().signal,
				undefined,
				ctx,
			),
		];
		const figures = executed.map((result) => {
			const text = result?.content?.[0]?.text ?? "";
			return {
				bytes: Number(text.match(/bytes=(\d+)/)?.[1]),
				truncated: text.endsWith("truncated=true"),
			};
		});
		for (const figure of figures) {
			expect(Number.isFinite(figure.bytes), "footer bytes= present").toBe(true);
		}
		// #1742's sanctioned opt-out: the row must be read from the REAL sink,
		// so test mode is scoped off for exactly this write/read window.
		const previousTestMode = process.env.PI_LENS_TEST_MODE;
		process.env.PI_LENS_TEST_MODE = "0";
		try {
			await pi.emit(
				"message_end",
				{
					message: {
						role: "assistant",
						provider: "p",
						model: "m",
						usage: { input: 1, output: 1, cacheRead: 1, cacheWrite: 0 },
					},
				},
				ctx,
			);
			await flushLatencyLog();
		} finally {
			if (previousTestMode === undefined) {
				delete process.env.PI_LENS_TEST_MODE;
			} else {
				process.env.PI_LENS_TEST_MODE = previousTestMode;
			}
		}
		const rows = fs
			.readFileSync(getLatencyLogPath(), "utf8")
			.split("\n")
			.filter(Boolean)
			.map(
				(line) =>
					JSON.parse(line) as {
						phase?: string;
						metadata?: Record<string, unknown>;
					},
			)
			.filter(
				(entry) =>
					entry.phase === "cache_usage" &&
					entry.metadata?.sessionId === sessionId,
			);
		expect(rows, "one cache_usage row for the session").toHaveLength(1);
		const metadata = rows[0].metadata as Record<string, unknown>;
		expect(metadata.toolResultBytes).toBe(
			figures.reduce((sum, figure) => sum + figure.bytes, 0),
		);
		expect(metadata.toolResultsTruncated).toBe(
			figures.filter((figure) => figure.truncated).length,
		);
	});

	// #5159 D5: the warn-only stale tools' cell shapes, derived from the real set.
	// A tool that starts returning a JSON document must be admitted here on
	// purpose; the JSON-capable population is pinned and may not grow silently.
	describe("warn-only stale tool cell census (#5159)", () => {
		type CellShape = "text" | "json" | "envelope";

		// `cwd` is assigned by the outer `beforeAll`; build the rows there, since
		// the read_symbol/read_enclosing rows need an absolute path.
		let CENSUS: ReadonlyArray<{
			mcpName: string;
			args: Record<string, unknown>;
			shape: CellShape;
		}>;

		// #5159: this census NEEDS a warm review graph (the `pilens_project_report
		// view:"json"` row must not race the child's background build, Greptile
		// P1), but warming the SHARED `mcp` child leaves the parity case comparing
		// a warm MCP render against the cold in-process pi render: pi's
		// `module_report` is a read-only consumer that never builds a graph, and
		// the two surfaces do not share a data dir (the harness isolates the
		// child's `PILENS_DATA_DIR`). Under shuffle this census can run before the
		// parity case, so the census owns its own child and the shared one stays
		// cold in every order. Its own workspace root too: the MCP warm
		// side-channel's socket is derived from the child's cwd
		// (`ipcPathForCwd`), so two servers on one workspace would unlink each
		// other's endpoint.
		let censusMcp: McpHarness;
		let censusCwd: string;

		beforeAll(async () => {
			censusCwd = fs.realpathSync(
				fs.mkdtempSync(
					path.join(os.tmpdir(), "pi-lens-result-contract-census-"),
				),
			);
			for (const name of ["bad.ts", "fixture.ts"]) {
				fs.copyFileSync(path.join(cwd, name), path.join(censusCwd, name));
			}
			censusMcp = new McpHarness({ cwd: censusCwd, env: mcpEnv });
			await censusMcp.request(1, "initialize", {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "result-contract-census", version: "0" },
			});
			CENSUS = [
				{
					mcpName: "pilens_module_report",
					args: { path: "fixture.ts" },
					shape: "text",
				},
				{
					mcpName: "pilens_module_report",
					args: { path: "fixture.ts", view: "full-json" },
					shape: "json",
				},
				{ mcpName: "pilens_project_report", args: { limit: 1 }, shape: "text" },
				{
					mcpName: "pilens_project_report",
					args: { limit: 1, view: "json" },
					shape: "json",
				},
				{
					mcpName: "pilens_symbol_search",
					args: { query: "fixture", paths: ["fixture.ts"] },
					shape: "text",
				},
				{ mcpName: "pilens_project_scan", args: {}, shape: "text" },
				{ mcpName: "pilens_health", args: {}, shape: "text" },
				{ mcpName: "pilens_latency", args: { limit: 1 }, shape: "text" },
				{ mcpName: "pilens_session_start", args: {}, shape: "text" },
				{ mcpName: "pilens_turn_end", args: {}, shape: "text" },
				{
					mcpName: "pilens_ast_grep_search",
					args: { pattern: "$A.sort()", lang: "typescript", paths: ["bad.ts"] },
					shape: "text",
				},
				{
					mcpName: "pilens_ast_grep_replace",
					args: {
						pattern: "$A.sort()",
						rewrite: "$A.sort((a, b) => a - b)",
						lang: "typescript",
						paths: ["bad.ts"],
						apply: false,
					},
					shape: "text",
				},
				// #5224: text by default; the #261 envelope under view:"json".
				{
					mcpName: "pilens_lsp_navigation",
					args: { operation: "documentSymbol", path: "fixture.ts" },
					shape: "text",
				},
				{
					mcpName: "pilens_lsp_navigation",
					args: {
						operation: "documentSymbol",
						path: "fixture.ts",
						view: "json",
					},
					shape: "envelope",
				},
				{
					mcpName: "pilens_read_symbol",
					args: {
						path: path.join(censusCwd, "fixture.ts"),
						symbol: "enclosing",
					},
					shape: "text",
				},
				{
					mcpName: "pilens_read_enclosing",
					args: { path: path.join(censusCwd, "fixture.ts"), line: 2 },
					shape: "text",
				},
				{
					mcpName: "pilens_effective_config",
					args: { path: "fixture.ts" },
					shape: "text",
				},
			];
			// The first `pilens_project_report` call starts THIS child's background
			// review-graph build and reports unavailable; the `view:"json"` census
			// row must not race it (Greptile P1). Poll the real tool until it
			// serves: the build is the contention model, the deadline is real.
			const until = Date.now() + scaledTestTimeout(30_000);
			let warm = false;
			let pollId = 900;
			while (!warm && Date.now() < until) {
				const res = await censusMcp.request(pollId++, "tools/call", {
					name: "pilens_project_report",
					arguments: { limit: 1, view: "json" },
				});
				const result = res.result as ToolResult;
				if (!result.isError) {
					try {
						const doc = JSON.parse(
							stripContractFooter(result.content?.[0]?.text ?? ""),
						) as { available?: boolean };
						warm = doc.available === true;
					} catch {
						// keep polling
					}
				}
				if (!warm) await new Promise((resolve) => setTimeout(resolve, 500));
			}
			expect(warm, "project_report graph warmed before the census").toBe(true);
		}, scaledTestTimeout(40_000));

		afterAll(() => {
			censusMcp?.dispose();
			removeTempDirSync(censusCwd);
		});

		/** Classify a delivered MCP cell from its block 0, post owner footer strip. */
		function classifyCell(result: ToolResult): CellShape {
			const blocks = (result.content ?? [])
				.filter((block) => block.type === "text")
				.map((block) => block.text ?? "");
			if (blocks.length === 0) return "text";
			let parsed: unknown;
			try {
				parsed = JSON.parse(stripContractFooter(blocks[0]));
			} catch {
				return "text";
			}
			if (
				typeof parsed === "object" &&
				parsed !== null &&
				!Array.isArray(parsed) &&
				typeof (parsed as Record<string, unknown>).ok === "boolean" &&
				typeof (parsed as Record<string, unknown>).status === "string"
			) {
				return "envelope";
			}
			return "json";
		}

		it(
			"covers exactly the warn-only set and classifies each cell",
			async () => {
				const censusMembers = [
					...new Set(CENSUS.map((row) => row.mcpName)),
				].sort();
				expect(censusMembers).toEqual([...WARN_ONLY_STALE_TOOLS].sort());
				for (const [index, row] of CENSUS.entries()) {
					const res = await censusMcp.request(300 + index, "tools/call", {
						name: row.mcpName,
						arguments: row.args,
					});
					const result = res.result as ToolResult;
					expect(classifyCell(result), `${row.mcpName} cell shape`).toBe(
						row.shape,
					);
				}
			},
			scaledTestTimeout(90_000),
		);

		it("pins the JSON-capable population (shrink-only)", () => {
			const jsonCapable = [
				...new Set(
					CENSUS.filter((row) => row.shape !== "text").map(
						(row) => row.mcpName,
					),
				),
			].sort();
			expect(jsonCapable).toEqual([
				"pilens_lsp_navigation",
				"pilens_module_report",
				"pilens_project_report",
			]);
		});
	});
});
