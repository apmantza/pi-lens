import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as boundedRead from "../../clients/bounded-file-read.js";
import {
	CONTENT_HASH_MAX_BYTES,
	hashContentBytes,
} from "../../clients/content-stamp.js";
import {
	resetDegradationLedger,
	getDegradationSummary,
} from "../../clients/degradation-ledger.js";
import {
	loadResolverProjectFiles,
	observeResolverProjectFile,
	readResolverWorkspaceMembers,
	type ResolverInputStamp,
	resolverProjectFileSignature,
	resolverProjectFilesFingerprint,
	resolverProjectFilesFresh,
	withResolverProjectFiles,
} from "../../clients/review-graph/resolver-project-files.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

// #6726: the freshness rule of resolver inputs, driven on its owner. The two
// seams are wrapped, not replaced: a read can be counted or refused once, and a
// write can land between the stat and the end of the hash.
vi.mock("../../clients/bounded-file-read.js", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("../../clients/bounded-file-read.js")>();
	return { ...original, readBoundedFile: vi.fn(original.readBoundedFile) };
});
vi.mock("../../clients/content-stamp.js", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("../../clients/content-stamp.js")>();
	return { ...original, hashContentBytes: vi.fn(original.hashContentBytes) };
});

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
	resetDegradationLedger();
	vi.clearAllMocks();
});

function makeDir(): string {
	const env = setupTestEnvironment("pi-lens-resolver-inputs-");
	cleanups.push(env.cleanup);
	return env.tmpDir;
}

function record(...paths: string[]): Map<string, ResolverInputStamp> {
	const files = new Map<string, ResolverInputStamp>();
	withResolverProjectFiles(files, () => {
		for (const file of paths) observeResolverProjectFile(file);
	});
	return files;
}

function touch(file: string): void {
	const later = new Date(Date.now() + 5_000);
	fs.utimesSync(file, later, later);
}

const unreadableRecords = () =>
	getDegradationSummary().find(
		(group) => group.kind === "project-file-unreadable",
	);

// Windows needs a privilege to link and ignores mode bits; root reads mode 000.
const posixUser = process.platform !== "win32" && process.getuid?.() !== 0;

