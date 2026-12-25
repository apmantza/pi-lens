/**
 * #4359: the verify-pi-lens skill is the one home of the real-path probes that
 * each #4344 review round rebuilt and lost with its worktree. Recurrence this
 * guard prevents: a scenario or variant renamed or removed while its feature
 * recipe, the skill body or a contract still points at it, so the next
 * reviewer follows a dangling recipe. Static reads only; the live run is the
 * skill's own `verify.mjs drive`.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { setupTestEnvironment } from "../clients/test-utils.js";

const repoRoot = path.resolve(__dirname, "..", "..");
const skill = path.join(repoRoot, ".claude/skills/verify-pi-lens");
const read = (p: string) => fs.readFileSync(p, "utf8");
// The map in SKILL.md is the inventory: one row per feature file and scenario.
// Reading it (not walking the directories) keeps this test out of the tree-
// scanner census; a row naming a missing file reds below.
const rows = [
	...read(path.join(skill, "SKILL.md")).matchAll(
		/^\| `features\/([\w-]+\.md)` \| `([\w-]+)` /gm,
	),
];
const features = rows.map((m) => m[1]);
const scenarios = rows.map((m) => `${m[2]}.mjs`);

describe("verify-pi-lens skill (#4359)", () => {
	it("is named after its directory and carries a description", () => {
		const head = /^---\nname: (.+)\ndescription: (.+)\n---\n/.exec(
			read(path.join(skill, "SKILL.md")),
		);
		expect(head?.[1]).toBe("verify-pi-lens");
		expect(head?.[2].length).toBeGreaterThan(40);
	});

	it("ships its helpers executable and names each in the body", () => {
		const body = read(path.join(skill, "SKILL.md"));
		for (const helper of [
			"env.sh",
			"setup.sh",
			"pyrefly-tee.sh",
			"verify.mjs",
		]) {
			const file = path.join(skill, "scripts", helper);
			expect(fs.statSync(file).mode & 0o111, helper).not.toBe(0);
			expect(body, helper).toContain(helper);
		}
	});

	it("gives every feature file the four sections and a row in the map", () => {
		const body = read(path.join(skill, "SKILL.md"));
		expect(features.length).toBeGreaterThanOrEqual(4);
		expect(scenarios.length).toBe(features.length);
		for (const file of features) {
			const text = read(path.join(skill, "features", file));
			expect(body, file).toContain(`features/${file}`);
			for (const h2 of [
				/^## Sub-features$/m,
				/^## How to get to it \(user POV\)$/m,
				/^## Driving it with .+$/m,
				/^## Gotchas$/m,
			]) {
				expect(text, `${file} ${h2}`).toMatch(h2);
			}
		}
	});

	it("keeps each feature recipe and its scenario's variants in step, both ways", async () => {
		const body = read(path.join(skill, "SKILL.md"));
		for (const [, feature, name] of rows) {
			const docs = read(path.join(skill, "features", feature));
			const file = `${name}.mjs`;
			const mod = (await import(
				pathToFileURL(path.join(skill, "scripts/scenarios", file)).href
			)) as { variants: string[]; setup: unknown; run: unknown };
			expect(typeof mod.setup, name).toBe("function");
			expect(typeof mod.run, name).toBe("function");
			expect(docs, name).toContain(`scripts/scenarios/${file}`);
			for (const variant of mod.variants) {
				expect(docs, `${name}/${variant}`).toContain(`\`${variant}\``);
				expect(body, `${name}/${variant}`).toContain(`\`${variant}\``);
			}
			// The reverse direction: a recipe ("**Goal, `variant`:**") for a variant
			// the module no longer exports is a dangling recipe (#4366 F3).
			const recipes = [...docs.matchAll(/\*\*Goal, `([\w-]+)`/g)].map(
				(m) => m[1],
			);
			expect(recipes.length, `${name} recipes`).toBeGreaterThan(0);
			for (const variant of recipes) {
				expect(mod.variants, `${feature} recipe ${variant}`).toContain(variant);
			}
		}
	});

	it("is pointed at by the reviewer and fixer contracts", () => {
		for (const doc of ["pi-lens-reviewer.md", "pi-lens-fixer.md"]) {
			expect(read(path.join(repoRoot, "docs", doc)), doc).toContain(
				".claude/skills/verify-pi-lens/SKILL.md",
			);
		}
	});
});

// The scenario is the subject; the only double is its MCP tool boundary.
// Wrong results reproduce the verifier's F1 without a language-server race.
describe("answer-binding drive refusals (#6352)", () => {
	const clean =
		"Primary LSP (python-jedi): confirmed clean.\nAuxiliary coverage INCOMPLETE";
	const syntax = (line: number) =>
		`L${line}:1: error[compile]: SyntaxError: '(' was never closed (mod.py, line ${line})`;
	async function probe(variant: string, texts: string[]) {
		const mod = await import(
			pathToFileURL(
				path.join(skill, "scripts/scenarios/lsp-answer-binding.mjs"),
			).href
		);
		const rows: { name: string; ok: boolean }[] = [];
		const inconclusive: string[] = [];
		const ctx = {
			ws: "/missing-answer-binding-workspace",
			write() {},
			sleep: async () => {},
			call: async () => ({ text: texts.shift() ?? "", ms: 1 }),
			expect: (name: string, ok: boolean) => rows.push({ name, ok }),
			inconclusive: (reason: string) => inconclusive.push(reason),
			record() {},
		};
		await mod.run(ctx, variant);
		vi.stubEnv("PI_LENS_HOME", "/missing-answer-binding-evidence");
		try {
			await mod.afterStop?.(ctx, variant);
		} finally {
			vi.unstubAllEnvs();
		}
		return { rows, inconclusive };
	}

	it("refuses coverage prose as the dirty revision's finding", async () => {
		const { rows } = await probe("burst-finding-versioned", [
			syntax(1),
			clean,
			clean,
			clean,
		]);
		expect(rows).toContainEqual({
			name: "A or B lists the fixture's finding",
			ok: false,
		});
	});

	it.each([
		["slow-answer", "undefinedfn0", "undefinedfn0"],
		["slow-answer-versioned", syntax(1), syntax(1)],
		["silence-refused", "nope-0", "nope-0"],
	])(
		"refuses a warm finding as B's own in %s",
		async (variant, warm, wrong) => {
			const { rows } = await probe(variant, [warm, "check timed out", wrong]);
			expect(rows).toContainEqual({
				name: "B (dirty) reported finding is B's own",
				ok: false,
			});
		},
	);

	it.each([
		["slow-answer", "undefinedfn0", "undefinedfn2"],
		["slow-answer-versioned", syntax(1), syntax(3)],
		["silence-refused", "nope-0", "nope-2"],
	])("recognizes B's actual revision in %s", async (variant, warm, own) => {
		const { rows, inconclusive } = await probe(variant, [
			warm,
			"check timed out",
			own,
		]);
		expect(rows.every((row) => row.ok)).toBe(true);
		expect(inconclusive).toHaveLength(1);
	});

	it("does not certify A skipped plus B clean without arrival evidence", async () => {
		const { inconclusive } = await probe("silence-refused", [
			"nope-0",
			"check timed out",
			clean,
		]);
		expect(inconclusive).toEqual([
			expect.stringContaining("arrival pairing unavailable"),
		]);
	});

	it("does not certify a versioned variant from send versions", async () => {
		const { rows, inconclusive } = await probe("burst-finding-versioned", [
			syntax(1),
			clean,
			syntax(3),
			clean,
		]);
		expect(rows.every((row) => row.ok)).toBe(true);
		expect(inconclusive).toEqual([
			expect.stringContaining("publication version unavailable"),
		]);
	});
	it("refuses coverage prose during warm-up", async () => {
		const { rows } = await probe("slow-answer-versioned", [
			"Auxiliary coverage INCOMPLETE",
			clean,
			syntax(3),
		]);
		expect(rows).toContainEqual({
			name: "warm check reports the fixture's finding",
			ok: false,
		});
	});

	it.each([
		["burst-finding", "undefinedfn0"],
		["burst-finding-versioned", syntax(1)],
	])(
		"refuses a warm finding instead of the burst's revision in %s",
		async (variant, warm) => {
			const { rows } = await probe(variant, [warm, clean, warm, clean]);
			expect(rows).toContainEqual({
				name: "A or B lists the fixture's finding",
				ok: false,
			});
		},
	);

	it.each([
		["slow-answer", "undefinedfn0"],
		["slow-answer-versioned", syntax(1)],
		["silence-refused", "nope-0"],
	])("refuses stale confirmed clean in %s", async (variant, warm) => {
		// A's clean answer came before B's send, or after it (#6549).
		for (const a of [clean, "check timed out"]) {
			const { rows } = await probe(variant, [warm, a, clean]);
			expect(rows).toContainEqual({
				name: "B (dirty) does not read confirmed clean",
				ok: false,
			});
		}
	});

	it.each([true, false])(
		"reads drained silence evidence (confirmation=%s)",
		async (confirmation) => {
			const fixture = setupTestEnvironment("pi-lens-answer-binding-");
			const mod = await import(
				pathToFileURL(
					path.join(skill, "scripts/scenarios/lsp-answer-binding.mjs"),
				).href
			);
			const rows: boolean[] = [];
			const inconclusive: string[] = [];
			const stamp = Date.now();
			const record = {
				phase: "lsp_silent_clean_confirm",
				filePath: path.join(fixture.tmpDir, "doc.md"),
				ts: new Date(stamp).toISOString(),
			};
			fs.writeFileSync(
				path.join(fixture.tmpDir, "latency.log"),
				confirmation ? `${JSON.stringify(record)}\n` : "",
			);
			vi.stubEnv("PI_LENS_HOME", fixture.tmpDir);
			try {
				await mod.afterStop?.(
					{
						ws: fixture.tmpDir,
						answerBindingB: {
							status: "succeeded",
							startedAt: stamp - 1,
							finishedAt: stamp + 1,
						},
						expect: (_name: string, ok: boolean) => rows.push(ok),
						inconclusive: (reason: string) => inconclusive.push(reason),
						record() {},
					},
					"silence-refused",
				);
				expect(rows).toEqual([!confirmation]);
				expect(inconclusive).toHaveLength(1);
			} finally {
				vi.unstubAllEnvs();
				fixture.cleanup();
			}
		},
	);
});
