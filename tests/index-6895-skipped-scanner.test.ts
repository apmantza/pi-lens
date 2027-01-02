/**
 * #6895: what a subagent child reads of its writes. Recurrence prevented: a
 * child's write with an opengrep error read `clean`, and once the write says
 * unconfirmed, that line must not hide the warnings another tool found.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vitest";
import {
	endTurn,
	step,
	toolResults,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import { piSessionFixture, startPiSession } from "./support/pi-session.js";
import { withEnv } from "./support/with-env.js";

const fixture = piSessionFixture();

it(
	"names the scanners a child skipped and keeps later warnings",
	{ timeout: 120_000 },
	async () => {
		const restore = withEnv({
			PI_SUBAGENT_CHILD: "1",
			PI_LENS_SUBAGENT_FULL: undefined,
		});
		try {
			const proj = path.join(fixture.root, "proj");
			fs.mkdirSync(proj, { recursive: true });
			fs.writeFileSync(
				path.join(proj, "package.json"),
				'{"name":"p","version":"1.0.0","type":"module"}\n',
			);
			const file = path.join(proj, "a.ts");
			const handle = await startPiSession({
				root: fixture.root,
				cwd: proj,
				flags: new Map([["no-lsp", false]]),
				responses: [
					step(writeTarget(file, "export const a = 1;\n")),
					endTurn(),
					step(writeTarget(file, "export const a = 1;\nexport {};\n")),
					endTurn(),
				],
			});
			await handle.prompt("p1");
			await handle.prompt("p2");

			const [first, second] = toolResults(
				handle.requests.at(-1) ?? [],
				"write",
			).map((result) => result.text);
			expect(first).toContain("not run (a subagent process)");
			expect(first).not.toContain("✓");
			expect(second).toContain("unconfirmed");
			expect(second).toContain("new warning");
			expect(second).not.toContain("✓");
		} finally {
			restore();
		}
	},
);
