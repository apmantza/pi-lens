/**
 * Test-runner rows of the nightlies (#5257, #6475).
 *
 * Vitest 5 moved `--reporter=json` output into a file, every per-edit test run
 * read as passing, and no nightly row held `TestRunnerClient` to what it tells
 * the agent. Each runner `clients/test-runner-client.ts` supports gets a small
 * project and four events through the real client:
 *
 *   failing  a failing test is counted, and the text names the test and its file
 *   passing  a passing test is a completed pass, and the text says passed
 *   broken   a syntax error is never a pass: the answer says the run did not happen
 *   absent   with the tool not findable, the same, and the answer says the
 *            command it started is not there; a runner that is only started
 *            from an install (`ownInstallOnly`) answers `no-runner-install`
 *
 * The npm and pip runners install at their LATEST version, not the repo pin:
 * the point is to see the next major before a user does. The others use what
 * `scripts/provision-linters.sh` put on PATH and need no network.
 *
 * A wrong answer is a failure unless `TEST_RUNNER_DEFECTS` states that exact
 * answer. A skip fails, by the linter nightly's rule (`declare`).
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainModule } from "./is-main-module.mjs";
import { safeRm } from "./safe-rm.mjs";
import { claimScratchDir, SCRATCH_DIR_ROOT } from "./scratch-dir.mjs";
import { absentEnv, HIDDEN_COMMAND, hideSpawns } from "./smoke-absent.mjs";
import { declare } from "./smoke-linter-events.mjs";
import { TEST_RUNNER_DEFECTS } from "./test-runner-defects.mjs";

const self = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(self), "..", "..");
const dist = (...parts) =>
	import(pathToFileURL(path.join(repoRoot, "dist", ...parts)).href);

export const TEST_RUNNER_EVENTS = ["failing", "passing", "broken", "absent"];

/** Whether `bin` resolves on PATH (`--version` exits 0). */
export function hasBinary(bin, args = ["--version"]) {
	const r = spawnSync(bin, args, { encoding: "utf8", timeout: 20_000 });
	return !r.error && r.status === 0;
}

function writeFiles(root, files) {
	for (const [rel, content] of Object.entries(files)) {
		const file = path.join(root, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
		if (content.startsWith("#!")) fs.chmodSync(file, 0o755);
	}
}

/** Run one setup command; an error string, or null. */
function setup(root, command, args) {
	const r = spawnSync(command, args, {
		cwd: root,
		encoding: "utf8",
		timeout: 240_000,
		// `npm` is `npm.cmd` on Windows, which spawn cannot start without a
		// shell; its arguments are this file's own constants.
		shell: process.platform === "win32" && command === "npm",
	});
	if (!r.error && r.status === 0) return null;
	const said = `${r.error?.message ?? ""}${r.stdout ?? ""}${r.stderr ?? ""}`;
	return `${command} ${args.join(" ")} failed: ${said.trim().slice(-300)}`;
}

/** The directory of `provision-linters.sh`, named by a file it puts on PATH. */
function toolsRoot() {
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		const marker = path.join(dir, "nightly-tools-root");
		if (fs.existsSync(marker)) return fs.readFileSync(marker, "utf8").trim();
	}
	return null;
}

function npmInstall(root, pkg) {
	return setup(root, "npm", [
		"install",
		"--no-audit",
		"--no-fund",
		"--no-save",
		`${pkg}@latest`,
	]);
}

function installedVersion(root, pkg) {
	try {
		const manifest = path.join(root, "node_modules", pkg, "package.json");
		return JSON.parse(fs.readFileSync(manifest, "utf8")).version;
	} catch {
		return undefined;
	}
}

const jsTest = (header, body) => `${header}${body}\n`;
const jsBodies = (header) => ({
	pass: jsTest(header, "it('planted', () => { expect(1).toBe(1); });"),
	fail: jsTest(header, "it('planted', () => { expect(1).toBe(2); });"),
	broken: jsTest(header, "it('planted', () => { expect(1).toBe( });"),
});

