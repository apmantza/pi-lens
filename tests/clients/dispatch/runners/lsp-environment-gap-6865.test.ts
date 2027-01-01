/**
 * #6865: a tsconfig that extends a missing package hides its cause and turns
 * the fallback default settings' follow-on errors into blockers.
 *
 * Reproduces the reported shape through the real lsp dispatch runner: the
 * project has `node_modules` (other dependencies are installed), its
 * `tsconfig.json` extends `@scope/pkg/tsconfig.base.json`, and that package is
 * not installed. TypeScript reports TS6053 on the config and checks the file
 * with default settings, publishing TS5097 on correct `.ts`-extension imports.
 * A real type error and an undeclared package import sit beside it and must
 * keep blocking after the fix.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import lspRunner from "../../../../clients/dispatch/runners/lsp.js";
import {
	getLSPService,
	resetLSPService,
} from "../../../../clients/lsp/capabilities.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../../clients/degradation-ledger.js";
import {
	clearEnvironmentGapStateForServerStart,
	hasResolvableNodeModules,
	resetEnvironmentGapState,
	TSCONFIG_EXTENDS_GAP_MARKER,
} from "../../../../clients/lsp/environment-gap.js";
import { makeLspServiceDouble } from "../../../support/lsp-service-double.js";
import { installLspService } from "../../../support/lsp-service-seam.js";
import { setupTestEnvironment } from "../../test-utils.js";

type RawDiagnostic = {
	severity: number;
	message: string;
	code: number | string;
	source: string;
	serverId?: string;
	range: {
		start: { line: number; character: number };
		end: { line: number; character: number };
	};
};

function atLine(line: number): RawDiagnostic["range"] {
	return {
		start: { line, character: 0 },
		end: { line, character: 24 },
	};
}

const TSCONFIG_EXTENDS = "@scope/pkg/tsconfig.base.json";

function tsRow(
	code: number,
	message: string,
	line: number,
	serverId = "typescript",
	source = "typescript",
): RawDiagnostic {
	return {
		severity: 1,
		message,
		code,
		source,
		serverId,
		range: atLine(line),
	};
}

let env: { tmpDir: string; cleanup: () => void };
let root: string;
let file: string;
let rows: RawDiagnostic[];

function installService(): void {
	resetLSPService();
	installLspService(
		makeLspServiceDouble({
			supportsLSP: () => true,
			touchFile: async () => ({ diags: rows.map((row) => ({ ...row })) }),
			codeAction: async () => [],
		}),
	);
	getLSPService();
}

async function run(): Promise<
	Awaited<ReturnType<typeof lspRunner.run>> extends infer T
		? T extends undefined
			? never
			: T
		: never
> {
	const result = await lspRunner.run({
		filePath: file,
		cwd: root,
		fileRole: "source",
		pi: { getFlag: () => undefined },
	} as never);
	if (!result) throw new Error("the lsp runner returned no result");
	return result as never;
}

function finding(
	result: Awaited<ReturnType<typeof run>>,
	code: number,
): { severity: string; semantic: string; message: string } | undefined {
	return result.diagnostics.find(
		(item) => item.rule?.endsWith(`:${code}`) === true,
	) as { severity: string; semantic: string; message: string } | undefined;
}

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-env-gap-6865-");
	root = path.join(env.tmpDir, "worktree");
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	// Another dependency is installed, so this is not the no-node_modules gap.
	fs.mkdirSync(path.join(root, "node_modules", "other-pkg"), {
		recursive: true,
	});
	fs.writeFileSync(
		path.join(root, "package.json"),
		JSON.stringify({
			name: "tsconfig-extends-gap",
			dependencies: { "@scope/pkg": "1.0.0", "other-pkg": "1.0.0" },
		}),
	);
	fs.writeFileSync(
		path.join(root, "tsconfig.json"),
		JSON.stringify({
			extends: TSCONFIG_EXTENDS,
			compilerOptions: { noEmit: true },
			include: ["src"],
		}),
	);
	file = path.join(root, "src", "a.ts");
	fs.writeFileSync(file, "export const x = 1;\n".repeat(20));
	resetEnvironmentGapState();
	resetDegradationLedger();
	// The project does have an install: this is the tsconfig gap, not the
	// no-node_modules environment gap.
	expect(hasResolvableNodeModules(root)).toBe(true);
	rows = [
		tsRow(
			5097,
			"An import path can only end with a '.ts' extension when 'allowImportingTsExtensions' is enabled.",
			3,
		),
		tsRow(
			1259,
			"Module 'cjs-dep' can only be default-imported using the 'esModuleInterop' flag",
			4,
		),
		tsRow(
			1343,
			"The 'import.meta' meta-property is only allowed when the '--module' option is 'es2020', 'es2022', 'esnext', 'system', 'node16', 'node18', 'node20', or 'nodenext'.",
			5,
		),
		tsRow(17004, "Cannot use JSX unless the '--jsx' flag is provided.", 6),
		tsRow(
			2732,
			"Cannot find module './data.json'. Consider using '--resolveJsonModule' to import module with '.json' extension.",
			7,
		),
		tsRow(
			2307,
			"Cannot find module 'undeclared-pkg' or its corresponding type declarations.",
			8,
		),
		tsRow(2322, "Type 'string' is not assignable to type 'number'.", 9),
	];
});

afterEach(() => {
	resetLSPService();
	resetEnvironmentGapState();
	env.cleanup();
});

/** Install the package the config extends, as `npm install` would. */
function installExtendedPackage(base = root): void {
	const pkgRoot = path.join(base, "node_modules", "@scope", "pkg");
	fs.mkdirSync(pkgRoot, { recursive: true });
	fs.writeFileSync(
		path.join(pkgRoot, "package.json"),
		JSON.stringify({ name: "@scope/pkg", version: "1.0.0" }),
	);
	fs.writeFileSync(
		path.join(pkgRoot, "tsconfig.base.json"),
		JSON.stringify({
			compilerOptions: {
				allowImportingTsExtensions: true,
				esModuleInterop: true,
				jsx: "preserve",
				module: "esnext",
				resolveJsonModule: true,
			},
		}),
	);
}

