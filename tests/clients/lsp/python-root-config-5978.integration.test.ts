// real-home: read-only path probe for the maintainer's managed pyright (`~/.pi-lens/tools/node_modules/.bin/pyright-langserver`); the pinned home has no managed tools tree, so without the real home this suite skips on the one host that has pyright.
// flake-shape: real-process-spawn — whether pyright read the repo's config and its venv exists only in a real pyright-langserver child behind the real LSPService; only its own diagnostics show it.
/**
 * #5978: a nested `requirements.txt` rooted pyright below the project's
 * `pyrightconfig.json`, so the config's venv and settings were ignored.
 *
 * Recurrence this prevents: the Altinity/clickhouse-grafana layout. The repo
 * root holds `pyrightconfig.json` (`venvPath: "."`, `venv: ".venv"`, a report
 * override) and the venv with the project's packages; `tests/testflows/` has a
 * `requirements.txt`. `PythonServer.root` answered `tests/testflows`, pyright
 * logged "No include entries specified" and never loaded the config, pi-lens
 * found no `.venv` at that root and sent no `pythonPath`, and pyright fell back
 * to the host `python3`: every import of an installed package was unresolved,
 * while the CLI (which walks up from its cwd) reported none.
 *
 * Production chain: the real `LSPService.touchFile`, `PythonServer.root`,
 * `PythonServer.spawn` and a real `pyright-langserver` on PATH, over a real
 * `python3 -m venv` holding one package. Case one reads the import verdict;
 * case two reads a report override from the same config, which only a loaded
 * config can apply (so the venv cannot be the only thing that moved); case
 * three is the control that the server answers and flags an import that
 * resolves nowhere, so an empty verdict above is not a silent server.
 *
 * Skipped, with a named reason, where no `pyright-langserver` or `python3`
 * exists: `PI_LENS_TEST_PYRIGHT_BIN`, then PATH, then
 * `~/.pi-lens/tools/node_modules/.bin` through `REAL_HOME` (read-only).
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initLSPConfig } from "../../../clients/lsp/config.js";
import { getLSPService } from "../../../clients/lsp/capabilities.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { REAL_HOME } from "../../support/vitest-setup.js";
import { withEnv } from "../../support/with-env.js";
import {
	cleanupTestEnvironmentsDrained,
	setupTestEnvironment,
} from "../test-utils.js";

const PREFIX = "pi-lens-5978-py-root-";
const env = setupTestEnvironment(PREFIX, { rootMarker: false });

function executableOnPath(name: string): string | undefined {
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, name);
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			return candidate;
		} catch {
			// not here
		}
	}
	return undefined;
}

function findPyright(): string | undefined {
	const override = process.env.PI_LENS_TEST_PYRIGHT_BIN;
	if (override) return fs.existsSync(override) ? override : undefined;
	const managed = path.join(
		REAL_HOME,
		".pi-lens",
		"tools",
		"node_modules",
		".bin",
		"pyright-langserver",
	);
	return (
		executableOnPath("pyright-langserver") ??
		(fs.existsSync(managed) ? managed : undefined)
	);
}

const PYRIGHT = findPyright();
const PYTHON3 =
	process.platform === "win32" ? undefined : executableOnPath("python3");
const CAN_RUN = PYRIGHT !== undefined && PYTHON3 !== undefined;

const PACKAGE = "pilens_fixture_pkg";
// An edit touch reads the wait below as a ceiling over pyright's own 1.5 s budget,
// which a loaded host outlasts; an explicit query waits it out (#3801).
const COLLECT = {
	explicitQuery: true,
	diagnostics: "document",
	collectDiagnostics: true,
	clientScope: "primary",
	maxClientWaitMs: 30_000,
	maxDiagnosticsWaitMs: 30_000,
	source: "5978-test",
} as const;

let restoreEnv: () => void = () => {};

beforeAll(() => {
	// The project's `.venv` is a project-sourced interpreter: it needs pi's trust
	// answer (#4268), the same gate production applies.
	setProjectTrustState("trusted");
});

afterAll(async () => {
	await cleanupTestEnvironmentsDrained(PREFIX, {
		beforeDrain: async () => {
			await getLSPService().shutdown();
		},
	});
	restoreEnv();
	resetProjectTrust();
});

/** A real `python3 -m venv` at `venv` holding `PACKAGE` in its site-packages. */
function makeVenvWithPackage(venv: string): void {
	if (PYTHON3 === undefined) throw new Error("python3 unavailable");
	execFileSync(PYTHON3, ["-m", "venv", "--without-pip", venv]);
	const site = execFileSync(
		path.join(venv, "bin", "python"),
		["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"],
		{ encoding: "utf8" },
	).trim();
	fs.mkdirSync(path.join(site, PACKAGE), { recursive: true });
	fs.writeFileSync(
		path.join(site, PACKAGE, "__init__.py"),
		"def answer() -> int:\n    return 42\n",
	);
}

function makeGitRepo(repo: string): void {
	fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
	fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
}

/**
 * The reporter's layout under `name`: a repo with `pyrightconfig.json` naming
 * its venv, a real venv with `PACKAGE` installed into its site-packages, and
 * `tests/testflows/requirements.txt`. `config` is the pyrightconfig body.
 */
