/**
 * One linter row dispatched with its tool hidden (#6744); the parent built the
 * environment (`scripts/lib/smoke-absent.mjs`). Writes what the runner said.
 * The fixtures ship no dependency directory, so the copy holds no project copy
 * of a tool, and no row setup runs: it would build with the hidden tool.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hideSpawns } from "./lib/smoke-absent.mjs";
import { adoptFixtureProjectTrust } from "./lib/lsp-fixture-workspace.mjs";
import { LINTER_EVENTS } from "./lib/smoke-linter-events.mjs";
import { dispatchRow, FIXTURES } from "./smoke-tools.mjs";

const [linter, out] = process.argv.slice(2);
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
await adoptFixtureProjectTrust({ repoRoot });
const { dispatchLintDetailed } = await import(
	pathToFileURL(
		path.join(repoRoot, "dist", "clients", "dispatch", "integration.js"),
	).href
);
const spec = LINTER_EVENTS[linter];
hideSpawns(spec.absent.hide);
const main = FIXTURES.find(
	(f) => f.lang === spec.row && f.targets.includes(linter),
);
const result = await dispatchRow(
	dispatchLintDetailed,
	{ ...main, setup: undefined },
	{},
	({ runners }, _workspace, { before, after }) => ({
		seen: runners.find((r) => r.runnerId === linter)?.result ?? null,
		trees: { before: [...before], after: [...after] },
	}),
	{ lsp: false },
);
fs.writeFileSync(out, JSON.stringify(result));
process.exit(0);
