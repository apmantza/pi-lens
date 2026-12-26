/**
 * #6541: with `live.rs` deleted, a file that has `use crate::live::go` read as
 * confirmed clean. Recurrence this file prevents: rust-analyzer and rustc name
 * the missing file only where `mod live;` stands and say nothing in a file
 * that uses it (measured, see `clients/lsp/missing-modules.ts`), and pi-lens
 * took that silence for a clean file.
 *
 * Real: `LSPService`, the files on disk, the tree-sitter grammar and the
 * watched-files path. Simulated: rust-analyzer's empty answer, over two pipes.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _setServersForFileForTests } from "../../../clients/lsp/config.js";
import { LSPService } from "../../../clients/lsp/index.js";
import { findMissingRustModule } from "../../../clients/lsp/missing-modules.js";
import { getSharedTreeSitterClient } from "../../../clients/tree-sitter-shared.js";
import { withPlatform } from "../../support/platform-stub.js";
import { simSpawn } from "../../support/sim-lsp-server.js";
import { setupTestEnvironment } from "../test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
const at = (name: string) => path.join(env.tmpDir, name);
function write(name: string, text: string): string {
	fs.mkdirSync(path.dirname(at(name)), { recursive: true });
	fs.writeFileSync(at(name), text);
	return at(name);
}

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-rust-6541-");
});
afterEach(() => env.cleanup());

describe("a deleted Rust module that is still declared", () => {
	const declared: Array<[string, Record<string, string>, string]> = [
		["in the crate root", { "src/main.rs": "mod live;\n" }, "src/live.rs"],
		["as mod.rs", { "src/lib.rs": "pub mod live;\n" }, "src/live/mod.rs"],
		["by its folder", { "src/lib.rs": "mod live;\n" }, "src/live"],
		["in the folder's file", { "src/a.rs": "mod live;\n" }, "src/a/live.rs"],
		[
			"in an inline module",
			{ "src/main.rs": "mod tests { mod live; }\n" },
			"src/tests/live.rs",
		],
		[
			"in an inline module of a file that is no crate root",
			{ "src/a.rs": "mod b { mod live; }\n" },
			"src/a/b/live.rs",
		],
		[
			"by the name a path attribute gives",
			{ "src/lib.rs": '#[path = "live.rs"]\n// why\nmod other;\n' },
			"src/live.rs",
		],
		[
			"by a path attribute below the declaring file",
			{ "src/lib.rs": '#[path = "sys/live.rs"]\nmod other;\n' },
			"src/sys/live.rs",
		],
		[
			"by a path attribute on an inline module",
			{ "src/lib.rs": '#[path = "sys"]\nmod other { mod live; }\n' },
			"src/sys/live.rs",
		],
		[
			"by a conditional path attribute",
			{ "src/lib.rs": '#[cfg_attr(unix, path = "live.rs")]\nmod other;\n' },
			"src/live.rs",
		],
		[
			"by a file whose whole folder went",
			{ "src/a.rs": "mod live;\n" },
			"src/a",
		],
		[
			"inside a macro at item level",
			{ "src/main.rs": "cfg_if! { if #[cfg(unix)] { mod live; } }\n" },
			"src/live.rs",
		],
	];
	it.each(declared)("is found %s", async (_name, files, gone) => {
		for (const [name, text] of Object.entries(files)) write(name, text);
		expect(await findMissingRustModule([at(gone)])).toBe(at(gone));
	});

	const settled: Array<[string, Record<string, string>]> = [
		["nothing declares it", { "src/main.rs": "// mod live;\nfn live() {}\n" }],
		["it moved inline", { "src/main.rs": "mod live { pub fn go() {} }\n" }],
		[
			"the module is another file by its path attribute",
			{
				"src/main.rs": '#[path = "actual.rs"]\nmod live;\n',
				"src/actual.rs": "",
			},
		],
		[
			"it is back as mod.rs",
			{ "src/main.rs": "mod live;\n", "src/live/mod.rs": "" },
		],
		[
			"it was written again",
			{ "src/main.rs": "mod live;\n", "src/live.rs": "" },
		],
	];
	it.each(settled)("is not found once %s", async (_name, files) => {
		for (const [name, text] of Object.entries(files)) write(name, text);
		expect(await findMissingRustModule([at("src/live.rs")])).toBeUndefined();
	});

	it("is found on Windows under a lowercased name (#6629)", async () => {
		write("src/main.rs", "cfg_if! { if #[cfg(x)] { mod Live; } }\n");
		const gone = [at("src/live.rs")];
		expect(await withPlatform("win32", () => findMissingRustModule(gone))).toBe(
			gone[0],
		);
	});

	it("reads a deleted Mod.rs as its folder's module on Windows (#6629)", async () => {
		// `model` holds `Mod` once case is folded, and declares nothing here.
		write("src/main.rs", "#[cfg_attr(x, model)]\nstruct A;\n");
		expect(
			await withPlatform("win32", () =>
				findMissingRustModule([at("src/foo/Mod.rs")]),
			),
		).toBeUndefined();
	});

	it("reads as declared when the files that could hold the line cannot be read", async () => {
		write("src/main.rs", "live();\n");
		vi.spyOn(getSharedTreeSitterClient()!, "init").mockResolvedValue(false);
		const unparsed = await findMissingRustModule([at("src/live.rs")]);
		vi.restoreAllMocks();
		expect(unparsed).toBe(at("src/live.rs"));

		// Its folder is a file now, so listing it throws.
		write("lib", "");
		expect(await findMissingRustModule([at("lib/live.rs")])).toBe(
			at("lib/live.rs"),
		);
	});

	it("reads as declared when too many files could hold the line", async () => {
		for (let index = 0; index < 65; index += 1) write(`src/f${index}.rs`, "");
		expect(await findMissingRustModule([at("src/live.rs")])).toBe(
			at("src/live.rs"),
		);
	});
});

describe("the empty answer for another file of the crate", () => {
	it("is unconfirmed until nothing declares the module, then clean", async () => {
		const main = write("src/main.rs", "mod live;\nmod user;\n");
		const live = write("src/live.rs", "pub fn go() {}\n");
		const text = "use crate::live::go;\n";
		const user = write("src/user.rs", text);
		// The compiler reports the missing module where it is declared, only.
		const missing = {
			range: {
				start: { line: 0, character: 0 },
				end: { line: 0, character: 9 },
			},
			severity: 1,
			code: "E0583",
			message: "file not found for module `live`",
		};
		const silent = simSpawn(() => {}, {
			onPull: async (uri) =>
				uri.endsWith("main.rs") && !fs.existsSync(live) ? [missing] : [],
		});
		const server = {
			id: "rust",
			name: "rust",
			extensions: [".rs"],
			idleEviction: "resident" as const,
			root: async () => env.tmpDir,
			spawn: silent.spawn,
		};
		// An auxiliary is no compiler: its empty answer says nothing here.
		const scanner = simSpawn(() => {}, { onPull: async () => [] });
		const auxiliary = {
			...server,
			id: "scanner",
			name: "scanner",
			role: "auxiliary" as const,
			spawn: scanner.spawn,
		};
		_setServersForFileForTests((file) =>
			file.endsWith(".rs") ? [server as never, auxiliary as never] : [],
		);
		const service = new LSPService();
		const ask = (file = user, content = text) =>
			service.touchFile(file, content, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "all",
				source: "lsp-diagnostics-tool",
			});
		try {
			// The send opens the window in which a cargo check may still begin.
			await ask();
			const now = Date.now.bind(Date);
			vi.spyOn(Date, "now").mockImplementation(() => now() + 60_000);
			expect(await ask()).toMatchObject({ confirmation: "confirmed" });

			fs.unlinkSync(live);
			await service.notifyExternalFileChange(live, 3);

			const after = await ask();
			expect(after).toMatchObject({
				inconclusive: true,
				inconclusiveServerIds: ["rust"],
				inconclusiveReason: "missing-module",
				inconclusiveDetail: path.join("src", "live.rs"),
			});
			expect(after?.confirmation).toBeUndefined();

			const declaring = await ask(main, "mod live;\nmod user;\n");
			expect(declaring?.diags).toHaveLength(1);
			expect(declaring?.inconclusiveReason).toBeUndefined();

			fs.writeFileSync(main, "mod user;\n");
			expect(await ask()).toMatchObject({ confirmation: "confirmed" });
		} finally {
			vi.restoreAllMocks();
			await service.shutdown();
			silent.dispose();
			scanner.dispose();
		}
	}, 30_000);

	it("stays unconfirmed after more deletes than the service remembers", async () => {
		write("src/main.rs", "mod live;\nmod user;\n");
		const live = write("src/live.rs", "pub fn go() {}\n");
		const text = "use crate::live::go;\n";
		const user = write("src/user.rs", text);
		const silent = simSpawn(() => {}, { onPull: async () => [] });
		const other = path.join(env.tmpDir, "..", "other-crate-6541");
		_setServersForFileForTests((file) =>
			file.endsWith(".rs")
				? [
						{
							id: "rust",
							name: "rust",
							extensions: [".rs"],
							idleEviction: "resident" as const,
							root: async () => env.tmpDir,
							spawn: silent.spawn,
						} as never,
					]
				: [],
		);
		const service = new LSPService();
		const ask = () =>
			service.touchFile(user, text, {
				diagnostics: "document",
				collectDiagnostics: true,
				clientScope: "all",
				source: "lsp-diagnostics-tool",
			});
		const now = Date.now.bind(Date);
		try {
			await ask();
			vi.spyOn(Date, "now").mockImplementation(() => now() + 60_000);
			// Deletes in another crate push each other out, and say nothing here.
			service.notifyOutOfBandFileChanges(
				Array.from({ length: 300 }, (_, i) => ({
					filePath: path.join(other, `gone${i}.rs`),
					type: 3,
				})),
			);
			expect(await ask()).toMatchObject({ confirmation: "confirmed" });

			fs.unlinkSync(live);
			service.notifyOutOfBandFileChanges(
				[live]
					.concat(Array.from({ length: 300 }, (_, i) => at(`src/gone${i}.rs`)))
					.map((filePath) => ({ filePath, type: 3 })),
			);
			expect(await ask()).toMatchObject({
				inconclusive: true,
				inconclusiveReason: "missing-module",
			});
		} finally {
			vi.restoreAllMocks();
			await service.shutdown();
			silent.dispose();
		}
	}, 30_000);
});
