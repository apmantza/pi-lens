/**
 * #6375: a file key never loses a linked folder. `link/..` names the folder
 * above the link's TARGET to the system, and the folder above the link to
 * `path.resolve`. Each case drives one shared map or compared value through its
 * production caller; the pre-fix code answers for the text-folded file. One
 * file because the setup, a real linked folder, is one no existing suite has.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advisoryPathKey } from "../../clients/advisory-provenance.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { capAffectedFiles } from "../../clients/git-guard.js";
import { mergeDeferredTargets } from "../../clients/deferred-test-targets.js";
import { toRunnerDisplayPath } from "../../clients/dispatch/runner-context.js";
import { recordMutationThroughSeam } from "../../clients/mutation-bridge.js";
import { readLatestProjectSequence } from "../../clients/project-changes.js";
import { countFileLines } from "../../clients/read-guard-tool-lines.js";
import { parseUntrackedIgnoredOutput } from "../../clients/git-tracked-ignore.js";
import { opaqueBaselineSlot } from "../../clients/opaque-mutation-scan.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import {
	buildReverseDependencyIndexFromSnapshot,
	getAffectedFilesFromIndex,
	getReverseDepsFromIndex,
} from "../../clients/reverse-deps.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { handleTurnEnd } from "../../clients/runtime-turn.js";
import { removeTempDirSync } from "./test-utils.js";

// Windows folds `..` before it follows a link, so there is nothing to lose.
describe.skipIf(process.platform === "win32")(
	"linked folder keys (#6375)",
	() => {
		let base: string;
		/** The project as the system names it. */
		let repo: string;
		/** The same project spelled through a link and `..`. */
		let spelled: string;

		beforeEach(() => {
			base = fs.realpathSync(
				fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-linkkey-")),
			);
			repo = path.join(base, "elsewhere", "repo");
			fs.mkdirSync(repo, { recursive: true });
			fs.mkdirSync(path.join(base, "elsewhere", "sub"));
			fs.symlinkSync(
				path.join(base, "elsewhere", "sub"),
				path.join(base, "link"),
			);
			spelled = `${base}/link/../repo`;
			fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 1;\n");
		});

		afterEach(() => {
			vi.unstubAllEnvs();
			removeTempDirSync(base);
		});

		// The worklist keeps the folder as opened and a cascade neighbour comes
		// resolved: one edited file was listed twice and counted twice against
		// the cap (#6375).
		it.each([false, true])(
			"lists an edited file once in a project opened through a link (guard %s)",
			async (guard) => {
				const opened = path.join(base, "opened");
				fs.symlinkSync(repo, opened);
				const edit = path.join(opened, "a.ts");
				const neighbor = normalizeMapKey(edit);
				const cacheManager = new CacheManager();
				const runtime = new RuntimeCoordinator();
				runtime.projectRoot = opened;
				cacheManager.addModifiedRange(
					edit,
					{ start: 1, end: 1 },
					false,
					opened,
					"s",
				);
				runtime.appendCascadeRun({
					filePath: edit,
					neighborCount: 1,
					diagnosticCount: 1,
					result: {
						filePath: edit,
						neighbors: [
							{
								filePath: neighbor,
								reason: "imports",
								lspTouched: true,
								diagnostics: [
									{
										id: "x",
										message: "boom",
										filePath: neighbor,
										severity: "error",
										semantic: "blocking",
										tool: "lsp",
										line: 1,
									},
								],
							},
						],
						formatted: "cascade: boom",
					},
				} as unknown as Parameters<typeof runtime.appendCascadeRun>[0]);
				await handleTurnEnd({
					ctxCwd: opened,
					getFlag: (flag: string) => guard && flag === "lens-guard",
					dbg: () => {},
					runtime,
					cacheManager,
					sessionId: "s",
					knipClient: { ensureAvailable: async () => false },
					deadCodeClients: [],
					depChecker: { ensureAvailable: async () => false },
					testRunnerClient: { getTestRunTarget: () => null },
					resetLSPService: () => {},
					resetFormatService: () => {},
				} as unknown as Parameters<typeof handleTurnEnd>[0]);
				expect(
					cacheManager.readCache<{ affectedFiles: string[] }>(
						"turn-end-findings",
						opened,
					)?.data.affectedFiles,
				).toEqual([edit]);
			},
		);

		// A link deleted before the commit must not take the real file's error
		// out of the record (#6861 review F1).
		it("lists the file itself when a link inside the project names it first", () => {
			const real = path.join(repo, "a.ts");
			const link = path.join(repo, "link.ts");
			const linkedDir = path.join(repo, "linked");
			fs.symlinkSync(real, link);
			fs.symlinkSync(repo, linkedDir);
			const inLinkedDir = path.join(linkedDir, "a.ts");
			expect(capAffectedFiles([link, inLinkedDir, real], repo).files).toEqual([
				real,
			]);
			expect(capAffectedFiles([real, link], repo).files).toEqual([real]);
			expect(capAffectedFiles([link, inLinkedDir], repo).files).toEqual([link]);
			const opened = path.join(base, "opened");
			fs.symlinkSync(repo, opened);
			const named = path.join(opened, "a.ts");
			expect(
				capAffectedFiles([path.join(opened, "link.ts"), named, real], opened)
					.files,
			).toEqual([named]);
		});

		it("finds the importers of a file named through the link", () => {
			const a = normalizeMapKey(path.join(repo, "a.ts"));
			const b = normalizeMapKey(path.join(repo, "b.ts"));
			const index = buildReverseDependencyIndexFromSnapshot({
				projectRoot: repo,
				generatedAt: "",
				files: {},
				reverseDeps: { [a]: [b] },
			} as never);
			expect(getReverseDepsFromIndex(index!, `${spelled}/a.ts`)).toEqual([b]);
		});

		it("reads the sequence of a file bumped under its real name", () => {
			const runtime = new RuntimeCoordinator();
			runtime.bumpFileSeq(path.join(repo, "a.ts"));
			expect(runtime.getFileSeq(`${spelled}/a.ts`)).toBe(1);
		});

		it("stores one turn-state key for a root spelled through the link", () => {
			expect(
				new CacheManager().toTurnStateKey(path.join(repo, "a.ts"), spelled),
			).toBe("a.ts");
		});

		it("keys an advisory and a display path for the file the system opens", () => {
			const real = normalizeMapKey(path.join(repo, "a.ts"));
			expect(advisoryPathKey("a.ts", spelled)).toBe(real);
			expect(toRunnerDisplayPath(spelled, path.join(repo, "a.ts"))).toBe(
				"a.ts",
			);
		});

		it("keys git's ignored files under the linked root", () => {
			expect([...parseUntrackedIgnoredOutput("a.ts\0", spelled)]).toEqual([
				normalizeMapKey(path.join(repo, "a.ts")),
			]);
		});

		it("holds one deferred test target for both spellings of a test file", () => {
			const target = (testFile: string) => ({ testFile }) as never;
			expect(
				mergeDeferredTargets(
					[target(path.join(repo, "a.ts"))],
					[target(spelled + "/a.ts")],
				),
			).toHaveLength(1);
		});

		it("finds a mutation baseline recorded under the root's real name", () => {
			expect(opaqueBaselineSlot(spelled, 1)).toBe(opaqueBaselineSlot(repo, 1));
		});

		it("counts turn state and importers for a file named through the link", () => {
			const a = normalizeMapKey(path.join(repo, "a.ts"));
			const b = normalizeMapKey(path.join(repo, "b.ts"));
			const index = buildReverseDependencyIndexFromSnapshot({
				projectRoot: repo,
				generatedAt: "",
				files: {},
				reverseDeps: { [a]: [b] },
			} as never);
			const linked = spelled + "/a.ts";
			expect(getAffectedFilesFromIndex(index!, linked)).toEqual([b]);
			expect(new CacheManager().toTurnStateKey(linked, repo)).toBe("a.ts");
		});

		it("replays a change under the file the counter counted", () => {
			vi.stubEnv("PILENS_DATA_DIR", path.join(base, "data"));
			const real = path.join(repo, "pkg", "a.ts");
			fs.mkdirSync(path.join(repo, "pkg", "sub"), { recursive: true });
			fs.writeFileSync(real, "export const a = 1;\n");
			fs.symlinkSync(path.join(repo, "pkg", "sub"), path.join(repo, "in"));
			const linked = repo + "/in/../a.ts";
			const { runtime, deps } = bridge();

			recordMutationThroughSeam({ filePath: linked, kind: "write" }, deps);
			runtime.recordProjectMutations({
				paths: [linked],
				source: "external",
				cwd: repo,
			});

			expect(runtime.getFileSeq(real)).toBe(2);
			const replayed = readLatestProjectSequence(repo).fileSeqByPath;
			expect([...replayed]).toEqual([[normalizeMapKey(real), 2]]);
		});

		it("keeps a file a link puts outside the project out of the turn state", () => {
			vi.stubEnv("PILENS_DATA_DIR", path.join(base, "data"));
			const outside = path.join(base, "outside");
			fs.mkdirSync(path.join(outside, "sub"), { recursive: true });
			fs.writeFileSync(path.join(outside, "a.ts"), "export const a = 1;\n");
			fs.symlinkSync(path.join(outside, "sub"), path.join(repo, "out"));
			const { cacheManager, deps } = bridge();

			recordMutationThroughSeam(
				{ filePath: repo + "/out/../a.ts", kind: "write" },
				deps,
			);

			expect(Object.keys(cacheManager.readTurnState(repo).files)).toEqual([]);
		});

		/** The mutation bridge of a session rooted at the project. */
		function bridge() {
			const runtime = new RuntimeCoordinator();
			runtime.projectRoot = repo;
			runtime.setTelemetryIdentity({ sessionId: "s-6375" });
			runtime.beginTurn();
			const cacheManager = new CacheManager(false);
			const deps = {
				getRuntime: () => runtime as never,
				getCacheManager: () => cacheManager,
				getProjectRoot: () => repo,
				getDispatchCwd: () => repo,
				countFileLines,
				isRecordable: () => true,
				dbg: () => {},
			};
			return { runtime, cacheManager, deps };
		}
	},
);
