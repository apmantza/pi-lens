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
			servers({ rsut: { command: "x" } }),
			"lsp.servers.rsut is not a built-in server and lists no extensions",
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

	it("says nothing for global then project, or for equal and separate keys", async () => {
		const run = await session({
			global: servers({ cust: entry(), rust: { env: { A: "1" } } }),
			project: lsp({
				servers: { cust: entry({ command: ["other"] }) },
				serverOverrides: { rust: { env: { B: "2" } } },
			}),
			legacy: { servers: { cust: { extensions: [".zz"] } } },
		});

		expect(run.heard()).toEqual([]);
	});

	// #6784 F1: object, scalar, object in three files merged the farthest
	// object's keys back in.
	const spell = {
		servers: (k: unknown) =>
			servers({ rust: { initializationOptions: { k } } }),
		serverOverrides: (k: unknown) =>
			lsp({ serverOverrides: { rust: { initializationOptions: { k } } } }),
	};
	it.each([
		["servers", "serverOverrides", "servers"],
		["serverOverrides", "servers", "serverOverrides"],
	] as const)(
		"lets the nearest object stand alone: %s, %s, %s",
		async (a, b, c) => {
			const run = await session({
				global: spell[a]({ a: 1 }),
				project: spell[b](5),
				nested: spell[c]({ b: 2 }),
			});

			expect(run.override("rust")).toEqual({
				initializationOptions: { k: { b: 2 } },
			});
		},
	);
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
