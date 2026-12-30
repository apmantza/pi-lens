/**
 * phpstan runs beside a clean `php -l` (#6742), and `languages.php.lint`
 * (#195) keeps its meaning.
 *
 * RECURRENCE THIS PREVENTS: PHP's plan held `lsp`, `php-lint` and `phpstan`
 * in one fallback group, so a clean `php -l` (or a clean language server)
 * ended the group before `phpstan` started, on every file that parses. A
 * configured phpstan project reported nothing.
 *
 * Production path: the real `dispatchLintDetailed`, the real `php-lint` and
 * `phpstan` runners, real config files on disk; `php` and `phpstan` are fake
 * executables on PATH that log every call, so the log is the independent
 * witness of what ran. Language servers are off (`--no-lsp`); the group
 * split with them on is pinned in plan-exposure.test.ts.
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

describe("phpstan on a PHP file that parses (#6742)", () => {
	beforeEach(() => {
		installFakeBinaries();
	});
	afterEach(() => {
		callLog = "";
	});

	const withConfig = () =>
		fx.writeFile("phpstan.neon", "parameters:\n  level: 1\n");

	it("no policy: a clean php -l does not stop phpstan", async () => {
		withConfig();
		const { runners, output } = await lintPhp();
		expect(runners).toContain("php-lint:succeeded");
		expect(calls("phpstan")).toBe(1);
		expect(output).toContain("PHPSTAN-FINDING");
	}, 30_000);

	it("no phpstan config: phpstan is not spawned and says nothing", async () => {
		const { runners, output } = await lintPhp();
		expect(runners).toContain("phpstan:skipped");
		expect(calls("phpstan")).toBe(0);
		expect(output).not.toContain("phpstan");
	}, 30_000);

	it.each([undefined, "all"])(
		"tools [phpstan] mode %s: php-lint and phpstan both run",
		async (mode) => {
			withConfig();
			fx.writeProject({
				languages: { php: { lint: { tools: ["phpstan"], mode } } },
			});
			const { runners, output } = await lintPhp();
			expect(runners).toContain("php-lint:succeeded");
			expect(calls("phpstan")).toBe(1);
			expect(output).toContain("PHPSTAN-FINDING");
		},
		30_000,
	);

	it("tools [phpstan] mode fallback: phpstan runs", async () => {
		withConfig();
		fx.writeProject({
			languages: { php: { lint: { tools: ["phpstan"], mode: "fallback" } } },
		});
		const { output } = await lintPhp();
		expect(calls("phpstan")).toBe(1);
		expect(output).toContain("PHPSTAN-FINDING");
	}, 30_000);

	// Recurrence: the review of #6752. In its own group phpstan counts as a
	// fallback, and a file it had checked read as "no runner checks these files".
	it("php-lint disabled: phpstan's answer still counts as a check", async () => {
		withConfig();
		fx.writeProject({ dispatch: { disabledRunners: ["php-lint"] } });
		const { output } = await lintPhp();
		expect(calls("php")).toBe(0);
		expect(output).toContain("PHPSTAN-FINDING");
		expect(output).not.toContain("no runner checks these files");
	}, 30_000);

	// An empty list runs no linter (#195): the new group is governed too.
	it("tools []: phpstan is not spawned", async () => {
		withConfig();
		fx.writeProject({ languages: { php: { lint: { tools: [] } } } });
		await lintPhp();
		expect(calls("phpstan")).toBe(0);
	}, 30_000);
});
