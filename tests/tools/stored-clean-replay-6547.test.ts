/**
 * #6547: `lens_diagnostics` mode=full and `lsp_diagnostics` over a stored
 * answer. A clean answer is replayed only while the project on disk is the one
 * it was computed from, and only an answer is stored: a file whose server was
 * asked and did not answer reads "not confirmed".
 *
 * The real tools, LSPService and client over a stdio wire to the shared fake
 * server. In its own file because `restart` leaves a new module graph, which
 * no case that imports the old one can share (#6566 review F6).
 */
import fs from "node:fs";
import path from "node:path";
import { REAL_CHILD_SPEED, startFastClock } from "../support/fast-clock.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import type { LSPService } from "../../clients/lsp/index.js";
import { waitFor } from "../clients/interleaving-kit.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";

const PREFIX = "pi-lens-6547-replay-";
const fakeServer = pathToFileURL(
	fileURLToPath(new URL("../fixtures/fake-lsp-server.mjs", import.meta.url)),
).href;
const workspace = setupTestEnvironment(PREFIX).tmpDir;
const OLD = "export const OLD = 1;\n";
const NEW = "export const NEW = 1;\n";
let service: LSPService;

type Route = "paths" | "directory" | "mode=full";

function write(file: string, text: string, old = false): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
	if (old) {
		const past = Math.floor(Date.now() / 1000) - 600;
		fs.utimesSync(file, past, past);
	}
}

/** A repository of its own, whose files are older than any server here. */
function project(
	name: string,
	files: Record<string, string>,
): (file: string) => string {
	const at = (file: string) => path.resolve(workspace, name, file);
	const all = { ".git/HEAD": "ref: refs/heads/main\n", "package.json": "{}" };
	for (const [file, text] of Object.entries({ ...all, ...files }))
		write(at(file), text, true);
	return at;
}

/** A new process: no server, no memory, only the cache file. */
async function restart(): Promise<void> {
	await service?.shutdown();
	vi.resetModules();
	const trust = await import("../../clients/project-trust.js");
	// Host-boundary stub: a project-configured server needs pi's trust (#4248).
	trust.setProjectTrustState("trusted");
	const config = await import("../../clients/lsp/config.js");
	(await import("../support/skip-answer-holds.js")).skipAnswerHolds("reading");
	await config.initLSPConfig(workspace);
	const lsp = await import("../../clients/lsp/index.js");
	lsp.resetLSPService();
	service = lsp.getLSPService();
}

/** The servers of every case until the next call. */
async function configure(
	servers: Record<string, unknown>,
	disabled: string[],
): Promise<void> {
	write(
		path.join(workspace, ".pi-lens", "lsp.json"),
		JSON.stringify({
			servers,
			disabledServers: [
				"deno",
				"json",
				"opengrep",
				"ast-grep",
				"typos",
				...disabled,
			],
		}),
	);
	await restart();
}

const serverScript = (env: Record<string, string>) =>
	[
		`Object.assign(process.env, ${JSON.stringify(env)});`,
		`import(${JSON.stringify(fakeServer)});`,
		"",
	].join("\n");

async function check(route: Route, cwd: string, files: string[]) {
	if (route === "mode=full") return fullCheck(cwd);
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool().execute(
		"probe-6547",
		{
			...(route === "paths" ? { paths: files } : { path: cwd }),
			serverScope: "primary",
			waitMs: 3000,
			concurrency: 1,
		},
		undefined,
		null,
		{ cwd },
	)) as { content: Array<{ text?: string }> };
	return String(result.content[0]?.text);
}

async function fullCheck(cwd: string): Promise<string> {
	const { createLensDiagnosticsTool } =
		await import("../../tools/lens-diagnostics.js");
	const { CacheManager } = await import("../../clients/cache-manager.js");
	const result = (await createLensDiagnosticsTool(
		new CacheManager(false),
		() => cwd,
	).execute("probe-6547", { mode: "full" }, undefined as never, null, {
		cwd,
	} as never)) as { content: Array<{ text?: string }> };
	return String(result.content[0]?.text);
}

