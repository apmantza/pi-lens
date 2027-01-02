/**
 * #6637: what a project's config declares outside the project, for a server
 * that never names it. The setup no existing file has: a client object and
 * config files on disk, no server and no look.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clientOutsideRoots } from "../../../clients/lsp/outside-roots.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../clients/project-trust.js";
import { setupTestEnvironment } from "../test-utils.js";

let env: ReturnType<typeof setupTestEnvironment>;
let app: string;

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-outside-roots-");
	app = path.join(env.tmpDir, "app");
	fs.mkdirSync(app, { recursive: true });
	setProjectTrustState("trusted");
});

afterEach(() => {
	resetProjectTrust();
	env.cleanup();
});

function write(file: string, text: string): void {
	const full = path.join(app, file);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, text);
}

/** The folders and unreadable files, relative to the folder above the project. */
function read(serverId: string): { dirs: string[]; unreadable: string[] } {
	const roots = clientOutsideRoots({ serverId, root: app });
	const rel = (dir: string) => path.relative(env.tmpDir, dir);
	return {
		dirs: roots.filter((r) => !r.unreadable).map((r) => rel(r.registeredDir)),
		unreadable: roots
			.filter((r) => r.unreadable)
			.map((r) => rel(r.registeredDir)),
	};
}

const dirs = (...names: string[]) => ({ dirs: names, unreadable: [] });

describe("pyright's config", () => {
	it("reads extraPaths from pyrightconfig.json, with comments and environments", () => {
		write(
			"pyrightconfig.json",
			'{\n // why\n "extraPaths": ["../a", "src"],\n "executionEnvironments": [{"root": ".", "extraPaths": ["../b"]}]\n}\n',
		);
		expect(read("python")).toEqual(dirs("a", "b"));
	});

	it("reads [tool.pyright] and its execution environments from pyproject.toml", () => {
		write(
			"pyproject.toml",
			'[tool.pyright]\nextraPaths = [\n  "../a", # why\n  \'../b\',\n]\n[[tool.pyright.executionEnvironments]]\nroot = "."\nextraPaths = ["../c"]\n[tool.other]\nextraPaths = ["../no"]\n',
		);
		expect(read("python")).toEqual(dirs("a", "b", "c"));
	});

	it.each([
		["pyrightconfig.json", '{"extends": "conf/base.json"}'],
		["pyproject.toml", '[tool.pyright]\nextends = "conf/base.json"\n'],
	])("follows extends from %s, relative to each file", (file, text) => {
		write(file, text);
		write(
			"conf/base.json",
			'{"extends": "more.toml", "extraPaths": ["../../a"]}',
		);
		// A loop back to the first file ends.
		write(
			"conf/more.toml",
			`[tool.pyright]\nextends = "../${file}"\nextraPaths = ["../../b"]\n`,
		);
		// pyright 1.1.414: the extending file's key replaces the base's.
		expect(read("python")).toEqual(dirs("a"));
	});

	it.each([
		["{}", ["a", "b"]],
		['{"extraPaths": ["../c"]}', ["c", "b"]],
		['{"executionEnvironments": [{"extraPaths": ["../c"]}]}', ["a", "c"]],
		['{"extraPaths": [], "executionEnvironments": []}', []],
		['{"extraPaths": "../c"}', ["a", "b"]],
	])("a key in %s replaces the base's key", (child, expected) => {
		write(
			"base.json",
			'{"extraPaths": ["../a"], "executionEnvironments": [{"extraPaths": ["../b"]}]}',
		);
		write(
			"pyrightconfig.json",
			JSON.stringify({ ...JSON.parse(child), extends: "base.json" }),
		);
		expect(read("python").dirs).toEqual(expected);
	});

	it.each([
		["", ["a", "b"]],
		['extraPaths = ["../c"]\n', ["c", "b"]],
		["executionEnvironments = []\n", ["a"]],
		[
			'[[tool.pyright.executionEnvironments]]\nroot = "."\nextraPaths = ["../c"]\n[[tool.pyright.executionEnvironments]]\nroot = "x"\nextraPaths = ["../d"]\n',
			["a", "c", "d"],
		],
	])("a TOML key in %j replaces the base's key", (child, expected) => {
		write(
			"base.json",
			'{"extraPaths": ["../a"], "executionEnvironments": [{"extraPaths": ["../b"]}]}',
		);
		write("pyproject.toml", `[tool.pyright]\nextends = "base.json"\n${child}`);
		expect(read("python").dirs).toEqual(expected);
	});

	// Recurrence: `false` emptied the base's list, and nothing said so.
	it("keeps the base's environments beside a TOML value that is no list", () => {
		write("base.json", '{"executionEnvironments": [{"extraPaths": ["../b"]}]}');
		write(
			"pyproject.toml",
			'[tool.pyright]\nextends = "base.json"\nexecutionEnvironments = false\n',
		);
		expect(read("python")).toEqual({
			dirs: ["b"],
			unreadable: [path.join("app", "pyproject.toml")],
		});
	});

	// Recurrence: a base it had read was also reported as a form it cannot read.
	it("reports nothing for a base whose name holds extraPaths", () => {
		write("extraPaths-base.json", '{"extraPaths": ["../a"]}');
		write(
			"pyproject.toml",
			'[tool.pyright]\nextends = "extraPaths-base.json"\n',
		);
		expect(read("python")).toEqual(dirs("a"));
	});

	it("says nothing for an extends base that is not there", () => {
		write("pyrightconfig.json", '{"extends": "absent.json"}');
		expect(read("python")).toEqual(dirs());
	});

	it("reads an escaped backslash in a double-quoted path", () => {
		write("pyproject.toml", '[tool.pyright]\nextraPaths = ["../a\\\\b"]\n');
		expect(read("python").dirs).toEqual([expect.stringContaining("a\\b")]);
	});

	// Recurrence: another tool's array table read as a pyright entry.
	it("leaves another tool's array table alone", () => {
		write("pyproject.toml", '[[tool.other.list]]\nextraPaths = ["../no"]\n');
		expect(read("python")).toEqual(dirs());
	});

	it("ignores pyproject.toml beside a pyrightconfig.json, as pyright does", () => {
		write("pyrightconfig.json", "{}");
		write("pyproject.toml", '[tool.pyright]\nextraPaths = ["../a"]\n');
		expect(read("python")).toEqual(dirs());
	});

	// A form that is not read must never look like "no outside folder".
	it.each([
		["pyrightconfig.json", "{"],
		["pyrightconfig.json", '{"extends": ["base.json"]}'],
		["pyrightconfig.json", '{"extraPaths": "../a"}'],
		["pyrightconfig.json", '["../a"]'],
		["pyrightconfig.json", '{"executionEnvironments": {}}'],
		["pyproject.toml", "[tool.pyright]\nextraPaths = [ROOT]\n"],
		["pyproject.toml", '[tool]\npyright = { extraPaths = ["../a"] }\n'],
		[
			"pyproject.toml",
			'[tool.pyright]\nexecutionEnvironments = [{ extraPaths = ["../a"] }]\n',
		],
		["pyproject.toml", '[tool]\npyright.extraPaths = ["../a"]\n'],
	])("reports %s holding %s as unreadable", (file, text) => {
		write(file, text);
		expect(read("python")).toEqual({
			dirs: [],
			unreadable: [path.join("app", file)],
		});
	});
});

