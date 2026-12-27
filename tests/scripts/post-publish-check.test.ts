// flake-shape: none — `collectFacts` runs against an injected spawn double,
// `defaultRun` against a mocked process boundary, and writes only under a
// private temp dir.
/**
 * #6239 — the post-publish check's decisions.
 *
 * Recurrence: a published artifact that does not load. 4.6.2 published while a
 * `git:` install of it failed under Bun and pnpm (#6193), and the registry's
 * package was first installed by the next nightly. `judge` is the verdict: it
 * admits the one known-good form of each outcome and refuses everything else,
 * so a missing fact, a lookalike version and a pi that loaded nothing all read
 * FAIL. `collectFacts` is held to the commands a user's `pi install` runs.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawnSync: vi.fn(),
}));

import { RPC_LOAD_CHECK } from "../../scripts/git-install-smoke.mjs";
import {
	collectFacts,
	defaultRun,
	judge,
	listsPublishedSpec,
	main,
	POST_PUBLISH_PMS,
	PUBLISHED_VERSION,
	REGISTRY_POLL_INTERVAL_MS,
	REGISTRY_WAIT_TIMEOUT_MS,
	waitForRegistryVersion,
} from "../../scripts/post-publish-check.mjs";

const VERSION = "4.6.3";
const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const cleanFacts = () => ({
	install: ok("Installed npm:pi-lens@4.6.3\n"),
	list: ok(
		`User packages:\n  npm:pi-lens@${VERSION}\n    /home/x/.pi/agent/npm/node_modules/pi-lens\n`,
	),
	installedVersion: VERSION,
	piLoad: ok("pi-exit: running\nPASS: pi-lens loaded\n"),
	installed: ok("install cell PASSED\n"),
});
const verdict = (facts: unknown) =>
	Object.fromEntries(judge(VERSION, facts).map((o) => [o.name, o.ok]));

describe("post-publish-check judge (#6239)", () => {
	it("passes every outcome for a clean install that loads", () => {
		expect(verdict(cleanFacts())).toEqual({
			install: true,
			registered: true,
			version: true,
			"pi-loads": true,
			"start-and-commands": true,
		});
	});

	// The planted load failure: the install exits 0 and the package is the
	// published version, but pi cannot load it. This is the case the job is for.
	it("reports a registry timeout as its own outcome, distinct from an install failure", () => {
		const facts = {
			registryWait: {
				status: "timeout",
				timeoutMs: 1_800_000,
				polls: 60,
				waitedMs: 1_800_060,
				detail:
					"npm error notarget No matching version found for pi-lens@4.6.3",
			},
		};
		const results = judge(VERSION, facts);
		const timeout = results.find((o) => o.name === "registry-timeout");
		expect(timeout?.ok).toBe(false);
		expect(timeout?.detail).toContain("1800000 ms");
		expect(timeout?.detail).toContain("60 polls");
		expect(results.find((o) => o.name === "install")?.detail).toBe(
			"not reached: pi install did not run",
		);
		expect(verdict(facts)).toEqual({
			"registry-timeout": false,
			install: false,
			registered: false,
			version: false,
			"pi-loads": false,
			"start-and-commands": false,
		});
	});

	it("reports a spawn error from the registry query as its own outcome, distinct from a timeout", () => {
		const facts = {
			registryWait: {
				status: "error",
				polls: 1,
				waitedMs: 5,
				detail: "spawnSync npm ENOENT",
			},
		};
		const results = judge(VERSION, facts);
		const errorOutcome = results.find((o) => o.name === "registry-error");
		expect(errorOutcome?.ok).toBe(false);
		expect(errorOutcome?.detail).toContain("spawnSync npm ENOENT");
		expect(results.find((o) => o.name === "registry-timeout")).toBeUndefined();
		expect(results.find((o) => o.name === "install")?.detail).toBe(
			"not reached: pi install did not run",
		);
	});

	it("fails pi-loads, and only it, when pi cannot load a package that installed", () => {
		const facts = {
			...cleanFacts(),
			piLoad: {
				status: 1,
				stdout: "pi-exit: code=1 signal=null\n",
				stderr: "Failed to load extension: Cannot find module 'x'",
			},
		};
		expect(verdict(facts)).toEqual({
			install: true,
			registered: true,
			version: true,
			"pi-loads": false,
			"start-and-commands": true,
		});
		const detail = judge(VERSION, facts).find(
			(o) => o.name === "pi-loads",
		)?.detail;
		expect(detail).toContain("Cannot find module 'x'");
	});

	// Recurrence #6481: the published 4.7.0 loaded, started in 8 s and crashed
	// on two of its commands.
	it("fails start-and-commands, and only it, when the install cell fails", () => {
		const facts = {
			...cleanFacts(),
			installed: {
				status: 1,
				stdout: "FAIL: pi-lens-mcp: server exited",
				stderr: "",
			},
		};
		expect(verdict(facts)).toEqual({
			install: true,
			registered: true,
			version: true,
			"pi-loads": true,
			"start-and-commands": false,
		});
		expect(judge(VERSION, facts).at(-1)?.detail).toContain("pi-lens-mcp");
	});

	it("fails every outcome that was not reached, never passes one", () => {
		expect(verdict({})).toEqual({
			install: false,
			registered: false,
			version: false,
			"pi-loads": false,
			"start-and-commands": false,
		});
		for (const [missing, outcome] of [
			["list", "registered"],
			["installedVersion", "version"],
			["piLoad", "pi-loads"],
		] as const) {
			const facts: Record<string, unknown> = { ...cleanFacts() };
			delete facts[missing];
			expect(verdict(facts)[outcome]).toBe(false);
		}
	});

	it("fails an install that did not run or exited non-zero", () => {
		expect(
			verdict({ ...cleanFacts(), install: { status: 1, stderr: "boom" } })
				.install,
		).toBe(false);
		expect(
			verdict({ ...cleanFacts(), install: { error: new Error("ENOENT") } })
				.install,
		).toBe(false);
	});

	it("fails an installed manifest whose version is not the published one", () => {
		// A cached older package would satisfy `pi list` and load, and prove
		// nothing about what this release published.
		for (const installedVersion of ["4.6.2", "4.6.30", "", undefined]) {
			expect(verdict({ ...cleanFacts(), installedVersion }).version).toBe(
				false,
			);
		}
	});

	it("admits only the exact spec on a line of its own in `pi list`", () => {
		const list = (stdout: string) => ({ status: 0, stdout, stderr: "" });
		for (const stdout of [
			"npm:pi-lens@4.6.30\n",
			"npm:pi-lens@4.6.3-beta.1\n",
			"npm:pi-lens@4.6.2\n",
			"  git:github.com/apmantza/pi-lens@4.6.3\n",
			"my npm:pi-lens@4.6.3 note\n",
			"",
		]) {
			expect(verdict({ ...cleanFacts(), list: list(stdout) }).registered).toBe(
				false,
			);
		}
		expect(
			verdict({
				...cleanFacts(),
				list: { status: 1, stdout: "npm:pi-lens@4.6.3" },
			}).registered,
		).toBe(false);
		expect(listsPublishedSpec("  npm:pi-lens@4.6.3  \n", "4.6.3")).toBe(true);
	});

	it("treats a pi load that spawned nothing as a failure", () => {
		expect(
			verdict({ ...cleanFacts(), piLoad: { error: new Error("spawn pi") } })[
				"pi-loads"
			],
		).toBe(false);
	});
});

describe("post-publish-check usage (#6239)", () => {
	it("lists the three package managers pi's installer supports", () => {
		expect([...POST_PUBLISH_PMS]).toEqual(["npm", "pnpm", "bun"]);
	});

	it("defaults the registry wait to 30 minutes at 30-second polls", () => {
		expect(REGISTRY_WAIT_TIMEOUT_MS).toBe(30 * 60 * 1000);
		expect(REGISTRY_POLL_INTERVAL_MS).toBe(30 * 1000);
	});

	// Recurrence (#6209 verify r2, F15): a manager list kept in two places drifts
	// until a cell is silently missing. The script's list is the one pi supports;
	// the workflow's matrix must run every entry of it.
	it("is run by the release workflow under every one of them", () => {
		const workflow = yaml.load(
			fs.readFileSync(
				path.resolve(
					import.meta.dirname,
					"../../.github/workflows/release.yml",
				),
				"utf8",
			),
		) as {
			jobs: Record<string, { strategy?: { matrix?: { pm?: string[] } } }>;
		};
		expect(workflow.jobs["post-publish"].strategy?.matrix?.pm).toEqual([
			...POST_PUBLISH_PMS,
		]);
	});

	it.each([
		["a range", "^4.6.0"],
		["a dist-tag", "latest"],
		["a path", "../4.6.3"],
		["a shell word", "4.6.3;id"],
		["a spec", "npm:pi-lens@4.6.3"],
		["the empty string", ""],
	])("refuses %s as the version", (_name, version) => {
		expect(PUBLISHED_VERSION.test(version)).toBe(false);
	});

	it("accepts x.y.z and a prerelease", () => {
		expect(PUBLISHED_VERSION.test("4.6.3")).toBe(true);
		expect(PUBLISHED_VERSION.test("4.7.0-rc.1")).toBe(true);
	});

	it("exits 2, running nothing, for a manager or version it does not list", () => {
		const errors: unknown[] = [];
		const original = console.error;
		console.error = (...a: unknown[]) => void errors.push(a);
		try {
			const base = ["--version", VERSION, "--pi", "pi", "--work", "/w"];
			expect(main(["--pm", "yarn", ...base])).toBe(2);
			expect(
				main([
					"--pm",
					"npm",
					"--version",
					"latest",
					"--pi",
					"pi",
					"--work",
					"/w",
				]),
			).toBe(2);
			expect(main(["--pm", "npm", "--version", VERSION, "--pi", "pi"])).toBe(2);
			expect(main(["--pm"])).toBe(2);
		} finally {
			console.error = original;
		}
		expect(errors).toHaveLength(4);
	});
});

describe("post-publish-check waitForRegistryVersion (#6364)", () => {
	it("checks the deadline before each poll and bounds each npm view to the remaining wait", () => {
		let t = 0;
		const seenTimeouts: Array<number | undefined> = [];
		const sleeps: number[] = [];
		const result = waitForRegistryVersion({
			version: VERSION,
			cwd: "/w",
			timeoutMs: 180_000,
			intervalMs: 30_000,
			now: () => t,
			sleep: (ms) => {
				sleeps.push(ms);
				t += ms;
			},
			run: (_command, _args, options) => {
				seenTimeouts.push(options?.timeout as number | undefined);
				t += 10_000;
				return { status: 1, stderr: "npm error notarget" };
			},
		});
		expect(seenTimeouts).toEqual([180_000, 140_000, 100_000, 60_000, 20_000]);
		expect(sleeps).toEqual([30_000, 30_000, 30_000, 30_000, 10_000]);
		expect(result).toMatchObject({
			status: "timeout",
			polls: 5,
			waitedMs: 180_000,
			timeoutMs: 180_000,
		});
		expect(result.waitedMs).toBeLessThanOrEqual(180_000);
	});

	it("rejects an exact-version answer that arrives after the deadline", () => {
		let t = 0;
		const result = waitForRegistryVersion({
			version: VERSION,
			cwd: "/w",
			timeoutMs: 1_000,
			intervalMs: 100,
			now: () => t,
			sleep: () => {},
			run: () => {
				t += 2_000;
				return { status: 0, stdout: `${VERSION}\n` };
			},
		});
		expect(result.status).toBe("timeout");
		expect(result.polls).toBe(1);
		expect(result.waitedMs).toBe(2_000);
	});

	it("stops at once on a spawn error that is not ETIMEDOUT", () => {
		let t = 0;
		const sleeps: number[] = [];
		const error = Object.assign(new Error("spawnSync npm ENOENT"), {
			code: "ENOENT",
		});
		const result = waitForRegistryVersion({
			version: VERSION,
			cwd: "/w",
			timeoutMs: 1_800_000,
			intervalMs: 30_000,
			now: () => t,
			sleep: (ms) => {
				sleeps.push(ms);
				t += ms;
			},
			run: () => {
				t += 1_000;
				return { status: null, error };
			},
		});
		expect(result).toMatchObject({
			status: "error",
			polls: 1,
			detail: "spawnSync npm ENOENT",
		});
		expect(result.waitedMs).toBe(1_000);
		expect(sleeps).toEqual([]);
	});

	// Verify r3 B8: a non-ETIMEDOUT spawn error that lands at or after the
	// deadline must still read as a registry query error, not a timeout.
	it("returns a non-ETIMEDOUT spawn error at or after the deadline as an error", () => {
		for (const [code, elapsed] of [
			["ENOENT", 1_000],
			["EACCES", 1_001],
		] as const) {
			let t = 0;
			const error = Object.assign(new Error(`spawnSync npm ${code}`), {
				code,
			});
			const result = waitForRegistryVersion({
				version: VERSION,
				cwd: "/w",
				timeoutMs: 1_000,
				intervalMs: 100,
				now: () => t,
				sleep: () => {},
				run: () => {
					t += elapsed;
					return { status: null, error };
				},
			});
			expect(result).toMatchObject({
				status: "error",
				polls: 1,
				detail: `spawnSync npm ${code}`,
			});
			expect(result.waitedMs).toBe(elapsed);
		}
	});

	it("keeps retrying an ETIMEDOUT poll until the registry serves the version", () => {
		let t = 0;
		let polls = 0;
		const result = waitForRegistryVersion({
			version: VERSION,
			cwd: "/w",
			timeoutMs: 10_000,
			intervalMs: 1_000,
			now: () => t,
			sleep: (ms) => {
				t += ms;
			},
			run: () => {
				polls += 1;
				t += 100;
				if (polls < 3)
					return {
						status: null,
						error: Object.assign(new Error("ETIMEDOUT"), {
							code: "ETIMEDOUT",
						}),
					};
				return { status: 0, stdout: `${VERSION}\n` };
			},
		});
		expect(result).toMatchObject({ status: "available", polls: 3 });
	});

	it("sleeps min(interval, remaining) before the next poll", () => {
		let t = 0;
		const sleeps: number[] = [];
		const result = waitForRegistryVersion({
			version: VERSION,
			cwd: "/w",
			timeoutMs: 100,
			intervalMs: 40,
			now: () => t,
			sleep: (ms) => {
				sleeps.push(ms);
				t += ms;
			},
			run: () => {
				t += 25;
				return { status: 1, stderr: "notarget" };
			},
		});
		expect(sleeps).toEqual([40, 10]);
		expect(result).toMatchObject({
			status: "timeout",
			polls: 2,
			waitedMs: 100,
		});
	});
});

describe("post-publish-check defaultRun (#6364)", () => {
	it("honours a supplied timeout and keeps the 8-minute default for other commands", () => {
		const spawn = vi.mocked(spawnSync);
		spawn.mockReturnValue({ status: 0, stdout: "", stderr: "" } as never);
		defaultRun("npm", ["view"], { cwd: "/w", env: {}, timeout: 1_234 });
		expect(spawn).toHaveBeenLastCalledWith(
			"npm",
			["view"],
			expect.objectContaining({ timeout: 1_234 }),
		);
		defaultRun("git", ["status"], { cwd: "/w" });
		expect(spawn).toHaveBeenLastCalledWith(
			"git",
			["status"],
			expect.objectContaining({ timeout: 8 * 60 * 1000 }),
		);
		expect(spawn).toHaveBeenCalledTimes(2);
	});
});

describe("post-publish-check collectFacts (#6239)", () => {
	const dirs: string[] = [];
	afterEach(() => {
		delete process.env.POST_PUBLISH_REGISTRY_TIMEOUT_MS;
		delete process.env.POST_PUBLISH_REGISTRY_INTERVAL_MS;
		for (const d of dirs.splice(0))
			fs.rmSync(d, { recursive: true, force: true });
	});
	const scratch = () => {
		const d = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-post-publish-"));
		dirs.push(d);
		return d;
	};
	type Call = { command: string; args: string[]; env?: Record<string, string> };

	function drive(pm: "npm" | "pnpm" | "bun", failAt?: "install" | "load") {
		const work = scratch();
		const calls: Call[] = [];
		const agentDir = path.join(work, "home", ".pi", "agent");
		const facts = collectFacts({
			pm,
			version: VERSION,
			pi: "/tools/pi",
			work,
			run: (command, args, options) => {
				calls.push({ command, args, env: options?.env });
				if (command === "npm" && args[0] === "view") return ok(`${VERSION}\n`);
				if (command === "/tools/pi" && args[0] === "install") {
					if (failAt === "install") return { status: 1, stderr: "ETARGET" };
					// What pi's installer leaves behind.
					const dir = path.join(agentDir, "npm", "node_modules", "pi-lens");
					fs.mkdirSync(dir, { recursive: true });
					fs.writeFileSync(
						path.join(dir, "package.json"),
						JSON.stringify({ name: "pi-lens", version: VERSION }),
					);
					return ok("Installed\n");
				}
				if (command === "/tools/pi" && args[0] === "list")
					return ok(`  npm:pi-lens@${VERSION}\n`);
				if (args[0] === RPC_LOAD_CHECK)
					return failAt === "load"
						? { status: 1, stdout: "pi-exit: code=1 signal=null\n", stderr: "" }
						: ok("PASS\n");
				return ok();
			},
		});
		return { facts, calls, agentDir };
	}

	it.each(["npm", "pnpm", "bun"] as const)(
		"drives pi's own installer with npmCommand=%s, never the manager directly",
		(pm) => {
			const { facts, calls, agentDir } = drive(pm);
			expect(
				JSON.parse(
					fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"),
				).npmCommand,
			).toEqual([pm]);
			const install = calls.find((c) => c.args[0] === "install");
			expect(install).toMatchObject({
				command: "/tools/pi",
				args: ["install", `npm:pi-lens@${VERSION}`],
			});
			// The only direct manager call is the npm registry view before install;
			// pi's installer runs the install itself.
			expect(calls.some((c) => c.command === pm && c.args[0] !== "view")).toBe(
				false,
			);
			expect(verdict(facts)).toEqual({
				install: true,
				registered: true,
				version: true,
				"pi-loads": true,
				"start-and-commands": true,
			});
		},
	);

	it("pins one scratch home and agent dir for pi and the load check alike", () => {
		const { calls, agentDir } = drive("npm");
		const work = path.dirname(path.dirname(path.dirname(agentDir)));
		const piCalls = calls.filter(
			(c) => c.command === "/tools/pi" || c.args[0] === RPC_LOAD_CHECK,
		);
		expect(piCalls.length).toBe(3);
		for (const c of piCalls) {
			expect(c.env?.HOME).toBe(path.join(work, "home"));
			expect(c.env?.PI_LENS_HOME).toBe(path.join(work, "home"));
			expect(c.env?.PI_CODING_AGENT_DIR).toBe(agentDir);
		}
	});

	it("stops after a failed install: the probes never run and every outcome fails", () => {
		const { facts, calls } = drive("npm", "install");
		expect(calls.some((c) => c.args[0] === "list")).toBe(false);
		expect(calls.some((c) => c.args[0] === RPC_LOAD_CHECK)).toBe(false);
		expect(Object.values(verdict(facts))).toEqual([
			false,
			false,
			false,
			false,
			false,
		]);
	});

	it("reports a planted load failure as the pi-loads outcome", () => {
		const { facts } = drive("bun", "load");
		expect(verdict(facts)).toEqual({
			install: true,
			registered: true,
			version: true,
			"pi-loads": false,
			"start-and-commands": true,
		});
	});

	it("waits for the registry to serve the exact version before installing", () => {
		process.env.POST_PUBLISH_REGISTRY_TIMEOUT_MS = "60000";
		process.env.POST_PUBLISH_REGISTRY_INTERVAL_MS = "0";
		const work = scratch();
		const calls: Call[] = [];
		let registryPolls = 0;
		const agentDir = path.join(work, "home", ".pi", "agent");
		const facts = collectFacts({
			pm: "npm",
			version: VERSION,
			pi: "/tools/pi",
			work,
			run: (command, args, options) => {
				calls.push({ command, args, env: options?.env });
				if (command === "git") return ok();
				if (command === "npm" && args[0] === "view") {
					registryPolls += 1;
					return registryPolls <= 2
						? {
								status: 1,
								stdout: "",
								stderr: `npm error notarget No matching version found for pi-lens@${VERSION}`,
							}
						: ok(`${VERSION}\n`);
				}
				if (command === "/tools/pi" && args[0] === "install") {
					if (registryPolls < 3)
						return { status: 1, stderr: "npm error notarget" };
					const dir = path.join(agentDir, "npm", "node_modules", "pi-lens");
					fs.mkdirSync(dir, { recursive: true });
					fs.writeFileSync(
						path.join(dir, "package.json"),
						JSON.stringify({ name: "pi-lens", version: VERSION }),
					);
					return ok("Installed\n");
				}
				if (command === "/tools/pi" && args[0] === "list")
					return ok(`  npm:pi-lens@${VERSION}\n`);
				if (args[0] === RPC_LOAD_CHECK) return ok("PASS\n");
				return ok();
			},
		});
		const registryCalls = calls
			.map((call, index) => ({ call, index }))
			.filter(({ call }) => call.command === "npm");
		expect(registryCalls.map(({ call }) => call.args)).toEqual([
			["view", `pi-lens@${VERSION}`, "version"],
			["view", `pi-lens@${VERSION}`, "version"],
			["view", `pi-lens@${VERSION}`, "version"],
		]);
		const installIndex = calls.findIndex(
			(c) => c.command === "/tools/pi" && c.args[0] === "install",
		);
		expect(registryCalls.at(-1)?.index).toBeLessThan(installIndex);
		expect(verdict(facts)).toEqual({
			install: true,
			registered: true,
			version: true,
			"pi-loads": true,
			"start-and-commands": true,
		});
	});

	it("reports a registry timeout and never attempts the install", () => {
		process.env.POST_PUBLISH_REGISTRY_TIMEOUT_MS = "0";
		process.env.POST_PUBLISH_REGISTRY_INTERVAL_MS = "0";
		const work = scratch();
		const calls: Call[] = [];
		let registryPolls = 0;
		const facts = collectFacts({
			pm: "npm",
			version: VERSION,
			pi: "/tools/pi",
			work,
			run: (command, args) => {
				calls.push({ command, args });
				if (command === "git") return ok();
				if (command === "npm" && args[0] === "view") {
					registryPolls += 1;
					if (registryPolls > 2) throw new Error("polled past the cap");
					return { status: 1, stderr: "npm error notarget" };
				}
				throw new Error(`unexpected ${command} ${args.join(" ")}`);
			},
		});
		expect(registryPolls).toBe(0);
		expect(calls.some((c) => c.args[0] === "install")).toBe(false);
		const results = judge(VERSION, facts);
		expect(results.find((o) => o.name === "registry-timeout")?.ok).toBe(false);
		expect(results.find((o) => o.name === "install")?.detail).toContain(
			"not reached",
		);
	});

	it("records a registry spawn error as its own outcome in the outcome file", () => {
		process.env.POST_PUBLISH_REGISTRY_TIMEOUT_MS = "200";
		process.env.POST_PUBLISH_REGISTRY_INTERVAL_MS = "10";
		const work = scratch();
		const logs: string[] = [];
		const originalLog = console.log;
		console.log = (...a: unknown[]) => void logs.push(a.join(" "));
		const error = Object.assign(new Error("spawnSync npm ENOENT"), {
			code: "ENOENT",
		});
		let registryPolls = 0;
		let code = 0;
		try {
			code = main(
				[
					"--pm",
					"npm",
					"--version",
					VERSION,
					"--pi",
					"/tools/pi",
					"--work",
					work,
				],
				(command, args) => {
					if (command === "git") return ok();
					if (command === "npm" && args[0] === "view") {
						registryPolls += 1;
						return { status: null, error };
					}
					throw new Error(`unexpected ${command} ${args.join(" ")}`);
				},
			);
		} finally {
			console.log = originalLog;
		}
		expect(code).toBe(1);
		expect(registryPolls).toBe(1);
		expect(logs.join("\n")).toContain("[FAIL] registry-error");
		expect(logs.join("\n")).not.toContain("registry-timeout");
		expect(
			JSON.parse(
				fs.readFileSync(path.join(work, "post-publish-outcome.json"), "utf8"),
			),
		).toEqual({
			pm: "npm",
			version: VERSION,
			outcome: "registry-error",
		});
	});

	// Verify r3 B9: an unwritable outcome path must not throw out of a passing
	// verdict (the unguarded step would exit 1 and file a false p1 issue).
	it("keeps a passing verdict at exit 0 and records one bounded stderr line when the outcome file cannot be written", () => {
		// A deep work path makes the unclipped EISDIR message exceed the bound,
		// so the test proves the line is clipped rather than only emitted.
		const work = path.join(
			scratch(),
			...Array.from({ length: 6 }, () => "w".repeat(80)),
		);
		const agentDir = path.join(work, "home", ".pi", "agent");
		fs.mkdirSync(path.join(work, "post-publish-outcome.json"), {
			recursive: true,
		});
		const logs: string[] = [];
		const errors: string[] = [];
		const originalLog = console.log;
		const originalError = console.error;
		console.log = (...a: unknown[]) => void logs.push(a.join(" "));
		console.error = (...a: unknown[]) => void errors.push(a.join(" "));
		let code = 0;
		// A bare command name stays as given; a slash path is resolved, which on
		// Windows would no longer match the callback below.
		const pi = "pi";
		try {
			code = main(
				["--pm", "npm", "--version", VERSION, "--pi", pi, "--work", work],
				(command, args) => {
					if (command === "git") return ok();
					if (command === "npm" && args[0] === "view")
						return ok(`${VERSION}\n`);
					if (command === pi && args[0] === "install") {
						const dir = path.join(agentDir, "npm", "node_modules", "pi-lens");
						fs.mkdirSync(dir, { recursive: true });
						fs.writeFileSync(
							path.join(dir, "package.json"),
							JSON.stringify({ name: "pi-lens", version: VERSION }),
						);
						return ok("Installed\n");
					}
					if (command === pi && args[0] === "list")
						return ok(`  npm:pi-lens@${VERSION}\n`);
					if (args[0] === RPC_LOAD_CHECK) return ok("PASS\n");
					return ok();
				},
			);
		} finally {
			console.log = originalLog;
			console.error = originalError;
		}
		expect(code).toBe(0);
		expect(logs.join("\n")).toContain(
			`post-publish-check: npm pi-lens@${VERSION} PASS`,
		);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain(
			"[post-publish-check] outcome file not written: ",
		);
		expect(errors[0].endsWith("...")).toBe(true);
		expect(errors[0].length).toBeLessThan(360);
	});

	it("prints registry-timeout and records it in the outcome file", () => {
		process.env.POST_PUBLISH_REGISTRY_TIMEOUT_MS = "0";
		process.env.POST_PUBLISH_REGISTRY_INTERVAL_MS = "0";
		const work = scratch();
		const logs: string[] = [];
		const originalLog = console.log;
		console.log = (...a: unknown[]) => void logs.push(a.join(" "));
		let code = 0;
		let registryPolls = 0;
		try {
			code = main(
				[
					"--pm",
					"npm",
					"--version",
					VERSION,
					"--pi",
					"/tools/pi",
					"--work",
					work,
				],
				(command, args) => {
					if (command === "git") return ok();
					if (command === "npm" && args[0] === "view") {
						registryPolls += 1;
						if (registryPolls > 2) throw new Error("polled past the cap");
						return { status: 1, stderr: "npm error notarget" };
					}
					throw new Error(`unexpected ${command} ${args.join(" ")}`);
				},
			);
		} finally {
			console.log = originalLog;
		}
		expect(code).toBe(1);
		expect(logs.join("\n")).toContain("[FAIL] registry-timeout");
		expect(
			JSON.parse(
				fs.readFileSync(path.join(work, "post-publish-outcome.json"), "utf8"),
			),
		).toEqual({
			pm: "npm",
			version: VERSION,
			outcome: "registry-timeout",
		});
	});
});
