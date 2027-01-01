// flake-shape: in-process-mock — #5410: installing is a network boundary; the stub hands the repo's real biome to the real client, and refuses for the offline case.
/**
 * #5410: with no installed biome, the autofix ran `npx @biomejs/biome` in
 * pi-lens's own tools folder, where no project `biome.json` is found: a file
 * the project excludes was rewritten and a rule it turned off was applied.
 *
 * Recurrence this pins: a tool that reads its config from the working folder
 * started in a neutral one. The real biome binary reads the real config; only
 * the installer (network) and `npx` (registry) are stood in for, and the stub
 * `npx` does what npx does: run the package's binary in the caller's folder.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTestEnvironment } from "./test-utils.js";

const install = vi.hoisted(() => ({
	path: undefined as string | undefined,
	calls: 0,
}));

vi.mock("../../clients/installer/index.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../clients/installer/index.js")
	>()),
	ensureTool: vi.fn(async () => {
		install.calls++;
		return install.path;
	}),
}));

const BIOME = fileURLToPath(
	new URL("../../node_modules/@biomejs/biome/bin/biome", import.meta.url),
);
const SOURCE = "let x = 1;\nexport const y = x;\n";

describe.skipIf(process.platform === "win32")(
	"biome autofix without an installed biome reads the project config",
	() => {
		let env: ReturnType<typeof setupTestEnvironment>;
		let home: ReturnType<typeof setupTestEnvironment>;
		let file: string;

		beforeEach(async () => {
			vi.resetModules();
			env = setupTestEnvironment("pi-lens-biome-npx-");
			// Outside the project: biome walks up from the neutral folder too.
			home = setupTestEnvironment("pi-lens-biome-npx-home-");
			const bin = path.join(env.tmpDir, "path-bin");
			fs.mkdirSync(bin);
			fs.writeFileSync(
				path.join(bin, "npx"),
				`#!/bin/sh\nshift\nexec "${process.execPath}" "${BIOME}" "$@"\n`,
				{ mode: 0o755 },
			);
			// biome's launcher asks `env` for node, which CI keeps outside /usr/bin.
			fs.symlinkSync(process.execPath, path.join(bin, "node"));
			vi.stubEnv("PATH", `${bin}${path.delimiter}/usr/bin:/bin`);
			vi.stubEnv("PI_LENS_HOME", home.tmpDir);
			file = path.join(env.tmpDir, "f.ts");
			fs.writeFileSync(file, SOURCE);
			install.path = BIOME;
			install.calls = 0;
		});

		afterEach(() => {
			vi.unstubAllEnvs();
			vi.restoreAllMocks();
			env.cleanup();
			home.cleanup();
		});

		async function fix(biomeJson: Record<string, unknown>) {
			fs.writeFileSync(
				path.join(env.tmpDir, "biome.json"),
				JSON.stringify(biomeJson),
			);
			const { BiomeClient } = await import("../../clients/biome-client.js");
			return new BiomeClient().fixFileAsync(file, env.tmpDir);
		}

		it("leaves a file the project's biome.json excludes", async () => {
			const result = await fix({ files: { includes: ["**", "!f.ts"] } });
			expect(result).toMatchObject({ changed: false, failed: undefined });
			expect(fs.readFileSync(file, "utf-8")).toBe(SOURCE);
		});

		it("does not apply a rule the project turned off", async () => {
			const result = await fix({
				linter: { rules: { style: { useConst: "off" } } },
			});
			expect(result).toEqual({ changed: false, fixed: 0, failed: undefined });
			expect(fs.readFileSync(file, "utf-8")).toBe(SOURCE);
		});

		it("applies the fix when the config allows it", async () => {
			const result = await fix({});
			expect(result.changed).toBe(true);
			expect(fs.readFileSync(file, "utf-8")).toContain("const x = 1;");
		});

		// The availability answer is for the process folder; a file in a root
		// without that install still runs the managed binary.
		it("fixes a file whose root lacks the biome the process folder has", async () => {
			const other = path.join(home.tmpDir, "other");
			const shim = path.join(other, "node_modules", ".bin", "biome");
			fs.mkdirSync(path.dirname(shim), { recursive: true });
			fs.writeFileSync(
				shim,
				`#!/bin/sh\nexec "${process.execPath}" "${BIOME}" "$@"\n`,
				{
					mode: 0o755,
				},
			);
			vi.spyOn(process, "cwd").mockReturnValue(other);
			// Only a trusted project's own shim answers for the process folder.
			const trust = await import("../../clients/project-trust.js");
			trust.setProjectTrustState("trusted");
			const result = await fix({});
			expect(result).toEqual({ changed: true, fixed: 1, failed: undefined });
		});

		it("says biome is unavailable, and runs nothing, when it cannot be installed", async () => {
			install.path = undefined;
			const result = await fix({});
			expect(result).toMatchObject({
				changed: false,
				error: "Biome not available",
			});
			expect(fs.readFileSync(file, "utf-8")).toBe(SOURCE);
		});

		// Biome installed only in a subpackage, installs off: the process folder
		// has none, and that answer must not decide for the subpackage's file.
		async function autofixSubpackage(root: string, withShim: boolean) {
			const pkg = path.join(root, "pkg");
			fs.mkdirSync(pkg, { recursive: true });
			// Declared and locked, as the autofix agreement asks.
			fs.writeFileSync(
				path.join(pkg, "package.json"),
				'{ "devDependencies": { "@biomejs/biome": "2.0.0" } }\n',
			);
			fs.writeFileSync(
				path.join(pkg, "package-lock.json"),
				'{ "lockfileVersion": 3, "packages": { "node_modules/@biomejs/biome": { "version": "2.0.0" } } }\n',
			);
			fs.writeFileSync(path.join(pkg, "biome.json"), "{}\n");
			const target = path.join(pkg, "f.ts");
			fs.writeFileSync(target, SOURCE);
			if (withShim) {
				const shim = path.join(pkg, "node_modules", ".bin", "biome");
				fs.mkdirSync(path.dirname(shim), { recursive: true });
				fs.writeFileSync(
					shim,
					`#!/bin/sh\nexec "${process.execPath}" "${BIOME}" "$@"\n`,
					{ mode: 0o755 },
				);
			}
			// Installs off and nothing discoverable. The real installer would find
			// this repository's own dev-dependency biome.
			install.path = undefined;
			vi.spyOn(process, "cwd").mockReturnValue(root);
			const trust = await import("../../clients/project-trust.js");
			trust.setProjectTrustState("trusted");
			const { runAutofix } = await import("../../clients/pipeline.js");
			const { BiomeClient } = await import("../../clients/biome-client.js");
			const biomeClient = new BiomeClient();
			const acquire = vi.fn(async () => {});
			const run = () =>
				runAutofix(
					target,
					pkg,
					() => false,
					() => {},
					{
						biomeClient,
						ruffClient: {} as never,
						fixedThisTurn: new Set(),
					},
					undefined,
					{ acquire, enter: async () => {}, release: () => {} },
				);
			return { target, run, acquire };
		}

		it("fixes a subpackage's file with its own biome when installs are off", async () => {
			const { target, run } = await autofixSubpackage(env.tmpDir, true);
			const result = await run();
			expect(result.autofixTools).toContain("biome:1");
			expect(fs.readFileSync(target, "utf-8")).toContain("const x = 1;");
		});

		it("asks the installer once for a project with no biome, not on every edit", async () => {
			const { target, run, acquire } = await autofixSubpackage(
				env.tmpDir,
				false,
			);
			await run();
			await run();
			await run();
			expect(install.calls).toBe(1);
			// With nothing to run, pi's edits are never held back.
			expect(acquire).not.toHaveBeenCalled();
			expect(fs.readFileSync(target, "utf-8")).toBe(SOURCE);
		});
	},
);