/** When the stored answer of each file was computed; a replay keeps it. */
async function storedScans(cwd: string, files: string[]) {
	const cache =
		await import("../../clients/lsp/workspace-diagnostics-cache.js");
	const entries = cache.loadWorkspaceDiagnosticsCache(cwd)?.entries;
	return files.map((file) => entries?.[cache.cacheKeyFor(file)]?.scannedAt);
}

afterAll(async () => {
	await cleanupTestEnvironmentsDrained(PREFIX, {
		beforeDrain: async () => {
			await service?.shutdown();
			(await import("../../clients/project-trust.js")).resetProjectTrust();
		},
	});
});

// Recurrence: #6547. A stored clean answer was checked against the direct
// imports of its file, so an error behind a re-export stayed hidden, also in
// the next process.
describe("a stored clean answer after the project changed (#6547)", () => {
	beforeAll(async () => {
		const shim = path.join(workspace, "disk-reading-server.mjs");
		// typescript-language-server's shape: no registered watcher.
		write(
			shim,
			serverScript({
				FAKE_LSP_CLOSED_FILE_CACHE: "1",
				FAKE_LSP_READS_DISK: "1",
			}),
		);
		await configure(
			{
				reading: {
					name: "a server that reads the disk itself",
					extensions: [".ts"],
					command: process.execPath,
					args: [shim],
					rootMarkers: ["package.json"],
				},
			},
			["typescript"],
		);
	});

	const barrel = (name: string) => ({
		[`${name}.ts`]: `import { OLD } from "./${name}-mid";\n`,
		[`${name}-mid.ts`]: `export * from "./${name}-dep";\n`,
		[`${name}-dep.ts`]: OLD,
	});
	const changes: Record<string, (at: (file: string) => string) => void> = {
		deleted: (at) => fs.unlinkSync(at("deleted-dep.ts")),
		renamed: (at) => fs.renameSync(at("renamed-dep.ts"), at("renamed-to.ts")),
		removed: (at) => write(at("removed-dep.ts"), NEW),
	};

	it.each([
		["paths", false],
		["paths", true],
		["directory", false],
		["directory", true],
		["mode=full", false],
		["mode=full", true],
	] as const)(
		"%s reads the error, and replays an unchanged project (restart: %s)",
		async (route, restarts) => {
			const names = Object.keys(changes);
			const at = project(
				`disk-${route.replace("=", "-")}-${String(restarts)}`,
				{
					...Object.assign({}, ...names.map(barrel)),
				},
			);
			const ask = async () => {
				if (restarts) await restart();
				return check(
					route,
					at(""),
					names.map((name) => at(`${name}.ts`)),
				);
			};
			const missing = (name: string) =>
				`Module '"./${name}-mid"' has no exported member 'OLD'`;
			const scans = () =>
				storedScans(
					at(""),
					names.map((name) => at(`${name}.ts`)),
				);
			await ask();
			// The Created events of the first calls can each refuse an entry once.
			let replayed = false;
			await waitFor(
				() => replayed,
				(done) => done,
				{
					timeoutMs: 20_000,
					yieldControl: async () => {
						const before = await scans();
						await ask();
						replayed =
							!before.includes(undefined) &&
							isDeepStrictEqual(await scans(), before);
					},
				},
			);
			for (const name of names) {
				changes[name]?.(at);
				expect(await ask()).toContain(missing(name));
			}
		},
		60_000,
	);

	// The project is read before the first answer. Read after the last one, it
	// would hold a change made between two answers, and the answer that change
	// made wrong would replay as current.
	it.each(["paths", "mode=full"] as const)(
		"%s asks again after a change that landed while the check ran",
		async (route) => {
			const at = project(`disk-during-${route.replace("=", "-")}`, {
				...barrel("during"),
				"later.ts": "export const later = 1;\n",
			});
			const ask = () => check(route, at(""), [at("during.ts"), at("later.ts")]);
			// The Created events of the first calls can each refuse an entry once.
			for (let i = 0; i < 3; i++) await ask();
			// Refuses the stored answers, so the next check asks.
			write(at("noise.ts"), "export const noise = 1;\n");
			const touchFile = service.touchFile.bind(service);
			let asked = 0;
			const spy = vi
				.spyOn(service, "touchFile")
				.mockImplementation(async (...args) => {
					const answer = await touchFile(...args);
					// Not after the warm-up of a full check, whose answer is not kept.
					if (
						path.basename(String(args[0])) === "during.ts" &&
						args[2]?.collectDiagnostics === true &&
						++asked === 1
					)
						write(at("during-dep.ts"), NEW);
					return answer;
				});
			try {
				await ask();
				expect(asked).toBe(1);

				// The text alone is no proof: a full check asks about the edited
				// module too, and the server then corrects a replayed answer.
				expect(await ask()).toContain(
					`Module '"./during-mid"' has no exported member 'OLD'`,
				);
				expect(asked).toBe(2);
			} finally {
				spy.mockRestore();
			}
		},
		60_000,
	);
});

