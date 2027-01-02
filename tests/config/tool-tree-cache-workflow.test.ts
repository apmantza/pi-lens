// #4358: the nightly smoke workflows restore the managed tool tree through the
// `tool-tree-cache` composite action, keyed on the installer registry's hash so
// a pin change installs cold. Each case names the recurrence it keeps out. The
// scan reads parsed YAML, never the text, so a comment cannot satisfy it.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { workflowDocument } from "../../scripts/dispatch-safety.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const ACTION_DIR = ".github/actions/tool-tree-cache";
const read = (file: string) => readFileSync(resolve(ROOT, file), "utf8");

type Step = {
	id?: string;
	name?: string;
	if?: string;
	uses?: string;
	run?: string;
	with?: Record<string, string>;
	env?: Record<string, string>;
};
type Doc = {
	jobs?: Record<string, { steps?: Step[] }>;
	runs?: { steps?: Step[] };
};
const parse = (file: string) => workflowDocument(read(file)) as Doc;

const CONSUMERS: Array<{ file: string; job: string; prefix: string }> = [
	{
		file: ".github/workflows/tool-smoke.yml",
		job: "tool-smoke",
		prefix: "tool-smoke-tools",
	},
	{
		file: ".github/workflows/parser-smoke.yml",
		job: "parser-smoke",
		prefix: "parser-smoke-tools",
	},
];

const isAction = (step: Step) => step.uses === `./${ACTION_DIR}`;
const isInstall = (step: Step) =>
	typeof step.run === "string" && /--install\b/.test(step.run);

