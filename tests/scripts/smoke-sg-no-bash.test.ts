// #5944: the pwsh step of `tool-smoke-windows.yml` runs
// `scripts/smoke-sg-no-bash.mjs`, which must red when `SgRunner.exec` takes its
// Git Bash branch on a host that has none. The Windows-only half (the real
// branch on a real runner) runs in the workflow; these cases judge the script's
// own assertions, each red under one named mutation of the script.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	childProbe,
	environmentProblems,
	plantDecoyBash,
	probeChildEnvironment,
	resultProblems,
} from "../../scripts/smoke-sg-no-bash.mjs";

const dirs: string[] = [];
function scratch(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-sg-probe-test-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0))
		fs.rmSync(dir, { recursive: true, force: true });
});

describe("assertion 1: the environment is the host the branch is for (#5944)", () => {
	// Recurrence: with MSYSTEM set `exec` takes the Git Bash branch, so a green
	// run would say nothing about the host without one. Every `shell: bash` step
	// sets it.
	it.each(["MSYSTEM", "GIT_SHELL"])("refuses a run with %s set", (name) => {
		const problems = environmentProblems({
			platform: "win32",
			env: { [name]: "MINGW64" },
		});
		expect(problems).toEqual([`${name} is set (MINGW64)`]);
	});

	it("refuses a POSIX host, where the branch cannot run", () => {
		expect(environmentProblems({ platform: "linux", env: {} })).toEqual([
			"platform is linux, the branch is win32-only",
		]);
	});

	it("admits win32 with neither variable set, and a POSIX run only on request", () => {
		expect(environmentProblems({ platform: "win32", env: {} })).toEqual([]);
		expect(
			environmentProblems({
				platform: "linux",
				env: {},
				allowNonWindows: true,
			}),
		).toEqual([]);
	});
});

describe("assertions 2 to 4: the verdict follows what the decoy and the search saw (#5944)", () => {
	const fakeClient = (answer: { totalMatches: number; error?: string }) => ({
		ensureAvailable: async () => true,
		search: async () => answer,
	});

	// A spawn double that stands for the production `bash` lookup: it launches
	// the decoy the way the real one would, by writing the marker.
	const reachesDecoy = (marker: string) => async () => {
		fs.writeFileSync(marker, "probe");
	};
	const neverReachesDecoy = async () => undefined;

	// These cases launch no bash, so they plant none. The decoy is a copy of the
	// node binary (120 MB on a runner): seven copies cost this file 28 s of disk
	// writes and one case its 5 s limit (#4909, run 50629888893).
	const decoyMarker = (dir: string) => path.join(dir, "decoy-ran.txt");

	// Recurrence: Git for Windows ships a bash on the runner, so a search that
	// wrongly went through bash still finds its match. Only the decoy's marker
	// tells the two branches apart.
	it("reds a search that went through bash even when it found its match", async () => {
		const dir = scratch();
		const marker = decoyMarker(dir);
		const result = await childProbe({
			dir,
			marker,
			spawn: reachesDecoy(marker),
			// The search "runs" bash: the marker reappears after the lookup check.
			client: {
				ensureAvailable: async () => true,
				search: async () => {
					fs.writeFileSync(marker, "-c $0 $@ ast-grep run");
					return { totalMatches: 1 };
				},
			},
		});
		expect(result).toMatchObject({ decoyReached: true, matches: 1 });
		const problems = resultProblems(result, marker);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("the search went through bash");
	});

	// Recurrence: a decoy production never reaches (a PATH it ignores, a name it
	// does not resolve) would make the check above pass for the wrong reason.
	it("reds when production's bash lookup never reaches the decoy", async () => {
		const dir = scratch();
		const marker = decoyMarker(dir);
		const result = await childProbe({
			dir,
			marker,
			spawn: neverReachesDecoy,
			client: fakeClient({ totalMatches: 1 }),
		});
		expect(resultProblems(result, marker)).toEqual([
			"the decoy bash was not reached by production's own `bash` lookup, so no later check can see a bash spawn",
		]);
	});

	it("passes a direct search that finds its one match", async () => {
		const dir = scratch();
		const marker = decoyMarker(dir);
		const result = await childProbe({
			dir,
			marker,
			spawn: reachesDecoy(marker),
			client: fakeClient({ totalMatches: 1 }),
		});
		expect(resultProblems(result, marker)).toEqual([]);
		// The lookup check's marker is cleared, so only a later launch shows.
		expect(fs.existsSync(marker)).toBe(false);
	});

	it.each([
		[{ totalMatches: 0 }, "expected 1 match, got 0"],
		[{ totalMatches: 2 }, "expected 1 match, got 2"],
		[{ totalMatches: 0, error: "boom" }, "search failed: boom"],
	])("reds the answer %j", async (answer, expected) => {
		const dir = scratch();
		const marker = decoyMarker(dir);
		const result = await childProbe({
			dir,
			marker,
			spawn: reachesDecoy(marker),
			client: fakeClient(answer),
		});
		expect(resultProblems(result, marker)).toEqual([expected]);
	});

	it("reds a child that printed no result", () => {
		expect(resultProblems(undefined, "/nowhere")).toEqual([
			"the probe child printed no result",
		]);
	});
});

