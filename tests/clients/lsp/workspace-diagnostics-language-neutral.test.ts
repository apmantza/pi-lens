// #2817 F7/F8: exercise cache admission through a real LSP process. The
// facts and no-facts rows are selected from the production provider predicate.
//
// The FIXTURE owns its extensions. `typescript` has a documented fallback
// (`deno`, same `.js`/`.ts` extension set), so denying only `typescript` handed
// `.js` to a real `deno lsp` on any machine where that binary starts; the fake
// server's trace — the subject of this file — then saw no `.js` traffic at all,
// and the case failed with a missing `didChange`. The denial list below is
// therefore DERIVED from the registry: every LANGUAGE-role server claiming one
// of the two extensions, so a future fallback cannot silently take the
// extension back. `lsp.disabledServers` is the documented lever for this
// ("the denied server has a fallback (`deno` for `typescript`)").
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unchangedStamp } from "../../support/unchanged-cache-context.js";
import { setupTestEnvironment } from "../test-utils.js";
import {
	PROJECT_SNAPSHOT_VERSION,
	saveProjectSnapshot,
} from "../../../clients/project-snapshot.js";
import {
	buildScopeKey,
	cacheKeyFor,
	saveWorkspaceDiagnosticsCache,
	WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
} from "../../../clients/lsp/workspace-diagnostics-cache.js";
import { importFactsApplyTo } from "../../../clients/dispatch/facts/import-facts.js";
import { LANGUAGES } from "../../../clients/language-registry.js";
import { LSP_SERVERS } from "../../../clients/lsp/server.js";
import { isAuxiliary } from "../../../clients/lsp/server-traits.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";

/**
 * Registry LANGUAGE servers that claim `extension`, oldest first. Auxiliary
 * scanners are excluded: they attach to every file and never take the language
 * role, so denying them would change the fixture's runners for no reason.
 */
function languageClaimants(extension: string): string[] {
	return LSP_SERVERS.filter(
		(server) =>
			!isAuxiliary(server) && (server.extensions ?? []).includes(extension),
	).map((server) => server.id);
}

const probe = setupTestEnvironment("pi-lens-lsp-language-");
const root = probe.tmpDir;
const workspace = path.join(root, "workspace");
const fakeServer = fileURLToPath(
	new URL("../../fixtures/fake-lsp-server.mjs", import.meta.url),
);

