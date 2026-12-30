/**
 * The linter nightly's second kind of row, "whole project" (#6475): the tools
 * that scan a project, not a file. Data only; `smoke-scanner-run.mjs` drives
 * them through `lens_diagnostics mode=full` and `handleTurnEnd` and judges with
 * the linter layer's own `judgeEvent`, `judgeFolder` and `declare`.
 *
 * `planted` names the finding; `fixed` is the same project corrected;
 * `ignored` hides the finding with the tool's own setting; `broken` is the
 * corrected project with a config the tool rejects; `crash` names the binary
 * replaced by one that dies; `turn` is the turn-end story; `awkward` runs on
 * every tool. `{ none: "<reason>" }` marks a combination that cannot exist.
 */

import { linterNames } from "./smoke-linter-events.mjs";

// Built, never written out: the secret scanners that guard this repo must not
// find a token here.
const TOKEN = ["ghp", "_", "R7kQ2mWx9LpZ4vNc8TbY3sHd6FjG1aUe5oKi"].join("");
const secretFile = `export const token = "${TOKEN}";\n`;
const cleanFile = "export const token = process.env.TOKEN;\n";

const pkg = JSON.stringify(
	{ name: "scan-fixture", version: "1.0.0", private: true, type: "module" },
	null,
	2,
);

const clone = (name) =>
	`export function ${name}(rows) {
	let total = 0;
	let count = 0;
	let widest = 0;
	for (const row of rows) {
		if (row.skip === true) continue;
		total += row.amount * row.quantity;
		count += 1;
		if (row.label.length > widest) widest = row.label.length;
	}
	const mean = count === 0 ? 0 : total / count;
	return { total, count, widest, mean, label: "summary of the rows" };
}
`;

const knipProject = (lib) => ({
	"package.json": pkg,
	"index.js": 'import { used } from "./lib.js";\nused();\n',
	"lib.js": lib,
});
const USED = "export function used() {}\n";
const ORPHAN = `${USED}export function orphan() {}\n`;

const pyProject = (lib, extra = "") => ({
	"pyproject.toml": `[project]\nname = "scan-fixture"\nversion = "1.0.0"\n${extra}`,
	"main.py": "from lib import used\n\nused()\n",
	"lib.py": lib,
});
const PY_USED = "def used():\n    return 1\n";
const PY_DEAD = `${PY_USED}\n\ndef never_called_anywhere():\n    return 2\n`;

const OPENGREP_RULE = `rules:
  - id: no-eval-call
    languages: [javascript]
    severity: ERROR
    message: eval of a value
    pattern: eval($X)
`;
const evalProject = (body) => ({
	".opengrep.yml": OPENGREP_RULE,
	"app.js": body,
});

const goProject = (version, body) => ({
	"go.mod": `module scan-fixture\n\ngo 1.22\n\nrequire golang.org/x/text ${version}\n`,
	"main.go": body,
});
const GO_MAIN = `package main

import (
	"fmt"

	"golang.org/x/text/language"
)

func main() {
	tags, _, err := language.ParseAcceptLanguage("en")
	fmt.Println(tags, err)
}
`;

const trivyProject = (version, extra = {}) => ({
	".pi-lens.json": '{ "trivy": { "enabled": true } }\n',
	"package.json": JSON.stringify({
		name: "scan-fixture",
		version: "1.0.0",
		private: true,
		dependencies: { minimist: version },
	}),
	"package-lock.json": JSON.stringify({
		name: "scan-fixture",
		version: "1.0.0",
		lockfileVersion: 3,
		requires: true,
		packages: {
			"": {
				name: "scan-fixture",
				version: "1.0.0",
				dependencies: { minimist: version },
			},
			"node_modules/minimist": {
				version,
				resolved: `https://registry.npmjs.org/minimist/-/minimist-${version}.tgz`,
			},
		},
	}),
	...extra,
});

const NO_TURN = (reason) => ({ none: reason });