describe("the decoy is first on the child's PATH and launches observably (#5944)", () => {
	it("pins an unconfigured child home without overwriting a caller pin", () => {
		const root = path.join(scratch(), "repo");
		const fallback = probeChildEnvironment({ PATH: "/bin" }, root);
		expect(fallback.PI_LENS_HOME).toBe(path.join(root, ".pi-lens-probe-home"));
		// Recurrence: PR #6103 review (CodeRabbit): only PI_LENS_HOME was pinned, so
		// a standalone run's child kept the real HOME and npm cache.
		const probeHome = path.join(root, ".pi-lens-probe-home");
		const pinned = probeChildEnvironment(
			{
				HOME: "/real/home",
				USERPROFILE: "/real/home",
				XDG_CONFIG_HOME: "/real/home/.config",
				XDG_CACHE_HOME: "/real/home/.cache",
				XDG_DATA_HOME: "/real/home/.local/share",
				PILENS_DATA_DIR: "/caller/data",
			},
			root,
		);
		expect(pinned).toMatchObject({
			HOME: probeHome,
			USERPROFILE: probeHome,
			XDG_CONFIG_HOME: path.join(probeHome, ".config"),
			XDG_CACHE_HOME: path.join(probeHome, ".cache"),
			XDG_DATA_HOME: path.join(probeHome, ".local", "share"),
			PILENS_DATA_DIR: "/caller/data",
		});
		expect(
			probeChildEnvironment({ PI_LENS_HOME: "/caller/home" }, root)
				.PI_LENS_HOME,
		).toBe("/caller/home");
	});

	it("plants a bash ahead of the base PATH and a preload that records its launch", () => {
		const dir = scratch();
		const { marker, overrides } = plantDecoyBash(dir, "/usr/bin");
		const [first, ...rest] = overrides.PATH.split(path.delimiter);
		expect(rest.join(path.delimiter)).toBe("/usr/bin");
		expect(
			fs.existsSync(
				path.join(first, process.platform === "win32" ? "bash.exe" : "bash"),
			),
		).toBe(true);
		expect(overrides.PI_LENS_SG_PROBE_MARKER).toBe(marker);
		const preload = /^--require="(.+)"$/.exec(overrides.NODE_OPTIONS)?.[1];
		expect(preload && fs.existsSync(preload)).toBe(true);
	});

	// Recurrence: Node splits NODE_OPTIONS at a space outside quotes. Under a
	// temp directory such as `C:/Users/Jane Doe` the child died on half a path,
	// and the probe blamed ast-grep's host.
	it("keeps a preload path with a space in one piece", () => {
		const dir = path.join(scratch(), "with space");
		fs.mkdirSync(dir);
		const { overrides } = plantDecoyBash(dir, "");
		const pieces = overrides.NODE_OPTIONS.match(/(?:[^\s"]|"[^"]*")+/g);
		expect(pieces).toHaveLength(1);
	});
});
