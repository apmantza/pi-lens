/**
 * #6383 acceptance 3: the fault table for the nine folded runner/client
 * outcome sites. Each row drives the site's real entry with only the process
 * boundary (`safeSpawnAsync`) faked, then asserts both the shared owner's
 * answer (`classifyRunOutcome`) and the site verdict's mapping of it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	SpawnFailureError,
	type SpawnResult,
} from "../../../../clients/safe-spawn.js";

const { safeSpawnAsync } = vi.hoisted(() => ({ safeSpawnAsync: vi.fn() }));
vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));

import { classifyRunOutcome } from "../../../../clients/dispatch/runners/utils/spawn-outcome.js";
import type { RunnerVerdict } from "../../../../clients/dispatch/types.js";
import { resetDegradationLedger } from "../../../../clients/degradation-ledger.js";
import { GitleaksClient } from "../../../../clients/gitleaks-client.js";
import { resetProjectLensConfigCache } from "../../../../clients/project-lens-config.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../../clients/project-trust.js";
import { resetPsScriptAnalyzerAvailability } from "../../../../clients/dispatch/runners/psscriptanalyzer.js";
import { resetDispatchAvailabilityState } from "../../../../clients/dispatch/runners/utils/runner-helpers.js";
import { resetRustAvailability } from "../../../../clients/rust-client.js";
import { resetWorkspaceTopology } from "../../../../clients/workspace-topology.js";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";

type Fault =
	| "timeout"
	| "signal"
	| "spawnError"
	| "emptyNonzero"
	| "missingReport";

type SiteId =
	| "govulncheck"
	| "report-scan"
	| "psscriptanalyzer"
	| "helm-iac"
	| "helm-render"
	| "trivy-config"
	| "gleam-check"
	| "rust-clippy"
	| "spotbugs";

const TIMEOUT_ERROR = new Error("Process timed out after 30000ms");

const FAULTS: Record<Fault, SpawnResult> = {
	timeout: {
		status: null,
		stdout: "",
		stderr: "",
		error: TIMEOUT_ERROR,
		failure: "timeout",
		spawnFailure: new SpawnFailureError(
			"timeout",
			TIMEOUT_ERROR.message,
			TIMEOUT_ERROR,
		),
	},
	signal: {
		status: null,
		signal: "SIGTERM",
		stdout: "",
		stderr: "",
	},
	spawnError: {
		status: -2,
		stdout: "",
		stderr: "",
		error: new Error("spawn tool ENOENT"),
	},
	emptyNonzero: { status: 1, stdout: "", stderr: "" },
	missingReport: { status: 1, stdout: "", stderr: "report was not written" },
};

interface Row {
	site: SiteId;
	fault: Fault;
	/** What classifyRunOutcome answers for this site's exact call shape. */
	kind: string;
	/** The site's own observable classification; defaults to `kind`. */
	siteKind?: string;
	/** Rows no folded branch could ever change, so they pass on base too. */
	passesPreFix?: boolean;
}