async function reporterLayout(
	name: string,
	source: string,
	config: Record<string, unknown> = {},
): Promise<string> {
	if (PYRIGHT === undefined || PYTHON3 === undefined) {
		throw new Error("pyright or python3 unavailable");
	}
	const repo = path.join(env.tmpDir, name);
	makeGitRepo(repo);
	makeVenvWithPackage(path.join(repo, ".venv"));
	fs.writeFileSync(
		path.join(repo, "pyrightconfig.json"),
		JSON.stringify({ venvPath: ".", venv: ".venv", ...config }),
	);
	fs.mkdirSync(path.join(repo, "tests", "testflows", "steps"), {
		recursive: true,
	});
	fs.writeFileSync(
		path.join(repo, "tests", "testflows", "requirements.txt"),
		"testflows\n",
	);
	const file = path.join(repo, "tests", "testflows", "steps", "locators.py");
	fs.writeFileSync(file, source);
	await initLSPConfig(repo);
	return file;
}

/**
 * The per-package-venv monorepo: the repo root holds a `pyrightconfig.json`
 * that names no venv (pyright has no per-environment venv to name), and
 * `services/a` is a project of its own: a `pyproject.toml` without a checker
 * table, a `requirements.txt` and its own `.venv` holding `PACKAGE`.
 */
async function monorepoLayout(name: string, source: string): Promise<string> {
	const repo = path.join(env.tmpDir, name);
	makeGitRepo(repo);
	fs.writeFileSync(path.join(repo, "pyrightconfig.json"), "{}\n");
	const service = path.join(repo, "services", "a");
	fs.mkdirSync(path.join(service, "app"), { recursive: true });
	fs.writeFileSync(
		path.join(service, "pyproject.toml"),
		'[project]\nname = "a"\n',
	);
	fs.writeFileSync(path.join(service, "requirements.txt"), "a\n");
	makeVenvWithPackage(path.join(service, ".venv"));
	const file = path.join(service, "app", "main.py");
	fs.writeFileSync(file, source);
	await initLSPConfig(repo);
	return file;
}

async function diagnosticsOf(file: string) {
	const result = await getLSPService().touchFile(
		file,
		fs.readFileSync(file, "utf8"),
		COLLECT,
	);
	// A server that never answered reads as clean: pin that it did.
	expect(result).toBeDefined();
	expect(result?.skipReason).toBeUndefined();
	expect(result?.inconclusive, JSON.stringify(result)).toBeFalsy();
	return result?.diags ?? [];
}

describe.skipIf(!CAN_RUN)(
	"pyright reads the repo config when a nested requirements.txt sits nearer (#5978)",
	() => {
		beforeAll(() => {
			if (PYRIGHT === undefined) return;
			// The server comes from PATH, outside every fixture tree: the root under
			// test must not decide whether it can be found.
			const bin = path.join(env.tmpDir, "bin");
			fs.mkdirSync(bin, { recursive: true });
			fs.symlinkSync(PYRIGHT, path.join(bin, "pyright-langserver"));
			restoreEnv = withEnv({
				PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
				VIRTUAL_ENV: undefined,
			});
		});

		it("resolves a package installed in the config's venv", async () => {
			const file = await reporterLayout(
				"resolves",
				`from ${PACKAGE} import answer\n\nvalue: int = answer()\n`,
			);

			const diags = await diagnosticsOf(file);

			expect(diags.map((d) => d.message)).toEqual([]);
		}, 120_000);

		it("applies a report override from the repo's pyrightconfig.json", async () => {
			const file = await reporterLayout(
				"override",
				"import pilens_no_such_pkg_5978\n",
				{ reportMissingImports: "warning" },
			);

			const diags = await diagnosticsOf(file);

			// Severity 2 is a warning: only a loaded config can have lowered it.
			expect(
				diags.map((d) => [d.code, d.severity]),
				JSON.stringify(diags.map((d) => d.message)),
			).toEqual([["reportMissingImports", 2]]);
		}, 120_000);

		// F1 of the r1 review, maintainer decision (2026-12-09). Recurrence: r1
		// moved `services/a` up to the root config, which names no venv, so real
		// pyright reported the installed package unresolved where master (root =
		// `services/a`, its own `.venv`) resolved it. The cell above is the
		// #5978 side of the same rule: a nested manifest WITHOUT a venv yields.
		it("keeps a nested project's own venv under a root config that names none", async () => {
			const file = await monorepoLayout(
				"monorepo",
				`from ${PACKAGE} import answer\n\nvalue: int = answer()\n`,
			);

			const diags = await diagnosticsOf(file);

			expect(diags.map((d) => d.message)).toEqual([]);
		}, 120_000);

		it("still flags an import that resolves nowhere (the server answers)", async () => {
			const file = await reporterLayout(
				"control",
				`from ${PACKAGE} import answer\nimport pilens_no_such_pkg_5978\n\nvalue: int = answer()\n`,
			);

			const diags = await diagnosticsOf(file);

			expect(diags.map((d) => d.message)).toEqual([
				expect.stringContaining("pilens_no_such_pkg_5978"),
			]);
		}, 120_000);
	},
);
