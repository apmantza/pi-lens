// lane: default. The process boundary (safe-spawn) is the only double.
/**
 * #6735: a config the linter could not read was dropped, and the run on the
 * default settings read as a run on the project's. The tool outputs are real captures (SwiftLint 0.65.1,
 * PSScriptAnalyzer 1.25.0).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FactStore } from "../../../../clients/dispatch/fact-store.js";

const { safeSpawnAsync } = vi.hoisted(() => ({ safeSpawnAsync: vi.fn() }));

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));
import psscriptanalyzer from "../../../../clients/dispatch/runners/psscriptanalyzer.js";
import swiftlint from "../../../../clients/dispatch/runners/swiftlint.js";

const capture = (name: string) =>
	fs.readFileSync(
		path.join(__dirname, "../../../fixtures/skipped-not-clean", name),
		"utf8",
	);

const answer = (status: number, stdout = "", stderr = "") => ({
	status,
	stdout,
	stderr,
});

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-skipped-"));
	safeSpawnAsync.mockReset();
});
afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

function ctx(name: string, kind: "swift" | "powershell") {
	const filePath = path.join(dir, name);
	fs.writeFileSync(filePath, "\n");
	return {
		filePath,
		cwd: dir,
		kind,
		fileRole: "source" as const,
		pi: { getFlag: () => false },
		autofix: false,
		deltaMode: true,
		facts: new FactStore(),
		hasTool: async () => true,
		log: () => {},
	};
}

describe("swiftlint on a config it cannot parse (#6735)", () => {
	it("says the config was refused and keeps the default findings", async () => {
		const stdout = capture("swiftlint-broken-config.stdout.json");
		const stderr = capture("swiftlint-broken-config.stderr.txt");
		safeSpawnAsync.mockImplementation(async (_exe, args: string[]) =>
			args.includes("--reporter")
				? answer(
						2,
						stdout.replaceAll("/probe/sw", JSON.stringify(dir).slice(1, -1)),
						stderr,
					)
				: answer(0, "0.65.1"),
		);
		const res = await swiftlint.run(ctx("bad.swift", "swift"));
		expect(res.diagnostics.map((d) => d.rule)).toContain("identifier_name");
		expect(res.rejectedConfig?.detail ?? "").toContain(
			"Cannot parse YAML file",
		);
		expect(res.rejectedConfig?.detail ?? "").not.toContain("Linting");
	});
});

describe("PSScriptAnalyzer on a settings file PowerShell cannot parse (#6735)", () => {
	it("says the settings were not read and keeps the default findings", async () => {
		safeSpawnAsync.mockImplementation(async (_exe, args: string[]) =>
			args.includes("-File")
				? answer(0, capture("psscriptanalyzer-broken-settings.json"))
				: answer(0, "1.25.0"),
		);
		const res = await psscriptanalyzer.run(ctx("bad.ps1", "powershell"));
		expect(res.diagnostics.map((d) => [d.rule, d.line])).toEqual([
			["PSUseDeclaredVarsMoreThanAssignments", 2],
		]);
		expect(res.rejectedConfig).toMatchObject({
			file: "/probe/ps/PSScriptAnalyzerSettings.psd1",
			detail: "Missing closing '}' in statement block or type definition.",
		});
	});
});
