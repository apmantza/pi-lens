// flake-shape: in-process-mock — the launcher is the child-process boundary and the record report is the notice sink; the loader, registry compile and spawn closures are real.
/**
 * Golden projections of the three config loaders, per on-disk layout (#2426).
 *
 * #2426 re-hosts `loadLSPConfig`, `loadPiLensGlobalConfig` and
 * `loadPiLensProjectConfig` on the #2425 config core. The acceptance criterion
 * is that their PROJECTED return values stay deep-equal to what the pre-#2426
 * loaders produced, except for a SHORT, ENUMERATED list of deliberate changes.
 *
 * That is enforced here rather than asserted in prose:
 *
 * 1. `tests/fixtures/config-golden/*.json` was captured by running THIS file
 *    against pre-#2426 `clients/` (see `PI_LENS_CAPTURE_CONFIG_GOLDEN` below)
 *    and committed BEFORE the refactor. Those files are a frozen record of the
 *    old behavior and are never regenerated to make a diff go away.
 * 2. `ENUMERATED_DELTAS` below patches the frozen fixture into what #2426
 *    deliberately changes. Every entry names the change and the reason.
 * 3. The comparison is fixture-plus-deltas vs live. An UNENUMERATED difference
 *    fails, which is the point: a silent projection change cannot pass.
 *
 * Re-capture (only meaningful on pre-change code):
 *   PI_LENS_CAPTURE_CONFIG_GOLDEN=1 npx vitest run tests/clients/config-golden-layouts.test.ts
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeTempDirSync } from "./test-utils.js";
import { useConfigPath } from "../support/global-config.js";
import { withEnv } from "../support/with-env.js";
const setConfigPath = useConfigPath();

// Same reason as tests/clients/lsp/config.test.ts: the extension log is an
// ndjson sink, not the terminal. Silenced here so a layout that deliberately
// carries a deprecated location does not spray the test output.
// The registry snapshot below reads what the loader reports and what a
// compiled server would launch: the two process-facing seams.
const reported: Record<string, unknown>[] = [];
vi.mock("../../clients/config-resolve.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/config-resolve.js")>();
	return {
		...actual,
		reportPiLensConfigRecords: (
			records: Parameters<typeof actual.reportPiLensConfigRecords>[0],
		) => {
			reported.push(...records.map((record) => ({ ...record })));
			actual.reportPiLensConfigRecords(records);
		},
	};
});
const launches: unknown[][] = [];
vi.mock("../../clients/lsp/launch.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/lsp/launch.js")>()),
	launchLSP: async (...args: unknown[]) => {
		launches.push(args);
		return {};
	},
}));

vi.mock("../../clients/extension-log.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../clients/extension-log.js")>();
	return { ...actual, logExtension: () => {} };
});

const CAPTURE = process.env.PI_LENS_CAPTURE_CONFIG_GOLDEN === "1";
const FIXTURE_DIR = path.join(
	import.meta.dirname,
	"..",
	"fixtures",
	"config-golden",
);

interface Layout {
	/** Fixture basename. */
	readonly name: string;
	/**
	 * Files to write, relative to the FAKE HOME: `.pi-lens/` is the
	 * machine-global dir and `proj/` the project root.
	 */
	readonly files: Readonly<Record<string, unknown>>;
	/** Directory the loaders are called with, relative to the fake home. */
	readonly startDir: string;
}

const CUSTOM_SERVER = {
	name: "Custom",
	extensions: [".custom"],
	command: "custom-lsp",
	args: ["--stdio"],
	rootMarkers: ["package.json"],
};

