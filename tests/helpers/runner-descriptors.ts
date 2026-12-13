/**
 * How to drive one dispatch runner in a replay (#1937, #5951): the module
 * basename under `clients/dispatch/runners/` and the dispatch `kind` its
 * `appliesTo` declares. Keyed by registered runner id.
 *
 * One table for both replay suites (the captured-bytes replay and the garbage
 * battery, which used to keep its own copy). It is tied to the runner registry
 * by `tests/clients/dispatch/runner-capture-coverage.test.ts`: the module must
 * export the runner whose id keys the row, and the kind must be one the runner
 * applies to.
 */
export interface RunnerDescriptor {
	module: string;
	kind: string;
}

export const RUNNER_DESCRIPTORS: Record<string, RunnerDescriptor> = {
	actionlint: { module: "actionlint", kind: "yaml" },
	"cpp-check": { module: "cpp-check", kind: "cxx" },
	"cue-vet": { module: "cue-vet", kind: "cue" },
	"dart-analyze": { module: "dart-analyze", kind: "dart" },
	detekt: { module: "detekt", kind: "kotlin" },
	"dotnet-build": { module: "dotnet-build", kind: "csharp" },
	"elixir-check": { module: "elixir-check", kind: "elixir" },
	eslint: { module: "eslint", kind: "jsts" },
	"biome-check-json": { module: "biome-check", kind: "jsts" },
	"fish-indent": { module: "fish-indent", kind: "fish" },
	"gleam-check": { module: "gleam-check", kind: "gleam" },
	"go-vet": { module: "go-vet", kind: "go" },
	"golangci-lint": { module: "golangci-lint", kind: "go" },
	hadolint: { module: "hadolint", kind: "docker" },
	"helm-lint": { module: "helm-lint", kind: "yaml" },
	htmlhint: { module: "htmlhint", kind: "html" },
	javac: { module: "javac", kind: "java" },
	ktlint: { module: "ktlint", kind: "kotlin" },
	markdownlint: { module: "markdownlint", kind: "markdown" },
	mypy: { module: "mypy", kind: "python" },
	oxlint: { module: "oxlint", kind: "jsts" },
	"php-lint": { module: "php-lint", kind: "php" },
	phpstan: { module: "phpstan", kind: "php" },
	pyright: { module: "pyright", kind: "python" },
	rubocop: { module: "rubocop", kind: "ruby" },
	"ruff-lint": { module: "ruff", kind: "python" },
	"rust-clippy": { module: "rust-clippy", kind: "rust" },
	shellcheck: { module: "shellcheck", kind: "shell" },
	shfmt: { module: "shfmt", kind: "shell" },
	spellcheck: { module: "spellcheck", kind: "markdown" },
	sqlfluff: { module: "sqlfluff", kind: "sql" },
	stylelint: { module: "stylelint", kind: "css" },
	swiftlint: { module: "swiftlint", kind: "swift" },
	taplo: { module: "taplo", kind: "toml" },
	terragrunt: { module: "terragrunt", kind: "terragrunt" },
	"trivy-config": { module: "trivy-config", kind: "yaml" },
	tflint: { module: "tflint", kind: "terraform" },
	vale: { module: "vale", kind: "markdown" },
	yamllint: { module: "yamllint", kind: "yaml" },
	"zig-check": { module: "zig-check", kind: "zig" },
};
