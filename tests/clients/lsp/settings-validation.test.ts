/**
 * What pi-lens does with a server entry it cannot use (#2372).
 *
 * Recurrence: a bad value under `lsp.servers` / `lsp.serverOverrides` was
 * accepted until the spawn failed, or dropped from a command line so another
 * command ran, or ignored with no notice. Every case writes real config files
 * and drives the session funnel (`initLSPConfig`).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { merge } from "../../../clients/config-core/merge.js";
import type { ConfigValue } from "../../../clients/config-core/schema.js";
import { resolvePiLensConfig } from "../../../clients/config-resolve.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { effectiveConfig } from "../../../clients/effective-config.js";
import {
	getServerInitOverride,
	getServersForFileWithConfig,
	initLSPConfig,
	isServerDisabled,
	resetLSPConfigStateForTests,
	resetLSPConfigWarnCache,
} from "../../../clients/lsp/config.js";
import { resolveLspConfig } from "../../../clients/lsp/resolved-config.js";
import { setProjectTrustState } from "../../../clients/project-trust.js";
import { wireUserNotifier } from "../../../clients/user-notify.js";
import { useConfigPath } from "../../support/global-config.js";
import { removeTempDirSync } from "../test-utils.js";

const setConfigPath = useConfigPath();
const dirs: string[] = [];
const notices: string[] = [];

beforeEach(() => {
	setProjectTrustState("trusted");
	resetLSPConfigStateForTests();
	resetLSPConfigWarnCache();
	resetDegradationLedger();
	notices.length = 0;
	wireUserNotifier(() => (message) => {
		notices.push(message);
	});
});

afterEach(() => {
	for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});

interface Files {
	readonly global?: unknown;
	readonly project?: unknown;
	readonly nested?: unknown;
	readonly legacy?: unknown;
}

/** Writes the files and initializes the innermost directory, as a session does. */
async function session(files: Files) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-entry-"));
	dirs.push(home);
	const project = path.join(home, "proj");
	const cwd = files.nested === undefined ? project : path.join(project, "sub");
	const globalPath = path.join(home, ".pi-lens", "config.json");
	for (const [file, value] of [
		[globalPath, files.global],
		[path.join(project, ".pi-lens.json"), files.project],
		[path.join(project, "sub", ".pi-lens.json"), files.nested],
		[path.join(project, ".pi-lens", "lsp.json"), files.legacy],
	] as const) {
		if (value === undefined) continue;
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(value));
	}
	fs.mkdirSync(cwd, { recursive: true });
	setConfigPath(globalPath);
	await initLSPConfig(cwd);
	const at = (name: string) => path.join(cwd, name);
	return {
		home,
		cwd,
		custom: () =>
			getServersForFileWithConfig(at("a.zz")).map((server) => server.id),
		override: (id: string) => getServerInitOverride(id, at("a.rs")),
		denied: (id: string) => isServerDisabled(id, at("a.rs")),
		/** The notices of this load, without the deprecation ones. */
		heard: () => notices.filter((notice) => !notice.includes("deprecated")),
		ledger: () => JSON.stringify(getDegradationSummary()),
	};
}

const lsp = (section: unknown) => ({ lsp: section });
const servers = (entries: unknown) => lsp({ servers: entries });
const entry = (extra: Record<string, unknown> = {}) => ({
	command: ["srv", "--stdio"],
	extensions: [".zz"],
	...extra,
});

