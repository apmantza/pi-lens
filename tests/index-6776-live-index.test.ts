// flake-shape: ungoverned-wait-for — the session builds its index in a
// background task that pi offers no event for; the wait ends on the saved file.
/**
 * #6776 through a real pi session: one live search index per root. An edit
 * admits what a build admits, and a replacement session's build is what search
 * answers from, not a copy read earlier.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { getProjectSnapshotPath } from "../clients/project-snapshot.js";
import {
	endTurn,
	step,
	toolResults,
} from "./support/pi-session-commit-gate.js";
import { fauxToolCall, startPiSession } from "./support/pi-session.js";
import { setupTestEnvironment } from "./clients/test-utils.js";

const search = (query: string) =>
	step(fauxToolCall("symbol_search", { query }));

describe("the live search index in a pi session (#6776)", () => {
	// Review F3 and F4: an edit indexed `.env.local`, and search kept the copy
	// it had read over what the next session built.
	it("keeps an edit's secrets out, and answers from the next session's build", async () => {
		const env = setupTestEnvironment("pi-6776-live-");
		const proj = path.join(env.tmpDir, "proj");
		fs.mkdirSync(path.join(proj, "src"), { recursive: true });
		fs.writeFileSync(path.join(proj, "package.json"), '{"name":"p"}');
		fs.writeFileSync(
			path.join(proj, "src", "a.ts"),
			"export function firstWidget() {}\n",
		);
		const saved = () =>
			vi.waitFor(
				() =>
					expect(
						gunzipSync(
							fs.readFileSync(getProjectSnapshotPath(proj)),
						).toString(),
					).toContain('"wordIndex":'),
				{ timeout: 20_000, interval: 100 },
			);
		try {
			const session = await startPiSession({
				root: env.tmpDir,
				cwd: proj,
				git: false,
				responses: [
					endTurn(),
					search("firstWidget"),
					step(
						fauxToolCall("write", {
							path: path.join(proj, ".env.local"),
							content: "TOKEN=zzsecretwidget\n",
						}),
					),
					search("zzsecretwidget"),
					endTurn(),
				],
			});
			await session.prompt("warm up");
			await saved();
			await session.prompt("edit");
			const first = toolResults(session.requests.at(-1) ?? [], "symbol_search");
			expect(fs.existsSync(path.join(proj, ".env.local"))).toBe(true);
			expect(first.at(-1)?.isError).toBe(false);
			expect(first.at(-1)?.text).not.toContain(".env.local");

			fs.writeFileSync(
				path.join(proj, "src", "b.ts"),
				"export function outsideWidget() {}\n",
			);
			const next = await session.restart({ reason: "new" }, [
				endTurn(),
				search("outsideWidget"),
				endTurn(),
			]);
			await next.prompt("warm up");
			await vi.waitFor(
				() =>
					expect(
						gunzipSync(
							fs.readFileSync(getProjectSnapshotPath(proj)),
						).toString(),
						// The index stores its tokens in lower case.
					).toContain("outsidewidget"),
				{ timeout: 20_000, interval: 100 },
			);
			await next.prompt("search");
			const second = toolResults(next.requests.at(-1) ?? [], "symbol_search");
			expect(second.at(-1)?.text).toContain("b.ts");
			await next.dispose();
		} finally {
			env.cleanup();
		}
	}, 60_000);
});
