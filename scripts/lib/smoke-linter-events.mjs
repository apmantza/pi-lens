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
 *   awkward  the planted finding in a file under `build/`, in folders with a
 *            space and brackets, with a leading-dash name where allowed
 *   above    the config in the project root and the file in a nested package:
 *            the rule it turns off is off and the other one is told
 * and every event leaves the row's folder as it found it (the `folder` row).
 *
 * `planted` and `awkward` also compare the line, the severity and the blocking
 * state. Each expectation names the tool output or doc it comes from, never what
 * pi-lens prints.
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
		above: {
			control: { ".yamllint": "extends: default\n" },
			file: "pkg/bad.yaml",
			rule: "key-duplicates",
			off: { rule: "trailing-spaces" },
			files: {
				"pkg/package.json": '{ "name": "pkg" }\n',
				".yamllint": "extends: default\nrules:\n  trailing-spaces: disable\n",
				"pkg/bad.yaml": "---\nservice:\n  name: demo \n  name: demo\n",
			},
			from: "yamllint looks for .yamllint in the working directory and its parents",
		},
		planted: {
			line: 5,
			severity: "error",
			source: "`yamllint -f parsable`: [error]",
		},
		otherPlanted: {
			"yaml-cwd": {
				line: 2,
				severity: "error",
				source: "`yamllint -f parsable`: [error]",
			},
			"yaml-nested-config": {
				line: 2,
				severity: "error",
				source: "`yamllint -f parsable`: [error]",
			},
		},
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
		above: {
			control: { "ruff.toml": "[lint]\n" },
			file: "pkg/bad.py",
			rule: "F401",
			off: { rule: "F841" },
			files: {
				"pkg/pyproject.toml": '[project]\nname = "pkg"\nversion = "0"\n',
				"ruff.toml": '[lint]\nignore = ["F841"]\n',
				"pkg/bad.py":
					'"""Nested."""\n\nimport os\n\n\ndef add(a):\n    unused = 1\n    return a\n',
			},
			from: "ruff uses the closest config file in the parent directories",
		},
		planted: {
			line: 3,
			severity: "warning",
			source:
				"`ruff check --output-format=json` (0.17.8) says error; no project config, so parseRuffJson warns on F401 (#6815)",
		},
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
		awkward: { at: "templates/[1] sub dir/-bad.yaml" },
		above: { none: "helm reads a chart's own values and no config above it" },
		planted: {
			line: 5,
			severity: "error",
			source: "`helm lint`: [ERROR] ... bad.yaml:5",
		},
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
		above: {
			control: { ".oxlintrc.json": '{ "rules": { "no-debugger": "warn" } }\n' },
			file: "pkg/bad.js",
			rule: "no-unused-vars",
			off: { rule: "no-debugger" },
			files: {
				"pkg/package.json": '{ "name": "pkg" }\n',
				".oxlintrc.json": '{ "rules": { "no-debugger": "off" } }\n',
				"pkg/bad.js": "const unused = 42;\ndebugger;\n",
			},
			from: "oxlint looks for .oxlintrc.json in the parent directories",
		},
		planted: {
			line: 2,
			severity: "warning",
			source: '`oxlint --format=json`: "severity": "warning"',
		},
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
		above: {
			none: "markdownlint-cli2 reads configuration from the working directory and below, never above it",
		},
		planted: {
			line: 3,
			severity: "warning",
			source:
				"`markdownlint-cli2` 0.25: `bad.md:3 error MD025`; every rule is an error by default, so a style rule stays a warning",
		},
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
		above: {
			control: { ".shellcheckrc": "\n" },
			file: "pkg/bad.sh",
			rule: "SC2086",
			off: { rule: "SC2164" },
			files: {
				".shellcheckrc": "disable=SC2164\n",
				"pkg/bad.sh":
					"#!/bin/bash\ncd /tmp\nfor f in ./*; do\n  echo $f\ndone\n",
			},
			from: "shellcheck searches the script's directory and its parents for .shellcheckrc",
		},
		planted: {
			line: 6,
			severity: "info",
			source: '`shellcheck -f gcc`: "note", the `info` level of -f json',
		},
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
		above: {
			none: "shfmt has one finding id: .editorconfig picks a style and turns no rule off",
		},
		planted: {
			line: 6,
			source: "`shfmt -d` prints a diff at line 6; it has no levels",
		},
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
		above: {
			control: {
				".stylelintrc.json":
					'{ "rules": { "color-no-invalid-hex": true, "block-no-empty": true } }\n',
			},
			file: "pkg/bad.css",
			rule: "color-no-invalid-hex",
			off: { rule: "block-no-empty" },
			files: {
				"pkg/package.json": '{ "name": "pkg" }\n',
				".stylelintrc.json":
					'{ "rules": { "color-no-invalid-hex": true, "block-no-empty": null } }\n',
				"pkg/bad.css": "a {\n  color: #zzz;\n}\nb {}\n",
			},
			from: "stylelint searches from the file's directory upwards",
		},
		planted: {
			line: 3,
			severity: "error",
			source: '`stylelint -f json`: "severity": "error"',
		},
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
		above: {
			control: {
				".htmlhintrc": '{ "tag-pair": true, "attr-lowercase": true }\n',
			},
			file: "pkg/bad.html",
			rule: "tag-pair",
			off: { rule: "attr-lowercase" },
			files: {
				".htmlhintrc": '{ "tag-pair": true, "attr-lowercase": false }\n',
				"pkg/bad.html":
					'<!DOCTYPE html>\n<html lang="en">\n  <head>\n    <title>nested</title>\n  </head>\n  <body>\n    <div CLASS="a">\n  </body>\n</html>\n',
			},
			from: "htmlhint looks for .htmlhintrc in the target's directory and its parents",
		},
		planted: {
			line: 12,
			severity: "error",
			source: '`htmlhint -f json`: "type": "error"',
		},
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
		above: { none: "`taplo lint` has no rule to turn off: it reports errors" },
		planted: {
			line: 2,
			severity: "error",
			source: "`taplo lint`: `error: invalid TOML` at 2:9",
		},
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
		above: {
			control: { ".sqlfluff": "[sqlfluff]\ndialect = ansi\n" },
			file: "pkg/bad.sql",
			rule: "LT09",
			off: { rule: "CP01" },
			files: {
				".sqlfluff": "[sqlfluff]\ndialect = ansi\nexclude_rules = CP01\n",
				"pkg/bad.sql": "SELECT a, b\nfrom mytable\n",
			},
			from: "sqlfluff layers the config files from the working directory down to the file",
		},
		planted: {
			line: 3,
			severity: "warning",
			source:
				'`sqlfluff lint -f json`: "warning": false for every rule by default, so a style rule stays a warning',
		},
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
		awkward: { at: "[1] sub dir/Dockerfile" },
		above: {
			none: "hadolint looks for its config in the working directory and the user's config directory, never above",
		},
		planted: {
			line: 6,
			severity: "error",
			source: '`hadolint -f json`: "level": "error"',
		},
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
		above: {
			none: "tflint reads .tflint.hcl from the directory it runs in and the home directory, never above",
		},
		planted: {
			line: 1,
			severity: "warning",
			source: "`tflint --format=compact`: `Warning -`",
		},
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
		// Go itself refuses a leading dash, and a space or bracket in a
		// package path: "invalid input file name", "malformed import path".
		awkward: { at: "bad.go" },
		above: { none: "go vet reads no configuration file" },
		planted: {
			line: 8,
			source:
				"`go vet`: `vet: ./bad.go:8:21`, a type error that fails the build; `go vet` prints no level",
		},
		otherPlanted: {
			"go-vet-broken-sibling": {
				line: 6,
				source:
					"`go vet bad.go`: `bad.go:6:14: fmt.Printf format %d has arg`; the package run stops at a type error of `broken.go`",
			},
		},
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
		above: {
			none: "PSScriptAnalyzer takes settings by -Settings and searches no parent directory",
		},
		planted: {
			line: 3,
			severity: "warning",
			source:
				"PSScriptAnalyzer docs: PSUseDeclaredVarsMoreThanAssignments, severity Warning",
		},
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
		awkward: { at: "src/main.rs" },
		above: {
			// A workspace member: cargo names its spans from the workspace root.
			control: { "clippy.toml": "" },
			file: "pkg/src/main.rs",
			rule: "unused_variables",
			off: { rule: "clippy::too_many_arguments" },
			files: {
				"Cargo.toml":
					'[package]\nname = "toolsmoke"\nversion = "0.1.0"\nedition = "2021"\n\n[workspace]\nmembers = ["pkg"]\n',
				"clippy.toml": "too-many-arguments-threshold = 20\n",
				"pkg/Cargo.toml":
					'[package]\nname = "pkg"\nversion = "0.1.0"\nedition = "2021"\n',
				"pkg/src/main.rs":
					"fn sum(a: u8, b: u8, c: u8, d: u8, e: u8, f: u8, g: u8, h: u8) -> u8 {\n    a + b + c + d + e + f + g + h\n}\n\nfn main() {\n    let unused = 2;\n    sum(1, 2, 3, 4, 5, 6, 7, 8);\n}\n",
			},
			from: "clippy looks for clippy.toml from the package directory upwards",
		},
		planted: {
			line: 3,
			severity: "error",
			source: "`cargo clippy --message-format=short`: `error[E0308]`",
		},
		row: "rust",
		rule: "E0308",
		alsoPlanted: {
			"test-target": {
				file: "tests/it.rs",
				planted: {
					line: 3,
					severity: "error",
					source: "rustc: `error[E0308]` at tests/it.rs:3",
				},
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
		above: {
			control: { "Directory.Build.props": "<Project />\n" },
			file: "pkg/Nested.cs",
			rule: "CS0029",
			off: { rule: "CS0168" },
			files: {
				"pkg/Nested.csproj":
					'<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n',
				"Directory.Build.props":
					"<Project>\n  <PropertyGroup>\n    <NoWarn>CS0168</NoWarn>\n  </PropertyGroup>\n</Project>\n",
				"pkg/Nested.cs":
					'class Nested\n{\n    void Run()\n    {\n        int unused;\n        int x = "no";\n    }\n}\n',
			},
			from: "MSBuild imports Directory.Build.props from the directories above the project",
		},
		planted: {
			line: 7,
			severity: "error",
			source: "`dotnet build`: `Program.cs(7,17): error CS0029`",
		},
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
		above: { none: "zig reads no configuration file" },
		planted: {
			line: 3,
			severity: "error",
			advisory:
				"zig-check.ts: a single-file compile has no build.zig context, so it cannot prove a blocker",
			source: "`zig ast-check`: `bad.zig:3:11: error`",
		},
		row: "zig",
		rule: "zig-error",
		fixed: { files: { "bad.zig": "pub fn main() void {}\n" } },
		ignored: { none: "zig has no setting that excludes a file" },
		broken: { none: "zig reads no configuration file" },
		absent: { hide: ["zig"] },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	javac: {
		awkward: { at: "[1] sub dir/Bad.java" },
		above: { none: "javac reads no configuration file" },
		planted: {
			line: 4,
			severity: "error",
			advisory:
				"javac.ts: a single-file run has no project classpath, so it cannot prove a blocker",
			source: "`javac`: `Bad.java:4: error`",
		},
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
		above: {
			control: {
				"analysis_options.yaml":
					"analyzer:\n  errors:\n    unused_local_variable: warning\n",
			},
			file: "pkg/bad.dart",
			rule: "INVALID_ASSIGNMENT",
			off: { rule: "UNUSED_LOCAL_VARIABLE" },
			files: {
				"analysis_options.yaml":
					"analyzer:\n  errors:\n    unused_local_variable: ignore\n",
				"pkg/bad.dart":
					'void main() {\n  int x = "no";\n  var unused = 1;\n  print(x);\n}\n',
			},
			from: "dart analyze uses the nearest analysis_options.yaml in the parent directories",
		},
		planted: {
			line: 3,
			severity: "error",
			source: "`dart analyze`: `error - bad.dart:3:11`",
		},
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
		above: { none: "php -l reads no project configuration" },
		planted: {
			line: 6,
			severity: "error",
			source: "`php -l`: `PHP Parse error ... on line 6`",
		},
		row: "php",
		rule: "syntax",
		fixed: { files: { "syntax-error.php": '<?php\necho "ok";\n' } },
		ignored: { none: "php -l has no setting that excludes a file" },
		broken: { none: "php -l reads no project configuration" },
		absent: { hide: ["php"] },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	rubocop: {
		above: {
			control: {
				".rubocop.yml": "Style/FrozenStringLiteralComment:\n  Enabled: true\n",
			},
			file: "pkg/bad.rb",
			rule: "Lint/UselessAssignment",
			off: { rule: "Style/FrozenStringLiteralComment" },
			files: {
				".rubocop.yml": "Style/FrozenStringLiteralComment:\n  Enabled: false\n",
				"pkg/bad.rb": "def greet\n  unused = 1\n  puts 'hello'\nend\n",
			},
			from: "RuboCop looks for .rubocop.yml in the file's directory and its parents",
		},
		planted: {
			line: 6,
			severity: "error",
			source: '`rubocop --format json`: "severity": "fatal", above error',
		},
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
		above: {
			control: { ".editorconfig": "root = true\n" },
			file: "pkg/Bad.kt",
			rule: "standard:op-spacing",
			off: { rule: "standard:no-wildcard-imports" },
			files: {
				".editorconfig":
					"root = true\n\n[*.kt]\nktlint_standard_no-wildcard-imports = disabled\n",
				"pkg/Bad.kt":
					'import java.util.*\n\nfun main() {\n    val greeting="hello"\n    println(greeting + Date())\n}\n',
			},
			from: "ktlint reads .editorconfig from the file's directory and its parents",
		},
		planted: { line: 3, source: "`ktlint` prints `Bad.kt:3:17` and no level" },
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
		awkward: { at: "src/smoke.gleam" },
		above: { none: "gleam has no setting that turns a finding off" },
		planted: {
			line: 4,
			severity: "error",
			source: "`gleam check`: `error: Type mismatch` at 4:3",
		},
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
		above: { none: "cue vet has no rules to turn off" },
		planted: {
			line: 18,
			severity: "error",
			source: "`cue vet`: fails at `./bad.cue:18:4`",
		},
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
		above: {
			none: "the Elixir compiler reads no project configuration for a single file",
		},
		planted: {
			line: 4,
			severity: "error",
			source: "`elixirc`: `error: undefined function` at bad.ex:4",
		},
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
		awkward: { at: ".github/workflows/-ci [1].yml" },
		above: {
			none: "actionlint reads workflows and .github/actionlint.yaml at the repository root only: no nested package",
		},
		planted: {
			line: 7,
			source: "`actionlint` prints `ci.yml:7:24` and no level",
		},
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
		above: {
			control: { "biome.json": "{}\n" },
			file: "pkg/bad.js",
			rule: "lint/correctness/noUnusedVariables",
			off: { rule: "lint/suspicious/noDebugger" },
			files: {
				"pkg/package.json": '{ "name": "pkg" }\n',
				"biome.json":
					'{ "linter": { "rules": { "suspicious": { "noDebugger": "off" } } } }\n',
				"pkg/bad.js": 'const unused = 42;\ndebugger;\nconsole.log("x");\n',
			},
			from: "Biome searches the working directory and its parents for biome.json",
		},
		planted: {
			line: 1,
			severity: "warning",
			source: "`biome lint --reporter=github`: `::warning`",
		},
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
		above: { none: "the compiler syntax check reads no configuration file" },
		planted: {
			line: 2,
			severity: "error",
			advisory:
				"cpp-check.ts: a syntax check has no compile database, so it cannot prove a blocker",
			source: "`g++ -fsyntax-only`: `main.cpp:2:17: error`",
		},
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
		awkward: { at: "lib/[1] sub dir/-bad.ex" },
		above: {
			control: { ".credo.exs": '%{configs: [%{name: "default"}]}\n' },
			file: "lib/pkg/bad.ex",
			rule: "Credo.Check.Warning.IoInspect",
			off: { rule: "Credo.Check.Readability.ModuleDoc" },
			files: {
				".credo.exs":
					'%{configs: [%{name: "default", checks: %{disabled: [{Credo.Check.Readability.ModuleDoc, []}]}}]}\n',
				"lib/pkg/bad.ex":
					"defmodule Nested do\n  def greet(name) do\n    IO.inspect(name)\n  end\nend\n",
			},
			from: "Credo checks the files under the project that holds .credo.exs",
		},
		planted: {
			line: 5,
			source: "`mix credo --format=json`: line_no 5, a priority and no level",
		},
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
		above: {
			none: "detekt reads only the config file it is given with --config",
		},
		planted: {
			line: 2,
			severity: "warning",
			source: '`detekt --report xml`: severity="warning"',
		},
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
		above: {
			control: {
				"eslint.config.js":
					'module.exports = [{ files: ["**/*.js"], rules: { "no-unused-vars": "error", "no-debugger": "error" } }];\n',
			},
			file: "pkg/bad.js",
			rule: "no-unused-vars",
			off: { rule: "no-debugger" },
			files: {
				"pkg/package.json": '{ "name": "pkg" }\n',
				"eslint.config.js":
					'module.exports = [{ files: ["**/*.js"], rules: { "no-unused-vars": "error", "no-debugger": "off" } }];\n',
				"pkg/bad.js": "const unused = 42;\ndebugger;\n",
			},
			from: "ESLint searches for eslint.config.js in the parent directories",
		},
		planted: {
			line: 1,
			severity: "error",
			source: '`eslint -f json`: "severity": 2, which is error',
		},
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
		above: { none: "fish_indent reads no configuration file" },
		planted: {
			line: 4,
			source: "`fish_indent` rewrites line 4; it has no levels",
		},
		row: "fish-indent",
		rule: "fish-indent-unformatted",
		fixed: { files: { "unformatted.fish": "if true\n    echo hi\nend\n" } },
		ignored: { none: "fish_indent has no setting that excludes a file" },
		broken: { none: "fish_indent reads no configuration file" },
		absent: { hide: ["fish_indent"] },
		autofix: { none: "the tool has no autofix in pi-lens" },
	},
	"golangci-lint": {
		// Go itself refuses a leading dash, and a space or bracket in a
		// package path: "invalid input file name", "malformed import path".
		awkward: { at: "bad.go" },
		above: {
			control: { ".golangci.yml": 'version: "2"\n' },
			file: "pkg/bad.go",
			rule: "errcheck",
			off: { rule: "unused" },
			files: {
				".golangci.yml": 'version: "2"\nlinters:\n  disable:\n    - unused\n',
				// A two-file package (#6775): a run of bad.go alone says only
				// `undefined: name`.
				"pkg/bad.go":
					'package pkg\n\nimport "os"\n\nfunc Run() {\n\tos.Remove(name())\n}\n\nfunc dead() {}\n',
				"pkg/name.go":
					'package pkg\n\nfunc name() string { return "scratch.tmp" }\n',
			},
			from: "golangci-lint looks for its config in the working directory and its parents",
		},
		planted: {
			line: 6,
			source:
				"`golangci-lint run`: `bad.go:6:11`, no level without a severity config",
		},
		otherPlanted: {
			"golangci-lint-left-out": {
				line: 8,
				source:
					"`golangci-lint run bad.go`: `bad.go:8:11`; `run.build-tags` leaves the file out of its package",
			},
			"golangci-lint-broken-sibling": {
				line: 6,
				source:
					"`golangci-lint run bad.go`: `bad.go:6:11`; the package run is a `typecheck` of `broken_test.go`",
			},
		},
		row: "golangci-lint",
		rule: "errcheck",
		fixed: {
			// The clean file needs its sibling (#6775).
			files: {
				"bad.go":
					'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println(name())\n}\n',
				"name.go": 'package main\n\nfunc name() string { return "ok" }\n',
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
		autofix: { row: "go-package" },
	},
	"helm-render": {
		awkward: { at: "templates/[1] sub dir/-bad.yaml" },
		above: { none: "helm reads a chart's own values and no config above it" },
		planted: {
			line: 4,
			severity: "error",
			source: "`helm template`: `Error: execution error at (bad.yaml:4:11)`",
		},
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
		above: {
			control: { "mypy.ini": "[mypy]\n" },
			file: "pkg/bad.py",
			rule: "return-value",
			off: { rule: "arg-type" },
			files: {
				"pkg/pyproject.toml": '[project]\nname = "pkg"\nversion = "0"\n',
				"mypy.ini": "[mypy]\ndisable_error_code = arg-type\n",
				"pkg/bad.py":
					"def greet(name: str) -> int:\n    return name\n\n\ngreet(42)\n",
			},
			from: "mypy searches the working directory and its parents for mypy.ini",
		},
		planted: {
			line: 5,
			severity: "error",
			source: "`mypy`: `bad.py:5: error`",
		},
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
		above: {
			none: "phpstan reads phpstan.neon from the working directory only",
		},
		planted: {
			line: 5,
			severity: "error",
			source: '`phpstan --error-format=json`: line 5, under "errors"',
		},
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
		above: { none: "prisma validate has no rules to turn off" },
		planted: {
			line: 16,
			severity: "error",
			source: "`prisma validate`: `error:` at schema.prisma:16",
		},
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
		above: {
			control: { "pyrightconfig.json": "{}\n" },
			file: "pkg/bad.py",
			rule: "reportReturnType",
			off: { rule: "reportArgumentType" },
			files: {
				"pkg/pyproject.toml": '[project]\nname = "pkg"\nversion = "0"\n',
				"pyrightconfig.json": '{ "reportArgumentType": false }\n',
				"pkg/bad.py":
					"def greet(name: str) -> int:\n    return name\n\n\ngreet(42)\n",
			},
			from: "pyright searches the working directory's parents for pyrightconfig.json",
		},
		planted: {
			line: 5,
			severity: "error",
			source: "`pyright`: `bad.py:5:12 - error`",
		},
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
		above: {
			control: { "_typos.toml": "\n" },
			file: "pkg/notes.md",
			rule: "typo",
			off: { line: 4 },
			files: {
				"_typos.toml": '[default.extend-words]\nsentance = "sentance"\n', // spellchecker:disable-line
				"pkg/notes.md": "# Notes\n\nWe recieve it.\nOne sentance.\n", // spellchecker:disable-line
			},
			from: "typos reads the config files in the parent directories of each path",
		},
		planted: {
			line: 3,
			source: '`typos --format json`: "line_num": 3, no level',
		},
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
		awkward: {
			at: "[1] sub dir/Bad.java",
			setup: ["javac", "-d", "target/classes", "[1] sub dir/Bad.java"],
		},
		above: { none: "pi-lens passes SpotBugs no configuration file" },
		planted: {
			line: 3,
			source: "`spotbugs -xml`: SourceLine 3, a priority and no level",
		},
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
		above: {
			none: "SwiftLint reads .swiftlint.yml from the working directory and nested directories, never above",
		},
		planted: {
			line: 2,
			severity: "warning",
			source: "`swiftlint`: `bad.swift:2:14: warning`",
		},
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
		awkward: { at: "[1] sub dir/terragrunt.hcl" },
		above: {
			none: "terragrunt reads no configuration beside the file it validates",
		},
		planted: {
			line: 3,
			severity: "error",
			source: "`terragrunt hcl validate --json`: start line 3, severity error",
		},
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
		above: {
			none: "trivy reads trivy.yaml and .trivyignore from the working directory only",
		},
		planted: {
			line: 7,
			severity: "warning",
			rule: "KSV-0017",
			source:
				'`trivy config -f json`: KSV-0017 "StartLine": 7, severity HIGH; only CRITICAL is an error',
		},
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
		above: {
			control: {
				".vale.ini":
					"StylesPath = styles\nMinAlertLevel = suggestion\n\n[*.md]\nBasedOnStyles = pi-lens\n",
			},
			file: "pkg/bad.md",
			rule: "pi-lens.NoPlease",
			off: { rule: "pi-lens.NoSimply" },
			files: {
				"styles/pi-lens/NoSimply.yml":
					'extends: existence\nmessage: "Drop simply."\nlevel: error\nignorecase: true\ntokens:\n  - simply\n',
				".vale.ini":
					"StylesPath = styles\nMinAlertLevel = suggestion\n\n[*.md]\nBasedOnStyles = pi-lens\npi-lens.NoSimply = NO\n",
				"pkg/bad.md": "# Nested\n\nPlease simply run it.\n",
			},
			from: "Vale searches the parent directories for .vale.ini",
		},
		planted: {
			line: 3,
			severity: "error",
			source: '`vale --output=JSON`: "Severity": "error", Line 3',
		},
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

// An `above` entry's `control` is its root config with the rule left on: the
// run that shows the rule is told at all.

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
 * `<linter>/planted:<row>`. `got` is the one wrong answer known: `"clean"` (no
 * finding), `"unreadable"` (a report pi-lens could not read), `"elsewhere"` (a
 * whole-project tool told findings, none in the planted file) or the finding's
 * line and severity. Any other answer is red, and so is an event that passes.
 */
export const KNOWN_DEFECTS = {
	"psscriptanalyzer/broken": { issue: 6735, got: "clean" },
	"swiftlint/broken": { issue: 6735, got: "clean" },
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

/**
 * Folders and lock files a tool writes when run by hand, each at the place it
 * writes them (from the project root), per linter under test (its companions run in the same dispatch). Any
 * other added, removed or rewritten file is a change to the project.
 */
export const CACHE_FOLDERS = {
	"ruff-lint": {
		".ruff_cache": "ruff's lint cache, written beside the config",
	},
	"rust-clippy": {
		target: "cargo's build directory",
		"Cargo.lock": "cargo writes it on any build, by hand too",
	},
	mypy: {
		".mypy_cache": "mypy's cache, written by hand too",
		".ruff_cache": "written by ruff, which pi-lens runs beside mypy",
		"pkg/.ruff_cache": "the same, of the `above` row's nested project",
	},
	pyright: {
		".mypy_cache": "written by mypy, which pi-lens runs beside pyright",
		".ruff_cache": "written by ruff, which pi-lens runs beside pyright",
		"pkg/.ruff_cache": "the same, of the `above` row's nested project",
	},
	"dotnet-build": {
		bin: "`dotnet build`'s output",
		obj: "`dotnet build`'s intermediate files",
		"pkg/bin": "the same, of the `above` row's nested project",
		"pkg/obj": "the same, of the `above` row's nested project",
	},
	"gleam-check": {
		build: "`gleam check`'s build directory",
		"manifest.toml": "gleam's lock file, written by hand too",
	},
	"elixir-check": { _build: "`mix compile`'s build directory" },
	credo: { _build: "mix's build directory, which pi-lens's mix run writes" },
};

/** Where the awkward copy sits under its scratch root. */
export const AWKWARD_ROOT = "build/awk [1] dir";

/** The paths of two snapshots (path to content digest) that differ. */
export function changedPaths(before, after, linter, allowed = []) {
	const cache = Object.keys(CACHE_FOLDERS[linter] ?? {});
	const paths = new Set([...before.keys(), ...after.keys()]);
	const awkwardPrefix = AWKWARD_ROOT.concat("/");
	return [...paths]
		.filter((rel) => {
			const inProject = rel.replace(awkwardPrefix, "");
			return (
				before.get(rel) !== after.get(rel) &&
				!allowed.includes(rel) &&
				!cache.some(
					(place) =>
						inProject === place || inProject.startsWith(place.concat("/")),
				)
			);
		})
		.sort()
		.map(
			(rel) =>
				`${before.has(rel) ? (after.has(rel) ? "rewritten" : "removed") : "added"} ${rel}`,
		);
}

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

/** `got` is the wrong answer in the form a known defect states it. */
const verdict = (kind, detail, got) => ({ kind, detail, ...(got && { got }) });

/** The one line, severity and blocking these findings all carry, if any. */
const answerOf = (found) => {
	const [first, ...rest] = found.map((d) => ({
		line: d.line,
		severity: d.severity,
		blocking: d.semantic === "blocking",
	}));
	return rest.every(
		(d) =>
			d.line === first.line &&
			d.severity === first.severity &&
			d.blocking === first.blocking,
	)
		? first
		: undefined;
};

/** A finding as one row of a red names it. */
const told = (d) =>
	`${d.rule ?? "?"}:${d.line ?? "?"} ${d.severity ?? "?"}/${d.semantic ?? "?"}`;

/**
 * Whether one finding is the expected one. Only an `error` blocks (#5412),
 * unless the row's `advisory` says why this linter never blocks. A tool with no
 * levels gets its line compared and nothing else.
 */
const meets = (d, expected) =>
	(expected.line === undefined || d.line === expected.line) &&
	(expected.severity === undefined ||
		(d.severity === expected.severity &&
			(d.semantic === "blocking") ===
				(expected.severity === "error" && !expected.advisory)));

/**
 * The planted finding of a linted observation, at its line and severity. `off`
 * names a finding the project's config turns off.
 */
function judgeFindings(seen, { rule, expected, off }, said) {
	const found = seen.diagnostics.filter((d) => {
		const wanted = expected?.rule ?? rule;
		return wanted === undefined || d.rule === wanted;
	});
	if (found.length === 0)
		return verdict(
			"wrong",
			`expected ${expected?.rule ?? rule ?? "a finding"}; got ${said}`,
			seen.elsewhere ? "elsewhere" : readsClean(seen) ? "clean" : undefined,
		);
	if (expected && !found.some((d) => meets(d, expected)))
		return verdict(
			"wrong",
			`expected line ${expected.line} ${expected.severity ?? "(no level)"}; got ${found.slice(0, 4).map(told).join(", ")}`,
			answerOf(found),
		);
	const dropped = off
		? seen.diagnostics.filter(
				(d) =>
					(off.rule === undefined || d.rule === off.rule) &&
					(off.line === undefined || d.line === off.line),
			)
		: [];
	return dropped.length > 0
		? verdict(
				"wrong",
				`the root config was not read: ${dropped.slice(0, 4).map(told).join(", ")}`,
			)
		: verdict("ok", said);
}

/** A lint pass may change nothing in the project. */
export function judgeFolder(changes, compared) {
	if (compared === 0)
		return verdict("skip", "no run of the linter was compared");
	return changes.length === 0
		? verdict("ok", "no file of the project changed")
		: verdict("wrong", `the run changed ${changes.slice(0, 8).join(", ")}`);
}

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
	{
		rule,
		proven = true,
		didNotRun,
		notRun,
		sameRule = false,
		expected,
		off,
	} = {},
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
	// The tool passed `planted`; a report it could not write in the awkward
	// folder is the path's doing.
	const unreadable =
		event === "awkward" && seen?.skipFault === "report-unreadable";
	if (unreadable)
		return verdict("wrong", `the path cost the answer: ${said}`, "unreadable");
	if (!answered(seen, didNotRun, notRun))
		return verdict("skip", notRun ? `${said}: ${notRun}` : said);
	const linted =
		seen.status === "succeeded" || seen.failureKind === "blocking_diagnostics";
	const foundPlanted =
		linted &&
		seen.diagnostics.some((d) => rule === undefined || d.rule === rule);
	if (event === "above" && !proven)
		return verdict(
			"wrong",
			"without the root config the rule it turns off was not told, so this proves nothing",
		);
	if (event === "planted" || event === "awkward" || event === "above") {
		if (!linted) return verdict("wrong", `expected a finding; got ${said}`);
		return judgeFindings(seen, { rule, expected, off }, said);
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
	return readsClean(seen)
		? verdict("wrong", said, "clean")
		: verdict("ok", said);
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

const sameAnswer = (known, got) =>
	typeof known === "string"
		? got === known
		: got?.line === known.line &&
			got?.severity === known.severity &&
			got?.blocking === known.blocking;

/** The row state of a judgement, after the declared skips and known defects. */
export function declare(
	linter,
	event,
	judged,
	{
		skips = DECLARED_SKIPS,
		known = KNOWN_DEFECTS,
		platform = process.platform,
	} = {},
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
	const entry = Object.hasOwn(known, key) ? known[key] : undefined;
	// A defect of one platform is no excuse, and no stale entry, on another.
	const listed =
		entry?.platforms && !entry.platforms.includes(platform) ? undefined : entry;
	if (listed === undefined)
		return judged.kind === "ok"
			? { state: "pass", detail: judged.detail }
			: { state: "fail", detail: `FAIL ${judged.detail}` };
	const { issue, got } = listed;
	if (judged.kind === "ok")
		return {
			state: "fail",
			detail: `FAIL stale: known defect #${issue} now passes; remove the entry`,
		};
	return sameAnswer(got, judged.got)
		? {
				state: "known-defect",
				detail: `known defect #${issue}: ${judged.detail}`,
			}
		: {
				state: "fail",
				detail: `FAIL not the answer known as #${issue}: ${judged.detail}`,
			};
}
