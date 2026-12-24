import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	_resetProjectDataDirMemoForTests,
	claimLegacyDataNotice,
	getGlobalPiLensDir,
	getProjectDataDir,
} from "../../clients/file-utils.js";
import { setupTestEnvironment } from "./test-utils.js";

// Recurrence (#6568): a project that already had a `.pi-lens` folder kept its
// pi-lens data in it, so one project followed a different rule from the rest.
describe("project data lives outside the project (#6568)", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
		_resetProjectDataDirMemoForTests();
	});

	function project(): string {
		const env = setupTestEnvironment("pi-lens-6568-");
		cleanups.push(env.cleanup);
		return env.tmpDir;
	}

	function seedOldRecord(root: string): string {
		const cache = path.join(root, ".pi-lens", "cache");
		fs.mkdirSync(cache, { recursive: true });
		const record = path.join(cache, "test-runner-findings.json");
		fs.writeFileSync(record, JSON.stringify({ content: "from the folder" }));
		fs.writeFileSync(
			path.join(cache, "test-runner-findings.meta.json"),
			JSON.stringify({ timestamp: new Date().toISOString() }),
		);
		return record;
	}

	it("neither reads nor writes a project's own .pi-lens folder", () => {
		const root = project();
		const record = seedOldRecord(root);
		const before = fs.readFileSync(record, "utf8");
		const cache = new CacheManager(false);

		expect(cache.readCache("test-runner-findings", root)).toBeNull();
		cache.writeCache("test-runner-findings", { content: "new" }, root);

		const dir = getProjectDataDir(root);
		expect(path.dirname(dir)).toBe(path.join(getGlobalPiLensDir(), "projects"));
		expect(
			fs.existsSync(path.join(dir, "cache", "test-runner-findings.json")),
		).toBe(true);
		expect(fs.readFileSync(record, "utf8")).toBe(before);
		expect(fs.readdirSync(path.join(root, ".pi-lens", "cache")).sort()).toEqual(
			["test-runner-findings.json", "test-runner-findings.meta.json"],
		);
	});

	it("keeps project data under PILENS_DATA_DIR when it is set", () => {
		const root = project();
		seedOldRecord(root);
		const base = path.join(project(), "data");
		const previous = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = base;
		cleanups.push(() => {
			if (previous === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previous;
		});

		expect(path.dirname(getProjectDataDir(root))).toBe(base);
	});

	it("claims no notice when PILENS_DATA_DIR already kept data elsewhere", () => {
		const root = project();
		seedOldRecord(root);
		const previous = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(project(), "data");
		cleanups.push(() => {
			if (previous === undefined) delete process.env.PILENS_DATA_DIR;
			else process.env.PILENS_DATA_DIR = previous;
		});

		expect(claimLegacyDataNotice(root)).toBe(false);
	});

	it("still claims the notice when the told-marker cannot be written", () => {
		const root = project();
		seedOldRecord(root);
		const dir = getProjectDataDir(root);
		// A file where the data directory belongs: no marker can be created.
		fs.mkdirSync(path.dirname(dir), { recursive: true });
		fs.writeFileSync(dir, "");
		cleanups.push(() => fs.rmSync(dir, { force: true }));

		expect(claimLegacyDataNotice(root)).toBe(true);
	});
});
