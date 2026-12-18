/**
 * package-manager: declaration detection (real lockfiles in temp dirs),
 * availability-aware resolution, command builders, and global-bin discovery.
 * `safeSpawnAsync` is mocked so the system's real package managers never leak
 * into the assertions. The availability probe now spawns `where`/`which <pm>`
 * directly (#1496), so `onlyAvailable` mocks that call rather than the old
 * `isCommandAvailableAsync` wrapper.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTempDirSync } from "./test-utils.js";
import { waitFor } from "./interleaving-kit.js";
import { gatedPromise } from "../support/fault-injection.js";
import { drainRegisteredBackgroundWritesForTests } from "../support/background-write-drains.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";

vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	isCommandAvailableAsync: vi.fn(),
	safeSpawnAsync: vi.fn(),
}));
import { SpawnFailureError, safeSpawnAsync } from "../../clients/safe-spawn.js";
import { unadmittedSpawnRoot } from "../../clients/session-repository.js";
import {
	_resetPackageManagerCache,
	allAvailableGlobalBinDirs,
	detectNodePackageManager,
	findGlobalBinary,
	findLocalBinAt,
	findNodeToolBinary,
	installArgs,
	pmBinary,
	primeGlobalBinDirs,
	resolveNodePackageManager,
	runScriptArgs,
	updateArgs,
} from "../../clients/package-manager.js";

const dirs: string[] = [];

function tmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-pm-"));
	dirs.push(dir);
	return dir;
}

function projectWith(files: Record<string, string>): string {
	const dir = tmpDir();
	for (const [name, content] of Object.entries(files)) {
		fs.writeFileSync(path.join(dir, name), content);
	}
	return dir;
}

/**
 * The availability probe spawns `where`/`which <pm>` directly (#1496); a
 * non-probe call (e.g. `npm config get prefix`, `pnpm bin -g`) falls through
 * to `queryResponder`, which individual tests set to answer those queries.
 */
let queryResponder:
	| ((
			cmd: string,
			args: string[],
	  ) => Promise<{
			stdout: string;
			stderr: string;
			status: number | null;
			error?: Error;
	  }>)
	| null = null;
/** Every non-probe (query) call `onlyAvailable`'s mock forwarded — asserts on this, not on `safeSpawnAsync` overall, since the availability probe itself now spawns too. */
let queryCalls: Array<{ cmd: string; args: string[] }> = [];

function setQueryResponder(
	responder: (
		cmd: string,
		args: string[],
	) => Promise<{
		stdout: string;
		stderr: string;
		status: number | null;
		error?: Error;
	}>,
): void {
	queryResponder = responder;
}

/** Make the `where`/`which <pm>` probe resolve available only for the listed managers. */
function onlyAvailable(...available: string[]): void {
	const set = new Set(available);
	vi.mocked(safeSpawnAsync).mockImplementation(async (cmd, args) => {
		const finder = process.platform === "win32" ? "where" : "which";
		if (cmd === finder) {
			const pm = (args ?? [])[0];
			// A real `where`/`which` runs fine and exits 1 when it finds
			// nothing — no spawn error. That is the "genuine absence" shape.
			return set.has(pm)
				? { stdout: `${pm}\n`, stderr: "", status: 0 }
				: { stdout: "", stderr: "", status: 1 };
		}
		queryCalls.push({ cmd, args: args ?? [] });
		if (queryResponder) return queryResponder(cmd, args ?? []);
		return { stdout: "", stderr: "", status: 1 };
	});
}

/** Override process.platform for a test; restored in afterEach. */
let savedPlatform: PropertyDescriptor | undefined;
function setPlatform(platform: NodeJS.Platform): void {
	savedPlatform = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: platform });
}

beforeEach(() => {
	setProjectTrustState("trusted");
	_resetPackageManagerCache();
	vi.mocked(safeSpawnAsync).mockReset();
	queryResponder = null;
	queryCalls = [];
});

afterEach(() => {
	resetProjectTrust();
	if (savedPlatform) {
		Object.defineProperty(process, "platform", savedPlatform);
		savedPlatform = undefined;
	}
});

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		removeTempDirSync(dir);
	}
});

describe("detectNodePackageManager", () => {
	it("maps each lockfile to its manager", () => {
		expect(detectNodePackageManager(projectWith({ "bun.lock": "" }))).toBe(
			"bun",
		);
		expect(detectNodePackageManager(projectWith({ "bun.lockb": "" }))).toBe(
			"bun",
		);
		expect(
			detectNodePackageManager(projectWith({ "pnpm-lock.yaml": "" })),
		).toBe("pnpm");
		expect(detectNodePackageManager(projectWith({ "yarn.lock": "" }))).toBe(
			"yarn",
		);
		expect(
			detectNodePackageManager(projectWith({ "package-lock.json": "{}" })),
		).toBe("npm");
	});

	it("reads the corepack packageManager field when there is no lockfile", () => {
		const dir = projectWith({
			"package.json": JSON.stringify({ packageManager: "pnpm@8.15.0" }),
		});
		expect(detectNodePackageManager(dir)).toBe("pnpm");
	});

	it("reads the packageManager field of a package.json that starts with a UTF-8 BOM (#5980)", () => {
		// Windows editors and PowerShell write the BOM; `JSON.parse` threw on it
		// and the field was silently ignored, so npm was picked over the declared
		// pnpm.
		const dir = projectWith({
			"package.json":
				String.fromCharCode(0xfeff) +
				JSON.stringify({ packageManager: "pnpm@8.15.0" }),
		});
		expect(detectNodePackageManager(dir)).toBe("pnpm");
	});

	it("prefers the lockfile over the packageManager field", () => {
		const dir = projectWith({
			"bun.lock": "",
			"package.json": JSON.stringify({ packageManager: "npm@10.0.0" }),
		});
		expect(detectNodePackageManager(dir)).toBe("bun");
	});

	it("returns undefined when nothing is declared", () => {
		expect(detectNodePackageManager(projectWith({}))).toBeUndefined();
		expect(
			detectNodePackageManager(
				projectWith({ "package.json": JSON.stringify({ name: "x" }) }),
			),
		).toBeUndefined();
	});
});

