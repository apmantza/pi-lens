/**
 * #4535: a dependency changes and its open dependent must answer the change.
 * clangd 22.1 and Pyrefly 1.3.2 re-check a dependent only when the dependency
 * is saved (or a watched-files event names it), never on a bare didChange, and
 * clangd publishes nothing for a re-send of identical bytes (raw-server
 * controls and the `dd-drift python`, `dd-clangd header-edit`,
 * `header-edit-solo` and `header-drift` drives in the PR body).
 *
 * These cases drive the REAL `lsp_diagnostics` handler, LSPService and client
 * over a stdio JSON-RPC wire. The server is the shared fake in its
 * `FAKE_LSP_DEPENDENTS_ON_SAVE` profile (that measured shape) over the
 * closed-file checker: `user.ts` imports a name from `dep.ts`, and a name the
 * dependency does not export is a finding on the dependent. No test lane
 * installs clangd or Pyrefly; their transcripts are in the PR body.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { REAL_CHILD_SPEED, startFastClock } from "../support/fast-clock.js";
import { withEnv } from "../support/with-env.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { skipAnswerHolds } from "../support/skip-answer-holds.js";

const PREFIX = "pi-lens-4535-dependent-refresh-";
const fakeServer = fileURLToPath(
	new URL("../fixtures/fake-lsp-server.mjs", import.meta.url),
);
const env = setupTestEnvironment(PREFIX);
const workspace = env.tmpDir;
const trace = path.join(workspace, "server.trace");

async function diagnose(
	args: { paths: string[] } | { path: string },
	waitMs = 3000,
): Promise<string> {
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool().execute(
		"probe-4535-dependents",
		{ ...args, serverScope: "primary", waitMs, concurrency: 1 },
		undefined,
		null,
		{ cwd: workspace },
	)) as { content: Array<{ text?: string }> };
	return String(result.content[0]?.text);
}

function traceLines(): string[] {
	return fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").split("\n") : [];
}

/** A dependency exporting `OLD` and its dependent importing `OLD`. */
function pair(name: string): { user: string; dep: string } {
	const dep = path.join(workspace, `${name}_dep.ts`);
	const user = path.join(workspace, `${name}_user.ts`);
	fs.writeFileSync(dep, "export const OLD = 1;\n");
	fs.writeFileSync(user, `import { OLD } from "./${name}_dep";\nexport {};\n`);
	return { user, dep };
}

const MISSING = "has no exported member 'OLD'";

let service:
	| {
			shutdown: () => Promise<void>;
			sweepDocumentDrift: (options: { force: boolean }) => Promise<unknown>;
			openFile: (filePath: string, content: string) => Promise<void>;
			announceCreatedFiles: (
				filePaths: readonly string[],
				importTargets?: readonly string[],
			) => void;
			getClientsForFile: (filePath: string) => Promise<{
				clients: Array<{
					client: {
						waitForDiagnostics: (
							filePath: string,
							timeoutMs?: number,
							options?: { minVersion?: number },
						) => Promise<string>;
					};
				}>;
			}>;
	  }
	| undefined;

/** The trace lines from `mark` on that are `method` for `filePath`. */
function received(mark: number, method: string, filePath: string): string[] {
	const line = `recv ${method} ${pathToFileURL(filePath).href}`;
	return traceLines()
		.slice(mark)
		.filter((entry) => entry === line);
}

/**
 * Publish a change of `paths` through the real disk-change publisher and wait
 * for the LSP consumer's resync, drift pass included.
 */
async function publishChange(
	origin: "head-move" | "settled-sweep" | "bash-recovery",
	paths: string[] | "unknown",
	sources?: string[],
): Promise<void> {
	const { publishDiskChangeChunked } =
		await import("../../clients/disk-changes.js");
	const subscribers = await import("../../clients/disk-change-subscribers.js");
	subscribers.ensureDiskChangeSubscribers();
	for (const { results, failedSubscribers } of await publishDiskChangeChunked({
		root: workspace,
		origin,
		kind: "inferred",
		paths,
		...(sources ? { sources } : {}),
	})) {
		const answer = subscribers.readHeldDocumentsAnswer(
			results,
			workspace,
			failedSubscribers,
		);
		await answer.drift;
	}
}

