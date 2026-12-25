// flake-shape: real-process-spawn — the witness's repository is made with real git, and the edit's default-branch read runs real `git` children through pi's own tool path.
/**
 * #5087 S2 witness: an edit's tool result names a function the edit made
 * worse than the default branch.
 *
 * Tier 2, inline-factory mode. Real: the extension in a real pi session, pi's
 * own `read` and `edit` tools, `tool_call` and `tool_result` in pi's order,
 * the first-touch baseline (the shared parser, real `git` against a real
 * repository whose `main` holds the file), `runPipeline` and the edit's
 * re-measure. Doubled only at the process boundary: the LSP service, off.
 * `no-complexity`, on in the tier's default flag set, is turned off.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import {
	flushLatencyLog,
	getLatencyLogPath,
} from "../clients/latency-logger.js";
import { normalizeLoggedPath } from "../clients/path-utils.js";
import { installLspServiceDouble } from "./support/lsp-service-seam.js";
import { readNdjsonRows } from "./support/ndjson-rows.js";
import { gitExecFileSync } from "./support/git-fixture-env.js";
import {
	endTurn,
	readTarget,
	step,
	toolResults,
} from "./support/pi-session-commit-gate.js";
import {
	fauxToolCall,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

/** A function of cyclomatic complexity `1 + branches`. */
function fn(name: string, branches: number): string {
	const body = Array.from(
		{ length: branches },
		(_, i) => `\tif (x === ${i}) return ${i};`,
	).join("\n");
	return `export function ${name}(x: number): number {\n${body}\n\treturn -1;\n}\n`;
}

/**
 * A repository whose `main` holds `svc.ts` with `handle` at cyclomatic 4,
 * then one session that reads it and edits it to `next`. The edit's text.
 */
async function editTo(
	slug: string,
	next: string,
	projectConfig?: Record<string, unknown>,
): Promise<{
	out: string;
	rows: Array<Record<string, unknown>>;
	dispose: () => Promise<void>;
}> {
	await installLspServiceDouble({
		supportsLSP: () => false,
		hasLSP: async () => false,
		touchFile: async () => ({ diags: [] }),
	});
	const cwd = path.join(fixture.root, slug, "proj");
	fs.mkdirSync(cwd, { recursive: true });
	const git = (...args: string[]) =>
		gitExecFileSync("git", args, { cwd, encoding: "utf8" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@t.local");
	git("config", "user.name", "t");
	if (projectConfig) {
		fs.writeFileSync(
			path.join(cwd, ".pi-lens.json"),
			JSON.stringify(projectConfig),
		);
	}
	const target = path.join(cwd, "svc.ts");
	const before = fn("handle", 3);
	fs.writeFileSync(target, before);
	git("add", "-A");
	git("commit", "-q", "-m", "c");
	const handle = await startPiSession({
		root: fixture.root,
		cwd,
		// The tier's default set turns complexity off; this case is about it.
		flags: new Map([["no-complexity", false]]),
		inlineFactory: async () => (await import("../index.js")).default,
		responses: [
			step(readTarget(target)),
			step(
				fauxToolCall("edit", {
					path: target,
					edits: [{ oldText: before, newText: next }],
				}),
			),
			endTurn(),
		],
	});
	await handle.prompt("edit it");
	expect(handle.errors).toEqual([]);
	const edits = toolResults(handle.requests.at(-1) ?? [], "edit");
	expect(edits).toHaveLength(1);
	// The latency logger keeps its own queue; inline mode shares the module,
	// so the test drains it before reading this file's rows.
	await flushLatencyLog();
	const read = readNdjsonRows(getLatencyLogPath());
	expect(read.skipped).toBe(0);
	const rows = read.rows.filter(
		// The logger writes `normalizeLoggedPath(filePath)`, which folds `\` to
		// `/` on Windows; the raw target would match no row there.
		(r) =>
			r.filePath === normalizeLoggedPath(target) &&
			r.phase === "complexity_delta",
	);
	return { out: edits[0]?.text ?? "", rows, dispose: () => handle.dispose() };
}

// The first session loads the extension, 2 to 4 s of work that no case is about.
// Beside two other files it took the first case past its 5 s limit (#3801).
beforeAll(async () => {
	// No `afterEach` runs for a hook, and a live session makes the next secondary.
	await (await editTo("warm-up", fn("handle", 6))).dispose();
});

describe("#5087 witness: the edit's tool result names a function it made worse than main", () => {
	it("names the function, main's value and the threshold", async () => {
		const { out, rows } = await editTo("worse", fn("handle", 17));
		expect(out).toContain("⚠ complexity vs main: handle cc 4→18 (≥15)");
		// The decision record of the judged edit.
		expect(rows.map((r) => r.metadata)).toEqual([
			{
				against: "main",
				main: "file",
				functions: 1,
				worsened: 1,
				advised: true,
			},
		]);
	});

	it("says nothing for an edit that stays under the threshold", async () => {
		const { out, rows } = await editTo("under", fn("handle", 6));
		expect(out).not.toContain("complexity vs");
		expect(rows.map((r) => r.metadata)).toEqual([
			{
				against: "main",
				main: "file",
				functions: 1,
				worsened: 0,
				advised: false,
			},
		]);
	});

	// #5087 F1: only `rules["high-complexity"].threshold` was read, so a project
	// that disabled the rule still got the line. The disable list is the
	// dispatcher's own policy, read through the same resolution.
	it("says nothing when the project disables high-complexity", async () => {
		const { out, rows } = await editTo("disabled", fn("handle", 17), {
			rules: { quality: { disable: ["high-complexity"] } },
		});
		expect(out).not.toContain("complexity vs");
		expect(rows).toEqual([]);
	});

	it("still names the function when the project disables another rule", async () => {
		const { out } = await editTo("other-rule", fn("handle", 17), {
			rules: { quality: { disable: ["long-method"] } },
		});
		expect(out).toContain("⚠ complexity vs main: handle cc 4→18 (≥15)");
	});
});