// Recurrence: #6566 review F1. typescript-language-server publishes a file's
// syntax verdict before its semantic one and marks neither. When the request
// for the whole verdict missed its budget, that first empty publication read as
// the answer: a file `tsc` rejects read clean, was stored and was replayed.
// lane: every POSIX lane; the project-local launcher is a shebang script.
describe.skipIf(process.platform === "win32")(
	"a TypeScript file whose server published but did not answer (#6547)",
	() => {
		const launcher = "node_modules/.bin/typescript-language-server";
		let stopClock: (() => void) | undefined;
		beforeAll(async () => {
			await configure({}, []);
			stopClock = startFastClock(REAL_CHILD_SPEED);
		});
		afterAll(() => stopClock?.());
		afterEach(() => {
			vi.unstubAllEnvs();
		});

		const typescriptProject = (name: string, env: Record<string, string>) => {
			const at = project(name, {
				"tsconfig.json": "{}",
				"slow.ts": OLD,
				"node_modules/typescript/package.json": '{"version":"5.9.3"}',
				"node_modules/typescript/lib/tsserver.js": "",
				[launcher]: `#!${process.execPath}\n${serverScript({
					FAKE_LSP_NO_DIAGNOSTIC_PROVIDER: "1",
					FAKE_LSP_TSSERVER_SYNC: "1",
					FAKE_LSP_PUBLISH_SEQUENCE: "empty",
					...env,
				})}`,
			});
			fs.chmodSync(at(launcher), 0o755);
			return at;
		};

		it("reads not confirmed in every full check, and stores nothing", async () => {
			vi.stubEnv("PI_LENS_LSP_WORKSPACE_PER_FILE_MS", "5000");
			const at = typescriptProject("unanswered", {
				FAKE_LSP_HANG_METHODS: "workspace/executeCommand",
			});
			for (let i = 0; i < 2; i++) {
				expect(await fullCheck(at(""))).toMatch(
					/NOT the same as 0 diagnostics for: [^\n]*slow\.ts/,
				);
				expect(await storedScans(at(""), [at("slow.ts")])).toEqual([undefined]);
			}
		}, 60_000);

		// The control: the same server, answering. Late is past the end-of-wait
		// request's own 2.5 s ceiling, so only the file's whole budget covers it.
		it.each([
			["at once", "0"],
			["late", "5000"],
		])(
			"reads clean and is stored when the server answers %s",
			async (name, delay) => {
				const at = typescriptProject(`answered-${name.replace(" ", "-")}`, {
					FAKE_LSP_TSSERVER_SYNC_DELAY_MS: delay,
				});
				expect(await fullCheck(at(""))).not.toContain("slow.ts");
				expect(await storedScans(at(""), [at("slow.ts")])).not.toContain(
					undefined,
				);
			},
			60_000,
		);
	},
);