beforeAll(async () => {
	// Host-boundary stub: a project-configured server needs pi's trust (#4248).
	setProjectTrustState("trusted");
	const shim = path.join(workspace, "dependents-on-save-server.mjs");
	fs.writeFileSync(
		shim,
		[
			'process.env.FAKE_LSP_CLOSED_FILE_CACHE = "1";',
			'process.env.FAKE_LSP_NO_DIAGNOSTIC_PROVIDER = "1";',
			'process.env.FAKE_LSP_DEPENDENTS_ON_SAVE = "1";',
			'process.env.FAKE_LSP_SAVE = "true";',
			// #6294: a dependent's re-check lands after the save, as clangd's does
			// (55 to 60 ms measured).
			'process.env.FAKE_LSP_DEFER_DEPENDENTS_MS = "60";',
			`process.env.FAKE_LSP_TRACE_FILE = ${JSON.stringify(trace)};`,
			`import(${JSON.stringify(pathToFileURL(fakeServer).href)});`,
			"",
		].join("\n"),
	);
	fs.writeFileSync(
		path.join(workspace, "package.json"),
		'{"name":"dependents","version":"0.0.0"}\n',
	);
	fs.mkdirSync(path.join(workspace, ".pi-lens"), { recursive: true });
	fs.writeFileSync(
		path.join(workspace, ".pi-lens", "lsp.json"),
		JSON.stringify({
			servers: {
				"save-ts": {
					name: "dependents-on-save server",
					extensions: [".ts"],
					command: process.execPath,
					args: [shim],
					rootMarkers: ["package.json"],
				},
			},
			disabledServers: ["typescript", "deno", "opengrep", "ast-grep", "typos"],
		}),
	);
	const config = await import("../../clients/lsp/config.js");
	skipAnswerHolds("save-ts");
	await config.initLSPConfig(workspace);
	const lsp = await import("../../clients/lsp/index.js");
	service = lsp.getLSPService() as unknown as typeof service;
});

afterAll(async () => {
	await cleanupTestEnvironmentsDrained(PREFIX, {
		beforeDrain: async () => {
			await service?.shutdown();
		},
	});
	resetProjectTrust();
});

