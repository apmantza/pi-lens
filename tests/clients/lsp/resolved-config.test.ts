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
	loadLSPConfig,
	registerLSPConfig,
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
		expect(model.servers?.g).toEqual({ command: "g-lsp", bogus: 1 });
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
						rust: {
							command: ["rust-analyzer"],
							covers: ["shellcheck", "unknown-runner"],
						},
					},
				},
			},
		);
		const problems = newLspConfigProblems();
		const model = resolveLspConfig(resolve(), problems);

		expect(model.servers?.rust).toEqual({
			command: ["rust-analyzer"],
			covers: ["shellcheck"],
		});
		expect(problems.refusals).toEqual([
			{ serverId: "rust", declaredCount: 2, keptCount: 1 },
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
		expect([...registry.disabledServerIds]).toEqual(["typos"]);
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
