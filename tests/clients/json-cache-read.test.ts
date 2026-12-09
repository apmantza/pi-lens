import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	ProjectJsonEncodingError,
	parseProjectJsonBytes,
	readJsonCache,
	readJsonCacheAsync,
	readProjectJson,
	readProjectJsonAsync,
} from "../../clients/json-cache-read.js";
import { parseJsonc } from "../../clients/review-graph/tsconfig-paths.js";
import { installBusSinkReader } from "../support/bus-sink-reader.js";
import { removeTempDirSync } from "./test-utils.js";

const { latencyRows } = installBusSinkReader();

let tmpDir: string;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-json-cache-"));
	resetDegradationLedger();
});

afterEach(() => {
	removeTempDirSync(tmpDir);
});

function writeFile(name: string, content: string): string {
	const filePath = path.join(tmpDir, name);
	fs.writeFileSync(filePath, content);
	return filePath;
}

describe("readJsonCache", () => {
	it("returns the validated value on a valid, well-shaped cache", () => {
		const filePath = writeFile("ok.json", JSON.stringify({ version: 1, n: 1 }));
		const result = readJsonCache<{ version: number; n: number }>(
			filePath,
			(parsed) => {
				const v = parsed as { version?: unknown; n?: unknown };
				if (v?.version !== 1 || typeof v.n !== "number") return undefined;
				return { version: v.version, n: v.n };
			},
		);
		expect(result).toEqual({ version: 1, n: 1 });
	});

	it("returns undefined on corrupt JSON", () => {
		const filePath = writeFile("corrupt.json", "{ not: valid json");
		const result = readJsonCache(filePath, (parsed) => parsed);
		expect(result).toBeUndefined();
	});

	it("returns undefined when validate rejects a valid-but-wrong-shape payload", () => {
		const filePath = writeFile(
			"wrong-shape.json",
			JSON.stringify({ version: 999, n: "not-a-number" }),
		);
		const result = readJsonCache<{ version: number; n: number }>(
			filePath,
			(parsed) => {
				const v = parsed as { version?: unknown; n?: unknown };
				if (v?.version !== 1 || typeof v.n !== "number") return undefined;
				return { version: v.version, n: v.n };
			},
		);
		expect(result).toBeUndefined();
	});

	it("returns undefined when the file doesn't exist", () => {
		const filePath = path.join(tmpDir, "missing.json");
		const result = readJsonCache(filePath, (parsed) => parsed);
		expect(result).toBeUndefined();
	});

	it("invokes onError with the caught error before returning undefined", () => {
		const filePath = writeFile("corrupt2.json", "not json at all");
		const errors: unknown[] = [];
		const result = readJsonCache(
			filePath,
			(parsed) => parsed,
			(err) => errors.push(err),
		);
		expect(result).toBeUndefined();
		expect(errors).toHaveLength(1);
	});

	it("swallows an onError callback that itself throws, still returning undefined", () => {
		const filePath = path.join(tmpDir, "missing2.json");
		const result = readJsonCache(
			filePath,
			(parsed) => parsed,
			() => {
				throw new Error("onError blew up");
			},
		);
		expect(result).toBeUndefined();
	});

	it("returns undefined when validate itself throws", () => {
		const filePath = writeFile("throws-in-validate.json", JSON.stringify({}));
		const result = readJsonCache(filePath, () => {
			throw new Error("validate blew up");
		});
		expect(result).toBeUndefined();
	});
});