const LAYOUTS: readonly Layout[] = [
	{
		name: "lsp-json-only",
		startDir: "proj",
		files: {
			"proj/.pi-lens/lsp.json": {
				servers: { custom: CUSTOM_SERVER },
				serverOverrides: { rust: { initializationOptions: { check: true } } },
				disabledServers: ["typos"],
				warmFiles: ["src/main.rs"],
			},
		},
	},
	{
		name: "canonical-only",
		startDir: "proj",
		files: {
			"proj/.pi-lens.json": {
				ignore: ["dist/**"],
				rules: { "high-complexity": { threshold: 25 } },
				maxProjectFiles: 4000,
				lsp: {
					servers: { custom: CUSTOM_SERVER },
					disabledServers: ["typos"],
				},
			},
		},
	},
	{
		name: "pi-lsp-json",
		startDir: "proj",
		files: {
			"proj/pi-lsp.json": {
				servers: { custom: CUSTOM_SERVER },
				warmFiles: ["src/lib.rs"],
			},
		},
	},
	{
		name: "legacy-undotted-project",
		startDir: "proj",
		files: {
			"proj/pi-lens.json": {
				ignore: ["vendor/**"],
				maxProjectFiles: 1234,
			},
		},
	},
	{
		name: "mixed",
		startDir: "proj",
		files: {
			"proj/.pi-lens/lsp.json": {
				servers: { legacy: { ...CUSTOM_SERVER, name: "FromLspJson" } },
				disabledServers: ["typos"],
			},
			"proj/.pi-lens.json": {
				ignore: ["dist/**"],
				servers: { canonical: { ...CUSTOM_SERVER, name: "FromPiLensJson" } },
				warmFiles: ["src/main.rs"],
			},
		},
	},
	{
		name: "nested-package",
		startDir: "proj/packages/a",
		files: {
			"proj/.pi-lens.json": {
				ignore: ["dist/**"],
				maxProjectFiles: 9000,
				lsp: { disabledServers: ["typos"] },
			},
			"proj/packages/a/.pi-lens.json": {
				ignore: ["fixtures/**"],
				lsp: { warmFiles: ["src/a.ts"] },
			},
		},
	},
	{
		name: "global-and-project",
		startDir: "proj",
		files: {
			".pi-lens/lsp.json": {
				servers: { globalOnly: { ...CUSTOM_SERVER, name: "GlobalOnly" } },
				serverOverrides: { rust: { initializationOptions: { check: true } } },
				disabledServers: ["marksman"],
				warmFiles: ["global.rs"],
			},
			".pi-lens/config.json": {
				ignore: ["*.snap"],
				widget: { visible: false },
				dispatch: { runnerTimeoutFloorMs: 60000 },
				turnSummary: { enabled: true },
			},
			"proj/.pi-lens.json": {
				ignore: ["dist/**"],
				servers: { projectOnly: { ...CUSTOM_SERVER, name: "ProjectOnly" } },
			},
		},
	},
];

/**
 * Deliberate, changelogged projection changes #2426 makes. Keyed by
 * `<layout>.<projection>`; `apply` rewrites the FROZEN value into what the
 * change makes it, so a reviewer reads the transformation rather than a second
 * opaque blob, and anything not named here must still match byte for byte.
 *
 * Every entry corresponds to a line in `.changelog/feat-2426-*.md`.
 */
const ENUMERATED_DELTAS: Readonly<
	Record<
		string,
		{ readonly why: string; readonly apply: (frozen: unknown) => unknown }
	>
> = {
	"canonical-only.lsp": {
		why:
			"The `lsp` NAMESPACE is now the canonical home of LSP settings, so the " +
			"LSP projection is the `lsp` section rather than the whole file. Before, " +
			"`loadLSPConfig` returned every top-level key of `.pi-lens.json` — " +
			"`ignore`, `rules`, `maxProjectFiles` included — as if they were LSP " +
			"config, and the `lsp` section a user wrote did nothing at all.",
		apply: () => ({
			disabledServers: ["typos"],
			servers: { custom: CUSTOM_SERVER },
		}),
	},
	"mixed.lsp": {
		why:
			"Two changes, both #2426 scope. (a) The CANONICAL file wins: " +
			"`.pi-lens.json`'s `servers`/`warmFiles` now outrank the deprecated " +
			"`.pi-lens/lsp.json`, which previously won outright by being first in " +
			"the candidate list — a migration the user could never complete. (b) " +
			"Objects merge FIELD-WISE across sources (#2415), so `servers` carries " +
			"both entries instead of one file's map replacing the other's.",
		apply: () => ({
			disabledServers: ["typos"],
			servers: {
				canonical: { ...CUSTOM_SERVER, name: "FromPiLensJson" },
				legacy: { ...CUSTOM_SERVER, name: "FromLspJson" },
			},
			warmFiles: ["src/main.rs"],
		}),
	},
	"nested-package.lsp": {
		why:
			"Nested project configs LAYER (nearest wins per field) instead of the " +
			"nearest one winning wholesale, matching what `.pi-lens.json`'s `ignore` " +
			"has done since #783. The root's `lsp.disabledServers` now survives " +
			"beside the package's `lsp.warmFiles`; before, the package config " +
			"replaced the root config entirely — and, as in `canonical-only`, the " +
			"whole file was returned instead of its `lsp` section.",
		apply: () => ({
			disabledServers: ["typos"],
			warmFiles: ["src/a.ts"],
		}),
	},
	"nested-package.project": {
		why:
			"#5291: the project loader now reads through the layered seam, so a " +
			"session in `packages/a` keeps the root's `maxProjectFiles` and the " +
			"root's `lsp.disabledServers` (inside `raw`) unless the package sets " +
			"them; before, the package file won every field as a whole. This is " +
			"the same field-wise layering the `lsp` projection of this layout " +
			"already records. `ignore` is the package file's list (#5880 r1: the " +
			"merged union had no consumer; the matcher matches through " +
			"`ignoreScopes`, one entry per file, outermost first).",
		apply: (frozen) => {
			const project = frozen as Record<string, unknown>;
			const raw = project.raw as Record<string, unknown>;
			const lsp = raw.lsp as Record<string, unknown>;
			return {
				...project,
				ignore: ["fixtures/**"],
				maxProjectFiles: 9000,
				raw: {
					...raw,
					ignore: ["fixtures/**"],
					maxProjectFiles: 9000,
					lsp: { ...lsp, disabledServers: ["typos"] },
				},
			};
		},
	},
	"global-and-project.lsp": {
		why:
			"Same `lsp`-section projection: `.pi-lens.json`'s `ignore` is a project " +
			"config key and no longer leaks into `ResolvedLspConfig`. Everything else in " +
			"this layout — the field-wise `servers` merge across global and " +
			"project, `serverOverrides`, `disabledServers`, `warmFiles` — is " +
			"unchanged, which is the point of keeping the layout in the set.",
		apply: (frozen) => {
			const { ignore: _ignore, ...rest } = frozen as Record<string, unknown>;
			return rest;
		},
	},
};

