#!/usr/bin/env node
/**
 * Time discovery, not server startup or graph construction. After npm run build:
 *   node scripts/bench-discovery.mjs lsp <trusted-git-root>
 *   node scripts/bench-discovery.mjs graph <trusted-git-root>
 * Run separately so neither first walk inherits the other's tracked index.
 * Counts and hashes describe the returned paths, subject to production caps.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { relative } from "node:path";
import {
	adoptFixtureProjectTrust,
	withScratchHome,
} from "./lib/lsp-fixture-workspace.mjs";

const [route, directory] = process.argv.slice(2);
assert(
	(route === "lsp" || route === "graph") && directory,
	"usage: node scripts/bench-discovery.mjs <lsp|graph> <trusted-git-root>",
);
const root = realpathSync(directory);
const home = realpathSync(homedir());
withScratchHome({ tmpPrefix: "discovery-bench-" });
const { isAtOrAboveHomeDir } = await import("../clients/path-utils.js");
assert(
	statSync(root).isDirectory() && !isAtOrAboveHomeDir(root, home),
	"unsafe discovery root",
);
const { adoptProjectTrustFromContext } =
	await import("../clients/project-trust.js");
await adoptFixtureProjectTrust({ adopt: adoptProjectTrustFromContext });
const { getTrackedFilesSnapshot } =
	await import("../clients/git-tracked-ignore.js");
const { getGraphSourceFiles } =
	await import("../clients/review-graph/builder.js");
const { __collectWorkspaceDiagnosticFilesForTest: collectWorkspaceFiles } =
	await import("../clients/lsp/index.js");
if (route === "lsp") {
	const { initLSPConfig } = await import("../clients/lsp/config.js");
	await initLSPConfig(root);
}

for (const pass of ["first", "repeat"]) {
	const start = performance.now();
	const { files, entriesVisited, entryBudgetExceeded, maxFileCount } =
		route === "lsp"
			? { files: await collectWorkspaceFiles(root) }
			: await getGraphSourceFiles(root);
	const ms = performance.now() - start;
	const tracked = getTrackedFilesSnapshot(root);
	assert(tracked, "no tracked index; pass the root of a Git checkout");
	const paths = files.map((file) => relative(root, file));
	console.log(
		JSON.stringify({
			route,
			pass,
			ms,
			tracked: tracked.size,
			returned: files.length,
			entriesVisited,
			entryBudgetExceeded,
			maxFileCount,
			sha256: createHash("sha256").update(JSON.stringify(paths)).digest("hex"),
		}),
	);
}