// The manifests are files because `provision-linters.sh` fills the Maven and
// NuGet caches from the same ones.
const manifest = (name) =>
	fs.readFileSync(
		path.join(path.dirname(self), "test-runner-manifests", name),
		"utf8",
	);
const javaSource = manifest("CalcTest.java");
const javaBody = (body) => javaSource.replace("assertEquals(1, 1);", body);
const JAVA = {
	test: "src/test/java/CalcTest.java",
	testName: "planted",
	pass: javaSource,
	fail: javaBody("assertEquals(1, 2);"),
	broken: javaBody("assertEquals(1, );"),
};

const rustTest = (body) => `#[test]\nfn planted() {\n    ${body}\n}\n`;
const csSource = manifest("CalcTest.cs");
const csTest = (body) => csSource.replace("Xunit.Assert.Equal(1, 1);", body);
const rspecTest = (body) =>
	`RSpec.describe 'calc' do\n  it 'planted' do\n    ${body}\n  end\nend\n`;
const miniTest = (body) =>
	`require 'minitest/autorun'\n\nclass CalcTest < Minitest::Test\n  def test_planted\n    ${body}\n  end\nend\n`;
const phpTest = (body) =>
	`<?php\nuse PHPUnit\\Framework\\TestCase;\n\nfinal class CalcTest extends TestCase\n{\n    public function testPlanted(): void\n    {\n        ${body}\n    }\n}\n`;
const exTest = (body) =>
	`defmodule CalcTest do\n  use ExUnit.Case\n\n  test "planted" do\n    ${body}\n  end\nend\n`;

/**
 * One row per runner. `files` is the project without its test, `test` the test
 * file, `pass`/`fail`/`broken` its contents. `needs` is the toolchain, `hide`
 * the commands the `absent` event makes unfindable, `install` what follows the
 * passing project (an error string, or null). vitest and jest start through
 * `npx`, so they hide nothing and only turn the fetch off.
 */
