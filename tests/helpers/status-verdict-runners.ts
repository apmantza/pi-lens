/**
 * The runners whose exit status IS their verdict (#5258): `finishParsedRun`
 * is told `statusIsVerdict: true`, so an exit-0 run with output the parser did
 * not read still reads clean. Every other runner reads exit 0 plus an
 * unreadable report as "not checked" (`report-unreadable`).
 *
 * Keyed by runner id (the module basename). One table for both consumers: the
 * clean-exit census (`tests/clients/dispatch/clean-exit-census.test.ts`) fails a
 * runner that sets `statusIsVerdict` without a row here, and a row whose
 * runner no longer sets it; the tool-state matrix (`tool-state-matrix.test.ts`)
 * skips its `malformed report (exit 0)` cell for these runners, since a run
 * that exits 0 is clean by their own contract whatever it printed.
 *
 * A row states why the free-form output at exit 0 is legitimate: the fixture
 * that shows it (`tests/fixtures/runner-output/<id>/`) or, where the fixture
 * is silent, the tool's documented contract.
 */
export const STATUS_VERDICT_RUNNERS: Readonly<Record<string, string>> = {
	"cpp-check":
		"a compiler run: exit 0 is `it compiled`; warnings and notes the compiler prints at exit 0 are free-form (fixture cpp-check/real is silent, so this is the compiler contract, not the fixture)",
	"dart-analyze":
		"dart's exit status is its severity verdict (0 none, 1 infos, 2 warnings, 3 errors) and a clean run may print a stderr banner (pinned by secondary-language-runners.test.ts; fixture dart-analyze/real is silent)",
	detekt:
		"its clean run prints a metrics report, not a findings report (fixture detekt/real)",
	"dotnet-build":
		"a build: exit 0 is `it built`; its clean run prints the MSBuild log (fixture dotnet-build/real)",
	"elixir-check":
		"a compile: exit 0 is `it compiled`; its clean run prints `Compiling...` lines (fixture elixir-check/real)",
	"gleam-check":
		"a compile: exit 0 is `it compiled`; its clean run prints `Compiling...` lines on stderr (fixture gleam-check/real)",
	javac:
		"a compiler run: exit 0 is `it compiled`; `Note:` lines at exit 0 are free-form (fixture javac/real is silent, so this is the compiler contract, not the fixture)",
	"php-lint":
		"`php -l` exit 0 is `no syntax errors`; its clean run prints that banner (fixture php-lint/real)",
	"prisma-validate":
		"`prisma validate` exits 0 on a valid schema and prints a free-form confirmation (no captured fixture; documented behaviour only)",
	taplo:
		"its clean run prints tracing `INFO` lines on stderr (fixture taplo/real)",
	"zig-check":
		"a compiler run: exit 0 is `it compiled`; notes at exit 0 are free-form (fixture zig-check/real is silent, so this is the compiler contract, not the fixture)",
};
