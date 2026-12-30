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
 *   absent   with the tool not findable, the runner says `not-installed`
 *
 * An event a tool cannot have is `{ none: "<reason>" }`. An event is otherwise
 * `{ files: { "<path in the row's directory>": "<content>" } }`, written over a
 * copy of the fixture; `ignored` and `broken` pair their config with a file.
 * The file of a `broken` row must read clean under the tool's own defaults, or
 * a dropped config looks like an answer. `absent` is `{ hide: [<command>] }`
 * for every linter pi-lens does not install itself: the commands the runner
 * would find it by, or for a linter reached through a runtime (`go vet`,
 * `cargo clippy`, `dotnet`, `mix credo`) the runtime.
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { none: "pi-lens installs the tool itself" },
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
			didNotRun: "exited 1 with no output: go: errors parsing go.mod",
		},
		absent: { hide: ["go"] },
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
		absent: { hide: ["pwsh", "powershell"] },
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
		absent: { hide: ["cargo"] },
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
		absent: { hide: ["dotnet"] },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"zig-check": {
		row: "zig",
		rule: "zig-error",
		fixed: { files: { "bad.zig": "pub fn main() void {}\n" } },
		ignored: { none: "zig has no setting that excludes a file" },
		broken: { none: "zig reads no configuration file" },
		absent: { hide: ["zig"] },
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
		absent: { hide: ["javac"] },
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
		absent: { hide: ["dart"] },
		autofix: { row: "dart" },
	},
	"php-lint": {
		row: "php",
		rule: "syntax",
		fixed: { files: { "syntax-error.php": '<?php\necho "ok";\n' } },
		ignored: { none: "php -l has no setting that excludes a file" },
		broken: { none: "php -l reads no project configuration" },
		absent: { hide: ["php"] },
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
		absent: { hide: ["rubocop", "bundle"] },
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
		absent: { none: "pi-lens installs the tool itself" },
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
		absent: { hide: ["gleam"] },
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
		absent: { hide: ["cue"] },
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
		absent: { hide: ["mix", "elixirc"] },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	actionlint: {
		row: "actionlint",
		rule: "expression",
		fixed: {
			files: {
				".github/workflows/ci.yml":
					"name: ci\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
			},
		},
		ignored: { none: "actionlint ignores messages by pattern, never files" },
		broken: {
			files: {
				".github/workflows/ci.yml":
					"name: ci\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
				".github/actionlint.yaml": "self-hosted-runner: [\n",
			},
		},
		absent: { none: "pi-lens installs the tool itself" },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"biome-check-json": {
		row: "biome-check",
		rule: "lint/correctness/noUnusedVariables",
		fixed: { files: { "bad.js": 'console.log("hello");\n' } },
		ignored: {
			files: {
				"biome.json": '{ "files": { "includes": ["**", "!bad.js"] } }\n',
			},
		},
		broken: {
			files: {
				"bad.js": 'console.log("hello");\n',
				"biome.json": "{ broken\n",
			},
		},
		absent: { none: "pi-lens installs the tool itself" },
		autofix: { row: "javascript" },
	},
	"cpp-check": {
		row: "cpp-check",
		rule: "error",
		fixed: {
			files: { "main.cpp": "int gate_seed = 1;\nint main() { return 0; }\n" },
		},
		ignored: {
			none: "the compiler syntax check has no setting that excludes a file",
		},
		broken: { none: "the compiler syntax check reads no configuration file" },
		absent: { hide: ["clang", "gcc", "cc", "clang++", "g++", "c++", "cl"] },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	credo: {
		row: "credo",
		rule: "Credo.Check.Warning.IoInspect",
		fixed: {
			files: {
				"lib/bad.ex":
					"defmodule Smoke do\n  @moduledoc false\n  def greet(name) do\n    name\n  end\nend\n",
			},
		},
		ignored: {
			files: {
				".credo.exs":
					'%{configs: [%{name: "default", files: %{included: ["lib/"], excluded: ["lib/bad.ex"]}}]}\n',
			},
		},
		broken: {
			files: {
				"lib/bad.ex":
					"defmodule Smoke do\n  @moduledoc false\n  def greet(name) do\n    name\n  end\nend\n",
				".credo.exs": "%{configs: [\n",
			},
		},
		absent: { hide: ["mix"] },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	detekt: {
		row: "detekt",
		rule: "ForbiddenComment",
		fixed: { files: { "Bad.kt": 'fun main() {\n    println("ok")\n}\n' } },
		ignored: {
			none: "detekt excludes rules per path, never a file from the run",
		},
		broken: {
			files: {
				"Bad.kt": 'fun main() {\n    println("ok")\n}\n',
				"detekt.yml": "style: [\n",
			},
		},
		absent: { hide: ["detekt"] },
		autofix: {
			none: "detekt's autofix needs the detekt-formatting plugin, which the nightly does not install",
		},
	},
	eslint: {
		row: "eslint",
		rule: "no-unused-vars",
		fixed: { files: { "bad.js": 'console.log("hello");\n' } },
		ignored: {
			files: {
				"eslint.config.js":
					'module.exports = [{ ignores: ["bad.js"] }, { files: ["**/*.js"], rules: { "no-unused-vars": "error" } }];\n',
			},
		},
		broken: {
			files: {
				"bad.js": 'console.log("hello");\n',
				"eslint.config.js": "module.exports = [\n",
			},
		},
		absent: { hide: ["eslint"] },
		autofix: { row: "javascript-eslint" },
	},
	"fish-indent": {
		row: "fish-indent",
		rule: "fish-indent-unformatted",
		fixed: { files: { "unformatted.fish": "if true\n    echo hi\nend\n" } },
		ignored: { none: "fish_indent has no setting that excludes a file" },
		broken: { none: "fish_indent reads no configuration file" },
		absent: { hide: ["fish_indent"] },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"golangci-lint": {
		row: "golangci-lint",
		rule: "errcheck",
		fixed: {
			files: {
				"bad.go":
					'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("ok")\n}\n',
			},
		},
		ignored: {
			files: {
				".golangci.yml":
					'version: "2"\nlinters:\n  exclusions:\n    paths:\n      - bad.go\n',
			},
		},
		broken: {
			files: {
				"bad.go":
					'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("ok")\n}\n',
				".golangci.yml": "version: [\n",
			},
		},
		absent: { none: "pi-lens installs the tool itself" },
		autofix: { row: "go" },
	},
	"helm-render": {
		row: "helm-render",
		rule: "render-failed",
		fixed: {
			files: {
				"templates/bad.yaml":
					"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Values.replicas | quote }}\n",
			},
		},
		ignored: { files: { ".helmignore": "templates/bad.yaml\n" } },
		broken: {
			files: {
				"templates/bad.yaml":
					"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Values.replicas | quote }}\n",
				"Chart.yaml": "apiVersion: [\n",
			},
			sameRule: true,
		},
		absent: { none: "pi-lens installs the tool itself" },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	mypy: {
		row: "mypy",
		rule: "return-value",
		fixed: {
			files: {
				"bad.py":
					'"""Clean."""\n\n\ndef greet(name: str) -> str:\n    return "hello " + name\n\n\ngreet("x")\n',
			},
		},
		ignored: { files: { "mypy.ini": "[mypy]\nexclude = bad\\.py\n" } },
		broken: {
			files: {
				"bad.py":
					'"""Clean."""\n\n\ndef greet(name: str) -> str:\n    return "hello " + name\n\n\ngreet("x")\n',
				"mypy.ini": "[mypy]\nplugins = no_such_plugin\n",
			},
			// mypy stops before checking.
			didNotRun: 'Error importing plugin "no_such_plugin"',
		},
		absent: { none: "pi-lens installs the tool itself" },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	phpstan: {
		row: "phpstan",
		rule: "return.type",
		fixed: {
			files: {
				"bad.php":
					"<?php\nfunction greet(string $name): string\n{\n    return $name;\n}\n\necho greet('world');\n",
			},
		},
		// phpstan exits 1 with "No files found to analyse.".
		ignored: {
			files: {
				"phpstan.neon":
					"parameters:\n    level: 5\n    excludePaths:\n        - bad.php\n",
			},
			didNotRun: "exited 1 with no output: Note: Using configuration file",
		},
		// phpstan exits 1 with prose and no report.
		broken: {
			files: {
				"bad.php":
					"<?php\nfunction greet(string $name): string\n{\n    return $name;\n}\n\necho greet('world');\n",
				"phpstan.neon": "parameters: [\n",
			},
			didNotRun: "exited 1 with no output: Note: Using configuration file",
		},
		absent: { hide: ["phpstan"] },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"prisma-validate": {
		row: "prisma-validate",
		rule: "schema",
		fixed: {
			files: {
				"schema.prisma":
					'datasource db {\n  provider = "postgresql"\n}\n\nmodel User {\n  id Int @id\n}\n',
			},
		},
		ignored: {
			none: "prisma validate has no setting that excludes the schema it is given",
		},
		broken: {
			files: {
				"schema.prisma":
					'datasource db {\n  provider = "postgresql"\n}\n\nmodel User {\n  id Int @id\n}\n',
				"prisma.config.ts": "export default {\n",
			},
		},
		absent: { hide: ["prisma"] },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	pyright: {
		row: "pyright",
		rule: "reportReturnType",
		fixed: {
			files: {
				"bad.py":
					'"""Clean."""\n\n\ndef greet(name: str) -> str:\n    return "hello " + name\n\n\ngreet("x")\n',
			},
		},
		ignored: { files: { "pyrightconfig.json": '{ "exclude": ["bad.py"] }\n' } },
		broken: {
			files: {
				"bad.py":
					'"""Clean."""\n\n\ndef greet(name: str) -> str:\n    return "hello " + name\n\n\ngreet("x")\n',
				"pyrightconfig.json": "{ broken\n",
			},
		},
		absent: { none: "pi-lens installs the tool itself" },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	spellcheck: {
		row: "spellcheck",
		rule: "typo",
		fixed: {
			files: { "notes.md": "# Release notes\n\nWe receive the payload.\n" },
		},
		ignored: {
			files: { "_typos.toml": '[files]\nextend-exclude = ["notes.md"]\n' },
		},
		broken: {
			files: {
				"notes.md": "# Release notes\n\nWe receive the payload.\n",
				"_typos.toml": "[files\n",
			},
		},
		absent: { hide: ["typos"] },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	spotbugs: {
		row: "spotbugs",
		rule: "ES_COMPARING_PARAMETER_STRING_WITH_EQ",
		fixed: {
			files: {
				"Bad.java":
					"public class Bad {\n\tpublic static boolean same(String a, String b) {\n\t\treturn a.equals(b);\n\t}\n}\n",
			},
		},
		ignored: {
			none: "pi-lens passes SpotBugs no setting that excludes a class",
		},
		broken: { none: "pi-lens passes SpotBugs no configuration file" },
		absent: { none: "pi-lens installs the tool itself" },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	swiftlint: {
		row: "swiftlint",
		rule: "trailing_semicolon",
		fixed: { files: { "bad.swift": "let value = 1\nlet other: Int = 2\n" } },
		ignored: { files: { ".swiftlint.yml": "excluded:\n  - bad.swift\n" } },
		broken: {
			files: {
				"bad.swift": "let value = 1\nlet other: Int = 2\n",
				".swiftlint.yml": "disabled_rules: [\n",
			},
		},
		absent: { none: "pi-lens installs the tool itself" },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	terragrunt: {
		row: "terragrunt",
		fixed: {
			files: { "terragrunt.hcl": 'terraform {\n  source = "./module"\n}\n' },
		},
		ignored: {
			none: "terragrunt hcl validate has no setting that excludes a file",
		},
		broken: {
			none: "terragrunt reads no configuration beside the file it validates",
		},
		absent: { none: "pi-lens installs the tool itself" },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"trivy-config": {
		row: "trivy-config",
		fixed: {
			files: {
				"bad.yaml":
					"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ok\ndata:\n  key: value\n",
			},
		},
		ignored: {
			files: { "trivy.yaml": "scan:\n  skip-files:\n    - bad.yaml\n" },
		},
		broken: {
			files: {
				"bad.yaml":
					"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ok\ndata:\n  key: value\n",
				"trivy.yaml": "scan: [\n",
			},
		},
		absent: { none: "pi-lens installs the tool itself" },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	vale: {
		row: "vale",
		rule: "pi-lens.NoPlease",
		fixed: {
			files: {
				"bad.md":
					"# Tool-smoke fixture\n\nRun the command and read the output.\n",
			},
		},
		ignored: { none: "vale has no setting that excludes a file" },
		// vale exits 2 with an error object and no report.
		broken: {
			files: {
				"bad.md":
					"# Tool-smoke fixture\n\nRun the command and read the output.\n",
				".vale.ini": "StylesPath = missing\n[*.md\n",
			},
			didNotRun: "exited 2 with no output: {",
		},
		absent: { hide: ["vale"] },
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
	swiftlint:
		"swiftlint needs a Swift toolchain, which the local volume holds only after an LSP run",
};

/**
 * Defects the nightly knows. Keyed `<linter>/<event>`, or
 * `<linter>/planted:<row>`. A listed event that passes reds as stale.
 */
export const KNOWN_DEFECTS = {
	"psscriptanalyzer/broken": 6735,
	"swiftlint/broken": 6735,
};

/**
 * Registered dispatch runners that have no events, and why. Every other
 * registered runner needs an entry in `LINTER_EVENTS`.
 */
export const NOT_LINTERS = {
	lsp: "the language-server layers of this nightly ask it",
	"tree-sitter": "pi-lens's own rules in process: no external tool",
	"fact-rules": "pi-lens's own rules in process: no external tool",
	"ast-grep-napi": "pi-lens's own rules in process: no external tool",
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
		"config-rejected",
	]),
};

/**
 * Whether one observation is an answer from the tool. A tool that stops before
 * it checks reads `did-not-run`, as a killed one does. Its row declares in
 * `didNotRun` the words the tool prints then; `notRun` is what pi-lens recorded
 * of this event, with the first line of the tool's output.
 */
function answered(seen, didNotRun, notRun = "") {
	if (!seen) return false;
	if (seen.status === "succeeded") return !seen.inconclusive;
	const cause =
		seen.status === "skipped"
			? (seen.skipFault ?? seen.skipReason)
			: seen.failureKind;
	return (
		(didNotRun !== undefined &&
			cause === "did-not-run" &&
			notRun.includes(didNotRun)) ||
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
	{ rule, proven = true, didNotRun, notRun, sameRule = false } = {},
) {
	const said = describeObservation(seen);
	// absent: no tool answers, so the one right verdict is named outright.
	if (event === "absent") {
		if (!seen) return verdict("skip", said);
		return seen.status === "skipped" &&
			seen.skipReason === "not-installed" &&
			!seen.skipFault &&
			seen.diagnostics.length === 0
			? verdict("ok", said)
			: verdict("wrong", `expected skipped (not-installed); got ${said}`);
	}
	if (!answered(seen, didNotRun, notRun))
		return verdict("skip", notRun ? `${said}: ${notRun}` : said);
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