/** Keyed by the analyzer id `lens_diagnostics mode=full` reports it under. */
export const SCANNER_EVENTS = {
	madge: {
		tools: ["madge"],
		cacheKey: "madge",
		project: {
			"package.json": pkg,
			"a.js": 'import { b } from "./b.js";\nexport const a = () => b;\n',
			"b.js": 'import { a } from "./a.js";\nexport const b = () => a;\n',
		},
		planted: { file: "a.js", rule: "madge:circular" },
		also: {
			src: {
				files: {
					"package.json": pkg,
					"src/a.js":
						'import { b } from "./b.js";\nexport const a = () => b;\n',
					"src/b.js":
						'import { a } from "./a.js";\nexport const b = () => a;\n',
				},
				file: "src/a.js",
			},
		},
		fixed: { "b.js": "export const b = () => 1;\n" },
		ignored: { ".madgerc": '{ "excludeRegExp": ["^b\\\\.js$"] }\n' },
		broken: { ".madgerc": "{ not json\n" },
		crash: "madge",
		turn: NO_TURN(
			"the turn-end madge lane tells the agent nothing (#766); it writes a debug row",
		),
	},
	knip: {
		tools: ["knip"],
		cacheKey: "knip",
		project: knipProject(ORPHAN),
		planted: { file: "lib.js", rule: "knip:export", line: 2 },
		fixed: { "lib.js": USED },
		ignored: { "knip.json": '{ "ignore": ["lib.js"] }\n' },
		broken: { "knip.json": "{ not json\n" },
		crash: "knip",
		turn: {
			start: {
				...knipProject(USED),
				"old.js": "export function oldOrphan() {}\n",
			},
			edit: { "lib.js": `${USED}// touched\n` },
			add: { "lib.js": ORPHAN },
			old: "oldOrphan",
			new: "orphan",
		},
	},
	jscpd: {
		tools: ["jscpd"],
		cacheKey: "jscpd",
		project: {
			"package.json": pkg,
			"a.js": clone("summarize"),
			"b.js": clone("summarize"),
		},
		planted: { file: "a.js", rule: "jscpd:duplicate", line: 1 },
		fixed: { "b.js": "export const nothing = 0;\n" },
		ignored: { ".jscpd.json": '{ "ignore": ["**/b.js"] }\n' },
		broken: { ".jscpd.json": "{ not json\n" },
		crash: "jscpd",
		turn: NO_TURN("jscpd has no turn-end lane"),
	},
	"dead-code": {
		tools: [],
		cacheKey: "dead-code-python",
		project: pyProject(PY_DEAD),
		planted: { file: "lib.py", rule: "dead-code:export", line: 5 },
		fixed: { "lib.py": PY_USED },
		ignored: {
			"pyproject.toml":
				'[project]\nname = "scan-fixture"\nversion = "1.0.0"\n\n[tool.vulture]\nexclude = ["lib.py"]\n',
		},
		broken: { "pyproject.toml": "[tool.vulture\n" },
		// Also scanned from a working directory that is not the project.
		elsewhere: true,
		crash: "vulture",
		turn: {
			start: {
				...pyProject(PY_USED),
				"old.py": "def old_never_called():\n    return 0\n",
			},
			edit: { "lib.py": `${PY_USED}# touched\n` },
			add: { "lib.py": PY_DEAD },
			old: "old_never_called",
			new: "never_called_anywhere",
		},
	},
	gitleaks: {
		tools: ["gitleaks"],
		cacheKey: "gitleaks",
		git: true,
		project: { "package.json": pkg, "config.js": secretFile },
		planted: { file: "config.js", line: 1 },
		vendored: ["dist/bundle.js", "build/out.js", "vendor/lib.js"],
		fixed: { "config.js": cleanFile },
		ignored: {
			".gitleaks.toml":
				"[extend]\nuseDefault = true\n\n[allowlist]\npaths = ['''config\\.js''']\n",
		},
		broken: { ".gitleaks.toml": "[allowlist\n" },
		crash: "gitleaks",
		turn: { cached: "config.js" },
	},
	trivy: {
		tools: ["trivy"],
		cacheKey: "trivy",
		project: trivyProject("1.2.5"),
		planted: { file: "package-lock.json", rule: "trivy:CVE-2021-44906" },
		also: {
			secret: {
				files: trivyProject("1.2.8", { "config.js": secretFile }),
				file: "config.js",
				rule: "trivy-secret:github-pat",
			},
		},
		vendored: ["dist/bundle.js", "build/out.js", "vendor/lib.js"],
		vendoredBase: trivyProject("1.2.8"),
		fixed: trivyProject("1.2.8"),
		ignored: { ".trivyignore": "CVE-2021-44906\n" },
		broken: { "trivy.yaml": "severity: [unclosed\n" },
		crash: "trivy",
		turn: { cached: "minimist" },
	},
	govulncheck: {
		tools: [],
		cacheKey: "govulncheck",
		setup: ["go", "mod", "tidy"],
		project: goProject("v0.3.7", GO_MAIN),
		planted: { file: "main.go", rule: "govulncheck:GO-2022-1059" },
		// No dependency at all: every `x/text` version gains advisories in time.
		fixed: {
			"go.mod": "module scan-fixture\n\ngo 1.22\n",
			"main.go": 'package main\n\nfunc main() {\n\tprintln("ok")\n}\n',
		},
		ignored: { none: "govulncheck has no ignore setting" },
		broken: { "go.mod": "modul scan-fixture\n" },
		crash: "govulncheck",
		turn: { cached: "GO-2022-1059" },
	},
	opengrep: {
		tools: ["opengrep"],
		cacheKey: "opengrep",
		git: true,
		project: evalProject("export const run = (s) => eval(s);\n"),
		planted: { file: "app.js", line: 1 },
		fixed: { "app.js": "export const run = (s) => s;\n" },
		ignored: { ".semgrepignore": "app.js\n" },
		broken: { ".opengrep.yml": "rules:\n  - id: [unclosed\n" },
		crash: "opengrep",
		turn: NO_TURN("opengrep has no turn-end lane"),
	},
};

