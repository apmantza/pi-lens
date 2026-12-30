/**
 * The linter nightly's shared events (#6475): what every linter with a
 * tool-layer row is put through, and how one observation is judged. No process
 * and no file here; `scripts/smoke-tools.mjs --linters` drives them through
 * real dispatch.
 *
 * `planted` runs on every row of a linter. The other events run on `row`, its
 * first fixture:
 *   fixed    the corrected file reads checked and clean
 *   ignored  a file the tool's own ignore setting excludes never reads clean
 *   broken   a broken config never reads checked and clean
 *   autofix  the finding is gone and the rest of the file is byte-identical
 *
 * An event a tool cannot have is `{ none: "<reason>" }`. An event is otherwise
 * `{ files: { "<path in the row's directory>": "<content>" } }`, written over a
 * copy of the fixture; `ignored` and `broken` pair their config with a file.
 * The file of a `broken` row must read clean under the tool's own defaults, or
 * a dropped config looks like an answer.
 */

/** Step 2 adds a linter by adding one entry here and one fixture row. */
export const LINTER_EVENTS = {
	yamllint: {
		row: "yaml",
		rule: "key-duplicates",
		fixed: { files: { "bad.yaml": "---\nservice:\n  name: demo\n" } },
		ignored: {
			files: { ".yamllint": "extends: default\nignore: |\n  bad.yaml\n" },
		},
		broken: {
			files: {
				"bad.yaml": "---\nservice:\n  name: demo\n",
				".yamllint": "rules: [unclosed\n",
			},
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"ruff-lint": {
		row: "python",
		rule: "F401",
		fixed: {
			files: {
				"bad.py":
					'"""Clean."""\n\n\ndef add(a, b):\n    return a + b\n\n\nresult = add(1, 2)\n',
			},
		},
		ignored: { files: { "ruff.toml": 'extend-exclude = ["bad.py"]\n' } },
		broken: {
			files: {
				"bad.py":
					'"""Clean."""\n\n\ndef add(a, b):\n    return a + b\n\n\nresult = add(1, 2)\n',
				"ruff.toml": "[lint\n",
			},
		},
		autofix: { row: "python" },
	},
	"helm-lint": {
		row: "helm",
		rule: "error",
		fixed: {
			files: {
				"Chart.yaml":
					"apiVersion: v2\nname: pi-lens-smoke\nversion: 0.1.0\nicon: https://example.com/icon.png\n",
				"templates/bad.yaml":
					"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Values.name }}\ndata:\n  key: value\n",
			},
		},
		ignored: { files: { ".helmignore": "templates/bad.yaml\n" } },
		broken: {
			files: {
				"templates/bad.yaml":
					"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Values.name }}\ndata:\n  key: value\n",
				"Chart.yaml": "apiVersion: [\n",
			},
			// helm has one id for every finding, the broken chart's too.
			sameRule: true,
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	oxlint: {
		row: "javascript",
		rule: "no-unused-vars",
		fixed: { files: { "bad.js": 'console.log("hello");\n' } },
		ignored: { files: { ".oxlintignore": "bad.js\n" } },
		broken: {
			files: {
				"bad.js": 'console.log("hello");\n',
				".oxlintrc.json": "{ broken\n",
			},
		},
		autofix: { row: "js-oxlint" },
	},
	markdownlint: {
		row: "markdown",
		rule: "MD025",
		fixed: {
			files: {
				"bad.md": "# Tool-smoke Fixture\n\nOne title, nothing broken.\n",
			},
		},
		ignored: {
			files: { ".markdownlint-cli2.jsonc": '{ "ignores": ["bad.md"] }\n' },
		},
		broken: {
			files: {
				"bad.md": "# Tool-smoke Fixture\n\nOne title, nothing broken.\n",
				".markdownlint-cli2.jsonc": "{ broken\n",
			},
		},
		autofix: { row: "markdown" },
	},
	shellcheck: {
		row: "shell",
		rule: "SC2086",
		fixed: {
			files: { "bad.sh": '#!/bin/bash\nfor f in ./*; do\n  echo "$f"\ndone\n' },
		},
		ignored: { none: "shellcheck has no setting that excludes a file" },
		broken: {
			files: {
				"bad.sh": '#!/bin/bash\nfor f in ./*; do\n  echo "$f"\ndone\n',
				".shellcheckrc": "disable=not-a-code\nbroken line\n",
			},
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	shfmt: {
		row: "shell",
		rule: "shfmt-unformatted",
		fixed: {
			files: { "bad.sh": '#!/bin/bash\nfor f in ./*; do\n  echo "$f"\ndone\n' },
		},
		ignored: {
			files: {
				".editorconfig":
					"root = true\n\n[*.sh]\nindent_style = space\nindent_size = 2\n\n[bad.sh]\nignore = true\n",
			},
		},
		broken: {
			none: "a line of .editorconfig that does not parse is skipped without a word",
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	stylelint: {
		row: "css",
		rule: "color-no-invalid-hex",
		fixed: { files: { "bad.css": "a {\n  color: #fff;\n}\n" } },
		ignored: { files: { ".stylelintignore": "bad.css\n" } },
		broken: {
			files: {
				"bad.css": "a {\n  color: #fff;\n}\n",
				".stylelintrc.json": "{ broken\n",
			},
		},
		autofix: { row: "css" },
	},
	htmlhint: {
		row: "html",
		rule: "tag-pair",
		fixed: {
			files: {
				"bad.html":
					'<!DOCTYPE html>\n<html lang="en">\n  <head>\n    <title>tool-smoke</title>\n  </head>\n  <body>\n    <div></div>\n  </body>\n</html>\n',
			},
		},
		ignored: { none: "htmlhint reads no ignore file or ignore key" },
		broken: {
			files: {
				"bad.html":
					'<!DOCTYPE html>\n<html lang="en">\n  <head>\n    <title>tool-smoke</title>\n  </head>\n  <body>\n    <div></div>\n  </body>\n</html>\n',
				".htmlhintrc": "{ broken\n",
			},
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	taplo: {
		row: "toml",
		rule: "taplo/error",
		fixed: { files: { "bad.toml": '[package]\nname = "demo"\n' } },
		ignored: { files: { "taplo.toml": 'exclude = ["bad.toml"]\n' } },
		broken: {
			files: {
				"bad.toml": '[package]\nname = "demo"\n',
				"taplo.toml": "exclude = [\n",
			},
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	sqlfluff: {
		row: "sql",
		rule: "LT09",
		fixed: { files: { "bad.sql": "SELECT\n    a,\n    b\nFROM mytable\n" } },
		ignored: { files: { ".sqlfluffignore": "bad.sql\n" } },
		broken: {
			files: {
				"bad.sql": "SELECT\n    a,\n    b\nFROM mytable\n",
				".sqlfluff": "[sqlfluff\n",
			},
		},
		autofix: { row: "sql" },
	},
	hadolint: {
		row: "dockerfile",
		rule: "DL1000",
		fixed: { files: { Dockerfile: "FROM ubuntu:24.04\nCOPY app /app\n" } },
		ignored: { none: "hadolint ignores rules, never files" },
		broken: {
			files: {
				Dockerfile: "FROM ubuntu:24.04\nCOPY app /app\n",
				".hadolint.yaml": "ignored: [\n",
			},
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	tflint: {
		row: "terraform",
		rule: "terraform_required_version",
		fixed: {
			files: {
				"bad.tf":
					'terraform {\n  required_version = ">= 1.0"\n}\n\noutput "greeting" {\n  value = "hello"\n}\n',
			},
		},
		ignored: { none: "tflint has no setting that excludes a file" },
		broken: {
			files: {
				"bad.tf":
					'terraform {\n  required_version = ">= 1.0"\n}\n\noutput "greeting" {\n  value = "hello"\n}\n',
				".tflint.hcl": "plugin {\n",
			},
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"go-vet": {
		row: "go",
		fixed: {
			files: {
				"bad.go":
					'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Printf("%d\\n", 1)\n}\n',
			},
		},
		ignored: { none: "go vet has no setting that excludes a file" },
		broken: {
			files: {
				"bad.go":
					'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Printf("%d\\n", 1)\n}\n',
				"go.mod": "not a module file\n",
			},
			// go vet exits 1 with prose and no diagnostic line.
			didNotRun: true,
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	psscriptanalyzer: {
		row: "powershell",
		fixed: { files: { "bad.ps1": 'Write-Output "done"\n' } },
		ignored: { none: "PSScriptAnalyzer settings exclude rules, never files" },
		broken: {
			files: {
				"bad.ps1": 'Write-Output "done"\n',
				"PSScriptAnalyzerSettings.psd1": "@{\n",
			},
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"rust-clippy": {
		row: "rust",
		rule: "E0308",
		alsoPlanted: {
			"test-target": {
				file: "tests/it.rs",
				files: {
					"src/main.rs": 'fn main() {\n    println!("ok");\n}\n',
					"tests/it.rs":
						'#[test]\nfn broken() {\n    let x: i32 = "no";\n    let _ = x;\n}\n',
				},
			},
		},
		fixed: {
			files: { "src/main.rs": 'fn main() {\n    println!("ok");\n}\n' },
		},
		ignored: { none: "clippy has no setting that excludes a file" },
		broken: {
			files: {
				"src/main.rs": 'fn main() {\n    println!("ok");\n}\n',
				"clippy.toml": "too-many-arguments-threshold =\n",
			},
		},
		autofix: { row: "rust" },
	},
	"dotnet-build": {
		row: "csharp",
		rule: "CS0029",
		fixed: {
			files: {
				"Program.cs":
					"class Program\n{\n    static void Main()\n    {\n        System.Console.WriteLine(1);\n    }\n}\n",
			},
		},
		ignored: {
			files: {
				"toolsmoke.csproj":
					'<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net8.0</TargetFramework>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n  <ItemGroup>\n    <Compile Remove="Program.cs" />\n  </ItemGroup>\n</Project>\n',
			},
		},
		broken: {
			files: {
				"Program.cs":
					"class Program\n{\n    static void Main()\n    {\n        System.Console.WriteLine(1);\n    }\n}\n",
				"toolsmoke.csproj": '<Project Sdk="Microsoft.NET.Sdk">\n',
			},
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"zig-check": {
		row: "zig",
		rule: "zig-error",
		fixed: { files: { "bad.zig": "pub fn main() void {}\n" } },
		ignored: { none: "zig has no setting that excludes a file" },
		broken: { none: "zig reads no configuration file" },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	javac: {
		row: "java",
		rule: "compile",
		fixed: {
			files: {
				"Bad.java":
					"public class Bad {\n    public static void main(String[] args) {\n        System.out.println(1);\n    }\n}\n",
			},
		},
		ignored: { none: "javac has no setting that excludes a file" },
		broken: { none: "javac reads no configuration file" },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"dart-analyze": {
		row: "dart",
		rule: "INVALID_ASSIGNMENT",
		fixed: { files: { "bad.dart": "void main() {\n  print(1);\n}\n" } },
		ignored: {
			files: {
				"analysis_options.yaml": "analyzer:\n  exclude:\n    - bad.dart\n",
			},
		},
		broken: {
			files: {
				"bad.dart": "void main() {\n  print(1);\n}\n",
				"analysis_options.yaml": "analyzer: [\n",
			},
		},
		autofix: { row: "dart" },
	},
	"php-lint": {
		row: "php",
		rule: "syntax",
		fixed: { files: { "syntax-error.php": '<?php\necho "ok";\n' } },
		ignored: { none: "php -l has no setting that excludes a file" },
		broken: { none: "php -l reads no project configuration" },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	rubocop: {
		row: "ruby",
		rule: "Lint/Syntax",
		fixed: { files: { "bad.rb": "# frozen_string_literal: true\n\nputs 1\n" } },
		ignored: {
			files: { ".rubocop.yml": "AllCops:\n  Exclude:\n    - bad.rb\n" },
		},
		broken: {
			files: {
				"bad.rb": "# frozen_string_literal: true\n\nputs 1\n",
				".rubocop.yml": "AllCops: [\n",
			},
		},
		autofix: { row: "ruby" },
	},
	ktlint: {
		row: "kotlin",
		rule: "standard:op-spacing",
		fixed: {
			files: {
				"Bad.kt":
					'fun main() {\n    val greeting = "hello"\n    println(greeting)\n}\n',
			},
		},
		ignored: {
			files: {
				".editorconfig": "root = true\n\n[Bad.kt]\nktlint = disabled\n",
			},
		},
		broken: {
			files: {
				"Bad.kt":
					'fun main() {\n    val greeting = "hello"\n    println(greeting)\n}\n',
				".editorconfig": "root = true\n\n[*.kt\n",
			},
		},
		autofix: { row: "kotlin-ktlint" },
	},
	"gleam-check": {
		row: "gleam",
		rule: "gleam-check",
		fixed: { files: { "src/smoke.gleam": "pub fn main() -> Int {\n  1\n}\n" } },
		ignored: { none: "gleam has no setting that excludes a file" },
		broken: {
			files: {
				"src/smoke.gleam": "pub fn main() -> Int {\n  1\n}\n",
				"gleam.toml": "name = \n",
			},
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"cue-vet": {
		row: "cue-vet",
		rule: "vet",
		fixed: { files: { "bad.cue": "package smoke\n\na: int & 1\n" } },
		ignored: { none: "cue has no setting that excludes a file" },
		broken: {
			files: {
				"bad.cue": "package smoke\n\na: int & 1\n",
				"cue.mod/module.cue": "module: [\n",
			},
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"elixir-check": {
		row: "elixir",
		rule: "error",
		fixed: {
			files: {
				"bad.ex": "defmodule Smoke do\n  def greet do\n    :ok\n  end\nend\n",
			},
		},
		ignored: { none: "the Elixir compiler reads no per-file ignore setting" },
		broken: {
			files: {
				"bad.ex": "defmodule Smoke do\n  def greet do\n    :ok\n  end\nend\n",
				"mix.exs": "defmodule Smoke.MixProject do\n",
			},
		},
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
};

/**
 * A skipped row of a local run fails unless it is listed here, with why the
 * image cannot hold the tool. Keyed by linter, for every event of it. GitHub's
 * runner has every tool, so nothing is excused there.
 */
export const DECLARED_SKIPS = {
	psscriptanalyzer:
		"the local image has pwsh without the PSScriptAnalyzer module",
};

/**
 * Defects the nightly knows. Keyed `<linter>/<event>`, or
 * `<linter>/planted:<row>`. A listed event that passes reds as stale.
 */
export const KNOWN_DEFECTS = {
	"cue-vet/broken": 6735,
	"htmlhint/broken": 6735,
	"dart-analyze/broken": 6735,
	"elixir-check/planted": 6735,
	"hadolint/broken": 6735,
	"taplo/broken": 6735,
	"ktlint/ignored": 6735,
	"psscriptanalyzer/broken": 6735,
};

/** The linter names `--linters=` takes. */
export const linterNames = () => Object.keys(LINTER_EVENTS);

/** The one reading of "checked and clean". */
export const readsClean = (seen) =>
	seen?.status === "succeeded" &&
	!seen.inconclusive &&
	seen.diagnostics.length === 0;

/** What a runner said, in the words an agent would read it in. */
export function describeObservation(seen) {
	if (!seen) return "the runner did not run";
	if (readsClean(seen))
		return "reads checked and clean (succeeded, 0 findings)";
	const { status, failureKind, skipReason, skipFault, diagnostics } = seen;
	const why = [failureKind, skipFault, skipReason].filter(Boolean).join("/");
	const rules = [...new Set(diagnostics.map((d) => d.rule ?? "?"))]
		.slice(0, 4)
		.join(", ");
	return `${status}${why ? ` (${why})` : ""}${seen.inconclusive ? ", inconclusive" : ""}, ${diagnostics.length} findings${rules ? ` [${rules}]` : ""}`;
}

const verdict = (kind, detail) => ({ kind, detail });

/**
 * What a runner may say that proves the tool read the file or refused it. Every
 * other cause (absent, timed out, crashed, a new one) proves nothing.
 */
const ANSWERS = {
	failed: new Set([
		"blocking_diagnostics",
		"parser_error",
		"unconfirmed_output",
	]),
	skipped: new Set([
		"no-files-matched",
		"probe-rejected",
		"build-failed",
		"rejected-invocation",
	]),
};

/**
 * Whether one observation is an answer from the tool. A row whose tool ends
 * without a word on a broken config declares `didNotRun`; a timeout then passes
 * that row too, because both read `did-not-run`.
 */
function answered(seen, mayNotRun) {
	if (!seen) return false;
	if (seen.status === "succeeded") return !seen.inconclusive;
	const cause =
		seen.status === "skipped"
			? (seen.skipFault ?? seen.skipReason)
			: seen.failureKind;
	return (
		(mayNotRun && cause === "did-not-run") ||
		(ANSWERS[seen.status]?.has(cause) ?? false)
	);
}

/**
 * Judge one observation. `kind` is `ok`, `wrong` (the tool answered and the
 * answer is not the right one) or `skip` (nothing was proven). Only `wrong` can
 * be a known defect.
 */
export function judgeEvent(
	event,
	seen,
	{ rule, proven = true, didNotRun = false, sameRule = false } = {},
) {
	const said = describeObservation(seen);
	if (!answered(seen, didNotRun)) return verdict("skip", said);
	const linted =
		seen.status === "succeeded" || seen.failureKind === "blocking_diagnostics";
	const foundPlanted =
		linted &&
		seen.diagnostics.some((d) => rule === undefined || d.rule === rule);
	if (event === "planted") {
		return foundPlanted
			? verdict("ok", said)
			: verdict("wrong", `expected ${rule ?? "a finding"}; got ${said}`);
	}
	if (event === "fixed")
		return readsClean(seen) ? verdict("ok", said) : verdict("wrong", said);
	// ignored, broken: not reading clean proves nothing if the tool never could.
	if (!proven)
		return verdict(
			"skip",
			"the linter did not read its corrected file clean, so this proves nothing",
		);
	if (event === "broken" && !sameRule && rule !== undefined && foundPlanted)
		return verdict(
			"wrong",
			`the tool dropped the broken config and used its defaults: ${said}`,
		);
	return readsClean(seen) ? verdict("wrong", said) : verdict("ok", said);
}

/** Judge an autofix run: the file must hold exactly the expected bytes. */
export function judgeAutofix({ attempted, after, expected, skipReason }) {
	if (!attempted)
		return verdict(
			"skip",
			`no autofix attempted${skipReason ? ` (${skipReason})` : ""}`,
		);
	if (after === expected)
		return verdict("ok", "the finding is gone, the rest is byte-identical");
	return verdict(
		"wrong",
		`the file is not the expected one: ${JSON.stringify(after).slice(0, 160)}`,
	);
}

/** The row state of a judgement, after the declared skips and known defects. */
export function declare(
	linter,
	event,
	judged,
	{ skips = DECLARED_SKIPS, known = KNOWN_DEFECTS } = {},
) {
	// A crash of the harness or a runner is no answer a listed defect covers.
	if (judged.kind === "threw")
		return { state: "fail", detail: `FAIL ${judged.detail}` };
	if (judged.kind === "skip") {
		if (Object.hasOwn(skips, linter))
			return { state: "skip", detail: `declared: ${skips[linter]}` };
		return { state: "fail", detail: `FAIL skipped: ${judged.detail}` };
	}
	const key = `${linter}/${event}`;
	const issue = Object.hasOwn(known, key) ? known[key] : undefined;
	if (issue === undefined)
		return judged.kind === "ok"
			? { state: "pass", detail: judged.detail }
			: { state: "fail", detail: `FAIL ${judged.detail}` };
	return judged.kind === "wrong"
		? {
				state: "known-defect",
				detail: `known defect #${issue}: ${judged.detail}`,
			}
		: {
				state: "fail",
				detail: `FAIL stale: known defect #${issue} now passes; remove the entry`,
			};
}
