/**
 * The last segment of a path is read by the path's own shape, at one seam
 * (`basenameForShape`, clients/path-utils.ts; AGENTS.md shape 2).
 *
 * Recurrence this guards: `detectFileKind` and `getLanguageId` read the last
 * segment with the host-default `basename`, so on POSIX
 * `C:\\work\\Dockerfile` was one long name that no basename pattern matched
 * (kind `undefined`, while `C:/work/Dockerfile` answered `docker`), and
 * `language-registry.ts` split every path on a backslash, so a POSIX file named
 * `src\\Dockerfile` answered `dockerfile` there and nothing in `detectFileKind`.
 * Each case drives one member through its production caller on the same input.
 */
import { describe, expect, it } from "vitest";
import { detectFileKind } from "../../clients/file-kinds.js";
import { detectFileRole, isTestFileName } from "../../clients/file-role.js";
import {
	isDeclarationFile,
	isGeneratedOrArtifact,
} from "../../clients/generated-artifacts.js";
import {
	resolveFilenameLanguage,
	resolveLanguage,
} from "../../clients/language-registry.js";
import { getLanguageId } from "../../clients/lsp/language.js";
import { basenameForShape } from "../../clients/path-utils.js";

describe("basenameForShape (the seam)", () => {
	it.each([
		["", ""],
		["/", ""],
		["Dockerfile", "Dockerfile"],
		["src/Dockerfile", "Dockerfile"],
		["src/[id].min.js", "[id].min.js"],
		["SRC/DOCKERFILE", "DOCKERFILE"],
		["C:\\s\\Dockerfile", "Dockerfile"],
		["C:/s/Dockerfile", "Dockerfile"],
		["\\\\srv\\sh\\Makefile", "Makefile"],
		["C:foo.ts", "foo.ts"],
	])("reads %j as %j on every host", (input, expected) => {
		expect(basenameForShape(input)).toBe(expected);
	});

	// lane: Unit tests (Linux); on win32 a backslash is a separator for every
	// path, so the POSIX-name arm has no meaning there.
	it.skipIf(process.platform === "win32")(
		"keeps a backslash in a non-Windows-shaped path as a name character",
		() => {
			expect(basenameForShape("src\\Dockerfile")).toBe("src\\Dockerfile");
			expect(basenameForShape("src/a\\b.ts")).toBe("a\\b.ts");
		},
	);
});

describe("every member answers a Windows-shaped path as it answers the slash spelling", () => {
	it("detectFileKind (file-kinds.ts)", () => {
		expect(detectFileKind("C:\\s\\Dockerfile")).toBe("docker");
		expect(detectFileKind("C:\\s\\Dockerfile.dev")).toBe("docker");
		expect(detectFileKind("\\\\srv\\sh\\Makefile")).toBe(
			detectFileKind("/srv/sh/Makefile"),
		);
		expect(detectFileKind("C:\\s\\Makefile")).toBe("shell");
	});

	it("getLanguageId (lsp/language.ts)", () => {
		expect(getLanguageId("C:\\s\\Dockerfile.dev")).toBe("dockerfile");
		expect(getLanguageId("C:\\s\\Dockerfile.dev")).toBe(
			getLanguageId("C:/s/Dockerfile.dev"),
		);
	});

	it("resolveLanguage and resolveFilenameLanguage (language-registry.ts)", () => {
		expect(resolveLanguage("C:\\s\\Dockerfile")?.id).toBe("dockerfile");
		expect(resolveFilenameLanguage("C:\\s\\Dockerfile")?.id).toBe("dockerfile");
	});

	it("isGeneratedOrArtifact and isDeclarationFile (generated-artifacts.ts)", () => {
		expect(isGeneratedOrArtifact("C:\\s\\package-lock.json")).toBe(true);
		expect(isGeneratedOrArtifact("C:\\s\\x.min.js")).toBe(true);
		expect(isDeclarationFile("C:\\s\\a.d.ts")).toBe(true);
	});

	it("isTestFileName and detectFileRole (file-role.ts)", () => {
		expect(isTestFileName("C:\\s\\test_a.py")).toBe(true);
		expect(detectFileRole("C:\\s\\package-lock.json")).toBe("generated");
	});
});

// lane: Unit tests (Linux); see the seam block above.
describe.skipIf(process.platform === "win32")(
	"a backslash in a POSIX name is a name character in every member",
	() => {
		it("detectFileKind, getLanguageId and resolveLanguage agree that `src\\Dockerfile` is not a Dockerfile", () => {
			expect(detectFileKind("src\\Dockerfile")).toBeUndefined();
			expect(getLanguageId("src\\Dockerfile")).toBeUndefined();
			expect(resolveLanguage("src\\Dockerfile")).toBeUndefined();
			expect(resolveFilenameLanguage("src\\Dockerfile")).toBeUndefined();
		});

		it("generated-artifacts and file-role do not read `src\\package-lock.json` or `src\\test_a.py` as a lockfile or a test", () => {
			expect(isGeneratedOrArtifact("src\\package-lock.json")).toBe(false);
			expect(isTestFileName("src\\test_a.py")).toBe(false);
		});
	},
);

describe("edge keys keep their old answers (behaviour-preserving arms)", () => {
	it("a trailing separator names a directory in the registry, and the empty and root keys name nothing", () => {
		expect(resolveLanguage("src/Dockerfile/")).toBeUndefined();
		expect(resolveLanguage("")).toBeUndefined();
		expect(resolveLanguage("/")).toBeUndefined();
		expect(detectFileKind("/")).toBeUndefined();
		expect(detectFileKind("")).toBeUndefined();
	});

	it("bracket and glob characters stay part of the name", () => {
		expect(isGeneratedOrArtifact("src/[id].min.js")).toBe(true);
		expect(detectFileKind("src/**/Makefile")).toBe("shell");
	});

	it("uppercase is matched as before", () => {
		expect(resolveLanguage("SRC/DOCKERFILE")?.id).toBe("dockerfile");
	});
});
