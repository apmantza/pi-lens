/**
 * #6895: what a session sees of the findings another session recorded: its
 * saved snapshot and its stale sweep. The frame and the footer are in
 * tests/index-issues-status.test.ts.
 *
 * Recurrence guarded: one findings map answered for every session of a
 * loaded copy, so the first session's snapshot carried a second session's files of
 * another folder. Real: the findings store and the files.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeMapKey } from "../../clients/path-utils.js";
import {
	rootForFile,
	sessionWorkRoot,
	setFirstSession,
	withSessionOwner,
} from "../../clients/session-owner.js";
import {
	clearWidgetState,
	exportWidgetState,
	getFileDiagnosticSummaries,
	importWidgetState,
	reconcileStaleWidgetFiles,
	recordDiagnostics,
	recordRunner,
} from "../../clients/widget-state.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import { setupTestEnvironment } from "./test-utils.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
	clearWidgetState();
	setFirstSession(() => ({ root: "" }));
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function folder(name: string): string {
	const env = setupTestEnvironment("pi-lens-6895-" + name + "-");
	cleanups.push(env.cleanup);
	// As `runtime.projectRoot` spells it.
	return normalizeMapKey(env.tmpDir);
}

/** The folders of a first session and another one. */
function folders(): [string, string] {
	const a = folder("a");
	setFirstSession(() => ({ root: a }));
	return [a, folder("b")];
}

function breakFile(root: string, name: string): string {
	const file = path.join(root, name);
	fs.writeFileSync(file, "debugger;\n");
	recordDiagnostics(file, [
		{ severity: "error", semantic: "blocking", message: name, line: 1 },
	]);
	return file;
}