describe("a command line pi-lens cannot take refuses the entry (#2372)", () => {
	it.each([
		["command: empty array", { command: [] }],
		["command: non-string item", { command: ["srv", 7] }],
		["command: empty program", { command: [""] }],
		["command: empty string", { command: "" }],
		["command: number", { command: 5 }],
		["args: non-string item", { args: ["--port", 8080] }],
		["args: a string", { args: "--stdio" }],
	])("%s starts no server, in a project or a legacy file", async (_n, bad) => {
		for (const files of [
			{ project: servers({ cust: entry(bad) }) },
			{ legacy: { servers: { cust: entry(bad) } } },
		]) {
			resetLSPConfigStateForTests();
			const run = await session(files);
			expect(run.custom()).toEqual([]);
		}
		expect(notices.join("\n")).toContain("/lsp/servers/cust/");
	});

	it("keeps the global server when the project's command is refused", async () => {
		const run = await session({
			global: servers({ cust: entry() }),
			project: servers({ cust: { command: ["x", 1] } }),
		});

		expect(run.custom()).toEqual(["cust"]);
	});

	it("keeps a denial written beside the refused command", async () => {
		const run = await session({
			project: servers({ rust: { enabled: false, command: [] } }),
		});

		expect(run.denied("rust")).toBe(true);
	});

	it("never lifts a global enabled: false with a value it refuses", async () => {
		const run = await session({
			global: servers({ rust: { enabled: false } }),
			project: servers({ rust: { enabled: "yes" } }),
		});

		expect(run.denied("rust")).toBe(true);
	});

	it("gives a built-in no override from a refused command", async () => {
		const run = await session({
			project: lsp({
				serverOverrides: { rust: { command: ["x", 1], env: { A: "1" } } },
			}),
		});

		expect(run.override("rust")).toBeUndefined();
		expect(run.heard()).toHaveLength(1);
	});

	it("drops one bad item from a list that only narrows", async () => {
		const run = await session({
			project: lsp({
				servers: { cust: entry({ extensions: [7, ".zz"] }) },
				disabledServers: ["rust", 5],
			}),
		});

		expect(run.custom()).toEqual(["cust"]);
		expect(run.denied("rust")).toBe(true);
		expect(run.heard()).toHaveLength(2);
	});
});

describe("a setting that does nothing is named (#2372)", () => {
	it.each([
		[
			"an unknown field",
			servers({ cust: entry({ wat: 1 }) }),
			"lsp.servers.cust.wat is not a recognized setting",
		],
		[
			"a routing field on a built-in",
			servers({ rust: { extensions: [".q"] } }),
			"lsp.servers.rust.extensions has no effect on a built-in server",
		],
		[
			"args without a command on a built-in",
			servers({ rust: { args: ["-v"] } }),
			"lsp.servers.rust.args has no effect without lsp.servers.rust.command",
		],
		[
			"a custom server with no extensions",
			servers({ mine: { command: "x" } }),
			"lsp.servers.mine is not a built-in server and lists no extensions",
		],
		[
			"enabled under serverOverrides",
			lsp({ serverOverrides: { rust: { enabled: false } } }),
			"lsp.serverOverrides.rust.enabled is not supported; use lsp.servers.rust.enabled",
		],
		[
			"an unknown override field",
			lsp({ serverOverrides: { rust: { rootMarkers: ["a"] } } }),
			"lsp.serverOverrides.rust.rootMarkers is not a recognized setting",
		],
		[
			"an override of no built-in",
			lsp({ serverOverrides: { cust: { env: { A: "1" } } } }),
			"lsp.serverOverrides.cust names no built-in server",
		],
	])("%s gets one notice", async (_n, project, said) => {
		const run = await session({ project });
		await initLSPConfig(path.join(dirs[0], "proj"));

		expect(run.heard()).toHaveLength(1);
		expect(run.heard()[0]).toContain(said);
	});
});