describe("tool-tree cache composite action (#4358)", () => {
	const action = parse(`${ACTION_DIR}/action.yml`);
	const steps = action.runs?.steps ?? [];

	// Recurrence: `hashFiles` of a path that does not exist returns the empty
	// string, so renaming or splitting the installer registry would leave the key
	// constant and a pin change would restore the stale tree forever, with no
	// error. The hashed file must exist and must still hold the TOOLS registry.
	it("keys on a file that exists and holds the installer registry", () => {
		const hashed = steps
			.flatMap((step) => Object.values(step.env ?? {}))
			.flatMap((value) =>
				[...String(value).matchAll(/hashFiles\('([^']+)'\)/g)].map(
					(match) => match[1],
				),
			);
		expect(hashed).toEqual(["clients/installer/index.ts"]);
		for (const file of hashed) {
			expect(existsSync(resolve(ROOT, file)), file).toBe(true);
			expect(read(file)).toMatch(/^export const TOOLS: ToolDefinition\[\]/m);
		}
	});

	// Recurrence: an empty hash passed the step above in CI once the file moved;
	// the step itself must refuse to build a key from nothing.
	it("fails the key step when the pins hash to nothing", () => {
		const key = steps.find((step) => step.id === "key");
		expect(key?.run).toMatch(/test -n "\$PINS"/);
	});

	// Recurrence: a restore keyed differently from its save never hits.
	it("restores and saves under the one key the key step resolved", () => {
		const restore = steps.find((step) => step.id === "restore");
		const save = steps.find((step) =>
			step.uses?.includes("actions/cache/save"),
		);
		expect(restore?.with?.key).toBe("${{ steps.key.outputs.key }}");
		expect(save?.with?.key).toBe("${{ steps.key.outputs.key }}");
		expect(restore?.with?.path).toBe(save?.with?.path);
	});

	// Recurrence: a stale install lock saved in the tree would make the next
	// job wait on a lock whose holder never existed.
	it("leaves the install locks out of the cached tree", () => {
		const restore = steps.find((step) => step.id === "restore");
		expect(restore?.with?.path).toContain(
			"!${{ env.PI_LENS_HOME }}/tools/.install.lock*",
		);
	});

	// Recurrence: #6735, tryGemInstall wrote ruby-lsp launcher stubs into
	// $PI_LENS_HOME/bin while Ruby installed the gem outside $PI_LENS_HOME.
	// Restoring the cached stub without its gem made RubyServer.spawn bypass
	// tryGemInstall and crash on Gem::GemNotFoundException in 75ms.
	it("leaves ruby-lsp gem stubs out of the cached bin dir and clears stale ones on restore", () => {
		const restore = steps.find((step) => step.id === "restore");
		expect(restore?.with?.path).toContain(
			"!${{ env.PI_LENS_HOME }}/bin/ruby-lsp*",
		);
		const clean = steps.find(
			(step) => typeof step.run === "string" && step.run.includes("ruby-lsp*"),
		);
		expect(clean?.if).toContain("inputs.mode == 'restore'");
	});

	describe.each(CONSUMERS)("$file", ({ file, job, prefix }) => {
		const jobSteps = parse(file).jobs?.[job]?.steps ?? [];
		const restoreAt = jobSteps.findIndex(
			(step) => isAction(step) && step.with?.mode === "restore",
		);
		const saveAt = jobSteps.findIndex(
			(step) => isAction(step) && step.with?.mode === "save",
		);
		const firstInstall = jobSteps.findIndex(isInstall);
		const lastInstall = jobSteps.reduce(
			(last, step, index) => (isInstall(step) ? index : last),
			-1,
		);

		// Recurrence: a restore after the first `--install` step restores over a
		// tree the job already populated, and a save before the last one leaves
		// the later layers' tools out of the cache.
		it("restores before the first --install step and saves after the last", () => {
			expect(firstInstall).toBeGreaterThan(-1);
			expect(restoreAt).toBeGreaterThan(-1);
			expect(restoreAt).toBeLessThan(firstInstall);
			expect(saveAt).toBeGreaterThan(lastInstall);
		});

		// Recurrence: review r1 F2 (#4358) and #6164 F1. The key is first-wins
		// for the week. Run 38586046285 went red at the LSP handshake layer, nine
		// later layers were skipped, and the save still ran: that partial tree
		// was then restored all week. Later, adding `if: ${{ !cancelled() }}` to
		// the final `--install` step (`lsp_budgets`) made
		// `steps.lsp_budgets.outcome != 'skipped'` always true unless cancelled,
		// re-opening the cache-poisoning path whenever an earlier `--install`
		// step failed. For `tool-smoke.yml`, the save gate must require
		// `outcome == 'success'` for EVERY `--install` step, admitting only the
		// known-good state and refusing any failed, skipped, or unknown outcome.
		it("saves only once the install steps ran cleanly, not after a cancel or an exact hit", () => {
			const save = jobSteps[saveAt];
			const restore = jobSteps[restoreAt];
			const last = jobSteps[lastInstall];
			expect(restore.id).toBeTruthy();
			expect(last.id).toBeTruthy();
			if (file === ".github/workflows/tool-smoke.yml") {
				const installSteps = jobSteps.filter(isInstall);
				const installIds = installSteps.map((step) => {
					expect(step.id, step.name).toBeTruthy();
					return step.id as string;
				});
				const expected = [
					"!cancelled()",
					`steps.${restore.id}.outputs.cache-hit != 'true'`,
					...installIds.map((id) => `steps.${id}.outcome == 'success'`),
				].join(" && ");
				expect(save.if).toBe(`\${{ ${expected} }}`);

				// Evaluate the real workflow `if:` string across scenarios (same
				// pattern as tests/config/release-publish-gate.test.ts).
				const evaluateSaveIf = (
					condition: string,
					scenario: {
						cancelled: boolean;
						cacheHit: string;
						outcomes: Record<string, string>;
					},
				): boolean => {
					let expr = condition
						.replace(/^\s*\$\{\{/, "")
						.replace(/\}\}\s*$/, "")
						.replaceAll("!cancelled()", String(!scenario.cancelled))
						.replaceAll(
							`steps.${restore.id}.outputs.cache-hit`,
							JSON.stringify(scenario.cacheHit),
						);
					const sortedIds = [...installIds].sort((a, b) => b.length - a.length);
					for (const id of sortedIds) {
						expr = expr.replaceAll(
							`steps.${id}.outcome`,
							JSON.stringify(scenario.outcomes[id] ?? ""),
						);
					}
					// biome-ignore lint/suspicious/noFunction: test-only evaluation of the workflow's own condition shape; every reference above is replaced with a literal
					return new Function(`return (${expr})`)() === true;
				};

				const allSuccess = Object.fromEntries(
					installIds.map((id) => [id, "success"]),
				);
				expect(
					evaluateSaveIf(save.if as string, {
						cancelled: false,
						cacheHit: "false",
						outcomes: allSuccess,
					}),
				).toBe(true);
				expect(
					evaluateSaveIf(save.if as string, {
						cancelled: true,
						cacheHit: "false",
						outcomes: allSuccess,
					}),
				).toBe(false);
				expect(
					evaluateSaveIf(save.if as string, {
						cancelled: false,
						cacheHit: "true",
						outcomes: allSuccess,
					}),
				).toBe(false);
				for (const badId of installIds) {
					for (const badOutcome of ["failure", "skipped", "cancelled", ""]) {
						expect(
							evaluateSaveIf(save.if as string, {
								cancelled: false,
								cacheHit: "false",
								outcomes: { ...allSuccess, [badId]: badOutcome },
							}),
							`${badId}=${badOutcome}`,
						).toBe(false);
					}
				}
			} else {
				expect(save.if).toBe(
					`\${{ !cancelled() && steps.${restore.id}.outputs.cache-hit != 'true' && steps.${last.id}.outcome != 'skipped' }}`,
				);
			}
		});

		// Recurrence: parser-smoke installs the tier-1 subset; a key shared with
		// tool-smoke's full tree would let whichever saved first shadow the other.
		it("uses its own key family for both modes", () => {
			expect(jobSteps[restoreAt].with?.prefix).toBe(prefix);
			expect(jobSteps[saveAt].with?.prefix).toBe(prefix);
		});

		it("exports the PI_LENS_HOME the action caches under", () => {
			const doc = workflowDocument(read(file)) as {
				jobs: Record<string, { env?: Record<string, string> }>;
			};
			expect(doc.jobs[job].env?.PI_LENS_HOME).toBe("/tmp/pi-lens-home");
		});
	});

	it("gives each consumer a different key family", () => {
		expect(new Set(CONSUMERS.map((consumer) => consumer.prefix)).size).toBe(
			CONSUMERS.length,
		);
	});
});
