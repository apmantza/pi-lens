/**
 * Wrong answers the product gives today in the test-runner rows (#6475), keyed
 * `<row>/<event>`. `got` is the exact answer: any other wrong one fails, and a
 * right one fails as a stale entry. Reproduce with
 * `node scripts/local-nightly.mjs --test-runners=<row>`.
 *
 * An entry with `platforms` (`process.platform` values) holds only there: on
 * any other one the row must pass. `declare` reads it.
 */
const issue = 6797;

/** The failure text names the test and not its file. */
const noFile = (runner) => ({
	issue,
	got: `runner=${runner} passed=0 failed=1 error=no test=true file=false`,
});

/** The failure text names neither: it is the generic "<runner> failure". */
const noName = (runner) => ({
	issue,
	got: `runner=${runner} passed=0 failed=1 error=no test=false file=false`,
});

/**
 * With no local install and no fetch, the answer is about the missing report
 * and names no tool. `offline=true` is what keeps the fetch off.
 */
const noReport = (runner) => ({
	issue,
	got: `runner=${runner} passed=0 failed=0 error=yes offline=true reason=Could not read ${runner} test output (no report)`,
});

export const TEST_RUNNER_DEFECTS = {
	"vitest-latest/absent": noReport("vitest"),
	"jest-latest/absent": noReport("jest"),
	// Vitest on Windows names the file.
	"vitest-latest/failing": {
		...noFile("vitest"),
		platforms: ["linux", "darwin"],
	},
	// The Windows runner answers with no name and no file.
	"pytest-latest/failing": { ...noName("pytest"), platforms: ["win32"] },
	"jest-latest/failing": noFile("jest"),
	"go-test/failing": noFile("go"),
	"cargo-test/failing": noName("cargo"),
	"gradle-test/failing": noName("gradle"),
	"maven-test/failing": noName("maven"),
	"rspec/failing": noName("rspec"),
	"minitest/failing": noName("minitest"),
	// A file that does not load reads as one failing test, not as "did not run".
	"rspec/broken": { issue, got: "runner=rspec passed=0 failed=1 error=no" },
	// `dotnet test --no-build` runs the assembly built before the edit: a failing
	// test and a syntax error both read as passed.
	"dotnet-test/failing": {
		issue,
		got: "runner=dotnet passed=1 failed=0 error=no test=false file=false",
	},
	"dotnet-test/broken": {
		issue,
		got: "runner=dotnet passed=1 failed=0 error=no",
	},
};
