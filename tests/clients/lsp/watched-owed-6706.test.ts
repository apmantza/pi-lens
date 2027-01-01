// flake-shape: real-process-spawn — who is told is read off live clients over the real wire; a hand-rolled client double would copy LSPClientInfo
/**
 * #6706: a language server is told of every changed file a watcher it
 * registered covers, not only of files its own extensions name.
 *
 * Recurrence it prevents: after pi wrote `a.ts`, a live svelte server that had
 * registered `**\/*.{ts,...}` got nothing and read its importer clean.
 *
 * Real `LSPService` and clients over a stdio wire against the shared fake. The
 * server `lang` handles `.dep`; the server `watcher` handles `.imp` and
 * registers the watchers its project's `watchers.json` names.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createLSPClient } from "../../../clients/lsp/client.js";
import type { LSPService } from "../../../clients/lsp/index.js";
import { lookBeforeAnswer } from "../../../clients/out-of-band-changes.js";
import { notePathAppeared } from "../../../clients/path-birth.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { spawnFakeLspServer } from "../../support/fake-lsp-server.js";
import { waitFor } from "../interleaving-kit.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../test-utils.js";

const PREFIX = "pi-lens-6706-watched-";
const fakeServer = fileURLToPath(
	new URL("../../fixtures/fake-lsp-server.mjs", import.meta.url),
);
const workspace = setupTestEnvironment(PREFIX).tmpDir;
const traces = path.join(workspace, "traces");
let service: LSPService;

function write(file: string, text: string, old = false): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
	if (old) {
		const past = Math.floor(Date.now() / 1000) - 600;
		fs.utimesSync(file, past, past);
	}
}

const traceOf = (server: string, root: string): string[] => {
	const file = path.join(traces, `${server}-${path.basename(root)}`);
	return fs.existsSync(file)
		? fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
		: [];
};

/** The watched-files types `server` of `root` received for `file`. */
const told = (server: string, root: string, file: string): string[] => {
	const prefix = `watched ${pathToFileURL(file).href} `;
	return traceOf(server, root).flatMap((line) =>
		line.startsWith(prefix) ? [line.slice(prefix.length)] : [],
	);
};

interface Project {
	root: string;
	at: (file: string) => string;
	/** Wait until the watcher server has heard `file` (a served control). */
	sync: () => Promise<void>;
}

let syncs = 0;

/** A project whose two servers are live; `watchers` is what `watcher` registers. */
async function project(
	name: string,
	watchers: unknown[],
	/** Run once `lang` is up, just before `watcher` launches. */
	beforeWatcher?: (root: string) => Promise<void>,
): Promise<Project> {
	const root = path.join(workspace, name);
	const at = (file: string) => path.join(root, file);
	write(at("package.json"), "{}", true);
	write(at(".git/HEAD"), "ref: refs/heads/main\n", true);
	write(at("watchers.json"), JSON.stringify(watchers), true);
	write(at("a.dep"), "export const A = 1;\n", true);
	write(at("main.imp"), "main\n", true);
	for (const file of ["a.dep", "main.imp"]) {
		if (file === "main.imp") await beforeWatcher?.(root);
		await service.touchFile(at(file), fs.readFileSync(at(file), "utf8"), {
			diagnostics: "document",
			source: "setup-6706",
		});
	}
	await waitFor(
		() => true,
		() => service.closedFileWatchers().some((w) => w.root.endsWith(`/${name}`)),
	);
	const sync = async () => {
		// A notice the watcher server surely gets, after everything queued.
		const control = at(`control-${++syncs}.imp`);
		write(control, "c\n");
		service.notifyOutOfBandFileChanges([{ filePath: control, type: 2 }]);
		await waitFor(
			() => told("watcher", root, control),
			(types) => types.length > 0,
		);
	};
	return { root, at, sync };
}

const DEP = [{ globPattern: "**/*.{dep,json}" }];

