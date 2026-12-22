/**
 * #6443: `tools.exposure: "codemode"` keeps every pi-lens tool out of the
 * declared set and callable from codemode scripts under the `lens` namespace.
 *
 * Recurrence prevented: each way the tools come back or go unreachable. The
 * lazy plan re-declaring them (`tools.lazy: false`, a model switch), a disabled
 * tool still callable from a script (leaving the active set does not stop a
 * `codemode` tool), a host that cannot use codemode left with no tools at all,
 * and the default mode changing.
 *
 * TIER 2 (`tests/support/pi-session.ts`): the built extension in a real
 * `AgentSession`, with pi's own codemode extension loaded beside it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	_resetHostVersionFloorForTests,
	checkHostVersionFloor,
} from "../clients/host-version.js";
import {
	fauxToolCall,
	type PiFauxReply,
	type PiSession,
	type PiSessionOptions,
	piSessionFixture,
	replayToolNames,
	startPiSession,
} from "./support/pi-session.js";
import {
	BLOCKING_FILE,
	endTurn,
	step,
	toolResults,
} from "./support/pi-session-commit-gate.js";
import { withGlobalConfig } from "./support/global-config.js";
import { readNdjsonRows } from "./support/ndjson-rows.js";

const fixture = piSessionFixture();

const LENS_TOOLS = [
	"ast_grep_outline",
	"ast_grep_replace",
	"ast_grep_search",
	"effective_config",
	"lens_diagnostic_mark",
	"lens_diagnostics",
	"lsp_navigation",
	"module_report",
	"pi_lens_activate_tools",
	"project_report",
	"read_enclosing",
	"read_symbol",
	"symbol_search",
];

/** pi's own codemode extension, loaded the way an extension file is. */
function codemodeExtension(): string {
	const file = path.join(fixture.root, "codemode-ext.ts");
	fs.writeFileSync(
		file,
		'import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";\nexport default createCodemodeExtension();\n',
	);
	return file;
}

function declared(handle: PiSession): string[] {
	return replayToolNames(handle.requests.at(-1) ?? []);
}

function lensDeclared(handle: PiSession): string[] {
	return declared(handle)
		.filter((name) => LENS_TOOLS.includes(name))
		.sort();
}

function resultText(handle: PiSession, tool: string): string {
	return toolResults(handle.requests.at(-1) ?? [], tool)
		.map((result) => result.text)
		.join("\n");
}

/** The `codemode-exposure-unavailable` subjects in the file's one latency log. */
function recordedFailures(): string[] {
	const log = path.join(fixture.root, "home", "latency.log");
	if (!fs.existsSync(log)) return [];
	const read = readNdjsonRows(log);
	expect(read.skipped).toBe(0);
	return read.rows
		.filter((row) => row.phase === "degradation_ledger")
		.map((row) => row.metadata as { kind?: string; subject?: string })
		.filter((meta) => meta.kind === "codemode-exposure-unavailable")
		.map((meta) => String(meta.subject));
}

/** How many rows the file's one latency log holds; a case slices from it. */
function latencyRowCount(): number {
	const log = path.join(fixture.root, "home", "latency.log");
	return fs.existsSync(log) ? readNdjsonRows(log).rows.length : 0;
}

/** The failures this session recorded: the rows written after `before`. */
async function failures(handle: PiSession, before: number): Promise<string[]> {
	await handle.latencyRows();
	return recordedFailures().slice(before);
}

interface Case {
	slug: string;
	config?: Record<string, unknown>;
	responses?: PiFauxReply[];
	codemode?: boolean;
	options?: Partial<PiSessionOptions>;
}

/** One session, one prompt, with the global config in force throughout. */
async function run<T>(
	{ slug, config, responses, codemode = true, options }: Case,
	body: (handle: PiSession) => Promise<T>,
): Promise<T> {
	const cwd = path.join(fixture.root, slug, "proj");
	fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
	return withGlobalConfig(
		path.join(fixture.root, slug, "config.json"),
		config ?? { tools: { exposure: "codemode" } },
		async () => {
			const handle = await startPiSession({
				root: fixture.root,
				cwd,
				responses: responses ?? [endTurn("done"), endTurn("done")],
				...(codemode
					? { extraExtensions: { after: [codemodeExtension()] } }
					: {}),
				...options,
			});
			await handle.prompt("hi");
			expect(handle.errors).toEqual([]);
			return body(handle);
		},
	);
}

