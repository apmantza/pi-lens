import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const actualFs = vi.hoisted(() => ({
	existsSync: undefined as unknown as typeof import("node:fs").existsSync,
	readdirSync: undefined as unknown as typeof import("node:fs").readdirSync,
	readFileSync: undefined as unknown as typeof import("node:fs").readFileSync,
	copyFileSync: undefined as unknown as typeof import("node:fs").copyFileSync,
	writeFileSync: undefined as unknown as typeof import("node:fs").writeFileSync,
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	actualFs.existsSync = actual.existsSync;
	actualFs.readdirSync = actual.readdirSync;
	actualFs.readFileSync = actual.readFileSync;
	actualFs.copyFileSync = actual.copyFileSync;
	actualFs.writeFileSync = actual.writeFileSync;
	return {
		...actual,
		existsSync: vi.fn(actual.existsSync),
		readdirSync: vi.fn(actual.readdirSync),
		readFileSync: vi.fn(actual.readFileSync),
		copyFileSync: vi.fn(actual.copyFileSync),
	};
});

import * as fs from "node:fs";
import {
	_resetBaselineSgconfigForTests,
	getAstGrepRuleFingerprint,
	getAstGrepRuleSources,
	resolveBaselineSgconfig,
} from "../../clients/sgconfig.js";
import { removeTempDirSync } from "./test-utils.js";

const tmpDirs: string[] = [];

function tempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

function restoreActualFs(): void {
	vi.mocked(fs.existsSync).mockImplementation(actualFs.existsSync);
	vi.mocked(fs.readdirSync).mockImplementation(actualFs.readdirSync);
	vi.mocked(fs.readFileSync).mockImplementation(actualFs.readFileSync);
	vi.mocked(fs.copyFileSync).mockImplementation(actualFs.copyFileSync);
}

function soleRuleDir(configPath: string): string {
	const line = fs
		.readFileSync(configPath, "utf8")
		.split(/\r?\n/)
		.find((entry) => entry.trim().startsWith("- "));
	expect(line).toBeDefined();
	return (line as string).replace(/^\s*-\s*/, "").replace(/^"|"$/g, "");
}

function idsInMergedDir(mergedDir: string): string[] {
	const ids: string[] = [];
	for (const name of fs.readdirSync(mergedDir)) {
		const content = fs.readFileSync(path.join(mergedDir, String(name)), "utf8");
		for (const doc of content.split(/^---$/m)) {
			const match = doc.match(/^id:\s*(.+)$/m);
			if (match) ids.push(match[1].trim());
		}
	}
	return ids;
}

describe("ast-grep rule sources with absent directories", () => {
	let previousHome: string | undefined;

	beforeEach(() => {
		previousHome = process.env.PI_LENS_HOME;
		restoreActualFs();
		_resetBaselineSgconfigForTests();
	});

	afterEach(() => {
		restoreActualFs();
		if (previousHome === undefined) delete process.env.PI_LENS_HOME;
		else process.env.PI_LENS_HOME = previousHome;
		for (const dir of tmpDirs.splice(0)) removeTempDirSync(dir);
		_resetBaselineSgconfigForTests();
	});

	it("returns undefined when every rule source, including bundled sources, is absent", () => {
		const project = tempDir("pi-lens-sgconfig-absent-project-");
		const home = tempDir("pi-lens-sgconfig-absent-home-");
		process.env.PI_LENS_HOME = home;
		const bundledDirs = new Set(
			getAstGrepRuleSources(project)
				.filter((source) => source.origin === "bundled")
				.map((source) => source.dir),
		);
		expect(bundledDirs.size).toBe(2);
		vi.mocked(fs.existsSync).mockImplementation((filePath) =>
			bundledDirs.has(String(filePath))
				? false
				: actualFs.existsSync(filePath as never),
		);

		expect(resolveBaselineSgconfig(project)).toBeUndefined();
	});

	it("invalidates the bundled snapshot when an absent bundled source appears later", () => {
		const project = tempDir("pi-lens-sgconfig-appear-project-");
		const home = tempDir("pi-lens-sgconfig-appear-home-");
		process.env.PI_LENS_HOME = home;
		const projectRulesDir = path.join(
			project,
			"rules",
			"ast-grep-rules",
			"rules",
		);
		fs.mkdirSync(projectRulesDir, { recursive: true });
		fs.writeFileSync(
			path.join(projectRulesDir, "project.yml"),
			"id: project-rule\nlanguage: TypeScript\nmessage: PROJECT\nrule:\n  pattern: project($$$)\n",
		);
		const bundledSources = getAstGrepRuleSources(project).filter(
			(source) => source.origin === "bundled",
		);
		const bundledPrimary = bundledSources.find(
			(source) => source.tier === "primary",
		);
		expect(bundledPrimary).toBeDefined();
		const bundledDirs = new Set(bundledSources.map((source) => source.dir));
		const appearedDir = (bundledPrimary as { dir: string }).dir;
		const appearedFile = path.join(appearedDir, "appeared.yml");
		const appearedYaml =
			"id: appeared-rule\nlanguage: TypeScript\nmessage: APPEARED\nrule:\n  pattern: appeared($$$)\n";
		let appeared = false;

		vi.mocked(fs.existsSync).mockImplementation((filePath) => {
			const candidate = String(filePath);
			if (candidate === appearedDir || candidate === appearedFile) {
				return appeared;
			}
			if (bundledDirs.has(candidate)) return false;
			return actualFs.existsSync(filePath as never);
		});
		vi.mocked(fs.readdirSync).mockImplementation(((
			dirPath: fs.PathLike,
			options?: unknown,
		) => {
			if (String(dirPath) === appearedDir) {
				return appeared
					? [
							{
								name: "appeared.yml",
								isFile: () => true,
								isDirectory: () => false,
							},
						]
					: [];
			}
			if (bundledDirs.has(String(dirPath))) return [];
			return actualFs.readdirSync(dirPath as never, options as never);
		}) as unknown as typeof fs.readdirSync);
		vi.mocked(fs.readFileSync).mockImplementation(((
			filePath: fs.PathOrFileDescriptor,
			...rest: unknown[]
		) => {
			if (String(filePath) === appearedFile) return appearedYaml;
			return (actualFs.readFileSync as (...args: unknown[]) => unknown)(
				filePath,
				...rest,
			);
		}) as unknown as typeof fs.readFileSync);
		vi.mocked(fs.copyFileSync).mockImplementation(((
			source: fs.PathLike,
			destination: fs.PathLike,
		) => {
			if (String(source) === appearedFile) {
				actualFs.writeFileSync(destination as never, appearedYaml);
				return;
			}
			return (actualFs.copyFileSync as (...args: unknown[]) => void)(
				source,
				destination,
			);
		}) as unknown as typeof fs.copyFileSync);

		const firstFingerprint = getAstGrepRuleFingerprint(project, {
			force: true,
		});
		const firstConfig = resolveBaselineSgconfig(project);
		expect(firstConfig).toBeDefined();
		const firstIds = idsInMergedDir(soleRuleDir(firstConfig as string));
		expect(firstIds).toContain("project-rule");
		expect(firstIds).not.toContain("appeared-rule");

		appeared = true;
		const secondFingerprint = getAstGrepRuleFingerprint(project, {
			force: true,
		});
		expect(secondFingerprint).not.toBe(firstFingerprint);
		const secondConfig = resolveBaselineSgconfig(project);
		expect(secondConfig).toBeDefined();
		expect(idsInMergedDir(soleRuleDir(secondConfig as string))).toContain(
			"appeared-rule",
		);
	});
});
