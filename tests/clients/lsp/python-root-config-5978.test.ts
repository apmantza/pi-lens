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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { PythonJediServer, PythonServer } from "../../../clients/lsp/server.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { detectPythonEnvironment } from "../../../clients/python-environment.js";
import { withEnv } from "../../support/with-env.js";
import { setupTestEnvironment } from "../test-utils.js";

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

	// The residual the investigation named: before this change a nested
	// `pyproject.toml` (with or without a `.venv`) and no pyright table rooted its
	// own project under a repo-root `pyrightconfig.json`. Now the root config
	// owns it, as it does for pyright opened on the repo: one config per
	// workspace, nested projects reach it through `executionEnvironments`.
	it("moves a nested pyproject.toml without a checker table up to the root config", async () => {
		const root = project({
			...GIT,
			"pyrightconfig.json": "{}\n",
			"service/pyproject.toml": '[project]\nname = "service"\n',
			"service/.venv/pyvenv.cfg": "home = /usr/bin\n",
		});
		expect(await rootOf(root, "service/app/main.py")).toBe(root);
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