export const scannerNames = () => Object.keys(SCANNER_EVENTS);

/** Every name `--linters` takes: the linters, then the whole-project tools. */
export const nightlyNames = () => [...linterNames(), ...scannerNames()];

/**
 * Rows that cannot be judged, keyed `<tool>/<event>`: each is blocked by a
 * defect below, which turns stale and fails when it is fixed.
 */
export const SCANNER_SKIPS = {
	"govulncheck/turn-once":
		"the lane has no finding to repeat while the parser reads none",
};

/**
 * govulncheck prints indented JSON; its parser reads one object per line. Behind
 * that: the adapter anchors at the first trace frame, a path inside the
 * dependency (`language/parse.go`), not the project's `main.go`.
 */
const UNREAD = { issue: 6772, got: "clean" };
/** The secret and dependency scan's `--skip-dirs` drops build and vendor. */
const SKIPPED_DIRS = { issue: 6772, got: "clean" };

/** Wrong answers known, in `KNOWN_DEFECTS`'s form (`<tool>/<event>`). */
export const SCANNER_DEFECTS = {
	// madge runs only when a source file sits in the project root; a `src/`
	// layout is skipped and the report says madge was fetched fresh.
	"madge/planted:src": { issue: 6772, got: "clean" },
	// vulture's relative paths are resolved against pi-lens's own working
	// directory, so a run from any other directory loses the finding.
	"dead-code/planted:elsewhere": { issue: 6772, got: "clean" },
	"govulncheck/planted": UNREAD,
	"govulncheck/awkward": UNREAD,
	"govulncheck/turn-told": UNREAD,
	"trivy/planted:dist": SKIPPED_DIRS,
	"trivy/planted:build": SKIPPED_DIRS,
	"trivy/planted:vendor": SKIPPED_DIRS,
};