describe("resolver project file stamps (#6726)", () => {
	it("reads bytes once after a touch and keeps the fingerprint", () => {
		const file = createTempFile(makeDir(), "package.json", "{}\n");
		const files = record(file);
		const before = resolverProjectFilesFingerprint(files);
		touch(file);
		vi.clearAllMocks();

		expect(resolverProjectFilesFresh(files)).toBe(true);
		const copy = new Map(files);
		expect(resolverProjectFilesFresh(copy)).toBe(true);
		expect(boundedRead.readBoundedFile).toHaveBeenCalledTimes(1);
		expect(resolverProjectFilesFingerprint(copy)).toBe(before);
	});

	it("is stale when the bytes change", () => {
		const file = createTempFile(makeDir(), "package.json", "{}\n");
		const files = record(file);
		fs.writeFileSync(file, "[]\n");
		touch(file);

		expect(resolverProjectFilesFresh(files)).toBe(false);
	});

	it("notices a write that lands while the file is hashed", () => {
		// Recurrence: a stat taken after the read pairs old bytes with a new stat.
		const file = createTempFile(makeDir(), "package.json", "{}\n");
		const real = vi.mocked(hashContentBytes).getMockImplementation();
		vi.mocked(hashContentBytes).mockImplementationOnce((bytes) => {
			fs.writeFileSync(file, '{"name":"late"}\n');
			return real?.(bytes) ?? "";
		});
		const files = record(file);

		expect(resolverProjectFilesFresh(files)).toBe(false);
	});

	it("loads a stat-only stamp and is stale after one touch", () => {
		const file = createTempFile(makeDir(), "package.json", "{}\n");
		const files = loadResolverProjectFiles([
			[file, resolverProjectFileSignature(file)],
		]);
		expect(resolverProjectFilesFresh(files)).toBe(true);
		touch(file);

		expect(resolverProjectFilesFresh(files)).toBe(false);
	});

	it("goes by the stat for a file too large to hash", () => {
		const file = createTempFile(makeDir(), "package.json", "");
		fs.truncateSync(file, CONTENT_HASH_MAX_BYTES + 1);
		const files = record(file);
		expect(files.get(file)).toBe(resolverProjectFileSignature(file));
		expect(resolverProjectFilesFresh(files)).toBe(true);
		touch(file);

		expect(resolverProjectFilesFresh(files)).toBe(false);
		expect(unreadableRecords()).toBeUndefined();
	});

	it("asks a refused read again although the stat did not move", () => {
		// Recurrence: a passing EMFILE would otherwise stand until the next write.
		const file = createTempFile(makeDir(), "package.json", "{}\n");
		vi.mocked(boundedRead.readBoundedFile).mockReturnValueOnce({
			kind: "unreadable",
			error: Object.assign(new Error("too many open files"), {
				code: "EMFILE",
			}),
		});
		const files = record(file);
		expect(files.get(file)).toContain("#unavailable:EMFILE");

		expect(resolverProjectFilesFresh(files)).toBe(false);
	});

	it.runIf(posixUser)(
		"compares a link to itself by its error code and records it once",
		() => {
			// Recurrence: an unreadable input made every later build a full one.
			const file = path.join(makeDir(), "tsconfig.json");
			fs.symlinkSync("tsconfig.json", file);
			const files = record(file);

			expect(files.get(file)).toBe("unavailable:ELOOP");
			expect(resolverProjectFilesFresh(files)).toBe(true);
			expect(resolverProjectFilesFresh(files)).toBe(true);
			expect(unreadableRecords()?.count).toBe(1);

			fs.unlinkSync(file);
			fs.writeFileSync(file, "{}\n");
			expect(resolverProjectFilesFresh(files)).toBe(false);
		},
	);

	it.runIf(posixUser)(
		"compares a member folder nobody can search by its error code",
		() => {
			const root = makeDir();
			const manifest = createTempFile(
				root,
				"packages/vol/package.json",
				"{}\n",
			);
			const folder = path.dirname(manifest);
			fs.chmodSync(folder, 0o600);
			try {
				const files = record(manifest);
				expect(files.get(manifest)).toBe("unavailable:EACCES");
				expect(resolverProjectFilesFresh(files)).toBe(true);
			} finally {
				fs.chmodSync(folder, 0o700);
			}
		},
	);

	it.runIf(posixUser)(
		"compares a workspace folder it cannot reach by its error code",
		() => {
			const root = makeDir();
			createTempFile(root, "outer/packages/a/package.json", "{}\n");
			const outer = path.join(root, "outer");
			fs.chmodSync(outer, 0o600);
			try {
				const files = new Map<string, ResolverInputStamp>();
				withResolverProjectFiles(files, () =>
					readResolverWorkspaceMembers(root, path.join(outer, "packages")),
				);
				expect(resolverProjectFilesFresh(files)).toBe(true);
			} finally {
				fs.chmodSync(outer, 0o700);
			}
		},
	);

	it.runIf(posixUser)("stamps a directory without opening it", () => {
		const folder = path.join(makeDir(), "referenced");
		fs.mkdirSync(folder, 0o000);
		try {
			const files = record(folder);
			expect(files.get(folder)).toBe("directory");
			expect(unreadableRecords()).toBeUndefined();
		} finally {
			fs.chmodSync(folder, 0o700);
		}
	});

	it.runIf(posixUser)(
		"does not stamp a file it cannot read as read, and records it once",
		() => {
			const file = createTempFile(makeDir(), "package.json", "{}\n");
			fs.chmodSync(file, 0o000);
			const files = record(file);
			expect(files.get(file)).toContain("#unavailable:EACCES");
			expect(resolverProjectFilesFresh(files)).toBe(true);
			expect(unreadableRecords()?.count).toBe(1);

			fs.chmodSync(file, 0o600);
			expect(resolverProjectFilesFresh(files)).toBe(false);
		},
	);
});