describe("readJsonCacheAsync", () => {
	it("returns the validated value on a valid, well-shaped cache", async () => {
		const filePath = writeFile("ok-async.json", JSON.stringify({ n: 42 }));
		const result = await readJsonCacheAsync<{ n: number }>(
			filePath,
			(parsed) => {
				const v = parsed as { n?: unknown };
				return typeof v?.n === "number" ? { n: v.n } : undefined;
			},
		);
		expect(result).toEqual({ n: 42 });
	});

	it("returns undefined on corrupt JSON", async () => {
		const filePath = writeFile("corrupt-async.json", "{ nope");
		const result = await readJsonCacheAsync(filePath, (parsed) => parsed);
		expect(result).toBeUndefined();
	});

	it("returns undefined when validate rejects a valid-but-wrong-shape payload", async () => {
		const filePath = writeFile(
			"wrong-shape-async.json",
			JSON.stringify({ n: "nope" }),
		);
		const result = await readJsonCacheAsync<{ n: number }>(
			filePath,
			(parsed) => {
				const v = parsed as { n?: unknown };
				return typeof v?.n === "number" ? { n: v.n } : undefined;
			},
		);
		expect(result).toBeUndefined();
	});

	it("returns undefined when the file doesn't exist", async () => {
		const filePath = path.join(tmpDir, "missing-async.json");
		const result = await readJsonCacheAsync(filePath, (parsed) => parsed);
		expect(result).toBeUndefined();
	});
});

const BOM = "\uFEFF";
const VALUE = { compilerOptions: { paths: { "@a/*": ["src/*"] } } };

function writeBytes(name: string, bytes: Buffer): string {
	const filePath = path.join(tmpDir, name);
	fs.writeFileSync(filePath, bytes);
	return filePath;
}

function utf16le(text: string, withBom: boolean): Buffer {
	return Buffer.concat([
		withBom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0),
		Buffer.from(text, "utf16le"),
	]);
}

function utf16be(text: string, withBom: boolean): Buffer {
	// Node has no utf16be encoder: swap the little-endian bytes.
	return Buffer.concat([
		withBom ? Buffer.from([0xfe, 0xff]) : Buffer.alloc(0),
		Buffer.from(text, "utf16le").swap16(),
	]);
}

/** The `project-json-unreadable-encoding` rows the sink saw, as their metadata. */
async function encodingRows(): Promise<Array<Record<string, unknown>>> {
	return (await latencyRows())
		.filter((row) => row.phase === "degradation_ledger")
		.map((row) => (row.metadata ?? {}) as Record<string, unknown>)
		.filter((metadata) => metadata.kind === "project-json-unreadable-encoding");
}

