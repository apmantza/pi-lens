// real-home: read-only PATH probe for the maintainer's managed taplo and htmlhint (`~/.pi-lens/bin`, `~/.pi-lens/tools/node_modules/.bin`); the pinned home has no managed tools tree, so without the real home the suite skips on the one host that has them.
/**
 * #6558: taplo and htmlhint read their file argument as a glob, so a bracketed
 * name matched nothing and read clean. Real binaries: PATH, or the developer's
 * managed store. The setup pins HOME, so the store is found through passwd and
 * reaches the product's own resolution through PATH. Nothing is downloaded.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import htmlhint from "../../../../clients/dispatch/runners/htmlhint.js";
import taplo from "../../../../clients/dispatch/runners/taplo.js";
import { formatFile, taploFormatter } from "../../../../clients/formatters.js";
import { getToolPath } from "../../../../clients/installer/index.js";
import {
	resetProjectTrust,
	setProjectTrustState,
} from "../../../../clients/project-trust.js";
import { makeRunnerCtx } from "../../../support/runner-ctx.js";
import { setupTestEnvironment } from "../../test-utils.js";

const store = path.join(os.userInfo().homedir, ".pi-lens");
const savedPath = process.env.PATH;
// npx puts this repository's own npm taplo on PATH. It fails the product's
// version check, so it is not the real binary these cases need.
const ownBin = path.resolve("node_modules/.bin");
process.env.PATH = [
	...(savedPath ?? "").split(path.delimiter).filter((dir) => dir !== ownBin),
	path.join(store, "bin"),
	path.join(store, "tools", "node_modules", ".bin"),
].join(path.delimiter);
afterAll(() => {
	if (savedPath === undefined) delete process.env.PATH;
	else process.env.PATH = savedPath;
});

// Named by the operator, so no project config is needed to agree on it.
const named = { ...taploFormatter, named: true as const };
const TAPLO = await getToolPath("taplo");
const HTMLHINT = await getToolPath("htmlhint");
const NPM_TAPLO = path.resolve("node_modules/@taplo/cli/dist/cli.js");
const NAMES = ["plain", "notes (1)", "app/(m)/x", "{a,b}", "[id]"];

let env: ReturnType<typeof setupTestEnvironment>;
beforeEach(() => {
	env = setupTestEnvironment("pi-lens-glob-names-");
});
afterEach(() => env.cleanup());

function plant(relative: string, content: string): string {
	const filePath = path.join(env.tmpDir, relative);
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content);
	return filePath;
}

describe.skipIf(!TAPLO)("real taplo and glob-like names", () => {
	it.each(NAMES)("check reports the duplicate key in %s.toml", async (name) => {
		const filePath = plant(`${name}.toml`, "a = 1\na = 2\n");
		const result = await taplo.run(makeRunnerCtx(filePath, env.tmpDir));
		expect(result.diagnostics.map((d) => [d.message, d.line])).toEqual([
			["conflicting keys", 2],
		]);
	});

	it.each(NAMES)("fmt formats %s.toml", async (name) => {
		const filePath = plant(`${name}.toml`, "a=1\n");
		const result = await formatFile(filePath, named);
		expect(result.error).toBeUndefined();
		expect(result.outcome).toBe("formatted");
		expect(fs.readFileSync(filePath, "utf8")).toBe("a = 1\n");
	});

	// The config's include is globbed under the root, past any argument escape.
	it("says it read nothing under a bracketed root with an include", async () => {
		plant("[slug]/taplo.toml", 'include = ["**/*.toml"]\n');
		const filePath = plant("[slug]/x.toml", "a=1\na=2\n");
		const cwd = path.dirname(filePath);

		const check = await taplo.run(makeRunnerCtx(filePath, cwd));
		expect(check.status).toBe("skipped");
		expect(check.skipReason).toBe("no-files-matched");

		const fmt = await formatFile(filePath, named);
		expect(fmt.outcome).toBe("skipped");
		expect(fmt.error).toBe("taplo: read no file");
		expect(fs.readFileSync(filePath, "utf8")).toBe("a=1\na=2\n");
	});
});

// The project's own taplo wins over the managed one. npm `@taplo/cli` 0.7.0 (a
// devDependency, so present on every host) also globs `( )`, `{ }` and `|`,
// which the managed 0.10.0 reads as plain characters.
// lane: Unit tests (Linux, macOS); the project binary planted here is a shell shim.
describe.skipIf(process.platform === "win32")(
	"npm taplo 0.7.0 and glob-like names",
	() => {
		beforeEach(() => {
			setProjectTrustState("trusted");
			plant("package.json", "{}\n");
			const shim = plant(
				"node_modules/.bin/taplo",
				`#!/bin/sh\nexec '${process.execPath}' '${NPM_TAPLO}' "$@"\n`,
			);
			fs.chmodSync(shim, 0o755);
		});
		afterEach(() => resetProjectTrust());

		it.each(["notes (1)", "app/(m)/x", "{a,b}", "[id]", "@(a)", "a|b"])(
			"check reads %s.toml, not the siblings it matches as a glob",
			async (name) => {
				for (const sibling of ["a", "b", "i"])
					plant(`${sibling}.toml`, "z = 1\n");
				const filePath = plant(`${name}.toml`, "a = 1\na = 2\n");
				const result = await taplo.run(makeRunnerCtx(filePath, env.tmpDir));
				expect(result.diagnostics.map((d) => [d.message, d.line])).toEqual([
					["conflicting keys", 2],
				]);
			},
		);

		// It turns a backslash into a separator under any escape.
		it("says it read nothing for a name with a backslash", async () => {
			const filePath = plant("back\\slash.toml", "a = 1\na = 2\n");
			const result = await taplo.run(makeRunnerCtx(filePath, env.tmpDir));
			expect(result.skipReason).toBe("no-files-matched");
		});
	},
);

describe.skipIf(!HTMLHINT)("real htmlhint and glob-like names", () => {
	it.each([...NAMES, "@(a)"])(
		"reports the finding in %s.html",
		async (name) => {
			const filePath = plant(`${name}.html`, "<DIV></DIV>\n");
			const result = await htmlhint.run(makeRunnerCtx(filePath, env.tmpDir));
			expect(result.status).toBe("failed");
			expect(
				result.diagnostics.map((d) => [d.rule, d.filePath]),
			).toContainEqual(["tagname-lowercase", filePath]);
		},
	);
});