describe("gopls's config", () => {
	it("reads local replaces and use folders, members included", () => {
		write(
			"go.work",
			"go 1.22\n\nuse (\n\t. // here\n\t../member\n)\nreplace example.com/w => ../w\n",
		);
		write(
			"go.mod",
			"module example.com/app\nrequire (\n\texample.com/dep v0.0.0\n)\nreplace (\n\texample.com/dep v0.0.0 => ../dep\n\texample.com/net => example.com/fork v1.2.0\n)\n",
		);
		write(
			"../member/go.mod",
			"module example.com/member\nreplace example.com/x => ../x\n",
		);
		expect(read("go")).toEqual(dirs("member", "w", "dep", "x"));
	});

	// Recurrence: a Windows checkout's go.mod read as unreadable.
	it("reads CRLF lines and a comment with no space", () => {
		write(
			"go.mod",
			"// head\r\nmodule m\r\nreplace a => ../a //why\r\n//tail\r\n",
		);
		expect(read("go")).toEqual(dirs("a"));
	});

	// Recurrence: `go` reads `use member` as a folder; it was dropped.
	it("reads a use entry without ./ as a folder", () => {
		write("go.work", "go 1.22\nuse member\n");
		write("member/go.mod", "module m\nreplace a => ../../a\n");
		expect(read("go")).toEqual(dirs("a"));
	});

	it.each([
		"replace example.com/dep => example.com/fork\n",
		'use "../a"\n',
		'replace example.com/dep => "../a dep"\n',
		"replace example.com/dep ../dep\n",
		"replace example.com/dep => ../dep v1.0.0 extra\n",
		"replacement example.com/dep => ../dep\n",
	])("reports a line it does not know: %s", (line) => {
		write("go.mod", "module example.com/app\n" + line);
		expect(read("go")).toEqual({
			dirs: [],
			unreadable: [path.join("app", "go.mod")],
		});
	});
});

// Recurrence: a config that cannot be opened read as "names no folder".
describe("a config file that cannot be read", () => {
	it.each([
		["python", "pyrightconfig.json"],
		["go", "go.mod"],
	])("reports %s's %s", (serverId, file) => {
		fs.mkdirSync(path.join(app, file));
		expect(read(serverId)).toEqual({
			dirs: [],
			unreadable: [path.join("app", file)],
		});
	});
});

describe("when the config is read", () => {
	// Recurrence: a list kept from before an edit of the config.
	it("reads it again after it changes", () => {
		write("go.mod", "module m\nreplace a => ../a\n");
		expect(read("go")).toEqual(dirs("a"));
		write("go.mod", "module m\nreplace a => ../bbbb\n");
		expect(read("go")).toEqual(dirs("bbbb"));
	});

	// An untrusted project gets what it got before: nothing from its config.
	it("reads nothing for an untrusted project or another server", () => {
		write("go.mod", "module m\nreplace a => ../a\n");
		expect(read("rust")).toEqual(dirs());
		setProjectTrustState("untrusted");
		expect(read("go")).toEqual(dirs());
	});
});
