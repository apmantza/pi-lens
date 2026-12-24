// flake-shape: real-process-spawn — whether a shipped command starts without pi is decided by Node resolving its imports from an install outside the checkout; an in-process import resolves the checkout's own typebox and pi-tui and cannot show it
// lane: windows-vitest
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	checkoutTools,
	runInstalledCommands,
} from "../../scripts/installed-commands.mjs";
import {
	claimScratchDir,
	SCRATCH_DIR_ROOT,
} from "../../scripts/lib/scratch-dir.mjs";
import { removeTempDirSync } from "../clients/test-utils.js";
import { commandEnv } from "../support/installed-commands.js";
import { createNpmLayout, distEntry } from "../support/npm-layout.js";
import { npx, pinnedPackArgs } from "../support/pinned-npm.js";

// Recurrence prevented (#6480): `pi-lens` and `pi-lens-mcp` crashed at launch
// from every npm install through 4.7.0, because they import packages that only
// pi supplies, and every checkout of ours has them as dev dependencies.

const repoRoot = path.resolve(import.meta.dirname, "../..");

describe.runIf(fs.existsSync(distEntry))(
	"the shipped commands with no pi (#6480)",
	() => {
		let scratch: string;
		let tarball: string;

		beforeAll(() => {
			scratch = claimScratchDir(SCRATCH_DIR_ROOT, "npm-commands");
			// The pack takes the dist/ that is already built. The pinned npm,
			// because the host's npm 9 or 10 runs `prepare` (a rebuild of dist/)
			// even under --ignore-scripts.
			const name = execFileSync(
				npx,
				pinnedPackArgs(["--ignore-scripts", "--silent"]),
				{
					cwd: repoRoot,
					env: {
						...commandEnv(scratch),
						npm_config_pack_destination: scratch,
					},
					encoding: "utf8",
					shell: process.platform === "win32",
					timeout: 120_000,
				},
			).trim();
			tarball = path.join(scratch, name.split(/\r?\n/).at(-1) ?? "");
		}, 180_000);

		afterAll(() => removeTempDirSync(scratch));

		it.each([
			["the packed tarball", true],
			["pi's npm layout", false],
		])(
			"starts all three commands from %s",
			async (_label, packed) => {
				const dir = path.join(scratch, packed ? "tarball" : "layout");
				const packageDir = createNpmLayout(dir, packed ? tarball : undefined);
				const env = commandEnv(dir);
				// The run below follows `bin`, so a dropped command would pass it
				// (#6486 C7).
				const { bin } = JSON.parse(
					fs.readFileSync(path.join(packageDir, "package.json"), "utf8"),
				);
				expect(Object.keys(bin).sort((a, b) => a.localeCompare(b))).toEqual([
					"pi-lens",
					"pi-lens-analyze",
					"pi-lens-mcp",
				]);
				expect(
					await runInstalledCommands(packageDir, dir, {
						env,
						expectedTools: await checkoutTools(env, dir),
					}),
				).toEqual([]);
			},
			120_000,
		);
	},
);
