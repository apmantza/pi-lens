/**
 * Each session-start and review-graph read of a project file has a limit
 * (#6585).
 *
 * Recurrence: these reads were bare `readFileSync` calls. The table runs each
 * call site over a file one byte past its limit and over a directory: both must
 * leave the caller with nothing read and exactly one record. The build-cache
 * and warm-file sites are in `tests/index-6585-start-read-limits.test.ts`.
 *
 * The limits are literals, so the file also loads on a tree without the reader.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import { getProjectIgnoreMatcher } from "../../clients/file-utils.js";
import { truncateForLedger } from "../../clients/ledger-bounds.js";
import { loadLSPConfig } from "../../clients/lsp/config.js";
import { CSharpServer } from "../../clients/lsp/servers/dotnet.js";
import { JavaServer } from "../../clients/lsp/servers/jvm.js";
import { RustServer } from "../../clients/lsp/servers/rust.js";
import { detectProjectConventions } from "../../clients/project-conventions.js";
import { detectPythonEnvironment } from "../../clients/python-environment.js";
import { resolveImportToFiles } from "../../clients/review-graph/import-resolvers.js";
import {
	clearTsconfigPathsCache,
	parseTsconfigPaths,
} from "../../clients/review-graph/tsconfig-paths.js";
import { buildModuleGraph } from "../../clients/review-graph/workspace-modules.js";
import { TestRunnerClient } from "../../clients/test-runner-client.js";
import { setupTestEnvironment } from "./test-utils.js";

let root: string;
let cleanup: () => void;

beforeEach(() => {
	const env = setupTestEnvironment("pi-lens-bounded-read-");
	root = fs.realpathSync.native(env.tmpDir);
	cleanup = env.cleanup;
	fs.mkdirSync(path.join(root, ".git"), { recursive: true });
	resetDegradationLedger();
	clearTsconfigPathsCache();
});

afterEach(() => {
	resetDegradationLedger();
	cleanup();
});

function put(rel: string, content: string | Buffer): string {
	const file = path.join(root, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	return file;
}

/** The unread-file rows this test left. */
function unreadRows() {
	return getDegradationSummary()
		.filter(({ kind }) =>
			["project-file-unreadable", "config-ignored"].includes(kind),
		)
		.map(({ kind, count, latestReasons }) => ({
			kind,
			count,
			subject: latestReasons[0]?.subject,
			reason: latestReasons[0]?.reason,
		}));
}

interface Site {
	/** The file the call site reads. */
	readonly target: string;
	readonly files?: Readonly<Record<string, string>>;
	/** Drive the production function; `answer` is its answer without that file. */
	readonly run: () => unknown;
	readonly answer: unknown;
	readonly maxBytes?: number;
	readonly record?: "config-ignored";
	/** The caller asks for a regular file by its directory entry first. */
	readonly entryChecked?: true;
}

const moduleNames = () => [...(buildModuleGraph(root)?.modules.keys() ?? [])];
const at = (rel: string) => path.join(root, rel);
const relativeRoot = async (found: Promise<unknown>) =>
	path.relative(root, String(await found));

