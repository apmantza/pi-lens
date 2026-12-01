/**
 * #5830: `effective_config` and the runner's own `run()` answer "would this
 * runner run on this file" from the same policy gate. The gates are the lint
 * policy and the opt-in a runner leaves off by default (`trivy.enabled`,
 * `helm.renderValidation.enabled`).
 *
 * Recurrence these cells name: `effectiveConfig` decided `selected` from the
 * dispatch plan plus `requiresConfig` alone, so a runner that skips through the
 * linter policy (`not-preferred`, `configured-non-biome-linter`) read
 * `selected` in `lens_config` and `pilens_health` while dispatch skipped it
 * (#5408 aligned only the `requiresConfig` half; oxlint, biome-check-json and
 * ktlint were left).
 *
 * The monorepo cells name a second recurrence: each runner resolves the
 * directory its policy asks from the file (oxlint's `packageDir`, biome's and
 * ktlint's `resolveToolCwd`), and the view's predicate must resolve it the
 * same way. Asking at the workspace root instead flips the verdict in a
 * nested package, so the nested cells below red under that drift.
 *
 * Every double-free: real config files on disk, the real runners' `run()`
 * over the production `createDispatchContext` (whose `cwd` is the language
 * root, not the workspace), the real `effectiveConfig`. A skip returns before
 * any spawn, so no process boundary is faked.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	effectiveConfig,
	type EffectiveConfigView,
	isEffectiveFileViewError,
} from "../../clients/effective-config.js";
import { resetLSPConfigStateForTests } from "../../clients/lsp/config.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../clients/project-trust.js";
import { createDispatchContext } from "../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import { resetIgnoredConfigWarnCache } from "../../clients/config-warn.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import { resetProjectLensConfigCache } from "../../clients/project-lens-config.js";
import {
	resetUserNotifier,
	wireUserNotifier,
} from "../../clients/user-notify.js";
import { useConfigPath } from "../support/global-config.js";
import { setupTestEnvironment } from "./test-utils.js";

const setConfigPath = useConfigPath();

beforeEach(() => {
	setProjectTrustState("trusted");
	resetLSPConfigStateForTests();
});
afterEach(() => {
	resetProjectTrust();
});

function write(file: string, content = ""): string {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	return file;
}

interface Fixture {
	/** Project files, relative to the project directory. */
	readonly files: Readonly<Record<string, string>>;
	readonly file: string;
}

async function withProject<T>(
	fixture: Fixture,
	fn: (projectDir: string, view: EffectiveConfigView) => Promise<T>,
): Promise<T> {
	const env = setupTestEnvironment("pi-lens-5830-");
	const previousHome = process.env.PI_LENS_HOME;
	try {
		process.env.PI_LENS_HOME = path.join(env.tmpDir, ".pi-lens");
		setConfigPath(path.join(env.tmpDir, ".pi-lens", "config.json"));
		const projectDir = path.join(env.tmpDir, "proj");
		write(path.join(projectDir, "package.json"), "{}");
		for (const [relative, text] of Object.entries(fixture.files)) {
			write(path.join(projectDir, relative), text);
		}
		write(path.join(projectDir, fixture.file), "x\n");
		const view = await effectiveConfig({
			cwd: projectDir,
			homeDir: env.tmpDir,
			redact: true,
			file: fixture.file,
		});
		return await fn(projectDir, view);
	} finally {
		if (previousHome === undefined) delete process.env.PI_LENS_HOME;
		else process.env.PI_LENS_HOME = previousHome;
		env.cleanup();
	}
}

function toolOf(view: EffectiveConfigView, id: string) {
	const file = view.file;
	if (file === undefined || isEffectiveFileViewError(file)) {
		throw new Error("the fixture's file did not resolve");
	}
	return file.tools.find((entry) => entry.id === id);
}

/** The runner id's module under clients/dispatch/runners. */
const RUNNER_MODULE: Readonly<Record<string, string>> = {
	oxlint: "oxlint",
	"biome-check-json": "biome-check",
	ktlint: "ktlint",
	"trivy-config": "trivy-config",
	"helm-render": "helm-render",
	"golangci-lint": "golangci-lint",
	phpstan: "phpstan",
	detekt: "detekt",
};

