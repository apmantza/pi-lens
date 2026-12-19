/**
 * #6383 census: a dispatch runner or client must not decide from raw spawn
 * status whether a tool ran. `classifyRunOutcome` and the tool-failure helpers
 * own that verdict; this fail-closed sweep admits only the owner modules, the
 * known probe-only checks, and the named exit-contract exceptions below.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { assertNonEmptyScan, stripSource } from "../../../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../../../support/test-timeout-scale.js";

const REPO = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../../..",
);
const CLIENTS = path.join(REPO, "clients");

const OWNER_FILES = new Set([
	"clients/dispatch/runners/utils/spawn-outcome.ts",
	"clients/dispatch/runners/utils/tool-failure.ts",
	"clients/safe-spawn.ts",
]);

/** Named admissions: each must still carry its reason and a live status check. */
const ADMITTED: Record<string, string> = {
	"clients/dispatch/runners/shfmt.ts":
		"shfmt's documented 0/1/>1 exit contract after skipUnlessToolRan",
	"clients/dispatch/runners/oxlint.ts":
		"oxlint's documented exit-code contract after finishParsedRun",
	"clients/dispatch/runners/biome-check.ts":
		"biome check's report-presence contract owned by finishParsedRun",
	"clients/dispatch/runners/cpp-check.ts":
		"documented cppcheck exit-status findings contract",
	"clients/dispatch/runners/cue-vet.ts":
		"documented cue vet findings contract after spawnFailedWithNoOutput",
	"clients/dispatch/runners/fish-indent.ts":
		"documented fish_indent --check format-exit contract after skipUnlessToolRan",
	"clients/dispatch/runners/helm-lint.ts":
		"timeout routed through skipUnlessToolRan; exit status parsed as helm report",
	"clients/dispatch/runners/phpstan.ts":
		"documented phpstan nonzero findings contract",
	"clients/dispatch/runners/prisma-validate.ts":
		"spawn outcome routed through skipUnlessToolRan; parser owns report reading",
	"clients/ast-grep-client.ts":
		"documented ast-grep CLI findings/error exit contract",
	"clients/dispatch/integration.ts":
		"integration harness process exit checks, not a dispatch analysis outcome",
	"clients/lsp/client.ts":
		"child process exitCode liveness checks, not a dispatch analysis outcome",
	"clients/biome-client.ts":
		"availability probe status === 0, not an analysis outcome",
	"clients/dead-code-client.ts":
		"availability probe status === 0, not an analysis outcome",
	"clients/file-utils.ts":
		"git/OS command probe, not a dispatch analysis outcome",
	"clients/formatters.ts":
		"formatter probe success checks, not a dispatch analysis outcome",
	"clients/git-tracked-ignore.ts":
		"git command exit status, not a dispatch analysis outcome",
	"clients/installer/index.ts":
		"installer probe and download exit status, not a dispatch analysis outcome",
	"clients/installer/managed-tool-refresh.ts":
		"installer probe exit status, not a dispatch analysis outcome",
	"clients/lsp/launch.ts":
		"language server launch probe, not a dispatch analysis outcome",
	"clients/lsp/server-launch.ts":
		"language server launch probe, not a dispatch analysis outcome",
	"clients/mcp/review.ts":
		"MCP review tool status, not a dispatch analysis outcome",
	"clients/metrics/complexity-baseline.ts":
		"metrics script status, not a dispatch analysis outcome",
	"clients/opaque-mutation-scan.ts":
		"git and shell status checks, not a dispatch analysis outcome",
	"clients/package-manager.ts":
		"package manager exit status, not a dispatch analysis outcome",
	"clients/pipeline.ts":
		"pipeline probe status checks, not a dispatch analysis outcome",
	"clients/sg-runner.ts": "ast-grep documented exit-code contract",
	"clients/shared-checkout-guard.ts":
		"git status check, not a dispatch analysis outcome",
	"clients/staged-delta.ts":
		"git command exit status, not a dispatch analysis outcome",
	"clients/test-runner-client.ts":
		"test runner process status, not a dispatch analysis outcome",
	"clients/zizmor-config.ts":
		"zizmor probe status, not a dispatch analysis outcome",
	"clients/dispatch/runners/utils/availability-policy.ts":
		"availability probe failure classification, not a dispatch analysis outcome",
	"clients/dispatch/runners/utils/runner-helpers.ts":
		"availability probe checks, not a dispatch analysis outcome",
};

/** Owner outcome objects: `outcome.status` is already classified. */
const OUTCOME_VARS = new Set([
	"outcome",
	"runOutcome",
	"scanOutcome",
	"renderOutcome",
	"classified",
]);

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "deps") continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(full, out);
		else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts"))
			out.push(full);
	}
	return out;
}

interface Hit {
	line: number;
	text: string;
}