describe("a setting that lost a collision is named (#2372)", () => {
	it("names the servers spelling that serverOverrides beat", async () => {
		const run = await session({
			project: lsp({
				servers: { rust: { env: { A: "1" } } },
				serverOverrides: { rust: { env: { A: "2" } } },
			}),
		});

		expect(run.heard()).toHaveLength(1);
		expect(run.heard()[0]).toContain(
			"lsp.servers.rust.env is overridden by lsp.serverOverrides.rust.env",
		);
	});

	// Recurrence: the query counted the deny-list records but not these.
	it("counts the ignored settings in effective_config", async () => {
		const run = await session({
			project: servers({ cust: entry({ wat: 1 }) }),
		});

		const view = await effectiveConfig({ cwd: run.cwd, homeDir: run.home });

		expect(view.recordCounts.PILENS_CFG_0004).toBe(1);
	});

	it("names the legacy file that lost", async () => {
		const run = await session({
			project: servers({ cust: entry() }),
			legacy: { servers: { cust: entry({ command: ["other"] }) } },
		});

		expect(run.heard()).toHaveLength(1);
		expect(run.heard()[0]).toContain("lsp.json");
		expect(run.heard()[0]).toContain("lsp.servers.cust.command is overridden");
	});

	// Recurrence: a built-in's args were compared only through a command that
	// already held the winner's.
	it.each([
		["without a command", {}],
		["beside the same command", { command: "ra" }],
	])("names a built-in's legacy args that lost %s", async (_n, command) => {
		const run = await session({
			global: servers({ rust: { command: "ra" } }),
			project: servers({ rust: { args: ["-p"] } }),
			legacy: { servers: { rust: { ...command, args: ["-l"] } } },
		});

		expect(run.override("rust")).toEqual({ command: ["ra", "-p"] });
		expect(run.heard()).toHaveLength(1);
		expect(run.heard()[0]).toContain("lsp.servers.rust.args is overridden");
	});

	it("does not say an unknown override field overrode a real one", async () => {
		const run = await session({
			global: servers({ rust: { command: "ra", args: ["-s"] } }),
			project: lsp({ serverOverrides: { rust: { args: ["-o"] } } }),
		});

		expect(run.override("rust")).toMatchObject({ command: ["ra", "-s"] });
		expect(run.heard()).toHaveLength(1);
		expect(run.heard()[0]).toContain(
			"lsp.serverOverrides.rust.args is not a recognized setting",
		);
	});

	it("says nothing for global then project, or for equal and separate keys", async () => {
		const run = await session({
			global: servers({
				cust: entry(),
				rust: { command: "ra", args: ["-g"], env: { A: "1" } },
			}),
			project: lsp({
				servers: {
					cust: entry({ command: ["other"] }),
					rust: { args: ["-p"] },
				},
				serverOverrides: { rust: { env: { B: "2" } } },
			}),
			legacy: { servers: { cust: { extensions: [".zz"] } } },
		});

		expect(run.heard()).toEqual([]);
	});

	// Both directions: a denial wins from any file, so no `enabled` lost.
	it.each([
		["a legacy false under a project true", true, false],
		["a legacy true under a project false", false, true],
	])("does not call enabled overridden: %s", async (_n, project, legacy) => {
		const run = await session({
			project: servers({ cust: entry({ enabled: project }) }),
			legacy: { servers: { cust: entry({ enabled: legacy }) } },
		});

		expect(run.denied("cust")).toBe(true);
		expect(run.heard()).toEqual([]);
	});

	it("names a field once when several of its keys lost", async () => {
		const run = await session({
			project: lsp({
				servers: { rust: { env: { A: "1", B: "1" } } },
				serverOverrides: { rust: { env: { A: "2", B: "2" } } },
			}),
		});

		const view = await effectiveConfig({ cwd: run.cwd, homeDir: run.home });

		expect(run.heard()).toHaveLength(1);
		expect(view.recordCounts.PILENS_CFG_0005).toBe(1);
	});

	it("joins the merged args to a command another file wrote", async () => {
		const run = await session({
			global: servers({ rust: { command: "ra" } }),
			project: servers({ rust: { args: ["-v"] } }),
		});

		expect(run.override("rust")).toEqual({ command: ["ra", "-v"] });
	});

	it("reports no collision for an override that names no built-in", async () => {
		const run = await session({
			project: lsp({
				servers: { cust: entry({ env: { A: "1" } }) },
				serverOverrides: { cust: { env: { A: "2" } } },
			}),
		});

		expect(run.heard()).toHaveLength(1);
		expect(run.heard()[0]).toContain("names no built-in server");
	});

	it("compares a built-in's command with its args", async () => {
		const run = await session({
			project: lsp({
				servers: { rust: { command: "ra", args: ["-v"] } },
				serverOverrides: { rust: { command: ["ra", "-v"] } },
			}),
		});

		expect(run.override("rust")).toEqual({ command: ["ra", "-v"] });
		expect(run.heard()).toEqual([]);
	});
});