const tempRoots: string[] = [];

function scrub(value: unknown, home: string): unknown {
	if (typeof value === "string") {
		const posix = value.replace(/\\/g, "/");
		const homePosix = home.replace(/\\/g, "/");
		return posix.startsWith(homePosix)
			? `<HOME>${posix.slice(homePosix.length)}`
			: posix;
	}
	if (Array.isArray(value)) return value.map((entry) => scrub(entry, home));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			const child = (value as Record<string, unknown>)[key];
			// An explicitly-`undefined` property is dropped rather than mapped to
			// `null`, because that is what the comparison below means by it:
			// `toEqual` does not distinguish `{ a: undefined }` from `{}`. Writing
			// `null` into the fixture instead would freeze an artifact of the OLD
			// loaders' `{ ...global, ...project }` spread (which materializes an
			// `undefined` `disabledServers`/`warmFiles` key) as if it were part of
			// the contract, and every projection that stops materializing it would
			// read as a behavior change when nothing a caller can observe moved.
			if (child === undefined) continue;
			out[key] = scrub(child, home);
		}
		return out;
	}
	return value;
}

async function captureLayout(layout: Layout): Promise<unknown> {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-golden-"));
	tempRoots.push(home);
	for (const [relative, content] of Object.entries(layout.files)) {
		const target = path.join(home, relative);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, JSON.stringify(content, null, 2));
	}
	const startDir = path.join(home, layout.startDir);
	fs.mkdirSync(startDir, { recursive: true });

	const previousHome = process.env.PI_LENS_HOME;
	process.env.PI_LENS_HOME = path.join(home, ".pi-lens");
	setConfigPath(path.join(home, ".pi-lens", "config.json"));

	const { loadLSPConfig, resetLSPConfigWarnCache } =
		await import("../../clients/lsp/config.js");
	const { loadPiLensGlobalConfig, resetGlobalConfigWarnCache } =
		await import("../../clients/lens-config.js");
	const { loadPiLensProjectConfig, resetProjectLensConfigCache } =
		await import("../../clients/project-lens-config.js");
	resetLSPConfigWarnCache();
	resetGlobalConfigWarnCache();
	resetProjectLensConfigCache();

	try {
		// `ignoreScopes` is the matcher's per-file view of `ignore` (#5871), not a
		// field of the frozen projection: `ignore` here is the merged list.
		const { ignoreScopes: _ignoreScopes, ...project } =
			loadPiLensProjectConfig(startDir);
		return scrub(
			{
				lsp: await loadLSPConfig(startDir),
				global: loadPiLensGlobalConfig() ?? null,
				project,
			},
			home,
		);
	} finally {
		if (previousHome === undefined) delete process.env.PI_LENS_HOME;
		else process.env.PI_LENS_HOME = previousHome;
	}
}

function fixturePath(name: string): string {
	return path.join(FIXTURE_DIR, `${name}.json`);
}

function withDeltas(name: string, frozen: Record<string, unknown>): unknown {
	const out: Record<string, unknown> = { ...frozen };
	for (const projection of Object.keys(out)) {
		const delta = ENUMERATED_DELTAS[`${name}.${projection}`];
		if (delta) out[projection] = delta.apply(out[projection]);
	}
	return out;
}

