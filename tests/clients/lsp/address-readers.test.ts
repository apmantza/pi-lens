/**
 * #6375: a language server's address is read as the file it names, and as a key
 * only where two spellings must meet.
 *
 * Recurrence prevented: the reader that showed, opened and picked a client for a
 * file returned its key, so a file behind a linked folder was named by the link
 * target, and its client was chosen from the target's project. The shared setup
 * is a project with a linked folder (a junction on Windows), which no file
 * driving these seams has.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	applyWorkspaceEdit,
	summarizeWorkspaceEdit,
} from "../../../clients/lsp/edits.js";
import { LSPService } from "../../../clients/lsp/index.js";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { enrichModuleReportWithLsp } from "../../../clients/module-report-lsp.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { installLspServiceDouble } from "../../support/lsp-service-seam.js";
import { removeTempDirSync } from "../test-utils.js";

let ws: string;
const named = (...rel: string[]) => path.join(ws, ...rel);
const uri = (...rel: string[]) => pathToFileURL(named(...rel)).href;
const zero = {
	start: { line: 0, character: 0 },
	end: { line: 0, character: 0 },
};
const edit = {
	documentChanges: [
		{
			textDocument: { uri: "", version: null },
			edits: [{ range: zero, newText: "X" }],
		},
	],
};

beforeEach(() => {
	ws = fs.realpathSync.native(
		fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-address-")),
	);
	fs.mkdirSync(named("real"));
	fs.writeFileSync(named("real", "a.ts"), "a\n");
	fs.symlinkSync(named("real"), named("link"), "junction");
	edit.documentChanges[0]!.textDocument.uri = uri("link", "a.ts");
});
afterEach(() => {
	_setServersForFileForTests(undefined);
	removeTempDirSync(ws);
});

describe("a server address behind a linked folder", () => {
	it("names the file as addressed in an edit's preview", () => {
		expect(summarizeWorkspaceEdit(edit, ws)).toEqual([
			"Apply 1 edit(s) to link/a.ts",
		]);
	});

	it("reports the file as addressed after writing it", async () => {
		const applied = await applyWorkspaceEdit(edit, ws, { sessionRoot: ws });
		expect(applied.descriptions).toEqual(["Applied 1 edit(s) to link/a.ts"]);
		expect(applied.files).toEqual([named("link", "a.ts")]);
		expect(applied.fileDetails.map((d) => d.filePath)).toEqual(applied.files);
		expect(fs.readFileSync(named("real", "a.ts"), "utf8")).toBe("Xa\n");
	});

	it("reports a rename, a create and a delete by their addresses", async () => {
		fs.writeFileSync(named("real", "gone.ts"), "g");
		const applied = await applyWorkspaceEdit(
			{
				documentChanges: [
					{
						kind: "rename",
						oldUri: uri("link", "a.ts"),
						newUri: uri("link", "b.ts"),
					},
					{ kind: "create", uri: uri("link", "c.ts") },
					{ kind: "delete", uri: uri("link", "gone.ts") },
				],
			},
			ws,
			{ sessionRoot: ws },
		);
		expect(applied.files).toEqual(
			["a.ts", "b.ts", "c.ts", "gone.ts"].map((f) => named("link", f)),
		);
		expect(applied.descriptions).toEqual([
			"Renamed link/a.ts → link/b.ts",
			"Created link/c.ts",
			"Deleted link/gone.ts",
		]);
		expect(fs.readdirSync(named("real")).sort()).toEqual(["b.ts", "c.ts"]);
	});

	it.each(["incomingCalls", "outgoingCalls"] as const)(
		"picks the client of the addressed file for %s",
		async (method) => {
			const service = new LSPService();
			const pick = vi.fn().mockResolvedValue(undefined);
			service.getClientForFile = pick;
			await service[method]({ uri: uri("link", "a.ts") } as never);
			expect(pick.mock.calls[0]![0]).toBe(named("link", "a.ts"));
		},
	);

	it("lists one user of a symbol once, by its address", async () => {
		_setServersForFileForTests(() => [{ id: "fake" }] as never);
		const at = (file: string) => ({ uri: file, range: zero });
		await installLspServiceDouble({
			references: async () => [
				at(uri("link", "a.ts")),
				at(uri("real", "a.ts")),
				at("jdt://contents/x//y"),
			],
			implementation: async () => [],
		});
		const result = await enrichModuleReportWithLsp(
			named("t.ts"),
			["export interface T {}"],
			[
				{
					id: "t",
					name: "T",
					kind: "interface",
					filePath: named("t.ts"),
					line: 1,
					column: 1,
				},
			],
			10,
			5000,
		);
		const files = result.byName.get("T")?.usedBy?.map((u) => u.file);
		expect(files).toEqual([named("link", "a.ts"), "jdt://contents/x//y"]);
		expect(normalizeMapKey(files![0]!)).toBe(
			normalizeMapKey(named("real", "a.ts")),
		);
	});
});
