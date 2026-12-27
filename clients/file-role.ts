/**
 * File Role Classification for pi-lens
 *
 * Classifies files by their structural role in the project so runners
 * can skip checks that don't apply (e.g. no complexity checks on generated
 * files, no logic-density checks on re-export barrels).
 */

import { dirname, win32 } from "node:path";
import {
	classificationForAttributeProbe,
	isGeneratedOrArtifact,
	probeGeneratedOrArtifactDetailed,
	resolvePendingAttributes,
} from "./generated-artifacts.js";
import {
	createGitAttributeWalkMemo,
	type GitAttributeWalkMemo,
	type PendingGitAttributeProbe,
} from "./git-check-attr.js";
import { basenameForShape, isWindowsPath, toPosix } from "./path-utils.js";

// --- Types ---

export type FileRole =
	| "source" // Regular application source
	| "test" // Test / spec file
	| "init" // Module entry point (index.ts, __init__.py, mod.rs)
	| "re-export" // Pure re-export barrel (only export * / export { } from)
	| "generated" // Auto-generated code — do not lint
	| "config" // Build / tool configuration
	| "stub" // Type-only declaration file (.d.ts or interface-heavy)
	| "migration"; // Database migration

// --- Detection ---

const RE_EXPORT_LINE =
	/^export\s+(type\s+)?\*\s+from\s+|^export\s*\{[^}]*\}\s+from\s+/;

function isReExportBarrel(content: string): boolean {
	const lines = content
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(
			(l) =>
				l && !l.startsWith("//") && !l.startsWith("*") && !l.startsWith("/*"),
		);
	return lines.length > 0 && lines.every((l) => RE_EXPORT_LINE.test(l));
}

