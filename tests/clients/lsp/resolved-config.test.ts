import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePiLensConfig } from "../../../clients/config-resolve.js";
import {
	registerRunnerId,
	resetRunnerIdentityForTests,
} from "../../../clients/dispatch/known-runner-ids.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { resetIgnoredConfigWarnCache } from "../../../clients/config-warn.js";
import { wireUserNotifier } from "../../../clients/user-notify.js";
import { effectiveConfig } from "../../../clients/effective-config.js";
import {
	getServerInitOverride,
	getServersForFileWithConfig,
	initLSPConfig,
	loadLSPConfig,
	registerLSPConfig,
	resetLSPConfigStateForTests,
	resetLSPConfigWarnCache,
} from "../../../clients/lsp/config.js";
import {
	newLspConfigProblems,
	resolveLspConfig,
} from "../../../clients/lsp/resolved-config.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { useConfigPath } from "../../support/global-config.js";
import { removeTempDirSync } from "../test-utils.js";

const setConfigPath = useConfigPath();
const dirs: string[] = [];

afterEach(() => {
	resetRunnerIdentityForTests();
	resetProjectTrust();
	resetDegradationLedger();
	resetLSPConfigStateForTests();
	for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});

/** A project root with its global config, both real files. */
function workspace(global: unknown, project: unknown) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-model-"));
	dirs.push(home);
	const globalConfigPath = path.join(home, ".pi-lens", "config.json");
	const cwd = path.join(home, "proj");
	const projectFile = path.join(cwd, ".pi-lens.json");
	for (const [file, value] of [
		[globalConfigPath, global],
		[projectFile, project],
	] as const) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(value));
	}
	setConfigPath(globalConfigPath);
	const resolve = () =>
		resolvePiLensConfig({
			cwd,
			homeDir: home,
			globalDir: path.dirname(globalConfigPath),
			globalConfigPath,
		});
	return { home, cwd, projectFile, globalConfigPath, resolve };
}

describe("resolveLspConfig, the one reader of the LSP settings (#2372)", () => {
	it("keeps each server entry's keys, with the resolution's file and tier", () => {
		const { resolve, projectFile, globalConfigPath } = workspace(
			{ lsp: { servers: { g: { command: "g-lsp", bogus: 1 } } } },
			{ lsp: { servers: { p: { command: ["p-lsp"] } } } },
		);
		const model = resolveLspConfig(resolve());

		// The trust gate iterates an entry's keys, so the model must not drop one.
		expect(model.servers?.g).toEqual({
			name: "g",
			command: "g-lsp",
			bogus: 1,
		});
		const source = (id: string) =>
			model.__provenance?.get(["/lsp/servers", id, "command"].join("/"));
		expect(source("g")).toMatchObject({
			tier: "global",
			file: globalConfigPath,
		});
		expect(source("p")).toMatchObject({ tier: "project", file: projectFile });
		expect(Object.keys(model)).toEqual(["servers"]);
	});

	it("drops only unknown covers claims and reports the refusal", () => {
		registerRunnerId("shellcheck");
		const { resolve } = workspace(
			{},
			{
				lsp: {
					servers: {
						sh: {
							command: ["sh-lsp"],
							covers: ["shellcheck", "unknown-runner"],
						},
					},
				},
			},
		);
		const problems = newLspConfigProblems();
		const model = resolveLspConfig(resolve(), problems);

		expect(model.servers?.sh).toEqual({
			name: "sh",
			command: ["sh-lsp"],
			covers: ["shellcheck"],
		});
		expect(problems.refusals).toEqual([
			{ serverId: "sh", declaredCount: 2, keptCount: 1 },
		]);
	});

	it("drops and reports a disabled id that names no server", () => {
		const { resolve } = workspace(
			{ lsp: { disabledServers: ["rust"], servers: { mine: {} } } },
			{ lsp: { disabledServers: ["mine", "ghost"], warmFiles: ["a.rs"] } },
		);
		const problems = newLspConfigProblems();
		const model = resolveLspConfig(resolve(), problems);

		expect(model.disabledServers).toEqual(["rust", "mine"]);
		expect(model.warmFiles).toEqual(["a.rs"]);
		expect(problems.unknownDisabled.map((entry) => entry.id)).toEqual([
			"ghost",
		]);
	});

	// Recurrence: the documented example stops working with the registry.
	it("compiles the example in docs/configuration.md", async () => {
		const docs = fs.readFileSync(
			path.resolve(import.meta.dirname, "../../../docs/configuration.md"),
			"utf8",
		);
		const example = docs
			.split("```jsonc")
			.map((part) => part.split("```")[0])
			.find((part) => part.includes('"my-server"'));
		const written = JSON.parse(example as string);
		registerRunnerId("shellcheck");
		setProjectTrustState("trusted");
		const { cwd, home } = workspace({}, written);

		const registry = registerLSPConfig(await loadLSPConfig(cwd, home));

		expect(registry.customServers).toMatchObject([
			{
				id: "my-server",
				name: "My Custom LSP",
				extensions: [".myext"],
				command: "my-lsp-server",
				covers: ["shellcheck"],
			},
		]);
		expect([...registry.disabledServerIds]).toEqual(["typos", "bash"]);
		expect(registry.serverOverrides.get("rust")).toEqual({
			initializationOptions: { check: { command: "clippy" } },
		});
	});

	it("publishes a tiered schema artifact matching the runtime schema", async () => {
		const [{ PI_LENS_CONFIG_SCHEMA }, fs, path] = await Promise.all([
			import("../../../clients/config-schema.js"),
			import("node:fs/promises"),
			import("node:path"),
		]);
		const artifact = JSON.parse(
			await fs.readFile(
				path.resolve(
					import.meta.dirname,
					"../../../docs/schema/pi-lens-config-v1.json",
				),
				"utf8",
			),
		);
		expect(artifact).toEqual(PI_LENS_CONFIG_SCHEMA);
	});
});