describe("a tsconfig extending a missing package (#6865)", () => {
	it("labels follow-on errors as warnings naming config, missing file and remedy, and keeps real errors blocking", async () => {
		installService();
		const result = await run();

		for (const code of [5097, 1259, 1343, 17004, 2732]) {
			const row = finding(result, code);
			expect(row, `TS${code}`).toMatchObject({
				severity: "warning",
				semantic: "warning",
			});
			expect(row?.message).toContain(path.join(root, "tsconfig.json"));
			expect(row?.message).toContain(TSCONFIG_EXTENDS);
			expect(row?.message).toContain("npm install");
		}

		// Fail closed: a real module error and a real type error stay blockers.
		expect(finding(result, 2307)).toMatchObject({
			severity: "error",
			semantic: "blocking",
		});
		expect(finding(result, 2322)).toMatchObject({
			severity: "error",
			semantic: "blocking",
		});
		expect(result.semantic).toBe("blocking");
	});

	it("reports gap-only rows as warnings and names the config, missing file and remedy once", async () => {
		rows = rows.filter((row) => row.code === 5097);
		rows.push({ ...rows[0]!, range: atLine(4) });
		installService();
		const result = await run();

		expect(result.semantic).toBe("warning");
		expect(result.diagnostics).toHaveLength(2);
		for (const row of result.diagnostics) {
			expect(row).toMatchObject({ severity: "warning", semantic: "warning" });
			expect(row.message).toContain(TSCONFIG_EXTENDS_GAP_MARKER);
			expect(row.message).toContain(path.join(root, "tsconfig.json"));
			expect(row.message).toContain(TSCONFIG_EXTENDS);
			expect(row.message).toContain("npm install");
		}

		// The ledger names the cause once per config and missing file, with the
		// remedy; a second run does not add a second naming record.
		const onceRecord = () =>
			getDegradationSummary()
				.filter((group) => group.kind === "lsp-environment-gap-demoted")
				.flatMap((group) => group.latestReasons)
				.filter((entry) => entry.subject.startsWith("tsconfig\0"));
		expect(onceRecord()).toHaveLength(1);
		expect(onceRecord()[0]?.reason).toContain(path.join(root, "tsconfig.json"));
		expect(onceRecord()[0]?.reason).toContain(TSCONFIG_EXTENDS);
		expect(onceRecord()[0]?.reason).toContain("npm install");
		await run();
		expect(onceRecord()).toHaveLength(1);
	});

	it("admits Svelte rows and keeps Vue, Astro and other producers blocking", async () => {
		const cases: Array<[string, string, string]> = [
			["svelte", "ts", "warning"],
			["vue", "ts", "blocking"],
			["astro", "ts", "blocking"],
			["eslint", "typescript", "blocking"],
		];
		for (const [serverId, source, expected] of cases) {
			rows = [
				tsRow(
					5097,
					"An import path can only end with a '.ts' extension when 'allowImportingTsExtensions' is enabled.",
					3,
					serverId,
					source,
				),
			];
			installService();
			const result = await run();
			expect(finding(result, 5097), serverId).toMatchObject({
				semantic: expected,
				severity: expected === "warning" ? "warning" : "error",
			});
		}
	});

	it("keeps the label after the package is installed until the server reloads", async () => {
		rows = rows.filter((row) => row.code === 5097);
		installService();
		const before = await run();
		expect(finding(before, 5097)).toMatchObject({ semantic: "warning" });

		// The package appears, but the running server keeps its old answer.
		installExtendedPackage();
		const stale = await run();
		expect(finding(stale, 5097)).toMatchObject({
			severity: "warning",
			semantic: "warning",
		});
		expect(finding(stale, 5097)?.message).toContain(TSCONFIG_EXTENDS);
		expect(finding(stale, 5097)?.message).toContain(
			"restart the language server",
		);

		// Another server starting at this root does not reload the TS server.
		clearEnvironmentGapStateForServerStart("vue", root);
		const stillStale = await run();
		expect(finding(stillStale, 5097)).toMatchObject({ semantic: "warning" });

		// The tsconfig-reading server starting again/session reset is the
		// reload: the same row from a fresh server is judged on its merits.
		clearEnvironmentGapStateForServerStart("typescript", root);
		const reloaded = await run();
		expect(finding(reloaded, 5097)).toMatchObject({
			severity: "error",
			semantic: "blocking",
		});
		resetEnvironmentGapState();
	});

	it("a Svelte restart does not clear a TypeScript-owned tsconfig gap", async () => {
		rows = rows.filter((row) => row.code === 5097);
		installService();
		const gap = await run();
		expect(finding(gap, 5097)).toMatchObject({ semantic: "warning" });

		// The package appears, then a Svelte client starts at the same root. The
		// remembered gap belongs to TypeScript, so Svelte's start must leave it.
		installExtendedPackage();
		clearEnvironmentGapStateForServerStart("svelte", root);
		const afterSvelte = await run();
		expect(finding(afterSvelte, 5097)).toMatchObject({
			severity: "warning",
			semantic: "warning",
		});
		expect(finding(afterSvelte, 5097)?.message).toContain(
			"restart the language server",
		);

		// The owning TypeScript server starting again is the reload.
		clearEnvironmentGapStateForServerStart("typescript", root);
		const reloaded = await run();
		expect(finding(reloaded, 5097)).toMatchObject({
			severity: "error",
			semantic: "blocking",
		});
	});

	it("clears a shared config outside the app root when its owning server restarts", async () => {
		// The app root has an install but no tsconfig of its own; the governing
		// monorepo tsconfig lives one level above, outside the server root.
		const sharedConfig = path.join(env.tmpDir, "tsconfig.json");
		fs.rmSync(path.join(root, "tsconfig.json"));
		fs.writeFileSync(
			sharedConfig,
			JSON.stringify({
				extends: TSCONFIG_EXTENDS,
				compilerOptions: { noEmit: true },
				include: ["worktree/src"],
			}),
		);
		rows = rows.filter((row) => row.code === 5097);
		installService();
		const gap = await run();
		expect(finding(gap, 5097)).toMatchObject({ semantic: "warning" });
		expect(finding(gap, 5097)?.message).toContain(sharedConfig);
		expect(finding(gap, 5097)?.message).toContain(TSCONFIG_EXTENDS);

		// Install for the tsconfig's own node_modules walk, then restart TypeScript
		// at the app root: its shared config gap must clear even though the config
		// path is not under the app root.
		installExtendedPackage(env.tmpDir);
		clearEnvironmentGapStateForServerStart("typescript", root);
		const reloaded = await run();
		expect(finding(reloaded, 5097)).toMatchObject({
			severity: "error",
			semantic: "blocking",
		});
	});

	it("ignores a nearer jsconfig.json for .ts files", async () => {
		const jsconfig = path.join(root, "src", "jsconfig.json");
		fs.writeFileSync(
			jsconfig,
			JSON.stringify({ compilerOptions: { allowJs: true } }),
		);
		rows = rows.filter((row) => row.code === 5097);
		installService();
		// The ancestor tsconfig gap still governs the .ts file: the nearer valid
		// jsconfig must not mask it.
		const gapped = await run();
		expect(finding(gapped, 5097)).toMatchObject({
			severity: "warning",
			semantic: "warning",
		});
		expect(finding(gapped, 5097)?.message).toContain(
			path.join(root, "tsconfig.json"),
		);
		expect(finding(gapped, 5097)?.message).toContain(TSCONFIG_EXTENDS);

		// Now the tsconfig is valid (its extended package resolves) while the
		// nearer jsconfig has a missing extends target. A .ts file must read only
		// tsconfig.json, so the jsconfig gap must not demote its error.
		installExtendedPackage();
		clearEnvironmentGapStateForServerStart("typescript", root);
		fs.writeFileSync(
			jsconfig,
			JSON.stringify({ extends: "./missing.base.json" }),
		);
		const configured = await run();
		expect(finding(configured, 5097)).toMatchObject({
			severity: "error",
			semantic: "blocking",
		});
	});

	it("follows a nested extends chain and a relative missing config", async () => {
		fs.writeFileSync(
			path.join(root, "tsconfig.base.json"),
			JSON.stringify({ extends: TSCONFIG_EXTENDS }),
		);
		fs.writeFileSync(
			path.join(root, "tsconfig.json"),
			`{
				// JSONC comments and a trailing comma stay readable
				"extends": "./tsconfig.base.json",
				"compilerOptions": { "noEmit": true, },
				"include": ["src"],
			}`,
		);
		rows = rows.filter((row) => row.code === 5097);
		installService();
		const result = await run();
		expect(finding(result, 5097)).toMatchObject({ semantic: "warning" });
		expect(finding(result, 5097)?.message).toContain(
			path.join(root, "tsconfig.base.json"),
		);
		expect(finding(result, 5097)?.message).toContain(TSCONFIG_EXTENDS);

		// Relative missing target: the remedy names the file, not npm.
		fs.writeFileSync(
			path.join(root, "tsconfig.json"),
			JSON.stringify({ extends: "./missing.base.json" }),
		);
		resetEnvironmentGapState();
		installService();
		const relative = await run();
		expect(finding(relative, 5097)).toMatchObject({ semantic: "warning" });
		expect(finding(relative, 5097)?.message).toContain("./missing.base.json");
		expect(finding(relative, 5097)?.message).toContain("restore");
	});

	it("fails closed on a malformed config and when no extended config is missing", async () => {
		fs.writeFileSync(path.join(root, "tsconfig.json"), "{ not json");
		rows = rows.filter((row) => row.code === 5097);
		installService();
		const malformed = await run();
		expect(finding(malformed, 5097)).toMatchObject({
			severity: "error",
			semantic: "blocking",
		});

		installExtendedPackage();
		fs.writeFileSync(
			path.join(root, "tsconfig.json"),
			JSON.stringify({ extends: TSCONFIG_EXTENDS }),
		);
		resetEnvironmentGapState();
		installService();
		const configured = await run();
		expect(finding(configured, 5097)).toMatchObject({
			severity: "error",
			semantic: "blocking",
		});
	});
});
