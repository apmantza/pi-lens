/**
 * #6629: on Windows one file had two keys, its on-disk spelling while it
 * existed and a lowercased name once it was gone, so every record held for a
 * deleted `Dep.ts` was missed and its open document was never closed. The seam
 * now answers a missing name with the spelling it last resolved.
 *
 * Each cell uses its own names: the spellings last as long as the process.
 */
import { afterEach, describe, expect, it } from "vitest";
import { deletedMapKey, normalizeMapKey } from "../../clients/path-utils.js";
import { useFakeWindowsDisk } from "../support/fake-windows-disk.js";

let disk: ReturnType<typeof useFakeWindowsDisk> | undefined;
afterEach(() => {
	disk?.restore();
	disk = undefined;
});

describe("one key for a Windows file before and after its deletion (#6629)", () => {
	it.each([
		["the file", "C:\\p\\one\\Dep.ts", "C:\\p\\one\\Dep.ts"],
		["its folder", "C:\\p\\two\\Lib\\Sub\\Dep.ts", "C:\\p\\two\\Lib"],
	])("keeps it when %s is deleted", (_, file, gone) => {
		disk = useFakeWindowsDisk([file]);
		const key = normalizeMapKey(file);
		expect(key).toBe(file.replaceAll("\\", "/"));

		disk.drop(gone);

		expect(normalizeMapKey(file)).toBe(key);
		expect(normalizeMapKey(file.toLowerCase())).toBe(key);
		expect(deletedMapKey(file.toLowerCase())).toBe(key);
		// The folder itself was never asked about, and still holds the file's key.
		expect(key.startsWith(normalizeMapKey(gone))).toBe(true);
	});

	it("follows a case-only rename, also once the new name is deleted", () => {
		disk = useFakeWindowsDisk(["C:\\p\\three\\Dep.ts"]);
		normalizeMapKey("C:\\p\\three\\Dep.ts");
		disk.drop("C:\\p\\three\\Dep.ts");
		disk.add("C:\\p\\three\\dep.ts");
		const both = () =>
			["Dep.ts", "dep.ts"].map((name) =>
				normalizeMapKey(`C:\\p\\three\\${name}`),
			);

		expect(both()).toEqual(["C:/p/three/dep.ts", "C:/p/three/dep.ts"]);
		disk.drop("C:\\p\\three\\dep.ts");
		expect(both()).toEqual(["C:/p/three/dep.ts", "C:/p/three/dep.ts"]);
	});

	it("tells a delete of the old name from the file renamed over it", () => {
		disk = useFakeWindowsDisk(["C:\\p\\four\\dep.ts"]);
		expect(deletedMapKey("C:\\p\\four\\Dep.ts")).toBe("C:/p/four/Dep.ts");
		expect(deletedMapKey("C:\\p\\four\\dep.ts")).toBe("C:/p/four/dep.ts");
	});

	it("lowercases a name first asked about after its deletion", () => {
		disk = useFakeWindowsDisk(["C:\\p\\five\\Other.ts"]);
		expect(normalizeMapKey("C:\\p\\five\\Dep.ts")).toBe("C:/p/five/dep.ts");
	});

	it("takes the casing on disk when the file is written again", () => {
		disk = useFakeWindowsDisk(["C:\\p\\six\\Dep.ts"]);
		normalizeMapKey("C:\\p\\six\\Dep.ts");
		disk.drop("C:\\p\\six\\Dep.ts");
		disk.add("C:\\p\\six\\DEP.ts");
		expect(normalizeMapKey("C:\\p\\six\\Dep.ts")).toBe("C:/p/six/DEP.ts");
	});
});