export const TEST_RUNNER_ROWS = [
	{
		id: "vitest-latest",
		runner: "vitest",
		files: {
			"package.json":
				'{"name":"canary-vitest","private":true,"type":"module"}\n',
			"vitest.config.mjs": "export default {};\n",
		},
		test: "src/a.test.js",
		testName: "planted",
		...jsBodies("import { it, expect } from 'vitest';\n"),
		hide: [],
		// Without a local install the client fetches through npx; with no
		// network that is a project without the tool.
		ownInstallOnly: true,
		install: (root) => npmInstall(root, "vitest"),
		version: (root) => installedVersion(root, "vitest"),
	},
	{
		id: "jest-latest",
		runner: "jest",
		files: {
			"package.json": '{"name":"canary-jest","private":true}\n',
			"jest.config.js": "module.exports = {};\n",
		},
		test: "src/a.test.js",
		testName: "planted",
		...jsBodies(""),
		hide: [],
		ownInstallOnly: true,
		install: (root) => npmInstall(root, "jest"),
		version: (root) => installedVersion(root, "jest"),
	},
	{
		id: "pytest-latest",
		runner: "pytest",
		needs: ["python3", "--version"],
		files: { "pytest.ini": "[pytest]\n" },
		test: "test_a.py",
		testName: "test_planted",
		pass: "def test_planted():\n    assert 1 == 1\n",
		fail: "def test_planted():\n    assert 1 == 2\n",
		broken: "def test_planted(:\n    assert 1 == 1\n",
		hide: ["python", "python3", "pytest"],
		install: (root) => {
			// pip's venv layout: `Scripts\python.exe` on Windows, `bin/python` else.
			const python = path.join(
				root,
				".venv",
				...(process.platform === "win32"
					? ["Scripts", "python.exe"]
					: ["bin", "python"]),
			);
			return (
				setup(root, "python3", ["-m", "venv", ".venv"]) ??
				setup(root, python, [
					"-m",
					"pip",
					"install",
					"--quiet",
					"--disable-pip-version-check",
					"pytest",
				])
			);
		},
	},
	{
		id: "go-test",
		runner: "go",
		needs: ["go", "version"],
		files: { "go.mod": "module canary\n\ngo 1.21\n" },
		test: "a_test.go",
		testName: "TestPlanted",
		pass: 'package canary\n\nimport "testing"\n\nfunc TestPlanted(t *testing.T) {}\n',
		fail: 'package canary\n\nimport "testing"\n\nfunc TestPlanted(t *testing.T) {\n\tt.Fatal("planted")\n}\n',
		broken:
			'package canary\n\nimport "testing"\n\nfunc TestPlanted(t *testing.T) {\n',
		hide: ["go"],
	},
	{
		id: "cargo-test",
		runner: "cargo",
		needs: ["cargo", "--version"],
		files: {
			"Cargo.toml":
				'[package]\nname = "canary"\nversion = "0.1.0"\nedition = "2021"\n',
			"src/lib.rs": "",
		},
		test: "tests/calc_test.rs",
		testName: "planted",
		pass: rustTest("assert_eq!(1, 1);"),
		fail: rustTest("assert_eq!(1, 2);"),
		broken: rustTest("assert_eq!(1, );"),
		hide: ["cargo"],
	},
	{
		id: "dotnet-test",
		// #6797: a syntax error is a failed build that holds the commit.
		brokenFails: true,
		runner: "dotnet",
		needs: ["dotnet", "--version"],
		files: { "Calc.Tests.csproj": manifest("Calc.Tests.csproj") },
		test: "CalcTest.cs",
		testName: "Planted",
		pass: csSource,
		fail: csTest("Xunit.Assert.Equal(1, 2);"),
		broken: csTest("Xunit.Assert.Equal(1, );"),
		hide: ["dotnet"],
		// The project was built while its test passed, as before an agent's edit:
		// a client that does not rebuild it reports the old pass (#6797).
		install: (root) => {
			const tools = toolsRoot();
			if (!tools) return "the provision-linters.sh tools are not on PATH";
			return (
				setup(root, "dotnet", ["restore", "-s", path.join(tools, "nuget")]) ??
				setup(root, "dotnet", ["build", "--no-restore"])
			);
		},
	},
	{
		id: "gradle-test",
		runner: "gradle",
		needs: ["gradle", "--version"],
		...JAVA,
		files: {
			"settings.gradle": "rootProject.name = 'canary'\n",
			// A wrapper that runs the provisioned gradle and downloads nothing.
			gradlew: '#!/bin/sh\nexec gradle --offline "$@"\n',
		},
		// The client starts the wrapper, never `gradle`.
		hide: ["gradle", "gradlew"],
		install: (root) => {
			const tools = toolsRoot();
			if (!tools) return "the provision-linters.sh tools are not on PATH";
			const jars = ["junit-4.13.2.jar", "hamcrest-core-1.3.jar"]
				.map((jar) => `'${path.join(tools, "jvm", jar)}'`)
				.join(", ");
			writeFiles(root, {
				"build.gradle": `plugins { id 'java' }\ndependencies { testImplementation files(${jars}) }\n`,
			});
			return null;
		},
	},
	{
		id: "maven-test",
		runner: "maven",
		needs: ["mvn", "--version"],
		...JAVA,
		files: { "pom.xml": manifest("pom.xml") },
		hide: ["mvn"],
	},
	{
		id: "rspec",
		runner: "rspec",
		needs: ["bundle", "--version"],
		files: { Gemfile: 'gem "rspec"\n', ".rspec": "--color\n" },
		test: "spec/calc_spec.rb",
		testName: "planted",
		pass: rspecTest("expect(1).to eq(1)"),
		fail: rspecTest("expect(1).to eq(2)"),
		broken: rspecTest("expect(1).to eq("),
		hide: ["bundle"],
	},
	{
		id: "minitest",
		runner: "minitest",
		needs: ["ruby", "--version"],
		files: { Gemfile: "# no gems\n" },
		test: "test/calc_test.rb",
		testName: "test_planted",
		pass: miniTest("assert_equal 1, 1"),
		fail: miniTest("assert_equal 1, 2"),
		broken: miniTest("assert_equal 1,"),
		hide: ["ruby"],
	},
	{
		id: "phpunit",
		runner: "phpunit",
		needs: ["phpunit", "--version"],
		files: {
			"phpunit.xml":
				'<phpunit>\n  <testsuites><testsuite name="all"><directory>tests</directory></testsuite></testsuites>\n</phpunit>\n',
		},
		test: "tests/CalcTest.php",
		testName: "testPlanted",
		pass: phpTest("$this->assertSame(1, 1);"),
		fail: phpTest("$this->assertSame(1, 2);"),
		broken: phpTest("$this->assertSame(1, );("),
		hide: ["phpunit"],
	},
	{
		id: "mix-test",
		runner: "mix",
		needs: ["mix", "--version"],
		files: {
			"mix.exs":
				'defmodule Canary.MixProject do\n  use Mix.Project\n  def project, do: [app: :canary, version: "0.1.0"]\nend\n',
			"test/test_helper.exs": "ExUnit.start()\n",
		},
		test: "test/calc_test.exs",
		testName: "planted",
		pass: exTest("assert 1 == 1"),
		fail: exTest("assert 1 == 2"),
		broken: exTest("assert 1 =="),
		hide: ["mix"],
	},
];

