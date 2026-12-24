import { readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { errorClassName } from "../../clients/error-class.js";

/**
 * The ONE implementation of "an error's class name, never its message"
 * (#2451). `clients/config-warn.ts`'s `normalizeParseErrorReason({ classOnly:
 * true })`, `clients/config-core/normalize.ts`, `clients/config-core/resolve.ts`,
 * and `clients/lens-config.ts` all call this leaf instead of inlining their
 * own copy of `error instanceof Error ? error.name : "unknown error"`.
 */
describe("errorClassName (#2451)", () => {
	it("returns the constructor name for an Error instance", () => {
		expect(errorClassName(new TypeError("boom"))).toBe("TypeError");
		expect(errorClassName(new RangeError("boom"))).toBe("RangeError");
		expect(errorClassName(new Error("boom"))).toBe("Error");
	});

	it("falls back to a fixed string for anything that is not an Error instance", () => {
		expect(errorClassName("boom")).toBe("unknown error");
		expect(errorClassName(undefined)).toBe("unknown error");
		expect(errorClassName(null)).toBe("unknown error");
		expect(errorClassName({ name: "SyntaxError", message: "boom" })).toBe(
			"unknown error",
		);
	});

	it("never returns the message, even when the message could quote content", () => {
		const TOKEN = `ghp_${"C".repeat(36)}`;
		const error = new TypeError(`unexpected value ${TOKEN}`);
		const name = errorClassName(error);
		expect(name).toBe("TypeError");
		expect(name).not.toContain(TOKEN);
		expect(name).not.toContain("ghp_");
	});
});

/**
 * #6389: the fallback above is only worth having if nothing spells it out
 * again. Two call sites had drifted from it — `clients/runtime-tool-result.ts`
 * recorded `typeof err` as a thrown value's class, and
 * `clients/json-cache-read.ts`'s `faultDetail` returned a bare "error" — so the
 * same throw read as `string` in one place and `unknown error` in another.
 * This refuses a new copy.
 */
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
// Every source root that ships runtime code, so a copy cannot hide outside
// `clients/`.
const SOURCE_ROOTS = ["clients", "tools", "scripts", "mcp"];
// The owner: the one file allowed to spell the fallback out.
const OWNER = path.join("clients", "error-class.ts");
// A hand-rolled class-name fallback reads a thrown value's class by hand: the
// true arm ends at `.name`, or the false arm is a bare `typeof x` (which names
// the value's TYPE, not its class, so a thrown string reads as "string" here
// and "unknown error" everywhere else). Message fallbacks stay allowed.
const CLASS_NAME_ARMS = [
	/instanceof\s+Error\s*\?\s*[A-Za-z_$][\w$.]*\.name\s*:/,
	/instanceof\s+Error\s*\?[^;]*?:\s*typeof\s+[A-Za-z_$][\w$]*\s*[;,)}\]]/,
];
const INSTANCEOF_ERROR = /instanceof\s+Error\b/;
const INSTANCEOF_TERNARY = /instanceof\s+Error\s*\?/;
// A ternary may be wrapped, so each hit is read from the line and the two
// below it. That is also the fail-closed edge: a `?` whose `:` does not
// appear inside the window cannot be read, so it counts as a hit.
const WINDOW = 3;

/** Every offending `file:line: text` in the given sources, owner excluded. */
function scanFallbacks(sources: { file: string; text: string }[]): string[] {
	const offenders: string[] = [];
	for (const { file, text } of sources) {
		if (file === OWNER) continue;
		const lines = text.split("\n");
		for (const [index, line] of lines.entries()) {
			if (!INSTANCEOF_ERROR.test(line)) continue;
			const window = lines.slice(index, index + WINDOW).join(" ");
			if (!INSTANCEOF_TERNARY.test(window)) continue;
			const arms = window.split(INSTANCEOF_TERNARY)[1] ?? "";
			if (
				CLASS_NAME_ARMS.some((arm) => arm.test(window)) ||
				!arms.includes(":")
			) {
				offenders.push(`${file}:${index + 1}: ${line.trim()}`);
			}
		}
	}
	return offenders;
}

function sourceFiles(dir: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = path.join(dir, entry);
		if (statSync(full).isDirectory()) {
			found.push(...sourceFiles(full));
			continue;
		}
		if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) found.push(full);
	}
	return found;
}

describe("no hand-rolled class-name fallback (#6389)", () => {
	it("recognises the shapes it refuses", () => {
		const offenders = scanFallbacks([
			{
				file: "clients/inline.ts",
				text: 'return cause instanceof Error ? cause.name : "error";',
			},
			{
				file: "clients/typeof.ts",
				text: "reason: `the delta threw ${err instanceof Error ? err.name : typeof err}`,",
			},
			{
				file: "clients/wrapped.ts",
				text: [
					"const name =",
					"  err instanceof Error",
					"    ? err.name",
					'    : "unknown error";',
				].join("\n"),
			},
			{
				// The bare-`typeof` arm names the value's type on its own, with
				// no `.name` in the true arm to catch it.
				file: "clients/bare-typeof.ts",
				text: "const kind = err instanceof Error ? describe(err) : typeof err;",
			},
			{
				file: "clients/message.ts",
				text: "const message = err instanceof Error ? err.message : String(err);",
			},
		]);
		expect(offenders.map((offender) => offender.split(":")[0])).toEqual([
			"clients/inline.ts",
			"clients/typeof.ts",
			"clients/wrapped.ts",
			"clients/bare-typeof.ts",
		]);
	});

	it("counts a ternary it cannot read as a hit", () => {
		expect(
			scanFallbacks([
				{
					file: "clients/unreadable.ts",
					text: [
						"const name = err instanceof Error ?",
						"  String(err),",
						"  other,",
					].join("\n"),
				},
			]),
		).toHaveLength(1);
	});

	it("leaves the owner alone", () => {
		expect(
			scanFallbacks([
				{
					file: OWNER,
					text: 'return error instanceof Error ? error.name : "unknown error";',
				},
			]),
		).toEqual([]);
	});

	it("finds none in the shipped source roots", () => {
		const sources = SOURCE_ROOTS.flatMap((root) =>
			sourceFiles(path.join(REPO_ROOT, root)),
		).map((file) => ({
			file: path.relative(REPO_ROOT, file),
			text: readFileSync(file, "utf8"),
		}));
		expect(sources.length).toBeGreaterThan(500);
		expect(scanFallbacks(sources)).toEqual([]);
	});
});
