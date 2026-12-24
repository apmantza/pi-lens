/**
 * #4535: a file read clean after another program changed a file it depends on,
 * because pi-lens only compared the files it could resolve as direct imports,
 * only under the working directory, and told the server of an opened change
 * after the open.
 *
 * These cases drive the REAL `lsp_diagnostics` handler, LSPService and client
 * over a stdio JSON-RPC wire. The server is the shared fake in its closed-file
 * cache profile: it keeps a closed module's bytes until a watched-files event
 * names it, and it registers a watched-files pattern as pyright, gopls and
 * rust-analyzer do. `.zed` importers stand for a language whose imports pi-lens
 * does not resolve (Rust's `mod`); `export *` stands for a change two imports
 * away (Go). The real-server transcripts are in the PR body: no test lane
 * installs those servers.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import type { LSPService } from "../../clients/lsp/index.js";
import { WATCH_BIRTH_MARGIN_MS } from "../../clients/lsp/watch-queue.js";
import {
	lookBeforeAnswer,
	lookForOutOfBandChanges,
} from "../../clients/out-of-band-changes.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";

const PREFIX = "pi-lens-4535-closed-change-";
const fakeServer = fileURLToPath(
	new URL("../fixtures/fake-lsp-server.mjs", import.meta.url),
);
const workspace = setupTestEnvironment(PREFIX).tmpDir;
const traces = path.join(workspace, "traces");
let service: LSPService;

const GONE = "has no exported member 'OLD'";
const CLEAN = "confirmed clean";
const OLD = "export const OLD = 1;\n";
const NEW = "export const NEW = 1;\n";

async function diagnose(
	args: { paths: string[] } | { path: string },
	cwd: string,
): Promise<string> {
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool().execute(
		"probe-4535",
		{ ...args, serverScope: "primary", waitMs: 3000, concurrency: 1 },
		undefined,
		null,
		{ cwd },
	)) as { content: Array<{ text?: string }> };
	return String(result.content[0]?.text);
}

/** What the server of `root` received: each project has a server of its own. */
function traceLines(root: string): string[] {
	const trace = path.join(traces, path.basename(root));
	return fs.existsSync(trace)
		? fs.readFileSync(trace, "utf8").split("\n").filter(Boolean)
		: [];
}

/** The watched-files event types the server received for `file` since `from`. */
const eventsFor = (file: string, from: number): string[] =>
	traceLines(path.dirname(file))
		.slice(from)
		.flatMap((line) =>
			line.startsWith(`watched ${pathToFileURL(file).href} `)
				? [line.slice(-1)]
				: [],
		);

/** A project with its own root, whose files are older than any server here. */
async function project(
	name: string,
	files: Record<string, string>,
): Promise<(file: string) => string> {
	const at = (file: string) => path.resolve(workspace, name, file);
	for (const [file, text] of Object.entries({ "package.json": "{}", ...files }))
		write(at(file), text, true);
	// A path born within the margin of a server's launch is Created to it.
	const born = Date.now();
	await vi.waitFor(() =>
		expect(Date.now()).toBeGreaterThan(born + WATCH_BIRTH_MARGIN_MS),
	);
	return at;
}

function write(file: string, text: string, old = false): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
	if (old) {
		const past = Math.floor(Date.now() / 1000) - 600;
		fs.utimesSync(file, past, past);
	}
}

/** An importer pi-lens cannot resolve, and the module it reads. */
const unresolved = (name: string) =>
	project(name, {
		"main.zed": 'import { OLD } from "./dep";\n',
		"dep.ts": OLD,
	});

