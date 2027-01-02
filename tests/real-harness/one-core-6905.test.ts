// flake-shape: real-process-spawn — the installed extension is loaded by pi's real SDK in one Node process over an npm layout with no host peers; a separate process is the only place two live SDK sessions, /reload and a real scripted language server can be observed together
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
	claimScratchDir,
	SCRATCH_DIR_ROOT,
} from "../../scripts/lib/scratch-dir.mjs";
import { removeTempDirSync } from "../clients/test-utils.js";
import { createNpmLayout, distEntry } from "../support/npm-layout.js";

const runFile = promisify(execFile);
const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
const driver = path.join(repoRoot, "tests/fixtures/one-core-6905-driver.mjs");

async function runCase(
	pkg: string,
	workRoot: string,
	name: string,
): Promise<Record<string, unknown>> {
	const dir = path.join(workRoot, name);
	fs.mkdirSync(dir, { recursive: true });
	const { stdout } = await runFile(
		process.execPath,
		[driver, repoRoot, pkg, dir, name],
		{ encoding: "utf8", timeout: 40_000 },
	);
	const lines = stdout.trim().split("\n");
	return JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, unknown>;
}

it.runIf(fs.existsSync(distEntry))(
	"one installed pi-lens serves two sessions, reloads only on a changed core, and re-reads its session settings (#6905)",
	async () => {
		const home = claimScratchDir(SCRATCH_DIR_ROOT, "one-core-6905");
		const pkg = createNpmLayout(path.join(home, "npm"));
		const work = path.join(home, "work");
		fs.mkdirSync(work, { recursive: true });
		try {
			const late = await runCase(pkg, work, "late");
			expect(String(late.early)).toContain("not checked");
			expect(late.lateMarker).toBe(true);
			expect(late.boots).toEqual([1]);

			const same = await runCase(pkg, work, "same-folder");
			expect(same.lateMarker).toBe(true);
			expect(same.boots).toEqual([1]);

			const reloadedPeer = await runCase(pkg, work, "two-sessions-one-reload");
			expect(reloadedPeer.lateMarker).toBe(true);
			expect(reloadedPeer.boots).toEqual([1]);

			const update = await runCase(pkg, work, "update");
			expect(update.marker).toBe(true);
			expect(update.boots).toEqual([1, 2]);

			const reloadAlone = await runCase(pkg, work, "reload-alone");
			expect(reloadAlone.boots).toEqual([1]);

			const config = await runCase(pkg, work, "reload-config");
			expect(String(config.before)).toContain("lsp.disabledServers");
			expect(config.afterHasFinding).toBe(true);

			const failed = await runCase(pkg, work, "reload-failed-server");
			expect(String(failed.before)).not.toContain("FIXED100");
			expect(failed.afterHasFinding).toBe(true);

			const tool = await runCase(pkg, work, "reload-tool-installed");
			expect(String(tool.before)).not.toContain("TOOLINSTALLED");
			expect(tool.afterHasFinding).toBe(true);
		} finally {
			removeTempDirSync(home);
		}
	},
	120_000,
);
