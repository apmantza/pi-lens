/**
 * The bounded project-file reader (#6585).
 *
 * Recurrence: each session-start and review-graph read of a project file used
 * its own `readFileSync`, with no file-type check and no limit, so a very large
 * file grew the process without bound and a named pipe held it. The call sites
 * are in `start-read-limits-6585.test.ts`, the FIFO rows in
 * `read-regular-file-head-fifo.test.ts`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type BoundedReadOptions,
	readBoundedFile,
	readBoundedFileAsync,
} from "../../clients/bounded-file-read.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { truncateForLedger } from "../../clients/ledger-bounds.js";
import { setupTestEnvironment } from "./test-utils.js";

let root: string;
let cleanup: () => void;

beforeEach(() => {
	const env = setupTestEnvironment("pi-lens-bounded-read-");
	root = fs.realpathSync.native(env.tmpDir);
	cleanup = env.cleanup;
	resetDegradationLedger();
});

afterEach(() => {
	resetDegradationLedger();
	cleanup();
});

function put(rel: string, content: string | Buffer): string {
	const file = path.join(root, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	return file;
}

/** The unread-file rows this test left. */
function unreadRows() {
	return getDegradationSummary()
		.filter(({ kind }) => kind === "project-file-unreadable")
		.map(({ kind, count, latestReasons }) => ({
			kind,
			count,
			subject: latestReasons[0]?.subject,
			reason: latestReasons[0]?.reason,
		}));
}

const readers = [
	[
		"sync",
		async (file: string, options?: BoundedReadOptions) =>
			readBoundedFile(file, options),
	],
	["async", readBoundedFileAsync],
] as const;

const canChmod = process.platform !== "win32" && process.getuid?.() !== 0;
// Opening a directory fails on Windows, before its type can be asked.
const DIRECTORY = process.platform === "win32" ? "unreadable" : "not-regular";

describe.each(readers)("readBoundedFile (%s)", (_form, read) => {
	it("answers a file of any size up to the limit whole, and refuses one past it", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.uint8Array({ maxLength: 40 }),
				fc.integer({ min: 0, max: 40 }),
				async (content, maxBytes) => {
					const file = put("f.bin", Buffer.from(content));
					const answer = await read(file, { maxBytes });
					if (content.length <= maxBytes) {
						expect(answer.kind).toBe("ok");
						expect(answer.text).toBe(Buffer.from(content).toString("utf8"));
					} else {
						expect(answer.kind).toBe("too-large");
						expect(answer.text).toBeUndefined();
					}
				},
			),
			{ numRuns: 60 },
		);
	});

	it("tells a missing file from one it refused, and records only the refusal, once", async () => {
		expect((await read(path.join(root, "none"))).kind).toBe("missing");
		const file = put("plain", "x");
		if (process.platform !== "win32") {
			expect((await read(path.join(file, "under"))).kind).toBe("missing");
		}
		expect(unreadRows()).toEqual([]);

		const dir = path.join(root, "dir");
		fs.mkdirSync(dir);
		expect((await read(dir)).kind).toBe(DIRECTORY);
		expect((await read(dir)).kind).toBe(DIRECTORY);
		expect(unreadRows()).toMatchObject([
			{
				kind: "project-file-unreadable",
				count: 1,
				subject: truncateForLedger(dir),
			},
		]);
	});

	it("leaves the record to a caller that keeps its own", async () => {
		const file = put("lock", "12345");
		expect((await read(file, { maxBytes: 4, ownRecord: true })).kind).toBe(
			"too-large",
		);
		expect(unreadRows()).toEqual([]);
	});

	it.skipIf(!canChmod)("answers mode 000 as unreadable", async () => {
		const file = put("locked", "x");
		fs.chmodSync(file, 0o000);
		expect((await read(file)).kind).toBe("unreadable");
		expect(unreadRows()[0]?.reason).toContain("EACCES");
	});

	it.skipIf(process.platform === "win32")(
		"follows a link to a regular file and refuses a device",
		async () => {
			put("real.json", "{}");
			fs.symlinkSync("real.json", path.join(root, "link.json"));
			expect((await read(path.join(root, "link.json"))).text).toBe("{}");
			expect((await read("/dev/null")).kind).toBe("not-regular");
		},
	);

	// Sparse: a length no buffer can hold. The size is refused before a buffer
	// is made for it, so the answer is not an allocation failure.
	it.skipIf(process.platform === "win32")(
		"refuses a reported size past the limit before it reserves memory",
		async () => {
			const file = put("huge", "");
			fs.truncateSync(file, 2 ** 42);
			expect((await read(file)).kind).toBe("too-large");
		},
	);

	// A kernel file reports size 0 and holds more, like a file that grows
	// between the size check and the read: the size alone must not bound it.
	it.skipIf(process.platform !== "linux")(
		"counts the bytes it reads, not the reported size",
		async () => {
			const file = "/proc/self/limits";
			expect(fs.statSync(file).size).toBe(0);
			const whole = fs.readFileSync(file, "utf8");
			expect((await read(file)).text).toBe(whole);
			expect((await read(file, { maxBytes: whole.length - 1 })).kind).toBe(
				"too-large",
			);
		},
	);
});
