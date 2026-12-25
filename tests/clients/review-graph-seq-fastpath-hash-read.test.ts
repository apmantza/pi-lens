/**
 * #3535: the seq fast path's no-op branch must record the stat it took BEFORE
 * the content-hash read in `confirmContentChanged`, not merely before
 * re-extraction. A write that lands right after the hash read leaves the
 * graph (unchanged, since the hash matched) older than the disk. A stat taken
 * after that read signs the new bytes, and the next hint-less build serves
 * the old graph as `cached`.
 *
 * The gate is the hash read itself: `readFileSync` keeps the real
 * implementation and, once armed, performs the external write right after it
 * returns the file's bytes. `vi.spyOn(fs, "readFileSync")` cannot redefine
 * node:fs's ESM namespace export (see hashline-anchor-index-cache.test.ts),
 * so it is wrapped through `vi.mock` with the original spread in.
 *
 * #6617, the same family: its cases wrap `readFile` of `node:fs/promises` too
 * and count both, so the gate follows the extraction read wherever it lives.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

const gate = vi.hoisted(() => ({
	arm: undefined as { file: string; write: () => void } | undefined,
	// #6617: acts around the nth read of `file`, sync or promise.
	nth: undefined as
		| {
				file: string;
				n: number;
				before: () => void;
				after?: () => void;
		  }
		| undefined,
}));

/** The armed #6617 gate, when this read is the one it waits for. */
function takeNth(path: unknown) {
	const armed = gate.nth;
	if (!armed || String(path) !== armed.file) return undefined;
	if (--armed.n > 0) return undefined;
	gate.nth = undefined;
	return armed;
}

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
		const nth = takeNth(args[0]);
		nth?.before();
		let out: ReturnType<typeof actual.readFileSync>;
		try {
			out = actual.readFileSync(...args);
		} finally {
			nth?.after?.();
		}
		const arm = gate.arm;
		if (arm && String(args[0]) === arm.file) {
			gate.arm = undefined;
			arm.write();
		}
		return out;
	}) as typeof actual.readFileSync;
	return { ...actual, readFileSync };
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
		const nth = takeNth(args[0]);
		nth?.before();
		try {
			return await actual.readFile(...args);
		} finally {
			nth?.after?.();
		}
	}) as typeof actual.readFile;
	return { ...actual, readFile };
});

import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import {
	buildOrUpdateGraph,
	clearGraphCache,
	clearReviewGraphWorkspaceCache,
	flushReviewGraphPersistsForTests,
	type GraphSeqHint,
	getLastGraphBuildInfo,
	waitForReviewGraphPersistsForTests,
} from "../../clients/review-graph/builder.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

function makeSeqHint(): GraphSeqHint & { bump: (filePath: string) => void } {
	let projectSeq = 0;
	const lastSeq = new Map<string, number>();
	return {
		projectSeq: () => projectSeq,
		getFilesChangedSince: (seq: number) =>
			[...lastSeq.entries()].filter(([, s]) => s > seq).map(([key]) => key),
		bump: (filePath: string) => {
			projectSeq += 1;
			lastSeq.set(normalizeMapKey(filePath), projectSeq);
		},
	};
}

describe("review-graph seq fast path: a write after the hash read (#3535)", () => {
	afterEach(() => {
		gate.arm = undefined;
		clearReviewGraphWorkspaceCache();
	});

	it("no-op branch: a hint-less build re-reads a file written after its hash", async () => {
		const env = setupTestEnvironment("pi-lens-seqfp-hash-3535-");
		try {
			const aPath = createTempFile(
				env.tmpDir,
				"src/a.ts",
				"export function alpha() { return 1; }\n",
			);
			const facts = new FactStore();
			const hint = makeSeqHint();
			clearGraphCache();
			await buildOrUpdateGraph(env.tmpDir, [aPath], facts, hint);
			expect(getLastGraphBuildInfo().mode).toBe("full");

			// A pi-observed save with the same bytes: the fast path hashes a.ts,
			// finds it unchanged, and takes the no-op branch.
			hint.bump(aPath);
			gate.arm = {
				file: normalizeMapKey(aPath),
				write: () =>
					fs.writeFileSync(
						aPath,
						"export function alphaV3External() { return 333333; }\n",
					),
			};
			clearGraphCache();
			await buildOrUpdateGraph(env.tmpDir, [aPath], facts, hint);
			expect(getLastGraphBuildInfo().mode).toBe("seq-fastpath");
			expect(getLastGraphBuildInfo().graphChanged).toBe(false);
			expect(gate.arm).toBeUndefined(); // the gate fired

			clearGraphCache();
			const graph = await buildOrUpdateGraph(env.tmpDir, [], new FactStore());
			expect(getLastGraphBuildInfo().mode).not.toBe("cached");
			expect(
				[...graph.nodes.values()].some(
					(node) => node.symbolName === "alphaV3External",
				),
			).toBe(true);
		} finally {
			env.cleanup();
		}
	});
});

type Graph = Awaited<ReturnType<typeof buildOrUpdateGraph>>;