/** Status-only ran-or-not branches in comment-and-string-blanked source. */
function statusBranches(source: string): Hit[] {
	const blanked = stripSource(source, { strings: "blank" });
	const hits: Hit[] = [];
	const lines = blanked.split(/\r?\n/);
	const original = source.split(/\r?\n/);
	const alias = new Set<string>();
	const direct =
		/(?:(?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*\.)?(?:status|exitCode)\s*(?:===|!==|==|!=|<=|>=|<|>)\s*(?:0|null|undefined)\b|(?:0|null|undefined)\s*(?:===|!==|==|!=|<=|>=|<|>)\s*(?:(?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*\.)?(?:status|exitCode)\b/;
	const nullishBranch =
		/\.(?:status|exitCode)\s*\?\?\s*(?:0|null|undefined)\s*\)?\s*(?:===|!==|==|!=|<=|>=|<|>)/;
	const truthy =
		/\b(?:if|while)\s*\(\s*!?\s*(?:[A-Za-z_$][\w$]*\.)*(?:status|exitCode)\b\s*\)/;
	const subscript =
		/\[\s*["']status["']\s*\]\s*(?:===|!==|==|!=|<=|>=|<|>)\s*(?:0|null|undefined)\b/;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const rawLine = original[i] ?? "";
		const declaration = line.match(
			/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]*\.status\b/,
		);
		if (declaration) alias.add(declaration[1]!);
		let hit =
			direct.test(line) ||
			nullishBranch.test(line) ||
			truthy.test(line) ||
			subscript.test(rawLine);
		if (!hit) {
			for (const name of alias) {
				const cmp = new RegExp(
					`(?<![\\w$.])${name.replace(/\$/g, "\\$")}\\s*(?:===|!==|==|!=|<=|>=|<|>)\\s*(?:0|null|undefined)\\b`,
				);
				if (cmp.test(line)) {
					hit = true;
					break;
				}
			}
		}
		if (!hit) {
			const handoff =
				/\b(?:return|if|while)\b[^;]*[A-Za-z_$][\w$]*\s*\([^)]*\.(?:status|exitCode)\b/.test(
					line,
				);
			if (handoff) hit = true;
		}
		if (!hit) continue;
		const varName = line.match(
			/(?:([A-Za-z_$][\w$]*)\.)?(?:status|exitCode)\b/,
		)?.[1];
		if (varName && OUTCOME_VARS.has(varName)) continue;
		// Pure probe success checks (`!probe.error && probe.status === 0`) are
		// availability probes, not dispatch analysis outcomes.
		if (
			/(?:![\w$.]*\.error\s*&&\s*[\w$.]*\.status\s*===?\s*0)/.test(line) ||
			/(?:[\w$.]*\.error\s*\|\|\s*[\w$.]*\.status\s*(?:!==|!=)\s*0)/.test(line)
		) {
			continue;
		}
		// A status passed to an owner helper is classified by that owner.
		if (
			/\b(?:classifyRunOutcome|processCutShort|spawnFailedWithNoOutput|spawnTimedOut|skipUnlessToolRan|faultIfCutShort|formatToolFailure|formatRunOutcomeFailure|finishParsedRun)\s*\(/.test(
				line,
			)
		) {
			continue;
		}
		hits.push({ line: i + 1, text: rawLine.trim() });
	}
	return hits;
}

describe("run-outcome census (#6383)", () => {
	const files = walk(CLIENTS).map((full) =>
		path.relative(REPO, full).replace(/\\/g, "/"),
	);
	const population = files.filter((rel) => !OWNER_FILES.has(rel));

	it(
		"scans a non-trivial population and keeps every admission live",
		() => {
			assertNonEmptyScan("run-outcome census", population.length, 200);
			for (const [rel, reason] of Object.entries(ADMITTED)) {
				expect(files).toContain(rel);
				expect(reason.length).toBeGreaterThan(12);
			}
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it(
		"refuses a raw status-only ran-or-not branch outside the admitted files",
		() => {
			const violations: string[] = [];
			for (const rel of population) {
				if (ADMITTED[rel]) continue;
				const source = fs.readFileSync(path.join(REPO, rel), "utf8");
				for (const hit of statusBranches(source)) {
					violations.push(`${rel}:${hit.line}: ${hit.text}`);
				}
			}
			expect(violations).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("fails closed on an alias, an indirect call and a computed property", () => {
		const plants = [
			'const s = result.status; if (s !== 0) return faultSkip("rejected-invocation");',
			'const o = { run: spawnSync("probe") }; if (o.run.status !== 0) return faultSkip("did-not-run");',
			'if (result["status"] === null) return faultSkip("did-not-run");',
			"const check = (s) => s !== 0; return check(result.status);",
		];
		for (const plant of plants) {
			expect(statusBranches(plant), plant).not.toEqual([]);
		}
	});
});