async function runnerSkip(
	name: string,
	projectDir: string,
	fixture: Fixture,
): Promise<{ status?: string; skipReason?: string }> {
	const mod = (await import(
		`../../clients/dispatch/runners/${RUNNER_MODULE[name]}.js`
	)) as {
		default: {
			run: (ctx: never) => Promise<{ status?: string; skipReason?: string }>;
		};
	};
	return mod.default.run(
		createDispatchContext(
			path.join(projectDir, fixture.file),
			projectDir,
			{ getFlag: () => undefined } as never,
			new FactStore(),
		) as never,
	);
}

const ESLINT_PROJECT: Fixture = {
	files: { "eslint.config.js": "export default [];\n" },
	file: "a.ts",
};
const KTFMT_PROJECT: Fixture = {
	files: { "build.gradle.kts": 'plugins { id("com.ktfmt.gradle") }\n' },
	file: "A.kt",
};

// Nested layouts: the file sits in a package whose policy differs from the
// workspace root's. Expected verdicts are stated by hand from the lint policy
// (a package-level config decides for that package), never read off run().
const NESTED = "packages/a/src/x.ts";
const PKG = { "packages/a/package.json": "{}" } as const;
const ESLINT = "export default [];\n";
const NESTED_CELLS = [
	{
		name: "root oxlint, package eslint",
		files: {
			".oxlintrc.json": "{}",
			...PKG,
			"packages/a/eslint.config.js": ESLINT,
		},
		file: NESTED,
		runner: "oxlint",
		reason: "not-preferred",
	},
	{
		name: "root eslint, package biome",
		files: {
			"eslint.config.js": ESLINT,
			...PKG,
			"packages/a/biome.json": "{}",
		},
		file: NESTED,
		runner: "biome-check-json",
		reason: undefined,
	},
	{
		name: "root plain, nested ktfmt module",
		files: {
			"settings.gradle.kts": "",
			"mod/build.gradle.kts": 'plugins { id("com.ktfmt.gradle") }\n',
		},
		file: "mod/src/A.kt",
		runner: "ktlint",
		reason: "not-preferred",
	},
] as const satisfies readonly (Fixture & {
	name: string;
	runner: string;
	reason: string | undefined;
})[];

// The runners whose lint-policy skip was only their own `requiresConfig` gate
// (preferred exactly when the config exists). Recurrence: each repeated the
// policy check ahead of `requiresConfig`, so on an unconfigured project `run()`
// named `not-preferred` where the view named `no-project-config`.
describe("a runner that skips for want of its config reports the config, not the policy (#5830)", () => {
	it.each([
		["golangci-lint", "a.go"],
		["phpstan", "a.php"],
		["detekt", "A.kt"],
	] as const)(
		"%s: run() and effective_config name the missing config",
		async (name, file) => {
			const fixture = { files: {}, file };
			await withProject(fixture, async (projectDir, view) => {
				const ran = await runnerSkip(name, projectDir, fixture);
				expect(ran.status).toBe("skipped");
				expect(ran.skipReason).toBe("not-configured");
				expect(toolOf(view, name)?.selected).toBe(false);
				expect(toolOf(view, name)?.reason).toBe("no-project-config");
			});
		},
	);
});

// The opt-in runners (`not-enabled`). Recurrence: `effective_config` read
// `selected` for trivy-config and helm-render on every default project while
// `run()` skipped them as `not-enabled` (#5830, #5836 review F2). The nested
// cell names the second: helm reads its consent at the SESSION's root, never
// at the package the file sits in, so an opt-in a package file carries does
// not authorize the chart (helm-render.ts, Gate 1).
const OPT_IN = {
	trivy: JSON.stringify({ trivy: { enabled: true } }),
	helm: JSON.stringify({ helm: { renderValidation: { enabled: true } } }),
};
const OPT_IN_CELLS = [
	["trivy-config", "trivy"],
	["helm-render", "helm"],
] as const;