describe("readProjectJson (#5980)", () => {
	// Recurrence (#5980): `JSON.parse` throws on the U+FEFF Visual Studio and
	// Windows PowerShell 5.1 put at the start of a file tsc and npm accept.
	it("strips a UTF-8 BOM and parses the rest", () => {
		const file = writeBytes(
			"bom.json",
			Buffer.from(BOM + JSON.stringify(VALUE), "utf8"),
		);
		expect(readProjectJson(file)).toEqual({ kind: "ok", value: VALUE });
	});

	it("leaves a U+FEFF inside a string alone", () => {
		const file = writeBytes(
			"inner.json",
			Buffer.from(JSON.stringify({ a: BOM + "x" }), "utf8"),
		);
		expect(readProjectJson(file)).toEqual({
			kind: "ok",
			value: { a: BOM + "x" },
		});
	});

	it("hands the caller's grammar the decoded text, BOM already gone", () => {
		const file = writeBytes(
			"jsonc.json",
			Buffer.from(BOM + '// c\n{ "a": 1, }', "utf8"),
		);
		const seen: string[] = [];
		const read = readProjectJson(file, (text) => {
			seen.push(text);
			return parseJsonc<unknown>(text);
		});
		expect(read).toEqual({ kind: "ok", value: { a: 1 } });
		expect(seen).toEqual(['// c\n{ "a": 1, }']);
	});

	it.each([
		["UTF-16LE with a BOM", utf16le('{"a":1}', true), "UTF-16LE"],
		["UTF-16BE with a BOM", utf16be('{"a":1}', true), "UTF-16BE"],
		["UTF-16LE without a BOM", utf16le('{"a":1}', false), "UTF-16LE"],
		["UTF-16BE without a BOM", utf16be('{"a":1}', false), "UTF-16BE"],
	] as const)(
		"names %s as an unreadable encoding, never as a parse error or an empty value",
		async (_label, bytes, encoding) => {
			const file = writeBytes("utf16.json", bytes);
			const sync = readProjectJson(file);
			expect(sync.kind).toBe("unreadable-encoding");
			if (sync.kind !== "unreadable-encoding") return;
			expect(sync.encoding).toBe(encoding);
			expect(sync.error).toBeInstanceOf(ProjectJsonEncodingError);
			expect(sync.error.message).toContain(encoding);
			expect(sync.error.message).not.toMatch(/JSON at position|Unexpected/);
			expect(await readProjectJsonAsync(file)).toMatchObject({
				kind: "unreadable-encoding",
				encoding,
			});
		},
	);

	// Observability: one record per file per session, however many reads.
	it("records a UTF-16 file once per session, keyed by its path", async () => {
		const a = writeBytes("a.json", utf16le("{}", true));
		const b = writeBytes("b.json", utf16le("{}", true));
		for (let i = 0; i < 3; i += 1) {
			readProjectJson(a);
			await readProjectJsonAsync(a);
		}
		readProjectJson(b);
		const group = getDegradationSummary().find(
			(entry) => entry.kind === "project-json-unreadable-encoding",
		);
		expect(group?.count).toBe(2);
		expect(group?.latestReasons.map((entry) => entry.subject).sort()).toEqual(
			[a, b].sort(),
		);
		const rows = await encodingRows();
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			kind: "project-json-unreadable-encoding",
			encoding: "UTF-16LE",
		});
	});

	it("reports a file that is not there as missing, including a path under a file", async () => {
		const file = writeBytes("plain.json", Buffer.from("{}"));
		expect(readProjectJson(path.join(tmpDir, "nope.json"))).toEqual({
			kind: "missing",
		});
		expect(readProjectJson(path.join(file, "package.json"))).toEqual({
			kind: "missing",
		});
		expect(await readProjectJsonAsync(path.join(tmpDir, "nope.json"))).toEqual({
			kind: "missing",
		});
	});

	it("reports a read failure as an error with no source text", () => {
		const read = readProjectJson(tmpDir);
		expect(read.kind).toBe("error");
		expect(read).not.toHaveProperty("sourceText");
	});

	it("reports text that does not parse as an error carrying the decoded text", () => {
		const file = writeBytes("bad.json", Buffer.from(BOM + "{ nope", "utf8"));
		const read = readProjectJson(file);
		expect(read).toMatchObject({ kind: "error", sourceText: "{ nope" });
		expect((read as { error: unknown }).error).toBeInstanceOf(SyntaxError);
	});

	it("reports an empty file as an error, not as a value", () => {
		const file = writeBytes("empty.json", Buffer.alloc(0));
		expect(readProjectJson(file).kind).toBe("error");
	});

	it("parseProjectJsonBytes answers a caller that already holds the bytes", () => {
		expect(
			parseProjectJsonBytes(Buffer.from(BOM + '{"a":1}', "utf8"), "x.json"),
		).toEqual({ kind: "ok", value: { a: 1 } });
	});
});

describe("readJsonCache decodes like the project reader (#5980)", () => {
	it("reads a BOM cache file and refuses a UTF-16 one", async () => {
		const bom = writeBytes("bom-cache.json", Buffer.from(BOM + '{"n":1}'));
		const wide = writeBytes("wide-cache.json", utf16le('{"n":1}', true));
		expect(readJsonCache(bom, (parsed) => parsed)).toEqual({ n: 1 });
		expect(await readJsonCacheAsync(bom, (parsed) => parsed)).toEqual({ n: 1 });
		expect(readJsonCache(wide, (parsed) => parsed)).toBeUndefined();
		expect(await readJsonCacheAsync(wide, (parsed) => parsed)).toBeUndefined();
		expect(await encodingRows()).toHaveLength(1);
	});
});
