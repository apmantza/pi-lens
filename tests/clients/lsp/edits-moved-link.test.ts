/**
 * A workspace edit judges each operation on the file system the operations
 * before it left.
 *
 * Recurrence prevented: every path was judged once, before the first write, so
 * an operation that moved a link changed where a later one wrote. The
 * separator cells prevent the sibling: the judged path had its separators
 * converted, and the write opened the unconverted one.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	answerWorkspaceEdit,
	applyWorkspaceEdit,
} from "../../../clients/lsp/edits.js";
import { removeTempDirSync } from "../test-utils.js";

let base: string;
let ws: string;
let beside: string;

const at = (...rel: string[]) => path.join(ws, ...rel);
const uri = (...rel: string[]) => pathToFileURL(at(...rel)).href;
const rename = (from: string, to: string) => ({
	kind: "rename",
	oldUri: uri(from),
	newUri: uri(to),
});
const insert = (rel: string) => ({
	textDocument: { uri: uri(rel), version: null },
	edits: [
		{
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 0 },
			},
			newText: "X",
		},
	],
});
const apply = (...documentChanges: unknown[]) =>
	applyWorkspaceEdit({ documentChanges }, ws, { sessionRoot: ws });

// Relative file links and a backslash inside a name need a POSIX filesystem.
describe.skipIf(process.platform === "win32")(
	"LSP workspace edits stay inside the workspace when an edit moves a link",
	() => {
		beforeEach(() => {
			base = fs.realpathSync(
				fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-moved-link-")),
			);
			ws = path.join(base, "ws");
			beside = path.join(base, "dir");
			// `ws/a/l` leads to `ws/dir`; the same link at `ws/l` leads beside it.
			for (const dir of [at("dir"), beside]) {
				fs.mkdirSync(dir, { recursive: true });
				fs.writeFileSync(path.join(dir, "x"), "kept");
			}
			fs.mkdirSync(at("a", "b"), { recursive: true });
			fs.symlinkSync("../dir", at("a", "l"));
			fs.symlinkSync("../dir/x", at("a", "f"));
			fs.symlinkSync("../../dir", at("a", "b", "l"));
			fs.writeFileSync(at("in"), "in");
		});
		afterEach(() => removeTempDirSync(base));

		const cells: Array<[string, () => unknown[]]> = [
			["a text edit", () => [rename("a/f", "f"), insert("f")]],
			[
				"a create",
				() => [
					rename("a/f", "f"),
					{ kind: "create", uri: uri("f"), options: { overwrite: true } },
				],
			],
			[
				"a create of a new file",
				() => [rename("a/l", "l"), { kind: "create", uri: uri("l", "new") }],
			],
			[
				"a delete",
				() => [rename("a/l", "l"), { kind: "delete", uri: uri("l", "x") }],
			],
			[
				"a rename out of the link",
				() => [rename("a/l", "l"), rename("l/x", "y")],
			],
			[
				"a rename into the link",
				() => [rename("a/l", "l"), rename("in", "l/y")],
			],
			[
				"a delete below a moved folder that holds the link",
				() => [rename("a/b", "m"), { kind: "delete", uri: uri("m", "l", "x") }],
			],
		];
		it.each(cells)("refuses %s and names that change", async (_name, ops) => {
			const answer = await answerWorkspaceEdit({ documentChanges: ops() }, ws, {
				sessionRoot: ws,
			});
			expect(fs.readdirSync(beside)).toEqual(["x"]);
			expect(fs.readFileSync(path.join(beside, "x"), "utf8")).toBe("kept");
			expect(fs.readFileSync(at("in"), "utf8")).toBe("in");
			expect(answer).toMatchObject({ applied: false, failedChange: 1 });
			expect(answer.failureReason).toContain("escapes workspace");
		});

		it("applies edits through a moved link that still leads inside", async () => {
			await apply(rename("a/f", "a/h"), rename("a/h", "a/g"), insert("a/g"));
			expect(fs.readFileSync(at("dir", "x"), "utf8")).toBe("Xkept");
			expect(fs.lstatSync(at("a", "g")).isSymbolicLink()).toBe(true);
		});

		it("deletes a moved link itself and keeps the file it leads to", async () => {
			await apply(rename("a/f", "a/g"), {
				kind: "delete",
				uri: uri("a", "g"),
			});
			expect(fs.readdirSync(at("a")).sort()).toEqual(["b", "l"]);
			expect(fs.readFileSync(at("dir", "x"), "utf8")).toBe("kept");
		});

		it("refuses an entry outside that leads back inside, before any write", async () => {
			fs.symlinkSync(at("in"), path.join(beside, "back"));
			fs.symlinkSync(beside, at("out"));
			await expect(
				apply(
					{ kind: "create", uri: uri("first") },
					{ kind: "delete", uri: uri("out", "back") },
				),
			).rejects.toThrow(/escapes workspace/);
			expect(fs.readdirSync(beside)).toEqual(["back", "x"]);
			expect(fs.existsSync(at("first"))).toBe(false);
		});

		it("judges a name that holds a backslash as the file system reads it", async () => {
			fs.symlinkSync(beside, at("p\\q"));
			await expect(
				applyWorkspaceEdit(
					{
						documentChanges: [
							{ kind: "create", uri: uri("first") },
							{ kind: "create", uri: uri("p\\q", "new") },
						],
					},
					ws,
					{ sessionRoot: base },
				),
			).rejects.toThrow(/escapes workspace/);
			expect(fs.readdirSync(beside)).toEqual(["x"]);
			expect(fs.existsSync(at("first"))).toBe(false);
		});
	},
);
