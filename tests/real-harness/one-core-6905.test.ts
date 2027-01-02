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
import { mergeWindowsEnvironment } from "../../clients/safe-spawn.js";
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
	opts?: { isolatedPath?: boolean },
): Promise<Record<string, unknown>> {
	const dir = path.join(workRoot, name);
	fs.mkdirSync(dir, { recursive: true });
	const env = opts?.isolatedPath
		? mergeWindowsEnvironment(process.env, {
				PATH: `${path.join(dir, "bin")}${path.delimiter}${path.dirname(process.execPath)}`,
			})
		: undefined;
	const { stdout } = await runFile(
		process.execPath,
		[driver, repoRoot, pkg, dir, name],
		{ encoding: "utf8", timeout: 40_000, ...(env ? { env } : {}) },
	);
	const lines = stdout.trim().split("\n");
	return JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, unknown>;
}

it.runIf(fs.existsSync(distEntry))(
	"one installed pi-lens shares a core only while another session is open, reloads fresh alone, and picks up updates (#6905)",
	async () => {
		const home = claimScratchDir(SCRATCH_DIR_ROOT, "one-core-6905");
		const pkg = createNpmLayout(path.join(home, "npm"));
		const pkgUpdate = createNpmLayout(path.join(home, "npm-update"));
		const work = path.join(home, "work");
		fs.mkdirSync(work, { recursive: true });
		try {
			// Entry state table (all open-entry / digest / throw / shutdown cells)
			const table = await runCase(pkg, work, "entry-state-table");
			expect(table).toMatchObject({
				id1: 1,
				openAfter1: 1,
				id2: 1,
				openAfter2: 2,
				openAfterPi2Shut: 1,
				id3: 1,
				openAfterDoubleShut: 1,
				threwWithPeer: true,
				openAfterThrowWithPeer: 1,
				openBeforePi1Shut: 1,
				pi1Order: ["core-shutdown:1:open=1"],
				openAfterPi1Shut: 0,
				id4: 2,
				threwAlone: true,
				openAfterThrowAlone: 0,
				id5: 3,
				id6: 3,
				id7: 4,
				tag7: "v2",
			});

			// Real pi SDK session_shutdown ordering on reload / new / resume / quit
			const rtOrder = await runCase(pkg, work, "runtime-new-resume-fork");
			expect(rtOrder.order).toEqual([
				"start:1",
				"shutdown:1:reload",
				"start:2",
				"shutdown:2:new",
				"start:3",
				"shutdown:3:resume",
				"start:4",
				"shutdown:4:quit",
			]);

			const late = await runCase(pkg, work, "late");
			expect(String(late.early)).toContain("not checked");
			expect(late.lateMarker).toBe(true);
			expect(late.boots).toEqual([1]);

			const same = await runCase(pkg, work, "same-folder");
			expect(same.lateMarker).toBe(true);
			expect(same.boots).toEqual([1]);

			const reloadedPeer = await runCase(pkg, work, "two-sessions-one-reload");
			expect(reloadedPeer.lateMarker).toBe(true);
			expect(reloadedPeer.peerASurvived).toBe(true);
			expect(reloadedPeer.boots).toEqual([1]);

			const reloadedPrimary = await runCase(
				pkg,
				work,
				"two-sessions-primary-reload",
			);
			expect(String(reloadedPrimary.beforeA)).toContain("lsp.disabledServers");
			expect(reloadedPrimary.afterAHasFinding).toBe(true);
			expect(reloadedPrimary.peerBAfter).toBe(true);
			expect(reloadedPrimary.boots).toEqual([1]);

			const reloadAlone = await runCase(pkg, work, "reload-alone");
			expect(reloadAlone.boots).toEqual([1, 2]);

			const secondCloses = await runCase(
				pkg,
				work,
				"second-closes-then-reload",
			);
			expect(secondCloses.bootsWhileTwoOpen).toEqual([1]);
			expect(secondCloses.bootsAfterReload).toEqual([1, 2]);

			// A subagent its runner disposed sends no session_shutdown.
			const secondDisposed = await runCase(
				pkg,
				work,
				"second-disposed-then-reload",
			);
			expect(secondDisposed.bootsWhileTwoOpen).toEqual([1]);
			expect(secondDisposed.bootsAfterReload).toEqual([1, 2]);

			const config = await runCase(pkg, work, "reload-config");
			expect(String(config.before)).toContain("lsp.disabledServers");
			expect(config.afterHasFinding).toBe(true);
			expect(config.boots).toEqual([1, 2]);

			const failed = await runCase(pkg, work, "reload-failed-server");
			expect(String(failed.before)).not.toContain("FIXED100");
			expect(failed.afterHasFinding).toBe(true);
			expect(failed.boots).toEqual([1, 2]);

			const tool = await runCase(pkg, work, "reload-tool-installed");
			expect(String(tool.before)).not.toContain("TOOLINSTALLED");
			expect(tool.afterHasFinding).toBe(true);
			expect(tool.boots).toEqual([1, 2]);

			const f1Biome = await runCase(pkg, work, "reload-f1-biome", {
				isolatedPath: true,
			});
			expect(f1Biome.beforeFormatted).toBe(false);
			expect(f1Biome.afterFormatted).toBe(true);
			expect(f1Biome.boots).toEqual([1, 2]);

			const f2Jdk = await runCase(pkg, work, "reload-f2-jdk", {
				isolatedPath: true,
			});
			// A CI machine has a JDK of its own, so this may name that one.
			expect(String(f2Jdk.beforeEnv)).toMatch(/^JAVA_HOME=(?!.*jdk-99)/);
			expect(f2Jdk.afterHasJavaHome).toBe(true);
			expect(f2Jdk.boots).toEqual([1, 2]);

			// F5: run update last and on its own layout copy so shared pkg stays untouched
			const update = await runCase(pkgUpdate, work, "update");
			expect(update.marker).toBe(true);
			expect(update.boots).toEqual([1, 2]);
		} finally {
			removeTempDirSync(home);
		}
	},
	180_000,
);