beforeAll(async () => {
	// Host-boundary stub: a project-configured server needs pi's trust (#4248).
	setProjectTrustState("trusted");
	fs.mkdirSync(traces);
	const shim = path.join(workspace, "watching-server.mjs");
	fs.writeFileSync(
		shim,
		[
			'process.env.FAKE_LSP_CLOSED_FILE_CACHE = "1";',
			'process.env.FAKE_LSP_WATCH_GLOBS = "**/*.ts";',
			`process.env.FAKE_LSP_TRACE_FILE = ${JSON.stringify(traces + path.sep)} + process.cwd().split(${JSON.stringify(path.sep)}).at(-1);`,
			`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
			"",
		].join("\n"),
	);
	write(
		path.join(workspace, ".pi-lens", "lsp.json"),
		JSON.stringify({
			servers: {
				watching: {
					name: "closed-file cache server that registers watchers",
					extensions: [".ts", ".zed"],
					command: process.execPath,
					args: [shim],
					rootMarkers: ["package.json"],
				},
			},
			disabledServers: ["typescript", "deno", "opengrep", "ast-grep", "typos"],
		}),
	);
	const config = await import("../../clients/lsp/config.js");
	await config.initLSPConfig(workspace);
	const lsp = await import("../../clients/lsp/index.js");
	service = lsp.getLSPService();
});

afterAll(async () => {
	await cleanupTestEnvironmentsDrained(PREFIX, {
		beforeDrain: async () => {
			await service?.shutdown();
		},
	});
	resetProjectTrust();
});

describe("a closed file another program changed (#4535)", () => {
	// Recurrence: Rust `mod`, 10 of 10 false clean. The importer's language has
	// no resolver, so nothing named the changed module.
	it.each(["single", "batch"])(
		"reads the error when pi-lens cannot resolve the import, %s route",
		async (route) => {
			const at = await unresolved(`unresolved-${route}`);
			const ask = () =>
				diagnose(
					route === "single"
						? { path: at("main.zed") }
						: { paths: [at("main.zed")] },
					at(""),
				);
			expect(await ask()).not.toContain(GONE);
			await ask();

			const mark = traceLines(at("")).length;
			write(at("dep.ts"), NEW);

			expect(await ask()).toContain(GONE);
			expect(eventsFor(at("dep.ts"), mark)).toContain("2");
		},
		30_000,
	);

	// Recurrence: Go, 5 of 5 false clean with the change two imports away. The
	// batch route also replayed its cached clean answer.
	it.each(["single", "batch"])(
		"reads the error for a change two imports away, %s route",
		async (route) => {
			const at = await project(`deep-${route}`, {
				"main.ts": 'import { OLD } from "./mid";\n',
				"mid.ts": 'export * from "./dep";\n',
				"dep.ts": OLD,
			});
			const ask = () =>
				diagnose(
					route === "single"
						? { path: at("main.ts") }
						: { paths: [at("main.ts")] },
					at(""),
				);
			expect(await ask()).not.toContain(GONE);
			await ask();

			write(at("dep.ts"), NEW);

			expect(await ask()).toContain(GONE);
		},
		30_000,
	);

	// Recurrence: a deleted module left its importer clean (#4532 gap 13's
	// accepted residual); the walk knows which recorded files are gone.
	it("reads the error for a deleted module", async () => {
		const at = await unresolved("deleted");
		await diagnose({ path: at("main.zed") }, at(""));
		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);

		const mark = traceLines(at("")).length;
		fs.unlinkSync(at("dep.ts"));

		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(
			"Cannot find module './dep'",
		);
		await diagnose({ path: at("main.zed") }, at(""));
		expect(eventsFor(at("dep.ts"), mark)).toEqual(["3"]);
	}, 30_000);

	// Recurrence: a server that cached a failed import re-resolves it only for
	// Created (#4320), and nothing named a module only an unresolved import reads.
	it("sends Created for a module born after the server started", async () => {
		const at = await unresolved("born");
		fs.unlinkSync(at("dep.ts"));
		await diagnose({ path: at("main.zed") }, at(""));

		const mark = traceLines(at("")).length;
		write(at("dep.ts"), OLD);

		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		expect(eventsFor(at("dep.ts"), mark)).toContain("1");
	}, 30_000);

	// Recurrence: #6531 holds an answer on a Created event. An edit of a file the
	// look already knew is Changed only, even written by a rename (a new inode).
	it("sends Changed alone for a known file replaced by a rename", async () => {
		const at = await unresolved("renamed");
		await diagnose({ path: at("main.zed") }, at(""));
		await diagnose({ path: at("main.zed") }, at(""));

		const mark = traceLines(at("")).length;
		write(at("dep.tmp"), NEW);
		fs.renameSync(at("dep.tmp"), at("dep.ts"));
		await diagnose({ path: at("main.zed") }, at(""));

		expect(eventsFor(at("dep.ts"), mark)).toEqual(["2"]);
	}, 30_000);
});

describe("the event leaves before the open (#4535)", () => {
	// Recurrence: pyright answers an importer's pull `unchanged` when didOpen of
	// the changed module arrives before its Changed event, 6 of 6 over MCP.
	it("for a file whose bytes are newer than the server", async () => {
		const at = await unresolved("order");
		await diagnose({ path: at("main.zed") }, at(""));

		const mark = traceLines(at("")).length;
		write(at("dep.ts"), NEW);
		await service.touchFile(at("dep.ts"), NEW, {
			diagnostics: "document",
			source: "analyze-4535",
		});

		const lines = traceLines(at("")).slice(mark);
		const uri = pathToFileURL(at("dep.ts")).href;
		const event = lines.indexOf(`watched ${uri} 2`);
		expect(event).toBeGreaterThanOrEqual(0);
		expect(event).toBeLessThan(
			lines.indexOf(`recv textDocument/didOpen ${uri}`),
		);
	}, 30_000);

	// Recurrence: #271. The first opens of a session coalesce their events; a
	// flush for each would send one notification per opened file.
	it("and stays coalesced for files older than the server", async () => {
		const at = await unresolved("coalesced");
		await diagnose({ path: at("main.zed") }, at(""));

		const mark = traceLines(at("")).length;
		await service.touchFile(at("dep.ts"), OLD, {
			diagnostics: "none",
			source: "open-4535",
		});
		const uri = pathToFileURL(at("dep.ts")).href;
		await vi.waitFor(() =>
			expect(eventsFor(at("dep.ts"), mark)).toHaveLength(1),
		);
		const lines = traceLines(at("")).slice(mark);
		expect(lines.indexOf(`recv textDocument/didOpen ${uri}`)).toBeLessThan(
			lines.indexOf(`watched ${uri} 2`),
		);
	}, 30_000);
});

describe("a file whose project is not the working directory's (#4535)", () => {
	// Recurrence: MCP with its working directory above the project, 4 of 4 false
	// clean after a new declaration file. The look ran at the working directory.
	it("is looked at under its own server's root", async () => {
		const at = await project("outside", {
			"main.ts": "export const a = G_OUT;\n",
			"types.d.ts": "declare const G_OUT: number;\n",
		});
		const elsewhere = path.join(workspace, "elsewhere");
		fs.mkdirSync(elsewhere, { recursive: true });
		await diagnose({ path: at("main.ts") }, elsewhere);
		expect(await diagnose({ path: at("main.ts") }, elsewhere)).toContain(CLEAN);

		write(at("types.d.ts"), "declare const G_OTHER: number;\n");

		expect(await diagnose({ path: at("main.ts") }, elsewhere)).toContain(
			"Cannot find name 'G_OUT'",
		);
	}, 30_000);
});

describe("an unchanged project (#4535)", () => {
	it("gets no event, no send and no pull, and its stored answer serves", async () => {
		const at = await unresolved("unchanged");
		await diagnose({ paths: [at("main.zed")] }, at(""));
		await diagnose({ paths: [at("main.zed")] }, at(""));

		const mark = traceLines(at("")).length;
		expect(await diagnose({ paths: [at("main.zed")] }, at(""))).toContain(
			"clean=1,",
		);

		expect(traceLines(at("")).slice(mark)).toEqual([]);
	}, 30_000);

	// Recurrence: a checkout away and back, or a `touch`, moves every stat.
	it("gets no event when stats moved and bytes did not", async () => {
		const at = await unresolved("touched");
		await diagnose({ path: at("main.zed") }, at(""));
		await diagnose({ path: at("main.zed") }, at(""));

		const mark = traceLines(at("")).length;
		const later = Date.now() / 1000 + 5;
		fs.utimesSync(at("dep.ts"), later, later);
		await diagnose({ path: at("main.zed") }, at(""));

		expect(eventsFor(at("dep.ts"), mark)).toEqual([]);
	}, 30_000);

	// A document the server holds is the open-document sync's to keep current.
	it("gets no event for a changed file its server holds open", async () => {
		const at = await unresolved("held");
		await diagnose({ path: at("main.zed") }, at(""));
		await service.touchFile(at("dep.ts"), OLD, {
			diagnostics: "document",
			source: "hold-4535",
		});
		await diagnose({ path: at("main.zed") }, at(""));

		const mark = traceLines(at("")).length;
		write(at("dep.ts"), NEW);
		await diagnose({ path: at("main.zed") }, at(""));

		expect(eventsFor(at("dep.ts"), mark)).toEqual([]);
	}, 30_000);
});

describe("the bounds of the look (#4535)", () => {
	it("sends a 1,000-file checkout as one notification", async () => {
		const names = Array.from({ length: 1000 }, (_, i) => `src/f${i}.ts`);
		const at = await project("burst", {
			"main.zed": 'import { OLD } from "./src/f7";\n',
			...Object.fromEntries(names.map((name) => [name, OLD])),
		});
		await diagnose({ path: at("main.zed") }, at(""));
		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);

		const mark = traceLines(at("")).length;
		for (const name of names) write(at(name), NEW);
		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(GONE);

		const lines = traceLines(at("")).slice(mark);
		expect(
			lines.filter((line) =>
				line.startsWith("recv workspace/didChangeWatched"),
			),
		).toHaveLength(1);
		expect(lines.filter((line) => line.startsWith("watched "))).toHaveLength(
			1000,
		);
	}, 60_000);

	// Recurrence: a look that could not finish read as "nothing changed". Each
	// row passes one of the two caps.
	it.each([
		["directories", 4100, (i: number) => `d${i}/`],
		["files", 20_010, (i: number) => `src/f${i}.ts`],
	])(
		"reads unconfirmed past its cap on %s, with one record",
		async (what, count, nameOf) => {
			const at = await unresolved(`cap-${what}`);
			await diagnose({ path: at("main.zed") }, at(""));
			fs.mkdirSync(at("src"), { recursive: true });
			for (let i = 0; i < count; i++) {
				const name = nameOf(i);
				if (name.endsWith("/")) fs.mkdirSync(at(name));
				else fs.writeFileSync(at(name), "");
			}
			resetDegradationLedger();

			const single = await diagnose({ path: at("main.zed") }, at(""));
			const batch = await diagnose({ paths: [at("main.zed")] }, at(""));

			expect(single).toContain("unconfirmed");
			expect(single).toContain("too large to check");
			expect(single).not.toContain(CLEAN);
			expect(batch).toContain("too large to check");
			expect(batch).not.toContain("clean=1,");
			expect(
				getDegradationSummary()
					.filter((entry) => entry.kind === "lsp-source-look-capped")
					.map((entry) => entry.count),
			).toEqual([1]);
		},
		120_000,
	);

	// Recurrence: the batch route served and recorded a clean entry for a file
	// the look could not vouch for, so it stayed clean once the tree shrank.
	it("neither serves nor records a stored answer past the cap", async () => {
		const at = await unresolved("cap-cache");
		const ask = () => diagnose({ paths: [at("main.zed")] }, at(""));
		await ask();
		expect(await ask()).toContain("clean=1,");
		for (let i = 0; i < 4100; i++) fs.mkdirSync(at(`d${i}`));
		expect(await ask()).not.toContain("clean=1,");
		write(at("dep.ts"), NEW);
		expect(await ask()).not.toContain("clean=1,");
		for (let i = 0; i < 4100; i++) fs.rmdirSync(at(`d${i}`));

		expect(await ask()).toContain(GONE);
	}, 60_000);

	it("reads unconfirmed under the server roots beyond the ones it looks at", async () => {
		const roots = Array.from({ length: 10 }, (_, i) => {
			const root = path.join(workspace, "many", `r${i}`);
			fs.mkdirSync(root, { recursive: true });
			return { root, spawnedAt: Date.now() };
		});
		resetDegradationLedger();
		// Process boundary: ten live servers, as the service reports them.
		const watchers = roots.map(({ root }) => ({
			client: undefined as never,
			root,
			launchedAt: 0,
			serves: (file: string) => file.endsWith(".ts"),
			wants: (file: string) => file.endsWith(".ts"),
		}));
		const mayBeStale = await lookBeforeAnswer(
			path.join(workspace, "many"),
			[path.join(workspace, "many")],
			{
				livePrimaryClientRoots: () => roots,
				closedFileWatchers: () => watchers,
			},
		);

		expect(
			roots.map(({ root }) => mayBeStale(path.join(root, "a.ts"))),
		).toEqual([...Array(8).fill(false), true, true]);
		expect(mayBeStale(path.join(roots[9]?.root ?? "", "a.md"))).toBe(false);
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-source-look-capped")
				.map((entry) => entry.count),
		).toEqual([1]);
	});
});

describe("a write that lands during the look (#4535)", () => {
	/** Runs `during` once, right after the look read `file`'s bytes. */
	function afterRead(file: string, during: () => void) {
		const real = fsp.readFile.bind(fsp);
		let ran = false;
		// Host boundary: the file system, at the moment another process writes.
		return vi.spyOn(fsp, "readFile").mockImplementation((async (
			target: string,
			...rest: never[]
		) => {
			const bytes = await real(target, ...rest);
			if (target === file && !ran) {
				ran = true;
				during();
			}
			return bytes;
		}) as never);
	}

	// Recurrence: the record paired the new bytes' hash with a stat taken
	// before them, so the next look compared equal and sent nothing.
	it("is sent by the next look", async () => {
		const at = await unresolved("midread");
		await diagnose({ path: at("main.zed") }, at(""));
		const spy = afterRead(at("dep.ts"), () => write(at("dep.ts"), NEW));
		try {
			await lookForOutOfBandChanges(at(""), "tool_result");
		} finally {
			spy.mockRestore();
		}
		fs.utimesSync(at("dep.ts"), 1, 1);

		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(GONE);
	}, 30_000);

	// Recurrence: #4742's double send. Another sender delivered the change while
	// the look was reading it.
	it("is not sent twice when another sender delivered it", async () => {
		const at = await unresolved("delivered");
		await diagnose({ path: at("main.zed") }, at(""));
		await diagnose({ path: at("main.zed") }, at(""));
		const mark = traceLines(at("")).length;
		write(at("dep.ts"), NEW);
		const spy = afterRead(at("dep.ts"), () =>
			service.notifyOutOfBandFileChanges([{ filePath: at("dep.ts"), type: 2 }]),
		);
		try {
			await lookForOutOfBandChanges(at(""), "tool_result");
		} finally {
			spy.mockRestore();
		}
		await diagnose({ path: at("main.zed") }, at(""));

		expect(eventsFor(at("dep.ts"), mark)).toEqual(["2"]);
	}, 30_000);
});
