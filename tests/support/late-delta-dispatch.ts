/**
 * #6625: a real post-write dispatch of `filePath`, the point that reads the
 * evidence a late language-server answer is judged by. `reported` is what an
 * earlier dispatch of the file reported inline, so it sits in the baseline.
 */
import {
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import { asRunner } from "./runner-double.js";

export async function dispatchEditedLine(
	filePath: string,
	cwd: string,
	content: string,
	line: number,
	reported: Diagnostic[] = [],
): Promise<void> {
	const facts = new FactStore();
	const registry = new RunnerRegistry();
	registry.register(
		asRunner({
			id: "lsp",
			appliesTo: ["jsts", "python"],
			priority: 1,
			run: async () => ({
				status: "succeeded" as const,
				diagnostics: reported,
				semantic: "warning" as const,
			}),
		}),
	);
	for (const writeIndex of [1, 2]) {
		const ctx = createDispatchContext(
			filePath,
			cwd,
			{ getFlag: () => false },
			facts,
			false,
			[{ start: line, end: line }],
		);
		Object.defineProperty(ctx, "writeIndex", { value: writeIndex });
		facts.setFileFact(ctx.filePath, "file.content", content);
		await dispatchForFile(ctx, [{ mode: "all", runnerIds: ["lsp"] }], registry);
	}
}
