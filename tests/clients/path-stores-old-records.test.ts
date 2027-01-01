/**
 * #6375: the path keys were typed. Each stored form here was written by that
 * version's own code from the npm package (4.8.0, 4.9.0 and 4.9.1 wrote the
 * same text; 4.8.1 was never published), with the project root replaced by
 * `<PROJECT>`. Recurrence: a retyped reader that no longer finds the file an
 * older record names drops its entry, or keys a second one beside it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ActionableWarningsReport } from "../../clients/actionable-warnings.js";
import { publishActionableWarningsReport } from "../../clients/actionable-warnings.js";
import { validateAdvisoryProvenance } from "../../clients/advisory-provenance.js";
import {
	CacheManager,
	fromTurnStateKey,
	turnStateFile,
} from "../../clients/cache-manager.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import {
	ownDiskPath,
	pathKeyOf,
	toolBaseDir,
} from "../../clients/path-types.js";
import { setupTestEnvironment } from "./test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
let root: string;
beforeEach(() => {
	env = setupTestEnvironment("pi-lens-path-stores-");
	root = env.tmpDir;
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	fs.writeFileSync(
		path.join(root, "src", "target.ts"),
		"export const a = 1;\n",
	);
	fs.writeFileSync(path.join(root, "src", "other.ts"), "export const b = 2;\n");
});
afterEach(() => env.cleanup());

/** The stored text, its paths under this machine's root and separators. */
function stored<T>(name: string): T {
	const file = path.join(
		import.meta.dirname,
		"../fixtures/path-stores",
		"4.8.0-4.9.1-" + name + ".json",
	);
	return JSON.parse(fs.readFileSync(file, "utf-8"), (_key, value) =>
		typeof value === "string" && value.startsWith("<PROJECT>/")
			? path.join(root, ...value.split("/").slice(1))
			: value,
	) as T;
}
const keyOf = (name: string) =>
	pathKeyOf(ownDiskPath(toolBaseDir(root), path.join(root, "src", name)));

describe("records written by 4.8.0 to 4.9.1", () => {
	it("turn-state.json keys name the edited files", () => {
		const dir = getProjectDataDir(root);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, "turn-state.json"),
			JSON.stringify(stored("turn-state")),
		);
		const files = new CacheManager().readTurnState(
			root,
			"fixture-session",
		).files;
		expect(
			Object.keys(files).map((f) => fromTurnStateKey(root, f).key),
		).toEqual([keyOf("target.ts"), keyOf("other.ts")]);
	});

	it("the actionable report's row and a new one for the same file are one", () => {
		const cache = new CacheManager();
		const old = stored<ActionableWarningsReport>("actionable-warnings");
		cache.writeCache("actionable-warnings", old, root);
		const { report, droppedFiles } = publishActionableWarningsReport(
			cache,
			root,
			structuredClone(old),
		);
		expect(droppedFiles).toEqual([]);
		expect(report.files.map((f) => f.filePath)).toEqual([
			path.join(root, "src", "target.ts"),
		]);
	});

	// The stored report is the older half of an in-band publish and the newer
	// half of a deferred one; each half has its own loop.
	it.each(["in-band", "deferred"] as const)(
		"a stored row that names no absolute file is dropped, not carried (%s)",
		(origin) => {
			const cache = new CacheManager();
			const old = stored<ActionableWarningsReport>("actionable-warnings");
			old.files[0].filePath = "src/target.ts";
			old.files[0].origin = "deferred";
			cache.writeCache("actionable-warnings", old, root);
			const { report, droppedFiles } = publishActionableWarningsReport(
				cache,
				root,
				{ ...structuredClone(old), files: [] },
				{ origin },
			);
			expect(report.files).toEqual([]);
			expect(droppedFiles).toEqual(["src/target.ts"]);
		},
	);

	// Recurrence: turn-end opened and reported the file under the link's target.
	it("a turn-state file keeps the folder the project was opened through", () => {
		const real = path.join(root, "real");
		const link = path.join(root, "link");
		fs.mkdirSync(real);
		fs.writeFileSync(path.join(real, "a.ts"), "export const a = 1;\n");
		fs.symlinkSync(real, link, "junction");
		const cache = new CacheManager();
		cache.addModifiedRange(
			path.join(link, "a.ts"),
			{ start: 1, end: 1 },
			false,
			link,
		);
		const [stored] = Object.keys(cache.readTurnState(link).files);
		expect(turnStateFile(link, stored)).toBe(path.join(link, "a.ts"));
	});

	it("turn-end-findings stamps are read against the files they name", () => {
		const record = stored<{ provenance: unknown }>("turn-end-findings");
		expect(validateAdvisoryProvenance(record, root).status).toBe("current");
		fs.rmSync(path.join(root, "src", "other.ts"));
		expect(validateAdvisoryProvenance(record, root).reasons).toEqual([
			"missing:" + String(keyOf("other.ts")),
		]);
	});
});
