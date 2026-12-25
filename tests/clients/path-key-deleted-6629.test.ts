/**
 * #6629: on Windows one file had two keys, its on-disk spelling while it
 * existed and a lowercased name once it was gone, so every record held for a
 * deleted `Dep.ts` was missed and its open document was never closed. The seam
 * now answers a missing name with the spelling it last resolved.
 *
 * Each cell uses its own names: the spellings last as long as the process.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { _setServersForFileForTests } from "../../clients/lsp/config.js";
import { LSPService } from "../../clients/lsp/index.js";
import { goneUnder } from "../../clients/lsp/missing-modules.js";
import { workspaceFileCreatedAtFor } from "../../clients/lsp/workspace-diagnostics-session.js";
import { deletedMapKey, normalizeMapKey } from "../../clients/path-utils.js";
import { useFakeWindowsDisk } from "../support/fake-windows-disk.js";
import { simSpawn } from "../support/sim-lsp-server.js";
import { setupTestEnvironment } from "./test-utils.js";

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

	it("keys a path that resolves to another name by its target", () => {
		disk = useFakeWindowsDisk(["C:\\p\\seven\\target.ts"]);
		disk.link("C:\\p\\seven\\link.ts", "C:\\p\\seven\\target.ts");
		expect(deletedMapKey("C:\\p\\seven\\link.ts")).toBe("C:/p/seven/target.ts");
	});

	// Off Windows two names that differ in case are two files.
	it.skipIf(process.platform !== "linux")(
		"keys a link that differs from its target in case only by the target",
		() => {
			const env = setupTestEnvironment("pi-lens-6629-");
			try {
				const target = path.join(env.tmpDir, "dep.ts");
				const link = path.join(env.tmpDir, "Dep.ts");
				fs.writeFileSync(target, "");
				fs.symlinkSync(target, link);
				expect(deletedMapKey(link)).toBe(normalizeMapKey(target));
			} finally {
				env.cleanup();
			}
		},
	);
});

// #6630 review F1: a deleted file's key carried an older spelling of its
// folder than the folder's own key, so it read as outside its root.
describe("a deleted file's key sits under its folder's key (#6629)", () => {
	let service: LSPService | undefined;
	let server: ReturnType<typeof simSpawn> | undefined;
	afterEach(async () => {
		await service?.shutdown();
		server?.dispose();
		_setServersForFileForTests(undefined);
	});

	/** Whether deleting `Foo.ts` refuses the stored answers of its root. */
	const refuses = async (
		base: string,
		change: (fake: ReturnType<typeof useFakeWindowsDisk>) => void,
	): Promise<boolean> => {
		const file = `${base}\\Foo.ts`;
		disk = useFakeWindowsDisk([file]);
		const key = normalizeMapKey(file);
		const root = normalizeMapKey(base);
		server = simSpawn(() => {});
		const definition = {
			id: "fake",
			name: "fake",
			extensions: [".ts"],
			idleEviction: "resident" as const,
			root: async () => root,
			spawn: server.spawn,
		};
		_setServersForFileForTests(() => [definition as never]);
		service = new LSPService();
		await service.touchFile(file, "", {
			diagnostics: "none",
			clientScope: "primary",
			source: "dispatch",
		});
		change(disk);
		const since = Date.now() - 1;
		service.sendDeletedFiles([key]);
		return (
			workspaceFileCreatedAtFor(
				() => true,
				// The client keeps the native spelling of its root.
				(r) => r.replaceAll("\\", "/").toLowerCase() === root.toLowerCase(),
			) > since
		);
	};

	it("refuses when the folder came back in another casing", async () => {
		expect(
			await refuses("C:\\p\\rec\\App", (fake) => {
				fake.drop("C:\\p\\rec\\App");
				fake.add("C:\\p\\rec\\app\\Other.ts");
			}),
		).toBe(true);
	});

	it("refuses when the folder's row was evicted and the folder is gone", async () => {
		expect(
			await refuses("C:\\p\\evi\\App", (fake) => {
				// Past the bound, while the file's own row stays recent.
				for (let i = 0; i < 17_000; i++) {
					const other = `C:\\p\\fill\\F${i}.ts`;
					fake.add(other);
					normalizeMapKey(other);
					if (i % 100 === 0) normalizeMapKey("C:\\p\\evi\\App\\Foo.ts");
				}
				fake.drop("C:\\p\\evi\\App");
			}),
		).toBe(true);
	});

	it("finds a gone module of a recased crate folder", () => {
		disk = useFakeWindowsDisk(["C:\\p\\rs\\Crate\\live.rs"]);
		normalizeMapKey("C:\\p\\rs\\Crate\\live.rs");
		disk.drop("C:\\p\\rs\\Crate");
		disk.add("C:\\p\\rs\\crate\\main.rs");
		const gone = normalizeMapKey("C:\\p\\rs\\crate\\live.rs");
		expect(goneUnder([gone], "C:\\p\\rs\\crate")).toEqual([gone]);
	});
});