describe("resolveNodePackageManager", () => {
	it("uses the declared manager when it is installed", async () => {
		onlyAvailable("bun", "npm");
		const dir = projectWith({ "bun.lock": "" });
		expect(await resolveNodePackageManager(dir)).toBe("bun");
	});

	it("falls back by preference when the declared manager is missing", async () => {
		// Project declares bun, but only npm is installed.
		onlyAvailable("npm");
		const dir = projectWith({ "bun.lock": "" });
		expect(await resolveNodePackageManager(dir)).toBe("npm");
	});

	it("picks the only installed manager when nothing is declared (bun-only host)", async () => {
		onlyAvailable("bun");
		expect(await resolveNodePackageManager(projectWith({}))).toBe("bun");
	});

	it("prefers npm when several are installed and nothing is declared", async () => {
		onlyAvailable("npm", "pnpm", "yarn", "bun");
		expect(await resolveNodePackageManager(projectWith({}))).toBe("npm");
	});

	it("falls back to npm when no manager is installed", async () => {
		onlyAvailable();
		expect(await resolveNodePackageManager(projectWith({}))).toBe("npm");
	});
});

describe("command builders", () => {
	it("runScriptArgs is `run <script>` for every manager", () => {
		expect(runScriptArgs("build")).toEqual(["run", "build"]);
	});

	it("installArgs uses install for npm and add for the rest", () => {
		expect(installArgs("npm", "biome")).toEqual(["install", "biome"]);
		expect(installArgs("pnpm", "biome")).toEqual(["add", "biome"]);
		expect(installArgs("yarn", "biome")).toEqual(["add", "biome"]);
		expect(installArgs("bun", "biome")).toEqual(["add", "biome"]);
	});

	it("installArgs threads ignore-scripts and npm-only legacy-peer-deps", () => {
		expect(
			installArgs("npm", "biome", {
				ignoreScripts: true,
				legacyPeerDeps: true,
			}),
		).toEqual(["install", "--ignore-scripts", "--legacy-peer-deps", "biome"]);
		// legacy-peer-deps is silently dropped for non-npm managers.
		expect(
			installArgs("bun", "biome", {
				ignoreScripts: true,
				legacyPeerDeps: true,
			}),
		).toEqual(["add", "--ignore-scripts", "biome"]);
	});

	it("updateArgs re-resolves a dependency per manager", () => {
		// The command that moves a dependency the lockfile already satisfies.
		// `install`/`add` is a no-op there, which is why pi-lens's managed tools
		// tree froze on its first-install versions (#1730).
		expect(updateArgs("npm", "knip")).toEqual(["update", "knip"]);
		expect(updateArgs("pnpm", "knip")).toEqual(["update", "knip"]);
		expect(updateArgs("bun", "knip")).toEqual(["update", "knip"]);
		// yarn classic spells it `upgrade`; `yarn update` is not a command.
		expect(updateArgs("yarn", "knip")).toEqual(["upgrade", "knip"]);
	});

	it("updateArgs threads ignore-scripts", () => {
		expect(updateArgs("npm", "knip", { ignoreScripts: true })).toEqual([
			"update",
			"--ignore-scripts",
			"knip",
		]);
		expect(updateArgs("yarn", "knip", { ignoreScripts: true })).toEqual([
			"upgrade",
			"--ignore-scripts",
			"knip",
		]);
		// Omitted by default: a package whose postinstall fetches its native
		// binary has to run that postinstall on update too.
		expect(updateArgs("npm", "@biomejs/biome")).toEqual([
			"update",
			"@biomejs/biome",
		]);
	});

	it("pmBinary is the bare name on Unix", () => {
		setPlatform("linux");
		expect(pmBinary("npm")).toBe("npm");
		expect(pmBinary("bun")).toBe("bun");
	});

	it("pmBinary uses .cmd/.exe on Windows", () => {
		setPlatform("win32");
		expect(pmBinary("npm")).toBe("npm.cmd");
		expect(pmBinary("pnpm")).toBe("pnpm.cmd");
		expect(pmBinary("yarn")).toBe("yarn.cmd");
		expect(pmBinary("bun")).toBe("bun.exe");
	});
});