function isTypeStub(content: string): boolean {
	const lines = content
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(
			(l) =>
				l &&
				!l.startsWith("//") &&
				!l.startsWith("*") &&
				!l.startsWith("/*") &&
				l !== "{" &&
				l !== "}",
		);
	if (lines.length < 4) return false;
	const typeOnlyLines = lines.filter(
		(l) =>
			/^(export\s+)?(interface|type|abstract\s+class|declare\s+(class|function|const|var|let|module|namespace|enum))\s+/.test(
				l,
			) ||
			/^(import\s+type\s+|import\s+\{)/.test(l) ||
			/^export\s+type\s+\{/.test(l),
	);
	return typeOnlyLines.length / lines.length >= 0.75;
}

// Shared filename predicate (#2928). The parity test iterates the runner's
// discovery table; additional conventions are pinned in file-role.test.ts.
// Keep the case-preserved basename for CamelCase suffixes (contest.java is source).
function testFileNameMatches(rawBase: string, base: string): boolean {
	return (
		base.includes(".test.") ||
		base.includes(".spec.") ||
		base.includes("_test.") ||
		base.includes("_spec.") ||
		base.startsWith("test_") ||
		base.startsWith("spec_") ||
		/(Test|Tests|TestCase)\.(java|kt|kts|cs|fs|php)$/.test(rawBase)
	);
}

/** Filename-only classification for consumers with their own directory policy. */
export function isTestFileName(filePath: string): boolean {
	const rawBase = basenameForShape(filePath);
	return testFileNameMatches(rawBase, rawBase.toLowerCase());
}

interface FileRoleShape {
	rawBase: string;
	base: string;
	dir: string;
}

function fileRoleShape(filePath: string): FileRoleShape {
	const windowsShaped = isWindowsPath(filePath);
	const rawBase = basenameForShape(filePath);
	return {
		rawBase,
		base: rawBase.toLowerCase(),
		dir: toPosix(
			windowsShaped ? win32.dirname(filePath) : dirname(filePath),
		).toLowerCase(),
	};
}

function shapeIsTest(shape: FileRoleShape): boolean {
	// #2928: dirname has no trailing slash; match direct __tests__ children too.
	return (
		testFileNameMatches(shape.rawBase, shape.base) ||
		/(^|[\\/])__tests__([\\/]|$)/.test(shape.dir) ||
		shape.dir.includes("/test/") ||
		shape.dir.includes("/tests/") ||
		shape.dir.includes("/spec/") ||
		shape.dir.includes("/specs/") ||
		/[/_-]tests?\/?$/.test(shape.dir) ||
		/[/_-]specs?\/?$/.test(shape.dir)
	);
}

/**
 * True when the path's name or directory classifies as the `"test"` role.
 * Callers that only gate on `"test"` use this instead of `detectFileRole`:
 * the test branch runs before the generated-attribute probe, so the probe
 * cannot change the answer and only pays filesystem/git work for nothing.
 */
export function isTestRolePath(filePath: string): boolean {
	return shapeIsTest(fileRoleShape(filePath));
}

/**
 * The role value a test-file gate reads: `"test"` for a test-shaped path, else
 * `"source"`. Keeps the producer free of literal role strings when it only
 * needs that gate's answer.
 */
export function testGateRole(filePath: string): FileRole {
	return shapeIsTest(fileRoleShape(filePath)) ? "test" : "source";
}

function nonGeneratedRole(shape: FileRoleShape, content?: string): FileRole {
	const { base, dir } = shape;
	// --- Migrations ---
	// `dir` is already separator-folded above, so the pattern works on Windows too
	if (
		dir.includes("/migrations/") ||
		dir.includes("/migration/") ||
		/\/\d{4,}_[a-z]/.test(dir + "/" + base)
	)
		return "migration";

	// --- Config ---
	if (
		base.endsWith(".config.ts") ||
		base.endsWith(".config.js") ||
		base.endsWith(".config.mjs") ||
		base.endsWith(".config.cjs") ||
		base === "vite.config.ts" ||
		base === "jest.config.ts" ||
		base === "jest.config.js" ||
		base === "webpack.config.js" ||
		base === "rollup.config.js" ||
		base === "tailwind.config.js" ||
		base === "tailwind.config.ts" ||
		base === "next.config.js" ||
		base === "next.config.mjs"
	)
		return "config";

	// --- Type stubs ---
	if (base.endsWith(".d.ts")) return "stub";
	if (content && isTypeStub(content)) return "stub";

	// --- Init / barrel ---
	const isIndexFile =
		base === "index.ts" ||
		base === "index.tsx" ||
		base === "index.js" ||
		base === "index.mjs" ||
		base === "index.cjs" ||
		base === "index.jsx" ||
		base === "__init__.py" ||
		base === "mod.rs";

	if (isIndexFile) {
		if (content && isReExportBarrel(content)) return "re-export";
		return "init";
	}

	return "source";
}

/**
 * Classify the structural role of a file. Pass `content` for higher
 * accuracy (enables generated-code detection, barrel detection, etc.).
 *
 * `detectFileRole` is platform-native by design — normal same-OS paths
 * (POSIX on Linux, win32 on Windows) go through the module-default
 * `basename`/`dirname`, unchanged from before. But a WINDOWS-SHAPED path
 * (drive letter or UNC prefix, per `isWindowsPath`) is parsed with
 * `path.win32.basename`/`dirname` regardless of the running OS (refs #1152,
 * the #1150 class): on Linux the module-default `dirname` finds no `/` in a
 * `C:\...` path, collapses to `"."`, and the dir-based branches below
 * (`/tests/`, `/spec/`, …) silently misclassify. On win32 this branch is a
 * no-op — `win32.basename`/`dirname` already equal the module default there
 * — so native Windows classification is unchanged.
 */
export function detectFileRole(
	filePath: string,
	content?: string,
	memo?: GitAttributeWalkMemo,
): FileRole {
	const shape = fileRoleShape(filePath);

	// --- Test ---
	if (shapeIsTest(shape)) return "test";

	// --- Generated/artifact markers (path/name/header-based) ---
	if (
		isGeneratedOrArtifact(
			filePath,
			{ content, includeDeclarations: false },
			memo,
		)
	) {
		return "generated";
	}

	return nonGeneratedRole(shape, content);
}

/**
 * Batch twin of {@link detectFileRole} for path-only loops. One folder memo
 * covers the ancestor attribute-file walk and one existing pending-attribute
 * batch asks git once per repository, so a loop over many files pays neither
 * per file. It takes no content because the loop shape that needs batching has
 * none; callers with content use `detectFileRole`.
 */
export function detectFileRolesBatch(filePaths: readonly string[]): FileRole[] {
	const memo = createGitAttributeWalkMemo();
	const options = { includeDeclarations: false };
	const pending: PendingGitAttributeProbe[] = [];
	const entries = filePaths.map((filePath) => {
		const shape = fileRoleShape(filePath);
		if (shapeIsTest(shape)) {
			return { kind: "role" as const, role: "test" as FileRole };
		}
		const probe = probeGeneratedOrArtifactDetailed(filePath, options, memo);
		if ("classification" in probe) {
			return {
				kind: "role" as const,
				role:
					probe.classification.verdict === "generated"
						? ("generated" as FileRole)
						: nonGeneratedRole(shape),
			};
		}
		pending.push(probe.pending);
		return { kind: "pending" as const, probe: probe.pending, shape };
	});
	const answers =
		pending.length > 0
			? resolvePendingAttributes(pending)
			: new Map<string, string>();
	return entries.map((entry) => {
		if (entry.kind === "role") return entry.role;
		const classification = classificationForAttributeProbe(
			entry.probe,
			options,
			answers,
		);
		return classification.verdict === "generated"
			? "generated"
			: nonGeneratedRole(entry.shape);
	});
}
