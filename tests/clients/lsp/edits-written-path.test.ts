/**
 * #6375 (PR #6858): the applier reports the file as the server named it, and
 * bookkeeping needs the file that was written. Through a link the two differ:
 * an edit through an ignored or vendor link was recorded nowhere, an edit of a
 * link followed by its delete recorded only the link, and one file under two
 * spellings was recorded twice.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CacheManager } from "../../../clients/cache-manager.js";
import { isRecordableProjectPath } from "../../../clients/file-utils.js";
import { applyWorkspaceEdit } from "../../../clients/lsp/edits.js";
import { getLSPService, resetLSPService } from "../../../clients/lsp/index.js";
import { readChangesSince } from "../../../clients/project-changes.js";
import { RuntimeCoordinator } from "../../../clients/runtime-coordinator.js";
import { installLspServiceDouble } from "../../support/lsp-service-seam.js";
import { setupTestEnvironment } from "../test-utils.js";

const CONTENT = "const a = 1;\n";

/** Only a Windows host without the link privilege refuses. */
function canLink(): boolean {
	if (process.platform !== "win32") return true;
	const probe = setupTestEnvironment("pi-lens-6375-canlink-");
	try {
		fs.writeFileSync(path.join(probe.tmpDir, "t"), "");
		fs.symlinkSync(path.join(probe.tmpDir, "t"), path.join(probe.tmpDir, "l"));
		return true;
	} catch {
		return false;
	} finally {
		probe.cleanup();
	}
}

const text = (uri: string) => ({
	textDocument: { uri, version: null },
	edits: [
		{
			range: {
				start: { line: 0, character: 6 },
				end: { line: 0, character: 7 },
			},
			newText: "b",
		},
	],
});

