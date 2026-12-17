/**
 * #5978: the Python root is the nearest ancestor holding a checker's own
 * config, not the nearest generic marker.
 *
 * Recurrence this prevents: `tests/testflows/requirements.txt` sat nearer to a
 * file than the repo-root `pyrightconfig.json`, so `PythonServer.root` answered
 * `tests/testflows`. pyright started there, never read the repo's config
 * (`include`, `venv`, report overrides), and pi-lens found no `.venv` at that
 * root, so every import of an installed package read as unresolved. #4547
 * pinned the mirror: a nested project with its own config keeps its own root.
 *
 * The cells drive the production root functions of both Python rows over real
 * directory trees. The venv lookup that follows the root is read through the
 * real `detectPythonEnvironment` under each trust state, so the cell for #4268
 * shows only the directory moved.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { resolveAnalysisRootPath } from "../../../clients/analysis-root.js";
import { ClientRegistry } from "../../../clients/lsp/client-registry.js";
import { PythonJediServer, PythonServer } from "../../../clients/lsp/server.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { detectPythonEnvironment } from "../../../clients/python-environment.js";
import { withEnv } from "../../support/with-env.js";
import { pinFixtureHome, setupTestEnvironment } from "../test-utils.js";

const SERVERS = [PythonServer, PythonJediServer];

describe("python root: a checker's own config outranks a generic marker (#5978)", () => {
	let env: ReturnType<typeof setupTestEnvironment>;
	let restoreEnv: () => void = () => {};
	let seq = 0;

	beforeEach(() => {
		// No fixture-root `.git`: every marker a cell relies on is one it wrote.
		env = setupTestEnvironment("pi-lens-py-root-5978-", { rootMarker: false });
		resetDegradationLedger();
		restoreEnv = withEnv({
			VIRTUAL_ENV: undefined,
			UV_PROJECT_ENVIRONMENT: undefined,
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		restoreEnv();
		resetDegradationLedger();
		resetProjectTrust();
		env.cleanup();
	});

	/** A fresh project directory holding `files`; paths are relative to it. */
	function project(files: Record<string, string>): string {
		const root = path.join(env.tmpDir, `p${++seq}`);
		for (const [name, text] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
			fs.writeFileSync(path.join(root, name), text);
		}
		return root;
	}

	/** The root each Python row answers for `rel`, both asserted equal first. */
	async function rootOf(
		root: string,
		rel: string,
	): Promise<string | undefined> {
		const file = path.join(root, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "x = 1\n");
		const answers = await Promise.all(
			SERVERS.map(async (server) => server.root(file)),
		);
		expect(answers[1], "both Python rows host the same project").toBe(
			answers[0],
		);
		return answers[0] as string | undefined;
	}

	const GIT = { ".git/HEAD": "ref: refs/heads/main\n" };
	/** A project venv `detectPythonEnvironment` resolves: it holds an interpreter. */
	const VENV = {
		".venv/pyvenv.cfg": "home = /usr/bin\n",
		".venv/bin/python": "",
		".venv/Scripts/python.exe": "",
	};

	describe("an ancestor config outranks a nearer generic marker", () => {
		it.each([
			"requirements.txt",
			"setup.py",
			"setup.cfg",
			"Pipfile",
			"poetry.lock",
			"pyproject.toml",
		])(
			"roots a file under a nested %s at the root pyrightconfig.json",
			async (marker) => {
				const root = project({
					...GIT,
					"pyrightconfig.json": "{}\n",
					[`tests/testflows/${marker}`]: "\n",
				});
				expect(await rootOf(root, "tests/testflows/steps/locators.py")).toBe(
					root,
				);
			},
		);

		it.each([
			["ty.toml", "ty.toml", "[environment]\n"],
			[
				"pyproject [tool.pyright]",
				"pyproject.toml",
				'[project]\nname = "p"\n\n[tool.pyright]\nvenv = ".venv"\n',
			],
			[
				"pyproject [tool.basedpyright]",
				"pyproject.toml",
				"[tool.basedpyright]\ntypeCheckingMode = 'standard'\n",
			],
			[
				"pyproject [tool.ty]",
				"pyproject.toml",
				"[tool.ty.environment]\n[tool.ty]\n",
			],
		])(
			"roots a file under a nested requirements.txt at the root %s",
			async (_label, name, text) => {
				const root = project({
					...GIT,
					[name]: text,
					"tests/testflows/requirements.txt": "selenium\n",
				});
				expect(await rootOf(root, "tests/testflows/steps/locators.py")).toBe(
					root,
				);
			},
		);

		it("reaches the config through a deep nested manifest chain", async () => {
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				"a/setup.py": "\n",
				"a/b/requirements.txt": "\n",
				"a/b/c/setup.cfg": "\n",
			});
			expect(await rootOf(root, "a/b/c/d/mod.py")).toBe(root);
		});
	});

	describe("a pyproject.toml without a checker table is not a checker config", () => {
		it.each([
			["no table at all", '[project]\nname = "p"\n'],
			["only [tool.ruff]", "[tool.ruff]\nline-length = 100\n"],
			["only [tool.black]", "[tool.black]\nline-length = 88\n"],
			[
				"[tool.pyright] spelled in a comment",
				'# [tool.pyright]\n[project]\nname = "p"\n',
			],
			["a near-miss table [tool.pyrightx]", "[tool.pyrightx]\nx = 1\n"],
			["a near-miss table [tool.tyx]", "[tool.tyx]\nx = 1\n"],
			["a near-miss sub-table [tool.tyx.rules]", "[tool.tyx.rules]\nx = 1\n"],
			["a near-miss sub-table [tool.pyrightx.a]", "[tool.pyrightx.a]\nx = 1\n"],
			["a near-miss array table [[tool.tyx]]", "[[tool.tyx]]\nx = 1\n"],
			[
				"a sub-table header spelled in a comment",
				"# [tool.ty.rules]\n[project]\nname = 'p'\n",
			],
			[
				"a header spelled inside a string value",
				'[project]\ndescription = "[tool.ty.rules]"\n',
			],
		])("keeps the nested requirements.txt root (%s)", async (_label, text) => {
			const root = project({
				...GIT,
				"pyproject.toml": text,
				"tests/testflows/requirements.txt": "\n",
			});
			expect(await rootOf(root, "tests/testflows/steps/locators.py")).toBe(
				path.join(root, "tests/testflows"),
			);
		});
	});

	describe("a nested project with its own checker config keeps its own root (#4547)", () => {
		it.each([
			["pyrightconfig.json", { "pyrightconfig.json": "{}\n" }],
			["ty.toml", { "ty.toml": "[environment]\n" }],
			[
				"a pyproject.toml with [tool.pyright]",
				{ "pyproject.toml": "[tool.pyright]\nvenv = 'v'\n" },
			],
		])("under a root pyrightconfig.json, via %s", async (_label, own) => {
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				"smoke/requirements.txt": "\n",
				...Object.fromEntries(
					Object.entries(own).map(([name, text]) => [`smoke/${name}`, text]),
				),
			});
			expect(await rootOf(root, "smoke/pkg/mod.py")).toBe(
				path.join(root, "smoke"),
			);
		});

		it("roots a nested config with no manifest beside it at that directory", async () => {
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				"smoke/pyrightconfig.json": "{}\n",
			});
			expect(await rootOf(root, "smoke/mod.py")).toBe(path.join(root, "smoke"));
		});
	});

	// F2 of the r1 review: a checker is as often configured through sub-tables
	// alone (`[tool.ty.rules]`, `[tool.pyright.defineConstant]`) or an array
	// table (`[[tool.pyright.executionEnvironments]]`) as through the bare
	// header. Recurrence: the r1 table match took the bare header only, so a
	// nested project configured through a sub-table lost its root to a root
	// pyrightconfig.json (#4547 broken) and a repo-root one still lost to a
	// nearer requirements.txt (the #5978 bug).
	describe("a dotted or array checker table in pyproject.toml is a checker config", () => {
		const HEADERS = [
			"[tool.ty.rules]",
			"[tool.ty.environment]",
			"[tool.ty.src]",
			"[tool.pyright.defineConstant]",
			"[tool.basedpyright.analysis]",
			"[[tool.pyright.executionEnvironments]]",
			"[[tool.basedpyright.executionEnvironments]]",
			"  [tool.ty.rules]   # indented, with a trailing comment",
		];

		it.each(HEADERS)(
			"keeps a nested project's own root under a root pyrightconfig.json (%s)",
			async (header) => {
				const root = project({
					...GIT,
					"pyrightconfig.json": "{}\n",
					"service/requirements.txt": "\n",
					"service/pyproject.toml": `[project]\nname = "s"\n\n${header}\nx = 1\n`,
				});
				expect(await rootOf(root, "service/app/main.py")).toBe(
					path.join(root, "service"),
				);
			},
		);

		it.each(HEADERS)(
			"roots a file under a nearer requirements.txt at the repo-root pyproject.toml (%s)",
			async (header) => {
				const root = project({
					...GIT,
					"pyproject.toml": `[project]\nname = "p"\n\n${header}\nx = 1\n`,
					"tests/requirements.txt": "\n",
				});
				expect(await rootOf(root, "tests/steps/mod.py")).toBe(root);
			},
		);
	});

	// F1 of the r1 review, maintainer decision (2026-12-09): a nested marker
	// directory that holds its own virtual environment keeps its own root under
	// a root pyrightconfig.json, because the venv lookup runs at the root and
	// pyright has no per-environment venv. A nested manifest WITHOUT its own venv
	// still yields to the root config (the #5978 layout, pinned above).
	// Recurrence: r1 rooted `services/a` (own `.venv`, no checker table) at the
	// repo, and real pyright then reported every installed import unresolved
	// where master resolved it (see the integration file).
	describe("a nested marker directory with its own venv keeps its own root (F1)", () => {
		const withVenv = (dir: string, files: Record<string, string>) =>
			Object.fromEntries(
				Object.entries({ ...files, ...VENV }).map(([name, text]) => [
					`${dir}/${name}`,
					text,
				]),
			);

		it.each([
			["requirements.txt", { "requirements.txt": "\n" }],
			["setup.py", { "setup.py": "\n" }],
			[
				"a pyproject.toml without a checker table",
				{ "pyproject.toml": "[project]\nname = 's'\n" },
			],
			["a nested .git", { ".git/HEAD": "ref: refs/heads/main\n" }],
		])(
			"roots at a nested %s that holds a .venv, under a root pyrightconfig.json",
			async (_label, marker) => {
				setProjectTrustState("trusted");
				const root = project({
					...GIT,
					"pyrightconfig.json": "{}\n",
					...withVenv("services/a", marker),
				});
				expect(await rootOf(root, "services/a/app/main.py")).toBe(
					path.join(root, "services", "a"),
				);
			},
		);

		it("honors the venv name list detectPythonEnvironment reads: a plain venv/ counts too", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				"services/a/requirements.txt": "\n",
				"services/a/venv/bin/python": "",
				"services/a/venv/Scripts/python.exe": "",
			});
			expect(await rootOf(root, "services/a/app/main.py")).toBe(
				path.join(root, "services", "a"),
			);
		});

		it("yields to the root config when the nested .venv holds no interpreter (a marker outliving its environment)", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				"services/a/requirements.txt": "\n",
				"services/a/.venv/pyvenv.cfg": "home = /usr/bin\n",
			});
			expect(await rootOf(root, "services/a/app/main.py")).toBe(root);
		});

		it("yields to the root config when the nested directory has no venv (#5978 stays fixed)", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				".venv/bin/python": "",
				".venv/Scripts/python.exe": "",
				"services/a/requirements.txt": "\n",
			});
			expect(await rootOf(root, "services/a/app/main.py")).toBe(root);
		});

		it("takes the NEAREST own-venv directory when two nested levels hold one", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				...withVenv("services", { "requirements.txt": "\n" }),
				...withVenv("services/a", { "requirements.txt": "\n" }),
			});
			expect(await rootOf(root, "services/a/app/main.py")).toBe(
				path.join(root, "services", "a"),
			);
		});

		// The venv check reads project directories, which pi has not vouched for
		// when trust is unknown or refused: it does not run. The root is then the
		// config's directory, as for any nested manifest, and nothing is lost,
		// because `detectPythonEnvironment` refuses a project venv in those states
		// at whichever directory the root lands on (#4268).
		it.each(["unknown", "untrusted"] as const)(
			"does not look for a nested venv when trust is %s: the root config keeps the root",
			async (state) => {
				setProjectTrustState(state);
				const root = project({
					...GIT,
					"pyrightconfig.json": "{}\n",
					...withVenv("services/a", { "requirements.txt": "\n" }),
				});
				const rooted = await rootOf(root, "services/a/app/main.py");
				expect(rooted).toBe(root);
				expect(await detectPythonEnvironment(rooted as string)).toBeUndefined();
				expect(
					await detectPythonEnvironment(path.join(root, "services", "a")),
				).toBeUndefined();
			},
		);
	});

	// Review r4 (P1): the venv veto asks the environment inputs
	// `detectPythonEnvironment` reads, not a list of directory names. Recurrence:
	// r3 vetoed only `.venv` and `venv`, so a nested pyproject with
	// `UV_PROJECT_ENVIRONMENT=.env` and a real `.env/bin/python` yielded to the
	// root config, and the interpreter the nested root resolved was lost. A
	// nested directory owns the environments that live INSIDE it; the ambient
	// channels (`VIRTUAL_ENV`, `CONDA_PREFIX`) are found from any root and so
	// neither veto nor need one.
	describe("a nested directory's own environment keeps its root (r4, every root-relative input)", () => {
		const PY = {
			"bin/python": "",
			"Scripts/python.exe": "",
		};
		const interpreterAt = (dir: string) =>
			Object.fromEntries(
				Object.entries(PY).map(([name, text]) => [dir + "/" + name, text]),
			);
		/** Runs `body` with `UV_PROJECT_ENVIRONMENT` (or another variable) set. */
		async function under(
			vars: Record<string, string | undefined>,
			body: () => Promise<void>,
		): Promise<void> {
			const restore = withEnv(vars);
			try {
				await body();
			} finally {
				restore();
			}
		}
		const sub = (root: string) => path.join(root, "services", "a");

		it.each(["trusted", "unknown", "untrusted"] as const)(
			"keeps a nested pyproject's root when UV_PROJECT_ENVIRONMENT=.env holds an interpreter (trust %s)",
			async (state) => {
				// `UV_PROJECT_ENVIRONMENT` is the user's own choice, not trust-gated:
				// detectPythonEnvironment resolves it under every state, so it vetoes
				// under every state.
				setProjectTrustState(state);
				const root = project({
					...GIT,
					"pyrightconfig.json": "{}\n",
					"services/a/pyproject.toml": '[project]\nname = "a"\n',
					...interpreterAt("services/a/.env"),
				});
				await under({ UV_PROJECT_ENVIRONMENT: ".env" }, async () => {
					const rooted = await rootOf(root, "services/a/app/main.py");
					expect(rooted).toBe(sub(root));
					expect(
						(await detectPythonEnvironment(rooted as string))?.source,
					).toBe("uv-project-environment");
				});
			},
		);

		it("yields to the root config when the named environment holds no interpreter", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				"services/a/pyproject.toml": '[project]\nname = "a"\n',
				"services/a/.env/pyvenv.cfg": "home = /usr/bin\n",
			});
			await under({ UV_PROJECT_ENVIRONMENT: ".env" }, async () => {
				expect(await rootOf(root, "services/a/app/main.py")).toBe(root);
			});
		});

		it("yields when the nested directory is not a uv project root: uv ignores the variable there", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				"services/a/requirements.txt": "\n",
				...interpreterAt("services/a/.env"),
			});
			await under({ UV_PROJECT_ENVIRONMENT: ".env" }, async () => {
				const rooted = await rootOf(root, "services/a/app/main.py");
				expect(rooted).toBe(root);
				// Nothing was lost by moving: the nested directory resolved nothing.
				expect(await detectPythonEnvironment(sub(root))).toBeUndefined();
			});
		});

		it("yields when UV_PROJECT_ENVIRONMENT is an absolute path elsewhere: it belongs to no nested root", async () => {
			setProjectTrustState("trusted");
			const elsewhere = project({ ...interpreterAt("shared-env") });
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				"pyproject.toml": '[project]\nname = "r"\n',
				"services/a/pyproject.toml": '[project]\nname = "a"\n',
			});
			await under(
				{ UV_PROJECT_ENVIRONMENT: path.join(elsewhere, "shared-env") },
				async () => {
					const rooted = await rootOf(root, "services/a/app/main.py");
					expect(rooted).toBe(root);
					// The moved root is a uv project root too, so the same variable
					// still reaches the same interpreter.
					expect(
						(await detectPythonEnvironment(rooted as string))?.source,
					).toBe("uv-project-environment");
				},
			);
		});

		it("keeps the nested root when an absolute UV_PROJECT_ENVIRONMENT points INSIDE the nested directory", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				"services/a/pyproject.toml": '[project]\nname = "a"\n',
				...interpreterAt("services/a/tooling/env"),
			});
			await under(
				{
					UV_PROJECT_ENVIRONMENT: path.join(sub(root), "tooling", "env"),
				},
				async () => {
					expect(await rootOf(root, "services/a/app/main.py")).toBe(sub(root));
				},
			);
		});

		it("lets VIRTUAL_ENV neither veto nor un-veto: a nested .venv still keeps its root (F1)", async () => {
			setProjectTrustState("trusted");
			const elsewhere = project({ ...interpreterAt("ambient") });
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				"services/a/requirements.txt": "\n",
				...interpreterAt("services/a/.venv"),
			});
			await under(
				{ VIRTUAL_ENV: path.join(elsewhere, "ambient") },
				async () => {
					expect(await rootOf(root, "services/a/app/main.py")).toBe(sub(root));
				},
			);
		});

		it.each([
			[
				"VIRTUAL_ENV inside the nested directory",
				"VIRTUAL_ENV",
				"services/a/myenv",
			],
			["CONDA_PREFIX elsewhere", "CONDA_PREFIX", "ambient"],
		])(
			"yields to the root config under %s: an ambient environment is found from any root",
			async (_label, variable, where) => {
				setProjectTrustState("trusted");
				const root = project({
					...GIT,
					"pyrightconfig.json": "{}\n",
					"services/a/requirements.txt": "\n",
					...interpreterAt("services/a/myenv"),
					...interpreterAt("ambient"),
				});
				await under({ [variable]: path.resolve(root, where) }, async () => {
					const rooted = await rootOf(root, "services/a/app/main.py");
					expect(rooted).toBe(root);
					// Same interpreter at the moved root: nothing lost.
					expect(
						(await detectPythonEnvironment(rooted as string))?.pythonPath,
					).toBeTruthy();
				});
			},
		);

		const WORKSPACE = {
			"pyproject.toml":
				'[project]\nname = "ws"\n\n[tool.uv.workspace]\nmembers = ["packages/*"]\n',
			"packages/a/pyproject.toml": '[project]\nname = "a"\n',
		};

		it("roots a workspace member at the config dir when its environment lives at the workspace root", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				...WORKSPACE,
				...interpreterAt(".env"),
			});
			await under({ UV_PROJECT_ENVIRONMENT: ".env" }, async () => {
				const rooted = await rootOf(root, "packages/a/src/mod.py");
				expect(rooted).toBe(root);
				expect((await detectPythonEnvironment(rooted as string))?.root).toBe(
					path.join(root, ".env"),
				);
			});
		});

		it("keeps a workspace member's own .venv", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				...WORKSPACE,
				...interpreterAt("packages/a/.venv"),
			});
			expect(await rootOf(root, "packages/a/src/mod.py")).toBe(
				path.join(root, "packages", "a"),
			);
		});

		// V2 of r3, for the new input: the environment only vetoes a config.
		it("leaves the nearest marker alone when no checker config exists, whatever UV_PROJECT_ENVIRONMENT holds", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				...interpreterAt(".env"),
				"services/a/requirements.txt": "\n",
			});
			await under({ UV_PROJECT_ENVIRONMENT: ".env" }, async () => {
				expect(await rootOf(root, "services/a/app/main.py")).toBe(sub(root));
			});
		});

		it("moves to the config dir when it holds the named environment and the nested project has none", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				"pyrightconfig.json": "{}\n",
				"pyproject.toml": '[project]\nname = "r"\n',
				...interpreterAt(".env"),
				"services/a/pyproject.toml": '[project]\nname = "a"\n',
			});
			await under({ UV_PROJECT_ENVIRONMENT: ".env" }, async () => {
				const rooted = await rootOf(root, "services/a/app/main.py");
				expect(rooted).toBe(root);
				expect((await detectPythonEnvironment(rooted as string))?.root).toBe(
					path.join(root, ".env"),
				);
			});
		});
	});

	// A `pyproject.toml` that cannot be read declares no checker: the walk goes
	// on to the generic markers, and the failure is recorded once (the same
	// record the target-version reader uses), not swallowed.
	it("treats an unreadable pyproject.toml as no checker config and records it once", async () => {
		// A directory where the manifest belongs makes the real read throw EISDIR on
		// every platform, so the failure path is not a mock.
		const root = project({ ...GIT, "pyproject.toml/keep": "\n" });
		const file = "pkg/mod.py";
		expect(await rootOf(root, file)).toBe(root);
		expect(await rootOf(root, file)).toBe(root);
		expect(
			getDegradationSummary().filter(
				(entry) => entry.kind === "python-target-version-unreadable",
			),
		).toHaveLength(1);
	});

	// F3 of the r1 review. The session cwd is the root ceiling: a root above it
	// is clamped to the cwd. Recurrence: the outranking walk ran to the file
	// system root, so a checker config ABOVE the cwd replaced the nearer marker
	// and the ceiling then clamped the answer to the cwd itself: cwd=proj with
	// sub/requirements.txt answered proj (master: sub), and an adopted sibling
	// got a candidate (the config's directory) that differs from the classifier's
	// root, so it got no client at all.
	describe("a checker config above the session cwd does not outrank a marker below it (F3)", () => {
		it("keeps the nested requirements.txt root for a file inside the cwd", async () => {
			const parent = project({ ...GIT, "pyrightconfig.json": "{}\n" });
			const cwd = path.join(parent, "proj");
			fs.mkdirSync(path.join(cwd, "sub"), { recursive: true });
			fs.writeFileSync(path.join(cwd, "sub", "requirements.txt"), "\n");
			vi.spyOn(process, "cwd").mockReturnValue(cwd);
			expect(await rootOf(parent, "proj/sub/mod.py")).toBe(
				path.join(cwd, "sub"),
			);
		});

		it("keeps a nested project's .git root when the config sits above the cwd", async () => {
			const parent = project({ "pyrightconfig.json": "{}\n" });
			const cwd = path.join(parent, "work");
			const repo = path.join(cwd, "repoA");
			fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
			fs.writeFileSync(path.join(repo, "pyproject.toml"), "[project]\n");
			vi.spyOn(process, "cwd").mockReturnValue(cwd);
			expect(await rootOf(parent, "work/repoA/pkg/mod.py")).toBe(repo);
		});

		it("still lets a config AT the cwd outrank a nested marker", async () => {
			const cwd = project({
				"pyrightconfig.json": "{}\n",
				"sub/requirements.txt": "\n",
			});
			vi.spyOn(process, "cwd").mockReturnValue(cwd);
			expect(await rootOf(cwd, "sub/mod.py")).toBe(cwd);
		});

		it("lets a config between the cwd and the file outrank a nearer marker", async () => {
			const parent = project({ ...GIT });
			const cwd = path.join(parent, "ws");
			fs.mkdirSync(path.join(cwd, "pkg", "tests"), { recursive: true });
			fs.writeFileSync(path.join(cwd, "pkg", "pyrightconfig.json"), "{}\n");
			fs.writeFileSync(
				path.join(cwd, "pkg", "tests", "requirements.txt"),
				"\n",
			);
			vi.spyOn(process, "cwd").mockReturnValue(cwd);
			expect(await rootOf(parent, "ws/pkg/tests/mod.py")).toBe(
				path.join(cwd, "pkg"),
			);
		});

		it("gives an adopted sibling project the candidate the classifier names, and a client", async () => {
			// The sibling must sit under the pinned home: the classifier refuses a
			// `pi-` temp path (`isPiOwnedTempPath`), so this case's tmp root cannot
			// hold it. pinFixtureHome lands in the checkout's gitignored
			// `.probe-home`; with the session cwd below `work`, the walk then never
			// returned `work`, so the case passed with the ceiling removed (#5978 r4
			// W1). `work/.git` makes `work` its own git boundary, and the walk
			// returns it, so the case reds under that mutation. The pinned HOME
			// (AGENTS.md) moves together and is restored by the harness even when
			// the case throws.
			const { home, restore: restoreHome } = pinFixtureHome(
				"py-root-5978-adopted",
			);
			try {
				const work = path.join(home, "work");
				const cwd = path.join(work, "a");
				const sibling = path.join(work, "b");
				fs.mkdirSync(path.join(work, ".git"), { recursive: true });
				fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
				fs.mkdirSync(path.join(sibling, ".git"), { recursive: true });
				fs.mkdirSync(path.join(sibling, "pkg"), { recursive: true });
				fs.writeFileSync(path.join(work, "pyrightconfig.json"), "{}\n");
				const file = path.join(sibling, "pkg", "mod.py");
				fs.writeFileSync(file, "x = 1\n");
				const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(work);
				// Precondition: from its own directory the walk takes the root config,
				// so a config the walk cannot see at all fails here. It does not cover
				// the above-cwd case: the adopted assertion below does, and it reds
				// under the ceiling mutation.
				expect(await rootOf(work, "pre/mod.py")).toBe(work);
				cwdSpy.mockReturnValue(cwd);

				expect(resolveAnalysisRootPath(file, cwd)).toBe(sibling);
				const registry = new ClientRegistry(
					{
						releaseNotifyWrite: () => {},
						forgetReadiness: () => {},
						forgetNotifyBacklog: () => {},
						clearStallDemotion: () => {},
						rearmFirstContact: () => {},
						noteDiagnosticsPublished: () => {},
					},
					undefined,
					cwd,
				);
				for (const server of SERVERS) {
					expect(await server.root(file)).toBe(sibling);
				}
				expect(await registry.resolveServerRoot(PythonServer, file)).toBe(
					sibling,
				);
			} finally {
				restoreHome();
			}
		});
	});

	describe("without any checker config the generic markers apply as before", () => {
		it("roots at a nested requirements.txt", async () => {
			const root = project({
				...GIT,
				"tests/testflows/requirements.txt": "\n",
			});
			expect(await rootOf(root, "tests/testflows/steps/locators.py")).toBe(
				path.join(root, "tests/testflows"),
			);
		});

		it("roots at the .git directory when nothing nearer exists", async () => {
			const root = project({ ...GIT });
			expect(await rootOf(root, "pkg/mod.py")).toBe(root);
		});

		it("roots at a nested pyproject.toml without a checker table", async () => {
			const root = project({
				...GIT,
				"service/pyproject.toml": '[project]\nname = "service"\n',
			});
			expect(await rootOf(root, "service/app/main.py")).toBe(
				path.join(root, "service"),
			);
		});

		// Review V2 of r2: a project venv only vetoes a checker config's takeover;
		// it never outranks a nearer marker. Recurrence: r2 asked the venv test at
		// every hit, so a trusted root `.venv` beat every nearer marker with no
		// config anywhere. A configless uv workspace rooted all its members at the
		// workspace (master: one root per member), and a session opened in a home
		// directory holding a dotfiles `.git` and a `.venv` rooted every project
		// below it at home.
		it("roots each member of a configless uv workspace with a root .venv at the member", async () => {
			setProjectTrustState("trusted");
			const root = project({
				...GIT,
				...VENV,
				"pyproject.toml":
					'[project]\nname = "ws"\n\n[tool.uv.workspace]\nmembers = ["packages/*"]\n',
				"packages/a/pyproject.toml": '[project]\nname = "a"\n',
				"packages/b/pyproject.toml": '[project]\nname = "b"\n',
			});
			for (const member of ["a", "b"]) {
				const rooted = await rootOf(root, `packages/${member}/src/mod.py`);
				expect(rooted).toBe(path.join(root, "packages", member));
				// The member still reaches the workspace venv, through the uv rule.
				expect((await detectPythonEnvironment(rooted as string))?.source).toBe(
					"uv-workspace",
				);
			}
		});

		it("roots each project below a cwd holding .git and .venv at its own marker", async () => {
			setProjectTrustState("trusted");
			const home = project({
				...GIT,
				...VENV,
				"proj/.git/HEAD": "ref: refs/heads/main\n",
				"tool/requirements.txt": "\n",
			});
			vi.spyOn(process, "cwd").mockReturnValue(home);
			expect(await rootOf(home, "proj/pkg/mod.py")).toBe(
				path.join(home, "proj"),
			);
			expect(await rootOf(home, "tool/mod.py")).toBe(path.join(home, "tool"));
			// A file with no nearer marker still roots at home.
			expect(await rootOf(home, "notes.py")).toBe(home);
		});
	});

	// #4268: only the directory moves. The project-local `.venv` lookup is the
	// same trust-gated call, now made at the root that holds the config.
	describe("the venv lookup at the moved root stays behind project trust (#4268)", () => {
		const layout = () =>
			project({
				...GIT,
				"pyrightconfig.json": '{"venvPath": ".", "venv": ".venv"}\n',
				".venv/pyvenv.cfg": "home = /usr/bin\n",
				".venv/bin/python": "",
				// The interpreter a Windows venv holds (#6122): the lookup reads
				// `Scripts/python.exe` there and finds no `bin/python`.
				".venv/Scripts/python.exe": "",
				"tests/testflows/requirements.txt": "\n",
			});

		it("finds the repo .venv when the project is trusted", async () => {
			setProjectTrustState("trusted");
			const root = layout();
			const rooted = await rootOf(root, "tests/testflows/steps/locators.py");
			expect(rooted).toBe(root);
			expect((await detectPythonEnvironment(rooted as string))?.source).toBe(
				"project-dot-venv",
			);
		});

		it.each(["unknown", "untrusted"] as const)(
			"finds no project .venv when trust is %s",
			async (state) => {
				setProjectTrustState(state);
				const root = layout();
				const rooted = await rootOf(root, "tests/testflows/steps/locators.py");
				expect(rooted).toBe(root);
				expect(await detectPythonEnvironment(rooted as string)).toBeUndefined();
			},
		);
	});
});
