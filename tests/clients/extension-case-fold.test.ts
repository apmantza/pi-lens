/**
 * Source-file extension lookups answer the same for `A.PY` as for `a.py`.
 *
 * Recurrence this file prevents: the registry seam (`detectFileKind`,
 * `isJstsFactFile`) reads an extension case-folded, so `A.TS` is TypeScript
 * everywhere. Nine lookups beside it compared the raw `path.extname` or an
 * un-flagged `/\.(py|go)$/` against a lowercase table, so `A.PY` was Python
 * to the per-edit pipeline and a non-source file to the project scan, the
 * startup count, the jscpd gate and the test-runner pairing. Measured on
 * master 5fef67182 through the built callers: the startup count read A.TS as
 * 1 file and A.PY as 0, and the project scan raised mutable-default-arg on
 * low.py and nothing on UP.PY.
 *
 * Every cell enters through the production caller the lookup serves and
 * compares an upper-case spelling with its lower-case twin. The registered
 * fact rules are covered by the case-fold cell of
 * `tests/config/language-alias-constancy.test.ts`, the project scan by
 * `tests/clients/project-diagnostics/scanner-consumerless-skip.test.ts` (the
 * file that already holds the real-git admission), and the directory walk of
 * `lsp_diagnostics` by `tests/tools/lsp-diagnostics-extension-case.test.ts`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { JscpdClient } from "../../clients/jscpd-client.js";
import { countSourceFilesWithinLimit } from "../../clients/startup-scan.js";
import { TestRunnerClient } from "../../clients/test-runner-client.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

let env: { tmpDir: string; cleanup: () => void };

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-ext-case-");
});

afterEach(() => {
	vi.unstubAllEnvs();
	env.cleanup();
});

describe("an upper-case source extension is the same language as its lower-case twin", () => {
	it("counts upper-case source extensions in the startup scan", () => {
		for (const [lower, upper] of [
			["a.py", "A.PY"],
			["a.go", "A.GO"],
			["a.rs", "A.RS"],
			["a.rb", "A.RB"],
		]) {
			createTempFile(env.tmpDir, `src/${lower}`, "x\n");
			const lowerCount = countSourceFilesWithinLimit(env.tmpDir, 10);
			fs.rmSync(path.join(env.tmpDir, "src", lower));
			createTempFile(env.tmpDir, `src/${upper}`, "x\n");
			expect(countSourceFilesWithinLimit(env.tmpDir, 10), upper).toBe(
				lowerCount,
			);
			expect(lowerCount, lower).toBe(1);
			fs.rmSync(path.join(env.tmpDir, "src", upper));
		}
	});

	it("sees upper-case source extensions at the jscpd gate", () => {
		const client = new JscpdClient(false) as unknown as {
			hasSourceFilesRecursive: (dir: string) => boolean;
		};
		for (const name of ["A.PY", "A.GO", "A.JAVA", "A.HPP"]) {
			createTempFile(env.tmpDir, `src/${name}`, "x\n");
			expect(client.hasSourceFilesRecursive(env.tmpDir), name).toBe(true);
			fs.rmSync(path.join(env.tmpDir, "src", name));
		}
	});

	it("keeps upper-case files in the jscpd re-scan worklist", () => {
		const cache = new CacheManager(false);
		for (const name of ["a.py", "B.PY", "c.GO", "notes.XYZ"]) {
			cache.addModifiedRange(
				path.join(env.tmpDir, name),
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				"s1",
			);
		}
		expect(
			cache
				.getFilesForJscpd(env.tmpDir, "s1")
				.map((file) => path.basename(file))
				.sort(),
		).toEqual(["B.PY", "a.py", "c.GO"]);
	});

	it("pairs Foo.TS with Foo.test.ts", () => {
		createTempFile(
			env.tmpDir,
			"package.json",
			'{"devDependencies":{"vitest":"1"}}',
		);
		createTempFile(env.tmpDir, "vitest.config.ts", "export default {};\n");
		createTempFile(env.tmpDir, "src/foo.ts", "export const a = 1;\n");
		createTempFile(env.tmpDir, "src/Foo.TS", "export const a = 1;\n");
		createTempFile(env.tmpDir, "tests/foo.test.ts", "x\n");
		createTempFile(env.tmpDir, "tests/Foo.test.ts", "x\n");
		const client = new TestRunnerClient();

		const lower = client.findTestFile(
			path.join(env.tmpDir, "src", "foo.ts"),
			env.tmpDir,
		);
		const upper = client.findTestFile(
			path.join(env.tmpDir, "src", "Foo.TS"),
			env.tmpDir,
		);

		expect(lower && path.basename(lower.testFile)).toBe("foo.test.ts");
		expect(upper && path.basename(upper.testFile)).toBe("Foo.test.ts");
	});

	it("selects the PATH pytest for A.PY", () => {
		const binDir = path.join(env.tmpDir, "bin");
		const stub = process.platform === "win32" ? "pytest.cmd" : "pytest";
		createTempFile(
			binDir,
			stub,
			process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n",
		);
		fs.chmodSync(path.join(binDir, stub), 0o755);
		vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
		const project = path.join(env.tmpDir, "proj");
		createTempFile(project, "a.py", "x = 1\n");
		createTempFile(project, "A.PY", "x = 1\n");

		const lower = new TestRunnerClient().detectRunner(
			project,
			path.join(project, "a.py"),
		);
		const upper = new TestRunnerClient().detectRunner(
			project,
			path.join(project, "A.PY"),
		);

		expect(lower?.runner).toBe("pytest");
		expect(upper?.runner).toBe("pytest");
	});

	it("selects PATH pytest for .pyi and not for .rake or .dart (#6384)", () => {
		const binDir = path.join(env.tmpDir, "bin");
		const stub = process.platform === "win32" ? "pytest.cmd" : "pytest";
		createTempFile(
			binDir,
			stub,
			process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n",
		);
		fs.chmodSync(path.join(binDir, stub), 0o755);
		vi.stubEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
		const project = path.join(env.tmpDir, "proj6384");
		for (const name of ["a.pyi", "b.rake", "c.dart"]) {
			createTempFile(project, name, "x\n");
		}
		const client = new TestRunnerClient();
		expect(
			client.detectRunner(project, path.join(project, "a.pyi"))?.runner,
		).toBe("pytest");
		expect(
			client.detectRunner(project, path.join(project, "b.rake")),
		).toBeNull();
		expect(
			client.detectRunner(project, path.join(project, "c.dart")),
		).toBeNull();
	});

	it("jscpd walk and re-scan agree on .pyi, .rake, .dart and non-program names (#6384)", () => {
		const walker = new JscpdClient(false) as unknown as {
			hasSourceFilesRecursive: (dir: string) => boolean;
		};
		const cache = new CacheManager(false);
		for (const [name, expected] of [
			["a.pyi", true],
			["b.rake", true],
			["c.dart", true],
			["d.json", false],
			["e.md", false],
			["f.css", false],
			["g.vue", false],
			["Makefile", false],
			["Dockerfile", false],
		] as const) {
			const dir = path.join(env.tmpDir, `walk-${name}`);
			createTempFile(dir, name, "x\n");
			expect(walker.hasSourceFilesRecursive(dir), `walk ${name}`).toBe(
				expected,
			);
			cache.addModifiedRange(
				path.join(dir, name),
				{ start: 1, end: 1 },
				false,
				env.tmpDir,
				`session-${name}`,
			);
			const rescanned = cache
				.getFilesForJscpd(env.tmpDir, `session-${name}`)
				.some((f) => path.basename(f) === name);
			expect(rescanned, `re-scan ${name}`).toBe(expected);
		}
	});

	// Recurrence: CodeRabbit on #5868 (PRRT_kwDORt8rec6988LZ). Rust keeps its
	// inline tests in the source, so the same-directory candidate probed the
	// pattern's `.rs` spelling: `lib.RS` looked for `lib.rs`, found nothing
	// alone, and returned the lower-case twin when one sat beside it.
	it("finds an upper-case Rust source as its own inline test", () => {
		createTempFile(env.tmpDir, "src/lib.RS", "fn main() {}\n");
		const found = new TestRunnerClient().findTestFile(
			path.join(env.tmpDir, "src", "lib.RS"),
			env.tmpDir,
			"cargo",
		);
		expect(found && path.basename(found.testFile)).toBe("lib.RS");
	});

	it("does not pick the lower-case Rust twin of an upper-case source", () => {
		createTempFile(env.tmpDir, "src/lib.RS", "fn main() {}\n");
		createTempFile(env.tmpDir, "src/lib.rs", "fn main() {}\n");
		const found = new TestRunnerClient().findTestFile(
			path.join(env.tmpDir, "src", "lib.RS"),
			env.tmpDir,
			"cargo",
		);
		expect(found && path.basename(found.testFile)).toBe("lib.RS");
	});
});
