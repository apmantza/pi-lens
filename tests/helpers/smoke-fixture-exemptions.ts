/**
 * Runners with neither a live tool-smoke fixture nor captured real bytes, each
 * with the category that says why none is reachable. Read by
 * `smoke-fixture-coverage.test.ts` (every registered runner has a fixture or a
 * row here) and by `runner-capture-coverage.test.ts` (every registered runner
 * has a replay descriptor or a row here), so one list names the runners the
 * corpus does not cover. Format: `"<category>: <detail>"`.
 */
export const EXEMPT = new Map<string, string>([
	[
		"tree-sitter",
		"structural: in-process grammar queries on every dispatch; no external process emits output to parse",
	],
	[
		"fact-rules",
		"structural: in-process fact evaluation on every dispatch; no external process emits output to parse",
	],
	[
		"ast-grep-napi",
		"structural: in-process napi engine; real-engine coverage via ast-grep-rule-tests plus the sonar and utils-block suites",
	],
	[
		"credo",
		"alternate: elixir-check is the Elixir primary; credo is the config-gated alternate",
	],
	[
		"prisma-validate",
		"lsp: exercised through the --lsp prisma smoke lane; the runner shells out to the same @prisma/language-server package",
	],
	[
		"spotbugs",
		"pending: #1937 analyses a compiled .class tree and is flag-gated behind withSpotbugsGroup; ubuntu-latest ships a JDK, so a CI job that builds the smoke java project can capture it",
	],
	[
		"lsp",
		"lsp: the dispatch lsp runner relays language-server diagnostics rather than parsing a CLI; its evidence is the --lsp tool-smoke lane and the clients/lsp suites",
	],
	[
		"psscriptanalyzer",
		"pending: #1937 ubuntu-latest ships PowerShell 7 and the module installs from the PowerShell Gallery; the runner writes a per-pid temp script into its argv, which the replay argv tie does not model",
	],
	[
		"helm-render",
		"opt-in: helm.renderValidation.enabled is off by default because rendering executes chart templates",
	],
]);
