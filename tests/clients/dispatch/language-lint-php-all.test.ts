/**
 * `languages.php.lint {tools:[phpstan], mode:"all"}` runs phpstan (#195, #5838
 * r6 G1).
 *
 * RECURRENCE THIS PREVENTS: PHP's plan holds `lsp`, `php-lint` and `phpstan`
 * in one fallback group, and `lsp`/`php-lint` are not selectable linters, so
 * a clean `php -l` (or a clean language server) ended the group before
 * `phpstan` started: `lint.mode: "all"` ("runs every listed linter") never ran
 * the one linter the operator listed. `orderLintFallback` now lifts a listed
 * linter that sits behind a non-selectable runner into its own `all` group.
 *
 * Production path: the real `dispatchLintDetailed`, the real `php-lint` and
 * `phpstan` runners, real config files on disk; `php` and `phpstan` are fake
 * executables on PATH that log every call, so the log is the independent
 * witness of what ran. Language servers are off (`--no-lsp`), which makes
 * `php-lint` the group's first runner, as it is whenever no PHP server is
 * installed.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchLintDetailed } from "../../../clients/dispatch/integration.js";
import { useLanguageConfigFixture } from "../../support/language-config-fixture.js";

const fx = useLanguageConfigFixture("pi-lens-php-all-");

let callLog = "";

// The fixture also unstubs; this file's own teardown keeps the PATH stub
// visibly paired (tests/config/test-env-restore-sweep.test.ts).
afterEach(() => {
	vi.unstubAllEnvs();
});

/** Fake `php` (clean syntax check) and `phpstan` (one finding), each logging its argv. */
function installFakeBinaries(): void {
	const bin = path.join(fx.home, "bin");
	fs.mkdirSync(bin, { recursive: true });
	callLog = path.join(fx.home, "calls.log");
	fs.writeFileSync(
		path.join(bin, "php"),
		[
			"#!/bin/sh",
			'echo "php $@" >> ' + callLog,
			'if [ "$1" = "--version" ]; then echo "PHP 8.3.0"; fi',
			"exit 0",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	fs.writeFileSync(
		path.join(bin, "phpstan"),
		[
			"#!/bin/sh",
			'echo "phpstan $@" >> ' + callLog,
			'if [ "$1" = "--version" ]; then echo "PHPStan 2.0"; exit 0; fi',
			`echo '{"totals":{"errors":1,"file_errors":1},"files":{"'"$PWD"'/a.php":{"errors":1,"messages":[{"message":"PHPSTAN-FINDING","line":3,"ignorable":true}]}},"errors":[]}'`,
			"exit 1",
			"",
		].join("\n"),
		{ mode: 0o755 },
	);
	vi.stubEnv("PATH", bin + path.delimiter + (process.env.PATH ?? ""));
}

/** Analysis calls the fake `tool` received (its `--version` probes excluded). */
const calls = (tool: string): number =>
	(fs.existsSync(callLog) ? fs.readFileSync(callLog, "utf8") : "")
		.split("\n")
		.filter(
			(line) => line.startsWith(tool + " ") && !line.includes("--version"),
		).length;

async function lintPhp(): Promise<{
	runners: string[];
	output: string;
}> {
	const file = fx.writeFile("a.php", "<?php\necho 1;\n");
	const { result, runners } = await dispatchLintDetailed(
		file,
		fx.projectDir,
		{ getFlag: (name) => (name === "no-lsp" ? true : undefined) },
		{ projectRoot: fx.projectDir },
	);
	return {
		runners: runners.map((r) => r.runnerId + ":" + r.result.status),
		output: result.output ?? "",
	};
}

describe("languages.php.lint mode all reaches a listed linter behind php-lint (#5838 r6 G1)", () => {
	beforeEach(() => {
		installFakeBinaries();
		fx.writeFile("phpstan.neon", "parameters:\n  level: 1\n");
	});
	afterEach(() => {
		callLog = "";
	});

	// G1a: the no-policy control. A clean php-lint ends the group and phpstan
	// stays unrun, as on master; the arm also proves the fake `php` is reached.
	it("no policy: a clean php -l ends the group; phpstan does not run", async () => {
		const { runners, output } = await lintPhp();
		expect(runners).toContain("php-lint:succeeded");
		expect(calls("php")).toBeGreaterThan(0);
		expect(calls("phpstan")).toBe(0);
		expect(output).not.toContain("PHPSTAN-FINDING");
	}, 30_000);

	// G1b: the default mode is `all`.
	it("tools [phpstan] (default mode all): php-lint and phpstan both run", async () => {
		fx.writeProject({ languages: { php: { lint: { tools: ["phpstan"] } } } });
		const { runners, output } = await lintPhp();
		expect(runners).toContain("php-lint:succeeded");
		expect(calls("phpstan")).toBe(1);
		expect(output).toContain("PHPSTAN-FINDING");
	}, 30_000);

	// G1c
	it("tools [phpstan] mode all: phpstan runs", async () => {
		fx.writeProject({
			languages: { php: { lint: { tools: ["phpstan"], mode: "all" } } },
		});
		const { output } = await lintPhp();
		expect(calls("phpstan")).toBe(1);
		expect(output).toContain("PHPSTAN-FINDING");
	}, 30_000);

	// G1d: the documented workaround stays as it was.
	it("tools [phpstan] mode fallback: phpstan runs, as before", async () => {
		fx.writeProject({
			languages: { php: { lint: { tools: ["phpstan"], mode: "fallback" } } },
		});
		const { output } = await lintPhp();
		expect(calls("phpstan")).toBe(1);
		expect(output).toContain("PHPSTAN-FINDING");
	}, 30_000);
});