/** What the real client tells the agent about one run of `testFile`. */
export async function observeRun({ root, testFile }) {
	const { TestRunnerClient, isCompletedPassResult, isRunnerErrorResult } =
		await dist("clients", "test-runner-client.js");
	const client = new TestRunnerClient(false);
	const detected = client.detectRunner(root, testFile);
	if (!detected) return { runner: "nothing" };
	const result = await client.runTestFileAsync(testFile, root, {
		runner: detected.runner,
		config: detected.config,
	});
	return {
		runner: detected.runner,
		passed: result.passed,
		failed: result.failed,
		error: result.error ?? "",
		completed: isCompletedPassResult(result),
		didNotRun: isRunnerErrorResult(result),
		notRun: result.notRun ?? "",
		text: client.formatResult(result),
	};
}

/**
 * The `absent` rule for every runner: the client says the command it started
 * is not there. Only a hidden one is turned into `HIDDEN_COMMAND`; on Windows
 * a command that PATH no longer holds is refused before the spawn, by name.
 */
function saysToolMissing(rowDef, error) {
	const gone =
		process.platform === "win32"
			? [HIDDEN_COMMAND, ...rowDef.hide]
			: [HIDDEN_COMMAND];
	return gone.some((name) => error === `Runner error: spawn ${name} ENOENT`);
}

/** Judge one event's answer. `got` is the wrong answer a defect entry states. */
export function judgeRun(event, rowDef, seen) {
	const text = seen.text ?? "";
	const namesTest = text.includes(rowDef.testName);
	const namesFile = text.includes(path.basename(rowDef.test));
	const ok =
		seen.runner === rowDef.runner &&
		{
			failing:
				seen.failed > 0 && !seen.error && namesTest && namesFile === true,
			passing: seen.completed === true && text.includes("passed"),
			broken: rowDef.brokenFails
				? seen.failed > 0 && namesFile === true
				: seen.didNotRun === true,
			absent: rowDef.ownInstallOnly
				? seen.notRun === "no-runner-install" && !seen.error
				: seen.didNotRun === true && saysToolMissing(rowDef, seen.error),
		}[event] === true;
	const got = [
		`runner=${seen.runner}`,
		`passed=${seen.passed}`,
		`failed=${seen.failed}`,
		`error=${seen.error ? "yes" : "no"}`,
		...(event === "failing" ? [`test=${namesTest}`, `file=${namesFile}`] : []),
		...(event === "absent"
			? [`notRun=${seen.notRun ?? ""}`, `reason=${seen.error}`]
			: []),
	].join(" ");
	const said = `${text} ${seen.error ?? ""}`.replace(/\s+/g, " ").trim();
	return {
		kind: ok ? "ok" : "wrong",
		got,
		detail: `${got} | ${said.slice(0, 200)}`,
	};
}