const script = (code: string): PiFauxReply =>
	step(fauxToolCall("codemode", { code }), "scripting");

describe("#6443: codemode exposure", () => {
	it("declares no pi-lens tool, activates codemode and runs the tools from a script with the hooks on", async () => {
		const proj = path.join(fixture.root, "script", "proj");
		const blocking = path.join(proj, "b.ts");
		fs.mkdirSync(proj, { recursive: true });
		const before = recordedFailures().length;
		const rowsBefore = latencyRowCount();
		await run(
			{
				slug: "script",
				responses: [
					script(
						[
							'text(await api("lens"));',
							"text(await tools.effective_config({}));",
							`text(await tools.write({ path: ${JSON.stringify(blocking)}, content: ${JSON.stringify(BLOCKING_FILE)} }));`,
						].join("\n"),
					),
					endTurn("done"),
				],
				options: { flags: new Map([["no-lsp", true]]) },
			},
			async (handle) => {
				expect(lensDeclared(handle)).toEqual([]);
				expect(declared(handle)).toContain("codemode");
				const out = resultText(handle, "codemode");
				expect(out).toContain("lens_diagnostics");
				expect(out).toContain("Use lens_diagnostics to check findings");
				// pi-lens's write hooks ran on the nested call.
				expect(out).toContain("debugger_statement");
				expect(await failures(handle, before)).toEqual([]);
				const rows = (await handle.latencyRows()).rows.slice(rowsBefore);
				expect(
					rows
						.filter((row) => row.phase === "tool_set_mutation")
						.map((row) => (row.metadata as { reason?: string }).reason),
				).toContain("codemode_exposure");
				// Every registered lens tool left the active set, the loader too.
				expect(
					rows
						.map((row) => row.metadata as Record<string, unknown>)
						.filter((meta) => meta?.reason === "codemode_exposure")
						.map((meta) => meta.removedCount),
				).toEqual([LENS_TOOLS.length]);
				// The session-start guidance names the codemode route.
				const sent = JSON.stringify(handle.requests[0]);
				expect(sent).toContain("call them from codemode scripts");
				expect(sent).not.toContain("pi_lens_activate_tools");
			},
		);
	});

	it("keeps disabled tools and the loader uncallable from a script", async () => {
		await run(
			{
				slug: "disabled",
				config: {
					tools: { exposure: "codemode", symbol_search: { enabled: false } },
				},
				responses: [
					script(
						'for (const n of ["symbol_search", "module_report", "pi_lens_activate_tools", "read_symbol"]) text(n + "=" + (n in tools));',
					),
					endTurn("done"),
				],
				options: { flags: new Map([["no-tool", "module_report"]]) },
			},
			async (handle) => {
				const out = resultText(handle, "codemode");
				expect(out).toContain("symbol_search=false");
				expect(out).toContain("module_report=false");
				expect(out).toContain("pi_lens_activate_tools=false");
				expect(out).toContain("read_symbol=true");
			},
		);
	});

	// Recurrence: #6458 F1, project config read at process.cwd() before the
	// session root was bound, so a disabled tool stayed script-callable.
	it("honours a project disable when the session cwd is not process.cwd()", async () => {
		for (const exposure of ["codemode", "direct"]) {
			const slug = `project-disable-`;
			const cwd = path.join(fixture.root, slug, "proj");
			fs.mkdirSync(cwd, { recursive: true });
			fs.writeFileSync(
				path.join(cwd, ".pi-lens.json"),
				JSON.stringify({ tools: { symbol_search: { enabled: false } } }),
			);
			expect(cwd).not.toBe(process.cwd());
			await run(
				{
					slug,
					config: { tools: { exposure } },
					responses:
						exposure === "codemode"
							? [
									script('text(await tools.symbol_search({ query: "x" }));'),
									endTurn("done"),
								]
							: undefined,
				},
				async (handle) => {
					if (exposure === "codemode") {
						const results = toolResults(
							handle.requests.at(-1) ?? [],
							"codemode",
						);
						expect(results.map((r) => r.text).join("\n")).toContain(
							"tools.symbol_search does not exist",
						);
						// Nor does the session-start guidance name it.
						const guidance = JSON.stringify(handle.requests[0])
							.split("pi-lens active")
							.at(1);
						expect(guidance).toContain("module_report");
						expect(guidance).not.toContain("symbol_search");
					} else {
						expect(lensDeclared(handle)).toContain("module_report");
						expect(lensDeclared(handle)).not.toContain("symbol_search");
					}
				},
			);
		}
	});

	// Recurrence: #6458, the same order error for the project config handed to
	// handleSessionStart: the session cwd's `.pi-lens.json` was not read.
	it("hands session start the project config of the session cwd", async () => {
		const cwd = path.join(fixture.root, "project-scans", "proj");
		fs.mkdirSync(cwd, { recursive: true });
		fs.writeFileSync(
			path.join(cwd, ".pi-lens.json"),
			JSON.stringify({ startup: { scans: { enabled: false } } }),
		);
		await run({ slug: "project-scans", config: {} }, async (handle) => {
			const rows = (await handle.latencyRows()).rows;
			expect(
				rows
					.filter((row) => row.phase === "degradation_ledger")
					.map((row) => row.metadata as { kind?: string; subject?: string })
					.map((meta) => [meta.kind, meta.subject].join(":")),
			).toContain("startup-analyzer-disabled:startup-scans");
		});
	});

	// Recurrence: #6458 C7, one cwd remembered per activation, so the last
	// session to start decided what every session on a shared loader may use.
	it.each(["A", "B"])(
		"resolves a project disable for the calling session when %s disables, on a shared loader",
		async (disabling) => {
			const slug = `shared-`;
			const cwds = ["A", "B"].map((name) =>
				path.join(fixture.root, slug, name),
			);
			for (const [index, cwd] of cwds.entries()) {
				fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
				const off = ["A", "B"][index] === disabling;
				fs.writeFileSync(
					path.join(cwd, ".pi-lens.json"),
					JSON.stringify(
						off ? { tools: { ast_grep_search: { enabled: false } } } : {},
					),
				);
			}
			const activate = step(
				fauxToolCall("pi_lens_activate_tools", {
					tools: ["ast_grep_search"],
				}),
				"activating",
			);
			await run(
				{
					slug,
					config: { tools: { lazy: "auto" } },
					codemode: false,
					options: { cwd: cwds[0] },
					responses: [
						endTurn("done"),
						activate,
						endTurn("done"),
						activate,
						endTurn("done"),
					],
				},
				async (a) => {
					const b = await a.sibling(cwds[1] as string);
					const answer = async (handle: PiSession): Promise<string> => {
						await handle.prompt("activate");
						return toolResults(
							handle.requests.at(-1) ?? [],
							"pi_lens_activate_tools",
						).at(-1)?.text as string;
					};
					const refused = "No valid tool names given";
					const activated = "Activated: ast_grep_search";
					expect(await answer(a)).toContain(
						disabling === "A" ? refused : activated,
					);
					expect(await answer(b)).toContain(
						disabling === "B" ? refused : activated,
					);
					// A model that takes every lazy tool re-plans B's set.
					await b.switchModel({});
					expect(
						b.session.getActiveToolNames().includes("ast_grep_search"),
					).toBe(disabling !== "B");
					expect(b.errors).toEqual([]);
				},
			);
		},
	);

	// Recurrence: #6458 C7, the session-start plan of a second session read the
	// first session's project root and left its own disabled tool active.
	it("drops a second session's own disabled tool at its session start", async () => {
		const cwd = path.join(fixture.root, "second-start", "B");
		fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
		fs.writeFileSync(
			path.join(cwd, ".pi-lens.json"),
			JSON.stringify({ tools: { module_report: { enabled: false } } }),
		);
		await run(
			{ slug: "second-start", config: {}, codemode: false },
			async (a) => {
				expect(a.session.getActiveToolNames()).toContain("module_report");
				const b = await a.sibling(cwd);
				expect(b.session.getActiveToolNames()).not.toContain("module_report");
			},
		);
	});

	it("does not re-declare under tools.lazy=false", async () => {
		await run(
			{
				slug: "eager",
				config: { tools: { exposure: "codemode", lazy: false } },
				responses: [
					script('text("lsp=" + ("lsp_navigation" in tools));'),
					endTurn("done"),
				],
			},
			async (handle) => {
				expect(lensDeclared(handle)).toEqual([]);
				expect(resultText(handle, "codemode")).toContain("lsp=true");
			},
		);
	});

	it("keeps the mode across a model switch that would activate every lazy tool", async () => {
		await run(
			{
				slug: "switch",
				config: { tools: { exposure: "codemode", lazy: "auto" } },
			},
			async (handle) => {
				await handle.switchModel({});
				await handle.prompt("again");
				expect(lensDeclared(handle)).toEqual([]);
			},
		);
	});

	it("registers the compact-line copies in the namespace", async () => {
		await run(
			{
				slug: "compact",
				responses: [
					script('text("ok=" + ("lens_diagnostics" in tools));'),
					endTurn("done"),
				],
				options: { flags: new Map([["lens-compact-tool-line", true]]) },
			},
			async (handle) => {
				expect(lensDeclared(handle)).toEqual([]);
				expect(resultText(handle, "codemode")).toContain("ok=true");
				const definition =
					handle.session.extensionRunner.getToolDefinition("lens_diagnostics");
				expect(definition?.exposure).toBe("codemode");
				expect(definition?.renderCall).toBeDefined();
			},
		);
	});
});