afterEach(() => {
	for (const dir of tempRoots.splice(0)) removeTempDirSync(dir);
});

describe("config loader golden projections (#2426)", () => {
	for (const layout of LAYOUTS) {
		it(`projects ${layout.name} as its frozen pre-#2426 fixture`, async () => {
			const actual = await captureLayout(layout);
			if (CAPTURE) {
				// Capture mode writes the frozen record instead of comparing to it.
				// It still ASSERTS rather than returning early — a capture run that
				// silently produced nothing would be indistinguishable from a passing
				// one, which is the vacuous-skip shape #2089 exists to forbid.
				fs.mkdirSync(FIXTURE_DIR, { recursive: true });
				fs.writeFileSync(
					fixturePath(layout.name),
					`${JSON.stringify(actual, null, "\t")}\n`,
				);
				expect(fs.existsSync(fixturePath(layout.name))).toBe(true);
			} else {
				const frozen = JSON.parse(
					fs.readFileSync(fixturePath(layout.name), "utf-8"),
				) as Record<string, unknown>;
				expect(actual).toEqual(withDeltas(layout.name, frozen));
			}
		});
	}
});

/**
 * #2372 slice 2: the settings reader moved from `clients/lsp/config.ts` into
 * `resolved-config.ts` with no behaviour change. The fixture was captured on
 * the pre-move code (c174c7c95) with
 * `PI_LENS_CAPTURE_REGISTRY_SNAPSHOT=1`; it holds what the compiled registry
 * admits, launches, refuses and records, per layout and pi trust answer.
 *
 * Recurrence: a move that drops a trust refusal, a record's file or tier, or a
 * launch input.
 */
const at = (global: unknown, project: unknown): Layout["files"] => ({
	".pi-lens/config.json": { lsp: global },
	"proj/.pi-lens.json": { lsp: project },
});
const BASE = {
	servers: {
		g: {
			name: "G",
			extensions: [".g"],
			command: "g-lsp",
			env: { G: "1" },
			initializationOptions: { a: 1 },
		},
	},
	serverOverrides: {
		rust: { command: "g-rust", env: { R: "g" } },
		go: { initializationOptions: { g: true } },
	},
	disabledServers: ["typos"],
};
const P = { name: "P", extensions: [".p"], command: "p-lsp" };
const TRUST_ROWS: Readonly<Record<string, unknown>> = {
	"global-only": {},
	"new-server": { servers: { p: P } },
	name: { servers: { g: { name: "Renamed" } } },
	command: { servers: { g: { command: "evil" } } },
	"command-array": { servers: { p: { ...P, command: ["p-lsp", "-x"] } } },
	"command-bad": { servers: { p: { ...P, command: ["p-lsp", 1] } } },
	args: { servers: { g: { args: ["-evil", 2] } } },
	env: { servers: { g: { env: { E: "1", N: 4 } } } },
	init: { servers: { g: { initializationOptions: { b: 2 } } } },
	rootMarkers: { servers: { g: { rootMarkers: ["x"] } } },
	extensions: { servers: { g: { extensions: [".env"] } } },
	covers: { servers: { g: { covers: ["shellcheck", "nope"] } } },
	enabled: { servers: { g: { enabled: false } } },
	role: { servers: { g: { role: "auxiliary" } } },
	"unknown-key": { servers: { g: { bogus: 1 } } },
	"no-extensions": { servers: { p: { command: "p-lsp" } } },
	"no-name": { servers: { p: { extensions: [".p"], command: "p-lsp" } } },
	"builtin-entry": { servers: { python: { ...P, extensions: [".py"] } } },
	"builtin-disabled-entry": { servers: { typescript: { enabled: false } } },
	"override-command": { serverOverrides: { rust: { command: "p-rust" } } },
	"override-env": { serverOverrides: { rust: { env: { R: "p" } } } },
	"override-init": {
		serverOverrides: { go: { initializationOptions: { p: true } } },
	},
	"override-unknown-key": { serverOverrides: { go: { bogus: 1 } } },
	disabled: { disabledServers: ["rust", "g", "ghost"] },
	"disabled-empty": { disabledServers: [] },
	"warm-files": { warmFiles: ["a.rs"] },
	"language-builtin": { servers: { p: P } },
};
const SNAPSHOT_LAYOUTS: readonly Layout[] = [
	...LAYOUTS,
	...Object.entries(TRUST_ROWS).map(([name, project]) => ({
		name,
		startDir: "proj",
		files: at(BASE, project),
	})),
	{
		name: "language-policy",
		startDir: "proj",
		files: {
			".pi-lens/config.json": { lsp: BASE },
			"proj/.pi-lens.json": {
				languages: {
					python: { lsp: { server: "ghost" } },
					rust: { lsp: { server: "p" } },
					go: { lsp: { server: "g" } },
				},
				lsp: { servers: { p: { command: "p-lsp" } } },
			},
		},
	},
];