describe("allAvailableGlobalBinDirs", () => {
	it("resolves the npm prefix to its bin dir on Unix", async () => {
		setPlatform("linux");
		onlyAvailable("npm");
		setQueryResponder(async () => ({
			stdout: "/usr/local\n",
			stderr: "",
			status: 0,
		}));
		// allAvailableGlobalBinDirs path.resolve()s each dir (dedup); resolve the
		// expected too so the assertion holds on Windows (drive-prefixed) as well.
		expect(await allAvailableGlobalBinDirs()).toEqual([
			path.resolve(path.join("/usr/local", "bin")),
		]);
	});

	it("uses BUN_INSTALL/bin without spawning for bun", async () => {
		setPlatform("linux");
		onlyAvailable("bun");
		const saved = process.env.BUN_INSTALL;
		process.env.BUN_INSTALL = "/opt/bun";
		try {
			expect(await allAvailableGlobalBinDirs()).toEqual([
				path.resolve(path.join("/opt/bun", "bin")),
			]);
			// bun's bin dir is deterministic — no query spawn beyond the probe.
			expect(queryCalls).toEqual([]);
		} finally {
			if (saved === undefined) delete process.env.BUN_INSTALL;
			else process.env.BUN_INSTALL = saved;
		}
	});

	it("returns nothing when no manager is installed", async () => {
		onlyAvailable();
		expect(await allAvailableGlobalBinDirs()).toEqual([]);
		// No manager passed its probe, so no query spawn was ever reached.
		expect(queryCalls).toEqual([]);
	});

	/**
	 * #1585 — `isAvailable`'s boolean collapse. pnpm's `where`/`which` probe
	 * stalls (a transient host failure, not a genuine absence). Pre-fix,
	 * `allAvailableGlobalBinDirs` had no way to tell its caller the `false` it
	 * got back for pnpm was a stall, not a fact — the tool-path resolver's
	 * `onTransient` plumbing (#1569) was never invoked, so the resulting
	 * bin-dir list (missing pnpm) could get cached untainted for 24h. Must
	 * FAIL on pre-fix code, where `allAvailableGlobalBinDirs` takes no
	 * `onTransient` parameter at all (a TS compile error) — verified red by
	 * reverting the fix and confirming the build fails.
	 */
	it("reports a stalled manager probe as transient, not a clean miss", async () => {
		setPlatform("linux");
		vi.mocked(safeSpawnAsync).mockImplementation(async (cmd, args) => {
			const probeFinder = process.platform === "win32" ? "where" : "which";
			if (cmd === probeFinder) {
				const target = (args ?? [])[0];
				if (target === "npm") return { stdout: "npm\n", stderr: "", status: 0 };
				if (target === "pnpm") {
					const cause = new Error("Process timed out after 5000ms");
					return {
						stdout: "",
						stderr: "",
						status: null,
						error: cause,
						failure: "timeout" as const,
						spawnFailure: new SpawnFailureError(
							"timeout",
							cause.message,
							cause,
						),
					};
				}
				// yarn, bun: genuinely absent.
				return { stdout: "", stderr: "", status: 1 };
			}
			// npm's "config get prefix" query.
			return { stdout: "/usr/local\n", stderr: "", status: 0 };
		});

		let transientCalls = 0;
		const dirs = await allAvailableGlobalBinDirs(() => {
			transientCalls += 1;
		});

		// pnpm's stall drops it from the result (npm still resolves normally) —
		// but the caller must have been told the result may be incomplete.
		expect(dirs).toEqual([path.resolve(path.join("/usr/local", "bin"))]);
		expect(transientCalls).toBeGreaterThan(0);

		// The stall latches transiently for its cooldown: a second call within
		// that window serves the cached `false` for pnpm without re-probing.
		// The regression is specifically that this MEMO path also loses the
		// transient signal — assert it still fires here, not just on the
		// fresh-probe path above.
		transientCalls = 0;
		await allAvailableGlobalBinDirs(() => {
			transientCalls += 1;
		});
		expect(transientCalls).toBeGreaterThan(0);
	});

	/**
	 * #1585 review — the precision half of the fix. A manager that fails its
	 * probe cleanly (`where`/`which` runs fine and exits 1: a real "not
	 * installed") must NOT call `onTransient`. Without this case, a broken
	 * implementation that fires `onTransient` on every `false` — transient or
	 * not — would pass the "stalled" test above just as well, defeating the
	 * whole point: distinguishing a stall from a genuine absence, not just
	 * noticing SOME `false`.
	 */
	it("does not report a genuinely absent manager as transient", async () => {
		setPlatform("linux");
		onlyAvailable("npm");

		let transientCalls = 0;
		const dirs = await allAvailableGlobalBinDirs(() => {
			transientCalls += 1;
		});

		expect(dirs).toEqual([]);
		expect(transientCalls).toBe(0);

		// The genuine absence latches: a second call re-reads the same durable
		// memo, still no transient report.
		await allAvailableGlobalBinDirs(() => {
			transientCalls += 1;
		});
		expect(transientCalls).toBe(0);
	});

	// #5782 r6 (CodeRabbit PRRT_kwDORt8rec68SgAh): latches are per scope but
	// the flight was keyed by scope, so a second A caller, whose latch slot B
	// had replaced, joined A's in-flight probe, read its own empty latch, and
	// lost the transient notice the first A caller received.
	it("tells every caller joining a transient probe under one root", async () => {
		setPlatform("linux");
		setProjectTrustState("unknown");
		const rootA = tmpDir();
		const rootB = tmpDir();
		const cause = new Error("Process timed out after 5000ms");
		const timedOut = {
			stdout: "",
			stderr: "",
			status: null,
			error: cause,
			failure: "timeout" as const,
			spawnFailure: new SpawnFailureError("timeout", cause.message, cause),
		};
		const stalled = gatedPromise<typeof timedOut>();
		// Every npm probe under A times out; the first one holds until B and
		// the second A caller have started.
		let stalledProbes = 0;
		vi.mocked(safeSpawnAsync).mockImplementation(async (cmd, args) => {
			if (
				cmd === "which" &&
				args?.[0] === "npm" &&
				unadmittedSpawnRoot() === rootA
			) {
				stalledProbes++;
				return stalledProbes === 1 ? stalled.promise : timedOut;
			}
			return { stdout: "", stderr: "", status: 1 };
		});
		const told = { first: 0, second: 0 };
		const first = allAvailableGlobalBinDirs(() => {
			told.first++;
		}, rootA);
		await waitFor(
			() => stalledProbes,
			(count) => count === 1,
		);
		const other = allAvailableGlobalBinDirs(undefined, rootB);
		const second = allAvailableGlobalBinDirs(() => {
			told.second++;
		}, rootA);
		stalled.resolve(timedOut);
		await Promise.all([first, other, second]);
		expect(told.first).toBeGreaterThan(0);
		expect(told.second).toBeGreaterThan(0);
	});
});