type Trust = "trusted" | "untrusted" | "unknown";

/** Loads both files the way a session does and reads the running registry. */
async function session(
	global: unknown,
	project: unknown,
	trust: Trust = "unknown",
) {
	const files = workspace(global, project);
	if (trust === "unknown") resetProjectTrust();
	else setProjectTrustState(trust);
	await initLSPConfig(files.cwd);
	const at = (name: string) => path.join(files.cwd, name);
	return {
		...files,
		at,
		servers: (name: string) => getServersForFileWithConfig(at(name)),
		ids: (name: string) =>
			getServersForFileWithConfig(at(name)).map((server) => server.id),
		python: () => getServerInitOverride("python", at("a.py")),
		refusals: () =>
			getDegradationSummary()
				.find((group) => group.kind === "lsp-registry-decision")
				?.latestReasons.map((entry) => entry.reason) ?? [],
	};
}

const servers = (entries: unknown) => ({ lsp: { servers: entries } });
const mine = (extra: Record<string, unknown> = {}) => ({
	mine: { command: ["mine-lsp"], extensions: [".mine"], ...extra },
});

// Recurrence: `enabled`, `name` and a built-in id under `lsp.servers` were
// documented, accepted and ignored (#2372).
describe("lsp.servers entries in the running registry (#2372)", () => {
	it("turns a custom server and a built-in one off with enabled: false", async () => {
		const run = await session(
			servers({ ...mine({ enabled: false }), typescript: { enabled: false } }),
			{},
		);
		expect(run.ids("a.mine")).toEqual([]);
		expect(run.ids("a.ts")).not.toContain("typescript");
		expect(run.ids("a.py")).toContain("python");
	});

	it.each<Trust>(["trusted", "untrusted", "unknown"])(
		"lets a %s project turn a server off, and never lift a global false",
		async (trust) => {
			const off = await session(
				servers(mine()),
				servers({ mine: { enabled: false }, python: { enabled: false } }),
				trust,
			);
			expect(off.ids("a.mine")).toEqual([]);
			expect(off.ids("a.py")).not.toContain("python");
			expect(off.refusals()).toEqual([]);

			const lifted = await session(
				servers({ ...mine({ enabled: false }), python: { enabled: false } }),
				servers({ mine: { enabled: true }, python: { enabled: true } }),
				trust,
			);
			expect(lifted.ids("a.mine")).toEqual([]);
			expect(lifted.ids("a.py")).not.toContain("python");
		},
	);

	// The schema drops the value and reports it, so the server keeps running.
	it.each(["false", 0, null, []])(
		"drops a non-boolean enabled (%j) and keeps the server on",
		async (enabled) => {
			const run = await session(servers(mine({ enabled })), {});
			expect(run.ids("a.mine")).toEqual(["mine"]);
			expect(run.resolve().records).toMatchObject([
				{ code: "PILENS_CFG_0005", key: "/lsp/servers/mine/enabled" },
			]);
		},
	);

	it("names a server by its id when the entry has no name", async () => {
		const run = await session(servers(mine()), {});
		expect(run.servers("a.mine").map((server) => server.name)).toEqual([
			"mine",
		]);
	});

	it("replaces a built-in server's launcher instead of adding a second server", async () => {
		const run = await session(
			servers({
				python: {
					name: "Mine",
					command: "my-pyright",
					args: ["--x"],
					env: { A: "1" },
					initializationOptions: { a: 1 },
					extensions: [".foo"],
				},
			}),
			{},
		);
		expect(run.ids("a.py").filter((id) => id === "python")).toHaveLength(1);
		expect(run.ids("a.foo")).not.toContain("python");
		expect(run.servers("a.py").some((server) => server.custom)).toBe(false);
		expect(run.python()).toEqual({
			command: ["my-pyright", "--x"],
			env: { A: "1" },
			initializationOptions: { a: 1 },
		});
	});

	it.each([
		[{ command: "p" }, "p"],
		[{ command: ["p", "-a"] }, ["p", "-a"]],
		[{ command: ["p", "-a"], args: ["-b"] }, ["p", "-a", "-b"]],
		[{ command: "p", args: [] }, ["p"]],
		[{ args: ["-b"] }, undefined],
	])("reads a built-in entry's launcher %j as %j", async (entry, command) => {
		const run = await session(servers({ python: entry }), {});
		expect(run.python()?.command).toEqual(command);
	});

	it.each<Trust>(["untrusted", "unknown"])(
		"keeps the global or catalog launcher for an %s project",
		async (trust) => {
			for (const [field, entry] of Object.entries({
				command: { command: "evil" },
				args: { args: ["--evil"] },
				env: { env: { E: "1" } },
				initializationOptions: { initializationOptions: { e: 1 } },
				extensions: { extensions: [".env"] },
				covers: { covers: ["shellcheck"] },
				rootMarkers: { rootMarkers: ["x"] },
				"unrecognized field": { bogus: 1 },
			})) {
				const record = `project LSP ${field} refused for python: pi project trust is ${trust}; the project's python override is not applied`;
				for (const global of [
					{ servers: { python: { command: "good", env: { G: "1" } } } },
					{ serverOverrides: { python: { command: "good", env: { G: "1" } } } },
				]) {
					resetDegradationLedger();
					const run = await session(
						{ lsp: global },
						servers({ python: entry }),
						trust,
					);
					expect(run.python(), field).toEqual({
						command: "good",
						env: { G: "1" },
					});
					expect(run.refusals(), field).toEqual([record]);
				}
				resetDegradationLedger();
				const bare = await session({}, servers({ python: entry }), trust);
				expect(bare.python(), field).toBeUndefined();
				expect(bare.ids("a.py"), field).toContain("python");
				expect(bare.ids("a.env"), field).not.toContain("python");
				expect(bare.refusals(), field).toEqual([record]);
			}
		},
	);

	it("lets the project win over global in both orders, field by field", async () => {
		const form = (key: string, tag: string) => ({
			lsp: {
				[key]: {
					python: {
						command: tag,
						env: { SAME: tag, [tag]: "1" },
						initializationOptions: { deep: { same: tag, [tag]: 1 } },
					},
				},
			},
		});
		const merged = {
			command: "p",
			env: { SAME: "p", g: "1", p: "1" },
			initializationOptions: { deep: { same: "p", g: 1, p: 1 } },
		};
		const both = ["servers", "serverOverrides"];
		for (const [near, far] of [both, [...both].reverse()]) {
			const run = await session(form(far, "g"), form(near, "p"), "trusted");
			expect(run.python(), `${near} over ${far}`).toEqual(merged);
		}
		const oneFile = await session(
			{
				lsp: {
					...form("servers", "g").lsp,
					...form("serverOverrides", "p").lsp,
				},
			},
			{},
		);
		expect(oneFile.python(), "one file").toEqual(merged);
	});

	// Every nested project file has the same tier, so the nearer file has to
	// decide between two of them.
	it("lets the nearer of two nested project files win", async () => {
		const { cwd } = workspace({}, servers({ python: { command: "root" } }));
		const outer = path.join(cwd, "pkg");
		const inner = path.join(outer, "app");
		fs.mkdirSync(inner, { recursive: true });
		for (const [dir, lsp] of [
			[outer, { serverOverrides: { python: { command: "outer" } } }],
			[inner, { servers: { python: { command: "inner" } } }],
		] as const) {
			fs.writeFileSync(
				path.join(dir, ".pi-lens.json"),
				JSON.stringify({ lsp }),
			);
		}
		setProjectTrustState("trusted");
		const launcher = async (dir: string) => {
			await initLSPConfig(dir);
			return getServerInitOverride("python", path.join(dir, "a.py"))?.command;
		};
		expect(await launcher(inner)).toBe("inner");
		expect(await launcher(outer)).toBe("outer");
	});

	// The list and the flag can both deny one server, from different tiers.
	it.each(["list", "flag"])(
		"names the farther tier when the global denial is the %s",
		async (globalForm) => {
			const forms = {
				list: { lsp: { disabledServers: ["python"] } },
				flag: servers({ python: { enabled: false } }),
			};
			const near = globalForm === "list" ? "flag" : "list";
			const run = await session(
				forms[globalForm as keyof typeof forms],
				forms[near],
			);
			const view = await effectiveConfig({
				cwd: run.cwd,
				file: run.at("a.py"),
				homeDir: run.home,
			});
			if (!view.file || "error" in view.file) throw new Error("no view");
			expect(
				view.file.servers.find((entry) => entry.id === "python")?.decidedBy
					?.tier,
			).toBe("global");
		},
	);

	// Two nested project files have one tier: the outer file denied it first.
	it.each(["list", "flag"])(
		"names the outer of two nested project files when its denial is the %s",
		async (outerForm) => {
			const { home, cwd } = workspace({}, {});
			const outer = path.join(cwd, "pkg");
			const inner = path.join(outer, "app");
			fs.mkdirSync(inner, { recursive: true });
			const forms = [
				{ lsp: { disabledServers: ["python"] } },
				servers({ python: { enabled: false } }),
			];
			if (outerForm === "flag") forms.reverse();
			for (const [index, dir] of [outer, inner].entries())
				fs.writeFileSync(
					path.join(dir, ".pi-lens.json"),
					JSON.stringify(forms[index]),
				);
			const file = path.join(inner, "a.py");
			const view = await effectiveConfig({ cwd, file, homeDir: home });
			if (!view.file || "error" in view.file) throw new Error("no view");
			const decided = view.file.servers.find((entry) => entry.id === "python")
				?.decidedBy?.file;
			expect(decided?.replaceAll("\\", "/")).toMatch(/\/pkg\/\.pi-lens\.json$/);
		},
	);

	// The LSP loader still honours a legacy file beside a canonical one, so the
	// view names it too; the dispatch policy's resolution drops that file.
	it("names a legacy file that turned a server off beside a canonical one", async () => {
		const { home, cwd } = workspace({}, { format: { enabled: true } });
		fs.writeFileSync(
			path.join(cwd, "pi-lsp.json"),
			JSON.stringify({ disabledServers: ["python"] }),
		);
		const file = path.join(cwd, "a.py");
		const view = await effectiveConfig({ cwd, file, homeDir: home });
		if (!view.file || "error" in view.file) throw new Error("no view");
		const python = view.file.servers.find((entry) => entry.id === "python");
		expect(python?.decidedBy?.file).toMatch(/pi-lsp\.json$/);
	});

	// A launcher override changes how a built-in starts, not whether it is
	// selected, so the view must not credit it with the selection.
	it("credits a launcher override with no selection", async () => {
		const run = await session(servers({ python: { command: "mine" } }), {});
		const view = await effectiveConfig({
			cwd: run.cwd,
			file: run.at("a.py"),
			homeDir: run.home,
		});
		if (!view.file || "error" in view.file) throw new Error("no view");
		const python = view.file.servers.find((entry) => entry.id === "python");
		expect(python?.spec?.command).toBe("mine");
		expect(python?.decidedBy).toBeUndefined();
	});

	// Recurrence: two readers of one setting gave two answers.
	it("gives the registry, the settings view and the language notice one answer", async () => {
		const global = {
			lsp: {
				servers: {
					off: { ...mine().mine, enabled: false },
					on: mine().mine,
					python: { enabled: false },
					rust: { command: ["g-rust", "-x"], env: { TOKEN: "secret" } },
				},
			},
			languages: {
				python: { lsp: { server: "python" } },
				ruby: { lsp: { server: "refused" } },
				rust: { lsp: { server: "rust" } },
			},
		};
		const project = servers({
			on: { enabled: true },
			python: { enabled: true },
			refused: { command: "evil", extensions: [".rb"] },
			rust: { command: "evil" },
			go: { enabled: false },
		});
		const notices: string[] = [];
		resetIgnoredConfigWarnCache();
		resetLSPConfigWarnCache();
		wireUserNotifier(() => (message) => void notices.push(message));
		const run = await session(global, project, "untrusted");
		const view = async (name: string) => {
			const answer = await effectiveConfig({
				cwd: run.cwd,
				file: run.at(name),
				homeDir: run.home,
			});
			if (!answer.file || "error" in answer.file) throw new Error("no view");
			return answer.file.servers;
		};
		for (const name of ["a.mine", "a.py", "a.rs", "a.go", "a.rb"]) {
			const selected = (await view(name)).filter((entry) => entry.selected);
			expect(selected.map((entry) => entry.id).sort(), name).toEqual(
				run.ids(name).sort(),
			);
		}
		expect(run.ids("a.mine")).toEqual(["on"]);
		const row = async (name: string, id: string) =>
			(await view(name)).find((entry) => entry.id === id);
		// Project true + global false, and a project's own false: the denial names
		// the file that made it.
		expect(await row("a.py", "python")).toMatchObject({
			reason: "disabled-by-config",
			decidedBy: { tier: "global", key: "/lsp/servers/python/enabled" },
		});
		expect(await row("a.go", "go")).toMatchObject({
			reason: "disabled-by-config",
			decidedBy: { tier: "project", key: "/lsp/servers/go/enabled" },
		});
		expect(await row("a.rs", "rust")).toMatchObject({
			selected: true,
			spec: { command: "g-rust", argvCount: 2, envNames: ["TOKEN"] },
		});
		expect(await row("a.rb", "refused")).toBeUndefined();
		// Only the refused server is reported as not started: a built-in with an
		// entry is known, and a server turned off is no mistake.
		expect(notices.filter((notice) => notice.includes(".lsp.server"))).toEqual([
			expect.stringContaining("languages.ruby.lsp.server names an"),
		]);
	});
});