const ROWS: Row[] = [
	{ site: "govulncheck", fault: "timeout", kind: "did-not-run" },
	{ site: "govulncheck", fault: "signal", kind: "did-not-run" },
	{ site: "govulncheck", fault: "spawnError", kind: "did-not-run" },
	{
		site: "govulncheck",
		fault: "emptyNonzero",
		kind: "rejected-invocation",
	},
	{
		site: "report-scan",
		fault: "timeout",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{
		site: "report-scan",
		fault: "signal",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{
		site: "report-scan",
		fault: "spawnError",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{ site: "report-scan", fault: "emptyNonzero", kind: "report-missing" },
	{ site: "report-scan", fault: "missingReport", kind: "report-missing" },
	{
		site: "psscriptanalyzer",
		fault: "timeout",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{
		site: "psscriptanalyzer",
		fault: "signal",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{ site: "psscriptanalyzer", fault: "spawnError", kind: "did-not-run" },
	{
		site: "psscriptanalyzer",
		fault: "emptyNonzero",
		kind: "rejected-invocation",
		passesPreFix: true,
	},
	{ site: "helm-iac", fault: "timeout", kind: "did-not-run" },
	{ site: "helm-iac", fault: "signal", kind: "did-not-run" },
	{ site: "helm-iac", fault: "spawnError", kind: "did-not-run" },
	{
		site: "helm-iac",
		fault: "emptyNonzero",
		kind: "rejected-invocation",
	},
	{
		site: "helm-render",
		fault: "timeout",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{ site: "helm-render", fault: "signal", kind: "did-not-run" },
	{ site: "helm-render", fault: "spawnError", kind: "did-not-run" },
	{ site: "helm-render", fault: "emptyNonzero", kind: "did-not-run" },
	{
		site: "trivy-config",
		fault: "timeout",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{
		site: "trivy-config",
		fault: "signal",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{
		site: "trivy-config",
		fault: "spawnError",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{
		site: "trivy-config",
		fault: "emptyNonzero",
		kind: "rejected-invocation",
		passesPreFix: true,
	},
	{
		site: "gleam-check",
		fault: "timeout",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{
		site: "gleam-check",
		fault: "signal",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{
		site: "gleam-check",
		fault: "spawnError",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{ site: "gleam-check", fault: "emptyNonzero", kind: "did-not-run" },
	{
		site: "rust-clippy",
		fault: "timeout",
		kind: "did-not-run",
		passesPreFix: true,
	},
	{ site: "rust-clippy", fault: "signal", kind: "did-not-run" },
	{
		site: "rust-clippy",
		fault: "spawnError",
		kind: "did-not-run",
		siteKind: "server_error",
		passesPreFix: true,
	},
	{ site: "rust-clippy", fault: "emptyNonzero", kind: "did-not-run" },
	{ site: "spotbugs", fault: "timeout", kind: "did-not-run" },
	{ site: "spotbugs", fault: "signal", kind: "did-not-run" },
	{ site: "spotbugs", fault: "spawnError", kind: "did-not-run" },
	{
		site: "spotbugs",
		fault: "emptyNonzero",
		kind: "report-missing",
		passesPreFix: true,
	},
	{
		site: "spotbugs",
		fault: "missingReport",
		kind: "report-missing",
		passesPreFix: true,
	},
];

/** The classifyRunOutcome input each site uses, for the owner assertion. */
function ownerInput(site: SiteId, result: SpawnResult) {
	switch (site) {
		case "govulncheck":
			return {
				result,
				output: result.stdout ?? "",
				exitCodes: { ran: [3] },
			};
		case "report-scan":
			return { result, reportMissing: true, output: "" };
		case "psscriptanalyzer":
			return { result, output: result.stdout ?? "", exitCodes: { ran: [] } };
		case "helm-iac":
			return { result, output: result.stdout, exitCodes: { ran: [] } };
		case "helm-render":
			return {
				result,
				output: [result.stdout, result.stderr].filter(Boolean).join("\n"),
			};
		case "trivy-config":
			return {
				result,
				output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
				exitCodes: { ran: [] },
			};
		case "gleam-check":
			return {
				result,
				output: `${result.stderr || ""}\n${result.stdout || ""}`,
			};
		case "rust-clippy":
			return { result, output: `${result.stdout}${result.stderr}` };
		case "spotbugs":
			return { result, reportMissing: true };
	}
}

function analysisCall(site: SiteId, args: string[]): boolean {
	switch (site) {
		case "govulncheck":
			return args.includes("-mode=source");
		case "report-scan":
			return args.includes("--report-path");
		case "psscriptanalyzer":
			return args.includes("-File");
		case "helm-iac":
		case "trivy-config":
			return args[0] === "config";
		case "helm-render":
			return args[0] === "template";
		case "gleam-check":
			return args[0] === "check";
		case "rust-clippy":
			return args.includes("--message-format=json");
		case "spotbugs":
			return args.includes("-output");
	}
}

function extract(result: { summary?: string }, pattern: RegExp): string {
	return pattern.exec(result.summary ?? "")?.[1] ?? "unclassified";
}

function siteKindFromVerdict(site: SiteId, verdict: RunnerVerdict): string {
	switch (site) {
		case "psscriptanalyzer":
		case "trivy-config":
		case "gleam-check":
		case "rust-clippy":
		case "spotbugs":
			return (
				verdict.skipFault ??
				verdict.failureKind ??
				(verdict.status === "failed" ? "failed" : verdict.status)
			);
		case "helm-render":
			return (
				verdict.skipFault ??
				(verdict.diagnostics.some((d) => d.rule === "render-failed")
					? "chart-finding"
					: (verdict.failureKind ?? verdict.status))
			);
		default:
			return verdict.status;
	}
}

async function runSite(
	site: SiteId,
	env: { tmpDir: string },
	fault: Fault,
): Promise<string> {
	const result = FAULTS[fault];
	safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) => {
		if (analysisCall(site, args ?? [])) return { ...result };
		return { status: 0, stdout: "1.0.0", stderr: "" };
	});

	switch (site) {
		case "govulncheck": {
			const { GovulncheckClient } =
				await import("../../../../clients/govulncheck-client.js");
			fs.writeFileSync(
				path.join(env.tmpDir, "go.mod"),
				"module demo\n\ngo 1.21\n",
			);
			const scan = await new GovulncheckClient(false).analyze(env.tmpDir);
			return extract(
				scan,
				/\((did-not-run|rejected-invocation|report-missing)\)/,
			);
		}
		case "report-scan": {
			const scan = await new GitleaksClient(false).scan(env.tmpDir, {
				requireSignal: false,
			});
			const tagged = extract(
				scan,
				/\[(did-not-run|rejected-invocation|report-missing)\]/,
			);
			if (tagged !== "unclassified") return tagged;
			return scan.success === false ? "did-not-run" : "unclassified";
		}
		case "psscriptanalyzer": {
			const runner = (
				await import("../../../../clients/dispatch/runners/psscriptanalyzer.js")
			).default;
			const file = path.join(env.tmpDir, "script.ps1");
			fs.writeFileSync(file, "Write-Output 'hi'\n");
			const verdict = await runner.run(
				makeRunnerCtx(file, env.tmpDir, { kind: "powershell" }),
			);
			return siteKindFromVerdict(site, verdict);
		}
		case "helm-iac": {
			const { runIacPass } =
				await import("../../../../clients/dispatch/runners/helm-render.js");
			fs.writeFileSync(
				path.join(env.tmpDir, "Chart.yaml"),
				"apiVersion: v2\nname: demo\nversion: 0.1.0\n",
			);
			const diagnostics = await runIacPass({
				chartRoot: env.tmpDir,
				cwd: env.tmpDir,
				outputDir: path.join(env.tmpDir, "rendered"),
				manifests: [],
			});
			return extract(
				{ summary: diagnostics.map((d) => d.message).join("\n") },
				/\((did-not-run|rejected-invocation)\b/,
			);
		}
		case "helm-render": {
			const runner = (
				await import("../../../../clients/dispatch/runners/helm-render.js")
			).default;
			fs.writeFileSync(
				path.join(env.tmpDir, ".pi-lens.json"),
				JSON.stringify({ helm: { renderValidation: { enabled: true } } }),
			);
			fs.writeFileSync(
				path.join(env.tmpDir, "Chart.yaml"),
				"apiVersion: v2\nname: demo\nversion: 0.1.0\n",
			);
			const file = path.join(env.tmpDir, "templates", "deployment.yaml");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(
				file,
				"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: demo\n",
			);
			resetProjectLensConfigCache();
			resetWorkspaceTopology();
			const verdict = await runner.run(
				makeRunnerCtx(file, env.tmpDir, {
					kind: "yaml",
					projectRoot: env.tmpDir,
				}),
			);
			return siteKindFromVerdict(site, verdict);
		}
		case "trivy-config": {
			const runner = (
				await import("../../../../clients/dispatch/runners/trivy-config.js")
			).default;
			fs.writeFileSync(
				path.join(env.tmpDir, ".pi-lens.json"),
				JSON.stringify({ trivy: { enabled: true } }),
			);
			const file = path.join(env.tmpDir, "main.tf");
			fs.writeFileSync(file, 'resource "null_resource" "x" {}\n');
			resetProjectLensConfigCache();
			const verdict = await runner.run(
				makeRunnerCtx(file, env.tmpDir, { kind: "terraform" }),
			);
			return siteKindFromVerdict(site, verdict);
		}
		case "gleam-check": {
			const runner = (
				await import("../../../../clients/dispatch/runners/gleam-check.js")
			).default;
			const file = path.join(env.tmpDir, "src", "app.gleam");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "pub fn main() { 1 }\n");
			const verdict = await runner.run(
				makeRunnerCtx(file, env.tmpDir, { kind: "gleam" }),
			);
			return siteKindFromVerdict(site, verdict);
		}
		case "rust-clippy": {
			const runner = (
				await import("../../../../clients/dispatch/runners/rust-clippy.js")
			).default;
			fs.writeFileSync(
				path.join(env.tmpDir, "Cargo.toml"),
				'[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
			);
			const file = path.join(env.tmpDir, "src", "main.rs");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "fn main() {}\n");
			const verdict = await runner.run(
				makeRunnerCtx(file, env.tmpDir, { kind: "rust" }),
			);
			return siteKindFromVerdict(site, verdict);
		}
		case "spotbugs": {
			const mod =
				await import("../../../../clients/dispatch/runners/spotbugs.js");
			mod._resetSpotbugsCacheForTests();
			fs.writeFileSync(path.join(env.tmpDir, "pom.xml"), "<project/>");
			const classes = path.join(env.tmpDir, "target", "classes");
			fs.mkdirSync(classes, { recursive: true });
			fs.writeFileSync(
				path.join(classes, "Foo.class"),
				Buffer.from([0xca, 0xfe]),
			);
			const file = path.join(env.tmpDir, "src", "Foo.java");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "class Foo {}\n");
			const verdict = await mod.default.run(
				makeRunnerCtx(file, env.tmpDir, { kind: "java" }),
			);
			return siteKindFromVerdict(site, verdict);
		}
	}
}

beforeEach(() => {
	safeSpawnAsync.mockReset();
	resetDegradationLedger();
	resetDispatchAvailabilityState();
	resetRustAvailability();
	resetPsScriptAnalyzerAvailability();
	resetProjectTrust();
	setProjectTrustState("trusted");
	resetProjectLensConfigCache();
	resetWorkspaceTopology();
});

describe("folded runner/client fault table (#6383)", () => {
	it.each(ROWS)(
		"$site on $fault classifies as $kind",
		async ({ site, fault, kind, siteKind }) => {
			const result = FAULTS[fault];
			expect(
				classifyRunOutcome(ownerInput(site, result)).kind,
				`owner answer for ${site}/${fault}`,
			).toBe(kind);

			const env = setupTestEnvironment(`pi-lens-outcome-${site}-`);
			try {
				const observed = await runSite(site, env, fault);
				expect(observed, `${site}/${fault} site classification`).toBe(
					siteKind ?? kind,
				);
			} finally {
				env.cleanup();
			}
		},
	);
});
