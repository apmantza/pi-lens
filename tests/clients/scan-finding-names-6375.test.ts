/**
 * #6375 step 2: a stored scan finding keeps the folder its scan ran in.
 *
 * Recurrence: a project scan stored a name such as `app/x.go`, and the turn
 * end guessed its folder. From a folder named `app` the guess dropped the
 * first segment, so the message named `x.go`, and could name a different file.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { CacheManager } from "../../clients/cache-manager.js";
import { evaluateGitGuard } from "../../clients/git-guard.js";
import { GovulncheckClient } from "../../clients/govulncheck-client.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { consumeTurnEndFindings } from "../../clients/runtime-context.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import * as safeSpawn from "../../clients/safe-spawn.js";
import { TrivyClient } from "../../clients/trivy-client.js";
import { setupTestEnvironment } from "./test-utils.js";

type Scanner = "trivy" | "govulncheck";

function write(file: string, text = "package app\n"): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

/** A project folder named `app` with a nested project `app`, each with `x.go`. */
function project(throughLink = false) {
	const env = setupTestEnvironment("pi-lens-scan-names-");
	const real = path.join(env.tmpDir, "app");
	write(path.join(real, "go.mod"), "module demo\n");
	write(path.join(real, ".pi-lens.json"), '{ "trivy": { "enabled": true } }');
	write(path.join(real, "x.go"));
	write(path.join(real, "app", "go.mod"), "module demo/app\n");
	write(path.join(real, "app", "x.go"));
	write(path.join(real, "src", "edited.ts"), "export const v = 1;\n");
	let cwd = real;
	if (throughLink) {
		cwd = path.join(env.tmpDir, "linked", "app");
		fs.mkdirSync(path.dirname(cwd));
		fs.symlinkSync(real, cwd, "junction");
	}
	const runtime = new RuntimeCoordinator();
	runtime.setTelemetryIdentity({ sessionId: "scan-names" });
	const cacheManager = new CacheManager(false);
	cacheManager.addModifiedRange(
		path.join(cwd, "src", "edited.ts"),
		{ start: 1, end: 1 },
		false,
		cwd,
		"scan-names",
	);
	return { env, real, cwd, runtime, cacheManager };
}

/** Run the real client over a scripted tool report, as session_start does. */
async function scan(scanner: Scanner, cwd: string): Promise<unknown> {
	const client =
		scanner === "trivy" ? new TrivyClient(false) : new GovulncheckClient(false);
	vi.spyOn(
		client as unknown as { ensureAvailable: () => Promise<boolean> },
		"ensureAvailable",
	).mockResolvedValue(true);
	const spawn = vi
		.spyOn(safeSpawn, "safeSpawnAsync")
		.mockImplementation(async (_cmd, argv) => {
			if (scanner === "trivy") {
				fs.writeFileSync(
					argv[argv.indexOf("--output") + 1],
					JSON.stringify({
						Results: [
							{
								Target: "app/x.go",
								Secrets: [{ RuleID: "github-pat", StartLine: 1 }],
							},
						],
					}),
				);
				return { status: 0, stdout: "", stderr: "" };
			}
			const stdout = [
				{ config: {} },
				{
					finding: {
						osv: "GO-1",
						trace: [
							{
								module: "demo",
								function: "f",
								position: { filename: "app/x.go", line: 1 },
							},
						],
					},
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n");
			return { status: 0, stdout, stderr: "" };
		});
	try {
		return scanner === "trivy"
			? await (client as TrivyClient).scan(cwd)
			: await (client as GovulncheckClient).analyze(cwd);
	} finally {
		spawn.mockRestore();
	}
}

/** The same report as it was stored before this change: bare names. */
function oldRecord(scanner: Scanner): unknown {
	const scannedAt = new Date().toISOString();
	return scanner === "trivy"
		? {
				success: true,
				scannedAt,
				findings: [],
				licenses: [],
				secrets: [{ ruleId: "github-pat", file: "app/x.go", line: 1 }],
			}
		: {
				success: true,
				scannedAt,
				findings: [
					{
						osv: "GO-1",
						trace: [{ module: "demo", filename: "app/x.go", line: 1 }],
					},
				],
			};
}

async function turnEnd(p: ReturnType<typeof project>): Promise<string> {
	await handleTurnEnd({
		ctxCwd: p.cwd,
		getFlag: (name: string) => name === "lens-guard",
		dbg: () => {},
		runtime: p.runtime,
		cacheManager: p.cacheManager,
		knipClient: { ensureAvailable: async () => false },
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
	} as any);
	return (
		consumeTurnEndFindings(p.cacheManager, p.cwd)?.messages?.[0]?.content ?? ""
	);
}

/** The line of the message that names the finding. */
function findingLine(content: string, scanner: Scanner): string {
	const id = scanner === "trivy" ? "github-pat" : "GO-1";
	return content.split("\n").find((line) => line.includes(id)) ?? "";
}

describe.each(["trivy", "govulncheck"] as const)(
	"stored %s names keep their scan folder (#6375)",
	(scanner) => {
		async function namesNested(source: "scan" | "old", linked: boolean) {
			const p = project(linked);
			try {
				const data =
					source === "scan" ? await scan(scanner, p.cwd) : oldRecord(scanner);
				p.cacheManager.writeCache(scanner, data, p.cwd);
				// The scan stores the full name, so no later reader needs the folder.
				if (source === "scan")
					expect(JSON.stringify(data)).toContain(
						JSON.stringify(normalizeMapKey(path.join(p.real, "app", "x.go"))),
					);

				const line = findingLine(await turnEnd(p), scanner);

				expect(line).toContain(path.join("app", "x.go"));
				if (scanner === "trivy") {
					// The commit answer blocks; it names no file for a cached scan.
					const answer = evaluateGitGuard(p.runtime, p.cacheManager, p.cwd);
					expect(answer.block).toBe(true);
				}
			} finally {
				p.env.cleanup();
			}
		}

		it("names app/x.go for a fresh scan", () => namesNested("scan", false));

		it("names app/x.go for a fresh scan through a link", () =>
			namesNested("scan", true));

		it("names app/x.go for a record stored with bare names", () =>
			namesNested("old", false));

		it("never names x.go for a file deleted since the scan", async () => {
			const p = project();
			try {
				p.cacheManager.writeCache(scanner, await scan(scanner, p.cwd), p.cwd);
				fs.rmSync(path.join(p.real, "app", "x.go"));

				const line = findingLine(await turnEnd(p), scanner);

				// A secret IS the deleted file's text, so it drops; a CVE stays,
				// under its own name.
				if (scanner === "trivy") expect(line).toBe("");
				else expect(line).toContain(`(${path.join("app", "x.go")} `);
			} finally {
				p.env.cleanup();
			}
		});
	},
);