const TARGET = "export function target() { return 1; }\n";
const IMPORTER =
	'import { target } from "./target.js";\nexport const a = target();\n';
const EDITED = IMPORTER + "export const b = 2;\n";

function hasImport(graph: Graph, from: string, to: string): boolean {
	const fromId = graph.fileNodes.get(normalizeMapKey(from));
	const toId = graph.fileNodes.get(normalizeMapKey(to));
	return graph.edges.some(
		(edge) =>
			edge.kind === "imports" && edge.from === fromId && edge.to === toId,
	);
}

/**
 * #6617: the builder hashed one read of a file and parsed a second one. A file
 * that was gone or empty for the second read got a node with no imports, stored
 * under the hash of its real bytes, so no later build parsed it again.
 */
describe("review-graph: a file's hash and imports come from one read (#6617)", () => {
	afterEach(() => {
		gate.nth = undefined;
		clearReviewGraphWorkspaceCache();
	});

	async function project(importer = IMPORTER) {
		const env = setupTestEnvironment("pi-lens-graph-one-read-6617-");
		const target = createTempFile(env.tmpDir, "src/target.ts", TARGET);
		const user = createTempFile(env.tmpDir, "src/user.ts", importer);
		const facts = new FactStore();
		const hint = makeSeqHint();
		clearGraphCache();
		await buildOrUpdateGraph(env.tmpDir, [user], facts, hint);
		const build = (changed: string, seq: boolean = true) => {
			hint.bump(changed);
			return buildOrUpdateGraph(
				env.tmpDir,
				[changed],
				facts,
				seq ? hint : undefined,
			);
		};
		return { env, target, user, build };
	}

	/** Save an edit of the importer that vanishes before the second read. */
	function loseSecondRead(user: string, lose: () => void) {
		fs.writeFileSync(user, EDITED);
		gate.nth = { file: normalizeMapKey(user), n: 2, before: lose };
	}

	it.each([
		["seq fast path, deleted and restored", true, "seq-fastpath", fs.rmSync],
		["sweep path, deleted and restored", false, "incremental", fs.rmSync],
		[
			"seq fast path, truncated and rewritten",
			true,
			"seq-fastpath",
			(file: string) => fs.writeFileSync(file, ""),
		],
	] as const)("%s", async (_name, seq, mode, lose) => {
		const { env, target, user, build } = await project();
		try {
			loseSecondRead(user, () => lose(user));
			await build(user, seq);
			expect(getLastGraphBuildInfo().mode).toBe(mode);
			// A build that reads the file once never reaches the second read.
			gate.nth = undefined;
			fs.writeFileSync(user, EDITED);

			const graph = await build(user, seq);
			expect(hasImport(graph, user, target)).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	it("a graph read from disk has the import", async () => {
		const { env, target, user, build } = await project();
		try {
			loseSecondRead(user, () => fs.rmSync(user));
			await build(user);
			gate.nth = undefined;
			fs.writeFileSync(user, EDITED);
			flushReviewGraphPersistsForTests();
			await waitForReviewGraphPersistsForTests();
			clearReviewGraphWorkspaceCache();

			const graph = await buildOrUpdateGraph(env.tmpDir, [], new FactStore());
			expect(getLastGraphBuildInfo().reused).toBe(true); // from disk
			expect(hasImport(graph, user, target)).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	it("an importer parsed again for a new file keeps no hash of unparsed bytes", async () => {
		const { env, user, build } = await project(
			'import { later } from "./later.js";\nexport const a = later;\n',
		);
		try {
			const bytes = fs.readFileSync(user);
			const later = createTempFile(
				env.tmpDir,
				"src/later.ts",
				"export const later = 1;\n",
			);
			gate.nth = {
				file: normalizeMapKey(user),
				n: 1,
				before: () => fs.rmSync(user),
				after: () => fs.writeFileSync(user, bytes),
			};
			await build(later);
			expect(gate.nth).toBeUndefined(); // the importer was read

			const graph = await build(user);
			expect(hasImport(graph, user, later)).toBe(true);
		} finally {
			env.cleanup();
		}
	});

	it.each([
		["EACCES", 1],
		["ENOENT", 0],
	])("a read that fails with %s leaves %i record", async (code, records) => {
		const { env, user, build } = await project();
		try {
			resetDegradationLedger();
			fs.appendFileSync(user, "// changed\n");
			gate.nth = {
				file: normalizeMapKey(user),
				n: 2, // 1 is the change check
				before: () => {
					throw Object.assign(new Error(code), { code });
				},
			};
			await build(user);
			expect(gate.nth).toBeUndefined();
			expect(
				getDegradationSummary().filter(
					(group) => group.kind === "review-graph-file-unreadable",
				),
			).toHaveLength(records);
		} finally {
			env.cleanup();
		}
	});

	const PY_IMPORTER = "from pkg.m import f\nx = f()\n";
	const unreadable = () => {
		throw Object.assign(new Error("EACCES"), { code: "EACCES" });
	};

	/**
	 * A file whose read failed keeps its mtime when the lock or permission goes
	 * away. It must be read again by the next build all the same.
	 */
	it.each([
		["JS, seq fast path", "ts", "seq"],
		["JS, seq fast path then sweep", "ts", "seq then sweep"],
		["JS, sweep", "ts", "sweep"],
		["JS, reload from disk", "ts", "disk"],
		["non-JS, seq fast path", "py", "seq"],
		["non-JS, sweep", "py", "sweep"],
		["non-JS, reload from disk", "py", "disk"],
	] as const)(
		"an unreadable file gets its import back: %s",
		async (_name, lang, path_) => {
			const env = setupTestEnvironment("pi-lens-graph-unread-6617-");
			try {
				const write = (file: string, text: string) =>
					createTempFile(env.tmpDir, file, text);
				const [target, user] =
					lang === "ts"
						? [write("src/target.ts", TARGET), write("src/user.ts", IMPORTER)]
						: [
								write("pkg/m.py", "def f():\n    return 1\n"),
								write("pkg/n.py", PY_IMPORTER),
							];
				if (lang === "py") write("pkg/__init__.py", "");
				const facts = new FactStore();
				const hint = makeSeqHint();
				const build = (changed: string[] = []) =>
					buildOrUpdateGraph(
						env.tmpDir,
						changed,
						facts,
						path_.startsWith("seq") ? hint : undefined,
					);
				clearGraphCache();
				await build();
				fs.appendFileSync(user, lang === "ts" ? "// x\n" : "# x\n");
				hint.bump(user);
				gate.nth = {
					file: normalizeMapKey(user),
					n: 2, // 1 is the change check
					before: unreadable,
				};
				const lost = await build([user]);
				expect(gate.nth).toBeUndefined();
				expect(hasImport(lost, user, target)).toBe(false);

				// Still unreadable: checked again, parsed again by no build.
				gate.nth = { file: normalizeMapKey(user), n: 1, before: unreadable };
				await build();
				expect(gate.nth).toBeUndefined();
				expect(getLastGraphBuildInfo().graphChanged).toBe(false);

				if (path_ === "disk") {
					flushReviewGraphPersistsForTests();
					await waitForReviewGraphPersistsForTests();
					clearReviewGraphWorkspaceCache();
				}
				const graph =
					path_ === "seq then sweep"
						? await buildOrUpdateGraph(env.tmpDir, [], facts)
						: await build();
				expect(hasImport(graph, user, target)).toBe(true);
			} finally {
				env.cleanup();
			}
		},
	);

	it("a deleted file that was never read is not looked for again", async () => {
		const { env, user, build } = await project();
		try {
			fs.appendFileSync(user, "// changed\n");
			gate.nth = {
				file: normalizeMapKey(user),
				n: 2,
				before: unreadable,
			};
			await build(user);
			fs.rmSync(user);
			const graph = await build(user);
			expect(graph.fileNodes.has(normalizeMapKey(user))).toBe(false);
			// A kept stamp would send every later build back to the sweep.
			await buildOrUpdateGraph(env.tmpDir, [], new FactStore());
			expect(getLastGraphBuildInfo().mode).toBe("cached");
		} finally {
			env.cleanup();
		}
	});

	it("an update lets other work run between two files", async () => {
		const { env, target, user } = await project();
		try {
			const facts = new FactStore();
			fs.appendFileSync(target, "// changed\n");
			fs.appendFileSync(user, "// changed\n");
			const order: string[] = [];
			gate.nth = {
				file: normalizeMapKey(target),
				n: 2,
				before: () => {
					setImmediate(() => order.push("macrotask"));
					gate.nth = {
						file: normalizeMapKey(user),
						n: 1,
						before: () => order.push("second file"),
					};
				},
			};
			await buildOrUpdateGraph(env.tmpDir, [target, user], facts);
			expect(getLastGraphBuildInfo().mode).toBe("incremental");
			expect(order).toEqual(["macrotask", "second file"]);
		} finally {
			env.cleanup();
		}
	});

	it("a v10 graph on disk, which may lack the import, is rebuilt", async () => {
		const { env, target, user } = await project();
		try {
			flushReviewGraphPersistsForTests();
			await waitForReviewGraphPersistsForTests();
			const cache = path.join(
				getProjectDataDir(env.tmpDir),
				"cache",
				"review-graph.json.gz",
			);
			const stored = JSON.parse(gunzipSync(fs.readFileSync(cache)).toString());
			stored.version = "v10";
			stored.edges = stored.edges.filter(
				(edge: { kind: string }) => edge.kind !== "imports",
			);
			fs.writeFileSync(cache, gzipSync(JSON.stringify(stored)));
			clearReviewGraphWorkspaceCache();

			const graph = await buildOrUpdateGraph(env.tmpDir, [], new FactStore());
			expect(getLastGraphBuildInfo().mode).toBe("full");
			expect(hasImport(graph, user, target)).toBe(true);
		} finally {
			env.cleanup();
		}
	});
});