describe("an opt-in runner left off is reported by the view as not enabled (#5830)", () => {
	it.each(OPT_IN_CELLS)(
		"%s: run() skips and effective_config reports the same reason",
		async (name) => {
			const fixture = { files: {}, file: "k8s/a.yaml" };
			await withProject(fixture, async (projectDir, view) => {
				const ran = await runnerSkip(name, projectDir, fixture);
				expect(ran.status).toBe("skipped");
				expect(ran.skipReason).toBe("not-enabled");
				expect(toolOf(view, name)?.selected).toBe(false);
				expect(toolOf(view, name)?.reason).toBe("not-enabled");
			});
		},
	);

	it.each(OPT_IN_CELLS)(
		"%s: the project's opt-in keeps it selected, and run() passes the gate",
		async (name, key) => {
			const fixture = {
				files: { ".pi-lens.json": OPT_IN[key] },
				file: "k8s/a.yaml",
			};
			await withProject(fixture, async (projectDir, view) => {
				// Past the gate this file is no manifest and no chart: a bare skip,
				// before any spawn.
				const ran = await runnerSkip(name, projectDir, fixture);
				expect(ran.skipReason).toBeUndefined();
				expect(toolOf(view, name)?.selected).toBe(true);
				expect(toolOf(view, name)?.reason).toBe("selected");
			});
		},
	);

	it("helm-render: an opt-in only a package carries does not enable the chart", async () => {
		const fixture = {
			files: {
				// The yaml language root: dispatch's `cwd` and the runner's own
				// resolved cwd are `packages/a`, the workspace root is not.
				"packages/a/.yamllint": "",
				"packages/a/.pi-lens.json": OPT_IN.helm,
			},
			file: "packages/a/templates/x.yaml",
		};
		await withProject(fixture, async (projectDir, view) => {
			const ran = await runnerSkip("helm-render", projectDir, fixture);
			expect(ran.skipReason).toBe("not-enabled");
			expect(toolOf(view, "helm-render")?.selected).toBe(false);
			expect(toolOf(view, "helm-render")?.reason).toBe("not-enabled");
		});
	});
});

// #5875 F3: the view's policySkip ask must not warn. `isHelmRenderEnabled` and
// trivy's consent read the project config, and a LOUD read reports an unknown
// key and consumes the process-lifetime warn-once latch on a status query,
// against effective-config.ts rule 2. The gate answers must not move: the
// opt-in cells above pin the verdicts through the same predicates.
describe("a status query emits no config notice, and dispatch keeps its own (#5875 F3)", () => {
	const notices: string[] = [];

	beforeEach(() => {
		notices.length = 0;
		wireUserNotifier(() => (message) => {
			notices.push(message);
		});
		resetIgnoredConfigWarnCache();
		resetProjectLensConfigCache();
		resetDegradationLedger();
	});

	afterEach(() => {
		resetUserNotifier();
		resetIgnoredConfigWarnCache();
		resetProjectLensConfigCache();
		resetDegradationLedger();
	});

	// One unknown project key the gate reads must not turn into a user notice.
	// The gates are still asked: both opt-in runners answer `not-enabled` for
	// this file, so a silent-but-unasked view would read as green here.
	const UNKNOWN_KEY: Fixture = {
		files: { ".pi-lens.json": '{"bogusKey":1}' },
		file: "k8s/a.yaml",
	};

	it("effective_config asks the opt-in gates without reporting the project's unknown key", async () => {
		await withProject(UNKNOWN_KEY, async (_projectDir, view) => {
			expect(toolOf(view, "trivy-config")?.reason).toBe("not-enabled");
			expect(toolOf(view, "helm-render")?.reason).toBe("not-enabled");
			expect(notices.filter((message) => message.includes("bogusKey"))).toEqual(
				[],
			);
		});
	});

	it("run()'s dispatch context still reports the unknown key to the user", async () => {
		await withProject(UNKNOWN_KEY, async (projectDir, _view) => {
			await runnerSkip("trivy-config", projectDir, UNKNOWN_KEY);
			const reported = notices.filter((message) =>
				message.includes("bogusKey"),
			);
			expect(reported.length).toBeGreaterThanOrEqual(1);
		});
	});
});

