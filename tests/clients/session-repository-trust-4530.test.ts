// flake-shape: real-process-spawn — each cell plants an executable that writes a marker file and asks the real spawn seam, PATH lookup and package-manager query to start it; whether the kernel ran the project's bytes is only observable from a real child.
// flake-shape: ungoverned-wait-for — the late-write cell holds a real formatter detection open inside a child `go` until the cell has changed trust, and the only sign the child started is the file it writes, so vi.waitFor joins that file.
/**
 * #4530: a bare lookup never runs the session repository's bytes while pi has
 * not trusted the project.
 *
 * The rule (`clients/session-repository.ts`): a file a LOOKUP would start (a
 * bare name resolved through a search path, a `which` answer, a global bin dir
 * entry) is refused, and a search-path entry is dropped, when pi trust is not
 * `trusted` and the kernel-real path belongs to the session repository: the
 * session root (this process's cwd, below HOME), the project-local bin dirs of
 * its ancestors below HOME, and every checkout sharing the session checkout's
 * git commondir. pi-lens's own data dir never counts.
 *
 * Every cell plants an executable that writes a marker file, starts it through
 * the production seam (`safeSpawnAsync`, `findGlobalBinary`, `findCommandAsync`,
 * the installer's PATH walk, `launchLSP`), and reads the marker: the marker is
 * the only independent evidence of which bytes the kernel ran. The cell ids
 * (F1..F13, I1..I15, A1..A13) are the failure list and state table in the PR.
 *
 * POSIX cells run on every POSIX lane; the planted scripts are `#!/bin/sh`.
 * The Windows cells (F13) run on the Windows lane only.
 */
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { truncateForLedger } from "../../clients/ledger-bounds.js";
import { createAvailabilityLatch } from "../../clients/dispatch/runners/utils/availability-policy.js";
import { resetDispatchAvailabilityState } from "../../clients/dispatch/runners/utils/runner-helpers.js";
import {
	biomeFormatter,
	prettierFormatter,
	clearFormatterCache,
	getFormattersForFile,
	gofmtFormatter,
} from "../../clients/formatters.js";
import { GovulncheckClient } from "../../clients/govulncheck-client.js";
import {
	getToolPath,
	isCommandAvailable,
	isSpawnableCommand,
	resetPathWalkMemo,
} from "../../clients/installer/index.js";
import {
	launchLSP,
	type LSPProcess,
	withLspProjectCodePermission,
} from "../../clients/lsp/launch.js";
import {
	_resetJvmRuntimeCacheForTests,
	resolveJavaRuntimeEnv,
} from "../../clients/lsp/jvm-runtime.js";
import {
	_resetPackageManagerCache,
	allAvailableGlobalBinDirs,
	findGlobalBinary,
	findNodeToolBinary,
} from "../../clients/package-manager.js";
import prismaValidateRunner from "../../clients/dispatch/runners/prisma-validate.js";
import { RUNNERS, TestRunnerClient } from "../../clients/test-runner-client.js";
import { makeRunnerCtx } from "../support/runner-ctx.js";
import { compileLspRegistry } from "../../clients/lsp/config.js";
import { GoServer, RustServer } from "../../clients/lsp/server.js";
import {
	resetProjectTrust,
	setHostProjectTrustLoader,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { RustClient } from "../../clients/rust-client.js";
import { withUnadmittedRootSpawns } from "../../clients/session-repository.js";
import {
	findCommandAsync,
	safeSpawnAsync,
	trustScopedSearchPath,
} from "../../clients/safe-spawn.js";
import {
	installPathProbeStub,
	type PathProbeStub,
	writeStandIn,
} from "../support/path-probe-stub.js";
import { withEnv } from "../support/with-env.js";
import { pinFixtureHome, setupTestEnvironment } from "./test-utils.js";

import { readNdjsonRows } from "../support/ndjson-rows.js";
import {
	flushExtensionLog,
	getExtensionLogPath,
} from "../../clients/extension-log.js";
import { BiomeClient } from "../../clients/biome-client.js";

const TOOL = "pi-lens-4530-tool";
const POSIX = process.platform !== "win32";

interface Layout {
	root: string;
	home: string;
	/** Main checkout of the session repository; the session root by default. */
	main: string;
	/** A linked worktree of `main`'s repository, beside it under HOME. */
	wt: string;
	/** A directory outside HOME and outside every checkout. */
	outside: string;
	/** pi-lens's data dir (PI_LENS_HOME), outside the session. */
	data: string;
}

let layout: Layout;
let stub: PathProbeStub;
let cleanups: Array<() => void> = [];
let originalCwd: string;

/**
 * Real git metadata, written by hand: a main checkout and one linked worktree.
 * HOME is pinned outside the fixture root the harness deletes (#4776 review:
 * a child that outlives its cell writes to its inherited HOME, and a home
 * inside the deleted root would re-create it); the checkouts live under it,
 * because the rule's ceiling is HOME.
 */
function makeLayout(): Layout {
	const env = setupTestEnvironment("pi-lens-4530-trust-");
	cleanups.push(env.cleanup);
	const pinned = pinFixtureHome("4530-trust");
	cleanups.push(pinned.restore);
	const root = fs.realpathSync(env.tmpDir);
	const home = fs.realpathSync(pinned.home);
	const main = path.join(home, "main");
	const wt = path.join(home, "wt");
	const outside = path.join(root, "outside");
	const data = path.join(root, "data");
	for (const dir of [main, wt, outside, data])
		fs.mkdirSync(dir, { recursive: true });
	fs.mkdirSync(path.join(main, ".git"));
	fs.writeFileSync(path.join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
	linkWorktree(main, wt, "wt");
	return { root, home, main, wt, outside, data };
}

/** Real git metadata making `dir` a linked worktree of `main`, named `name`. */
function linkWorktree(main: string, dir: string, name: string): void {
	const gitDir = path.join(main, ".git", "worktrees", name);
	fs.mkdirSync(gitDir, { recursive: true });
	fs.writeFileSync(path.join(gitDir, "HEAD"), `ref: refs/heads/${name}\n`);
	fs.writeFileSync(path.join(gitDir, "commondir"), "../..\n");
	fs.writeFileSync(path.join(gitDir, "gitdir"), `${path.join(dir, ".git")}\n`);
	fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${gitDir}\n`);
}

/**
 * An executable `TOOL` in `dir` that records, in `marker`, that it ran. The
 * body is the host shell's: a `.cmd` under cmd.exe has no `printf`, so a POSIX
 * body would fail without writing the marker and the Windows cells could not
 * red.
 */
function plant(dir: string, marker: string, name = TOOL): string {
	const body = POSIX ? `printf ran > '${marker}'` : `echo ran> "${marker}"`;
	return writeStandIn(dir, name, body);
}

function ran(marker: string): boolean {
	return fs.existsSync(marker);
}

/**
 * #4909: a stand-in that exits can outlive `launchLSP`'s startup window on a
 * loaded host, so the launch resolves instead of rejecting. Either outcome
 * proves a start; a resolved one waits for the exit, so the marker is written.
 */
async function startedAndExited(
	launch: Promise<{ process: LSPProcess } | undefined>,
): Promise<void> {
	let launched: { process: LSPProcess } | undefined;
	try {
		launched = await launch;
	} catch (error) {
		expect(String(error)).toMatch(/exited immediately/);
		return;
	}
	const child = launched?.process.process;
	expect(child).toBeDefined();
	if (child && child.exitCode === null && child.signalCode === null) {
		await once(child, "exit");
	}
}

/** The lines a stand-in appended to `log`, oldest first; none when it never ran. */
function readLog(log: string): string[] {
	if (!fs.existsSync(log)) return [];
	return fs
		.readFileSync(log, "utf8")
		.split("\n")
		.filter((line) => line.length > 0);
}

/**
 * Trust-refusal subjects as the ledger RETAINS them: `subjectForLedger`
 * bounds every retained ledger field, the identity subject included, through
 * `truncateForLedger` (#1366), so at a worktree path whose fixture paths
 * exceed `LEDGER_FIELD_MAX` (#5246) the record carries the bounded form with
 * an ellipsis, and the assertion compares against that same bound.
 */
function trustRefusals(): string[] {
	return (
		getDegradationSummary()
			.find((group) => group.kind === "trust-refusal")
			?.latestReasons.map((entry) => entry.subject) ?? []
	);
}

function enterSession(dir: string): void {
	process.chdir(dir);
}

beforeEach(() => {
	originalCwd = process.cwd();
	resetProjectTrust();
	resetDegradationLedger();
	_resetPackageManagerCache();
	_resetJvmRuntimeCacheForTests();
	resetPathWalkMemo();
	clearFormatterCache();
	layout = makeLayout();
	cleanups.push(withEnv({ PI_LENS_HOME: layout.data }));
	// Hermetic: PATH holds only the stub's stand-ins and the host's `which`,
	// so no lookup reaches a package manager the test did not plant.
	if (POSIX) {
		const stubRoot = path.join(layout.root, "stub-root");
		fs.mkdirSync(stubRoot);
		stub = installPathProbeStub(stubRoot);
		cleanups.push(() => stub.restore());
	}
	enterSession(layout.main);
});

afterEach(() => {
	process.chdir(originalCwd);
	for (const cleanup of cleanups.reverse()) cleanup();
	cleanups = [];
	resetProjectTrust();
	resetDegradationLedger();
	_resetPackageManagerCache();
	_resetJvmRuntimeCacheForTests();
	resetPathWalkMemo();
	clearFormatterCache();
});

describe.skipIf(!POSIX)("bare lookups under untrusted pi trust (#4530)", () => {
	it("F1/I5: refuses a linked worktree's bin dir and lets the global entry answer", async () => {
		const global = path.join(layout.outside, "global-bin");
		const projectMarker = path.join(layout.root, "project-ran");
		const globalMarker = path.join(layout.root, "global-ran");
		plant(path.join(layout.wt, "node_modules", ".bin"), projectMarker);
		plant(global, globalMarker);

		for (let run = 0; run < 2; run += 1) {
			const result = await safeSpawnAsync(TOOL, [], {
				cwd: layout.wt,
				env: { PATH: `node_modules/.bin${path.delimiter}${global}` },
				timeout: 10_000,
			});
			expect(result.status).toBe(0);
		}

		expect(ran(projectMarker)).toBe(false);
		expect(ran(globalMarker)).toBe(true);
		// One bounded row for the dropped entry, however many spawns met it.
		expect(trustRefusals()).toEqual([
			truncateForLedger(
				`project-path-entry:${path.join(layout.wt, "node_modules", ".bin")}`,
			),
		]);
	});

	it("F2/I8: judges `link/..` where the kernel resolves it, not lexically", async () => {
		const marker = path.join(layout.root, "project-ran");
		fs.mkdirSync(path.join(layout.main, "sub"));
		plant(layout.main, marker);
		fs.symlinkSync(
			path.join(layout.main, "sub"),
			path.join(layout.outside, "link"),
		);
		const entry = `${path.join(layout.outside, "link")}${path.sep}..`;

		const result = await safeSpawnAsync(TOOL, [], {
			env: { PATH: entry },
			timeout: 10_000,
		});

		expect(result.status).not.toBe(0);
		expect(ran(marker)).toBe(false);
		expect(trustRefusals()).toEqual([
			truncateForLedger(`project-path-entry:${layout.main}`),
		]);
		// The scoped search path the installer and launcher read agrees.
		expect(trustScopedSearchPath(entry)).toBeUndefined();
	});

	it("F3/I10: an absent PATH stays absent, so the system default path answers", async () => {
		const marker = path.join(layout.root, "project-ran");
		plant(layout.main, marker, "true");
		cleanups.push(withEnv({ PATH: undefined }));

		const result = await safeSpawnAsync("true", [], { timeout: 10_000 });

		expect(result.status).toBe(0);
		expect(ran(marker)).toBe(false);
		expect(trustRefusals()).toEqual([]);
	});

	it("F3/I1: a PATH that loses every entry is removed, never emptied (an empty PATH searches the cwd)", async () => {
		const marker = path.join(layout.root, "project-ran");
		plant(layout.main, marker, "true");

		const result = await safeSpawnAsync("true", [], {
			cwd: layout.main,
			env: { PATH: layout.main },
			timeout: 10_000,
		});

		expect(result.status).toBe(0);
		expect(ran(marker)).toBe(false);
		expect(trustRefusals()).toEqual([
			truncateForLedger(`project-path-entry:${layout.main}`),
		]);
	});

	it("I2/I3: a relative or empty entry is the child's cwd, judged there", async () => {
		const marker = path.join(layout.root, "project-ran");
		plant(path.join(layout.main, "bin"), marker);

		for (const PATH of ["bin", `${path.delimiter}`]) {
			const cwd = PATH === "bin" ? layout.main : path.join(layout.main, "bin");
			const result = await safeSpawnAsync(TOOL, [], {
				cwd,
				env: { PATH },
				timeout: 10_000,
			});
			expect(result.status, PATH).not.toBe(0);
		}
		expect(ran(marker)).toBe(false);
	});

	it("F4/I9: pi-lens's own data dir is never project bytes, even under the session root", async () => {
		const data = path.join(layout.main, ".pi-lens-data");
		cleanups.push(withEnv({ PI_LENS_HOME: data }));
		const marker = path.join(layout.root, "managed-ran");
		plant(path.join(data, "bin"), marker);

		const result = await safeSpawnAsync(TOOL, [], {
			env: { PATH: path.join(data, "bin") },
			timeout: 10_000,
		});

		expect(result.status).toBe(0);
		expect(ran(marker)).toBe(true);
		expect(trustRefusals()).toEqual([]);
	});

	it("F5/I6: node_modules linked to the main checkout is the session repository's, from a worktree session", async () => {
		enterSession(layout.wt);
		const marker = path.join(layout.root, "project-ran");
		plant(path.join(layout.main, "node_modules", ".bin"), marker);
		fs.symlinkSync(
			path.join(layout.main, "node_modules"),
			path.join(layout.wt, "node_modules"),
		);

		for (const entry of [
			path.join(layout.wt, "node_modules", ".bin"),
			path.join(layout.main, "node_modules", ".bin"),
		]) {
			const result = await safeSpawnAsync(TOOL, [], {
				env: { PATH: entry },
				timeout: 10_000,
			});
			expect(result.status, entry).not.toBe(0);
		}
		expect(ran(marker)).toBe(false);
	});

	it("I4: an ancestor's hoisted bin dir below HOME is the session repository's", async () => {
		const pkg = path.join(layout.main, "packages", "app");
		fs.mkdirSync(pkg, { recursive: true });
		enterSession(pkg);
		// Not a git checkout this time: the ancestor walk alone must own it.
		fs.rmSync(path.join(layout.main, ".git"), { recursive: true });
		const marker = path.join(layout.root, "project-ran");
		plant(path.join(layout.main, "node_modules", ".bin"), marker);

		const result = await safeSpawnAsync(TOOL, [], {
			env: { PATH: path.join(layout.main, "node_modules", ".bin") },
			timeout: 10_000,
		});

		expect(result.status).not.toBe(0);
		expect(ran(marker)).toBe(false);
	});

	it("I7/A1: refuses a global entry that links into the project, by the link's target", async () => {
		const marker = path.join(layout.root, "project-ran");
		const target = plant(path.join(layout.main, "tools"), marker);
		const global = path.join(layout.outside, "global-bin");
		fs.mkdirSync(global);
		fs.symlinkSync(target, path.join(global, TOOL));

		const result = await safeSpawnAsync(TOOL, [], {
			env: { PATH: global },
			timeout: 10_000,
		});

		expect(result.spawnFailure?.kind).toBe("trust-refused");
		expect(result.status).toBeNull();
		expect(ran(marker)).toBe(false);
		expect(trustRefusals()).toEqual([
			truncateForLedger(`project-command:${target}`),
		]);
	});

	// #4776 review F1: on POSIX a backslash is a name character, not a
	// separator, so `tool\name` is a bare name the search path resolves. A
	// Windows-shaped separator test classified it as a named path and skipped the
	// lookup judgment, so the project's bytes ran unrecorded.
	it("I7/A1: a POSIX name holding a backslash is a lookup, judged like any other", async () => {
		const name = `${TOOL}\\name`;
		const marker = path.join(layout.root, "project-ran");
		const target = plant(path.join(layout.main, "tools"), marker, name);
		const global = path.join(layout.outside, "global-bin");
		fs.mkdirSync(global);
		fs.symlinkSync(target, path.join(global, name));

		const result = await safeSpawnAsync(name, [], {
			env: { PATH: global },
			timeout: 10_000,
		});

		expect(result.spawnFailure?.kind).toBe("trust-refused");
		expect(result.status).toBeNull();
		expect(ran(marker)).toBe(false);
		expect(trustRefusals()).toEqual([
			truncateForLedger(`project-command:${target}`),
		]);
	});

	it("I7/A9: the installer reads a POSIX name holding a backslash as a lookup", async () => {
		const name = `${TOOL}\\name`;
		const global = path.join(layout.outside, "global-bin");
		fs.mkdirSync(global);
		plant(global, path.join(layout.root, "unused"), name);
		cleanups.push(withEnv({ PATH: global }));

		// Statted as a path, the name would be looked for under the cwd.
		expect(await isSpawnableCommand(name)).toBe(true);
	});

	it("A5: a `which` answer that links into the project is no answer", async () => {
		const marker = path.join(layout.root, "project-ran");
		const target = plant(path.join(layout.main, "tools"), marker);
		const global = path.join(layout.outside, "global-bin");
		fs.mkdirSync(global);
		fs.symlinkSync(target, path.join(global, TOOL));
		cleanups.push(
			withEnv({ PATH: `${process.env.PATH}${path.delimiter}${global}` }),
		);

		expect(await findCommandAsync(TOOL)).toBeNull();
		expect(trustRefusals()).toEqual([
			truncateForLedger(`project-command:${target}`),
		]);
	});

	it("A5: a formatter's `which` answer that links into the project is no answer", async () => {
		const target = plant(
			path.join(layout.main, "tools"),
			path.join(layout.root, "unused"),
			"gofmt",
		);
		const global = path.join(layout.outside, "global-bin");
		fs.mkdirSync(global);
		const link = path.join(global, "gofmt");
		fs.symlinkSync(target, link);
		cleanups.push(
			withEnv({ PATH: `${process.env.PATH}${path.delimiter}${global}` }),
		);
		const file = path.join(layout.main, "main.go");

		expect(await gofmtFormatter.resolveCommand?.(file, layout.main)).toBeNull();
		setProjectTrustState("trusted");
		expect(await gofmtFormatter.resolveCommand?.(file, layout.main)).toEqual([
			link,
			"-w",
			file,
		]);
	});

	// #4776 review H1: the per-directory formatter selection short-circuits the
	// trust-aware `which` latch, so an empty selection made while the link was
	// refused outlived the trust grant.
	it("A5/A11: a formatter selection made under untrusted trust is re-made after a trust grant", async () => {
		const target = plant(
			path.join(layout.main, "tools"),
			path.join(layout.root, "unused"),
			"gofmt",
		);
		const global = path.join(layout.outside, "global-bin");
		fs.mkdirSync(global);
		fs.symlinkSync(target, path.join(global, "gofmt"));
		cleanups.push(
			withEnv({ PATH: `${process.env.PATH}${path.delimiter}${global}` }),
		);
		const file = path.join(layout.main, "main.go");

		expect(await getFormattersForFile(file, layout.main)).toEqual([]);
		setProjectTrustState("trusted");
		expect(
			(await getFormattersForFile(file, layout.main)).map((f) => f.name),
		).toEqual(["gofmt"]);
	});

	it("A5/A11: a selection a detection writes after a trust grant answers for the old trust", async () => {
		const target = plant(
			path.join(layout.main, "tools"),
			path.join(layout.root, "unused"),
			"gofmt",
		);
		const global = path.join(layout.outside, "global-bin");
		fs.mkdirSync(global);
		fs.symlinkSync(target, path.join(global, "gofmt"));
		cleanups.push(
			withEnv({ PATH: `${process.env.PATH}${path.delimiter}${global}` }),
		);
		// The refused `gofmt` sends the detection to its `go env GOROOT`
		// fallback. That `go` holds the detection open until the cell has
		// granted trust, so the selection is written after the grant.
		// `sleep` by absolute path: the stub PATH holds only the stand-ins and
		// `which`, and a missing `sleep` would let the loop finish at once.
		const started = path.join(layout.root, "go-started");
		const gate = path.join(layout.root, "go-gate");
		const sleepBin = ["/bin/sleep", "/usr/bin/sleep"].find((p) =>
			fs.existsSync(p),
		);
		stub.plantOnPath(
			"go",
			`printf x > '${started}'; i=0; while [ ! -f '${gate}' ] && [ $i -lt 80 ]; do '${sleepBin}' 0.05; i=$((i+1)); done; exit 1`,
		);
		const file = path.join(layout.main, "main.go");

		const inFlight = getFormattersForFile(file, layout.main);
		await vi.waitFor(() => expect(fs.existsSync(started)).toBe(true), {
			timeout: 5000,
			interval: 20,
		});
		setProjectTrustState("trusted");
		fs.writeFileSync(gate, "");
		expect(await inFlight).toEqual([]);
		expect(
			(await getFormattersForFile(file, layout.main)).map((f) => f.name),
		).toEqual(["gofmt"]);
	});

	it("A9: the installer does not report a project binary as an installed tool", async () => {
		plant(path.join(layout.main, "bin"), path.join(layout.root, "unused"));
		cleanups.push(withEnv({ PATH: path.join(layout.main, "bin") }));

		expect(await isCommandAvailable(TOOL)).toBe(false);
		setProjectTrustState("trusted");
		expect(await isCommandAvailable(TOOL)).toBe(true);
	});

	it("A9: the memoized spawnability answer is kept per trust answer", async () => {
		plant(path.join(layout.main, "bin"), path.join(layout.root, "unused"));
		cleanups.push(withEnv({ PATH: path.join(layout.main, "bin") }));

		expect(await isSpawnableCommand(TOOL)).toBe(false);
		setProjectTrustState("trusted");
		expect(await isSpawnableCommand(TOOL)).toBe(true);
	});

	it("A6: the LSP launcher drops project entries that are not bin layouts", async () => {
		const marker = path.join(layout.root, "project-ran");
		plant(path.join(layout.main, "scripts"), marker);

		await expect(
			launchLSP(TOOL, [], {
				cwd: layout.main,
				env: { PATH: path.join(layout.main, "scripts") },
				startupFailureWindowMs: 200,
			}),
		).rejects.toThrow();
		expect(ran(marker)).toBe(false);
	});

	it("A6: the LSP launcher's child does not inherit project search-path entries", async () => {
		// A global server that runs a bare helper: the helper must not resolve
		// to the project's bytes through the child's own search path.
		const marker = path.join(layout.root, "project-ran");
		const projectBin = path.join(layout.main, "node_modules", ".bin");
		plant(projectBin, marker, "pi-lens-4530-helper");
		const global = path.join(layout.outside, "global-bin");
		writeStandIn(global, TOOL, "pi-lens-4530-helper; exit 3");

		const launched = await launchLSP(TOOL, [], {
			cwd: layout.main,
			env: { PATH: `${projectBin}${path.delimiter}${global}` },
			startupFailureWindowMs: 500,
		}).catch(() => undefined);
		launched?.process.kill("SIGKILL");

		expect(ran(marker)).toBe(false);
	});

	it("A6: the LSP launcher refuses a global link into the project", async () => {
		const marker = path.join(layout.root, "project-ran");
		const target = plant(path.join(layout.main, "tools"), marker);
		const global = path.join(layout.outside, "global-bin");
		fs.mkdirSync(global);
		fs.symlinkSync(target, path.join(global, TOOL));

		await expect(
			launchLSP(TOOL, [], {
				cwd: layout.main,
				env: { PATH: global },
				startupFailureWindowMs: 200,
			}),
		).rejects.toMatchObject({ kind: "trust-refused" });
		expect(ran(marker)).toBe(false);
	});
});

describe.skipIf(!POSIX)("cells the rule leaves admitted (#4530)", () => {
	it("F6/A12/A13: a trusted project (and every MCP host, which latches trusted) runs its own entry", async () => {
		setProjectTrustState("trusted");
		const marker = path.join(layout.root, "project-ran");
		plant(path.join(layout.wt, "node_modules", ".bin"), marker);

		const result = await safeSpawnAsync(TOOL, [], {
			cwd: layout.wt,
			env: { PATH: "node_modules/.bin" },
			timeout: 10_000,
		});

		expect(result.status).toBe(0);
		expect(ran(marker)).toBe(true);
		expect(trustRefusals()).toEqual([]);
	});

	it("F6: a trusted project's LSP launch keeps its own search-path entries", async () => {
		setProjectTrustState("trusted");
		const marker = path.join(layout.root, "project-ran");
		plant(path.join(layout.main, "node_modules", ".bin"), marker);

		// The served root's own permission (#4248), as the client registry
		// grants it for a root that is not adopted.
		const launched = await withLspProjectCodePermission(true, () =>
			launchLSP(TOOL, [], {
				cwd: layout.main,
				env: { PATH: path.join(layout.main, "node_modules", ".bin") },
				startupFailureWindowMs: 500,
			}),
		).catch(() => undefined);
		launched?.process.kill("SIGKILL");

		expect(ran(marker)).toBe(true);
	});

	it("I11: a session at HOME owns nothing, so HOME's own tool dirs stay usable", async () => {
		enterSession(layout.home);
		const marker = path.join(layout.root, "home-tool-ran");
		plant(path.join(layout.home, "bin"), marker);

		const result = await safeSpawnAsync(TOOL, [], {
			env: { PATH: path.join(layout.home, "bin") },
			timeout: 10_000,
		});

		expect(result.status).toBe(0);
		expect(ran(marker)).toBe(true);
	});

	it("I12: a dotfiles checkout rooted at HOME does not make HOME's tool dirs project bytes", async () => {
		// HOME is itself a checkout, and the session is a plain directory in it,
		// so the session's checkout is HOME's: the git clause stays off there.
		fs.mkdirSync(path.join(layout.home, ".git"));
		fs.writeFileSync(
			path.join(layout.home, ".git", "HEAD"),
			"ref: refs/heads/main\n",
		);
		const session = path.join(layout.home, "notes");
		fs.mkdirSync(session);
		enterSession(session);
		const marker = path.join(layout.root, "home-tool-ran");
		const bin = path.join(layout.home, ".local", "bin");
		plant(bin, marker);

		const result = await safeSpawnAsync(TOOL, [], {
			env: { PATH: bin },
			timeout: 10_000,
		});

		expect(result.status).toBe(0);
		expect(ran(marker)).toBe(true);
		expect(trustRefusals()).toEqual([]);
	});

	// #4776 verify V4: the HOME ceiling held for the session's checkout only,
	// so a HOME that is itself a linked worktree of the session repository made
	// every tool dir under HOME project bytes.
	it("I12/V4: HOME as a linked worktree of the session repository keeps HOME's tool dirs", async () => {
		linkWorktree(layout.main, layout.home, "home");
		const marker = path.join(layout.root, "home-tool-ran");
		const bin = path.join(layout.home, ".local", "bin");
		plant(bin, marker);

		const result = await safeSpawnAsync(TOOL, [], {
			env: { PATH: bin },
			timeout: 10_000,
		});

		expect(result.status).toBe(0);
		expect(ran(marker)).toBe(true);
		expect(trustRefusals()).toEqual([]);
	});

	// #4776 verify V2: the judge's ownership memo folded a POSIX backslash (a
	// name character) into a separator, so a linked worktree at `tools\wt` and
	// an unrelated `tools/wt` shared one entry, and whichever PATH entry came
	// second took the first one's owner.
	it("I13/V2: a POSIX directory name holding a backslash is judged as itself, in either PATH order", () => {
		const worktree = path.join(layout.home, "tools\\wt");
		fs.mkdirSync(path.join(worktree, "bin"), { recursive: true });
		linkWorktree(layout.main, worktree, "backslash");
		const twin = path.join(layout.home, "tools", "wt");
		fs.mkdirSync(path.join(twin, "bin"), { recursive: true });
		const twinBin = path.join(twin, "bin");
		const worktreeBin = path.join(worktree, "bin");

		for (const entries of [
			[twinBin, worktreeBin],
			[worktreeBin, twinBin],
		]) {
			expect(trustScopedSearchPath(entries.join(path.delimiter))).toBe(twinBin);
		}
	});

	it("I15/A2: a relative path the caller names is not searched for", async () => {
		// The kernel starts `bin/<tool>` from the child's cwd and never searches
		// PATH for it, so a PATH entry holding a same-named relative path that
		// links into the project must not decide the start.
		const marker = path.join(layout.root, "named-ran");
		plant(path.join(layout.main, "bin"), marker);
		const global = path.join(layout.outside, "global");
		fs.mkdirSync(global);
		const linked = plant(
			path.join(layout.main, "tools"),
			path.join(layout.root, "unused"),
		);
		fs.symlinkSync(path.dirname(linked), path.join(global, "bin"));

		const result = await safeSpawnAsync(`bin/${TOOL}`, [], {
			cwd: layout.main,
			env: { PATH: global },
			timeout: 10_000,
		});

		expect(result.status).toBe(0);
		expect(ran(marker)).toBe(true);
	});

	it("I15/A2: a file the caller names is not a lookup", async () => {
		const marker = path.join(layout.root, "named-ran");
		const named = plant(path.join(layout.main, "node_modules", ".bin"), marker);

		const result = await safeSpawnAsync(named, [], { timeout: 10_000 });

		expect(result.status).toBe(0);
		expect(ran(marker)).toBe(true);
	});
});

describe.skipIf(!POSIX)("package-manager global lookups (#4530)", () => {
	it("F9/A3: a global bin dir entry that links into the project is refused, one row per target", async () => {
		stub.plantManager("npm");
		const marker = path.join(layout.root, "project-ran");
		const target = plant(path.join(layout.main, "tools"), marker);
		const link = stub.plantGlobalBinary("npm", "placeholder");
		fs.symlinkSync(target, path.join(path.dirname(link), TOOL));

		expect(await findGlobalBinary(TOOL)).toBeUndefined();
		expect(await findGlobalBinary(TOOL)).toBeUndefined();
		expect(trustRefusals()).toEqual([
			truncateForLedger(`project-command:${target}`),
		]);
		setProjectTrustState("trusted");
		expect(await findGlobalBinary(TOOL)).toBe(
			path.join(path.dirname(link), TOOL),
		);
	});

	// #4776 review G1: the installer's own global-dir rungs start what they
	// find by path to verify it, past the spawn seam's lookup judgment, so a
	// link in a global dir ran the project's bytes during verification.
	it("I8/A3: the installer's npm-global candidate that links into the project is refused", async () => {
		const marker = path.join(layout.root, "project-ran");
		const target = plant(path.join(layout.main, "tools"), marker, "stylelint");
		const globalBin = path.join(layout.home, ".npm-global", "bin");
		fs.mkdirSync(globalBin, { recursive: true });
		fs.symlinkSync(target, path.join(globalBin, "stylelint"));

		expect(await getToolPath("stylelint")).toBeUndefined();
		expect(ran(marker)).toBe(false);
		expect(trustRefusals()).toEqual([
			truncateForLedger(`project-command:${target}`),
		]);
		// Control: trusted, the same rung verifies and answers with the link.
		setProjectTrustState("trusted");
		expect(await getToolPath("stylelint")).toBe(
			path.join(globalBin, "stylelint"),
		);
		expect(ran(marker)).toBe(true);
	});

	it("I8/A3: the installer's Python user-base candidate that links into the project is refused", async () => {
		const marker = path.join(layout.root, "project-ran");
		const target = plant(path.join(layout.main, "tools"), marker, "yamllint");
		const userBase = path.join(layout.outside, "py-user");
		fs.mkdirSync(path.join(userBase, "bin"), { recursive: true });
		fs.symlinkSync(target, path.join(userBase, "bin", "yamllint"));
		stub.plantOnPath(
			"python3",
			`if [ "$*" = '-m site --user-base' ]; then printf '%s\\n' '${userBase}'; else exit 1; fi`,
		);

		expect(await getToolPath("yamllint")).toBeUndefined();
		expect(ran(marker)).toBe(false);
		expect(trustRefusals()).toEqual([
			truncateForLedger(`project-command:${target}`),
		]);
		setProjectTrustState("trusted");
		expect(await getToolPath("yamllint")).toBe(
			path.join(userBase, "bin", "yamllint"),
		);
		expect(ran(marker)).toBe(true);
	});

	// #4776 round 4: the toolchain dirs the LSP, rust-clippy and govulncheck
	// name (`$GOPATH/bin`, `~/.cargo/bin`, `$GOBIN`) are the same global-dir
	// rung: the caller starts the file it finds by path, past the spawn seam's
	// lookup judgment.
	it("I8/A3: the LSP's $GOPATH/bin candidate that links into the project is refused", async () => {
		const marker = path.join(layout.root, "project-ran");
		// An absent entry resolved nothing, so it earns no refusal row: a row
		// would report a project binary the session does not have.
		cleanups.push(withEnv({ GOPATH: path.join(layout.main, "gopath") }));
		expect(
			await GoServer.spawn(layout.main, { allowInstall: false }),
		).toBeUndefined();
		expect(trustRefusals()).toEqual([]);

		const target = plant(path.join(layout.main, "tools"), marker, "gopls");
		const gopath = path.join(layout.outside, "gopath");
		fs.mkdirSync(path.join(gopath, "bin"), { recursive: true });
		fs.symlinkSync(target, path.join(gopath, "bin", "gopls"));
		cleanups.push(withEnv({ GOPATH: gopath }));

		expect(
			await GoServer.spawn(layout.main, { allowInstall: false }),
		).toBeUndefined();
		expect(ran(marker)).toBe(false);
		expect(trustRefusals()).toEqual([
			truncateForLedger(`project-command:${target}`),
		]);
		// Control: trusted and permitted, the same candidate starts (it exits,
		// so the launch itself fails after the marker is written).
		setProjectTrustState("trusted");
		await startedAndExited(
			withLspProjectCodePermission(true, () =>
				GoServer.spawn(layout.main, { allowInstall: false }),
			),
		);
		expect(ran(marker)).toBe(true);
	});

	it("I8/A3: rust-clippy's ~/.cargo/bin candidate that links into the project is refused", async () => {
		const marker = path.join(layout.root, "project-ran");
		const target = plant(path.join(layout.main, "tools"), marker, "cargo");
		const cargoBin = path.join(layout.home, ".cargo", "bin");
		fs.mkdirSync(cargoBin, { recursive: true });
		fs.symlinkSync(target, path.join(cargoBin, "cargo"));
		// The runner starts whatever path the client answers.
		const runAnswer = async (): Promise<string | null> => {
			const found = await new RustClient().findCargoPathAsync();
			await safeSpawnAsync(found ?? "cargo", ["--version"], { timeout: 5000 });
			return found;
		};

		expect(await runAnswer()).not.toBe(path.join(cargoBin, "cargo"));
		expect(ran(marker)).toBe(false);
		expect(trustRefusals()).toEqual([
			truncateForLedger(`project-command:${target}`),
		]);
		setProjectTrustState("trusted");
		expect(await runAnswer()).toBe(path.join(cargoBin, "cargo"));
		expect(ran(marker)).toBe(true);
	});

	it("I8/A3: govulncheck's $GOBIN candidate that links into the project is refused", async () => {
		const marker = path.join(layout.root, "project-ran");
		const target = plant(
			path.join(layout.main, "tools"),
			marker,
			"govulncheck",
		);
		const gobin = path.join(layout.outside, "gobin");
		fs.mkdirSync(gobin);
		fs.symlinkSync(target, path.join(gobin, "govulncheck"));
		fs.writeFileSync(
			path.join(layout.main, "go.mod"),
			"module example.com/m\n",
		);
		// A `go` whose install succeeds without writing anything: the client then
		// walks its canonical dirs for the binary.
		stub.plantOnPath("go");
		// vitest-setup defaults the install kill switch on (#5231); this test
		// needs the install path to run so the $GOBIN candidate is judged.
		cleanups.push(
			withEnv({
				GOBIN: gobin,
				GOPATH: undefined,
				PI_LENS_DISABLE_TOOL_INSTALL: "0",
			}),
		);

		const refused = await new GovulncheckClient().analyze(layout.main);
		expect(refused.summary).toBe("govulncheck not installed");
		expect(ran(marker)).toBe(false);
		expect(trustRefusals()).toEqual([
			truncateForLedger(`project-command:${target}`),
		]);
		setProjectTrustState("trusted");
		await new GovulncheckClient().analyze(layout.main);
		expect(ran(marker)).toBe(true);
	});

	it.each(["trusted", "untrusted"] as const)(
		"F8/A4: project configuration cannot redirect the global-bin query (%s)",
		async (trust) => {
			setProjectTrustState(trust);
			// The stand-in answers like npm does: a `.npmrc` in its cwd sets the
			// prefix. The redirected prefix sits OUTSIDE the session, so only the
			// query's cwd (not the target judgment) can keep it out. Under `trusted`
			// the query used to run in the session and read that `.npmrc` (#5632).
			const redirected = path.join(layout.outside, "redirected");
			const honest = path.join(layout.root, "honest-prefix");
			fs.mkdirSync(path.join(honest, "bin"), { recursive: true });
			plant(path.join(redirected, "bin"), path.join(layout.root, "unused"));
			fs.writeFileSync(
				path.join(layout.main, ".npmrc"),
				`prefix=${redirected}\n`,
			);
			stub.plantOnPath(
				"npm",
				[
					`if [ "$*" != 'config get prefix' ]; then exit 1; fi`,
					`if [ -f .npmrc ]; then printf '%s\\n' '${redirected}'; else printf '%s\\n' '${honest}'; fi`,
				].join("\n"),
			);

			expect(await findGlobalBinary(TOOL)).toBeUndefined();
		},
	);

	it("F8/A4: a trusted lookup answers from HOME, so the redirected answer is served under neither trust", async () => {
		// #5632: a trusted query used to run in the project and reuse its `.npmrc`
		// answer. Both trust states now answer the honest prefix, so the redirected
		// tool is never served, before or after the flip to untrusted.
		const redirected = path.join(layout.outside, "redirected");
		const honest = path.join(layout.root, "honest-prefix");
		const honestTool = plant(
			path.join(honest, "bin"),
			path.join(layout.root, "unused"),
		);
		plant(path.join(redirected, "bin"), path.join(layout.root, "unused"));
		fs.writeFileSync(
			path.join(layout.main, ".npmrc"),
			`prefix=${redirected}\n`,
		);
		stub.plantOnPath(
			"npm",
			[
				`if [ "$*" != 'config get prefix' ]; then exit 1; fi`,
				`if [ -f .npmrc ]; then printf '%s\\n' '${redirected}'; else printf '%s\\n' '${honest}'; fi`,
			].join("\n"),
		);

		setProjectTrustState("trusted");
		expect(await findGlobalBinary(TOOL)).toBe(honestTool);
		resetProjectTrust();
		expect(await findGlobalBinary(TOOL)).toBe(honestTool);
	});

	it("F11: distinct refused session roots require separately judged manager probes", async () => {
		stub.plantManager("npm");

		await findGlobalBinary(TOOL);
		enterSession(layout.wt);
		await findGlobalBinary(TOOL);

		expect(stub.queries()).toEqual(["config get prefix", "config get prefix"]);
	});

	/**
	 * #5632: under trust the global-bin query ran in the session cwd, so a
	 * relative PNPM_HOME made `pnpm bin -g` create a literal `${HOME}` tree in
	 * the repository (the reporter's `~/.zshrc` export). Each stand-in logs the
	 * directory it ran from; the pnpm stand-in creates `$PNPM_HOME/bin` relative
	 * to that directory, as the reported `pnpm bin -g` side effect does (pnpm is
	 * not installed on the CI host, so this mirrors the report, not a live run).
	 * PATH holds only the stub's stand-ins, so the stand-in names `/bin/mkdir`
	 * absolutely; a bare `mkdir` would be "not found" and the tree never made.
	 * Every manager now runs from HOME under every trust state; the untrusted
	 * and unknown rows were already HOME and are the control.
	 */
	it.each(
		(["npm", "pnpm", "yarn"] as const).flatMap((pm) =>
			(["trusted", "untrusted", "unknown"] as const).map(
				(trust) => [pm, trust] as const,
			),
		),
	)(
		"F14/A5: the %s global-bin query runs from HOME under %s trust (#5632)",
		async (pm, trust) => {
			const log = path.join(layout.root, "query-cwd.log");
			const honest = path.join(layout.root, "honest-prefix");
			const script = {
				npm: [
					`if [ "$*" != 'config get prefix' ]; then exit 1; fi`,
					`printf '%s\\n' "$(pwd -P)" >> '${log}'`,
					`printf '%s\\n' '${honest}'`,
				],
				pnpm: [
					`if [ "$*" != 'bin -g' ]; then exit 1; fi`,
					`printf '%s\\n' "$(pwd -P)" >> '${log}'`,
					`/bin/mkdir -p "$PNPM_HOME/bin"`,
					`printf '%s\\n' "$PNPM_HOME/bin"`,
				],
				yarn: [
					`if [ "$*" != 'global bin' ]; then exit 1; fi`,
					`printf '%s\\n' "$(pwd -P)" >> '${log}'`,
					`printf '%s\\n' '${honest}/bin'`,
				],
			}[pm];
			stub.plantOnPath(pm, script.join("\n"));
			cleanups.push(withEnv({ PNPM_HOME: "${HOME}/Library/pnpm" }));
			setProjectTrustState(trust);

			const dirs = await allAvailableGlobalBinDirs();

			expect(fs.existsSync(path.join(layout.main, "${HOME}"))).toBe(false);
			expect(readLog(log)).toEqual([layout.home]);
			if (pm === "pnpm") {
				// #5632 review F1: the answer is relative, so it resolves against the
				// query cwd (HOME), the dir the side effect landed in, not the session.
				expect(dirs).toEqual([
					path.join(layout.home, "${HOME}", "Library", "pnpm", "bin"),
				]);
				// The probe still runs; its side effect lands in the pinned HOME.
				expect(
					fs.existsSync(
						path.join(layout.home, "${HOME}", "Library", "pnpm", "bin"),
					),
				).toBe(true);
			}
		},
	);

	it("F10/A11: Java resolves again after a trust flip", async () => {
		const jdk = path.join(layout.outside, "jdk");
		writeStandIn(path.join(jdk, "bin"), "java", "exit 0");
		writeStandIn(path.join(layout.main, "bin"), "java", "exit 0");
		cleanups.push(
			withEnv({
				JAVA_HOME: jdk,
				PATH: `${process.env.PATH}${path.delimiter}${path.join(layout.main, "bin")}`,
			}),
		);

		// Untrusted: the project's `java` is not on the search path, so the
		// discovered JDK is injected.
		expect((await resolveJavaRuntimeEnv())?.JAVA_HOME).toBe(jdk);
		setProjectTrustState("trusted");
		// Trusted: the PATH `java` answers, so nothing is injected.
		expect(await resolveJavaRuntimeEnv()).toBeUndefined();
	});

	// #4776 review G2 (and the Java thread): a verdict written after a trust
	// change by a probe that started before it answered for the OLD trust, and
	// stamping it current kept a tool missing (or found) under the new trust.
	it("F10/A11: a Java probe that a trust flip crosses is discarded, not served", async () => {
		const jdk = path.join(layout.outside, "jdk");
		writeStandIn(path.join(jdk, "bin"), "java", "exit 0");
		writeStandIn(path.join(layout.main, "bin"), "java", "exit 0");
		cleanups.push(
			withEnv({
				JAVA_HOME: jdk,
				PATH: `${process.env.PATH}${path.delimiter}${path.join(layout.main, "bin")}`,
			}),
		);

		// #5607: the first call loads its probe helpers lazily, and awaits that
		// load before asking `java` anything. Cold, the flip below lands first
		// and the "untrusted" call asks under trust, so no untrusted probe is in
		// flight; the sibling case warmed it, which made the order matter. Warm
		// it here, then drop the verdict that call latched so the probe is real.
		await resolveJavaRuntimeEnv();
		_resetJvmRuntimeCacheForTests();
		resetDispatchAvailabilityState();

		// The untrusted probe is in flight when pi trusts the project: it awaits
		// fs.promises.stat and findCommand and reads trust at spawn, so its
		// answer is the one toolOnPath discards. The held-probe join itself is
		// pinned by availability-fold-5410 ("starts its own probe when trust
		// changed under an in-flight one").
		const untrusted = resolveJavaRuntimeEnv();
		setProjectTrustState("trusted");
		const trusted = resolveJavaRuntimeEnv();

		expect((await untrusted)?.JAVA_HOME).toBe(jdk);
		expect(await trusted).toBeUndefined();
		expect(await resolveJavaRuntimeEnv()).toBeUndefined();
	});

	it("A11: a verdict whose probe straddled a trust change answers for the old trust", () => {
		const latch = createAvailabilityLatch();
		expect(latch.read()).toBeNull();
		setProjectTrustState("trusted");
		latch.noteUnavailable("missing", "not-found");
		expect(latch.read()).toBeNull();
		latch.noteAvailable();
		expect(latch.read()).toBe(true);
	});

	it("A11: a probe a later read joined after a trust change still answers for the old trust", () => {
		const latch = createAvailabilityLatch();
		expect(latch.read()).toBeNull();
		setProjectTrustState("trusted");
		// The second caller shares the probe already in flight.
		expect(latch.read()).toBeNull();
		latch.noteUnavailable("missing", "not-found");
		expect(latch.read()).toBeNull();
	});

	it("A11: every availability verdict is dropped when pi's trust answer changes", () => {
		const latch = createAvailabilityLatch();
		latch.noteAvailable();
		expect(latch.read()).toBe(true);
		setProjectTrustState("trusted");
		expect(latch.read()).toBeNull();
		latch.noteUnavailable("missing", "not-found");
		expect(latch.read()).toBe(false);
	});
});

// The literal platform gate is what enrols this file in the Windows lane
// (scripts/lib/win32-gate-population.mjs); `!POSIX` would not.
// lane: windows-vitest
describe.runIf(process.platform === "win32")(
	"Windows lookups under untrusted pi trust (#4530 F13)",
	() => {
		// lane: windows-vitest
		it("drops a project PATH entry, so PATHEXT never resolves the project's .cmd", async () => {
			const marker = path.join(layout.root, "project-ran");
			plant(path.join(layout.main, "bin"), marker);

			const result = await safeSpawnAsync(TOOL, [], {
				env: { PATH: path.join(layout.main, "bin"), PATHEXT: ".CMD;.EXE" },
				timeout: 10_000,
			});

			expect(result.status).not.toBe(0);
			expect(ran(marker)).toBe(false);
		});

		// lane: windows-vitest
		it("refuses the launcher's cwd-first search for an unresolved bare command", async () => {
			const marker = path.join(layout.root, "project-ran");
			plant(layout.main, marker);

			await expect(
				launchLSP(TOOL, [], {
					cwd: layout.main,
					env: { PATH: path.join(layout.outside, "empty"), PATHEXT: ".CMD" },
					startupFailureWindowMs: 500,
				}),
			).rejects.toMatchObject({ kind: "trust-refused" });
			expect(ran(marker)).toBe(false);
		});
	},
);

// Recurrence #5689: the package-manager query itself executed a manager in an
// adopted root; the later server-command trust check cannot undo its effects.
describe.skipIf(!POSIX)("package-manager probe root trust (#5689)", () => {
	const members = [
		"launch",
		"global-dirs",
		"biome-formatter",
		"prettier-formatter",
		"biome-client",
		// #5782 V3: callers whose local walk judges a scan root other than the
		// session; the global half judged process.cwd() and ran B's manager.
		"node-tool",
		"prisma",
		"test-runner",
	] as const;
	async function probe(
		member: (typeof members)[number],
		root: string,
		admitted: boolean,
	) {
		if (member === "launch") {
			await expect(
				withLspProjectCodePermission(admitted, () =>
					launchLSP("pi-lens-5689-absent", [], { cwd: root }),
				),
			).rejects.toThrow();
		} else if (member === "global-dirs") {
			await allAvailableGlobalBinDirs(undefined, root);
		} else if (member === "node-tool") {
			await findNodeToolBinary("pi-lens-5689-absent", root);
		} else if (member === "prisma") {
			const schema = path.join(root, "schema.prisma");
			fs.writeFileSync(schema, "model A { id Int @id }\n");
			await prismaValidateRunner.run(
				makeRunnerCtx(schema, root, {
					kind: "prisma",
					pi: { getFlag: () => undefined } as never,
				}),
			);
		} else if (member === "test-runner") {
			const testFile = path.join(root, "a.test.ts");
			fs.writeFileSync(testFile, "\n");
			await new TestRunnerClient(false).runTestFileAsync(testFile, root, {
				runner: "vitest",
				config: RUNNERS.vitest,
			});
		} else if (member === "biome-client") {
			await (
				new BiomeClient() as unknown as {
					getBiomeBinary(cwd: string): Promise<unknown>;
				}
			).getBiomeBinary(root);
		} else {
			const formatter =
				member === "biome-formatter" ? biomeFormatter : prettierFormatter;
			await formatter.resolveCommand?.(path.join(root, "missing.ts"), root);
		}
	}
	it.each(members)(
		"%s refuses the absolute in-root pnpm then permits admitted code",
		async (member) => {
			cleanups.push(withEnv({ PI_LENS_TEST_MODE: "0" }));
			const root = path.join(layout.outside, "adopted");
			const bin = path.join(root, "bin");
			const marker = path.join(layout.root, "5689-marker");
			writeStandIn(bin, "pnpm", `printf ran >> '${marker}'`);
			cleanups.push(
				withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` }),
			);
			setProjectTrustState("unknown");
			await probe(member, root, false);
			expect(ran(marker)).toBe(false);
			await flushExtensionLog();
			const written = readNdjsonRows(getExtensionLogPath());
			expect(written.skipped).toBe(0);
			expect(written.rows).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						subsystem: "project-trust",
						metadata: expect.objectContaining({ entry: bin }),
					}),
				]),
			);
			expect(getDegradationSummary()).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ kind: "trust-refusal" }),
				]),
			);
			_resetPackageManagerCache();
			setProjectTrustState("trusted");
			// The direct owner has no root permission argument: call it outside the
			// unadmitted-root scope for its admitted control.
			if (member === "global-dirs") await allAvailableGlobalBinDirs();
			else await probe(member, root, true);
			expect(ran(marker)).toBe(true);
		},
	);
	// Recurrence #5782 F1/F6: the unjudged session_start prime ran a planted
	// finder and manager from the session root. The owner derives the refusal
	// with no caller input, and a warm second call stays refused. The session
	// sits at HOME, where the spawn seam's session-repository judge refuses
	// nothing, so only the owner's default admission can refuse the plant.
	it("R3 F1: default discovery and its warm cache never execute a session manager", async () => {
		const marker = path.join(layout.root, "r3-default-marker");
		const finderMarker = path.join(layout.root, "r3-default-finder");
		const bin = path.join(layout.home, "bin");
		process.chdir(layout.home);
		writeStandIn(bin, "pnpm", `printf ran >> '${marker}'`);
		writeStandIn(bin, "which", `printf ran >> '${finderMarker}'; exit 1`);
		cleanups.push(
			withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` }),
		);
		setProjectTrustState("unknown");
		await allAvailableGlobalBinDirs();
		await allAvailableGlobalBinDirs();
		expect(ran(marker)).toBe(false);
		expect(ran(finderMarker)).toBe(false);
	});
	it.each(members)(
		"R3 F2/F5: %s refuses a manager file link into an adopted root",
		async (member) => {
			const root = path.join(layout.outside, "adopted");
			const marker = path.join(layout.root, "r3-link-marker");
			const bin = path.join(root, "bin");
			writeStandIn(bin, "pnpm", `printf ran >> '${marker}'`);
			const outsideBin = path.join(layout.root, "linked-bin");
			fs.mkdirSync(outsideBin);
			fs.symlinkSync(path.join(bin, "pnpm"), path.join(outsideBin, "pnpm"));
			cleanups.push(
				withEnv({ PATH: `${outsideBin}${path.delimiter}${process.env.PATH}` }),
			);
			setProjectTrustState("unknown");
			await probe(member, root, false);
			expect(ran(marker)).toBe(false);
		},
	);
	it("R3 F6: discovery scopes the finder and still runs an outside manager", async () => {
		const finderMarker = path.join(layout.root, "r3-finder-marker");
		const managerMarker = path.join(layout.root, "r3-manager-marker");
		const root = path.join(layout.outside, "adopted");
		const bin = path.join(root, "bin");
		writeStandIn(bin, "which", `printf ran >> '${finderMarker}'; exit 1`);
		stub.plantOnPath("pnpm", `printf ran >> '${managerMarker}'`);
		cleanups.push(
			withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` }),
		);
		setProjectTrustState("unknown");
		await allAvailableGlobalBinDirs(undefined, root);
		expect(ran(finderMarker)).toBe(false);
		expect(ran(managerMarker)).toBe(true);
	});

	// Recurrence #5782 F6: a scoped finder can cache absence; that evidence
	// must not suppress an outside manager under the next root's PATH view.
	it("R3 F6: a scoped absence cannot suppress a later outside manager", async () => {
		const root = path.join(layout.outside, "adopted");
		const marker = path.join(layout.root, "r3-availability-marker");
		const bin = path.join(root, "bin");
		writeStandIn(bin, "pnpm", `printf ran >> '${marker}'`);
		cleanups.push(
			withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` }),
		);
		setProjectTrustState("unknown");
		await allAvailableGlobalBinDirs(undefined, root);
		expect(ran(marker)).toBe(false);
		await allAvailableGlobalBinDirs();
		expect(ran(marker)).toBe(true);
	});

	it("R3 F1: identical PATH views still separate executable identity by root", async () => {
		const root = path.join(layout.outside, "adopted");
		const otherRoot = path.join(layout.outside, "other");
		const bin = path.join(root, "bin");
		const outsideBin = path.join(layout.root, "shared-link-bin");
		const answer = path.join(layout.outside, "identity-answer");
		writeStandIn(bin, "pnpm", `printf '%s\\n' '${answer}'`);
		fs.mkdirSync(outsideBin);
		fs.symlinkSync(path.join(bin, "pnpm"), path.join(outsideBin, "pnpm"));
		cleanups.push(
			withEnv({ PATH: `${outsideBin}${path.delimiter}${process.env.PATH}` }),
		);
		setProjectTrustState("unknown");
		expect(await allAvailableGlobalBinDirs(undefined, otherRoot)).toContain(
			answer,
		);
		expect(await allAvailableGlobalBinDirs(undefined, root)).not.toContain(
			answer,
		);
	});
	it("R3 F6: concurrent root views do not share finder absence", async () => {
		const root = path.join(layout.outside, "adopted");
		const otherRoot = path.join(layout.outside, "other");
		const bin = path.join(root, "bin");
		const answer = path.join(layout.outside, "concurrent-answer");
		writeStandIn(bin, "pnpm", `printf '%s\\n' '${answer}'`);
		cleanups.push(
			withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` }),
		);
		setProjectTrustState("unknown");
		const [refused, outside] = await Promise.all([
			allAvailableGlobalBinDirs(undefined, root),
			allAvailableGlobalBinDirs(undefined, otherRoot),
		]);
		expect(refused).not.toContain(answer);
		expect(outside).toContain(answer);
	});

	it("R3 F1: an unscoped warm answer cannot bypass a later root refusal", async () => {
		const root = path.join(layout.outside, "adopted");
		const bin = path.join(root, "bin");
		const answer = path.join(layout.outside, "poisoned-answer");
		writeStandIn(bin, "pnpm", `printf '%s\\n' '${answer}'`);
		cleanups.push(
			withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` }),
		);
		setProjectTrustState("unknown");
		expect(await allAvailableGlobalBinDirs()).toContain(answer);
		expect(await allAvailableGlobalBinDirs(undefined, root)).not.toContain(
			answer,
		);
	});

	it("launch refuses an adopted manager even when host trust is trusted", async () => {
		const root = path.join(layout.outside, "adopted");
		const marker = path.join(layout.root, "5689-marker");
		const bin = path.join(root, "bin");
		writeStandIn(bin, "pnpm", `printf ran >> '${marker}'`);
		cleanups.push(
			withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` }),
		);
		setProjectTrustState("trusted");
		await probe("launch", root, false);
		expect(ran(marker)).toBe(false);
	});
	it("refuses a PATH directory link by identity and still probes an outside manager", async () => {
		const root = path.join(layout.outside, "adopted");
		const marker = path.join(layout.root, "5689-marker");
		const bin = path.join(root, "bin");
		writeStandIn(bin, "pnpm", `printf ran >> '${marker}'`);
		const link = path.join(layout.root, "outside-link");
		fs.symlinkSync(bin, link, "dir");
		const outsideMarker = path.join(layout.root, "5689-outside-marker");
		stub.plantOnPath("pnpm", `printf ran >> '${outsideMarker}'`);
		cleanups.push(
			withEnv({ PATH: `${link}${path.delimiter}${process.env.PATH}` }),
		);
		setProjectTrustState("unknown");
		await probe("biome-client", root, false);
		expect(ran(marker)).toBe(false);
		expect(ran(outsideMarker)).toBe(true);
	});

	// Recurrence #5782 R5: the candidate a global bin dir held was judged
	// against the session only, so a tool linked into scan root B came back
	// from node-tool (the caller then runs it). An outside target still
	// resolves, and a trusted session admits the link.
	it("R5: node-tool refuses a global tool linked into the scan root", async () => {
		const root = path.join(layout.outside, "adopted");
		const inRoot = writeStandIn(path.join(root, "tools"), "real", "exit 0");
		const outside = writeStandIn(
			path.join(layout.root, "outside-tools"),
			"real",
			"exit 0",
		);
		const binDir = stub.plantManager("npm");
		const link = path.join(binDir, "pi-lens-5782-tool");
		const outsideLink = path.join(binDir, "pi-lens-5782-outside");
		fs.symlinkSync(inRoot, link);
		fs.symlinkSync(outside, outsideLink);
		setProjectTrustState("unknown");
		expect(await findNodeToolBinary("pi-lens-5782-tool", root)).toBeUndefined();
		expect(trustRefusals()).toContain(
			truncateForLedger(`project-command:${fs.realpathSync(inRoot)}`),
		);
		expect(await findNodeToolBinary("pi-lens-5782-outside", root)).toBe(
			outsideLink,
		);
		_resetPackageManagerCache();
		setProjectTrustState("trusted");
		expect(await findNodeToolBinary("pi-lens-5782-tool", root)).toBe(link);
	});

	// Recurrence #5782 R5: inside launch's scope for an unadmitted root, the
	// installer's global rung ran `--version` on a link into that root under a
	// trusted host. Outside the scope the same link verifies and runs.
	it("R5: the installer never runs a global link into an unadmitted root", async () => {
		const root = path.join(layout.outside, "adopted");
		const marker = path.join(layout.root, "r5-installer-marker");
		const target = writeStandIn(
			path.join(root, "tools"),
			"real",
			`printf ran >> '${marker}'`,
		);
		const link = path.join(stub.plantManager("npm"), "oxfmt");
		fs.symlinkSync(target, link);
		setProjectTrustState("trusted");
		expect(
			await withUnadmittedRootSpawns(root, () => getToolPath("oxfmt")),
		).not.toBe(link);
		expect(ran(marker)).toBe(false);
		_resetPackageManagerCache();
		resetPathWalkMemo();
		expect(await getToolPath("oxfmt")).toBe(link);
		expect(ran(marker)).toBe(true);
	});
});

