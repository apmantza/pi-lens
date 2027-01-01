/**
 * #4909: a test file transformed while a built `.js` was missing kept the
 * `.ts` import in `.vitest-cache`, so it mocked one module while the product
 * loaded the other. The resolver must refuse instead of falling back.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createViteServer, createVitest } from "vitest/node";
import { refuseUnbuiltImports } from "../../vitest.config.js";
import { setupTestEnvironment } from "../clients/test-utils.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const PLUGIN = "pi-lens:refuse-unbuilt-import";

describe("an import of a built file that is not there", () => {
	let fixture: ReturnType<typeof setupTestEnvironment>;
	let server: Awaited<ReturnType<typeof createViteServer>>;

	const write = (rel: string, text: string) => {
		const file = path.join(fixture.tmpDir, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	};
	// One importer per case: Vite keeps a transform for the life of a server.
	const transform = async (name: string, specifier: string) => {
		write(`${name}.ts`, `export * from "${specifier}";\n`);
		return server.environments.ssr.transformRequest(`/${name}.ts`);
	};

	beforeAll(async () => {
		fixture = setupTestEnvironment("pi-lens-4909-unbuilt-");
		write("tsconfig.build.json", '{ "exclude": ["tests"] }');
		for (const rel of ["src/a.ts", "tests/helper.ts", ".probe/p.ts"]) {
			write(rel, "export const a = 1;\n");
		}
		server = await createViteServer({
			root: fixture.tmpDir,
			configFile: false,
			logLevel: "silent",
			plugins: [refuseUnbuiltImports(fixture.tmpDir)],
			optimizeDeps: { noDiscovery: true },
			server: { middlewareMode: true, ws: false, watch: null },
		});
	});

	afterAll(async () => {
		await server?.close();
		fixture.cleanup();
	});

	it("fails with the file and the command, then loads the .js once built", async () => {
		await expect(transform("early", "./src/a.js")).rejects.toThrow(
			'src/a.ts has no built .js beside it: run "npm run build".',
		);
		write("src/a.js", "export const a = 1;\n");
		// The failed transform was not kept: the same importer now succeeds.
		const built = await server.environments.ssr.transformRequest("/early.ts");
		expect(built?.deps).toEqual(["/src/a.js"]);
	});

	it.each([
		["an excluded directory", "./tests/helper.js", "/tests/helper.ts"],
		["a dot directory", "./.probe/p.js", "/.probe/p.ts"],
	])("keeps the .ts fallback for %s", async (_label, specifier, resolved) => {
		const out = await transform(`keep${resolved.length}`, specifier);
		expect(out?.deps).toEqual([resolved]);
	});

	it("is in every project of the real config", async () => {
		const vitest = await createVitest({
			root: repoRoot,
			config: path.join(repoRoot, "vitest.config.ts"),
			watch: false,
		});
		try {
			const without = vitest.projects.filter(
				(project) =>
					!project.vite.config.plugins.some((p) => p.name === PLUGIN),
			);
			expect(vitest.projects.length).toBeGreaterThan(1);
			expect(without.map((project) => project.name)).toEqual([]);
		} finally {
			await vitest.close();
		}
	});
});