async function compileLayout(
	layout: Layout,
	trustState: "trusted" | "untrusted" | "unknown",
): Promise<unknown> {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-registry-"));
	tempRoots.push(home);
	for (const [relative, content] of Object.entries(layout.files)) {
		const target = path.join(home, relative);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, JSON.stringify(content));
	}
	const startDir = path.join(home, layout.startDir);
	fs.mkdirSync(startDir, { recursive: true });
	// The layouts set G, R and E. An inherited equal value would drop out of the
	// launched environment below.
	const restoreEnv = withEnv({
		PI_LENS_HOME: path.join(home, ".pi-lens"),
		G: undefined,
		R: undefined,
		E: undefined,
	});
	setConfigPath(path.join(home, ".pi-lens", "config.json"));

	const config = await import("../../clients/lsp/config.js");
	const trust = await import("../../clients/project-trust.js");
	const ledger = await import("../../clients/degradation-ledger.js");
	const { getServerById } = await import("../../clients/lsp/server.js");
	const runners = await import("../../clients/dispatch/known-runner-ids.js");
	try {
		config.resetLSPConfigWarnCache();
		ledger.resetDegradationLedger();
		runners.resetRunnerIdentityForTests();
		runners.registerRunnerId("shellcheck");
		trust.setProjectTrustState(trustState);
		reported.length = 0;
		const loaded = await config.loadLSPConfig(startDir, home);
		const registry = config.registerLSPConfig(loaded);
		const launched = async (server: (typeof registry.customServers)[0]) => {
			launches.length = 0;
			let initialization: unknown;
			let error: string | undefined;
			try {
				initialization = (await server.spawn(startDir))?.initialization;
			} catch (cause) {
				error = String(cause);
			}
			return {
				id: server.id,
				name: server.name,
				custom: server.custom,
				command: server.command,
				extensions: server.extensions,
				rootMarkers: server.rootMarkers,
				covers: server.covers,
				role: server.role,
				trustAllowed: server.trustAllowed,
				initialization,
				error,
				launches: launches.map(([program, argv, options]) => ({
					program,
					argv,
					env: Object.fromEntries(
						Object.entries(
							(options as { env: Record<string, unknown> }).env,
						).filter(([key, value]) => process.env[key] !== value),
					),
				})),
			};
		};
		const servers: unknown[] = [];
		for (const server of registry.customServers) {
			servers.push(await launched(server));
		}
		for (const server of registry.registeredServers) {
			if (server !== getServerById(server.id)) {
				servers.push(await launched(server));
			}
		}
		return scrub(
			{
				config: loaded,
				servers,
				disabled: [...registry.disabledServerIds].sort(),
				overrides: Object.fromEntries(registry.serverOverrides),
				languages: Object.fromEntries(registry.languages?.entries ?? []),
				refusals: ledger
					.getDegradationSummary()
					.filter((group) => group.kind.startsWith("lsp-")),
				records: reported,
			},
			home,
		);
	} finally {
		trust.resetProjectTrust();
		runners.resetRunnerIdentityForTests();
		restoreEnv();
	}
}

describe("compiled LSP registry snapshot (#2372)", () => {
	it("admits, launches, refuses and records as before the one-reader move", async () => {
		const actual: Record<string, unknown> = {};
		for (const layout of SNAPSHOT_LAYOUTS) {
			for (const trust of ["trusted", "untrusted", "unknown"] as const) {
				actual[[layout.name, trust].join("/")] = await compileLayout(
					layout,
					trust,
				);
			}
		}
		// One line per case, so a diff names the case. Timestamps are the one
		// field that differs between two identical runs.
		const stable = (part: unknown) =>
			JSON.stringify(part, (key, child) =>
				/(?:At|^ts|^timestamp)$/.test(key) ? undefined : child,
			);
		const rows = Object.entries(actual).map(
			([name, value]) => stable(name) + ":" + stable(value),
		);
		const text = ["{", rows.join(",\n"), "}", ""].join("\n");
		const fixture = path.join(FIXTURE_DIR, "registry-snapshot.json");
		if (process.env.PI_LENS_CAPTURE_REGISTRY_SNAPSHOT === "1") {
			fs.writeFileSync(fixture, text);
		}
		expect(text).toBe(fs.readFileSync(fixture, "utf-8").replace(/\r\n/g, "\n"));
	});
});