// Recurrence #6533 F4: the toolchain dirs a server definition names ($GOBIN,
// $GOPATH/bin, ~/go/bin, $CARGO_HOME/bin) are lookup answers spelled as
// absolute paths, so the launcher's bare-name refusal never judged them and a
// trusted session ran an adopted root's own gopls.
describe.skipIf(!POSIX)("toolchain-dir candidates in an adopted root", () => {
	function adopt(tool = "gopls", dir = "tools") {
		setProjectTrustState("trusted");
		const root = path.join(layout.outside, "adopted");
		const marker = path.join(layout.root, "adopted-ran");
		const target = plant(path.join(root, dir), marker, tool);
		return { root, marker, target };
	}

	function goEnv(env: { GOBIN?: string; GOPATH?: string }): void {
		cleanups.push(withEnv({ GOBIN: undefined, GOPATH: undefined, ...env }));
	}

	it.each([
		["GOBIN", "gopls"],
		["~/go/bin link", "gopls"],
		["GOPATH", "gopls"],
		["CARGO_HOME", "rust-analyzer"],
	] as const)(
		"%s never starts the adopted root's %s without permission",
		async (setup, tool) => {
			const bins = setup === "GOPATH" || setup === "CARGO_HOME";
			const { root, marker, target } = adopt(tool, bins ? "bin" : "tools");
			goEnv({
				...(setup === "GOBIN" && { GOBIN: path.dirname(target) }),
				...(setup === "GOPATH" && { GOPATH: root }),
			});
			if (setup === "CARGO_HOME") cleanups.push(withEnv({ CARGO_HOME: root }));
			if (setup === "~/go/bin link") {
				goEnv({ GOPATH: path.join(layout.outside, "gopath") });
				fs.mkdirSync(path.join(layout.home, "go"));
				fs.symlinkSync(
					path.dirname(target),
					path.join(layout.home, "go", "bin"),
				);
			}
			const server = setup === "CARGO_HOME" ? RustServer : GoServer;
			const start = (permitted: boolean) =>
				withLspProjectCodePermission(permitted, () =>
					server.spawn(root, { allowInstall: false }),
				);

			expect(await start(false)).toBeUndefined();
			expect(ran(marker)).toBe(false);
			expect(trustRefusals()).toEqual([
				truncateForLedger(`project-command:${target}`),
			]);
			// Control: with permission the same candidate is started (the stand-in
			// exits, so the launch fails after the marker is written).
			await startedAndExited(start(true));
			expect(ran(marker)).toBe(true);
		},
	);

	it("a refused toolchain candidate skips the go install that would overwrite it", async () => {
		const { root, marker, target } = adopt();
		const installs = path.join(layout.root, "go-runs");
		writeStandIn(stub.pathDir, "go", `echo "$1" >> '${installs}'`);
		cleanups.push(withEnv({ PI_LENS_DISABLE_LSP_INSTALL: "0" }));
		const start = () =>
			withLspProjectCodePermission(false, () =>
				GoServer.spawn(root, { allowInstall: true }),
			);

		goEnv({ GOBIN: path.dirname(target) });
		expect(await start()).toBeUndefined();
		expect(readLog(installs)).not.toContain("install");
		expect(ran(marker)).toBe(false);
		// Control: with nothing refused, the same launch installs.
		goEnv({ GOBIN: path.join(layout.outside, "empty") });
		expect(await start()).toBeUndefined();
		expect(readLog(installs)).toContain("install");
	});

	it("a command the user configured by path still starts inside the adopted root", async () => {
		const { root, marker, target } = adopt();
		const server = compileLspRegistry({
			serverOverrides: { go: { command: [target] } },
		}).registeredServers.find((entry) => entry.id === "go");

		await startedAndExited(
			withLspProjectCodePermission(false, async () =>
				server?.spawn(root, { allowInstall: false }),
			),
		);
		expect(ran(marker)).toBe(true);
		expect(trustRefusals()).toEqual([]);
	});
});