describe("findGlobalBinary", () => {
	/**
	 * Point npm's global prefix at a temp dir. npm's bin dir is `<prefix>/bin` on
	 * Unix but the prefix itself on Windows — mirror `globalBinDirsFor` so the
	 * file lands where `findGlobalBinary` actually looks.
	 */
	function npmGlobalPrefix(): { prefix: string; binDir: string } {
		const prefix = tmpDir();
		const binDir =
			process.platform === "win32" ? prefix : path.join(prefix, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		onlyAvailable("npm");
		setQueryResponder(async () => ({
			stdout: `${prefix}\n`,
			stderr: "",
			status: 0,
		}));
		return { prefix, binDir };
	}

	it("finds a bare binary in a manager's global bin dir (Unix)", async () => {
		setPlatform("linux");
		const { binDir } = npmGlobalPrefix();
		fs.writeFileSync(path.join(binDir, "prisma"), "#!/bin/sh\n");
		expect(await findGlobalBinary("prisma")).toBe(
			path.resolve(path.join(binDir, "prisma")),
		);
	});

	it("prefers the .cmd shim on Windows", async () => {
		setPlatform("win32");
		const { binDir } = npmGlobalPrefix();
		fs.writeFileSync(path.join(binDir, "prisma.cmd"), "@echo off\n");
		fs.writeFileSync(path.join(binDir, "prisma"), "#!/bin/sh\n");
		expect(await findGlobalBinary("prisma")).toBe(
			path.resolve(path.join(binDir, "prisma.cmd")),
		);
	});

	it("returns undefined when the binary is absent", async () => {
		setPlatform("linux");
		npmGlobalPrefix();
		expect(await findGlobalBinary("does-not-exist")).toBeUndefined();
	});

	it("returns undefined when no manager is installed", async () => {
		onlyAvailable();
		expect(await findGlobalBinary("prisma")).toBeUndefined();
	});

	/**
	 * #1602 — `globalBinDirsFor` re-spawned `npm config get prefix` (and its
	 * pnpm/yarn equivalents) on every `findGlobalBinary` miss, even though
	 * `isAvailable` above it is latched. Two misses must spawn the prefix
	 * lookup once. Must FAIL on pre-fix code (two query spawns).
	 */
	it("memoizes the per-manager global bin dir across findGlobalBinary misses", async () => {
		setPlatform("linux");
		npmGlobalPrefix(); // available, but no binary ever written — both calls miss
		expect(await findGlobalBinary("does-not-exist")).toBeUndefined();
		expect(await findGlobalBinary("still-not-there")).toBeUndefined();
		const npmQueries = queryCalls.filter((c) => c.cmd === "npm");
		expect(npmQueries.length).toBe(1);
	});

	// #5689: safeSpawn merges ambient environment under overrides. Omitting a
	// deleted key silently restores the refused PATH at the process boundary.
	it("sends explicit PATH deletion to both finder and query", async () => {
		setPlatform("linux");
		setProjectTrustState("unknown");
		const root = tmpDir();
		const bin = path.join(root, "bin");
		fs.mkdirSync(bin);
		const previousPath = process.env.PATH;
		process.env.PATH = bin;
		onlyAvailable("npm");
		setQueryResponder(async () => ({
			stdout: `${root}\n`,
			stderr: "",
			status: 0,
		}));
		const spawnDouble = vi.mocked(safeSpawnAsync).getMockImplementation()!;
		vi.mocked(safeSpawnAsync).mockImplementation((...args) => {
			expect(unadmittedSpawnRoot()).toBe(root);
			return spawnDouble(...args);
		});
		try {
			await allAvailableGlobalBinDirs(undefined, root);
			for (const command of ["which", "npm"]) {
				const call = vi
					.mocked(safeSpawnAsync)
					.mock.calls.find(([cmd]) => cmd === command);
				expect(call, command).toBeDefined();
				expect(Object.hasOwn(call![2]!.env!, "PATH")).toBe(true);
				expect(call![2]!.env!.PATH).toBeUndefined();
			}
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
		}
	});

	// #5782 R5: a global bin dir outside the scan root held a link into it,
	// and the lookup returned the link, which the caller then runs. The link's
	// own path is outside the root; only its target's directory is inside.
	it("refuses a global link whose target sits in the scan root", async () => {
		setPlatform("linux");
		const prefix = tmpDir();
		const binDir = path.join(prefix, "bin");
		const root = tmpDir();
		const elsewhere = tmpDir();
		fs.mkdirSync(binDir);
		fs.mkdirSync(path.join(root, "tools"));
		const inRoot = path.join(root, "tools", "real");
		const outside = path.join(elsewhere, "real");
		fs.writeFileSync(inRoot, "#!/bin/sh\n");
		fs.writeFileSync(outside, "#!/bin/sh\n");
		const link = path.join(binDir, "linked-in");
		const outsideLink = path.join(binDir, "linked-out");
		fs.symlinkSync(inRoot, link);
		fs.symlinkSync(outside, outsideLink);
		onlyAvailable("npm");
		setQueryResponder(async () => ({
			stdout: `${prefix}\n`,
			stderr: "",
			status: 0,
		}));
		setProjectTrustState("unknown");
		expect(await findGlobalBinary("linked-in", ".cmd", root)).toBeUndefined();
		expect(await findGlobalBinary("linked-out", ".cmd", root)).toBe(
			outsideLink,
		);
		setProjectTrustState("trusted");
		expect(await findGlobalBinary("linked-in", ".cmd", root)).toBe(link);
	});

	// #5782 F1: concurrent roots can select different npm executables from
	// the same ambient PATH; their directory queries must not share a flight.
	it("keeps concurrent root-specific manager queries separate", async () => {
		setPlatform("linux");
		setProjectTrustState("unknown");
		const rootA = tmpDir();
		const rootB = tmpDir();
		const binA = path.join(rootA, "bin");
		const binB = path.join(rootB, "bin");
		fs.mkdirSync(binA);
		fs.mkdirSync(binB);
		const previousPath = process.env.PATH;
		process.env.PATH = `${binA}:${binB}`;
		const first = gatedPromise<{
			stdout: string;
			stderr: string;
			status: number;
		}>();
		let queries = 0;
		vi.mocked(safeSpawnAsync).mockImplementation(async (cmd, args, options) => {
			if (cmd === "which")
				return { stdout: "", stderr: "", status: args?.[0] === "npm" ? 0 : 1 };
			queries++;
			if (options?.env?.PATH === binA) return first.promise;
			return { stdout: `${rootB}\n`, stderr: "", status: 0 };
		});
		const oldLookup = allAvailableGlobalBinDirs(undefined, rootB);
		let newLookup: Promise<string[]> | undefined;
		try {
			await waitFor(
				() => queries,
				(count) => count === 1,
			);
			newLookup = allAvailableGlobalBinDirs(undefined, rootA);
			await waitFor(
				() => queries,
				(count) => count === 2,
				{ timeoutMs: 500 },
			);
			expect(await newLookup).toEqual([path.join(rootB, "bin")]);
		} finally {
			first.resolve({ stdout: `${rootA}\n`, stderr: "", status: 0 });
			await oldLookup;
			await newLookup;
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
		}
	});

	// #5782 F1 recurrence: the fixed per-manager slot answered a lookup made
	// under another PATH view, so a warm slot served an answer the new view
	// might have resolved differently.
	it("re-queries when the PATH view changes under a warm slot", async () => {
		setPlatform("linux");
		setProjectTrustState("unknown");
		const first = tmpDir();
		const second = tmpDir();
		const previousPath = process.env.PATH;
		onlyAvailable("npm");
		let answer = first;
		setQueryResponder(async () => ({
			stdout: `${answer}\n`,
			stderr: "",
			status: 0,
		}));
		try {
			process.env.PATH = path.join(first, "view");
			expect(await allAvailableGlobalBinDirs()).toEqual([
				path.join(first, "bin"),
			]);
			answer = second;
			process.env.PATH = path.join(second, "view");
			expect(await allAvailableGlobalBinDirs()).toEqual([
				path.join(second, "bin"),
			]);
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
		}
	});

	/**
	 * #1602 review — the memo must not latch a transient bin-dir lookup
	 * failure the way a genuine absence would: npm already passed
	 * `isAvailable`'s own probe, so a failed `config get prefix` here is
	 * evidence about this one call, not about npm. A memo that cached every
	 * result — including an empty one — would keep serving no bin dirs for
	 * npm forever.
	 */
	it("does not latch a failed bin-dir lookup forever", async () => {
		setPlatform("linux");
		const prefix = tmpDir();
		const binDir = path.join(prefix, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		fs.writeFileSync(path.join(binDir, "prisma"), "#!/bin/sh\n");
		onlyAvailable("npm");
		let attempt = 0;
		setQueryResponder(async () => {
			attempt += 1;
			if (attempt === 1) return { stdout: "", stderr: "", status: 1 };
			return { stdout: `${prefix}\n`, stderr: "", status: 0 };
		});

		// First call: the prefix query fails — npm's bin dir can't be resolved.
		expect(await findGlobalBinary("prisma")).toBeUndefined();

		// Second call: the prefix query now succeeds.
		expect(await findGlobalBinary("prisma")).toBe(
			path.resolve(path.join(binDir, "prisma")),
		);
	});

	it("does not repopulate the bin-dir memo with a pre-reset result", async () => {
		setPlatform("linux");
		const oldPrefix = tmpDir();
		const oldBinDir = path.join(oldPrefix, "bin");
		const newPrefix = tmpDir();
		const newBinDir = path.join(newPrefix, "bin");
		fs.mkdirSync(oldBinDir, { recursive: true });
		fs.mkdirSync(newBinDir, { recursive: true });
		fs.writeFileSync(path.join(oldBinDir, "prisma"), "old\n");
		fs.writeFileSync(path.join(newBinDir, "prisma"), "new\n");
		onlyAvailable("npm");
		await resolveNodePackageManager(tmpDir());

		let queryAttempt = 0;
		const oldQuery = gatedPromise<{
			stdout: string;
			stderr: string;
			status: number;
		}>();
		setQueryResponder(async () => {
			queryAttempt += 1;
			if (queryAttempt === 1) return oldQuery.promise;
			return { stdout: `${newPrefix}\n`, stderr: "", status: 0 };
		});
		try {
			const oldLookup = findGlobalBinary("prisma");
			await waitFor(
				() => queryAttempt,
				(count) => count === 1,
			);

			_resetPackageManagerCache();
			const newLookup = findGlobalBinary("prisma");
			await expect(newLookup).resolves.toBe(
				path.resolve(path.join(newBinDir, "prisma")),
			);
			// Release the old probe only after the replacement has cached its result.
			oldQuery.resolve({ stdout: `${oldPrefix}\n`, stderr: "", status: 0 });
			await expect(oldLookup).resolves.toBe(
				path.resolve(path.join(oldBinDir, "prisma")),
			);
			await expect(findGlobalBinary("prisma")).resolves.toBe(
				path.resolve(path.join(newBinDir, "prisma")),
			);
			expect(queryAttempt).toBe(2);
		} finally {
			oldQuery.resolve({ stdout: `${oldPrefix}\n`, stderr: "", status: 0 });
		}
	});

	it("re-probes concurrently after a rejected pre-reset lookup", async () => {
		setPlatform("linux");
		const newPrefix = tmpDir();
		const newBinDir = path.join(newPrefix, "bin");
		fs.mkdirSync(newBinDir, { recursive: true });
		fs.writeFileSync(path.join(newBinDir, "prisma"), "new\n");
		onlyAvailable("npm");
		await resolveNodePackageManager(tmpDir());

		let queryAttempt = 0;
		const oldQuery = gatedPromise<{
			stdout: string;
			stderr: string;
			status: number;
		}>();
		const newQuery = gatedPromise<{
			stdout: string;
			stderr: string;
			status: number;
		}>();
		setQueryResponder(async () => {
			queryAttempt += 1;
			if (queryAttempt === 1) return oldQuery.promise;
			if (queryAttempt === 2) return newQuery.promise;
			return { stdout: `${newPrefix}\n`, stderr: "", status: 0 };
		});
		try {
			const oldLookup = findGlobalBinary("prisma");
			await waitFor(
				() => queryAttempt,
				(count) => count === 1,
			);

			_resetPackageManagerCache();
			const postResetLookups = [
				findGlobalBinary("prisma"),
				findGlobalBinary("prisma"),
			];
			await waitFor(
				() => queryAttempt,
				(count) => count === 2,
			);
			newQuery.resolve({ stdout: `${newPrefix}\n`, stderr: "", status: 0 });
			await expect(Promise.all(postResetLookups)).resolves.toEqual([
				path.resolve(path.join(newBinDir, "prisma")),
				path.resolve(path.join(newBinDir, "prisma")),
			]);

			oldQuery.reject(new Error("pre-reset global-bin probe failed"));
			await expect(oldLookup).resolves.toBeUndefined();
			await expect(findGlobalBinary("prisma")).resolves.toBe(
				path.resolve(path.join(newBinDir, "prisma")),
			);
			expect(queryAttempt).toBe(2);
		} finally {
			oldQuery.reject(new Error("release pre-reset probe"));
			newQuery.resolve({ stdout: `${newPrefix}\n`, stderr: "", status: 0 });
		}
	});
});

/**
 * #5261: the first dispatch of a session waited on `which npm` plus `npm config
 * get prefix` (230-450 ms) because nothing asked for the answer before the
 * dispatch's own tool resolution did. `primeGlobalBinDirs` is the head start;
 * these cases pin what it must keep true so the head start stays a head start.
 */
describe("primeGlobalBinDirs", () => {
	function prefixWith(binary: string): { binDir: string } {
		setPlatform("linux");
		const prefix = tmpDir();
		const binDir = path.join(prefix, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		fs.writeFileSync(path.join(binDir, binary), "#!/bin/sh\n");
		onlyAvailable("npm");
		return { binDir };
	}

	// Recurrence: the lookup started only when the dispatch needed it, so the
	// dispatch paid the whole spawn chain. A lookup that arrives while the primed
	// probe is still running must join it, not start a second `npm` process.
	it("starts the prefix query with no consumer, and a lookup arriving mid-flight joins it", async () => {
		const { binDir } = prefixWith("prisma");
		const prefix = path.dirname(binDir);
		const gate = gatedPromise<{
			stdout: string;
			stderr: string;
			status: number;
		}>();
		setQueryResponder(() => gate.promise);
		try {
			primeGlobalBinDirs();
			await waitFor(
				() => queryCalls.filter((c) => c.cmd === "npm").length,
				(count) => count === 1,
			);

			const lookup = findGlobalBinary("prisma");
			gate.resolve({ stdout: `${prefix}\n`, stderr: "", status: 0 });
			await expect(lookup).resolves.toBe(
				path.resolve(path.join(binDir, "prisma")),
			);
			expect(queryCalls.filter((c) => c.cmd === "npm")).toHaveLength(1);
		} finally {
			gate.resolve({ stdout: `${prefix}\n`, stderr: "", status: 0 });
		}
	});

	// Recurrence: #6122, weekly Windows run 50040407953. The prime asked the
	// managers one after another, each a spawned child that cost 0.2 to 5 s on
	// windows-latest, so a session start's prime took 3.7 to 9.8 s alone and
	// outran the harness's 10 s drain in `index-4631` and `index-5770`. A query
	// held open for one manager must not hold back the next manager's.
	it("asks the next manager while an earlier one's query is still open", async () => {
		const { binDir } = prefixWith("prisma");
		const npmPrefix = path.dirname(binDir);
		onlyAvailable("npm", "pnpm");
		const pnpmBin = path.join(tmpDir(), "pnpm-bin");
		const gate = gatedPromise<{
			stdout: string;
			stderr: string;
			status: number;
		}>();
		setQueryResponder((cmd) =>
			cmd === "npm"
				? gate.promise
				: Promise.resolve({ stdout: `${pnpmBin}\n`, stderr: "", status: 0 }),
		);
		try {
			const lookup = allAvailableGlobalBinDirs();
			await waitFor(
				() => queryCalls.map((c) => c.cmd),
				(cmds) => cmds.includes("npm") && cmds.includes("pnpm"),
			);
			gate.resolve({ stdout: `${npmPrefix}\n`, stderr: "", status: 0 });
			const dirs = await lookup;
			expect(dirs).toEqual([path.resolve(binDir), path.resolve(pnpmBin)]);
		} finally {
			gate.resolve({ stdout: `${npmPrefix}\n`, stderr: "", status: 0 });
		}
	});

	// Recurrence: a head start that is not memoized only moves the wait. Once the
	// primed probe settles, the dispatch-time lookup must spawn nothing at all.
	it("leaves the dispatch-time lookup with no spawn once the primed probe has settled", async () => {
		const { binDir } = prefixWith("prisma");
		setQueryResponder(async () => ({
			stdout: `${path.dirname(binDir)}\n`,
			stderr: "",
			status: 0,
		}));
		primeGlobalBinDirs();
		await waitFor(
			() => queryCalls.filter((c) => c.cmd === "npm").length,
			(count) => count === 1,
		);
		// The memo is written after the query returns; this lookup settles only
		// once the primed flight has, so the call count below is final.
		await allAvailableGlobalBinDirs();
		const spawnsAfterPrime = vi.mocked(safeSpawnAsync).mock.calls.length;

		await expect(findGlobalBinary("prisma")).resolves.toBe(
			path.resolve(path.join(binDir, "prisma")),
		);
		expect(vi.mocked(safeSpawnAsync).mock.calls).toHaveLength(spawnsAfterPrime);
	});

	// Recurrence: the prime moved off `session_start` to a timer, so a dispatch
	// can arrive before it runs. The dispatch's own lookup is then the flight,
	// and the prime that follows must join or hit the memo, never spawn again.
	it("adds no spawn when a lookup already started before the prime ran", async () => {
		const { binDir } = prefixWith("prisma");
		const prefix = path.dirname(binDir);
		const gate = gatedPromise<{
			stdout: string;
			stderr: string;
			status: number;
		}>();
		setQueryResponder(() => gate.promise);
		try {
			const lookup = findGlobalBinary("prisma");
			await waitFor(
				() => queryCalls.filter((c) => c.cmd === "npm").length,
				(count) => count === 1,
			);
			primeGlobalBinDirs();
			gate.resolve({ stdout: `${prefix}\n`, stderr: "", status: 0 });
			await expect(lookup).resolves.toBe(
				path.resolve(path.join(binDir, "prisma")),
			);
			primeGlobalBinDirs();
			await allAvailableGlobalBinDirs();
			expect(queryCalls.filter((c) => c.cmd === "npm")).toHaveLength(1);
		} finally {
			gate.resolve({ stdout: `${prefix}\n`, stderr: "", status: 0 });
		}
	});

	// Recurrence (#5261 r1 M6): the prime's `.catch` is the only thing between a
	// failed probe and an unhandled rejection, and the suite saw the escape only
	// as a run-level error that named no test. This case names it.
	it("lets no rejection escape when the primed probe fails", async () => {
		prefixWith("prisma");
		let attempts = 0;
		setQueryResponder(async () => {
			attempts += 1;
			throw new Error("npm query exploded");
		});
		const escaped: unknown[] = [];
		const onEscape = (reason: unknown) => escaped.push(reason);
		process.on("unhandledRejection", onEscape);
		try {
			primeGlobalBinDirs();
			await waitFor(
				() => attempts,
				(count) => count === 1,
			);
			// Node reports an unhandled rejection once the microtask queue drains,
			// before the next check phase.
			await new Promise((resolve) => setImmediate(resolve));
			await new Promise((resolve) => setImmediate(resolve));
			expect(escaped).toEqual([]);
		} finally {
			process.off("unhandledRejection", onEscape);
		}
	});

	// Recurrence: tmp-fixture-hygiene reds on `pi-lens-pi-session-*` left by
	// tests/index-session-start-classification-wiring.test.ts (ci.yml runs
	// 42472349050, 42546880166 and, on master, 42968481812: each attempt 1
	// failed, the re-run passed). The tier-2 session's `session_start` starts this prime in
	// the loaded copy; its child logs a `spawn_resource_usage` row after the
	// fixture root is removed and the NDJSON writer re-creates the home. The
	// harness can reach the loaded copy only through the registered drains, so
	// a prime that registers none lets the row land late.
	it("holds the harness's registered drains until a primed lookup has settled", async () => {
		const { binDir } = prefixWith("prisma");
		const prefix = path.dirname(binDir);
		const gate = gatedPromise<{
			stdout: string;
			stderr: string;
			status: number;
		}>();
		setQueryResponder(() => gate.promise);
		let drained = false;
		try {
			primeGlobalBinDirs();
			await waitFor(
				() => queryCalls.filter((c) => c.cmd === "npm").length,
				(count) => count === 1,
			);
			const drain = drainRegisteredBackgroundWritesForTests().then(() => {
				drained = true;
			});
			// Pre-fix the drain settles in microtasks; a few macrotask turns are
			// ample for it to have resolved, so `false` here means it is held.
			for (let turn = 0; turn < 5; turn++)
				await new Promise((resolve) => setImmediate(resolve));
			expect(drained).toBe(false);

			gate.resolve({ stdout: `${prefix}\n`, stderr: "", status: 0 });
			await drain;
			expect(drained).toBe(true);
		} finally {
			gate.resolve({ stdout: `${prefix}\n`, stderr: "", status: 0 });
		}
	});

	// Recurrence: same leak. A drain that returned "settled" after a bounded
	// wait with the prime still running would let the child's row land after the
	// root was removed, so a prime that outlives the bound must reject the
	// harness's drain instead of reading as done.
	it("rejects the registered drains when a primed lookup outlives the bound", async () => {
		const { binDir } = prefixWith("prisma");
		const prefix = path.dirname(binDir);
		const gate = gatedPromise<{
			stdout: string;
			stderr: string;
			status: number;
		}>();
		setQueryResponder(() => gate.promise);
		try {
			primeGlobalBinDirs();
			await waitFor(
				() => queryCalls.filter((c) => c.cmd === "npm").length,
				(count) => count === 1,
			);
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const outcome = drainRegisteredBackgroundWritesForTests().then(
				() => "settled",
				(error: Error) => error.message,
			);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(await outcome).toMatch(/global-bin-dir prime still running/);
		} finally {
			vi.useRealTimers();
			gate.resolve({ stdout: `${prefix}\n`, stderr: "", status: 0 });
			await drainRegisteredBackgroundWritesForTests();
		}
	});

	// Recurrence: the prime is fire-and-forget, so a rejected probe must neither
	// surface as an unhandled rejection nor be memoized as an answer; the first
	// real consumer runs its own lookup.
	it("swallows a failed primed probe and does not memoize it", async () => {
		const { binDir } = prefixWith("prisma");
		let attempt = 0;
		setQueryResponder(async () => {
			attempt += 1;
			if (attempt === 1) throw new Error("npm query exploded");
			return { stdout: `${path.dirname(binDir)}\n`, stderr: "", status: 0 };
		});

		primeGlobalBinDirs();
		await waitFor(
			() => attempt,
			(count) => count === 1,
		);
		await expect(findGlobalBinary("prisma")).resolves.toBe(
			path.resolve(path.join(binDir, "prisma")),
		);
		expect(attempt).toBe(2);
	});
});

describe("findNodeToolBinary", () => {
	it("refuses a project-local binary when trust is unknown or untrusted", () => {
		const root = tmpDir();
		const bin = path.join(root, "node_modules", ".bin", "eslint");
		fs.mkdirSync(path.dirname(bin), { recursive: true });
		fs.writeFileSync(bin, "#!/bin/sh\n");

		for (const trust of ["unknown", "untrusted"] as const) {
			setProjectTrustState(trust);
			const result = findLocalBinAt("eslint", root);
			expect(result).toMatchObject({
				kind: "refused-by-trust",
				trust,
				tool: "eslint",
			});
		}
	});

	it("allows a project-local binary when trust is trusted", () => {
		const root = tmpDir();
		const bin = path.join(root, "node_modules", ".bin", "eslint");
		fs.mkdirSync(path.dirname(bin), { recursive: true });
		fs.writeFileSync(bin, "#!/bin/sh\n");
		setProjectTrustState("trusted");
		expect(findLocalBinAt("eslint", root)).toBe(bin);
	});

	it("prefers a local node_modules/.bin, walking up from cwd", async () => {
		setPlatform("linux");
		onlyAvailable(); // no global manager — proves the local hit wins
		const root = tmpDir();
		const nested = path.join(root, "packages", "app", "src");
		fs.mkdirSync(nested, { recursive: true });
		const localBin = path.join(root, "node_modules", ".bin", "jscpd");
		fs.mkdirSync(path.dirname(localBin), { recursive: true });
		fs.writeFileSync(localBin, "#!/bin/sh\n");

		expect(await findNodeToolBinary("jscpd", nested)).toBe(localBin);
	});

	it("falls back to a manager's global bin dir when no local binary exists", async () => {
		setPlatform("linux");
		const prefix = tmpDir();
		const binDir = path.join(prefix, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		fs.writeFileSync(path.join(binDir, "madge"), "#!/bin/sh\n");
		onlyAvailable("npm");
		setQueryResponder(async () => ({
			stdout: `${prefix}\n`,
			stderr: "",
			status: 0,
		}));

		const cwd = tmpDir(); // clean project, no node_modules
		expect(await findNodeToolBinary("madge", cwd)).toBe(
			path.resolve(path.join(binDir, "madge")),
		);
	});

	it("returns undefined when neither local nor global has it", async () => {
		setPlatform("linux");
		onlyAvailable();
		expect(await findNodeToolBinary("nope", tmpDir())).toBeUndefined();
	});
});
