// flake-shape: in-process-mock — the sweep drives the real LSPService and only the language-server client stands in, reproducing its already-open cache clear; no real server is faithful here without a binary per cell
// flake-shape: never-settling-wait — the no-republish server must stay silent on identical bytes; only touchFile's own budget may end the wait, and a settled promise would fake the republish under test
// flake-shape: service-double — the client double must model sent-content, publication stamps and the cache clear jointly; no shared factory models a no-republish server
/**
 * #6162: a full sweep (`runWorkspaceDiagnostics`) over a warm, already-open
 * document must not lose the finding the server already published.
 *
 * Mechanism: `preOpenGroupFiles` re-sent identical bytes to an already-open
 * document. The client's already-open branch clears the cached diagnostics
 * (`handleNotifyOpenOnce`, clients/lsp/client.ts) and servers that do not
 * republish unchanged text (marksman reproduced live; clangd documented at
 * clients/lsp/index.ts "clangd does not republish for identical bytes")
 * never answer again, so the sweep touch lapses inconclusive with the
 * finding gone. The fix reuses the existing `shouldSkipNotify` rule in the
 * pre-open pass: a document the client already holds with exactly these
 * bytes is not re-sent.
 *
 * The double below is a process-boundary fake only in the sense the other
 * sweep suites use (the mocked `createLSPClient`): its `notify.open`
 * reproduces the real client's already-open cache clear plus a
 * no-republish server (identical bytes clear and stay silent; changed
 * bytes publish the finding and advance the per-path publication stamp).
 * Real marksman/clangd confirmation is the live probe quoted in the PR.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CASCADE_DIAGNOSTICS_TTL_MS } from "../../../clients/cascade-types.js";
import { hashDiagnosticContent } from "../../../clients/lsp/diagnostic-binding.js";
import type { LSPDiagnostic } from "../../../clients/lsp/client.js";
import { removeTempDirSync } from "../test-utils.js";
import { makeClientNotifyDouble } from "../../support/lsp-client-notify-double.js";

const getServersForFileWithConfig = vi.fn();
const createLSPClient = vi.fn();
vi.mock("../../../clients/lsp/client.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../clients/lsp/client.js")>()),
	createLSPClient,
}));

function makeServer(id: string, ext: string) {
	return {
		id,
		name: id,
		extensions: [ext],
		idleEviction: "resident",
		root: async () => "C:/repo",
		spawn: vi.fn(async () => ({ process: {}, source: "test" })),
	};
}

function makeSweepClient(serverId: string, mode: "no-republish" | "republish") {
	const openDocuments = new Set<string>();
	const sent = new Map<string, { hash: string }>();
	const cache = new Map<string, { diags: LSPDiagnostic[]; ts: number }>();
	// Real client's per-path stamp: bumped on store, deleted when the cached
	// answer is cleared (clearDiagnosticsForPath), so a cleared path reads 0.
	const versions = new Map<string, number>();
	let versionCounter = 0;
	const finding: LSPDiagnostic = {
		range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
		severity: 1,
		source: serverId,
		serverId,
		message: "seeded finding",
	};
	const publish = (filePath: string) => {
		cache.set(filePath, { diags: [finding], ts: Date.now() });
		versionCounter += 1;
		versions.set(filePath, versionCounter);
	};
	const notify = makeClientNotifyDouble({
		open: vi.fn(async (filePath: string, content: string) => {
			const hash = hashDiagnosticContent(content);
			if (openDocuments.has(filePath)) {
				// Real client already-open branch: clear the cached answer.
				const identical = sent.get(filePath)?.hash === hash;
				cache.delete(filePath);
				versions.delete(filePath);
				sent.set(filePath, { hash });
				if (identical && mode === "no-republish") {
					// No-republish server: identical bytes never re-answer.
					return;
				}
				publish(filePath);
				return;
			}
			openDocuments.add(filePath);
			sent.set(filePath, { hash });
			publish(filePath);
		}) as never,
	});
	return {
		isAlive: () => true,
		shutdown: async () => {},
		getWorkspaceDiagnosticsSupport: () => ({
			advertised: false,
			mode: "push-only" as const,
			diagnosticProviderKind: "none",
		}),
		getOperationSupport: () => ({}),
		serverId,
		getSentContent: (filePath: string) => sent.get(filePath),
		hasNotifyInFlight: () => false,
		getDiagnosticsVersionForPath: (filePath: string) =>
			versions.get(filePath) ?? 0,
		getDiagnostics: vi.fn(
			(filePath: string) => cache.get(filePath)?.diags ?? [],
		),
		getTrackedDiagnosticPaths: () => [...cache.keys()],
		getAllDiagnostics: () =>
			new Map(
				[...cache.entries()].map(([k, v]) => [k, { diags: v.diags, ts: v.ts }]),
			),
		pruneDiagnostics: (
			predicate: (
				filePath: string,
				ts: number,
				diags: LSPDiagnostic[],
			) => boolean,
		) => {
			let removed = 0;
			for (const [filePath, entry] of [...cache.entries()]) {
				if (!predicate(filePath, entry.ts, entry.diags)) continue;
				cache.delete(filePath);
				versions.delete(filePath);
				removed++;
			}
			return removed;
		},
		notify,
		waitForDiagnostics: vi.fn(
			async (filePath: string, ms: number, opts?: { minVersion?: number }) => {
				const answered =
					opts?.minVersion !== undefined
						? (versions.get(filePath) ?? 0) > opts.minVersion
						: cache.has(filePath);
				if (answered) return "answered" as const;
				// Never settles: `touchFile` cuts the wait at its own server
				// budget, exactly as a silent server lapses.
				void ms;
				return new Promise<never>(() => {});
			},
		),
	};
}

const cases = [
	{
		serverId: "marksman",
		ext: ".md",
		file: "bad.md",
		content: "[x](./missing.md)\n",
	},
	{
		serverId: "clangd",
		ext: ".cpp",
		file: "bad.cpp",
		content: "int main( {\n",
	},
] as const;

describe("runWorkspaceDiagnostics — sweep pre-open does not resend held bytes (#6162)", () => {
	let tmp: string;

	beforeEach(async () => {
		vi.resetModules();
		(await import("../../../clients/lsp/config.js"))._setServersForFileForTests(
			getServersForFileWithConfig,
		);
		getServersForFileWithConfig.mockReset();
		createLSPClient.mockReset();
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-wsd-preopen6162-"));
		vi.stubEnv("PI_LENS_LSP_TOUCH_DEBOUNCE_MS", "600000");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		removeTempDirSync(tmp);
	});

	for (const c of cases) {
		it(`keeps the warm ${c.serverId} finding through a full sweep over the same bytes`, async () => {
			const filePath = path.join(tmp, c.file);
			fs.writeFileSync(filePath, c.content);
			const server = makeServer(c.serverId, c.ext);
			getServersForFileWithConfig.mockImplementation((fp: string) =>
				fp.endsWith(c.ext) ? [server] : [],
			);
			const client = makeSweepClient(c.serverId, "no-republish");
			createLSPClient.mockResolvedValue(client);

			const { LSPService } = await import("../../../clients/lsp/index.js");
			const service = new LSPService();
			// Warm: a byte-changing touch publishes and confirms the finding.
			const warm = await service.touchFile(filePath, c.content, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "primary",
				source: "test_6162_warm",
			});
			expect(warm?.diags.map((d) => d.message)).toContain("seeded finding");
			const opensAfterWarm = client.notify.open.mock.calls.length;

			const results = await service.runWorkspaceDiagnostics(tmp, {
				files: [filePath],
			});

			expect(results).toHaveLength(1);
			expect(results[0]?.timedOut).toBeFalsy();
			expect(results[0]?.diagnostics.map((d) => d.message)).toContain(
				"seeded finding",
			);
			// The pre-open must not re-send the held bytes at all.
			expect(client.notify.open.mock.calls.length).toBe(opensAfterWarm);
			expect(client.getDiagnostics(filePath).map((d) => d.message)).toContain(
				"seeded finding",
			);
		}, 15_000);
	}

	it("pre-open rechecks after the warm answer is pruned but bytes are still held", async () => {
		// Short sweep budget: on the red path the touch lapses at this bound
		// instead of racing the test's own timeout.
		vi.stubEnv("PI_LENS_LSP_WORKSPACE_PER_FILE_MS", "3000");
		const c = cases[0];
		const filePath = path.join(tmp, c.file);
		fs.writeFileSync(filePath, c.content);
		const server = makeServer(c.serverId, c.ext);
		getServersForFileWithConfig.mockImplementation((fp: string) =>
			fp.endsWith(c.ext) ? [server] : [],
		);
		const client = makeSweepClient(c.serverId, "republish");
		createLSPClient.mockResolvedValue(client);

		const { LSPService } = await import("../../../clients/lsp/index.js");
		const service = new LSPService();
		const warm = await service.touchFile(filePath, c.content, {
			diagnostics: "document",
			collectDiagnostics: true,
			clientScope: "primary",
			source: "test_6162_prune_warm",
		});
		expect(warm?.diags.map((d) => d.message)).toContain("seeded finding");
		const opensAfterWarm = client.notify.open.mock.calls.length;

		// Real prune path: service.getAllDiagnostics() prunes answers older
		// than CASCADE_DIAGNOSTICS_TTL_MS. Inject the clock only for that call.
		const realNow = Date.now();
		const nowSpy = vi
			.spyOn(Date, "now")
			.mockImplementation(() => realNow + CASCADE_DIAGNOSTICS_TTL_MS + 1);
		try {
			await service.getAllDiagnostics();
		} finally {
			nowSpy.mockRestore();
		}
		// Prune removed the answer but kept the sent-content record.
		expect(client.getDiagnostics(filePath)).toEqual([]);
		expect(client.getDiagnosticsVersionForPath(filePath)).toBe(0);
		expect(client.getSentContent(filePath)?.hash).toBe(
			hashDiagnosticContent(c.content),
		);

		const results = await service.runWorkspaceDiagnostics(tmp, {
			files: [filePath],
		});

		expect(results).toHaveLength(1);
		expect(results[0]?.timedOut).toBeFalsy();
		expect(results[0]?.diagnostics.map((d) => d.message)).toContain(
			"seeded finding",
		);
		// Exactly one recovery resend: the pre-open, which the touch then
		// debounces as usual because the answer is back.
		expect(client.notify.open.mock.calls.length).toBe(opensAfterWarm + 1);
	}, 15_000);
});
