/**
 * #4512 acceptance 1 -- each matrix row records the server version and its
 * install source.
 *
 * ## The recurrence this guards
 *
 * No row carried a server version, so a capability change could not be told
 * apart from a server upgrade or a different install route. The nightly now
 * writes `version` and `install` from the installer's resolution of the one
 * tool a fixture names. These cases pin the read: which tool a fixture means,
 * what a `--version` answer reduces to, and that a server the installer cannot
 * find records nothing (a miss, so the matrix keeps the last known value).
 *
 * The statuses below are recorded `getAllToolStatuses` rows (the shape the
 * installer returns); the writer into the matrix is covered in
 * tests/scripts/lsp-matrix-refresh-expiry.test.ts through
 * `mergeCharacterization`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import * as installer from "../../clients/installer/index.js";
import { getAllToolStatuses } from "../../clients/installer/index.js";
import {
	collectServerProvenance,
	readLaunchedVersion,
	readVersionFromBinary,
	resolveFixtureProvenance,
	serverToolId,
	versionToken,
} from "../../scripts/lib/server-provenance.mjs";

const STATUSES = [
	{
		id: "typescript-language-server",
		installed: true,
		source: "pi-lens-auto",
		path: "/home/u/.pi-lens/tools/node_modules/.bin/typescript-language-server",
	},
	{ id: "pyright", installed: true, source: "global-path", path: "pyright" },
	{ id: "gopls", installed: false, source: "not-installed" },
	{ id: "yaml-language-server", installed: false, source: "npx-fallback" },
	{
		id: "rust-analyzer",
		installed: true,
		source: "github-release",
		path: "/home/u/.pi-lens/bin/rust-analyzer",
	},
	{
		id: "jdtls",
		installed: true,
		source: "archive-dist",
		path: "/home/u/.pi-lens/jdtls",
	},
];

const VERSIONS: Record<string, string> = {
	"typescript-language-server": "4.3.3\n",
	pyright: "pyright 1.1.390\n",
	"rust-analyzer": "rust-analyzer 1.84.0 (9fc6b43 2025-01-07)\n",
};

describe("#4512 which tool a fixture's server runs through", () => {
	it("is the fixture's only tools entry", () => {
		expect(serverToolId({ tools: ["pyright"] })).toBe("pyright");
	});

	it("is nothing when the fixture names none or several (no guess)", () => {
		expect(serverToolId({ tools: [] })).toBeUndefined();
		expect(serverToolId({})).toBeUndefined();
		expect(serverToolId({ tools: ["ruff", "pyright"] })).toBeUndefined();
	});
});

describe("#4512 the version token", () => {
	it.each([
		["4.3.3\n", "4.3.3"],
		["pyright 1.1.390\n", "1.1.390"],
		["rust-analyzer 1.84.0 (9fc6b43 2025-01-07)\n", "1.84.0"],
		["dart language-server 3.5.4-beta.1\n", "3.5.4-beta.1"],
		["v0.9\n", "0.9"],
	])("reads %j as %s", (output, expected) => {
		expect(versionToken(output)).toBe(expected);
	});

	it.each([[""], ["no digits here"], [undefined], [null]])(
		"reads %j as no version",
		(output) => {
			expect(versionToken(output)).toBeUndefined();
		},
	);
});

describe("#4512 collectServerProvenance over recorded installer statuses", () => {
	const fixtures = [
		{ lang: "typescript", tools: ["typescript-language-server"] },
		{ lang: "python", tools: ["pyright"] },
		{ lang: "go", tools: ["gopls"] },
		{ lang: "yaml", tools: ["yaml-language-server"] },
		{ lang: "rust", tools: ["rust-analyzer"] },
		{ lang: "java", tools: ["jdtls"] },
		{ lang: "typescript7", tools: [] },
		{ lang: "python-linted", tools: ["ruff", "pyright"] },
	];
	const readVersion = (s: { id: string }) => VERSIONS[s.id];

	it("records the install source and version of every installed server", () => {
		const out = collectServerProvenance(fixtures, {
			statuses: STATUSES,
			readVersion,
		});
		expect(out.get("typescript")).toEqual({
			install: "pi-lens-auto",
			version: "4.3.3",
		});
		expect(out.get("python")).toEqual({
			install: "global-path",
			version: "1.1.390",
		});
		expect(out.get("rust")).toEqual({
			install: "github-release",
			version: "1.84.0",
		});
	});

	it("records the install source alone when no version can be read", () => {
		const out = collectServerProvenance(fixtures, {
			statuses: STATUSES,
			readVersion,
		});
		expect(out.get("java")).toEqual({ install: "archive-dist" });
	});

	it("records nothing for a server that is not installed, falls back to npx, names no tool or is ambiguous", () => {
		const out = collectServerProvenance(fixtures, {
			statuses: STATUSES,
			readVersion,
		});
		for (const lang of ["go", "yaml", "typescript7", "python-linted"])
			expect(out.has(lang), lang).toBe(false);
	});
});

describe("#4512 reading the binary and the installer filter", () => {
	it("reads a real binary's --version answer and nothing from a missing or non-zero one", () => {
		// node answers `--version` with `v22.x.y`: the one real spawn this file
		// makes, bounded by the helper's own 5 s timeout.
		expect(versionToken(readVersionFromBinary(process.execPath))).toMatch(
			/^\d+\.\d+\.\d+$/,
		);
		// The argv is the caller's: node exits 9 on an unknown flag, while the
		// default `--version` would have answered, so only the passed args make
		// this undefined.
		expect(
			readVersionFromBinary(process.execPath, ["--no-such-flag-4980"]),
		).toBeUndefined();
		expect(readVersionFromBinary("/no/such/binary-4512")).toBeUndefined();
		expect(readVersionFromBinary(undefined)).toBeUndefined();
	});

	it("getAllToolStatuses(ids) reports only the named tools, in registry order", async () => {
		// Recurrence (PR #4980 thread): a `.sort()` on the result erased the order
		// the title claims. The request names the later registry entry first, so a
		// reader that followed request order would return it first.
		const registry = installer.TOOLS.map((t) => t.id);
		const early = "typescript-language-server";
		const late = "pyright";
		expect(registry.indexOf(early)).toBeLessThan(registry.indexOf(late));
		const statuses = await getAllToolStatuses([late, early]);
		expect(statuses.map((s) => s.id)).toEqual([early, late]);
		expect(await getAllToolStatuses(["no-such-tool-4512"])).toEqual([]);
	});

	// Recurrence (PR #4980 thread on server-provenance.mjs): a fixed 5 s read
	// lost the versions of the slow servers whose installer verification allows
	// 20 s (bash-language-server, vscode-json-language-server).
	it("waits as long as the caller's timeout and no longer", () => {
		const slow = ["-e", "setTimeout(() => console.log('1.2.3'), 1200)"];
		expect(readVersionFromBinary(process.execPath, slow, 300)).toBeUndefined();
		expect(
			versionToken(readVersionFromBinary(process.execPath, slow, 8000)),
		).toBe("1.2.3");
	});

	// Recurrence (PR #4980 CodeRabbit thread): `npm --version` writes
	// `$HOME/.npm/_logs`, and the nightly's job-level PI_LENS_HOME makes
	// `withScratchHome()` return before pinning HOME, so the probe child
	// inherited the runner's (or the maintainer's) real home.
	it("runs the version command under a scratch home, removed afterwards", () => {
		const report = readVersionFromBinary(process.execPath, [
			"-p",
			"JSON.stringify([process.env.HOME, process.env.USERPROFILE, process.env.XDG_CONFIG_HOME, process.env.XDG_CACHE_HOME, process.env.XDG_DATA_HOME])",
		]);
		const [home, profile, ...xdg] = JSON.parse(String(report).trim());
		expect(home).not.toBe(process.env.HOME);
		expect(home.startsWith(os.tmpdir())).toBe(true);
		expect(profile).toBe(home);
		for (const dir of xdg) expect(dir.startsWith(home)).toBe(true);
		expect(fs.existsSync(home)).toBe(false);
	});
});

describe("#4512 resolveFixtureProvenance over the real installer registry", () => {
	// Recurrence: a tree-manifest launcher (kotlin-language-server) answers any
	// argument by starting a JVM, so a nightly that ran `--version` there hung or
	// recorded the JVM banner as the server version. The reader must not be
	// called for it, while an ordinary tool is read.
	const FIXTURES = [
		{ lang: "kotlin", tools: ["kotlin-language-server"] },
		{ lang: "yaml", tools: ["yamllint"] },
	];

	it("never runs --version for a tree-manifest tool and reads the others", async () => {
		const asked: Array<string | undefined> = [];
		const fakeInstaller = {
			TOOLS: installer.TOOLS,
			getToolVerificationTimeout: installer.getToolVerificationTimeout,
			getAllToolStatuses: async (ids: string[]) =>
				ids.map((id) => ({
					id,
					installed: true,
					source: "pi-lens-auto",
					path: `/bin/${id}`,
				})),
		};
		const out = await resolveFixtureProvenance(
			FIXTURES,
			fakeInstaller,
			(binPath) => {
				asked.push(binPath);
				return "yamllint 1.38.0";
			},
		);
		expect(asked).toEqual(["/bin/yamllint"]);
		expect(out.get("kotlin")).toEqual({ install: "pi-lens-auto" });
		expect(out.get("yaml")).toEqual({
			install: "pi-lens-auto",
			version: "1.38.0",
		});
	});

	// Recurrence (#4980 CodeRabbit thread on server-provenance.mjs:49): the reader
	// always ran `--version`, but the registry records tools whose version
	// command differs (`cue` answers `version`; `--version` is an unknown flag,
	// exit 1), so their rows recorded no version. The reader is handed each
	// tool's registered `checkArgs`.
	it("reads each tool's version with its registered checkArgs", async () => {
		const asked: Array<[string | undefined, readonly string[] | undefined]> =
			[];
		const out = await resolveFixtureProvenance(
			[
				{ lang: "cue", tools: ["cue"] },
				{ lang: "yaml", tools: ["yamllint"] },
			],
			{
				TOOLS: installer.TOOLS,
				getToolVerificationTimeout: installer.getToolVerificationTimeout,
				getAllToolStatuses: async (ids: string[]) =>
					ids.map((id) => ({
						id,
						installed: true,
						source: "github-release",
						path: `/bin/${id}`,
					})),
			},
			(binPath, args) => {
				asked.push([binPath, args]);
				return "v0.17.1";
			},
		);
		expect(asked).toEqual([
			["/bin/cue", installer.TOOLS.find((t) => t.id === "cue")?.checkArgs],
			["/bin/yamllint", ["--version"]],
		]);
		expect(asked[0]?.[1]).toEqual(["version"]);
		expect(out.get("cue")).toEqual({
			install: "github-release",
			version: "0.17.1",
		});
	});

	// Recurrence (PR #4980 thread): the reader was handed no timeout, so every
	// server got the same 5 s. Each tool is read within its registered
	// verification timeout, whatever its size (bash-language-server: 20 s).
	it("reads each tool within its registered verification timeout", async () => {
		const asked: Array<[string | undefined, number]> = [];
		await resolveFixtureProvenance(
			[
				{ lang: "bash", tools: ["bash-language-server"] },
				{ lang: "yaml", tools: ["yamllint"] },
			],
			{
				TOOLS: installer.TOOLS,
				getToolVerificationTimeout: installer.getToolVerificationTimeout,
				getAllToolStatuses: async (ids: string[]) =>
					ids.map((id) => ({
						id,
						installed: true,
						source: "pi-lens-auto",
						path: `/bin/${id}`,
					})),
			},
			(binPath, _args, timeoutMs) => {
				asked.push([binPath, timeoutMs]);
				return undefined;
			},
		);
		expect(asked).toEqual([
			["/bin/bash-language-server", 20_000],
			["/bin/yamllint", 10_000],
		]);
	});

	it("asks the installer only for the fixtures' own tools", async () => {
		const requested: string[][] = [];
		await resolveFixtureProvenance(
			[...FIXTURES, { lang: "none", tools: [] }],
			{
				TOOLS: installer.TOOLS,
				getToolVerificationTimeout: installer.getToolVerificationTimeout,
				getAllToolStatuses: async (ids: string[]) => {
					requested.push(ids);
					return [];
				},
			},
			() => undefined,
		);
		expect(requested).toEqual([["kotlin-language-server", "yamllint"]]);
	});
});

describe("readLaunchedVersion (#6247)", () => {
	// Recurrence: a server with no `serverInfo.version` was stamped nothing,
	// so its upgrade never reset the nightly's night count. Each case is one
	// way a probe can launch a server; a wrong one stamps another program's
	// version (the interpreter's, or a surrounding project's).
	const tree = (files: Record<string, string>) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-launched-"));
		for (const [name, body] of Object.entries(files)) {
			fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
			fs.writeFileSync(path.join(root, name), body);
		}
		return root;
	};
	const manifest = (name: string, version: string) =>
		JSON.stringify({ name, version });
	const read = (command: string, args: string[] = [], output?: string) => {
		const ran: string[] = [];
		const result = readLaunchedVersion(
			{ command, args },
			installer,
			(binary) => {
				ran.push(binary ?? "");
				return output;
			},
		);
		return { result, ran };
	};

	it("reads the installed package behind a node script, scoped or not", () => {
		const root = tree({
			"package.json": manifest("surrounding-project", "0.0.1"),
			"node_modules/@scope/ls/package.json": manifest("@scope/ls", "1.2.3"),
			"node_modules/@scope/ls/bin/ls.js": "",
		});
		const script = path.join(root, "node_modules/@scope/ls/bin/ls.js");
		expect(read("/usr/bin/node", [script])).toEqual({
			result: { source: "package", package: "@scope/ls", version: "1.2.3" },
			ran: [],
		});
		fs.rmSync(root, { recursive: true, force: true });
	});

	it.skipIf(process.platform === "win32")(
		"follows a .bin symlink to the package that owns it",
		() => {
			const root = tree({
				"node_modules/ls/package.json": manifest("ls", "4.5.6"),
				"node_modules/ls/cli.js": "",
				"node_modules/.bin/.keep": "",
			});
			const shim = path.join(root, "node_modules/.bin/ls-server");
			fs.symlinkSync("../ls/cli.js", shim);
			expect(read(shim).result).toMatchObject({ version: "4.5.6" });
			fs.rmSync(root, { recursive: true, force: true });
		},
	);

	it("runs the version command of a registry binary, date releases included", () => {
		expect(read("/x/bin/marksman", [], "2026-02-08\n").result).toEqual({
			source: "version-command",
			version: "2026-02-08",
		});
		expect(read("gleam", ["lsp"], "gleam 1.11.0\n").result).toEqual({
			source: "version-command",
			version: "1.11.0",
		});
	});

	it("never takes a version from a surrounding project or an interpreter", () => {
		const root = tree({
			"package.json": manifest("surrounding-project", "0.0.1"),
			"fake-server.mjs": "",
		});
		const unknown = {
			result: { unknown: "no installed package or version command" },
			ran: [],
		};
		expect(
			read("node", [path.join(root, "fake-server.mjs")], "v24.0.0"),
		).toEqual(unknown);
		expect(read("java", ["-jar", "server.jar"], "21.0.1")).toEqual(unknown);
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("says why a version stays unknown", () => {
		expect(read("gleam", [], undefined).result).toEqual({
			unknown: "version command gave no version",
		});
		expect(readLaunchedVersion(undefined, installer)).toEqual({
			unknown: "no launch command",
		});
	});
});