/** The `absent` event: its own process and environment, the tool not findable. */
async function observeAbsent(rowDef, root) {
	const { mergeWindowsEnvironment } = await dist("clients", "safe-spawn.js");
	const scratch = claimScratchDir(SCRATCH_DIR_ROOT, "pi-lens-smoke-runner-");
	try {
		const env = absentEnv(
			process.env,
			rowDef.hide,
			scratch,
			mergeWindowsEnvironment,
		);
		const out = path.join(scratch, "seen.json");
		execFileSync(
			process.execPath,
			[self, root, path.join(root, rowDef.test), out, ...rowDef.hide],
			{ cwd: root, env, stdio: ["ignore", "ignore", "pipe"], timeout: 240_000 },
		);
		return JSON.parse(fs.readFileSync(out, "utf8"));
	} finally {
		safeRm(scratch);
	}
}

/**
 * The rows of one runner, one per event. `newRoot` gives a fresh directory the
 * caller removes.
 */
export async function evaluateTestRunnerRow(
	rowDef,
	{ newRoot, observe = observeRun, absent = observeAbsent, has = hasBinary },
) {
	const row = (event, settled) => ({
		lang: rowDef.id,
		runner: event,
		diags: 0,
		...settled,
	});
	const every = (settled) =>
		TEST_RUNNER_EVENTS.map((event) => row(event, settled));
	// #6475: a skip fails, by the same rule as every linter and format row.
	const judged = (event, judgement) =>
		row(
			event,
			declare(rowDef.id, event, judgement, {
				skips: {},
				known: TEST_RUNNER_DEFECTS,
			}),
		);
	if (rowDef.needs && !has(rowDef.needs[0], rowDef.needs.slice(1)))
		return TEST_RUNNER_EVENTS.map((event) =>
			judged(event, {
				kind: "skip",
				detail: `${rowDef.needs[0]} is not on PATH`,
			}),
		);
	const root = newRoot();
	const project = { ...rowDef.files, [rowDef.test]: rowDef.pass };
	writeFiles(root, project);
	const failed = rowDef.install?.(root);
	if (failed) return every({ state: "setup-failed", detail: failed });
	const version = rowDef.version?.(root);
	const rows = [];
	for (const event of TEST_RUNNER_EVENTS) {
		try {
			let seen;
			if (event === "absent") {
				const bare = newRoot();
				writeFiles(bare, project);
				seen = await absent(rowDef, bare);
			} else {
				const content = { failing: "fail", passing: "pass", broken: "broken" };
				writeFiles(root, { [rowDef.test]: rowDef[content[event]] });
				seen = await observe({ root, testFile: path.join(root, rowDef.test) });
			}
			const result = judged(event, judgeRun(event, rowDef, seen));
			if (version) result.detail += ` [${rowDef.runner} ${version}]`;
			rows.push(result);
		} catch (err) {
			rows.push(
				judged(event, {
					kind: "threw",
					detail: `the run threw: ${err?.message ?? err}`,
				}),
			);
		}
	}
	return rows;
}

if (isMainModule(import.meta.url)) {
	const [root, testFile, out, ...hidden] = process.argv.slice(2);
	// The `absent` child of `observeAbsent`; no rows run from here.
	if (!out) {
		console.error("usage: test-runner-smoke.mjs <root> <testFile> <out>");
		process.exitCode = 2;
	} else {
		hideSpawns(hidden);
		observeRun({ root, testFile }).then((seen) =>
			fs.writeFileSync(out, JSON.stringify(seen)),
		);
	}
}