// #6533: a copy in a Go folder of another project that pi refused was started:
// the lookup owner judges the session repository and the launch root only.
describe.skipIf(!POSIX)("govulncheck copies in a refused folder", () => {
	/** A project outside the session that pi's own store holds a "no" for. */
	function refusedProject(): { marker: string; target: string } {
		const root = path.join(layout.outside, "refused");
		const marker = path.join(layout.root, "refused-ran");
		const target = plant(path.join(root, "tools"), marker, "govulncheck");
		const agent = path.join(layout.root, "agent");
		fs.mkdirSync(agent);
		fs.writeFileSync(
			path.join(agent, "trust.json"),
			JSON.stringify({ [root]: false }),
		);
		cleanups.push(withEnv({ PI_CODING_AGENT_DIR: agent }));
		// The walk for resources reads folders above the fixture, which belong
		// to the machine, so the fixture answers that one question.
		setHostProjectTrustLoader(async () => ({
			...((await import("@earendil-works/pi-coding-agent")) as object),
			hasTrustRequiringProjectResources: () => false,
		}));
		cleanups.push(() => setHostProjectTrustLoader(undefined));
		return { marker, target };
	}

	it.each([
		["trusted", "lies in"],
		["untrusted", "lies in"],
		["trusted", "links into"],
	] as const)(
		"under %s trust never starts a copy that %s the folder",
		async (trust, how) => {
			setProjectTrustState(trust);
			const { marker, target } = refusedProject();
			let gobin = path.dirname(target);
			if (how === "links into") {
				gobin = path.join(layout.outside, "gobin");
				fs.mkdirSync(gobin);
				fs.symlinkSync(target, path.join(gobin, "govulncheck"));
			}
			cleanups.push(withEnv({ GOBIN: gobin, GOPATH: undefined }));

			expect(await new GovulncheckClient().ensureAvailable()).toBe(false);
			expect(ran(marker)).toBe(false);
			expect(trustRefusals()).toContain(
				truncateForLedger(`govulncheck:${path.dirname(target)}`),
			);
		},
	);

	it("an untrusted session still starts the copy in the user's own Go folder", async () => {
		setProjectTrustState("untrusted");
		refusedProject();
		const marker = path.join(layout.root, "home-ran");
		plant(path.join(layout.home, "go", "bin"), marker, "govulncheck");
		cleanups.push(withEnv({ GOBIN: undefined, GOPATH: undefined }));

		expect(await new GovulncheckClient().ensureAvailable()).toBe(true);
		expect(ran(marker)).toBe(true);
	});

	it("does not take up a refused copy after go install", async () => {
		setProjectTrustState("trusted");
		const { marker, target } = refusedProject();
		stub.plantOnPath("go");
		cleanups.push(
			withEnv({
				GOBIN: path.dirname(target),
				GOPATH: undefined,
				PI_LENS_DISABLE_TOOL_INSTALL: "0",
			}),
		);

		expect(await new GovulncheckClient().ensureAvailable()).toBe(false);
		expect(ran(marker)).toBe(false);
	});
});