describe.skipIf(!canLink())(
	"bookkeeping records the written path (#6375)",
	() => {
		let env: ReturnType<typeof setupTestEnvironment>;
		let root: string;
		let previousDataDir: string | undefined;
		let runtime: RuntimeCoordinator;
		let cacheManager: CacheManager;

		const at = (rel: string) => path.join(root, rel);
		const uri = (rel: string) => pathToFileURL(at(rel)).href;

		beforeEach(() => {
			env = setupTestEnvironment("pi-lens-6375-written-");
			root = fs.realpathSync(env.tmpDir);
			previousDataDir = process.env.PILENS_DATA_DIR;
			process.env.PILENS_DATA_DIR = at(".data");
			for (const dir of ["src", "pkg", "links", "vendor-links", "node_modules"])
				fs.mkdirSync(at(dir), { recursive: true });
			fs.writeFileSync(at(".gitignore"), "vendor-links/\n.data/\n");
			for (const file of [
				"src/plain.ts",
				"src/target.ts",
				"src/b.ts",
				"pkg/a.ts",
			])
				fs.writeFileSync(at(file), CONTENT);
			fs.symlinkSync(at("src/target.ts"), at("links/f.ts"));
			fs.symlinkSync(at("src/target.ts"), at("vendor-links/f.ts"));
			fs.symlinkSync(at("pkg"), at("node_modules/pkg"), "junction");
			fs.symlinkSync(at("src"), at("linkdir"), "junction");
			runtime = new RuntimeCoordinator();
			runtime.projectRoot = root;
			runtime.setTelemetryIdentity({ sessionId: "s-6375" });
			runtime.beginTurn();
			cacheManager = new CacheManager(false);
		});

		afterEach(() => {
			if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previousDataDir;
			env.cleanup();
		});

		/** What the change log, the turn state and the read guard hold. */
		async function record(documentChanges: unknown[]) {
			await applyWorkspaceEdit({ documentChanges }, root, {
				mutationContext: {
					cwd: root,
					correlationId: "written-path",
					tool: "lsp_navigation:rename",
					source: "lsp-rename",
					runtime: runtime as never,
					cacheManager,
					readGuard: runtime.readGuard,
					emitSummary: false,
					isRecordable: (filePath) => isRecordableProjectPath(filePath, root),
				},
			});
			const rel = (file: string) =>
				path.relative(root, path.resolve(root, file)).replaceAll("\\", "/");
			return {
				changes: readChangesSince(root, 0)
					.filter((change) => change.source === "lsp-rename")
					.map((change) => rel(change.filePath)),
				turn: Object.keys(cacheManager.readTurnState(root).files ?? {})
					.map(rel)
					.sort(),
			};
		}

		const create = (rel: string, overwrite?: boolean) => ({
			kind: "create",
			uri: uri(rel),
			...(overwrite && { options: { overwrite } }),
		});
		const rename = (from: string, to: string) => ({
			kind: "rename",
			oldUri: uri(from),
			newUri: uri(to),
			options: { overwrite: true },
		});
		const remove = (rel: string) => ({ kind: "delete", uri: uri(rel) });

		// The turn state keys an existing link by the file it reaches, so a link moved
		// to a new name is its target there; the fourth column says so.
		const rows: Array<[string, () => unknown[], string[], string[]?]> = [
			// text
			["text, plain", () => [text(uri("src/plain.ts"))], ["src/plain.ts"]],
			["text, link", () => [text(uri("links/f.ts"))], ["src/target.ts"]],
			[
				"text, ignored link",
				() => [text(uri("vendor-links/f.ts"))],
				["src/target.ts"],
			],
			[
				"text, node_modules link",
				() => [text(uri("node_modules/pkg/a.ts"))],
				["pkg/a.ts"],
			],
			[
				"text, linked folder",
				() => [text(uri("linkdir/plain.ts"))],
				["src/plain.ts"],
			],
			// create
			["create, plain", () => [create("src/new.ts")], ["src/new.ts"]],
			[
				"create, linked folder",
				() => [create("linkdir/new.ts")],
				["src/new.ts"],
			],
			[
				"overwrite, plain",
				() => [create("src/plain.ts", true)],
				["src/plain.ts"],
			],
			[
				"overwrite, link",
				() => [create("links/f.ts", true)],
				["src/target.ts"],
			],
			[
				"overwrite, ignored link",
				() => [create("vendor-links/f.ts", true)],
				["src/target.ts"],
			],
			[
				"overwrite, linked folder",
				() => [create("linkdir/plain.ts", true)],
				["src/plain.ts"],
			],
			// rename from: a renamed link records the link itself
			[
				"rename from, plain",
				() => [rename("src/b.ts", "src/c.ts")],
				["src/b.ts", "src/c.ts"],
			],
			[
				"rename from, link",
				() => [rename("links/f.ts", "src/c.ts")],
				["links/f.ts", "src/c.ts"],
				["links/f.ts", "src/target.ts"],
			],
			[
				"rename from, ignored link",
				() => [rename("vendor-links/f.ts", "src/c.ts")],
				["src/c.ts"],
				["src/target.ts"],
			],
			[
				"rename from, linked folder",
				() => [rename("linkdir/b.ts", "linkdir/c.ts")],
				["src/b.ts", "src/c.ts"],
			],
			// rename onto
			[
				"rename onto, plain",
				() => [rename("src/b.ts", "src/plain.ts")],
				["src/b.ts", "src/plain.ts"],
			],
			[
				"rename onto, link",
				() => [rename("src/b.ts", "links/f.ts")],
				["links/f.ts", "src/b.ts"],
			],
			[
				"rename onto, ignored link",
				() => [rename("src/b.ts", "vendor-links/f.ts")],
				["src/b.ts"],
			],
			[
				"rename onto, linked folder",
				() => [rename("linkdir/b.ts", "linkdir/plain.ts")],
				["src/b.ts", "src/plain.ts"],
			],
			// delete
			["delete, plain", () => [remove("src/plain.ts")], ["src/plain.ts"]],
			["delete, link", () => [remove("links/f.ts")], ["links/f.ts"]],
			["delete, ignored link", () => [remove("vendor-links/f.ts")], []],
			[
				"delete, linked folder",
				() => [remove("linkdir/plain.ts")],
				["src/plain.ts"],
			],
			// one edit, several changes
			[
				"text through a link, then its delete",
				() => [text(uri("links/f.ts")), remove("links/f.ts")],
				["links/f.ts", "src/target.ts"],
			],
			[
				"text through a link, then its rename",
				() => [text(uri("links/f.ts")), rename("links/f.ts", "src/c.ts")],
				["links/f.ts", "src/c.ts", "src/target.ts"],
				["links/f.ts", "src/target.ts"],
			],
			[
				"text through a link, then a rename onto it",
				() => [text(uri("links/f.ts")), rename("src/b.ts", "links/f.ts")],
				["links/f.ts", "src/b.ts", "src/target.ts"],
			],
			[
				"one file under two spellings",
				() => [text(uri("src/target.ts")), create("links/f.ts", true)],
				["src/target.ts"],
			],
		];

		it.each(rows)("%s", async (_name, changes, expected, turn = expected) => {
			const recorded = await record(changes());
			expect(recorded.changes.sort()).toEqual(expected);
			expect(recorded.turn).toEqual(turn);
		});

		// A server holds the name it was given: told of the folder's own path, it
		// kept the named entry (#6858, CodeRabbit).
		it("tells servers the deleted file as they named it", async () => {
			const told: string[] = [];
			await installLspServiceDouble({
				sendDeletedFiles: (files: string[]) => told.push(...files),
				getOpenDocumentPaths: () => [],
			});
			// `peekLSPService` answers only for a service something has built.
			getLSPService();
			try {
				await record([remove("linkdir/plain.ts")]);
			} finally {
				resetLSPService();
			}
			expect(told).toEqual([at("linkdir/plain.ts")]);
		});

		it("stamps the read guard of the file written through a link", async () => {
			await record([text(uri("vendor-links/f.ts"))]);
			expect(runtime.readGuard.hasKnownPath(at("src/target.ts"))).toBe(true);
		});
	},
);