describe("a policy skip is reported by the view as the runner's own (#5830)", () => {
	it.each([
		["oxlint", ESLINT_PROJECT, "not-preferred"],
		["biome-check-json", ESLINT_PROJECT, "configured-non-biome-linter"],
		["ktlint", KTFMT_PROJECT, "not-preferred"],
	] as const)(
		"%s: run() skips and effective_config reports the same reason",
		async (name, fixture, reason) => {
			await withProject(fixture, async (projectDir, view) => {
				const ran = await runnerSkip(name, projectDir, fixture);
				expect(ran.status).toBe("skipped");
				expect(ran.skipReason).toBe(reason);
				const entry = toolOf(view, name);
				expect(entry?.selected).toBe(false);
				expect(entry?.reason).toBe(reason);
			});
		},
	);

	it.each([
		["oxlint", { files: {}, file: "a.ts" }],
		["biome-check-json", { files: {}, file: "a.ts" }],
		["ktlint", { files: {}, file: "A.kt" }],
	] as const)(
		"%s stays selected when the policy prefers it",
		async (name, fixture) => {
			await withProject(fixture, async (_projectDir, view) => {
				expect(toolOf(view, name)?.selected).toBe(true);
				expect(toolOf(view, name)?.reason).toBe("selected");
			});
		},
	);

	it("a runner the policy prefers keeps its place beside a skipped one", async () => {
		await withProject(ESLINT_PROJECT, async (_projectDir, view) => {
			expect(toolOf(view, "eslint")?.selected).toBe(true);
		});
	});

	it.each(NESTED_CELLS.map((cell) => [cell.name, cell] as const))(
		"nested package, %s: the view asks the package dispatch asks",
		async (_name, cell) => {
			await withProject(cell, async (projectDir, view) => {
				const entry = toolOf(view, cell.runner);
				if (cell.reason === undefined) {
					expect(entry?.selected).toBe(true);
					expect(entry?.reason).toBe("selected");
					return;
				}
				const ran = await runnerSkip(cell.runner, projectDir, cell);
				expect(ran.status).toBe("skipped");
				expect(ran.skipReason).toBe(cell.reason);
				expect(entry?.selected).toBe(false);
				expect(entry?.reason).toBe(cell.reason);
			});
		},
	);
});

// An explicit `languages.<id>.lint.tools` choice (#195) and the #5830 policy
// predicates meet in these three runners. Recurrence: #5838 merged #5830's
// shared `*PolicySkip` helpers with #195's selection, and the merge kept the
// helpers but dropped `ctx.configuredLint?.tools` from them, so `run()` and
// `effective_config` answered from the detected config and ignored the
// operator's list. Each cell names the choice and the verdict by hand.
const lintTools = (language: string, tools: readonly string[]) => ({
	".pi-lens.json": JSON.stringify({
		languages: { [language]: { lint: { tools } } },
	}),
});

describe("an explicit lint.tools choice survives the policy predicate (#195, #5830)", () => {
	it.each([
		// The list names the runner a detected config would skip: it must run.
		["oxlint", "typescript", ESLINT_PROJECT, "oxlint"],
		["biome-check-json", "typescript", ESLINT_PROJECT, "biome-check-json"],
		["ktlint", "kotlin", KTFMT_PROJECT, "ktlint"],
	] as const)(
		"%s: a list naming it keeps it selected over the detected config",
		async (name, language, base, listed) => {
			const fixture = {
				...base,
				files: { ...base.files, ...lintTools(language, [listed]) },
			};
			await withProject(fixture, async (_projectDir, view) => {
				expect(toolOf(view, name)?.selected).toBe(true);
				expect(toolOf(view, name)?.reason).toBe("selected");
			});
		},
	);

	it.each([
		// The list leaves the runner out where the detected config would run it:
		// run() must skip with the policy's reason, before any spawn.
		["oxlint", "typescript", "a.ts", ["eslint"], "not-preferred"],
		[
			"biome-check-json",
			"typescript",
			"a.ts",
			["eslint"],
			"configured-non-biome-linter",
		],
		["ktlint", "kotlin", "A.kt", ["detekt"], "not-preferred"],
	] as const)(
		"%s: run() skips when the list leaves it out",
		async (name, language, file, tools, reason) => {
			const fixture = { files: lintTools(language, tools), file };
			await withProject(fixture, async (projectDir, view) => {
				const ran = await runnerSkip(name, projectDir, fixture);
				expect(ran.status).toBe("skipped");
				expect(ran.skipReason).toBe(reason);
				expect(toolOf(view, name)?.selected).toBe(false);
			});
		},
	);
});