describe("a dependency changes under an open dependent (#4535)", () => {
	// Recurrence: #4535 acceptance 1, `dd-drift python` and
	// `dd-clangd header-drift`. The heartbeat healed the rewritten dependency
	// with a bare didChange, which these servers never re-check dependents on,
	// so the dependent kept answering a stale clean.
	it("answers the dependent's new finding after the drift heal of an outside rewrite", async () => {
		const { user, dep } = pair("heal");
		expect(await diagnose({ paths: [dep, user] })).not.toContain(MISSING);

		const restore = withEnv({ PI_LENS_LSP_DRIFT_CHECK_MS: "0" });
		let answer: string;
		try {
			fs.writeFileSync(dep, "export const NEW = 1;\n");
			await service?.sweepDocumentDrift({ force: true });
			answer = await diagnose({ path: user });
		} finally {
			restore();
		}

		expect(answer).toContain(MISSING);
	}, 30_000);

	// Recurrence: #6289 review F1, `dd-clangd header-edit-solo`. With every
	// live client holding the dependency no gap-13 record is written, and
	// nothing else told the cache: clangd published the dependent's error
	// while `lsp_diagnostics` served its cached clean for 36 s. Runs before
	// any second client exists, so no client reads the dependency closed.
	// The second form is #3405's: an unsaved push of the new bytes debounces
	// the saved touch after it, and the save goes alone.
	it.each([
		{ form: "with its push", unsavedFirst: false },
		{ form: "alone after an unsaved push", unsavedFirst: true },
	])(
		"answers the dependent's finding when every client holds the dependency and its save lands $form",
		async ({ unsavedFirst }) => {
			const { user, dep } = pair(unsavedFirst ? "held_alone" : "held");
			expect(await diagnose({ paths: [dep, user] })).not.toContain(MISSING);

			const before = fs.statSync(dep);
			fs.writeFileSync(dep, "export const NEW = 1;\n");
			// The dependency keeps its mtime, so the cache's import check cannot
			// see the change, as it cannot for a C header (it reads no includes).
			fs.utimesSync(dep, before.atime, before.mtime);
			if (unsavedFirst) await service?.openFile(dep, "export const NEW = 1;\n");
			// The announced edit: the explicit query's touch is a save.
			await diagnose({ path: dep });
			const mark = traceLines().length;
			// The batch form, which a fresh cache entry answers (the drive's poll).
			const answer = await diagnose({ paths: [user] });

			expect(answer).toContain(MISSING);
			// The server answered on the save; a re-send would clear that answer.
			expect(received(mark, "textDocument/didChange", user)).toEqual([]);
		},
		30_000,
	);

	// Recurrence: #6289 review CR2. The dependency was read closed when the
	// gap-13 event went out, and its next push to the client was an unsaved
	// open, which re-checks no dependent. Round 1 counted the record for no
	// client holding the file, so the dependent kept its stale clean.
	it("re-sends the dependent when the dependency reached its holder unsaved after the event", async () => {
		const { user, dep } = pair("unsaved");
		fs.writeFileSync(dep, "export const OLD = 1;\n");
		expect(await diagnose({ path: user })).not.toContain(MISSING);

		fs.writeFileSync(dep, "export const NEW = 1;\n");
		service?.announceCreatedFiles([], [dep]);
		await service?.openFile(dep, "export const NEW = 1;\n");

		expect(await diagnose({ path: user })).toContain(MISSING);
	}, 30_000);

	// Recurrence: #6289 review F2. A HEAD move, a bash rewrite (its primary
	// phase only) and a recovered bash rewrite (its drift pass only) pushed the
	// held dependency's new bytes as a bare didChange, which Pyrefly and clangd
	// never re-check a dependent on: Pyrefly kept the dependent's stale clean
	// for 30 s after each.
	it.each([
		{ origin: "head-move", name: "moved", drift: false },
		{ origin: "bash-recovery", name: "bashed", drift: false },
		{ origin: "bash-recovery", name: "recovered", drift: true },
	] as const)(
		"pushes a dependency a $origin publish rewrote as a save (recovered drift: $drift)",
		async ({ origin, name, drift }) => {
			const { user, dep } = pair(name);
			expect(await diagnose({ paths: [dep, user] })).not.toContain(MISSING);

			fs.writeFileSync(dep, "export const NEW = 1;\n");
			const mark = traceLines().length;
			const { BASH_RECOVERY_DRIFT_SOURCE } =
				await import("../../clients/disk-change-subscribers.js");
			await publishChange(
				origin,
				[dep],
				drift ? [BASH_RECOVERY_DRIFT_SOURCE] : undefined,
			);

			// The query is a request, so the server read every earlier notification.
			const answer = await diagnose({ path: user });
			expect(received(mark, "textDocument/didSave", dep)).toHaveLength(1);
			expect(answer).toContain(MISSING);
		},
		30_000,
	);

	// Recurrence: #6289 review F2, a settled sweep past the primary phase's
	// cap: the drift pass, not the primary phase, pushes the 65th changed file.
	// A publish names at most 64 paths, the cap, so only an unenumerable one
	// (every held document) reaches past it.
	it("pushes a changed file past the primary phase's cap as a save", async () => {
		const fillers = Array.from({ length: 64 }, (_, i) =>
			path.join(workspace, `swept_${i}.ts`),
		);
		for (const filler of fillers)
			fs.writeFileSync(filler, "export const A = 1;\n");
		const { user, dep } = pair("swept");
		// Only the 66 opens run fast; the push under test keeps the real clock.
		const stopFastClock = startFastClock(REAL_CHILD_SPEED);
		const opened = await diagnose({ paths: [...fillers, dep, user] }).finally(
			stopFastClock,
		);
		expect(opened).not.toContain(MISSING);

		for (const filler of fillers)
			fs.writeFileSync(filler, "export const B = 1;\n");
		fs.writeFileSync(dep, "export const NEW = 1;\n");
		const mark = traceLines().length;
		await publishChange("settled-sweep", "unknown");

		const answer = await diagnose({ path: user });
		expect(received(mark, "textDocument/didSave", dep)).toHaveLength(1);
		expect(answer).toContain(MISSING);
	}, 60_000);

	// Recurrence: #4535 acceptance 2, `dd-clangd header-edit`. The server
	// published the dependent's finding after the announced save; pi-lens then
	// re-sent the dependent's identical bytes (a gap-13 record written under the
	// root of the client that held the dependency), cleared that answer and
	// waited for a publish the server never sends: `inconclusive`.
	it("answers the dependent's finding after an announced edit, with no identical re-send", async () => {
		// A second live client of the server that reads the dependency closed:
		// it is what makes the gap-13 look send for a path one client holds.
		const other = path.join(workspace, "other");
		fs.mkdirSync(other, { recursive: true });
		fs.writeFileSync(
			path.join(other, "package.json"),
			'{"name":"other","version":"0.0.0"}\n',
		);
		const otherFile = path.join(other, "other.ts");
		fs.writeFileSync(otherFile, "export const other = 1;\n");
		await diagnose({ path: otherFile });

		const { user, dep } = pair("edit");
		expect(await diagnose({ paths: [dep, user] })).not.toContain(MISSING);

		fs.writeFileSync(dep, "export const NEW = 1;\n");
		// The announced edit: the explicit query's touch is a save.
		await diagnose({ path: dep });
		const mark = traceLines().length;
		const answer = await diagnose({ path: user });

		expect(answer).toContain(MISSING);
		expect(answer).not.toContain("inconclusive=1");
		const userUri = pathToFileURL(user).href;
		expect(
			traceLines()
				.slice(mark)
				.filter((line) => line === `recv textDocument/didChange ${userUri}`),
		).toEqual([]);
	}, 30_000);

	// Recurrence: the other half of the same rule. A client that reads the
	// dependency closed is the one the gap-13 event is for (#4532 gap 13), and
	// on clangd its dependent refreshes only when re-sent (a watched-files
	// event alone re-checks nothing, raw control in #4535). Counting the record
	// for no client would leave that dependent's stale clean.
	it("still re-sends the dependent on a client that reads the dependency closed", async () => {
		const reader = path.join(workspace, "reader");
		fs.mkdirSync(reader, { recursive: true });
		fs.writeFileSync(
			path.join(reader, "package.json"),
			'{"name":"reader","version":"0.0.0"}\n',
		);
		const { user, dep } = pair("closed");
		const readerUser = path.join(reader, "reader_user.ts");
		fs.writeFileSync(
			readerUser,
			'import { OLD } from "../closed_dep";\nexport {};\n',
		);
		expect(await diagnose({ paths: [dep, user] })).not.toContain(MISSING);
		expect(await diagnose({ path: readerUser })).not.toContain(MISSING);

		fs.writeFileSync(dep, "export const NEW = 1;\n");
		await diagnose({ path: dep });
		const mark = traceLines().length;
		const answer = await diagnose({ path: readerUser });

		expect(answer).toContain(MISSING);
		expect(
			traceLines()
				.slice(mark)
				.filter(
					(line) =>
						line ===
						`recv textDocument/didChange ${pathToFileURL(readerUser).href}`,
				),
		).toHaveLength(1);
	}, 30_000);

	// Recurrence: #6289 review CR1. The holder got the changed dependency
	// through an unsaved push, which re-checks no dependent, and a closed
	// reader's look then wrote the gap-13 record. Round 1 skipped that record
	// for every client holding the file, so the holder's dependent stayed
	// clean.
	it("re-sends the holder's dependent when its push of the dependency was unsaved", async () => {
		// Its own reader root, so the case runs alone and in any order.
		const reader = path.join(workspace, "reader");
		fs.mkdirSync(reader, { recursive: true });
		fs.writeFileSync(
			path.join(reader, "package.json"),
			'{"name":"reader","version":"0.0.0"}\n',
		);
		const { user, dep } = pair("pushed");
		const readerUser = path.join(reader, "pushed_reader.ts");
		fs.writeFileSync(
			readerUser,
			'import { OLD } from "../pushed_dep";\nexport {};\n',
		);
		// The reader first: its file's Created, a record the holder counts,
		// then predates the holder's touch of the dependent.
		expect(await diagnose({ path: readerUser })).not.toContain(MISSING);
		expect(await diagnose({ paths: [dep, user] })).not.toContain(MISSING);

		fs.writeFileSync(dep, "export const NEW = 1;\n");
		await service?.openFile(dep, "export const NEW = 1;\n");
		expect(await diagnose({ path: readerUser })).toContain(MISSING);

		expect(await diagnose({ path: user })).toContain(MISSING);
	}, 30_000);

	// Recurrence: #6294, the dogfood of master 7594708220. After a header was
	// broken and then restored, the dependent's read came before clangd's
	// re-check of it: the skipped touch replayed the stored "Too few arguments"
	// at once, the cache kept it, and it stayed past 8 s.
	it("reads the dependent's answer through a change, a restore and a second change of its dependency", async () => {
		const { user, dep } = pair("restored");
		const OLD = "export const OLD = 1;\n";
		fs.writeFileSync(dep, OLD);
		expect(await diagnose({ paths: [dep, user] })).not.toContain(MISSING);
		// The fake is a config-declared server, so #5131 holds one empty publish
		// after the first-open notice it queued for the dependent, until the next
		// watched-files flush; clangd is built in and never holds it. Opening
		// another new file sends that flush.
		const other = path.join(workspace, "restored_other.ts");
		fs.writeFileSync(other, "export {};\n");
		await diagnose({ path: other });

		// The dogfood's flow: the files change on disk and only the dependent is
		// queried; the query's drift look heals the dependency with a save.
		const restore = withEnv({ PI_LENS_LSP_DRIFT_CHECK_MS: "0" });
		try {
			fs.writeFileSync(dep, "export const NEW = 1;\n");
			expect(await diagnose({ paths: [user] })).toContain(MISSING);

			fs.writeFileSync(dep, OLD);
			const restored = await diagnose({ paths: [user] });
			expect(restored).not.toContain(MISSING);
			expect(restored).not.toContain("inconclusive=1");
			// The next read may come from the cache, which must not keep a replay.
			expect(await diagnose({ paths: [user] })).not.toContain(MISSING);

			// Changed again: change, revert, change-again (shape 98).
			fs.writeFileSync(dep, "export const NEW = 2;\n");
			expect(await diagnose({ paths: [user] })).toContain(MISSING);
		} finally {
			restore();
		}
	}, 30_000);

	// Recurrence: the bound on the rule above. A file that does not import the
	// saved one gets no new answer after the save, so its wait lapses; its
	// stored finding must still be the answer, on that read and the next. A
	// rule that dropped the stored answer on a save, instead of waiting for
	// the next one, loses it here.
	it("keeps an unrelated file's finding after another file's save", async () => {
		const { dep } = pair("bystander");
		fs.writeFileSync(dep, "export const OLD = 1;\n");
		const other = path.join(workspace, "bystander_other.ts");
		fs.writeFileSync(other, 'import { X } from "./bystander_nowhere";\n');
		const nowhere = "Cannot find module './bystander_nowhere'";
		expect(await diagnose({ paths: [dep, other] })).toContain(nowhere);

		const restore = withEnv({ PI_LENS_LSP_DRIFT_CHECK_MS: "0" });
		try {
			fs.writeFileSync(dep, "export const OLD = 2;\n");
			const answers = [
				await diagnose({ path: other }),
				await diagnose({ path: other }),
			];
			for (const answer of answers) {
				expect(answer).toContain(nowhere);
				expect(answer).not.toContain("inconclusive");
			}
		} finally {
			restore();
		}
	}, 30_000);

	// Recurrence: #6299 r1 (CodeRabbit PRRT_kwDORt8rec7FgcMM). Querying one
	// file twice unchanged on a push-only server must not treat the file's
	// own first-query save as another file's save and wait out `waitMs` for a
	// publication that will never arrive.
	it("reuses a single file's stored finding on an unchanged re-query without waiting out its own save", async () => {
		// Its own root so saves from earlier cases in this suite do not count.
		const soloRoot = path.join(workspace, "solo-requery");
		fs.mkdirSync(soloRoot, { recursive: true });
		fs.writeFileSync(
			path.join(soloRoot, "package.json"),
			'{"name":"solo-requery","version":"0.0.0"}\n',
		);
		const solo = path.join(soloRoot, "solo.ts");
		fs.writeFileSync(solo, 'import { X } from "./solo_nowhere";\nexport {};\n');
		const nowhere = "Cannot find module './solo_nowhere'";

		const first = await diagnose({ path: solo }, 6000);
		expect(first).toContain(nowhere);

		const { clients } = await service!.getClientsForFile(solo);
		expect(clients).toHaveLength(1);
		const waitSpy = vi.spyOn(clients[0]!.client, "waitForDiagnostics");
		try {
			const second = await diagnose({ path: solo }, 6000);

			expect(second).toContain(nowhere);
			expect(second).not.toContain("inconclusive");
			expect(waitSpy).toHaveBeenCalledTimes(1);
			expect(waitSpy.mock.calls[0]?.[2]?.minVersion).toBeUndefined();
			await expect(waitSpy.mock.results[0]?.value).resolves.toBe("answered");
		} finally {
			waitSpy.mockRestore();
		}
	}, 30_000);
});
