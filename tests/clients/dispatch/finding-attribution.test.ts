/**
 * #6761: the one answer to "is this finding about this file". A path resolved
 * against the wrong folder matched nothing, and the file read clean.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	entriesOnly,
	finishParsedRun,
	readReport,
} from "../../../clients/dispatch/runners/utils/tool-failure.js";
import type { Diagnostic } from "../../../clients/dispatch/types.js";
import { setupTestEnvironment } from "../test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
let target: string;

beforeAll(() => {
	env = setupTestEnvironment("pi-lens-attribution-");
	fs.mkdirSync(path.join(env.tmpDir, "sub"));
	target = path.join(env.tmpDir, "sub", "a.sh");
	fs.writeFileSync(target, "x\n");
	fs.writeFileSync(path.join(env.tmpDir, "sub", "b.sh"), "x\n");
});
afterAll(() => env.cleanup());

/** Read a report naming `reported`, printed by a tool resolving against `base`. */
function read(reported: readonly string[], base: string) {
	return readReport<Diagnostic>(reported.join("\n"), (raw, sink) =>
		entriesOnly(
			raw
				.split("\n")
				.filter((name) => sink.isTarget(base, name, target))
				.map((name) => ({ filePath: name }) as Diagnostic),
		),
	);
}

/** The verdict a runner reaches on that report at `status`. */
function verdict(reported: readonly string[], status: number) {
	const { diagnostics, report } = read(reported, env.tmpDir);
	return finishParsedRun({
		tool: "probe",
		ctx: { filePath: target, cwd: env.tmpDir } as never,
		result: { status, stdout: reported.join("\n"), stderr: "" } as never,
		diagnostics,
		report,
		statusIsVerdict: true,
	});
}

describe("a reported path against the folder the tool resolves it from (#6761)", () => {
	it.each([
		["absolute", () => target],
		["relative to the folder", () => path.join("sub", "a.sh")],
	])("%s is about this file", (_name, spell) => {
		expect(read([spell()], env.tmpDir).diagnostics).toHaveLength(1);
	});

	it.each([0])(
		"another real file is not, and the run did answer (exit %i)",
		(status) => {
			const result = verdict(["sub/b.sh"], status);
			expect(result.diagnostics).toEqual([]);
			expect(result.failureKind).toBeUndefined();
		},
	);

	it.each(["a.sh", "gone/a.sh"])(
		"%s names no file: never clean, whatever the exit says",
		(reported) => {
			expect(verdict([reported], 0)).toMatchObject({
				status: "skipped",
				skipFault: "report-unreadable",
			});
			expect(verdict([reported], 1)).toMatchObject({
				status: "failed",
				failureKind: "parser_error",
			});
		},
	);

	it("one real file among unplaced paths is an answer", () => {
		expect(verdict(["gone.sh", "sub/b.sh"], 0).status).toBe("succeeded");
	});
});
