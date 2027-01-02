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
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import type { LSPService } from "../../clients/lsp/index.js";
import { initLSPConfig } from "../../clients/lsp/config.js";
import {
	lookBeforeAnswer,
	lookForOutOfBandChanges,
} from "../../clients/out-of-band-changes.js";
import { resetPathBirthForTests } from "../../clients/path-birth.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { waitFor } from "../clients/interleaving-kit.js";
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
	serverScope: "primary" | "all" = "primary",
): Promise<string> {
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool().execute(
		"probe-4535",
		{ ...args, serverScope, waitMs: 3000, concurrency: 1 },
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

/** Lines of one server's own trace file. */
const traceAt = (trace: string): string[] =>
	fs.existsSync(trace)
		? fs.readFileSync(trace, "utf8").split("\n").filter(Boolean)
		: [];

/** Watched-files types one server received for `file` since `from`. */
const eventsAt = (trace: string, file: string, from: number): string[] => {
	const prefix = `watched ${pathToFileURL(file).href} `;
	return traceAt(trace)
		.slice(from)
		.flatMap((line) =>
			line.startsWith(prefix) ? [line.slice(prefix.length)] : [],
		);
};

/** Run `act` while `wants` paths report the old NTFS birth time. */
async function withOldBirthFor(
	wants: (filePath: string) => boolean,
	oldBirth: number,
	act: () => Promise<void>,
): Promise<void> {
	const statSync = fs.statSync.bind(fs);
	const stat = fsp.stat.bind(fsp);
	const withOld = <T>(filePath: unknown, value: T): T =>
		typeof filePath === "string" &&
		wants(filePath) &&
		typeof value === "object" &&
		value !== null
			? (Object.create(value as object, {
					birthtimeMs: { value: oldBirth },
				}) as T)
			: value;
	// Host boundary: NTFS hands the recreated paths their old creation time.
	const spies = [
		vi
			.spyOn(fs, "statSync")
			.mockImplementation(((filePath: unknown, ...rest: never[]) =>
				withOld(filePath, statSync(filePath as never, ...rest))) as never),
		vi
			.spyOn(fsp, "stat")
			.mockImplementation((async (filePath: unknown, ...rest: never[]) =>
				withOld(filePath, await stat(filePath as never, ...rest))) as never),
	];
	syncBuiltinESMExports();
	try {
		await act();
	} finally {
		for (const spy of spies) spy.mockRestore();
		syncBuiltinESMExports();
	}
}
/** The watched-files event types a server rooted at `root` received for `file`. */
const eventsUnder = (root: string, file: string, from: number): string[] =>
	traceLines(root)
		.slice(from)
		.flatMap((line) =>
			line.startsWith(`watched ${pathToFileURL(file).href} `)
				? [line.slice(-1)]
				: [],
		);

/** A project with its own root, whose files are older than any server here. */
function project(
	name: string,
	files: Record<string, string>,
): (file: string) => string {
	const at = (file: string) => path.resolve(workspace, name, file);
	const all = { ...REPOSITORY, "package.json": "{}", ...files };
	for (const [file, text] of Object.entries(all)) write(at(file), text, true);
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

/**
 * Makes a project a repository of its own. Without it the disk stamp (#6547)
 * covers the folder above, where the servers write their traces.
 */
const REPOSITORY = { ".git/HEAD": "ref: refs/heads/main\n" };

/** An importer pi-lens cannot resolve, and the module it reads. */
const unresolved = (name: string) =>
	project(name, {
		"main.zed": 'import { OLD } from "./dep";\n',
		"dep.ts": OLD,
	});

/**
 * A host without birth times. An unknown birth reads Changed, so a path born
 * just before its server started is not Created to it. Pinned before the server
 * starts, as on a real host: the folder's identity is read then too (#6529).
 */
function withoutBirthTimes(): void {
	resetPathBirthForTests(true);
	onTestFinished(() => resetPathBirthForTests());
}

/**
 * Whether the server hears of `file` before pi-lens opens it. `text` other than
 * the bytes on disk is written first.
 */
async function eventBeforeOpen(file: string, text: string): Promise<boolean> {
	const root = path.dirname(file);
	const mark = traceLines(root).length;
	if (fs.readFileSync(file, "utf8") !== text) write(file, text);
	await service.touchFile(file, text, {
		diagnostics: "document",
		source: "open-4535",
	});
	const lines = traceLines(root).slice(mark);
	const uri = pathToFileURL(file).href;
	const open = lines.indexOf(`recv textDocument/didOpen ${uri}`);
	expect(open).toBeGreaterThanOrEqual(0);
	return lines.slice(0, open).includes(`watched ${uri} 2`);
}

beforeAll(async () => {
	// Host-boundary stub: a project-configured server needs pi's trust (#4248).
	setProjectTrustState("trusted");
	fs.mkdirSync(traces);
	const shim = path.join(workspace, "watching-server.mjs");
	fs.writeFileSync(
		shim,
		[
			'import path from "node:path";',
			'process.env.FAKE_LSP_CLOSED_FILE_CACHE = "1";',
			"const root = process.cwd();",
			"const name = path.basename(root);",
			'const posixRoot = root.split(path.sep).join("/");',
			// #6637: the watcher shapes the review probed.
			// #6637: pyright's and gopls's shape: a catch-all, no outside folder.
			'if (name.startsWith("vendor-catchall-") || /^declared-(python|go)-/.test(name))',
			'	process.env.FAKE_LSP_WATCH_GLOBS = "**";',
			'else if (name.startsWith("outside-watch-")) {',
			'	const suffix = name.includes("-link-") ? "-link" : "-real";',
			'	process.env.FAKE_LSP_WATCH_GLOBS = path.resolve(root, "..", name + suffix).split(path.sep).join("/") + "/**/*.ts";',
			"}",
			// #6637: gopls's shape, a `vendor` folder that does not exist.
			'else if (name.startsWith("missing-vendor-"))',
			'	process.env.FAKE_LSP_WATCH_GLOBS = posixRoot + "/vendor/**/*.ts";',
			// #6637: the server registers the folder its config names too.
			'else if (name.startsWith("declared-both-"))',
			'	process.env.FAKE_LSP_WATCH_GLOBS = path.resolve(root, "..", name + "-dep").split(path.sep).join("/") + "/**";',
			'else if (name.startsWith("outside-dotdot-"))',
			'	process.env.FAKE_LSP_WATCH_WATCHERS = JSON.stringify([{ globPattern: posixRoot + "/../link-dotdot/../dep-dotdot/**/*.ts" }]);',
			'else if (name.startsWith("vendor-malformed-"))',
			'	process.env.FAKE_LSP_WATCH_WATCHERS = JSON.stringify([{ globPattern: { baseUri: "file://%zz", pattern: "*.ts" } }]);',
			'else if (name.startsWith("vendor-unreadable-"))',
			'	process.env.FAKE_LSP_WATCH_GLOBS = "[a-z]";',
			'else if (name.startsWith("vendor-wildcard-"))',
			'	process.env.FAKE_LSP_WATCH_GLOBS = posixRoot + "/vend*/**/*.ts";',
			'else if (name.startsWith("nested-server-"))',
			'	process.env.FAKE_LSP_WATCH_GLOBS = posixRoot + "/vendor/**/*.ts";',
			// A project named `unwatched-*` has a server that registers nothing.
			'else if (!root.includes("unwatched-"))',
			'	process.env.FAKE_LSP_WATCH_GLOBS = "**/*.ts,**/*.md";',
			`process.env.FAKE_LSP_TRACE_FILE = ${JSON.stringify(traces + path.sep)} + process.cwd().split(${JSON.stringify(path.sep)}).at(-1);`,
			`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
			"",
		].join("\n"),
	);
	// The auxiliary of `serverScope: "all"`: typos, launched from PATH, whose
	// every answer is one finding.
	const bin = path.join(workspace, "bin");
	const typos = path.join(bin, "typos-lsp");
	write(
		typos,
		[
			`#!${process.execPath}`,
			'process.env.FAKE_LSP_PUSH_DIAGNOSTIC = "1";',
			`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
			"",
		].join("\n"),
	);
	fs.chmodSync(typos, 0o755);
	vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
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
			disabledServers: ["typescript", "deno", "opengrep", "ast-grep"],
			// #6637: the catalog rows whose config names outside folders, run as
			// the same double.
			serverOverrides: {
				python: { command: [process.execPath, shim] },
				go: { command: [process.execPath, shim] },
			},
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
	vi.unstubAllEnvs();
	resetProjectTrust();
});

describe("a closed file another program changed (#4535)", () => {
	// Recurrence: Rust `mod`, 10 of 10 false clean. The importer's language has
	// no resolver, so nothing named the changed module.
	it.each(["single", "batch"])(
		"reads the error when pi-lens cannot resolve the import, %s route",
		async (route) => {
			const at = unresolved(`unresolved-${route}`);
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
			const at = project(`deep-${route}`, {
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
		const at = unresolved("deleted");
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

	// Recurrence: #6540 review F14. A move keeps the old mtime, and the record
	// was dropped with the Deleted, so the returning file read as an old first
	// sighting and nothing announced it.
	it("announces a module moved away and back with its old mtime", async () => {
		const at = unresolved("moved-back");
		const ask = () => diagnose({ path: at("main.zed") }, at(""));
		await ask();
		await ask();

		const mark = traceLines(at("")).length;
		fs.renameSync(at("dep.ts"), at("dep.away"));
		expect(await ask()).toContain("Cannot find module './dep'");
		fs.renameSync(at("dep.away"), at("dep.ts"));

		expect(await ask()).toContain(CLEAN);
		await ask();
		expect(eventsFor(at("dep.ts"), mark)).toEqual(["3", "1"]);
	}, 30_000);

	// Recurrence: #6540 review. The look ran before the batch checks, so a call
	// that answers with a refusal had already told the live servers of changes.
	it.each([
		["an empty entry", (file: string) => [file, " "]],
		[
			"too many files",
			(file: string) => Array.from({ length: 101 }, () => file),
		],
	])(
		"sends nothing for a batch refused for %s",
		async (name, paths) => {
			const at = unresolved(`refused-${paths(name).length}`);
			await diagnose({ path: at("main.zed") }, at(""));
			await diagnose({ path: at("main.zed") }, at(""));
			const mark = traceLines(at("")).length;
			write(at("dep.ts"), NEW);

			expect(await diagnose({ paths: paths(at("main.zed")) }, at(""))).toMatch(
				/^paths (accepts at most|must contain)/,
			);
			// Answered after every notice sent before it, so none is still on its way.
			await service.documentSymbol(at("main.zed"));
			const lines = traceLines(at("")).slice(mark);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("textDocument/documentSymbol");
		},
		30_000,
	);

	// A file the walk skips is not one that is gone.
	it("sends no deletion for an import inside a folder the walk skips", async () => {
		const at = project("skipped", {
			"main.ts": 'import { OLD } from "./node_modules/gen";\n',
			"node_modules/gen.ts": OLD,
		});
		await diagnose({ path: at("main.ts") }, at(""));
		await diagnose({ path: at("main.ts") }, at(""));
		await diagnose({ path: at("main.ts") }, at(""));

		expect(
			traceLines(at("")).filter((line) => /^watched .* 3$/.test(line)),
		).toEqual([]);
	}, 30_000);

	it("reads the error when a declaration file changed in the same look", async () => {
		const at = unresolved("both");
		write(at("types.d.ts"), "declare const G: number;\n", true);
		await diagnose({ path: at("main.zed") }, at(""));
		await diagnose({ path: at("main.zed") }, at(""));
		write(at("types.d.ts"), "declare const H: number;\n");
		write(at("dep.ts"), NEW);

		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(GONE);
	}, 30_000);

	// lane: every POSIX lane that is not root; root reads any mode, and win32
	// has no mode bits for chmod 000 to remove.
	it("sends a moved file it cannot read, with one record", async (ctx) => {
		if (process.platform === "win32" || process.getuid?.() === 0)
			ctx.skip("chmod 000 leaves the file readable here");
		const at = unresolved("unreadable");
		await diagnose({ path: at("main.zed") }, at(""));
		await diagnose({ path: at("main.zed") }, at(""));
		resetDegradationLedger();
		const mark = traceLines(at("")).length;
		write(at("dep.ts"), NEW);
		fs.chmodSync(at("dep.ts"), 0o000);
		try {
			await diagnose({ path: at("main.zed") }, at(""));
		} finally {
			fs.chmodSync(at("dep.ts"), 0o644);
		}

		expect(eventsFor(at("dep.ts"), mark)).toEqual(["2"]);
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-unheld-dependency-unreadable")
				.map((entry) => entry.count),
		).toEqual([1]);
	}, 30_000);

	// Recurrence: a server that cached a failed import re-resolves it only for
	// Created (#4320), and nothing named a module only an unresolved import reads.
	it("sends Created for a module born after the server started", async () => {
		// The module does not exist when the server starts, so its birth is the
		// server's lifetime on every filesystem (NTFS tunnels a deleted name's
		// birth time back to the file that held it before the server started).
		const at = project("born", {
			"main.zed": 'import { OLD } from "./dep";\n',
		});
		await diagnose({ path: at("main.zed") }, at(""));

		const mark = traceLines(at("")).length;
		write(at("dep.ts"), OLD);

		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		expect(eventsFor(at("dep.ts"), mark)).toContain("1");
	}, 30_000);

	// Recurrence: #6531 holds an answer on a Created event. An edit of a file the
	// look already knew is Changed only, even written by a rename (a new inode).
	it("sends Changed alone for a known file replaced by a rename", async () => {
		const at = unresolved("renamed");
		await diagnose({ path: at("main.zed") }, at(""));
		await diagnose({ path: at("main.zed") }, at(""));

		const mark = traceLines(at("")).length;
		write(at("dep.tmp"), NEW);
		fs.renameSync(at("dep.tmp"), at("dep.ts"));
		await diagnose({ path: at("main.zed") }, at(""));

		expect(eventsFor(at("dep.ts"), mark)).toEqual(["2"]);
	}, 30_000);
});

// #6637: vendored source folders are always looked, so a watcher that names
// no folder root (plain, catch-all, malformed, unreadable, mid-segment glob)
// still hears of a change there, while node_modules and target stay skipped.
describe("a vendored folder is always looked (#6637)", () => {
	const vendorProject = (name: string) =>
		project(name, {
			"main.zed": 'import { OLD } from "./vendor/dep";\n',
			"vendor/dep.ts": OLD,
		});

	it.each(["plain", "catchall", "malformed", "unreadable", "wildcard"])(
		"tells the server of a vendor change with a %s watcher",
		async (kind) => {
			const at = vendorProject(
				kind === "plain" ? "vendor-plain-6637" : `vendor-${kind}-6637`,
			);
			const ask = () => diagnose({ path: at("main.zed") }, at(""));
			expect(await ask()).toContain(CLEAN);
			const mark = traceLines(at("")).length;
			write(at("vendor/dep.ts"), NEW);

			expect(await ask()).toContain(GONE);
			expect(eventsUnder(at(""), at("vendor/dep.ts"), mark)).toContain("2");
		},
		30_000,
	);

	it.each(["vendor", "vendors", "third_party", "third-party"])(
		"looks in a nested %s folder at any depth",
		async (folder) => {
			const at = project(`vendored-${folder}-6637`, {
				"main.zed": `import { OLD } from "./src/nested/${folder}/dep";\n`,
				[`src/nested/${folder}/dep.ts`]: OLD,
			});
			const ask = () => diagnose({ path: at("main.zed") }, at(""));
			expect(await ask()).toContain(CLEAN);
			const mark = traceLines(at("")).length;
			write(at(`src/nested/${folder}/dep.ts`), NEW);

			expect(await ask()).toContain(GONE);
			expect(
				eventsUnder(at(""), at(`src/nested/${folder}/dep.ts`), mark),
			).toContain("2");
		},
		30_000,
	);

	it.each(["node_modules", "target"])(
		"still skips %s for a catch-all watcher",
		async (folder) => {
			const at = project(`vendor-catchall-skip-${folder}-6637`, {
				"main.zed": `import { OLD } from "./${folder}/dep";\n`,
				[`${folder}/dep.ts`]: OLD,
			});
			const ask = () => diagnose({ path: at("main.zed") }, at(""));
			expect(await ask()).toContain(CLEAN);
			const mark = traceLines(at("")).length;
			write(at(`${folder}/dep.ts`), NEW);

			expect(await ask()).toContain(CLEAN);
			expect(eventsUnder(at(""), at(`${folder}/dep.ts`), mark)).toEqual([]);
		},
		30_000,
	);

	it("counts vendored declarations and tells the server of a change", async () => {
		const at = project("vendored-decl-6637", {
			"main.zed": "declare const use: typeof G_VENDOR;\n",
			"vendor/types.d.ts": "declare const G_VENDOR: number;\n",
		});
		const ask = () => diagnose({ path: at("main.zed") }, at(""));
		expect(await ask()).toContain(CLEAN);
		const mark = traceLines(at("")).length;
		write(at("vendor/types.d.ts"), "declare const G_OTHER: number;\n");

		expect(await ask()).toContain("Cannot find name 'G_VENDOR'");
		expect(eventsUnder(at(""), at("vendor/types.d.ts"), mark)).toContain("2");
	}, 30_000);

	it("keeps a nested project confirmed with a workspace watcher live", async () => {
		const parent = path.join(workspace, "nested-server-6637");
		const at = (file: string) => path.resolve(parent, file);
		write(at("package.json"), "{}", true);
		write(at("main.zed"), "export const root = 1;\n", true);
		write(at("vendor/dep.ts"), OLD, true);
		write(at("pkg-a/package.json"), "{}", true);
		write(at("pkg-a/index.ts"), "export const a = 1;\n", true);
		// Start the workspace server (watching vendor) and the nested server.
		expect(await diagnose({ path: at("main.zed") }, parent)).toContain(CLEAN);
		expect(await diagnose({ path: at("pkg-a/index.ts") }, parent)).toContain(
			CLEAN,
		);
		const answer = await diagnose({ path: at("pkg-a/index.ts") }, parent);
		expect(answer).toContain(CLEAN);
		expect(answer).not.toContain("unconfirmed");
	}, 30_000);
});

describe("a dependency folder outside the project (#6637)", () => {
	const outsideProject = (name: string, link = false) => {
		const projectName = `outside-watch-${name}${link ? "-link-" : "-"}6637`;
		const at = project(projectName, {
			"main.zed": "export const main = 1;\n",
		});
		const real = path.join(workspace, `${projectName}-real`);
		const dep = link ? path.join(workspace, `${projectName}-link`) : real;
		write(path.join(real, "src", "lib.ts"), OLD, true);
		if (link) fs.symlinkSync(real, dep);
		return { at, dep, real };
	};

	it("tells the server of a change in the registered outside folder", async () => {
		const { at, dep } = outsideProject("real");
		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		const mark = traceLines(at("")).length;
		write(path.join(dep, "src", "lib.ts"), NEW);

		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		const uri = pathToFileURL(path.join(dep, "src", "lib.ts")).href;
		expect(
			traceLines(at(""))
				.slice(mark)
				.filter((line) => line === `watched ${uri} 2`),
		).toHaveLength(1);
	}, 30_000);

	it("names a symlinked outside folder with the spelling the server registered", async () => {
		const { at, dep, real } = outsideProject("symlink", true);
		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		const mark = traceLines(at("")).length;
		write(path.join(real, "src", "lib.ts"), NEW);

		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		const registeredUri = pathToFileURL(path.join(dep, "src", "lib.ts")).href;
		const realUri = pathToFileURL(path.join(real, "src", "lib.ts")).href;
		const lines = traceLines(at("")).slice(mark);
		expect(lines).toContain(`watched ${registeredUri} 2`);
		expect(lines).not.toContain(`watched ${realUri} 2`);
	}, 30_000);

	it("resolves dot segments physically when an outside registration crosses a symlink", async () => {
		const at = project("outside-dotdot-6637", {
			"main.zed": "export const main = 1;\n",
		});
		const link = path.join(workspace, "link-dotdot");
		const inner = path.join(workspace, "elsewhere-dotdot", "inner-dotdot");
		const depDir = path.join(workspace, "elsewhere-dotdot", "dep-dotdot");
		fs.mkdirSync(inner, { recursive: true });
		if (!fs.existsSync(link)) fs.symlinkSync(inner, link);
		write(path.join(depDir, "src", "lib.ts"), OLD, true);
		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		const mark = traceLines(at("")).length;
		write(path.join(depDir, "src", "lib.ts"), NEW);

		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		const scannedUri = pathToFileURL(path.join(depDir, "src", "lib.ts")).href;
		const lexicalUri = pathToFileURL(
			path.join(workspace, "dep-dotdot", "src", "lib.ts"),
		).href;
		const lines = traceLines(at("")).slice(mark);
		expect(lines).toContain(`watched ${scannedUri} 2`);
		expect(lines).not.toContain(`watched ${lexicalUri} 2`);
	}, 30_000);
});

// Recurrence: gopls registers `<root>/vendor` also when it is missing, which
// left every file of a go.work project unconfirmed.
describe("a registered folder inside the project that is missing (#6637)", () => {
	it("reads clean, and is admitted once a link appears there", async () => {
		const at = project("missing-vendor-6637", {
			"main.zed": "export const main = 1;\n",
		});
		const ask = () => diagnose({ path: at("main.zed") }, at(""));
		await ask();
		expect(await ask()).not.toContain("unconfirmed");

		const real = path.join(workspace, "missing-vendor-6637-real");
		write(path.join(real, "lib.ts"), OLD, true);
		fs.symlinkSync(real, at("vendor"));
		await ask();
		await ask();
		const mark = traceLines(at("")).length;
		write(path.join(real, "lib.ts"), NEW);
		await ask();

		expect(traceLines(at("")).slice(mark)).toContain(
			"watched " + pathToFileURL(at("vendor/lib.ts")).href + " 2",
		);
	}, 30_000);
});

// Recurrence: pyright `extraPaths` and gopls `replace ../dep` read a sibling
// folder the server never names, so a change there was never sent to it.
describe("a dependency folder only the project config names (#6637)", () => {
	it.each([
		{
			server: "pyright",
			name: "declared-python-6637",
			files: {
				"pyrightconfig.json":
					'{"extraPaths": ["../declared-python-6637-dep"]}\n',
				"main.py": "x = 1\n",
			},
			changed: "depmod.py",
		},
		{
			server: "gopls",
			name: "declared-go-6637",
			files: {
				"go.mod":
					"module example.com/app\n\nreplace example.com/dep => ../declared-go-6637-dep\n",
				"main.go": "package main\n",
			},
			changed: "dep.go",
		},
	])(
		"tells $server of a change in a folder its config names",
		async ({ name, files, changed }) => {
			const at = project(name, files as unknown as Record<string, string>);
			const file = path.join(workspace, name + "-dep", changed);
			write(file, "one\n", true);
			const main = at(Object.keys(files)[1] as string);
			await diagnose({ path: main }, at(""));
			await diagnose({ path: main }, at(""));
			const mark = traceLines(at("")).length;
			write(file, "two, longer\n");

			await diagnose({ path: main }, at(""));

			expect(traceLines(at("")).slice(mark)).toContain(
				"watched " + pathToFileURL(file).href + " 2",
			);
		},
		30_000,
	);
});

describe("a folder both the server and the config name (#6637)", () => {
	// Recurrence: the config's quiet rule taking over a server's folder.
	it("keeps the server's rule", async () => {
		const name = "declared-both-6637";
		const at = project(name, {
			"pyrightconfig.json": `{"extraPaths": ["../${name}-dep"]}\n`,
			"main.py": "x = 1\n",
		});
		for (let i = 0; i < 1030; i++)
			fs.mkdirSync(path.join(workspace, `${name}-dep`, `d${i}`), {
				recursive: true,
			});
		const ask = () => diagnose({ path: at("main.py") }, at(""));
		await ask();

		expect(await ask()).toContain("unconfirmed");
	}, 30_000);
});

describe("what each server is told (#4535)", () => {
	// Recurrence: pyright registers `**`; a catch-all alone would send it every
	// file of the tree, and a type alone every file it did not ask about. #6706:
	// a pattern that names a type is a request for it, handled or not.
	it("names only files a pattern it registered covers", async () => {
		const at = unresolved("types");
		await diagnose({ path: at("main.zed") }, at(""));
		await diagnose({ path: at("main.zed") }, at(""));

		const mark = traceLines(at("")).length;
		write(at("notes.md"), "watched, not handled\n");
		write(at("notes.txt"), "neither watched nor handled\n");
		write(at("other.zed"), "handled, not watched\n");
		write(at("dep.ts"), NEW);
		await diagnose({ path: at("main.zed") }, at(""));

		expect(eventsFor(at("dep.ts"), mark)).toEqual(["2"]);
		// A file no look had seen is told as Changed, then Created (#4320).
		expect(eventsFor(at("notes.md"), mark)).toEqual(["2", "1"]);
		expect(eventsFor(at("notes.txt"), mark)).toEqual([]);
		expect(eventsFor(at("other.zed"), mark)).toEqual([]);
	}, 30_000);

	it("names only files under its own root", async () => {
		const parent = path.join(workspace, "pair");
		const one = unresolved("pair/one");
		const two = unresolved("pair/two");
		await diagnose({ path: one("main.zed") }, parent);
		await diagnose({ path: two("main.zed") }, parent);
		await lookForOutOfBandChanges(parent, "tool_result");

		const mark = traceLines(one("")).length;
		write(two("dep.ts"), NEW);
		await lookForOutOfBandChanges(parent, "tool_result");

		expect(await diagnose({ path: two("main.zed") }, parent)).toContain(GONE);
		expect(
			traceLines(one(""))
				.slice(mark)
				.filter((line) => line.startsWith("watched ")),
		).toEqual([]);
	}, 30_000);

	// #6872: a scanner that registered watchers is looked for too, marked so no
	// answer waits on its root; a dead server is not.
	it("marks a scanner and lists nothing for a dead server", async () => {
		const at = unresolved("roles");
		await diagnose({ path: at("main.zed") }, at(""));
		const real = service
			.closedFileWatchers()
			.find((entry) => entry.client.root === at(""))?.client;
		expect(real).toBeDefined();
		const { clients } = (
			service as unknown as { state: { clients: Map<string, unknown> } }
		).state;
		const aux = Object.create(real ?? null, {
			serverId: { value: "ast-grep" },
		});
		const dead = Object.create(real ?? null, {
			isAlive: { value: () => false },
		});
		clients.set("aux-4535", aux);
		clients.set("dead-4535", dead);
		try {
			const listed = service.closedFileWatchers();
			const marked = (client: unknown) =>
				listed.find((entry) => entry.client === client)?.scanner;
			expect([marked(real), marked(aux), marked(dead)]).toEqual([
				false,
				true,
				undefined,
			]);
		} finally {
			clients.delete("aux-4535");
			clients.delete("dead-4535");
		}
	}, 30_000);

	// Recurrence: a server that registered no watcher watches the disk itself
	// (typescript-language-server), so a tree past the cap says nothing of it.
	it("is unchanged for a server that registered no watcher", async () => {
		withoutBirthTimes();
		const at = unresolved("unwatched-server");
		await diagnose({ path: at("main.zed") }, at(""));
		for (let i = 0; i < 4100; i++) fs.mkdirSync(at(`d${i}`));
		resetDegradationLedger();

		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(CLEAN);
		expect(
			getDegradationSummary().map((entry) => String(entry.kind)),
		).not.toContain("lsp-source-look-capped");

		expect(await eventBeforeOpen(at("dep.ts"), NEW)).toBe(false);
	}, 60_000);
});

describe("the event leaves before the open (#4535)", () => {
	// Recurrence: pyright answers an importer's pull `unchanged` when didOpen of
	// the changed module arrives before its Changed event, 6 of 6 over MCP.
	it("for a file whose bytes are newer than the server", async () => {
		withoutBirthTimes();
		const at = unresolved("order");
		await diagnose({ path: at("main.zed") }, at(""));

		expect(await eventBeforeOpen(at("dep.ts"), NEW)).toBe(true);
	}, 30_000);

	// Recurrence: #271. The first opens of a session coalesce their events; a
	// flush for each would send one notification per opened file.
	it("and stays coalesced for files older than the server", async () => {
		withoutBirthTimes();
		const at = unresolved("coalesced");
		await diagnose({ path: at("main.zed") }, at(""));

		expect(await eventBeforeOpen(at("dep.ts"), OLD)).toBe(false);
	}, 30_000);
});

describe("a file whose project is not the working directory's (#4535)", () => {
	const elsewhere = path.join(workspace, "elsewhere");
	beforeAll(() => fs.mkdirSync(elsewhere, { recursive: true }));

	// Recurrence: MCP with its working directory above the project, 4 of 4 false
	// clean after a new declaration file. The look ran at the working directory.
	it("is looked at under its own server's root", async () => {
		const at = project("outside", {
			"main.ts": "export const a = G_OUT;\n",
			"types.d.ts": "declare const G_OUT: number;\n",
		});
		await diagnose({ path: at("main.ts") }, elsewhere);
		expect(await diagnose({ path: at("main.ts") }, elsewhere)).toContain(CLEAN);

		write(at("types.d.ts"), "declare const G_OTHER: number;\n");

		expect(await diagnose({ path: at("main.ts") }, elsewhere)).toContain(
			"Cannot find name 'G_OUT'",
		);
	}, 30_000);

	it("reads the error at the first look of that root", async () => {
		const at = unresolved("outside-first");
		await diagnose({ path: at("main.zed") }, elsewhere);
		write(at("dep.ts"), NEW);

		expect(await diagnose({ path: at("main.zed") }, elsewhere)).toContain(GONE);
	}, 30_000);

	// Recurrence: rust-analyzer writes `Cargo.lock` as it starts, and the first
	// look at its root read that as an install: every server was started again.
	it("keeps the server that wrote its own lockfile as it started", async () => {
		const at = unresolved("outside-lock");
		await diagnose({ path: at("main.zed") }, elsewhere);
		write(at("package-lock.json"), "{}");

		expect(await diagnose({ path: at("main.zed") }, elsewhere)).toContain(
			CLEAN,
		);
		const starts = traceLines(at("")).filter((line) =>
			line.startsWith("recv initialized"),
		);
		expect(starts).toHaveLength(1);
	}, 30_000);

	it("reads unconfirmed when the look there fails", async () => {
		const at = unresolved("outside-failed");
		await diagnose({ path: at("main.zed") }, elsewhere);
		expect(await diagnose({ path: at("main.zed") }, elsewhere)).toContain(
			CLEAN,
		);
		const spy = vi
			.spyOn(service, "syncClosedFiles")
			.mockRejectedValue(new Error("look failed"));
		try {
			expect(await diagnose({ path: at("main.zed") }, elsewhere)).toContain(
				"or the check failed",
			);
		} finally {
			spy.mockRestore();
		}
	}, 30_000);
});

describe("an unchanged project (#4535)", () => {
	it("gets no event, no send and no pull, and its stored answer serves", async () => {
		const at = unresolved("unchanged");
		write(at("src/deep.ts"), OLD, true);
		const ask = () => diagnose({ paths: [at("main.zed")] }, at(""));
		await ask();
		const mark = traceLines(at("")).length;
		// The first look with a live server: every file is older than it.
		await ask();
		expect(traceLines(at("")).slice(mark)).toEqual([]);

		const reads = vi.spyOn(fsp, "readFile");
		const lists = vi.spyOn(fsp, "readdir");
		try {
			expect(await ask()).toContain("clean=1,");
			expect(reads.mock.calls.filter(([f]) => f === at("dep.ts"))).toEqual([]);
			// Two walks, the stamp's (#6547) and the look's: the project's own root
			// is not looked at a second time.
			expect(lists.mock.calls.filter(([d]) => d === at("src"))).toHaveLength(2);
		} finally {
			reads.mockRestore();
			lists.mockRestore();
		}
		expect(traceLines(at("")).slice(mark)).toEqual([]);
	}, 30_000);

	// Recurrence: a checkout away and back, or a `touch`, moves every stat.
	it("gets no event when stats moved and bytes did not", async () => {
		const at = unresolved("touched");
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
		const at = unresolved("held");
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
		const at = project("burst", {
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

	// Recurrence: the first look of a big tree would read all of it at once, and
	// a touched file it could not read then counts as changed.
	it("reads a bounded amount, the files it already knew first", async () => {
		const at = unresolved("budget");
		await diagnose({ path: at("main.zed") }, at(""));
		await diagnose({ path: at("main.zed") }, at(""));
		for (let i = 0; i < 24; i++) {
			write(at(`a${i}.ts`), "");
			fs.truncateSync(at(`a${i}.ts`), 4 * 1024 * 1024);
			fs.utimesSync(at(`a${i}.ts`), 1, 1);
		}
		const later = Date.now() / 1000 + 5;
		fs.utimesSync(at("dep.ts"), later, later);
		const mark = traceLines(at("")).length;
		const reads = vi.spyOn(fsp, "readFile");
		try {
			await diagnose({ path: at("main.zed") }, at(""));
			const big = reads.mock.calls.filter(([f]) =>
				/^a\d+\.ts$/.test(path.basename(String(f))),
			);
			expect(big.length).toBeGreaterThan(0);
			expect(big.length).toBeLessThanOrEqual(16);
		} finally {
			reads.mockRestore();
		}
		expect(eventsFor(at("dep.ts"), mark)).toEqual([]);
	}, 60_000);

	// Recurrence: a look that could not finish read as "nothing changed". Each
	// row passes one of the two caps.
	it.each([
		["directories", 4100, (i: number) => `d${i}/`],
		["files", 20_010, (i: number) => `src/f${i}.ts`],
	])(
		"reads unconfirmed past its cap on %s, with one record",
		async (what, count, nameOf) => {
			const at = unresolved(`cap-${what}`);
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

	// Recurrence: #6540 review F1. An auxiliary's finding made the answer
	// "not clean", so the mark was not applied and the primary's own line read
	// confirmed clean (real rust-analyzer and typos).
	it("reads unconfirmed past the cap when only an auxiliary has a finding", async (ctx) => {
		if (process.platform === "win32")
			ctx.skip("the auxiliary is a script launched by its shebang");
		const at = project("cap-aux", { "main.ts": "export const a = 1;\n" });
		const single = () => diagnose({ path: at("main.ts") }, at(""), "all");
		const batch = () => diagnose({ paths: [at("main.ts")] }, at(""), "all");
		await single();
		const before = await single();
		expect(before).toContain(CLEAN);
		// #6680: the default auxiliary presentation is the summary, so the
		// auxiliary finding renders as a grouped rule row, not inline.
		expect(before).toContain("Auxiliary summary (1 remaining");
		expect(before).toContain("typos:FAKE1001");
		for (let i = 0; i < 4100; i++) fs.mkdirSync(at(`d${i}`));

		const after = await single();
		expect(after).not.toContain(CLEAN);
		expect(after).toContain("too large to check");
		expect(after).toContain("Auxiliary summary (1 remaining");
		expect(after).toContain("typos:FAKE1001");
		expect(await batch()).toContain("too large to check");
	}, 60_000);

	// Recurrence: the same mark must not hide what the primary did find.
	it("keeps the count of the primary's own findings past the cap", async () => {
		const at = project("cap-own", {
			"main.ts": 'import { NEW } from "./dep";\n',
			"dep.ts": OLD,
		});
		await diagnose({ path: at("main.ts") }, at(""));
		for (let i = 0; i < 4100; i++) fs.mkdirSync(at(`d${i}`));

		const after = await diagnose({ path: at("main.ts") }, at(""));
		expect(after).toMatch(/: 1 diagnostic, unconfirmed .*too large to check/);
		expect(after).toContain("has no exported member 'NEW'");
	}, 60_000);

	// Recurrence: #6540 review F4. A folder that lists no names hid a changed
	// module, and the look counted as complete (`chmod 111`, real rust-analyzer).
	it("reads unconfirmed while a folder cannot be listed", async (ctx) => {
		if (process.platform === "win32" || process.getuid?.() === 0)
			ctx.skip("chmod 111 leaves the folder listable here");
		const at = project("unlistable", {
			"main.zed": 'import { OLD } from "./sub/dep";\n',
			"sub/dep.ts": OLD,
		});
		const ask = () => diagnose({ path: at("main.zed") }, at(""));
		await ask();
		expect(await ask()).toContain(CLEAN);
		const mark = traceLines(at("")).length;
		fs.chmodSync(at("sub"), 0o111);
		try {
			write(at("sub/dep.ts"), NEW);
			expect(await ask()).toContain("or the check failed");
			// Not read is not deleted.
			expect(traceLines(at("")).slice(mark).join()).not.toMatch(/dep\.ts 3/);
		} finally {
			fs.chmodSync(at("sub"), 0o755);
		}
		expect(await ask()).toContain(GONE);
	}, 30_000);

	// Recurrence: #6540 review F10. One unrelated folder nobody can enter (a
	// database volume, mode 000) made every answer of the project unconfirmed.
	it("reads past a folder it can neither list nor enter", async (ctx) => {
		if (process.platform === "win32" || process.getuid?.() === 0)
			ctx.skip("chmod 000 leaves the folder readable here");
		const at = unresolved("sealed");
		fs.mkdirSync(at("data"));
		const ask = () => diagnose({ path: at("main.zed") }, at(""));
		await ask();
		fs.chmodSync(at("data"), 0o000);
		try {
			expect(await ask()).toContain(CLEAN);
			write(at("dep.ts"), NEW);
			expect(await ask()).toContain(GONE);
		} finally {
			fs.chmodSync(at("data"), 0o755);
		}
	}, 30_000);

	it.each([
		["EACCES", "or the check failed"],
		["ENOENT", CLEAN],
	])(
		"tells a folder it cannot list from one that is gone, %s",
		async (code, wanted) => {
			const at = unresolved(`listing-${code}`);
			fs.mkdirSync(at("sub"));
			await diagnose({ path: at("main.zed") }, at(""));
			const real = fsp.readdir.bind(fsp);
			// Host boundary: the file system's answer for one folder.
			const spy = vi.spyOn(fsp, "readdir").mockImplementation((async (
				target: string,
				...rest: never[]
			) => {
				if (target === at("sub"))
					throw Object.assign(new Error(code), { code });
				return real(target, ...rest);
			}) as never);
			try {
				expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(
					wanted,
				);
			} finally {
				spy.mockRestore();
			}
		},
		30_000,
	);

	// Both of the walk's own checks read a declaration file, one reads a source.
	it.each(["types.d.ts", "dep.ts"])(
		"reads unconfirmed when %s cannot be statted, naming it once",
		async (file) => {
			const at = project(`unstattable-${file}`, {
				"main.zed": 'import { OLD } from "./dep";\n',
				"dep.ts": OLD,
				"types.d.ts": "declare const T: 1;\n",
			});
			await diagnose({ path: at("main.zed") }, at(""));
			const statSync = fs.statSync.bind(fs);
			const stat = fsp.stat.bind(fsp);
			const failing =
				(real: (...args: never[]) => unknown) =>
				(...args: unknown[]) => {
					if (args[0] === at(file))
						throw Object.assign(new Error("EIO"), { code: "EIO" });
					return real(...(args as never[]));
				};
			// Host boundary: the file system's answer for one file.
			const spies = [
				vi.spyOn(fs, "statSync").mockImplementation(failing(statSync) as never),
				vi.spyOn(fsp, "stat").mockImplementation(failing(stat) as never),
			];
			syncBuiltinESMExports();
			resetDegradationLedger();
			try {
				expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(
					"or the check failed",
				);
			} finally {
				for (const spy of spies) spy.mockRestore();
				syncBuiltinESMExports();
			}
			expect(
				getDegradationSummary()
					.filter((entry) => entry.kind === "lsp-declaration-walk-unreadable")
					.map((entry) => JSON.stringify(entry.latestReasons)),
			).toEqual([expect.stringContaining("and 1 unreadable file(s)")]);
		},
		30_000,
	);

	// Recurrence: a look that does not walk (pi's, on a tool call) runs while the
	// answer still waits for another root's walk. It must neither undo what the
	// walk saw nor vouch for a root nothing walked.
	it.each([
		["keeps the walk's verdict", true, false],
		["vouches for nothing unwalked", false, true],
	])("%s across a look that does not walk", async (name, walked, stale) => {
		const root = path.join(workspace, `carry-${String(walked)}`);
		const slow = path.join(workspace, `slow-${String(walked)}`);
		const rootKey = normalizeMapKey(root);
		for (const dir of [root, slow]) fs.mkdirSync(dir, { recursive: true });
		const home = vi
			.spyOn(os, "homedir")
			.mockReturnValue(walked ? "/nowhere" : root);
		syncBuiltinESMExports();
		const real = fsp.readdir.bind(fsp);
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const spy = vi.spyOn(fsp, "readdir").mockImplementation((async (
			target: string,
			...rest: never[]
		) => {
			if (target === slow) await held;
			return real(target, ...rest);
		}) as never);
		try {
			const answer = lookBeforeAnswer(slow, [root], {
				livePrimaryClientRoots: () => [
					{ root: rootKey, spawnedAt: Date.now() },
				],
				closedFileWatchers: () => [
					{
						client: undefined as never,
						root: rootKey,
						launchedAt: 0,
						serves: () => true,
						wants: () => true,
					},
				],
			});
			await lookForOutOfBandChanges(root, "tool_call");
			await lookForOutOfBandChanges(root, "tool_call");
			release();
			const { mayBeStale } = await answer;
			expect(mayBeStale(path.join(root, "a.ts")), name).toBe(stale);
		} finally {
			release();
			spy.mockRestore();
			home.mockRestore();
			syncBuiltinESMExports();
		}
	});

	// Recurrence: #6566 round 4. The stamp's walk took no abort, so a cancelled
	// call waited for its whole length and then swept every held document.
	it("lets go of a walk, and sweeps nothing, once its caller aborts", async () => {
		const slow = path.join(workspace, "aborted-walk");
		fs.mkdirSync(path.join(slow, ".git"), { recursive: true });
		let walkEnded = false;
		const abort = new AbortController();
		const spy = vi.spyOn(fsp, "readdir").mockImplementation((async () => {
			abort.abort();
			// Ends by itself, so a call that waits for it fails and hangs nothing.
			for (let turn = 0; turn < 50; turn++) await setImmediate();
			walkEnded = true;
			return [];
		}) as never);
		syncBuiltinESMExports();
		const sweepDocumentDrift = vi.fn();
		try {
			const { diskStamp } = await lookBeforeAnswer(
				slow,
				[slow],
				{ sweepDocumentDrift },
				abort.signal,
			);
			expect(walkEnded).toBe(false);
			expect(diskStamp).toBeUndefined();
			expect(sweepDocumentDrift).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
			syncBuiltinESMExports();
		}
	});

	// Recurrence: #6566 round 4. `wasClean` threw on a file it could not stat,
	// and the whole call failed with it.
	// lane: every POSIX lane that is not root; win32 has no mode bits.
	it("answers for the others when one stored file cannot be read", async (ctx) => {
		if (process.platform === "win32" || process.getuid?.() === 0)
			ctx.skip("chmod 000 leaves the folder readable here");
		const at = project("unreadable", { "locked/a.ts": OLD, "b.ts": OLD });
		const ask = () =>
			diagnose({ paths: [at("locked/a.ts"), at("b.ts")] }, at(""));
		expect(await ask()).toContain("clean=2,");
		fs.chmodSync(at("locked"), 0o000);
		try {
			expect(await ask()).toContain("clean=1,");
		} finally {
			fs.chmodSync(at("locked"), 0o755);
		}
	}, 60_000);

	// Recurrence: the batch route served and recorded a clean entry for a file
	// the look could not vouch for, so it stayed clean once the tree shrank.
	it("neither serves nor records a stored answer past the cap", async () => {
		const at = unresolved("cap-cache");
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
		// Process boundary: ten live servers, as the service reports them. The
		// service normalizes each root they are keyed under.
		const watchers = roots.map(({ root }) => ({
			client: undefined as never,
			root: normalizeMapKey(root),
			launchedAt: 0,
			serves: (file: string) => file.endsWith(".ts"),
			wants: (file: string) => file.endsWith(".ts"),
		}));
		const many = path.join(workspace, "many");
		// A project of its own, so the stamp's walk is this folder only.
		fs.mkdirSync(path.join(many, ".git"));
		const look = (live: typeof roots, cwd = "") =>
			lookBeforeAnswer(path.join(many, cwd), [many], {
				livePrimaryClientRoots: () =>
					live.map(({ root, spawnedAt }) => ({
						root: normalizeMapKey(root),
						spawnedAt,
					})),
				closedFileWatchers: () => watchers,
			});
		// An earlier look at the two vouches for nothing now.
		await look(roots.slice(8));
		const { mayBeStale, diskStamp } = await look(roots);

		expect(
			roots.map(({ root }) => mayBeStale(path.join(root, "a.ts"))),
		).toEqual([...Array(8).fill(false), true, true]);
		expect(mayBeStale(path.join(roots[9]?.root ?? "", "a.md"))).toBe(false);
		// #6547: so no stored answer of this project is replayed, and those of a
		// project with no such root still are.
		expect(diskStamp).toBeUndefined();
		fs.mkdirSync(path.join(many, "r0", ".git"));
		expect((await look(roots, "r0")).diskStamp).toBeDefined();
		expect(
			getDegradationSummary()
				.filter((entry) => entry.kind === "lsp-source-look-capped")
				.map((entry) => entry.count),
		).toEqual([1]);
	});
});

describe("a file its server holds open that is gone (#4535)", () => {
	const MISSING = "Cannot find module './dep'";
	/** An importer and its module, both open on the server and read clean. */
	async function held(name: string, dep = "dep.ts") {
		const at = project(name, {
			"main.zed": `import { OLD } from "./${dep.replace(/\.ts$/, "")}";\n`,
			[dep]: OLD,
		});
		const ask = (cwd = at("")) => diagnose({ path: at("main.zed") }, cwd);
		await ask();
		// A look records the module while it is still closed.
		await ask();
		await service.touchFile(at(dep), OLD, {
			diagnostics: "document",
			source: "hold-4535",
		});
		expect(await ask()).toContain(CLEAN);
		const from = traceLines(at("")).length;
		const uri = pathToFileURL(at(dep)).href;
		return {
			at,
			ask,
			events: () =>
				traceLines(at(""))
					.slice(from)
					.flatMap((line) =>
						line.startsWith(`watched ${uri} `) ? [line.slice(-1)] : [],
					),
			closes: () =>
				traceLines(at(""))
					.slice(from)
					.filter((line) => line === `recv textDocument/didClose ${uri}`)
					.length,
		};
	}

	// Recurrence: #6540 review F11. The look skipped open documents, so the
	// server answered the importer from the text of a file that was gone.
	// `unwatched-*` is typescript-language-server's shape: no registered watcher.
	it.each(["single", "batch", "unwatched-single", "unwatched-batch"])(
		"reads the missing module, told once, %s",
		async (route) => {
			const { at, ask, events, closes } = await held(`${route}-gone`);
			const answer = () =>
				diagnose(
					route.endsWith("single")
						? { path: at("main.zed") }
						: { paths: [at("main.zed")] },
					at(""),
				);
			await answer();
			fs.unlinkSync(at("dep.ts"));

			expect(await answer()).toContain(MISSING);
			expect(await answer()).toContain(MISSING);
			expect(events()).toEqual(["3"]);
			expect(closes()).toBe(1);

			write(at("dep.ts"), OLD);
			await service.touchFile(at("dep.ts"), OLD, {
				diagnostics: "document",
				source: "reopen-4535",
			});
			expect(await ask()).toContain(CLEAN);
		},
		30_000,
	);

	it("is told once when two roots are looked at", async () => {
		const { at, ask, events, closes } = await held("gone-roots", "in/dep.ts");
		fs.unlinkSync(at("in/dep.ts"));

		expect(await ask(at("in"))).toContain("Cannot find module './in/dep'");
		expect(events()).toEqual(["3"]);
		expect(closes()).toBe(1);
	}, 30_000);

	it("is no deletion once the file is written again", async () => {
		const { at, ask, events, closes } = await held("gone-back");
		fs.unlinkSync(at("dep.ts"));
		write(at("dep.ts"), OLD);

		expect(await ask()).toContain(CLEAN);
		expect(events()).not.toContain("3");
		expect(closes()).toBe(0);
	}, 30_000);

	// The agent's own `rm` announces the file itself (#1668). Recurrence: the
	// record of the closed module outlived that event, so the next look sent a
	// second one.
	it("is told once when the agent deleted it", async () => {
		const { at, ask, events, closes } = await held("gone-agent");
		const batch = () => diagnose({ paths: [at("main.zed")] }, at(""));
		await batch();
		fs.unlinkSync(at("dep.ts"));
		await service.notifyExternalFileChange(at("dep.ts"), 3);
		// Any batch sends what waits for the debounce window.
		service.notifyOutOfBandFileChanges([{ filePath: at("a.ts"), type: 2 }]);

		expect(await batch()).toContain(MISSING);
		expect(await ask()).toContain(MISSING);
		expect(events()).toEqual(["3"]);
		expect(closes()).toBe(1);
	}, 30_000);

	// Recurrence: two looks that end in one tick. The first one's close is still
	// on its way, so the document reads open to the second.
	it("is told once when a second look ends before the close is sent", async () => {
		const { at, ask, events, closes } = await held("gone-tick");
		fs.unlinkSync(at("dep.ts"));
		service.sendGoneDocuments(at(""));
		service.sendGoneDocuments(at(""));

		expect(await ask()).toContain(MISSING);
		expect(events()).toEqual(["3"]);
		expect(closes()).toBe(1);
	}, 30_000);

	// A deletion costs the stored answers under its own root, an edit none here.
	it.each(["another project's deletion", "an announced edit"])(
		"leaves the stored answers after %s",
		async (cause) => {
			const edit = cause === "an announced edit";
			const name = edit ? "edit" : "other";
			const one = await held(`${name}-one`);
			const two = await held(`${name}-two`);
			const batch = () => diagnose({ paths: [two.at("main.zed")] }, two.at(""));
			await batch();
			await batch();
			const mark = traceLines(two.at("")).length;
			if (edit) await service.notifyExternalFileChange(two.at("dep.ts"), 2);
			else {
				// An earlier case may have left a server at the folder above both,
				// whose answers a deletion here does concern.
				const { clients } = (
					service as unknown as {
						state: { clients: Map<string, { root: string }> };
					}
				).state;
				const above = [...clients].filter(([, { root }]) => root === workspace);
				for (const [key] of above) clients.delete(key);
				fs.unlinkSync(one.at("dep.ts"));
				service.sendGoneDocuments(one.at(""));
				for (const [key, client] of above) clients.set(key, client);
			}

			expect(await batch()).toContain("clean=1,");
			expect(
				traceLines(two.at(""))
					.slice(mark)
					.filter((line) => line.startsWith("recv textDocument/")),
			).toEqual([]);
		},
		30_000,
	);

	// Recurrence: #6540 review F14, the open document.
	it("announces an open file moved away and back with its old mtime", async () => {
		const { at, ask, events, closes } = await held("gone-moved");
		fs.renameSync(at("dep.ts"), at("dep.away"));
		expect(await ask()).toContain(MISSING);
		fs.renameSync(at("dep.away"), at("dep.ts"));

		expect(await ask()).toContain(CLEAN);
		await ask();
		expect(events()).toEqual(["3", "1"]);
		expect(closes()).toBe(1);
	}, 30_000);

	// Not readable is not gone.
	it("gets nothing when its folder is sealed", async (ctx) => {
		if (process.platform === "win32" || process.getuid?.() === 0)
			ctx.skip("chmod 000 leaves the folder readable here");
		const { at, ask, events, closes } = await held("gone-sealed", "in/dep.ts");
		fs.unlinkSync(at("in/dep.ts"));
		fs.chmodSync(at("in"), 0o000);
		try {
			await ask();
			expect(events()).toEqual([]);
			expect(closes()).toBe(0);
		} finally {
			fs.chmodSync(at("in"), 0o755);
		}
		expect(await ask()).toContain("Cannot find module './in/dep'");
	}, 30_000);
});

describe("two looked-at roots over one tree (#4535)", () => {
	const nested = (name: string) =>
		project(name, {
			"main.ts": "export const a = G_NEST;\n",
			"in/types.d.ts": "declare const G_NEST: number;\n",
		});
	const events = (at: (file: string) => string, from: number) =>
		traceLines(at(""))
			.slice(from)
			.flatMap((line) =>
				line.startsWith(`watched ${pathToFileURL(at("in/types.d.ts")).href} `)
					? [line.slice(-1)]
					: [],
			);

	// Recurrence: #6540 review F2, a working directory inside the server's root.
	// The look at each root sent the change to the same server.
	it("send each change once, whichever root's look finds it first", async () => {
		const at = nested("nested");
		const ask = () => diagnose({ path: at("main.ts") }, at("in"));
		await ask();
		expect(await ask()).toContain(CLEAN);

		let mark = traceLines(at("")).length;
		write(at("in/types.d.ts"), "declare const G_NEW: number;\n");
		expect(await ask()).toContain("Cannot find name 'G_NEST'");
		expect(events(at, mark)).toEqual(["2"]);

		// pi's look on the tool call finds it before the tool's own two do.
		mark = traceLines(at("")).length;
		write(at("in/types.d.ts"), "declare const G_NEST: 1;\n");
		await lookForOutOfBandChanges(at("in"), "tool_result");
		expect(await ask()).toContain(CLEAN);
		expect(events(at, mark)).toEqual(["2"]);

		mark = traceLines(at("")).length;
		fs.rmSync(at("in/types.d.ts"));
		expect(await ask()).toContain("Cannot find name 'G_NEST'");
		expect(events(at, mark)).toEqual(["3"]);
	}, 60_000);

	// Recurrence: #5501. A server still starting when the change went out read
	// the old bytes; the second root's look is what reaches it.
	it("send it again to a server that joined after the first send", async () => {
		const at = nested("nested-late");
		const ask = () => diagnose({ path: at("main.ts") }, at("in"));
		await ask();
		await ask();
		const { clients } = (
			service as unknown as { state: { clients: Map<string, object> } }
		).state;
		const live = [...clients.entries()].find(
			([, client]) => (client as { root?: string }).root === at(""),
		);
		expect(live).toBeDefined();
		const [key, client] = live as [string, object];
		write(at("in/types.d.ts"), "declare const G_NEW: number;\n");
		clients.delete(key);
		try {
			await lookForOutOfBandChanges(at("in"), "tool_result");
		} finally {
			clients.set(key, client);
		}

		expect(await ask()).toContain("Cannot find name 'G_NEST'");
	}, 60_000);

	// Recurrence: the second look's own cache refusal went with its event, so a
	// stored answer outside the first root stayed clean.
	it("refuse the stored answers under both roots", async () => {
		const at = nested("nested-cache");
		const ask = () => diagnose({ paths: [at("main.ts")] }, at("in"));
		await ask();
		expect(await ask()).toContain("clean=1,");
		write(at("in/types.d.ts"), "declare const G_NEW: number;\n");

		expect(await ask()).toContain("Cannot find name 'G_NEST'");
	}, 60_000);
});

describe("a write that lands during the look (#4535)", () => {
	/** Runs `during` once, when the look has the stat of `file`, not its bytes. */
	function beforeRead(file: string, during: () => void) {
		const real = fsp.readFile.bind(fsp);
		let ran = false;
		// Host boundary: the file system, at the moment another process writes.
		return vi.spyOn(fsp, "readFile").mockImplementation((async (
			target: string,
			...rest: never[]
		) => {
			if (target === file && !ran) {
				ran = true;
				during();
			}
			return real(target, ...rest);
		}) as never);
	}

	// Recurrence: the record paired the new bytes' hash with a stat taken
	// before them, so the next look compared equal and sent nothing.
	it("is sent by the next look", async () => {
		const at = unresolved("midread");
		await diagnose({ path: at("main.zed") }, at(""));
		const spy = beforeRead(at("dep.ts"), () => write(at("dep.ts"), NEW));
		try {
			await lookForOutOfBandChanges(at(""), "tool_result");
		} finally {
			spy.mockRestore();
		}
		expect(await diagnose({ path: at("main.zed") }, at(""))).toContain(GONE);
	}, 30_000);

	// Recurrence: #4742's double send. Another sender delivered the change while
	// the look was reading it.
	it("is not sent twice when another sender delivered it", async () => {
		const at = unresolved("delivered");
		await diagnose({ path: at("main.zed") }, at(""));
		await diagnose({ path: at("main.zed") }, at(""));
		const mark = traceLines(at("")).length;
		write(at("dep.ts"), NEW);
		const spy = beforeRead(at("dep.ts"), () =>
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

/**
 * #6660 round 2: a returning path carries its event directly to every live
 * client, without relying on the bounded appearance cache or on a client's
 * per-path announced memory.
 */
describe("a returned path reaches every live client (#6660 r2)", () => {
	function serverShim(
		name: string,
		traceFile: string,
		options: {
			watchGlobs?: string;
			watchKind?: number;
			didCreate?: boolean;
		} = {},
	): string {
		const shim = path.join(workspace, `r2-shim-${name}.mjs`);
		fs.writeFileSync(
			shim,
			[
				'process.env.FAKE_LSP_CLOSED_FILE_CACHE = "1";',
				...(options.watchGlobs
					? [
							`process.env.FAKE_LSP_WATCH_GLOBS = ${JSON.stringify(options.watchGlobs)};`,
						]
					: []),
				...(options.watchKind !== undefined
					? [`process.env.FAKE_LSP_WATCH_KIND = "${options.watchKind}";`]
					: []),
				...(options.didCreate
					? ['process.env.FAKE_LSP_DID_CREATE = "true";']
					: []),
				`process.env.FAKE_LSP_TRACE_FILE = ${JSON.stringify(traceFile)};`,
				`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
				"",
			].join("\n"),
		);
		return shim;
	}

	function projectConfig(
		root: string,
		servers: Record<string, { shim: string; extensions?: string[] }>,
		options: {
			overrides?: Record<string, { command: string[] }>;
			disabledServers?: string[];
		} = {},
	): void {
		write(path.join(root, "package.json"), "{}\n", true);
		write(
			path.join(root, ".pi-lens", "lsp.json"),
			JSON.stringify({
				servers: Object.fromEntries(
					Object.entries(servers).map(([id, server]) => [
						id,
						{
							name: id,
							extensions: server.extensions ?? [".ts"],
							command: process.execPath,
							args: [server.shim],
							rootMarkers: ["package.json"],
						},
					]),
				),
				...(options.overrides ? { serverOverrides: options.overrides } : {}),
				disabledServers: options.disabledServers ?? [
					"typescript",
					"deno",
					"python",
					"python-jedi",
					"opengrep",
					"ast-grep",
					"typos",
				],
			}),
		);
	}

	it("delivers one Created to a watching primary and an unwatched auxiliary", async () => {
		const root = setupTestEnvironment(PREFIX).tmpDir;
		fs.mkdirSync(traces, { recursive: true });
		const primaryTrace = path.join(traces, "r2-two-primary.log");
		const auxTrace = path.join(traces, "r2-two-aux.log");
		projectConfig(
			root,
			{
				"r2-primary": {
					shim: serverShim("two-primary", primaryTrace, {
						watchGlobs: "**/*.ts",
					}),
				},
			},
			{
				overrides: {
					typos: {
						command: [process.execPath, serverShim("two-aux", auxTrace)],
					},
				},
				disabledServers: [
					"typescript",
					"deno",
					"python",
					"python-jedi",
					"opengrep",
					"ast-grep",
				],
			},
		);
		const main = path.join(root, "main.ts");
		const dep = path.join(root, "dep.ts");
		write(main, 'import { OLD } from "./dep";\nexport const x = OLD;\n', true);
		await initLSPConfig(root);
		await diagnose({ path: main }, root, "all");
		write(dep, "export const OLD = 1;\n");
		await diagnose({ path: main }, root, "all");
		const del1 = traceAt(primaryTrace).length;
		fs.unlinkSync(dep);
		await diagnose({ path: main }, root, "all");
		expect(eventsAt(primaryTrace, dep, del1)).toContain("3");
		const ret1 = traceAt(primaryTrace).length;
		const ret2 = traceAt(auxTrace).length;
		write(dep, "export const OLD = 1;\n");
		await diagnose({ path: main }, root, "all");
		expect(eventsAt(primaryTrace, dep, ret1)).toEqual(["1"]);
		expect(eventsAt(auxTrace, dep, ret2)).toEqual(["1"]);
		await diagnose({ path: main }, root, "all");
		expect(eventsAt(primaryTrace, dep, ret1)).toEqual(["1"]);
		expect(eventsAt(auxTrace, dep, ret2)).toEqual(["1"]);
	}, 60_000);

	it("delivers one Changed after a pi-written return is evicted by the open cap", async () => {
		const savedCap = process.env.PI_LENS_LSP_OPEN_DOCUMENT_CAP;
		process.env.PI_LENS_LSP_OPEN_DOCUMENT_CAP = "2";
		try {
			const root = setupTestEnvironment(PREFIX).tmpDir;
			const traceFile = path.join(traces, "r2-open-cap.log");
			projectConfig(root, {
				"r2-cap": {
					shim: serverShim("open-cap", traceFile, {
						watchGlobs: "**/*.ts",
					}),
				},
			});
			const dep = path.join(root, "dep.ts");
			const user = path.join(root, "user.ts");
			const other1 = path.join(root, "other1.ts");
			const other2 = path.join(root, "other2.ts");
			write(
				user,
				'import { NEW } from "./dep";\nexport const u = NEW;\n',
				true,
			);
			write(dep, "export const OLD = 1;\n", true);
			write(other1, "export const a = 1;\n", true);
			write(other2, "export const b = 1;\n", true);
			await initLSPConfig(root);
			await diagnose({ path: user }, root);
			await diagnose({ path: user }, root);
			fs.unlinkSync(dep);
			await diagnose({ path: user }, root);

			const writeMark = traceAt(traceFile).length;
			const content = "export const NEW = 1;\n";
			write(dep, content);
			await service.touchFile(dep, content, {
				diagnostics: "none",
				source: "write-6660-r2",
			});
			// touchFile's return does not await the queued watched-files flush, and
			// the fake server writes its trace after it reads the event: wait for
			// the line before reading the trace.
			await waitFor(
				() => eventsAt(traceFile, dep, writeMark),
				(lines) => lines.length > 0,
				{ timeoutMs: 1_000, yieldControl: () => setImmediate() },
			);
			expect(eventsAt(traceFile, dep, writeMark)).toEqual(["1"]);
			expect(service.getStampedPaths()).toContain(normalizeMapKey(dep));

			await service.touchFile(other1, fs.readFileSync(other1, "utf8"), {
				diagnostics: "none",
				source: "open-6660-r2",
			});
			await service.touchFile(other2, fs.readFileSync(other2, "utf8"), {
				diagnostics: "none",
				source: "open-6660-r2",
			});
			const depKey = normalizeMapKey(dep);
			const openPaths = await waitFor(
				() => service.getOpenDocumentPaths(root),
				(paths) => !paths.includes(depKey),
				{ timeoutMs: 2_000, yieldControl: () => setImmediate() },
			);
			expect(openPaths).not.toContain(depKey);

			const editMark = traceAt(traceFile).length;
			write(dep, "export const NEW = 2;\n");
			await diagnose({ path: user }, root);
			expect(eventsAt(traceFile, dep, editMark)).toEqual(["2"]);
		} finally {
			if (savedCap === undefined)
				delete process.env.PI_LENS_LSP_OPEN_DOCUMENT_CAP;
			else process.env.PI_LENS_LSP_OPEN_DOCUMENT_CAP = savedCap;
		}
	}, 60_000);

	it("returns 1,026 files Created when the appearance cache would evict an early one", async () => {
		const root = setupTestEnvironment(PREFIX).tmpDir;
		const traceFile = path.join(traces, "r2-many-files.log");
		projectConfig(root, {
			"r2-many": {
				shim: serverShim("many", traceFile, { watchGlobs: "**/*.ts" }),
			},
		});
		const user = path.join(root, "user.ts");
		write(user, "export const u = 1;\n", true);
		const files = Array.from({ length: 1026 }, (_, index) =>
			path.join(root, `f_${String(index).padStart(4, "0")}.ts`),
		);
		for (const file of files) write(file, "export const v = 0;\n", true);
		await initLSPConfig(root);
		await diagnose({ path: user }, root);
		await diagnose({ path: user }, root);
		for (const file of files) fs.unlinkSync(file);
		await diagnose({ path: user }, root);

		for (const file of files) write(file, "export const v = 1;\n");
		const mark = traceAt(traceFile).length;
		await withOldBirthFor(
			(filePath) => filePath.startsWith(`${root}${path.sep}f_`),
			Date.now() - 60_000,
			async () => {
				await diagnose({ path: user }, root);
			},
		);
		const returned = traceAt(traceFile)
			.slice(mark)
			.filter((line) => /^watched .*\/f_\d{4}\.ts 1$/.test(line));
		expect(returned).toHaveLength(1026);
		expect(eventsAt(traceFile, files[0]!, mark)).toEqual(["1"]);
		expect(eventsAt(traceFile, files[1025]!, mark)).toEqual(["1"]);
	}, 120_000);

	it("sends Changed for an unopened returned file on skipUnopenedCreatedWatch", async () => {
		const root = setupTestEnvironment(PREFIX).tmpDir;
		const traceFile = path.join(traces, "r2-kotlin-skip.log");
		projectConfig(root, {
			"r2-kotlin-peer": {
				shim: serverShim("kotlin-peer", path.join(traces, "r2-peer.log"), {}),
			},
			// The built-in server, with its launcher replaced. It keeps its own
			// extensions, so a Kotlin file starts it.
			kotlin: {
				shim: serverShim("kotlin-skip", traceFile, {
					watchGlobs: "**/*.ts",
				}),
			},
		});
		const main = path.join(root, "main.ts");
		const dep = path.join(root, "dep.ts");
		write(main, 'import { OLD } from "./dep";\nexport const x = OLD;\n', true);
		write(dep, "export const OLD = 1;\n", true);
		const kotlin = path.join(root, "Main.kt");
		write(path.join(root, "build.gradle.kts"), "\n", true);
		write(kotlin, "fun main() {}\n", true);
		await initLSPConfig(root);
		await diagnose({ path: kotlin }, root);
		await diagnose({ path: main }, root);
		await diagnose({ path: main }, root);
		const delMark = traceAt(traceFile).length;
		fs.unlinkSync(dep);
		await diagnose({ path: main }, root);
		expect(eventsAt(traceFile, dep, delMark)).toContain("3");
		const mark = traceAt(traceFile).length;
		write(dep, "export const OLD = 1;\n");
		await diagnose({ path: main }, root);
		expect(eventsAt(traceFile, dep, mark)).toEqual(["2"]);
	}, 60_000);

	it("sends Changed to a watcher that takes only Change events", async () => {
		const root = setupTestEnvironment(PREFIX).tmpDir;
		const traceFile = path.join(traces, "r2-change-only.log");
		projectConfig(root, {
			"r2-change-only": {
				shim: serverShim("change-only", traceFile, {
					watchGlobs: "**/*.ts",
					watchKind: 2,
				}),
			},
		});
		const main = path.join(root, "main.ts");
		const dep = path.join(root, "dep.ts");
		write(main, 'import { OLD } from "./dep";\nexport const x = OLD;\n', true);
		write(dep, "export const OLD = 1;\n", true);
		await initLSPConfig(root);
		await diagnose({ path: main }, root);
		await diagnose({ path: main }, root);
		const delMark = traceAt(traceFile).length;
		fs.unlinkSync(dep);
		await diagnose({ path: main }, root);
		expect(eventsAt(traceFile, dep, delMark)).toContain("3");
		const mark = traceAt(traceFile).length;
		write(dep, "export const OLD = 1;\n");
		await diagnose({ path: main }, root);
		expect(eventsAt(traceFile, dep, mark)).toEqual(["2"]);
	}, 60_000);

	it("sends didCreateFiles for a returned path whose watcher kind yields Changed", async () => {
		const root = setupTestEnvironment(PREFIX).tmpDir;
		const traceFile = path.join(traces, "r2-change-only-didcreate.log");
		projectConfig(root, {
			"r2-change-only-didcreate": {
				shim: serverShim("change-only-didcreate", traceFile, {
					watchGlobs: "**/*.ts",
					watchKind: 2,
					didCreate: true,
				}),
			},
		});
		const main = path.join(root, "main.ts");
		const dep = path.join(root, "dep.ts");
		write(main, 'import { OLD } from "./dep";\nexport const x = OLD;\n', true);
		write(dep, "export const OLD = 1;\n", true);
		await initLSPConfig(root);
		await diagnose({ path: main }, root);
		await diagnose({ path: main }, root);
		fs.unlinkSync(dep);
		await diagnose({ path: main }, root);
		const mark = traceAt(traceFile).length;
		write(dep, "export const OLD = 1;\n");
		await diagnose({ path: main }, root);
		expect(eventsAt(traceFile, dep, mark)).toEqual(["2"]);
		const created = `created ${pathToFileURL(dep).href}`;
		await waitFor(
			() => traceAt(traceFile).slice(mark),
			(lines) => lines.includes(created),
			{ timeoutMs: 1_000, yieldControl: () => setImmediate() },
		);
		expect(
			traceAt(traceFile)
				.slice(mark)
				.filter((line) => line.startsWith("created ")),
		).toEqual([created]);
	}, 60_000);
});
