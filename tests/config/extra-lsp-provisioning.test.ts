// #6247 round 2: the extra LSP provisioning step must install only pinned
// working payloads under the cached tool tree, verify archives, bound its
// time, and degrade a failed server to unavailable without failing the job.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

const ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW = resolve(ROOT, ".github/workflows/tool-smoke.yml");

function loadWorkflow(): any {
	return yaml.load(readFileSync(WORKFLOW, "utf8"));
}
function extraStep(): any {
	const steps = loadWorkflow().jobs["tool-smoke"].steps as any[];
	const step = steps.find((s) =>
		String(s.name ?? "").startsWith("Provision extra LSP servers"),
	);
	expect(step).toBeDefined();
	return step;
}
function helperStep(tool: string): any {
	const steps = loadWorkflow().jobs["tool-smoke"].steps as any[];
	const step = steps.find(
		(s) =>
			s.uses === "./.github/actions/fetch-verified" && s.with?.tool === tool,
	);
	expect(step).toBeDefined();
	return step;
}

describe("tool-smoke extra LSP provisioning (#6247 r2)", () => {
	it("bounds the provisioning step and keeps the job bound above it", () => {
		const step = extraStep();
		const job = loadWorkflow().jobs["tool-smoke"];
		expect(typeof step["timeout-minutes"]).toBe("number");
		expect(step["timeout-minutes"]).toBeGreaterThanOrEqual(15);
		expect(job["timeout-minutes"]).toBeGreaterThanOrEqual(
			step["timeout-minutes"] + 110,
		);
	});

	it("drops nixd and pins working installs of the other four servers", () => {
		const run = String(extraStep().run);
		expect(run).not.toMatch(/cargo install.*nixd/);
		expect(run).not.toMatch(/\bnixd\b.*\/nixd|bin\/nixd/);
		expect(run).toContain("ocaml-lsp-server.1.21.0");
		expect(run).toContain("ocaml-base-compiler.5.2.1");
		expect(run).not.toContain("ocaml-lsp-server.1.26.1");
		expect(run).toContain("--strip-components=1");
		expect(run).toContain('"$bin/shuck" --version');
		expect(run).toContain('"$bin/lake" --version');
		expect(run).toContain('"$bin/ocamllsp" --version');
	});

	it("keeps payloads inside the cached PI_LENS_HOME/tools tree and verifies checksums", () => {
		const run = String(extraStep().run);
		expect(run).toContain('extra="$PI_LENS_HOME/tools/extra-lsps"');
		expect(run).not.toMatch(/extra="\$PI_LENS_HOME\/extra-lsps"/);
		const pins: Array<[string, string]> = [
			[
				"elixir-ls",
				"bac08322ea3698157eb2373bb5b65e38c15df9dd41e1c06f142f874367fa472f",
			],
			[
				"lean",
				"989267d989e6fa830df3106dc5fccddc97abf63e3ad9e19e697f47df62e5094c",
			],
			[
				"shuck",
				"b181785d342bf263ca89e4f79d8edec2983de8d451f310e7823b23f3716f6383",
			],
		];
		for (const [tool, sha256] of pins) {
			const step = helperStep(tool);
			expect(step.with.sha256).toBe(sha256);
			expect(step.with.url).toMatch(/\/releases\/download\//);
		}
	});

	it("degrades each install failure to a warning and never exits non-zero", () => {
		const run = String(extraStep().run);
		for (const server of ["elixir-ls", "Lean", "ocaml-lsp-server", "shuck"])
			expect(run).toContain(`::warning::${server}`);
		expect(run).not.toMatch(/\n\s*exit 1/);
	});
});
