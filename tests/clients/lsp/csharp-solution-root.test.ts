import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DOTNET_CSHARP_ROOT_MARKERS } from "../../../clients/file-kinds.js";
import type { LSPClientInfo } from "../../../clients/lsp/client.js";
import { LSPService } from "../../../clients/lsp/index.js";
import {
	CSharpServer,
	type LSPServerInfo,
	MarksmanServer,
	OmniSharpServer,
	TypeScriptServer,
	YamlServer,
} from "../../../clients/lsp/server.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { removeTempDirSync } from "../test-utils.js";

const dirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	dirs.push(dir);
	return fs.realpathSync(dir);
}

function writeFile(filePath: string, content: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content, "utf8");
}

function makeSln(projects: Array<{ name: string; relPath: string }>): string {
	const lines = [
		"\uFEFF",
		"Microsoft Visual Studio Solution File, Format Version 12.00",
	];
	for (let i = 0; i < projects.length; i++) {
		const { name, relPath } = projects[i];
		lines.push(
			`Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "${name}", "${relPath}", "{00000000-0000-0000-0000-00000000000${i + 1}}"`,
			"EndProject",
		);
	}
	return `${lines.join("\n")}\n`;
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) {
		removeTempDirSync(dir);
	}
});

describe("C# solution root hoisting (#5937)", () => {
	it("hoists multi-project .sln members to the solution root for csharp-ls and OmniSharp", async () => {
		const root = makeTempDir("pi-lens-5937-sln-");
		writeFile(
			path.join(root, "App.sln"),
			makeSln([
				{ name: "Lib", relPath: "Lib\\Lib.csproj" },
				{ name: "App", relPath: "App\\App.csproj" },
			]),
		);
		const libCs = path.join(root, "Lib", "Greeter.cs");
		const appCs = path.join(root, "App", "Program.cs");
		writeFile(path.join(root, "Lib", "Lib.csproj"), "<Project />\n");
		writeFile(libCs, "namespace Lib;\n");
		writeFile(path.join(root, "App", "App.csproj"), "<Project />\n");
		writeFile(appCs, "using Lib;\n");

		await expect(CSharpServer.root(libCs)).resolves.toBe(root);
		await expect(CSharpServer.root(appCs)).resolves.toBe(root);
		await expect(OmniSharpServer.root(libCs)).resolves.toBe(root);
		await expect(OmniSharpServer.root(appCs)).resolves.toBe(root);
	});

	it("hoists nested projects declared in a .slnx file across gap directories", async () => {
		const root = makeTempDir("pi-lens-5937-slnx-");
		writeFile(
			path.join(root, "Workspace.slnx"),
			[
				"<Solution>",
				'  <Folder Name="/src/">',
				'    <Project Path="src/App/App.csproj" />',
				"  </Folder>",
				"</Solution>",
				"",
			].join("\n"),
		);
		const appCs = path.join(root, "src", "App", "Program.cs");
		writeFile(path.join(root, "src", "App", "App.csproj"), "<Project />\n");
		writeFile(appCs, "Console.WriteLine();\n");

		await expect(CSharpServer.root(appCs)).resolves.toBe(root);
		await expect(OmniSharpServer.root(appCs)).resolves.toBe(root);
	});

	it("keeps the nearest .csproj root when an ancestor .sln or .slnx does not contain the project", async () => {
		const root = makeTempDir("pi-lens-5937-unlisted-");
		writeFile(
			path.join(root, "App.sln"),
			makeSln([{ name: "App", relPath: "App\\App.csproj" }]),
		);
		writeFile(
			path.join(root, "App.slnx"),
			[
				"<Solution>",
				'  <!-- <Project Path="Tools/Tool.csproj" /> -->',
				'  <Project Path="App/App.csproj" />',
				"</Solution>",
				"",
			].join("\n"),
		);
		const toolDir = path.join(root, "Tools");
		const toolCs = path.join(toolDir, "Program.cs");
		writeFile(path.join(toolDir, "Tool.csproj"), "<Project />\n");
		writeFile(toolCs, "Console.WriteLine();\n");

		await expect(CSharpServer.root(toolCs)).resolves.toBe(toolDir);
		await expect(OmniSharpServer.root(toolCs)).resolves.toBe(toolDir);
	});

	// CR4: csharp-ls spawns with no arguments and loads one solution from its
	// root folder. A root holding Big.sln and Small.sln loaded Big.sln, so a
	// file listed only in Small.sln read 0 blocking (real csharp-ls 0.26.0).
	it.each([
		{
			layout: "Big.sln and Small.sln",
			files: {
				"Big.sln": makeSln([
					{ name: "Other1", relPath: "Other1\\Other1.csproj" },
					{ name: "Other2", relPath: "Other2\\Other2.csproj" },
				]),
				"Small.sln": makeSln([{ name: "App", relPath: "App\\App.csproj" }]),
			},
		},
		{
			layout: "App.sln and App.slnx",
			files: {
				"App.sln": makeSln([{ name: "App", relPath: "App\\App.csproj" }]),
				"App.slnx":
					'<Solution>\n  <Project Path="App/App.csproj" />\n</Solution>\n',
			},
		},
	])(
		"keeps the nearest .csproj root when the solution folder holds $layout",
		async ({ files }) => {
			const root = makeTempDir("pi-lens-5937-two-solutions-");
			for (const [name, content] of Object.entries(files)) {
				writeFile(path.join(root, name), content);
			}
			const appDir = path.join(root, "App");
			const appCs = path.join(appDir, "Program.cs");
			writeFile(path.join(appDir, "App.csproj"), "<Project />\n");
			writeFile(appCs, "Console.WriteLine();\n");

			await expect(CSharpServer.root(appCs)).resolves.toBe(appDir);
			await expect(OmniSharpServer.root(appCs)).resolves.toBe(appDir);
			// A folder with one solution still hoists the project it lists, so the
			// solution count is what keeps App above.
			const inner = path.join(appDir, "Inner");
			writeFile(
				path.join(appDir, "Inner.sln"),
				makeSln([{ name: "Inner", relPath: "Inner\\Inner.csproj" }]),
			);
			writeFile(path.join(inner, "Inner.csproj"), "<Project />\n");
			writeFile(path.join(inner, "Program.cs"), "Console.WriteLine();\n");
			await expect(
				CSharpServer.root(path.join(inner, "Program.cs")),
			).resolves.toBe(appDir);
		},
	);

	// Round 3 rule 3: a solution the climb cannot read is an unanswered probe,
	// and an unanswered probe never extends the root upward to a solution
	// above it.
	it.skipIf(process.platform === "win32")(
		"keeps the nearest .csproj root when a solution on the way up cannot be read",
		async () => {
			const root = makeTempDir("pi-lens-5937-unreadable-");
			writeFile(
				path.join(root, "All.sln"),
				makeSln([{ name: "App", relPath: "Mid\\App\\App.csproj" }]),
			);
			const appDir = path.join(root, "Mid", "App");
			const appCs = path.join(appDir, "Program.cs");
			writeFile(path.join(appDir, "App.csproj"), "<Project />\n");
			writeFile(appCs, "Console.WriteLine();\n");
			await expect(CSharpServer.root(appCs)).resolves.toBe(root);

			// A dangling link lists as a solution file and fails its read.
			fs.symlinkSync(
				path.join(root, "missing.sln"),
				path.join(root, "Mid", "Broken.sln"),
			);
			await expect(CSharpServer.root(appCs)).resolves.toBe(appDir);
		},
	);

	// The climb skips a solution folder the project ignores. The pi-lens
	// matcher re-includes `gen/App/` under an ignored `gen/`, so App is a root
	// of its own while `gen` stays excluded; without the check App hoisted into
	// the ignored `gen`.
	it("does not hoist into a solution folder the project ignores", async () => {
		const root = makeTempDir("pi-lens-5937-ignored-");
		fs.mkdirSync(path.join(root, ".git"));
		writeFile(path.join(root, ".gitignore"), "gen/\n!gen/App/\n");
		writeFile(
			path.join(root, "gen", "Gen.sln"),
			makeSln([{ name: "App", relPath: "App\\App.csproj" }]),
		);
		const appDir = path.join(root, "gen", "App");
		const appCs = path.join(appDir, "Program.cs");
		writeFile(path.join(appDir, "App.csproj"), "<Project />\n");
		writeFile(appCs, "Console.WriteLine();\n");

		vi.spyOn(process, "cwd").mockReturnValue(root);
		await expect(CSharpServer.root(appCs)).resolves.toBe(appDir);
	});

	// CR1: the `.slnx` attribute scan used `[^>]*`, so each unclosed
	// `<Project ` opener rescanned the rest of the file (378 ms for 99 KB).
	// Bounding the scan to one tag also stops it reading another element's
	// `Path`, which is what this case observes.
	it("reads a .slnx Path only inside its own Project tag", async () => {
		const root = makeTempDir("pi-lens-5937-slnx-tag-");
		writeFile(
			path.join(root, "Workspace.slnx"),
			[
				"<Solution>",
				'  <Project Name="Broken"',
				'  <File Path="App/App.csproj" />',
				"</Solution>",
				"",
			].join("\n"),
		);
		const appDir = path.join(root, "App");
		const appCs = path.join(appDir, "Program.cs");
		writeFile(path.join(appDir, "App.csproj"), "<Project />\n");
		writeFile(appCs, "Console.WriteLine();\n");

		await expect(CSharpServer.root(appCs)).resolves.toBe(appDir);
	});

	it("stops hoisting at a .git boundary (honors solution at git root, refuses solution above it)", async () => {
		const outer = makeTempDir("pi-lens-5937-git-");
		const repo = path.join(outer, "repo");
		fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
		writeFile(
			path.join(outer, "Outer.sln"),
			makeSln([{ name: "App", relPath: "repo\\App\\App.csproj" }]),
		);
		const appDir = path.join(repo, "App");
		const appCs = path.join(appDir, "Program.cs");
		writeFile(path.join(appDir, "App.csproj"), "<Project />\n");
		writeFile(appCs, "Console.WriteLine();\n");

		// Outer.sln is above repo/.git -> must stay at App.
		await expect(CSharpServer.root(appCs)).resolves.toBe(appDir);

		// A solution AT repo/.git itself -> hoists to repo.
		writeFile(
			path.join(repo, "Repo.sln"),
			makeSln([{ name: "App", relPath: "App\\App.csproj" }]),
		);
		await expect(CSharpServer.root(appCs)).resolves.toBe(repo);
	});

	it("does not hoist past the session cwd ceiling", async () => {
		const outer = makeTempDir("pi-lens-5937-cwd-");
		const workspace = path.join(outer, "workspace");
		const appDir = path.join(workspace, "App");
		const appCs = path.join(appDir, "Program.cs");
		writeFile(
			path.join(outer, "Outer.sln"),
			makeSln([{ name: "App", relPath: "workspace\\App\\App.csproj" }]),
		);
		writeFile(path.join(appDir, "App.csproj"), "<Project />\n");
		writeFile(appCs, "Console.WriteLine();\n");

		vi.spyOn(process, "cwd").mockReturnValue(workspace);
		await expect(CSharpServer.root(appCs)).resolves.toBe(appDir);
	});

	it("keeps a co-located solution root instead of hoisting to an outer solution", async () => {
		const outer = makeTempDir("pi-lens-5937-colocated-");
		const appDir = path.join(outer, "App");
		const appCs = path.join(appDir, "Program.cs");
		writeFile(
			path.join(outer, "Outer.sln"),
			makeSln([{ name: "App", relPath: "App\\App.csproj" }]),
		);
		writeFile(
			path.join(appDir, "Local.sln"),
			makeSln([{ name: "App", relPath: "App.csproj" }]),
		);
		writeFile(path.join(appDir, "App.csproj"), "<Project />\n");
		writeFile(appCs, "Console.WriteLine();\n");

		await expect(CSharpServer.root(appCs)).resolves.toBe(appDir);
	});

	it("preserves DOTNET_CSHARP_ROOT_MARKERS on CSharpServer and OmniSharpServer", () => {
		expect(CSharpServer.root.rootMarkers).toEqual([
			...DOTNET_CSHARP_ROOT_MARKERS,
		]);
		expect(OmniSharpServer.root.rootMarkers).toEqual([
			...DOTNET_CSHARP_ROOT_MARKERS,
		]);
	});

	it("keeps unlisted .csproj and nested .sln/.slnx roots separate from a hosted ancestor solution server", async () => {
		const root = makeTempDir("pi-lens-5937-coalesce-");
		writeFile(
			path.join(root, "App.sln"),
			makeSln([{ name: "App", relPath: "App\\App.csproj" }]),
		);
		const appCs = path.join(root, "App", "Program.cs");
		writeFile(path.join(root, "App", "App.csproj"), "<Project />\n");
		writeFile(appCs, "Console.WriteLine();\n");

		const toolsDir = path.join(root, "Tools");
		const toolsCs = path.join(toolsDir, "Program.cs");
		writeFile(path.join(toolsDir, "Tools.csproj"), "<Project />\n");
		writeFile(toolsCs, "Console.WriteLine(UndefinedSymbol);\n");

		const nestedSlnDir = path.join(root, "Nested");
		const nestedSlnCs = path.join(nestedSlnDir, "Sub", "Program.cs");
		writeFile(
			path.join(nestedSlnDir, "Nested.sln"),
			makeSln([{ name: "Sub", relPath: "Sub\\Sub.csproj" }]),
		);
		writeFile(path.join(nestedSlnDir, "Sub", "Sub.csproj"), "<Project />\n");
		writeFile(nestedSlnCs, "Console.WriteLine();\n");

		const nestedSlnxDir = path.join(root, "NestedX");
		const nestedSlnxCs = path.join(nestedSlnxDir, "Sub", "Program.cs");
		writeFile(
			path.join(nestedSlnxDir, "NestedX.slnx"),
			'<Solution>\n  <Project Path="Sub/Sub.csproj" />\n</Solution>\n',
		);
		writeFile(path.join(nestedSlnxDir, "Sub", "Sub.csproj"), "<Project />\n");
		writeFile(nestedSlnxCs, "Console.WriteLine();\n");

		vi.spyOn(process, "cwd").mockReturnValue(root);
		const service = new LSPService(undefined, root) as unknown as {
			state: { clients: Map<string, LSPClientInfo> };
			clientRegistry: {
				resolveServerRoot(
					server: LSPServerInfo,
					filePath: string,
				): Promise<string | undefined>;
			};
		};
		const fakeClient = {
			root,
			isAlive: () => true,
		} as unknown as LSPClientInfo;

		for (const server of [CSharpServer, OmniSharpServer]) {
			service.state.clients.set(
				`${server.id}:${normalizeMapKey(root)}`,
				fakeClient,
			);
			await expect(
				service.clientRegistry.resolveServerRoot(server, appCs),
			).resolves.toBe(root);
			await expect(
				service.clientRegistry.resolveServerRoot(server, toolsCs),
			).resolves.toBe(toolsDir);
			await expect(
				service.clientRegistry.resolveServerRoot(server, nestedSlnCs),
			).resolves.toBe(nestedSlnDir);
			await expect(
				service.clientRegistry.resolveServerRoot(server, nestedSlnxCs),
			).resolves.toBe(nestedSlnxDir);
		}
	});

	// F4: round 2 put the C# markers in the shared boundary list, which split
	// a TypeScript client in a mixed repo (2 real typescript-language-server
	// processes where master ran 1), and YAML and Marksman the same way.
	it.each(["Foo.csproj", "Foo.sln", "Foo.slnx"])(
		"does not treat a C# %s as a project boundary for TypeScript, YAML or Markdown servers",
		async (marker) => {
			const root = makeTempDir("pi-lens-5937-mixed-");
			const tools = path.join(root, "tools");
			writeFile(path.join(root, "tsconfig.json"), "{}\n");
			writeFile(path.join(tools, "tsconfig.json"), "{}\n");
			writeFile(path.join(tools, marker), "\n");
			for (const name of ["b.ts", "b.yaml", "README.md", "Program.cs"]) {
				writeFile(path.join(tools, name), "\n");
			}

			vi.spyOn(process, "cwd").mockReturnValue(root);
			const service = new LSPService(undefined, root) as unknown as {
				state: { clients: Map<string, LSPClientInfo> };
				clientRegistry: {
					resolveServerRoot(
						server: LSPServerInfo,
						filePath: string,
					): Promise<string | undefined>;
				};
			};
			const cases: Array<[LSPServerInfo, string, string]> = [
				[TypeScriptServer, "b.ts", root],
				[YamlServer, "b.yaml", root],
				[MarksmanServer, "README.md", root],
				[CSharpServer, "Program.cs", tools],
			];
			for (const [server, name, expected] of cases) {
				// Each server's own detector roots the file in tools/, so only the
				// boundary probe decides whether it joins the hosted root client.
				await expect(server.root(path.join(tools, name))).resolves.toBe(tools);
				service.state.clients.set(`${server.id}:${normalizeMapKey(root)}`, {
					root,
					isAlive: () => true,
				} as unknown as LSPClientInfo);
				await expect(
					service.clientRegistry.resolveServerRoot(
						server,
						path.join(tools, name),
					),
				).resolves.toBe(expected);
			}
		},
	);
});