const SITES: Record<string, Site> = {
	settings: {
		target: ".pi-lens.json",
		run: async () => (await loadLSPConfig(root)).warmFiles,
		answer: undefined,
		maxBytes: 1024 * 1024,
		record: "config-ignored",
	},
	"root package.json": {
		target: "package.json",
		run: () => detectProjectConventions(root).frameworks,
		answer: [],
	},
	"workspace member package.json": {
		target: "packages/b/package.json",
		files: {
			"package.json": '{"name":"r","workspaces":["packages/*"]}',
			"packages/a/package.json": '{"name":"a"}',
		},
		run: moduleNames,
		answer: ["a"],
	},
	"extended tsconfig": {
		target: "base.json",
		files: {
			"tsconfig.json":
				'{"extends":"./base.json","compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
		},
		run: () => parseTsconfigPaths(root).map(({ pattern }) => pattern),
		answer: ["@/*"],
	},
	".gitignore": {
		target: ".gitignore",
		run: () => getProjectIgnoreMatcher(root).isIgnored(at("a.ts"), false),
		answer: false,
	},
	"agent doc": {
		target: "AGENTS.md",
		run: () => detectProjectConventions(root).agentDocs,
		answer: [],
	},
	"pytest pyproject.toml": {
		target: "pyproject.toml",
		run: () => new TestRunnerClient(false).detectRunner(root),
		answer: null,
	},
	"uv pyproject.toml": {
		target: "pyproject.toml",
		run: () =>
			detectPythonEnvironment(root, path.dirname(root), {
				allowAmbient: false,
			}),
		answer: undefined,
	},
	"root Cargo.toml": {
		target: "Cargo.toml",
		run: moduleNames,
		answer: [],
		entryChecked: true,
	},
	"member Cargo.toml": {
		target: "b/Cargo.toml",
		files: {
			"Cargo.toml": '[workspace]\nmembers = ["a", "b"]\n',
			"a/Cargo.toml": '[package]\nname = "a"\n',
		},
		run: moduleNames,
		answer: ["a"],
	},
	"pnpm-workspace.yaml": {
		target: "pnpm-workspace.yaml",
		run: moduleNames,
		answer: [],
		entryChecked: true,
	},
	"go.work": {
		target: "go.work",
		run: moduleNames,
		answer: [],
		entryChecked: true,
	},
	"member go.mod": {
		target: "b/go.mod",
		files: {
			"go.work": "go 1.22\nuse (\n ./a\n ./b\n)\n",
			"a/go.mod": "module x/a\n",
		},
		run: moduleNames,
		answer: ["x/a"],
	},
	"go.mod of an import": {
		target: "go.mod",
		files: { "m.go": "package m\n" },
		run: () => resolveImportToFiles(root, at("m.go"), "go", "x/a"),
		answer: [],
	},
	"parent Cargo.toml": {
		target: "Cargo.toml",
		files: { "a/Cargo.toml": '[package]\nname = "a"\n', "a/src/m.rs": "" },
		run: () => relativeRoot(RustServer.root(at("a/src/m.rs"))),
		answer: "a",
	},
	"parent pom.xml": {
		target: "pom.xml",
		files: { "a/pom.xml": "<project/>", "a/src/M.java": "" },
		run: () => relativeRoot(JavaServer.root(at("a/src/M.java"))),
		answer: "a",
	},
	"C# solution": {
		target: "x.sln",
		files: { "p/p.csproj": "<Project/>", "p/a.cs": "" },
		run: () => relativeRoot(CSharpServer.root(at("p/a.cs"))),
		answer: "p",
		entryChecked: true,
	},
};

describe.each(Object.entries(SITES))("%s", (_name, site) => {
	async function expectUnread(): Promise<void> {
		expect(await site.run()).toEqual(site.answer);
		expect(unreadRows()).toMatchObject([
			{
				kind: site.record ?? "project-file-unreadable",
				count: 1,
				subject: truncateForLedger(at(site.target)),
			},
		]);
	}

	beforeEach(() => {
		for (const [rel, content] of Object.entries(site.files ?? {})) {
			put(rel, content);
		}
	});

	it("does not read a file past the limit, and records it once", async () => {
		// Sparse: the length without the bytes.
		fs.truncateSync(
			put(site.target, ""),
			(site.maxBytes ?? 8 * 1024 * 1024) + 1,
		);
		await expectUnread();
		expect(unreadRows()[0]?.reason).toContain("exceeds maximum size");
	});

	it.skipIf(site.entryChecked)(
		"does not read a directory in the file's place, and records it once",
		async () => {
			fs.mkdirSync(at(site.target), { recursive: true });
			await expectUnread();
		},
	);
});