describe("#6895: what a session sees of another session's findings", () => {
	it("saves its own folder, and still names the session that found it", () => {
		const [a, b] = folders();
		breakFile(a, "mine_a.ts");
		withSessionOwner({ sessionId: "same", root: a }, () =>
			breakFile(a, "theirs_a.ts"),
		);
		withSessionOwner({ sessionId: "other", root: b }, () =>
			breakFile(b, "theirs_b.ts"),
		);
		const saved = JSON.parse(JSON.stringify(exportWidgetState()));
		clearWidgetState();
		importWidgetState(saved);
		const other = { sessionId: "other", root: b };
		const marks = () =>
			getFileDiagnosticSummaries().map((s) => [
				path.basename(s.filePath),
				s.otherSession ?? false,
			]);
		expect(marks()).toEqual([
			["mine_a.ts", false],
			["theirs_a.ts", true],
		]);
		expect(withSessionOwner(other, marks)).toEqual([]);
	});

	// The folder decides, not the session: the other sides of the case above.
	it("shows a file of its folder, and what a session in its folder found elsewhere", () => {
		const [a, b] = folders();
		const names = () =>
			getFileDiagnosticSummaries().map((s) => path.basename(s.filePath));
		withSessionOwner({ sessionId: "other", root: b }, () => {
			breakFile(a, "in_a_by_other.ts");
			recordRunner(path.join(b, "runner_only_b.ts"), "lint", "succeeded", 0);
		});
		withSessionOwner({ sessionId: "same", root: a }, () =>
			breakFile(b, "in_b_by_same.ts"),
		);
		expect(names()).toEqual(["in_a_by_other.ts", "in_b_by_same.ts"]);
	});

	// Recurrence: a file both sessions checked kept the first one's name.
	it("names the session that checked the file last", () => {
		const [a] = folders();
		breakFile(a, "shared.ts");
		const second = { sessionId: "second", root: a };
		withSessionOwner(second, () => breakFile(a, "shared.ts"));
		const mark = () => getFileDiagnosticSummaries()[0]?.otherSession;
		expect(mark()).toBe(true);
		expect(withSessionOwner(second, mark)).toBeUndefined();
	});

	// Recurrence: two spellings of one folder read as two folders.
	it.skipIf(process.platform === "win32")(
		"knows its folder when it is reached through a link",
		() => {
			const [a, b] = folders();
			const link = path.join(a, "link");
			fs.symlinkSync(b, link);
			const names = (root: string) =>
				withSessionOwner({ sessionId: "x", root }, () =>
					getFileDiagnosticSummaries().map((s) => path.basename(s.filePath)),
				);
			const elsewhere = folder("elsewhere");
			withSessionOwner({ sessionId: "other", root: link }, () =>
				breakFile(elsewhere, "by_link.ts"),
			);
			expect(names(b)).toEqual(["by_link.ts"]);
		},
	);

	// Recurrence: a file above a second session's folder went unchecked.
	it("checks a file under the first session's folder only when it lies there", () => {
		const [a, b] = folders();
		const sub = path.join(a, "sub");
		const rootOf = (file: string) =>
			withSessionOwner({ sessionId: "second", root: sub }, () =>
				rootForFile(file, sub),
			);
		expect(rootOf(path.join(sub, "own.ts"))).toBe(normalizeMapKey(sub));
		expect(rootOf(path.join(a, "above.ts"))).toBe(a);
		expect(rootOf(path.join(b, "beside.ts"))).toBe(sub);
		expect(rootForFile(path.join(a, "above.ts"), sub)).toBe(sub);
	});

	// Recurrence: a call that names a file above and reaches one in the
	// session's own folder judged that one under the first session's settings.
	it("checks its own file under its own folder when the call names one above", () => {
		const [a] = folders();
		const sub = path.join(a, "sub");
		const own = {
			sessionId: "second",
			root: sub,
			filePath: path.join(a, "x.ts"),
		};
		withSessionOwner(own, () => {
			expect(sessionWorkRoot()).toBe(a);
			expect(rootForFile(path.join(sub, "own.ts"), a)).toBe(
				normalizeMapKey(sub),
			);
		});
	});

	/** `mode=all`, read by a first session in `cwd`. */
	async function report(cwd: string): Promise<string> {
		const tool = createLensDiagnosticsTool(
			{ readCache: () => undefined } as never,
			() => cwd,
		);
		const result = await tool.execute(
			"1",
			{ mode: "all" },
			new AbortController().signal,
			null as never,
			{ cwd } as never,
		);
		return (result as { content: Array<{ text: string }> }).content[0]!.text;
	}

	// Recurrence: a rule the project switched off rebuilt the file's row
	// without the mark, so another session's finding read as this one's.
	it("keeps the mark on a row a rule switch shortened", async () => {
		const [a] = folders();
		fs.writeFileSync(
			path.join(a, ".pi-lens.json"),
			JSON.stringify({ rules: { "off-rule": { disable: ["off-rule"] } } }),
		);
		const file = path.join(a, "theirs.ts");
		fs.writeFileSync(file, "debugger;\n");
		withSessionOwner({ sessionId: "second", root: a }, () =>
			recordDiagnostics(
				file,
				["off-rule", "on-rule"].map((rule) => ({
					severity: "error",
					semantic: "blocking",
					tool: "lint",
					message: rule,
					rule,
					line: 1,
				})),
			),
		);
		const text = await report(a);
		expect(text).not.toContain("off-rule");
		expect(text).toMatch(/theirs\.ts .*\(from another session\)/);
	});

	// Recurrence: "1 file diagnosed, 1 by another session" named a file that
	// session never got checked, beside one of this session's own.
	it("counts another session's share over the files the clean line counts", async () => {
		const [a] = folders();
		const clean = path.join(a, "mine.ts");
		const unchecked = path.join(a, "theirs.zzz");
		for (const file of [clean, unchecked]) fs.writeFileSync(file, "x\n");
		recordDiagnostics(clean, []);
		withSessionOwner({ sessionId: "second", root: a }, () =>
			recordDiagnostics(unchecked, [], undefined, undefined, {
				reason: "no analyzer handles this file type",
				inapplicable: true,
			}),
		);
		expect(await report(a)).toContain(
			"No issues across 1 file diagnosed this session.",
		);
	});

	it("reports a changed file to the session whose folder holds it", async () => {
		const [a, b] = folders();
		const mine = breakFile(a, "mine_a.ts");
		const theirs = withSessionOwner({ sessionId: "second", root: b }, () =>
			breakFile(b, "mine_b.ts"),
		);
		const later = new Date(Date.now() + 60_000);
		for (const file of [mine, theirs]) fs.utimesSync(file, later, later);
		const stale: string[] = [];
		await reconcileStaleWidgetFiles((file) => stale.push(file));
		expect(stale).toEqual([mine]);
	});
});