describe("language-neutral workspace resync (#2817)", () => {
	const factsLanguages = LANGUAGES.filter((entry) =>
		entry.extensions.some((extension) =>
			importFactsApplyTo(`file${extension}`),
		),
	);
	const noFactsLanguages = LANGUAGES.filter(
		(entry) =>
			entry.extensions.length > 0 &&
			!entry.extensions.some((extension) =>
				importFactsApplyTo(`file${extension}`),
			),
	);
	const factsLanguage = factsLanguages[0];
	const fallbackLanguage = noFactsLanguages[0];
	if (!factsLanguage || !fallbackLanguage)
		throw new Error("language registry lost a facts matrix class");
	const factsExtension = factsLanguage.extensions[0];
	const fallbackExtension = fallbackLanguage.extensions[0];
	if (!factsExtension || !fallbackExtension)
		throw new Error("language registry matrix entries need extensions");

	const factsDependency = path.join(workspace, `dependency${factsExtension}`);
	const factsImporter = path.join(workspace, `consumer${factsExtension}`);
	const fallbackImporter = path.join(workspace, `consumer${fallbackExtension}`);
	const traceFile = path.join(root, "fake-lsp.trace");
	let originalPiLensHome: string | undefined;
	console.log(
		`workspace diagnostics language matrix: facts=${factsLanguage.id}; no-facts=${fallbackLanguage.id}`,
	);

	beforeAll(async () => {
		// Host-boundary stub: this fixture intentionally uses a trusted project
		// custom server to exercise workspace resynchronization.
		setProjectTrustState("trusted");
		originalPiLensHome = process.env.PI_LENS_HOME;
		// The snapshot saved below is read from the same home.
		process.env.PI_LENS_HOME = path.join(root, ".pi-lens-home");
		fs.mkdirSync(workspace, { recursive: true });
		for (const [file, content] of [
			[factsDependency, "value = 1\n"],
			[factsImporter, "from dependency import value\n"],
			[fallbackImporter, "local value = require('dependency')\n"],
		] as const)
			fs.writeFileSync(file, content);
		fs.writeFileSync(
			path.join(workspace, ".pi-lens.json"),
			JSON.stringify({
				lsp: {
					// Derived, not hand-listed: see the header. Denies `typescript` and its
					// `deno` fallback today, and any later provider of these extensions.
					disabledServers: [
						...new Set([
							...languageClaimants(factsExtension),
							...languageClaimants(fallbackExtension),
						]),
					],
					servers: {
						"fake-language-neutral": {
							name: "fake language-neutral server",
							extensions: [factsExtension, fallbackExtension],
							command: process.execPath,
							args: [fakeServer],
							env: { FAKE_LSP_TRACE_FILE: traceFile },
							rootMarkers: [".pi-lens.json"],
						},
					},
				},
			}),
		);
		const dependencyStat = fs.statSync(factsDependency);
		const importerStat = fs.statSync(factsImporter);
		saveProjectSnapshot(workspace, {
			version: PROJECT_SNAPSHOT_VERSION,
			projectRoot: workspace,
			generatedAt: new Date().toISOString(),
			seq: 1,
			files: {
				[cacheKeyFor(factsDependency)]: {
					path: factsDependency,
					mtimeMs: dependencyStat.mtimeMs,
					size: dependencyStat.size,
					imports: [],
					lastSeq: 1,
				},
				[cacheKeyFor(factsImporter)]: {
					path: factsImporter,
					mtimeMs: importerStat.mtimeMs,
					size: importerStat.size,
					imports: [factsDependency],
					lastSeq: 1,
				},
				// Deliberately omit fallbackImporter: the real snapshot loader must
				// leave importsFor(fallbackImporter) undefined.
			},
			symbols: {},
			reverseDeps: {},
			cachedExports: [],
		});
		process.env.FAKE_LSP_TRACE_FILE = traceFile;
		fs.writeFileSync(traceFile, "");
		const { initLSPConfig, primaryServerId } =
			await import("../../../clients/lsp/config.js");
		await initLSPConfig(workspace);
		// Premise, not a subject: the fake server must be the language server for
		// these files. If a registry change hands an extension to another server,
		// this fails with the reason instead of a missing trace line downstream.
		for (const file of [factsDependency, factsImporter, fallbackImporter]) {
			expect(primaryServerId(file), path.basename(file)).toBe(
				"fake-language-neutral",
			);
		}
	});

	afterAll(async () => {
		resetProjectTrust();
		const { resetLSPService } = await import("../../../clients/lsp/index.js");
		resetLSPService({ reason: "test" });
		delete process.env.FAKE_LSP_TRACE_FILE;
		if (originalPiLensHome === undefined) delete process.env.PI_LENS_HOME;
		else process.env.PI_LENS_HOME = originalPiLensHome;
		probe.cleanup();
	});

	it("resyncs one facts and one no-facts registry language via the real server", async () => {
		const { getLSPService } = await import("../../../clients/lsp/index.js");
		const service = getLSPService();
		await service.touchFile(
			factsDependency,
			fs.readFileSync(factsDependency, "utf8"),
			{ diagnostics: "none", clientScope: "primary", source: "test" },
		);
		await service.touchFile(
			factsImporter,
			fs.readFileSync(factsImporter, "utf8"),
			{ diagnostics: "none", clientScope: "primary", source: "test" },
		);
		await service.touchFile(
			fallbackImporter,
			fs.readFileSync(fallbackImporter, "utf8"),
			{
				diagnostics: "none",
				clientScope: "primary",
				source: "test",
			},
		);
		fs.writeFileSync(factsDependency, "value = 2\n");
		fs.writeFileSync(
			factsImporter,
			"from dependency import value\n# changed\n",
		);
		fs.writeFileSync(
			fallbackImporter,
			"local value = require('dependency')\n-- changed\n",
		);
		const scopeKey = buildScopeKey("all", ["opengrep"]);
		const stale = (filePath: string) => ({
			diagnostics: [
				{
					severity: 1 as const,
					message: `stale ${path.basename(filePath)}`,
					range: {
						start: { line: 0, character: 0 },
						end: { line: 0, character: 1 },
					},
					serverId: "fake-language-neutral",
				},
			],
			count: 1,
			mtimeMs: fs.statSync(filePath).mtimeMs,
			// Force the facts dependency freshness check to run. The no-facts row
			// reaches the separate uncovered-facts fallback after the same cache hit.
			scannedAt: Date.now(),
			scopeKey,
			diskStamp: "unchanged",
			// A claim the no-facts row cannot make: the lookup would refuse it first.
			depIndexAtScan: filePath === factsImporter,
		});
		saveWorkspaceDiagnosticsCache(workspace, {
			version: WORKSPACE_DIAGNOSTICS_CACHE_VERSION,
			entries: {
				[cacheKeyFor(factsImporter)]: stale(factsImporter),
				[cacheKeyFor(fallbackImporter)]: stale(fallbackImporter),
			},
		});
		// The sweep itself: a full check first looks at every held document (#6547),
		// which would send the didChange below whatever the sweep does.
		const diskStamp = unchangedStamp(workspace);
		const results = await service.runWorkspaceDiagnostics(workspace, {
			files: [factsImporter, fallbackImporter],
			diskStamp,
		});
		const text = JSON.stringify(results);
		// The control: its entry was replayed, so the lookup served a hit.
		expect(text).toContain(`stale ${path.basename(factsImporter)}`);
		expect(text).not.toContain(`stale ${path.basename(fallbackImporter)}`);
		const dependencyUri = `file://${factsDependency}`;
		expect(fs.readFileSync(traceFile, "utf8")).toContain(
			`textDocument/didChange ${dependencyUri}`,
		);
		fs.writeFileSync(traceFile, "");
		expect(fs.readFileSync(traceFile, "utf8")).toBe("");
		// The persisted snapshot is the real facts loader. Removing its importer
		// edge must remove the dependency touch, not merely change labels.
		saveProjectSnapshot(workspace, {
			version: PROJECT_SNAPSHOT_VERSION,
			projectRoot: workspace,
			generatedAt: new Date().toISOString(),
			seq: 2,
			files: {
				[cacheKeyFor(factsDependency)]: {
					path: factsDependency,
					mtimeMs: fs.statSync(factsDependency).mtimeMs,
					size: fs.statSync(factsDependency).size,
					imports: [],
					lastSeq: 2,
				},
			},
			symbols: {},
			reverseDeps: {},
			cachedExports: [],
		});
		await service.runWorkspaceDiagnostics(workspace, {
			files: [factsImporter],
			diskStamp,
		});
		expect(fs.readFileSync(traceFile, "utf8")).not.toContain(
			`textDocument/didChange ${dependencyUri}`,
		);
		expect(importFactsApplyTo(`file${factsExtension}`)).toBe(true);
		expect(importFactsApplyTo(`file${fallbackExtension}`)).toBe(false);
	}, 30_000);
});