describe("#6443: the tools stay declared when the mode cannot work", () => {
	afterEach(() => _resetHostVersionFloorForTests());

	const expectFallback = async (
		handle: PiSession,
		before: number,
		failed: string,
	) => {
		expect(lensDeclared(handle)).toContain("module_report");
		expect(lensDeclared(handle)).toContain("pi_lens_activate_tools");
		expect(lensDeclared(handle)).not.toContain("lsp_navigation");
		expect(await failures(handle, before)).toEqual([failed]);
	};

	it("on a pi older than 1.9.0", async () => {
		const host = path.join(fixture.root, "old-host");
		fs.mkdirSync(host, { recursive: true });
		fs.writeFileSync(
			path.join(host, "package.json"),
			'{"name":"@earendil-works/pi-coding-agent","version":"1.8.9"}',
		);
		// The verdict is read once per process and shared with the loaded copy.
		_resetHostVersionFloorForTests();
		const previous = process.env.PI_PACKAGE_DIR;
		process.env.PI_PACKAGE_DIR = host;
		try {
			checkHostVersionFloor();
		} finally {
			if (previous === undefined) delete process.env.PI_PACKAGE_DIR;
			else process.env.PI_PACKAGE_DIR = previous;
		}
		const before = recordedFailures().length;
		await run({ slug: "old" }, (handle) =>
			expectFallback(handle, before, "host-version"),
		);
	});

	it("with no codemode tool in the session", async () => {
		const before = recordedFailures().length;
		await run({ slug: "absent", codemode: false }, (handle) =>
			expectFallback(handle, before, "codemode-unavailable"),
		);
	});

	it("with a codemode tool that cannot call other tools", async () => {
		const before = recordedFailures().length;
		await run(
			{
				slug: "impostor",
				codemode: false,
				options: {
					customTools: [
						{
							name: "codemode",
							label: "codemode",
							description: "not pi's codemode",
							parameters: { type: "object", properties: {} },
							execute: async () => ({ content: [], details: undefined }),
						},
					],
				},
			},
			(handle) => expectFallback(handle, before, "codemode-unavailable"),
		);
	});

	it("when the host refuses to activate codemode", async () => {
		const before = recordedFailures().length;
		await run(
			{
				slug: "refused",
				codemode: false,
				options: {
					customTools: [
						{
							name: "codemode",
							label: "codemode",
							description: "hidden codemode",
							parameters: { type: "object", properties: {} },
							exposure: "hidden",
							reachesTools: () => "all",
							execute: async () => ({ content: [], details: undefined }),
						},
					],
				},
			},
			(handle) => expectFallback(handle, before, "codemode-unavailable"),
		);
	});
});

describe("#6443: the default is unchanged", () => {
	async function shape(slug: string, config: Record<string, unknown>) {
		return run({ slug, config }, async (handle) => ({
			tools: lensDeclared(handle),
			exposures: handle.session.extensionRunner
				.getAllRegisteredTools()
				.filter((t) => LENS_TOOLS.includes(t.definition.name))
				.map((t) => [t.definition.exposure, t.definition.namespace]),
			active: declared(handle).includes("codemode"),
		}));
	}

	it.each([
		["unset", {}],
		["direct", { tools: { exposure: "direct" } }],
		["invalid", { tools: { exposure: "Codemode" } }],
	])(
		"keeps the tools declared, with %s tools.exposure",
		async (slug, config) => {
			const result = await shape(`default-${slug}`, config);
			expect(result.tools).toContain("module_report");
			expect(result.active).toBe(false);
			expect(new Set(result.exposures.flat())).toEqual(new Set([undefined]));
		},
	);
});
