/**
 * #5830: `effective_config` and the runner's own `run()` answer "would this
 * runner run on this file" from the same policy gate.
 *
 * Recurrence these cells name: `effectiveConfig` decided `selected` from the
 * dispatch plan plus `requiresConfig` alone, so a runner that skips through the
 * linter policy (`not-preferred`, `configured-non-biome-linter`) read
 * `selected` in `lens_config` and `pilens_health` while dispatch skipped it
 * (#5408 aligned only the `requiresConfig` half; oxlint, biome-check-json and
 * ktlint were left).
 *
 * Every double-free: real config files on disk, the real runners' `run()`,
 * the real `effectiveConfig`. A skip returns before any spawn, so no process
 * boundary is faked.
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
import { makeRunnerCtx } from "../support/runner-ctx.js";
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
	readonly kind: string;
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
		makeRunnerCtx(path.join(projectDir, fixture.file), projectDir, {
			kind: fixture.kind,
		} as never) as never,
	);
}

const ESLINT_PROJECT: Fixture = {
	files: { "eslint.config.js": "export default [];\n" },
	file: "a.ts",
	kind: "jsts",
};
const KTFMT_PROJECT: Fixture = {
	files: { "build.gradle.kts": 'plugins { id("com.ktfmt.gradle") }\n' },
	file: "A.kt",
	kind: "kotlin",
};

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
		["oxlint", { files: {}, file: "a.ts", kind: "jsts" }],
		["biome-check-json", { files: {}, file: "a.ts", kind: "jsts" }],
		["ktlint", { files: {}, file: "A.kt", kind: "kotlin" }],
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
});