beforeAll(async () => {
	// Host-boundary stub: a project-configured server needs pi's trust (#4248).
	setProjectTrustState("trusted");
	fs.mkdirSync(traces);
	const shim = (server: string, extra: string[]) => {
		const file = path.join(workspace, `${server}-server.mjs`);
		fs.writeFileSync(
			file,
			[
				'import fs from "node:fs";',
				...extra,
				`process.env.FAKE_LSP_TRACE_FILE = ${JSON.stringify(path.join(traces, `${server}-`))} + process.cwd().split(${JSON.stringify(path.sep)}).at(-1);`,
				`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
				"",
			].join("\n"),
		);
		return {
			name: server,
			extensions: server === "lang" ? [".dep"] : [".imp"],
			command: process.execPath,
			args: [file],
			rootMarkers: ["package.json"],
		};
	};
	write(
		path.join(workspace, ".pi-lens", "lsp.json"),
		JSON.stringify({
			servers: {
				lang: shim("lang", []),
				watcher: shim("watcher", [
					'process.env.FAKE_LSP_WATCH_WATCHERS = fs.readFileSync("watchers.json", "utf8");',
					// Silent on text it has already answered, as gleam is.
					'if (process.cwd().includes("quiet")) process.env.FAKE_LSP_PUBLISH_ON_CHANGE = "changes";',
				]),
			},
			disabledServers: ["typescript", "deno", "opengrep", "ast-grep"],
		}),
	);
	const config = await import("../../../clients/lsp/config.js");
	await config.initLSPConfig(workspace);
	const lsp = await import("../../../clients/lsp/index.js");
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

describe("a watched file of another type (#6706)", () => {
	// First: a later project's `lang` client would read this `a.dep` closed and
	// send it for its own sake.
	it("tells the watcher of a module changed outside pi that its own server holds", async () => {
		const p = await project("held", DEP);
		write(p.at("a.dep"), "export const C = 1;\n");

		// The check before an importer is answered (#4532 gap 13).
		service.announceCreatedFiles([], [p.at("a.dep")]);
		await p.sync();

		expect(told("watcher", p.root, p.at("a.dep"))).toEqual(["2"]);
	}, 30_000);

	it("tells the watcher of a change by another program, by external notice and by deletion", async () => {
		const p = await project("routes", DEP);
		write(p.at("a.dep"), "export const B = 1;\n");

		service.notifyOutOfBandFileChanges([{ filePath: p.at("a.dep"), type: 2 }]);
		await service.notifyExternalFileChange(p.at("b.json"), 1);
		service.sendDeletedFiles([p.at("c.dep")]);
		await p.sync();

		expect(told("watcher", p.root, p.at("a.dep"))).toEqual(["2"]);
		expect(told("watcher", p.root, p.at("b.json"))).toEqual(["1"]);
		expect(told("watcher", p.root, p.at("c.dep"))).toEqual(["3"]);
	}, 30_000);

	it("tells the watcher of pi's write before the next document it is sent", async () => {
		const p = await project("write", DEP);
		const mark = traceOf("watcher", p.root).length;
		write(p.at("a.dep"), "export const B = 1;\n");

		await service.touchFile(p.at("a.dep"), "export const B = 1;\n", {
			diagnostics: "none",
			source: "lsp_sync",
			saved: true,
		});
		// The importer, unchanged: it is asked again, after the notice.
		await service.touchFile(p.at("main.imp"), "main\n", {
			diagnostics: "document",
			source: "cascade",
			silent: true,
		});

		const lines = traceOf("watcher", p.root).slice(mark);
		const notice = lines.indexOf(
			`watched ${pathToFileURL(p.at("a.dep")).href} 2`,
		);
		const reask = lines.findIndex((line) =>
			/^recv textDocument\/did(Open|Change) .*main\.imp$/.test(line),
		);
		expect(notice).toBeGreaterThanOrEqual(0);
		expect(reask).toBeGreaterThan(notice);
		await p.sync();
		expect(told("watcher", p.root, p.at("a.dep"))).toEqual(["2"]);
	}, 30_000);

	it("tells the watcher of a file pi creates, as Created, once", async () => {
		const p = await project("created", DEP);
		write(p.at("new.dep"), "export const N = 1;\n");

		await service.touchFile(p.at("new.dep"), "export const N = 1;\n", {
			diagnostics: "none",
			source: "lsp_sync",
			saved: true,
		});
		await p.sync();

		expect(told("watcher", p.root, p.at("new.dep"))).toEqual(["1"]);
	}, 30_000);

	it("says nothing about a read", async () => {
		const p = await project("read", DEP);

		// Text nobody announced yet, so only the read itself can keep it quiet.
		write(p.at("a.dep"), "export const R = 1;\n");
		await service.touchFile(p.at("a.dep"), "export const R = 1;\n", {
			diagnostics: "document",
			source: "cascade",
			silent: true,
		});
		await p.sync();

		expect(told("watcher", p.root, p.at("a.dep"))).toEqual([]);
	}, 30_000);

	it("lists a watched file for the closed-file walk", async () => {
		const p = await project("walk", DEP);
		const watcher = service
			.closedFileWatchers()
			.find((w) => w.root.endsWith("/walk") && w.serves(p.at("main.imp")));

		expect(watcher?.wants(p.at("a.dep"))).toBe(true);
		expect(watcher?.wants(p.at("a.other"))).toBe(false);
	}, 30_000);

	it("tells the watcher of a file that returned after a deletion", async () => {
		const p = await project("returned", DEP);
		fs.rmSync(p.at("a.dep"));
		service.sendDeletedFiles([p.at("a.dep")]);
		await p.sync();
		write(p.at("a.dep"), "export const A = 1;\n");

		await service.notifyExternalFileChange(p.at("a.dep"), 1);
		await p.sync();

		expect(told("watcher", p.root, p.at("a.dep"))).toEqual(["3", "1"]);
	}, 30_000);

	it("tells no client outside the watcher's root", async () => {
		const p = await project("mine", DEP);
		const other = await project("theirs", DEP);

		await service.notifyExternalFileChange(p.at("a.dep"), 2);
		await other.sync();
		await p.sync();

		expect(told("watcher", p.root, p.at("a.dep"))).toEqual(["2"]);
		expect(told("watcher", other.root, p.at("a.dep"))).toEqual([]);
	}, 30_000);

	it.each([
		["globstar", "**"],
		["any-path", "**/*"],
		["any-dotted", "**/*.*"],
		["star", "*"],
		["unreadable", "[a-z]"],
		["relative", { baseUri: "BASE", pattern: "**/*" }],
	])(
		"does not tell a catch-all watcher (%s) of another type",
		async (name, pattern) => {
			const root = path.join(workspace, `catch-${name}`);
			const globPattern =
				typeof pattern === "string"
					? pattern
					: { ...pattern, baseUri: pathToFileURL(root).href };
			const p = await project(`catch-${name}`, [{ globPattern }]);

			await service.notifyExternalFileChange(p.at("a.dep"), 2);
			await p.sync();

			expect(told("watcher", p.root, p.at("a.dep"))).toEqual([]);
			expect(
				service
					.closedFileWatchers()
					.filter((w) => w.root.endsWith(`/catch-${name}`))
					.some((w) => w.wants(p.at("a.dep"))),
			).toBe(false);
		},
		30_000,
	);

	it("honours the registration's kind", async () => {
		const p = await project("kind", [{ globPattern: "**/*.dep", kind: 4 }]);

		await service.notifyExternalFileChange(p.at("a.dep"), 2);
		service.sendDeletedFiles([p.at("gone.dep")]);
		await p.sync();

		expect(told("watcher", p.root, p.at("a.dep"))).toEqual([]);
		expect(told("watcher", p.root, p.at("gone.dep"))).toEqual(["3"]);
	}, 30_000);

	it("honours a RelativePattern's base", async () => {
		const p = await project("based", [
			{
				globPattern: {
					baseUri: pathToFileURL(path.join(workspace, "based", "lib")).href,
					pattern: "**/*.dep",
				},
			},
		]);

		await service.notifyExternalFileChange(p.at("a.dep"), 2);
		await service.notifyExternalFileChange(p.at("lib/in.dep"), 2);
		await p.sync();

		expect(told("watcher", p.root, p.at("a.dep"))).toEqual([]);
		expect(told("watcher", p.root, p.at("lib/in.dep"))).toEqual(["2"]);
	}, 30_000);

	it("stops telling once the server unregisters", async () => {
		const p = await project("unregister", DEP);
		write(p.at("off.imp"), "UNREGISTER-WATCH\n");
		await service.touchFile(p.at("off.imp"), "UNREGISTER-WATCH\n", {
			diagnostics: "document",
			source: "unregister-6706",
		});
		await waitFor(
			() => service.closedFileWatchers(),
			(all) => !all.some((w) => w.root.endsWith("/unregister")),
		);

		await service.notifyExternalFileChange(p.at("a.dep"), 2);
		await p.sync();

		expect(told("watcher", p.root, p.at("a.dep"))).toEqual([]);
	}, 30_000);

	/** A write by pi, as `tool_result` touches it. */
	const touch = async (file: string, text: string, silent = false) => {
		write(file, text);
		await service.touchFile(file, text, {
			diagnostics: "none",
			source: "lsp_sync",
			saved: true,
			silent,
		});
	};

	/** What the closed-file walk does with one file it found. */
	const walk = async (root: string, filePath: string) => {
		const { size, mtimeMs } = fs.statSync(filePath);
		await service.syncClosedFiles(
			normalizeMapKey(root),
			[{ filePath, key: normalizeMapKey(filePath), size, mtimeMs }],
			service
				.closedFileWatchers()
				.filter((w) => w.root === normalizeMapKey(root)),
		);
	};

	// Recurrence: #6731 r2, the siblings' record of a silent touch swallowed the
	// write that followed it.
	it("tells the watcher of a save after a silent touch of the same bytes", async () => {
		const p = await project("silent-first", DEP);

		await touch(p.at("a.dep"), "export const S = 1;\n", true);
		await touch(p.at("a.dep"), "export const S = 1;\n");
		await p.sync();
		await touch(p.at("a.dep"), "export const S = 1;\n");
		await p.sync();

		expect(told("watcher", p.root, p.at("a.dep"))).toEqual(["2"]);
	}, 30_000);

	// Recurrence: #6731 r2, A, B, A: the save that restores A was held back
	// although the watcher had since been told of B.
	it.each([
		[
			"another program",
			async (p: Project) => {
				write(p.at("a.dep"), "export const BB = 22;\n");
				service.notifyOutOfBandFileChanges([
					{ filePath: p.at("a.dep"), type: 2 },
				]);
			},
			["2", "2", "2"],
		],
		[
			"a deletion",
			async (p: Project) => {
				fs.rmSync(p.at("a.dep"));
				service.sendDeletedFiles([p.at("a.dep")]);
			},
			["2", "3", "1"],
		],
		[
			"the closed-file walk",
			async (p: Project) => {
				write(p.at("a.dep"), "export const BB = 22;\n");
				await walk(p.root, p.at("a.dep"));
			},
			["2", "2", "2"],
		],
	] as const)(
		"tells the watcher of a restored text after %s told it of another",
		async (route, other, expected) => {
			const p = await project(`aba-${route.replaceAll(" ", "-")}`, DEP);
			await touch(p.at("a.dep"), "export const AA = 1;\n");
			await p.sync();
			await other(p);
			await p.sync();

			await touch(p.at("a.dep"), "export const AA = 1;\n");
			await p.sync();

			expect(told("watcher", p.root, p.at("a.dep"))).toEqual(expected);
		},
		30_000,
	);

	// Recurrence: #6731 r2, a born or returned file reached a watcher as a type
	// it had not registered for.
	it.each([
		["delete-only", 4, [], ["3"]],
		["change-only", 2, ["2"], ["2"]],
		["create-only", 1, ["1"], ["1"]],
	] as const)(
		"sends a born and a returned file to a %s watcher as it asked",
		async (name, kind, born, returned) => {
			const p = await project(name, [{ globPattern: "**/*.dep", kind }]);
			write(p.at("new.dep"), "export const N = 1;\n");
			service.announceCreatedFiles([p.at("new.dep")]);
			await p.sync();
			// Announced once: not born to the watcher again.
			service.announceCreatedFiles([p.at("new.dep")]);
			write(p.at("walked.dep"), "export const W = 1;\n");
			await walk(p.root, p.at("walked.dep"));
			fs.rmSync(p.at("a.dep"));
			service.sendDeletedFiles([p.at("a.dep")]);
			await p.sync();
			write(p.at("a.dep"), "export const A = 1;\n");
			await service.notifyExternalFileChange(p.at("a.dep"), 1);
			await p.sync();

			expect(told("watcher", p.root, p.at("new.dep"))).toEqual(born);
			expect(told("watcher", p.root, p.at("walked.dep"))).toEqual(born);
			expect(told("watcher", p.root, p.at("a.dep"))).toEqual(returned);
		},
		30_000,
	);

	// Recurrence: a watcher got a type it had not registered for. Two routes
	// filter by kind on their own: the closed-file walk, and a named change.
	it.each([
		["create-only", 1, ["1"]],
		["change-only", 2, ["2", "2"]],
		["delete-only", 4, ["3"]],
	] as const)(
		"tells a %s watcher only that of a file seen, edited and deleted",
		async (name, kind, walked) => {
			const p = await project(`life-${name}`, [
				{ globPattern: "**/*.dep", kind },
			]);
			const file = p.at("walked.dep");
			write(file, "export const W = 1;\n");
			await walk(p.root, file);
			write(file, "export const WW = 22;\n");
			await walk(p.root, file);
			fs.rmSync(file);
			await service.syncClosedFiles(
				normalizeMapKey(p.root),
				[],
				service
					.closedFileWatchers()
					.filter((w) => w.root === normalizeMapKey(p.root)),
			);
			const named = p.at("named.dep");
			write(named, "export const N = 1;\n");
			for (const type of [1, 2, 3])
				await service.notifyExternalFileChange(named, type);
			await p.sync();

			expect(told("watcher", p.root, file)).toEqual(walked);
			expect(told("watcher", p.root, named)).toEqual([
				{ "create-only": "1", "change-only": "2", "delete-only": "3" }[name],
			]);
		},
		30_000,
	);
});

describe("a first look is not an event (#6706)", () => {
	const CONF = [{ globPattern: "**/*.json", kind: 2 }];
	/** A project holding `conf.json`, written just before `watcher` launches. */
	const settled = (name: string) =>
		project(name, CONF, async (root) => {
			write(path.join(root, "conf.json"), "{}");
			// Past the clock grain, inside the birth margin (#4320).
			const since = Date.now();
			await waitFor(
				() => Date.now() - since,
				(ms) => ms > 50,
			);
		});
	const check = (file: string, text: string) =>
		service.touchFile(file, text, {
			diagnostics: "document",
			source: "cascade",
		});
	const walkOne = async (p: Project, filePath: string) => {
		const { size, mtimeMs } = fs.statSync(filePath);
		await service.syncClosedFiles(
			normalizeMapKey(p.root),
			[{ filePath, key: normalizeMapKey(filePath), size, mtimeMs }],
			service
				.closedFileWatchers()
				.filter((w) => w.root === normalizeMapKey(p.root)),
		);
	};

	// Recurrence: #6731 r1, gleam never confirmed a fixed file clean.
	it("tells nothing of a file that was there, so a fixed file stays confirmed", async () => {
		const p = await settled("quiet-settled");
		write(p.at("main.imp"), "ERROR\n");
		await check(p.at("main.imp"), "ERROR\n");
		write(p.at("main.imp"), "fixed\n");
		await check(p.at("main.imp"), "fixed\n");

		await walkOne(p, p.at("conf.json"));
		await p.sync();
		const again = await check(p.at("main.imp"), "fixed\n");

		expect(told("watcher", p.root, p.at("conf.json"))).toEqual([]);
		expect(again?.inconclusive).toBeFalsy();
		expect(again?.diags).toEqual([]);
	}, 30_000);

	it("tells the watcher of the same file edited after the launch", async () => {
		const p = await settled("edited");
		write(p.at("conf.json"), '{"a":1}');

		await walkOne(p, p.at("conf.json"));
		await p.sync();

		expect(told("watcher", p.root, p.at("conf.json"))).toEqual(["2"]);
	}, 30_000);

	it("tells the watcher of a file copied in with an old mtime", async () => {
		const p = await settled("copied");
		write(p.at("late.json"), "{}", true);

		await walkOne(p, p.at("late.json"));
		await p.sync();

		expect(told("watcher", p.root, p.at("late.json"))).toEqual(["2"]);
	}, 30_000);

	it("says nothing of an announced file that was there", async () => {
		const p = await settled("announced");

		// Born inside the margin `typeForExisting` allows, before the
		// server's start: production's `appeared` record pins it there.
		const launchedAt = service
			.closedFileWatchers()
			.find((w) => w.root.endsWith("/announced"))?.launchedAt;
		notePathAppeared(p.at("conf.json"), (launchedAt ?? 0) - 25);

		service.announceCreatedFiles([p.at("conf.json")]);
		await p.sync();

		expect(told("watcher", p.root, p.at("conf.json"))).toEqual([]);
	}, 30_000);

	// Recurrence: #6731 r1 (C1, C2), a birth told as Changed left after the pull
	// and retired no answer.
	it("sends a birth told as Changed before the importer is asked again", async () => {
		const p = await project("born-changed", CONF);
		await check(p.at("main.imp"), "main\n");
		const mark = traceOf("watcher", p.root).length;
		write(p.at("new.json"), "{}");

		service.announceCreatedFiles([p.at("new.json")]);
		await check(p.at("main.imp"), "main\n");
		await p.sync();

		const lines = traceOf("watcher", p.root).slice(mark);
		const notice = lines.indexOf(
			`watched ${pathToFileURL(p.at("new.json")).href} 2`,
		);
		const reask = lines.findIndex((line) =>
			/^recv textDocument\/didChange .*main\.imp$/.test(line),
		);
		expect(notice).toBeGreaterThanOrEqual(0);
		expect(reask).toBeGreaterThan(notice);
	}, 30_000);

	it("sends a birth told as Changed before a request that carries no text", async () => {
		const p = await project("born-request", CONF);
		const mark = traceOf("watcher", p.root).length;
		write(p.at("new.json"), "{}");
		const client = service
			.closedFileWatchers()
			.find((w) => w.root.endsWith("/born-request"))?.client;

		service.announceCreatedFiles([p.at("new.json")]);
		await new Promise((resolve) => setImmediate(resolve));
		await client?.documentSymbol(p.at("main.imp"));
		await p.sync();

		const lines = traceOf("watcher", p.root).slice(mark);
		const notice = lines.indexOf(
			`watched ${pathToFileURL(p.at("new.json")).href} 2`,
		);
		const request = lines.findIndex((line) =>
			line.startsWith("recv textDocument/documentSymbol"),
		);
		expect(notice).toBeGreaterThanOrEqual(0);
		expect(request).toBeGreaterThan(notice);
	}, 30_000);
});

// Real clients over the fake server, placed where the service routes from.
describe("who is told, by client (#6706)", () => {
	const started: Array<{ shutdown: () => Promise<void> }> = [];
	afterAll(async () => {
		await Promise.all(started.map((client) => client.shutdown()));
	});

	/** A live client that watches `*.{dep,other,conf}`, its sends spied on. */
	const client = async (
		serverId: string,
		root: string,
		{ role, env }: { role?: "auxiliary"; env?: NodeJS.ProcessEnv } = {},
	) => {
		fs.mkdirSync(root, { recursive: true });
		const created = await createLSPClient({
			serverId,
			root,
			...(role && { role }),
			process: await spawnFakeLspServer({
				cwd: root,
				env: {
					...process.env,
					FAKE_LSP_WATCH_GLOBS: "**/*.other,**/*.dep,**/*.conf",
					...env,
				},
			}),
		});
		started.push(created);
		await waitFor(
			() => created.watchedFileMatcher?.(),
			(matcher) => matcher !== undefined,
		);
		return {
			created,
			sent: vi.spyOn(created.notify, "watchedFileChange"),
		};
	};
	const clients = () =>
		(service as unknown as { state: { clients: Map<string, unknown> } }).state
			.clients;

	// #6872: the role must reach the client's own watched-files owner; ast-grep
	// was sent `.ts` notices and hung on a burst of them.
	it("sends a live scanner only the names it watches", async () => {
		const root = path.join(workspace, "scanner-names");
		const trace = path.join(root, "server.trace");
		const { created } = await client("ast-grep", root, {
			role: "auxiliary",
			env: {
				FAKE_LSP_TRACE_FILE: trace,
				FAKE_LSP_WATCH_WATCHERS: JSON.stringify([
					{ globPattern: "**/*.{yml,yaml}" },
				]),
			},
		});
		const names = () =>
			fs
				.readFileSync(trace, "utf8")
				.split("\n")
				.filter((line) => line.startsWith("watched "))
				.map((line) => path.basename(line.split(" ")[1] as string));

		created.notify.watchedFileChange(path.join(root, "a.ts"), 2);
		created.notify.watchedFileChange(path.join(root, "rule.yml"), 2);

		await waitFor(names, (seen) => seen.length > 0);
		expect(names()).toEqual(["rule.yml"]);
	}, 30_000);

	// #6872: ast-grep re-reads its rules only on a watched notice; the document
	// send of a rule file it serves leaves the old rules in place.
	const scanner = async (name: string, glob = "**/*.{yml,yaml}") => {
		const root = path.join(workspace, name);
		const live = await client("typos", root, {
			role: "auxiliary",
			env: {
				FAKE_LSP_TRACE_FILE: path.join(root, "server.trace"),
				FAKE_LSP_WATCH_WATCHERS: JSON.stringify([{ globPattern: glob }]),
			},
		});
		const rule = path.join(root, "rules", "r.yml");
		write(rule, "id: a\n", true);
		return { root, rule, ...live };
	};
	const withClient = async <T>(
		key: string,
		created: unknown,
		run: () => Promise<T>,
	): Promise<T> => {
		clients().set(key, created);
		try {
			return await run();
		} finally {
			clients().delete(key);
		}
	};

	it("tells a scanner of a saved rule file it also serves", async () => {
		const p = await scanner("rule-save");
		const { fileChanges } = service as unknown as {
			fileChanges: {
				touched(f: string, c: string, h: string, saved: boolean): unknown;
			};
		};

		await withClient("typos:" + p.root, p.created, async () => {
			fileChanges.touched(p.rule, "id: b\n", "hash-b", true);
		});

		expect(p.sent.mock.calls).toEqual([[p.rule, 2, true]]);
	}, 30_000);

	it("tells a scanner of a rule file changed outside the session", async () => {
		const p = await scanner("rule-outside");
		write(p.rule, "id: b\n");
		const { size, mtimeMs } = fs.statSync(p.rule);

		await withClient("typos:" + p.root, p.created, async () => {
			const watchers = service
				.closedFileWatchers()
				.filter((w) => w.root === normalizeMapKey(p.root));
			expect(watchers.map((w) => w.scanner)).toEqual([true]);
			await service.syncClosedFiles(
				normalizeMapKey(p.root),
				[{ filePath: p.rule, key: normalizeMapKey(p.rule), size, mtimeMs }],
				watchers,
			);
		});

		expect(p.sent.mock.calls.map(([file]) => file)).toContain(p.rule);
	}, 30_000);

	it("owes a scanner nothing through a watcher of every file", async () => {
		const p = await scanner("rule-catch-all", "**/*");

		const owed = await withClient("typos:" + p.root, p.created, async () =>
			service
				.closedFileWatchers()
				.filter((w) => w.root === normalizeMapKey(p.root))
				.map((w) => w.wants(p.rule)),
		);

		expect(owed).toEqual([false]);
	}, 30_000);

	// A scanner's root (the repository's) may sit above every looked root: it
	// must not turn every answer under it into "may be stale".
	it("holds no answer back for a scanner's root no look reached", async () => {
		const p = await scanner("rule-above");
		const cwd = path.join(p.root, "rules");

		const evidence = await withClient("typos:" + p.root, p.created, () =>
			lookBeforeAnswer(cwd, [p.rule], service),
		);

		expect(evidence.mayBeStale(p.rule)).toBe(false);
	}, 30_000);

	// Five notices close together hang ast-grep 0.51.4: the send of the rule
	// file itself does not push its own notice out.
	it("keeps one notice for a rule file sent again and again", async () => {
		const p = await scanner("rule-repeat");
		const watched = () =>
			fs
				.readFileSync(path.join(p.root, "server.trace"), "utf8")
				.split("\n")
				.filter((line) => line.startsWith("watched "));

		const { fileChanges } = service as unknown as {
			fileChanges: {
				touched(f: string, c: string, h: string, saved: boolean): unknown;
			};
		};

		// A stopped clock: only a send can flush the batch.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await withClient("typos:" + p.root, p.created, async () => {
				for (let edit = 0; edit < 5; edit++) {
					const text = "id: r" + edit + "\n";
					fileChanges.touched(p.rule, text, "hash-" + edit, true);
					await p.created.notify.open(p.rule, text, "yaml");
				}
			});
			await p.created.notify.open(path.join(p.root, "a.ts"), "a\n", "ts");
		} finally {
			vi.useRealTimers();
		}

		await waitFor(watched, (lines) => lines.length > 0);
		// The new file's Created, then one Changed for the five saves.
		expect(watched().map((line) => line.slice(-1))).toEqual(["1", "2"]);
	}, 30_000);

	it("tells the server that handles the file once, though it watches it too", async () => {
		const p = await project("serving", DEP);
		const handler = await client("lang", p.root);
		const key = "lang:" + p.root + "-second";
		clients().set(key, handler.created);
		try {
			await service.notifyExternalFileChange(p.at("a.dep"), 2);
		} finally {
			clients().delete(key);
		}

		expect(handler.sent.mock.calls).toEqual([[p.at("a.dep"), 2]]);
	}, 30_000);

	it("decides a first look per watcher, and tells on a time it cannot read", async () => {
		const root = normalizeMapKey(path.join(workspace, "per-watcher"));
		const file = (name: string, onDisk = true) => {
			const filePath = path.join(root, name);
			// An old mtime: nothing but ctime and birth say when it arrived.
			if (onDisk) write(filePath, "x", true);
			return { filePath, key: normalizeMapKey(filePath), size: 1, mtimeMs: 1 };
		};
		const watcher = async (launchedAt: number, serves = false) => {
			const live = await client(serves ? "lang" : "watcher", root);
			return {
				client: live.created,
				root,
				launchedAt,
				serves: () => serves,
				wants: () => true,
				sent: live.sent,
			};
		};
		const early = await watcher(1_000);
		const late = await watcher(Date.now() + 60_000);
		const handles = await watcher(Date.now(), true);

		await service.syncClosedFiles(
			root,
			[file("there.conf")],
			[early, late, handles],
		);
		const atLaunch = file("at-launch.conf");
		const stat = fs.statSync(atLaunch.filePath);
		const equal = await watcher(
			Math.max(stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs),
		);
		await service.syncClosedFiles(root, [atLaunch], [equal]);
		// Written 5 ms before this launch: no grain makes that an event (gleam).
		const justBefore = file("just-before.conf");
		const at = fs.statSync(justBefore.filePath);
		const after = await watcher(
			Math.max(at.mtimeMs, at.ctimeMs, at.birthtimeMs) + 5,
		);
		await service.syncClosedFiles(root, [justBefore], [after]);
		const unread = await watcher(Date.now() + 60_000);
		await service.syncClosedFiles(root, [file("unread.conf", false)], [unread]);

		expect(early.sent).toHaveBeenCalledTimes(1);
		expect(late.sent).not.toHaveBeenCalled();
		expect(handles.sent).not.toHaveBeenCalled();
		expect(equal.sent).toHaveBeenCalledTimes(1);
		expect(after.sent).not.toHaveBeenCalled();
		expect(unread.sent).toHaveBeenCalledTimes(1);
	}, 30_000);
});
