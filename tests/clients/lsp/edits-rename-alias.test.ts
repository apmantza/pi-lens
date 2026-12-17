// lane: windows-vitest — #6285 r1 B2: the case-only overwriting rename is one
// directory entry only on a case-insensitive filesystem, so only the Windows
// lane runs the alias branch that keeps its bytes; Linux runs a plain rename.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { applyWorkspaceEdit } from "../../../clients/lsp/edits.js";
import { removeTempDirSync } from "../test-utils.js";

// #6276 r1 C3: a rename onto the source under another name. The recurrence is
// the deleted file: the preflight read a directory-link alias as a case-only
// rename, and the apply cleared the destination name, which was the source.
describe("LSP workspace edits: a rename onto its own file (#6276 r1 C3)", () => {
	const rename = (from: string, to: string) => ({
		documentChanges: [
			{
				kind: "rename",
				oldUri: pathToFileURL(from).href,
				newUri: pathToFileURL(to).href,
				options: { overwrite: true },
			},
		],
	});
	const recorder = () => {
		const events: Array<{ filePath: string; type: number }> = [];
		return {
			events,
			sink: {
				async notifyExternalFileChange(filePath: string, type: number) {
					events.push({ filePath, type });
				},
			},
		};
	};

	it("moves nothing and announces nothing through a directory link", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-alias-"));
		try {
			const real = path.join(dir, "real");
			fs.mkdirSync(real);
			const file = path.join(real, "a.txt");
			fs.writeFileSync(file, "PRECIOUS");
			const link = path.join(dir, "link");
			fs.symlinkSync(real, link, "junction");
			const { events, sink } = recorder();
			await applyWorkspaceEdit(rename(file, path.join(link, "a.txt")), dir, {
				watchedFileSink: sink,
			});
			expect(fs.readFileSync(file, "utf-8")).toBe("PRECIOUS");
			// A server told the file was deleted would drop it from its index.
			expect(events).toEqual([]);
		} finally {
			removeTempDirSync(dir);
		}
	});

	it("still clears a hard link's other name, which is a second entry", async () => {
		// The alias rule must not swallow a hard link: same file, two entries,
		// so the overwrite removes the destination name and the move happens.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-alias-"));
		try {
			const from = path.join(dir, "from.txt");
			const onto = path.join(dir, "onto.txt");
			fs.writeFileSync(from, "PRECIOUS");
			fs.linkSync(from, onto);
			await applyWorkspaceEdit(rename(from, onto), dir);
			expect(fs.readdirSync(dir)).toEqual(["onto.txt"]);
			expect(fs.readFileSync(onto, "utf-8")).toBe("PRECIOUS");
		} finally {
			removeTempDirSync(dir);
		}
	});

	it("keeps the bytes of a case-only overwriting rename", async () => {
		// On a case-insensitive filesystem (Windows, macOS) both spellings are
		// one entry; on Linux this is a plain rename. Either way the bytes move.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-lsp-alias-"));
		try {
			const lower = path.join(dir, "case.txt");
			const upper = path.join(dir, "Case.txt");
			fs.writeFileSync(lower, "PRECIOUS");
			await applyWorkspaceEdit(rename(lower, upper), dir);
			expect(fs.readdirSync(dir)).toEqual(["Case.txt"]);
			expect(fs.readFileSync(upper, "utf-8")).toBe("PRECIOUS");
		} finally {
			removeTempDirSync(dir);
		}
	});
});
