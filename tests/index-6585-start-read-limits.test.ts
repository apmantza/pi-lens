// flake-shape: ungoverned-wait-for — the session-start warm is a fire-and-forget promise inside the loaded extension copy and exposes no awaitable, so vi.waitFor joins the record it writes.
/**
 * A session start does not read a TypeScript build cache or a configured warm
 * file past its limit (#6585).
 *
 * Recurrence: both reads were a bare `readFileSync` in the start path, so a
 * very large file of either name grew pi's process before the first prompt.
 *
 * Tier 2: the BUILT extension in a real pi `AgentSession`; the rows are read
 * from the sink the loaded copy's own writer queued.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { piSessionFixture, startPiSession } from "./support/pi-session.js";

// Literals, so the file also loads on a tree without the reader.
const PROJECT_FILE_MAX_BYTES = 8 * 1024 * 1024;
const TSBUILDINFO_MAX_BYTES = 64 * 1024 * 1024;

const fixture = piSessionFixture();

it("leaves an oversized build cache and warm file unread, with one record each", async () => {
	const proj = path.join(fixture.root, "start-reads", "proj");
	fs.mkdirSync(proj, { recursive: true });
	const at = (name: string) => path.join(proj, name);
	fs.writeFileSync(at(".pi-lens.json"), '{"lsp":{"warmFiles":["big.ts"]}}');
	// The control: a cache that names a deleted root is still removed, also at a
	// size only the build cache's own limit admits.
	fs.writeFileSync(
		at("stale.tsbuildinfo"),
		'{"root":["./gone.ts"]}'.padEnd(PROJECT_FILE_MAX_BYTES + 1),
	);
	const oversized = [
		["big.tsbuildinfo", TSBUILDINFO_MAX_BYTES],
		["big.ts", PROJECT_FILE_MAX_BYTES],
	] as const;
	for (const [name, limit] of oversized) {
		fs.writeFileSync(at(name), "");
		fs.truncateSync(at(name), limit + 1);
	}

	const handle = await startPiSession({
		root: fixture.root,
		cwd: proj,
		flags: new Map<string, boolean>([["no-lsp", false]]),
		responses: [],
	});
	const faults = async () =>
		(await handle.latencyRows()).rows
			.map(
				(row) =>
					(row as { metadata?: { kind?: string; fault?: string } }).metadata,
			)
			.filter((metadata) => metadata?.kind === "project-file-unreadable")
			.map((metadata) => metadata?.fault);
	// The warm runs after the start and exposes nothing to await.
	await vi.waitFor(
		async () => expect(await faults()).toEqual(["too-large", "too-large"]),
		{ timeout: 15_000 },
	);
	expect(fs.existsSync(at("big.tsbuildinfo"))).toBe(true);
	expect(fs.existsSync(at("stale.tsbuildinfo"))).toBe(false);
	expect(handle.errors).toEqual([]);
}, 45_000);
