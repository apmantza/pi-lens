import { truncateForLedger } from "../../clients/ledger-bounds.js";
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
	faultDetail,
	parseOwnJsonText,
	parseProjectJsonBytes,
	readJsonCache,
	readJsonCacheAsync,
	readOwnJson,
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
			[a, b].map((p) => truncateForLedger(p)).sort(),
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

describe("readOwnJson, the read of a file pi-lens writes itself (#1741)", () => {
	// Recurrence (#5983, #5996): own stores read every failure as "no record",
	// so a broken store was overwritten and its marks lost with no row; eight
	// private readers each re-derived "missing or broken" differently.
	const objectOnly = (parsed: unknown): { n: number } | undefined =>
		typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as { n: number })
			: undefined;
	const CONSEQUENCE = "the probe store reads as empty";

	function ownRows(): Array<{ subject: string; reason: string }> {
		return (
			getDegradationSummary().find(
				(entry) => entry.kind === "own-store-unreadable",
			)?.latestReasons ?? []
		);
	}

	const canChmod = process.platform !== "win32" && process.getuid?.() !== 0;

	// One table: the bytes on disk, the kind the read answers, and whether the
	// read leaves a row (every kind but ok and missing does).
	it.each([
		["absent", "missing", undefined, false],
		["zero bytes", "missing", Buffer.alloc(0), false],
		["blank", "missing", Buffer.from(" \n\t"), false],
		["valid", "ok", Buffer.from('{"n":1}'), false],
		["valid with a UTF-8 BOM", "ok", Buffer.from(BOM + '{"n":1}'), false],
		["truncated", "unparseable", Buffer.from('{"n":'), true],
		["a trailing comma", "unparseable", Buffer.from('{"n":1,}'), true],
		["a top-level array", "wrong-shape", Buffer.from("[1]"), true],
		["a top-level null", "wrong-shape", Buffer.from("null"), true],
		["UTF-16LE", "unreadable", utf16le('{"n":1}', true), true],
	] as const)("answers %s as %s", (_label, kind, bytes, recorded) => {
		const file = path.join(tmpDir, "store.json");
		if (bytes !== undefined) fs.writeFileSync(file, bytes);
		const read = readOwnJson(file, objectOnly, CONSEQUENCE);
		expect(read.kind).toBe(kind);
		if (read.kind === "ok") expect(read.value).toEqual({ n: 1 });
		expect(ownRows()).toHaveLength(recorded ? 1 : 0);
		if (recorded) {
			expect(ownRows()[0]?.subject).toBe(truncateForLedger(file));
			expect(ownRows()[0]?.reason.split(" ")[0]).toBe(kind);
			expect(ownRows()[0]?.reason).toContain(CONSEQUENCE);
		}
	});

	it("answers a directory in the file's place as unreadable, naming the errno", () => {
		const read = readOwnJson(tmpDir, objectOnly, CONSEQUENCE);
		expect(read.kind).toBe("unreadable");
		expect(ownRows()[0]?.reason).toMatch(/^unreadable \(EISDIR\)/);
	});

	it.skipIf(!canChmod)("answers mode 000 as unreadable (EACCES)", () => {
		const file = writeFile("locked.json", '{"n":1}');
		fs.chmodSync(file, 0o000);
		try {
			expect(readOwnJson(file, objectOnly, CONSEQUENCE).kind).toBe(
				"unreadable",
			);
			expect(ownRows()[0]?.reason).toMatch(/^unreadable \(EACCES\)/);
		} finally {
			fs.chmodSync(file, 0o644);
		}
	});

	it("answers a throwing validate as wrong-shape and keeps its error", () => {
		const file = writeFile("shape.json", '{"n":"x"}');
		const read = readOwnJson(
			file,
			() => {
				throw new RangeError("n is not a number");
			},
			CONSEQUENCE,
		);
		expect(read).toMatchObject({ kind: "wrong-shape" });
		expect((read as { cause: unknown }).cause).toBeInstanceOf(RangeError);
		expect(ownRows()[0]?.reason).toMatch(/^wrong-shape \(RangeError\)/);
	});

	// Observability: one row per file per session, however many reads, and a
	// session reset re-arms it.
	it("records each broken file once per session", () => {
		const a = writeFile("a.json", "{");
		const b = writeFile("b.json", "[]");
		for (let i = 0; i < 3; i += 1) {
			readOwnJson(a, objectOnly, CONSEQUENCE);
			readOwnJson(b, objectOnly, CONSEQUENCE);
		}
		expect(
			ownRows()
				.map((row) => row.subject)
				.sort(),
		).toEqual([a, b].map((p) => truncateForLedger(p)).sort());
		resetDegradationLedger();
		readOwnJson(a, objectOnly, CONSEQUENCE);
		expect(ownRows().map((row) => row.subject)).toEqual([truncateForLedger(a)]);
	});
});

describe("parseOwnJsonText, the locked-skip re-read of decoded text", () => {
	it("returns a fresh value for accepted deep text and refuses a rejecting validate", () => {
		let deep = "{}";
		for (let i = 0; i < 2000; i += 1) deep = `{"x":${deep}}`;
		const validate = (parsed: unknown): { n: number } | undefined =>
			typeof parsed === "object" &&
			parsed !== null &&
			typeof (parsed as { n?: unknown }).n === "number"
				? { n: (parsed as { n: number }).n }
				: undefined;
		const first = parseOwnJsonText('{"n":1}', validate);
		const second = parseOwnJsonText('{"n":1}', validate);
		expect(first).toEqual({ n: 1 });
		expect(second).not.toBe(first);
		expect(
			parseOwnJsonText(deep, (parsed) => parsed as { x?: unknown }),
		).toMatchObject({ x: expect.any(Object) });
		expect(() => parseOwnJsonText('{"n":1}', () => undefined)).toThrow(
			TypeError,
		);
	});
});

/**
 * #6389: `faultDetail` spelled its own class-name fallback, so a thrown string
 * came out as "error" here while the same value came out as "unknown error"
 * everywhere else.
 */
describe("faultDetail class-name fallback (#6389)", () => {
	it("names the shared fallback for a thrown string", () => {
		expect(faultDetail("boom")).toBe("unknown error");
	});

	it("still names the error's class", () => {
		expect(faultDetail(new TypeError("boom"))).toBe("TypeError");
		expect(faultDetail(new SyntaxError("boom"))).toBe("SyntaxError");
	});
});
