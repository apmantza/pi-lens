/**
 * Autofix Helper Tests
 *
 * Tests the file-modification detection and config detection helpers
 * used by the pipeline autofix phase.
 */

import { hasToolConfig } from "../../clients/tool-config-presence.js";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { detectFileChangedAfterCommand } from "../../clients/file-utils.js";
import { createTempFile, setupTestEnvironment } from "./test-utils.js";

describe("Autofix Helpers", () => {
	describe("Config Detection", () => {
		it("detects eslint config from .eslintrc.json", () => {
			const { tmpDir, cleanup } = setupTestEnvironment();
			createTempFile(tmpDir, ".eslintrc.json", '{"root": true}');

			expect(hasToolConfig("eslint", tmpDir)).toBe(true);
			cleanup();
		});

		it("detects eslint config from package.json", () => {
			const { tmpDir, cleanup } = setupTestEnvironment();
			createTempFile(
				tmpDir,
				"package.json",
				JSON.stringify({ eslintConfig: { root: true } }),
			);

			expect(hasToolConfig("eslint", tmpDir)).toBe(true);
			cleanup();
		});

		it("returns false when no eslint config exists", () => {
			const { tmpDir, cleanup } = setupTestEnvironment();

			expect(hasToolConfig("eslint", tmpDir)).toBe(false);
			cleanup();
		});

		it("handles malformed package.json gracefully", () => {
			const { tmpDir, cleanup } = setupTestEnvironment();
			createTempFile(tmpDir, "package.json", "not valid json");

			expect(hasToolConfig("eslint", tmpDir)).toBe(false);
			cleanup();
		});

		it("detects stylelint config from .stylelintrc", () => {
			const { tmpDir, cleanup } = setupTestEnvironment();
			createTempFile(tmpDir, ".stylelintrc", "{}");

			expect(hasToolConfig("stylelint", tmpDir)).toBe(true);
			cleanup();
		});

		it("detects stylelint config from package.json", () => {
			const { tmpDir, cleanup } = setupTestEnvironment();
			createTempFile(tmpDir, "package.json", JSON.stringify({ stylelint: {} }));

			expect(hasToolConfig("stylelint", tmpDir)).toBe(true);
			cleanup();
		});

		it("detects sqlfluff config from .sqlfluff", () => {
			const { tmpDir, cleanup } = setupTestEnvironment();
			createTempFile(tmpDir, ".sqlfluff", "[sqlfluff]\ndialect = ansi");

			expect(hasToolConfig("sqlfluff", tmpDir)).toBe(true);
			cleanup();
		});

		it("detects sqlfluff config from pyproject.toml", () => {
			const { tmpDir, cleanup } = setupTestEnvironment();
			createTempFile(
				tmpDir,
				"pyproject.toml",
				"[tool.sqlfluff]\ndialect = ansi",
			);

			expect(hasToolConfig("sqlfluff", tmpDir)).toBe(true);
			cleanup();
		});

		it("returns false when no sqlfluff config exists", () => {
			const { tmpDir, cleanup } = setupTestEnvironment();

			expect(hasToolConfig("sqlfluff", tmpDir)).toBe(false);
			cleanup();
		});
	});

	describe("detectFileChangedAfterCommand", () => {
		it("reports no change when command does not modify the file", async () => {
			const { tmpDir, cleanup } = setupTestEnvironment();
			const filePath = createTempFile(tmpDir, "test.txt", "original");

			const result = await detectFileChangedAfterCommand(
				filePath,
				process.execPath,
				["-e", "console.log('noop')"],
				tmpDir,
			);

			expect(result).toEqual({ changed: false });
			cleanup();
		});

		it("reports not tried when file does not exist", async () => {
			const { tmpDir, cleanup } = setupTestEnvironment();
			const filePath = path.join(tmpDir, "nonexistent.txt");

			const result = await detectFileChangedAfterCommand(
				filePath,
				process.execPath,
				["-e", "console.log('noop')"],
				tmpDir,
			);

			expect(result).toEqual({ changed: false });
			cleanup();
		});

		it("reports the failure when command exits with error", async () => {
			const { tmpDir, cleanup } = setupTestEnvironment();
			const filePath = createTempFile(tmpDir, "test.txt", "original");

			const result = await detectFileChangedAfterCommand(
				filePath,
				process.execPath,
				["-e", "process.exit(1)"],
				tmpDir,
			);

			expect(result).toEqual({
				changed: false,
				failed: "exited with status 1",
			});
			cleanup();
		});
	});
});
