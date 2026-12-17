/**
 * #4535: a dependency changes and its open dependent must answer the change.
 * clangd 22.1 and Pyrefly 1.3.2 re-check a dependent only when the dependency
 * is saved (or a watched-files event names it), never on a bare didChange, and
 * clangd publishes nothing for a re-send of identical bytes (raw-server
 * controls and the `dd-drift python`, `dd-clangd header-edit` and
 * `dd-clangd header-drift` drives in the PR body).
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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { withEnv } from "../support/with-env.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../clients/test-utils.js";

const PREFIX = "pi-lens-4535-dependent-refresh-";
const fakeServer = fileURLToPath(
	new URL("../fixtures/fake-lsp-server.mjs", import.meta.url),
);
const env = setupTestEnvironment(PREFIX);
const workspace = env.tmpDir;
const trace = path.join(workspace, "server.trace");

async function diagnose(
	args: { paths: string[] } | { path: string },
): Promise<string> {
	const { createLspDiagnosticsTool } =
		await import("../../tools/lsp-diagnostics.js");
	const result = (await createLspDiagnosticsTool().execute(
		"probe-4535-dependents",
		{ ...args, serverScope: "primary", waitMs: 3000, concurrency: 1 },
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
	  }
	| undefined;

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
});