describe("a server that only turns something off is not missing extensions (#2372)", () => {
	it.each([
		["enabled: false alone", { enabled: false }],
		["a refused command beside enabled: false", { enabled: false, command: 5 }],
		["a refused command alone", { command: 5, extensions: [".zz"] }],
		["a refused command beside enabled: true", { enabled: true, command: 5 }],
		["a disabled full entry", { enabled: false, command: "x" }],
	])("says nothing about extensions for %s", async (_n, mine) => {
		const run = await session({ project: servers({ mine }) });

		expect(run.heard().join("\n")).not.toContain("lists no extensions");
	});

	it("names an empty extensions list", async () => {
		const run = await session({
			project: servers({ mine: entry({ extensions: [] }) }),
		});

		expect(run.heard()).toHaveLength(1);
		expect(run.heard()[0]).toContain("lists no extensions");
	});
});

describe("two spellings merge as merge() merges files in order (#2372)", () => {
	// Recurrence: merging the spellings from provenance was wrong three times
	// (#6784 twice, then a scalar in both spellings before an object).
	const SHAPES = [undefined, 1, [2], { a: 3 }, {}] as const;
	const TIERS = ["global", "project", "nested"] as const;

	it("agrees for every shape in both spellings in three files", () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-cells-"));
		dirs.push(home);
		const cwd = path.join(home, "proj", "sub");
		const globalDir = path.join(home, ".pi-lens");
		const globalConfigPath = path.join(globalDir, "config.json");
		const files = {
			global: globalConfigPath,
			project: path.join(home, "proj", ".pi-lens.json"),
			nested: path.join(cwd, ".pi-lens.json"),
		};
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(globalDir, { recursive: true });
		const written = new Map<string, string>();
		const wrong: string[] = [];
		const total = SHAPES.length ** (TIERS.length * 2);

		for (let cell = 0; cell < total; cell++) {
			let rest = cell;
			const next = () => {
				const shape = SHAPES[rest % SHAPES.length];
				rest = Math.floor(rest / SHAPES.length);
				return shape;
			};
			const inOrder: { tier: "global" | "project"; value: ConfigValue }[] = [];
			for (const tier of TIERS) {
				const section: Record<string, unknown> = {};
				for (const spelling of ["servers", "serverOverrides"]) {
					const k = next();
					if (k === undefined) continue;
					const fields = { initializationOptions: { k } };
					section[spelling] = { rust: fields };
					inOrder.push({
						tier: tier === "global" ? "global" : "project",
						value: fields as ConfigValue,
					});
				}
				const text = JSON.stringify({ lsp: section });
				if (written.get(tier) !== text) {
					fs.writeFileSync(files[tier], text);
					written.set(tier, text);
				}
			}

			const got = resolveLspConfig(
				resolvePiLensConfig({
					cwd,
					homeDir: home,
					globalDir,
					globalConfigPath,
				}),
			).serverOverrides?.rust?.initializationOptions;
			const expected = (
				merge(inOrder, { type: "object" }).value as
					| Record<string, unknown>
					| undefined
			)?.initializationOptions;
			if (JSON.stringify(got) !== JSON.stringify(expected))
				wrong.push(`${cell}: ${JSON.stringify(got)}`);
		}

		expect(wrong.slice(0, 5)).toEqual([]);
		expect(wrong).toHaveLength(0);
	}, 120_000);
});

describe("no record quotes a value (#2372)", () => {
	it("keeps env values, arguments and options out of notices and the ledger", async () => {
		const marker = "MARKER-7f3a";
		const run = await session({
			global: lsp({ serverOverrides: { rust: { env: { A: "x" } } } }),
			project: lsp({
				servers: {
					a: entry({ command: ["srv", marker, 1] }),
					b: entry({ args: [marker, 1] }),
					c: entry({ env: marker, initializationOptions: marker }),
					d: entry({ wat: marker, enabled: marker }),
					rust: { env: { A: marker }, extensions: [marker] },
				},
				serverOverrides: {
					rust: { env: { A: `${marker}2` }, enabled: marker },
				},
			}),
			legacy: { servers: { c: entry({ command: [marker] }) } },
		});

		expect(run.heard().length).toBeGreaterThan(5);
		expect(notices.join("\n")).not.toContain(marker);
		expect(run.ledger()).not.toContain(marker);
	});
});
