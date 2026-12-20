/**
 * widget.autoClearTurns wiring (#6414): the host `turn_end` advances the widget
 * store's turn counter, and a quiet row retires after N full untouched turns.
 *
 * Tier 2 inline-factory mode (#4632, #4937 L6): pi's real `AgentSession` runs
 * the factory THIS test graph imported, so the loaded extension's `turn_end`
 * handler ages the same `clients/widget-state` module the case seeds through
 * and reads back. The row is seeded with the store's own writer on a file that
 * exists in the project (the stale sweep drops records for gone paths), and
 * each turn is a real prompt with no tool calls, so nothing else touches it.
 *
 * Deleting the `advanceWidgetTurn` call in `index.ts`, or its config read,
 * leaves the first case red: the row survives every boundary. A broken key
 * parse (the value never reaching the store) is red there too; the unset-key
 * case pins the other direction - with no key, rows must survive.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	getFileDiagnosticSummaries,
	recordDiagnostics,
} from "../clients/widget-state.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endTurn } from "./support/pi-session-commit-gate.js";
import { piSessionFixture, startPiSession } from "./support/pi-session.js";

const fixture = piSessionFixture();

/** One prompt turn costs one scripted reply; two turns cost two. */
const TURN_TIMEOUT_MS = 90_000;

function projectWithQuietFile(name: string): { proj: string; file: string } {
	const proj = path.join(fixture.root, name, "proj");
	fs.mkdirSync(proj, { recursive: true });
	const file = path.join(proj, "quiet.ts");
	fs.writeFileSync(file, "export const quiet = 1;\n");
	return { proj, file };
}

function writeConfig(name: string, config: Record<string, unknown>): string {
	const configPath = path.join(fixture.root, name, "config.json");
	fs.mkdirSync(path.dirname(configPath), { recursive: true });
	fs.writeFileSync(configPath, JSON.stringify(config));
	return configPath;
}

const quietPaths = () => getFileDiagnosticSummaries().map((s) => s.filePath);

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("widget.autoClearTurns turn_end wiring (#6414)", () => {
	it(
		"retires a quiet row once N full untouched turns pass",
		{ timeout: TURN_TIMEOUT_MS },
		async () => {
			const { proj, file } = projectWithQuietFile("wired-retire");
			vi.stubEnv(
				"PI_LENS_CONFIG_PATH",
				writeConfig("wired-retire", { widget: { autoClearTurns: 1 } }),
			);
			const session = await startPiSession({
				root: fixture.root,
				cwd: proj,
				responses: [endTurn("first"), endTurn("second")],
				inlineFactory: async () => (await import("../index.js")).default,
			});
			// The session's own start reset the store; seed a completed quiet row.
			recordDiagnostics(file, []);
			expect(quietPaths()).toContain(file);
			// Boundary closing the touch turn keeps the row (N=1 needs one full
			// untouched turn first).
			await session.prompt("turn one");
			expect(quietPaths()).toContain(file);
			await session.prompt("turn two");
			expect(quietPaths()).not.toContain(file);
			expect(session.errors).toEqual([]);
			await session.dispose();
		},
	);

	it(
		"keeps every row when the key is unset",
		{ timeout: TURN_TIMEOUT_MS },
		async () => {
			const { proj, file } = projectWithQuietFile("wired-keep");
			vi.stubEnv("PI_LENS_CONFIG_PATH", writeConfig("wired-keep", {}));
			const session = await startPiSession({
				root: fixture.root,
				cwd: proj,
				responses: [endTurn("a"), endTurn("b"), endTurn("c")],
				inlineFactory: async () => (await import("../index.js")).default,
			});
			recordDiagnostics(file, []);
			await session.prompt("turn one");
			await session.prompt("turn two");
			await session.prompt("turn three");
			expect(quietPaths()).toContain(file);
			expect(session.errors).toEqual([]);
			await session.dispose();
		},
	);

	it(
		"a non-coordinator session's turn boundary leaves the turn counter alone",
		{ timeout: TURN_TIMEOUT_MS },
		async () => {
			const primary = projectWithQuietFile("non-coordinator/primary");
			const secondary = projectWithQuietFile("non-coordinator/secondary");
			vi.stubEnv(
				"PI_LENS_CONFIG_PATH",
				writeConfig("non-coordinator", { widget: { autoClearTurns: 1 } }),
			);
			const coordinator = await startPiSession({
				root: fixture.root,
				cwd: primary.proj,
				responses: [endTurn("first"), endTurn("second")],
				inlineFactory: async () => (await import("../index.js")).default,
			});
			const subagent = await startPiSession({
				root: fixture.root,
				cwd: secondary.proj,
				responses: [
					endTurn("sub one"),
					endTurn("sub two"),
					endTurn("sub three"),
				],
				inlineFactory: async () => (await import("../index.js")).default,
			});
			// The coordinator's start reset the store; seed a completed quiet row.
			recordDiagnostics(primary.file, []);
			expect(quietPaths()).toContain(primary.file);

			// Three boundaries from the concurrent secondary: with N=1 an unguarded
			// counter would retire the row at the second boundary.
			for (const prompt of ["sub turn one", "sub turn two", "sub turn three"]) {
				await subagent.prompt(prompt);
			}
			expect(quietPaths()).toContain(primary.file);
			expect(subagent.errors).toEqual([]);

			// Control: the coordinator's boundaries advance the shared counter; the
			// boundary closing its touch turn keeps the row and the next retires it.
			await coordinator.prompt("turn one");
			expect(quietPaths()).toContain(primary.file);
			await coordinator.prompt("turn two");
			expect(quietPaths()).not.toContain(primary.file);
			expect(coordinator.errors).toEqual([]);
			await subagent.dispose();
			await coordinator.dispose();
		},
	);
});
