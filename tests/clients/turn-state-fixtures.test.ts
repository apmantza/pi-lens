import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { getProjectDataDir } from "../../clients/file-utils.js";

const fixtures = path.join(process.cwd(), "tests", "fixtures", "turn-state");

afterEach(() => {
	vi.unstubAllEnvs();
});

/**
 * The project data directory for a fixture project, pinned inside it: an
 * ambient `PILENS_DATA_DIR` (a prove-diff scratch tree sets one) moved the
 * reader away from a hand-built `<cwd>/.pi-lens` and redded every case.
 */
function fixtureDataDir(cwd: string): string {
	vi.stubEnv("PILENS_DATA_DIR", path.join(cwd, "data"));
	return getProjectDataDir(cwd);
}

describe("#3613 turn-state durable record corpus", () => {
	it("reads the v1 record through the new CacheManager reader", () => {
		const parsed = JSON.parse(
			fs.readFileSync(path.join(fixtures, "v1.json"), "utf8"),
		);
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-turn-state-fixture-v1-"),
		);
		try {
			const dataDir = fixtureDataDir(cwd);
			fs.mkdirSync(dataDir, { recursive: true });
			fs.writeFileSync(
				path.join(dataDir, "turn-state.json"),
				JSON.stringify(parsed),
			);
			const state = new CacheManager(false).readTurnState(cwd);
			expect(state.sessions).toBeUndefined();
			expect(state.files).toHaveProperty("legacy.ts");
			expect(state.sessionId).toBe("legacy-session");
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("keeps v2 legacy fields readable by a pre-partition reader", () => {
		const parsed = JSON.parse(
			fs.readFileSync(path.join(fixtures, "v2.json"), "utf8"),
		);
		// This is the exact field projection used by the origin/master reader:
		// it reads the top-level turn state and ignores the additive sessions map.
		expect({
			files: parsed.files,
			turnCycles: parsed.turnCycles,
			maxCycles: parsed.maxCycles,
			lastUpdated: parsed.lastUpdated,
		}).toMatchObject({ files: {}, turnCycles: 0, maxCycles: 3 });
		expect(parsed.sessions["secondary-a"]).toBeDefined();
	});

	it("drops expired secondary partitions at load", () => {
		const parsed = JSON.parse(
			fs.readFileSync(path.join(fixtures, "v2.json"), "utf8"),
		);
		parsed.sessions["expired"] = {
			...parsed.sessions["secondary-a"],
			lastUpdated: "2020-01-01T00:00:00.000Z",
		};
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-turn-state-fixture-"),
		);
		try {
			const dataDir = fixtureDataDir(cwd);
			fs.mkdirSync(dataDir, { recursive: true });
			fs.writeFileSync(
				path.join(dataDir, "turn-state.json"),
				JSON.stringify(parsed),
			);
			const state = new CacheManager(false).readTurnState(cwd);
			expect(state.sessions?.expired).toBeUndefined();
			expect(state.sessions?.["secondary-a"]).toBeDefined();
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("keeps only the 16 newest live secondary partitions", () => {
		const parsed = JSON.parse(
			fs.readFileSync(path.join(fixtures, "v2.json"), "utf8"),
		);
		parsed.sessions = Object.fromEntries(
			Array.from({ length: 17 }, (_, index) => [
				`secondary-${index}`,
				{
					files: {},
					turnCycles: 0,
					maxCycles: 3,
					lastUpdated: new Date(Date.now() - index * 1000).toISOString(),
					sessionId: `secondary-${index}`,
				},
			]),
		);
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-turn-state-fixture-"),
		);
		try {
			const dataDir = fixtureDataDir(cwd);
			fs.mkdirSync(dataDir, { recursive: true });
			fs.writeFileSync(
				path.join(dataDir, "turn-state.json"),
				JSON.stringify(parsed),
			);
			const state = new CacheManager(false).readTurnState(cwd);
			expect(Object.keys(state.sessions ?? {})).toHaveLength(16);
			expect(state.sessions?.["secondary-0"]).toBeDefined();
			expect(state.sessions?.["secondary-16"]).toBeUndefined();
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("removes only the secondary partition at shutdown", () => {
		const parsed = JSON.parse(
			fs.readFileSync(path.join(fixtures, "v2.json"), "utf8"),
		);
		parsed.sessions["secondary-b"] = {
			...parsed.sessions["secondary-a"],
			sessionId: "secondary-b",
		};
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-turn-state-fixture-"),
		);
		try {
			const dataDir = fixtureDataDir(cwd);
			fs.mkdirSync(dataDir, { recursive: true });
			fs.writeFileSync(
				path.join(dataDir, "turn-state.json"),
				JSON.stringify(parsed),
			);
			const cache = new CacheManager(false);
			expect(
				cache.clearTurnState(
					cwd,
					{ kind: "pi", id: "secondary-a" },
					"secondary-a",
				),
			).toBe(true);
			expect(
				cache.readTurnState(cwd).sessions?.["secondary-a"],
			).toBeUndefined();
			expect(cache.readTurnState(cwd).sessions?.["secondary-b"]).toBeDefined();
			expect(cache.readTurnState(cwd).owner?.id).toBe("primary");
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	// RECURRENCE GUARDED: #5987. The reader now prefers a session's own
	// partition and gives a writer beside a live foreign owner one of its own;
	// every released shape must still resolve each owner to its own worklist.
	it.each([
		["v1-owner.json", "owner-session", undefined, ["owned.ts"]],
		["v2.json", "secondary-a", "secondary-a", ["secondary.ts"]],
		["v3-foreign-partition.json", "pi-beside", "pi-beside", ["mine.ts"]],
	] as const)(
		"resolves the owner's own worklist in %s",
		(name, owner, partition, files) => {
			const parsed = JSON.parse(
				fs.readFileSync(path.join(fixtures, name), "utf8"),
			);
			const cwd = fs.mkdtempSync(
				path.join(os.tmpdir(), "pi-lens-turn-state-fixture-5987-"),
			);
			try {
				const dataDir = fixtureDataDir(cwd);
				fs.mkdirSync(dataDir, { recursive: true });
				fs.writeFileSync(
					path.join(dataDir, "turn-state.json"),
					JSON.stringify(parsed),
				);
				const cache = new CacheManager(false);
				const id = cache.selectTurnStateWorklist(cwd, {
					kind: "pi",
					id: owner,
				}).partition;
				expect(id).toBe(partition);
				expect(Object.keys(cache.readTurnState(cwd, id).files)).toEqual(files);
				// The envelope a pre-partition reader projects is unchanged.
				expect(Object.keys(cache.readTurnState(cwd).files)).toEqual(
					Object.keys(parsed.files),
				);
			} finally {
				fs.rmSync(cwd, { recursive: true, force: true });
			}
		},
	);

	// RECURRENCE GUARDED: #5994 r4 (T-CB5yt). A pre-PR build's claim left the
	// claimant's secondary partition beside the envelope it took (this record
	// is what 9b0ce22c1 wrote). This build's writer preferred that partition,
	// while the holder's turn end selects the envelope, so the holder's next
	// edit was never covered.
	it("writes a holder's edit to the envelope its turn end selects", () => {
		const parsed = JSON.parse(
			fs.readFileSync(path.join(fixtures, "v2-claimed-secondary.json"), "utf8"),
		);
		const cwd = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-turn-state-fixture-5994-"),
		);
		try {
			const dataDir = fixtureDataDir(cwd);
			fs.mkdirSync(dataDir, { recursive: true });
			fs.writeFileSync(
				path.join(dataDir, "turn-state.json"),
				JSON.stringify(parsed),
			);
			const edited = path.join(cwd, "src", "new.ts");
			fs.mkdirSync(path.dirname(edited), { recursive: true });
			fs.writeFileSync(edited, "export const x = 1;\n");
			const cache = new CacheManager(false);
			cache.addModifiedRange(
				edited,
				{ start: 1, end: 1 },
				false,
				cwd,
				"pi-s",
				"pi",
			);
			const selection = cache.selectTurnStateWorklist(cwd, {
				kind: "pi",
				id: "pi-s",
			});
			expect(Object.keys(selection.worklist.files).sort()).toEqual([
				"src/new.ts",
				"src/primary.ts",
			]);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});
});
