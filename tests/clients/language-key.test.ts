import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	INTERPRETER_LANGUAGES,
	languageForInterpreter,
	parseLanguageKey,
	resolveFileLanguage,
	resolveLanguageKey,
	SHELL_DIALECT_KEYS,
} from "../../clients/language-key.js";
import { LANGUAGES } from "../../clients/language-registry.js";
import { readRegularFileHead } from "../../clients/bounded-file-read.js";

let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-language-key-"));
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

function write(name: string, content: string): string {
	const file = path.join(dir, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	return file;
}

describe("parseLanguageKey", () => {
	it("accepts every registry language id", () => {
		for (const { id } of LANGUAGES)
			expect(parseLanguageKey(id)).toEqual({ language: id });
	});

	it("accepts a shell dialect key as a dialect of shell", () => {
		expect(parseLanguageKey("zsh")).toEqual({
			language: "shell",
			dialect: "zsh",
		});
	});

	it("refuses a dispatch kind, an old-style key, and anything unknown", () => {
		expect(parseLanguageKey("jsts")).toBeUndefined();
		expect(parseLanguageKey("shell:zsh")).toBeUndefined();
		expect(parseLanguageKey("toString")).toBeUndefined();
		expect(parseLanguageKey("")).toBeUndefined();
	});

	it("keeps every dialect key apart from the registry's ids", () => {
		const ids = new Set<string>(LANGUAGES.map((entry) => entry.id));
		for (const key of SHELL_DIALECT_KEYS) expect(ids.has(key)).toBe(false);
	});
});

describe("resolveLanguageKey — by name", () => {
	it("answers the registry id, its kind, and the name as evidence", () => {
		expect(resolveLanguageKey(write("a.ts", "export {};\n"))).toEqual({
			language: "typescript",
			kind: "jsts",
			languageSource: "name",
			candidates: ["typescript"],
		});
		expect(resolveLanguageKey(write("b.py", "x = 1\n")).candidates).toEqual([
			"python",
		]);
	});

	it("keeps distinct registry languages apart where dispatch shares a kind", () => {
		expect(resolveLanguageKey(write("a.c", "int x;\n")).language).toBe("c");
		expect(resolveLanguageKey(write("a.cpp", "int x;\n")).language).toBe("cpp");
		expect(resolveLanguageKey(write("a.js", "1;\n")).language).toBe(
			"javascript",
		);
	});

	it("answers nothing for an unplaced file", () => {
		expect(resolveLanguageKey(write(".zshrc", "setopt x\n"))).toEqual({
			language: undefined,
			candidates: [],
		});
	});
});

describe("resolveLanguageKey — shell dialects", () => {
	it("takes the extension's dialect for a .zsh file it cannot read", () => {
		const key = resolveLanguageKey(path.join(dir, "missing.zsh"));
		expect(key.dialect).toEqual({ dialect: "zsh", source: "extension" });
		expect(key.candidates).toEqual(["zsh", "shell"]);
	});

	it("puts the dialect key ahead of shell, from a shebang over the extension", () => {
		const key = resolveLanguageKey(write("deploy.sh", "#!/usr/bin/env zsh\n"));
		expect(key.dialect).toEqual({ dialect: "zsh", source: "shebang" });
		expect(key.candidates).toEqual(["zsh", "shell"]);
	});

	it("takes the dialect from a shellcheck directive over the shebang", () => {
		const key = resolveLanguageKey(
			write("x.sh", "#!/bin/bash\n# shellcheck shell=dash\n"),
		);
		expect(key.dialect).toEqual({ dialect: "dash", source: "directive" });
		expect(key.candidates).toEqual(["dash", "shell"]);
	});

	it("reads a dialect-bearing extension as extension evidence", () => {
		expect(resolveLanguageKey(write("x.zsh", "echo\n")).candidates).toEqual([
			"zsh",
			"shell",
		]);
		expect(resolveLanguageKey(write("x.bash", "echo\n")).dialect).toEqual({
			dialect: "bash",
			source: "extension",
		});
	});

	it("reports a bare .sh as the resolver's bash default", () => {
		expect(resolveLanguageKey(write("x.sh", "echo\n")).dialect).toEqual({
			dialect: "bash",
			source: "default",
		});
	});

	it("gives a name-classified Makefile no dialect key", () => {
		const key = resolveLanguageKey(write("Makefile", "all:\n\techo\n"));
		expect(key.language).toBe("shell");
		expect(key.dialect).toBeUndefined();
		expect(key.candidates).toEqual(["shell"]);
	});
});

describe("readRegularFileHead — never blocks, reads regular files only", () => {
	it("reads the head of a regular file and says whether the budget filled", () => {
		expect(readRegularFileHead(write("x.sh", "#!/bin/zsh\necho\n"), 4)).toEqual(
			{ text: "#!/b", filled: true },
		);
		expect(readRegularFileHead(write("y.sh", "#!/bin/zsh\n"), 64)).toEqual({
			text: "#!/bin/zsh\n",
			filled: false,
		});
	});

	it("answers null for a missing path and a directory", () => {
		expect(readRegularFileHead(path.join(dir, "missing"), 16)).toBeNull();
		expect(readRegularFileHead(dir, 16)).toBeNull();
	});
});

describe.skipIf(process.platform === "win32")(
	"readRegularFileHead — device files",
	() => {
		it("answers null for a character device, which reads no file head", () => {
			expect(readRegularFileHead("/dev/null", 16)).toBeNull();
		});
	},
);

describe("resolveFileLanguage — shebang fallback for extensionless files", () => {
	it.each([
		["#!/usr/bin/env python3\n", "python"],
		["#!/usr/bin/python3.12 -u\n", "python"],
		["#!/usr/bin/env node\n", "javascript"],
		["#!/usr/bin/env -S deno run --allow-read\n", "typescript"],
		["#!/usr/bin/env bun\n", "javascript"],
		["#!/bin/bash\n", "shell"],
		["#!/usr/bin/env ruby\n", "ruby"],
		["#!/usr/bin/env perl\n", "perl"],
		["#!/usr/bin/env fish\n", "fish"],
	])("places %j as %s", (shebang, language) => {
		const resolved = resolveFileLanguage(write("script", `${shebang}body\n`));
		expect(resolved?.entry.id).toBe(language);
		expect(resolved?.source).toBe("shebang");
	});

	it("climbs from a shell shebang to the dialect key, then shell", () => {
		const key = resolveLanguageKey(write("bin/deploy", "#!/bin/zsh\necho\n"));
		expect(key).toMatchObject({
			language: "shell",
			languageSource: "shebang",
			dialect: { dialect: "zsh", source: "shebang" },
		});
		expect(key.candidates).toEqual(["zsh", "shell"]);
	});

	it("never consults the shebang of a file with an extension", () => {
		expect(
			resolveFileLanguage(write("notes.txt", "#!/usr/bin/env python3\n")),
		).toBeUndefined();
		expect(
			resolveFileLanguage(write("tool.rb", "#!/usr/bin/env python3\n"))?.entry
				.id,
		).toBe("ruby");
	});

	it("leaves no shebang, a later line, or an unknown interpreter unplaced", () => {
		expect(resolveFileLanguage(write("README", "hello\n"))).toBeUndefined();
		expect(
			resolveFileLanguage(write("later", "\n#!/usr/bin/env python3\n")),
		).toBeUndefined();
		expect(
			resolveFileLanguage(write("tool", "#!/usr/bin/env uv run --script\n")),
		).toBeUndefined();
	});

	it("keeps a name-classified file on the registry's answer", () => {
		expect(
			resolveFileLanguage(write("Dockerfile", "#!/usr/bin/env python3\n"))
				?.entry.id,
		).toBe("dockerfile");
	});

	it("strips a trailing version from the interpreter name", () => {
		expect(languageForInterpreter("python3.11")).toBe("python");
		expect(languageForInterpreter("pypy3")).toBe("python");
		expect(languageForInterpreter("lua5.4")).toBe("lua");
		expect(languageForInterpreter("Rscript")).toBe("r");
		expect(languageForInterpreter("awk")).toBeUndefined();
		// Raku, not a Perl version (#195 review). The dotted form strips to
		// `perl` unless the name is checked before its version is removed.
		expect(languageForInterpreter("perl6")).toBeUndefined();
		expect(languageForInterpreter("perl6.0")).toBeUndefined();
		expect(
			resolveFileLanguage(write("raku", "#!/usr/bin/env perl6.0\n")),
		).toBeUndefined();
	});

	it("maps every interpreter onto a registry language", () => {
		const ids = new Set<string>(LANGUAGES.map((entry) => entry.id));
		for (const [name, language] of INTERPRETER_LANGUAGES) {
			expect(ids.has(language), `${name} -> ${language}`).toBe(true);
			// BusyBox places a file only with a shell applet (#195 review G1).
			const firstArg = name === "busybox" ? "sh" : undefined;
			expect(languageForInterpreter(name, firstArg)).toBe(language);
		}
	});

	it("documents exactly the interpreters the map holds", () => {
		const doc = fs.readFileSync(
			path.resolve(import.meta.dirname, "../../docs/languages.md"),
			"utf8",
		);
		const section =
			doc.split("### First lines that set a language")[1]?.split("\n### ")[0] ??
			"";
		const documented = new Set<string>();
		for (const line of section.split("\n")) {
			const first = /^\| (.+?) \|/.exec(line)?.[1];
			if (!first || first === "Program") continue;
			for (const name of first.matchAll(/`([^`]+)`/g))
				documented.add(name[1]?.toLowerCase() ?? "");
		}
		const byCodeUnit = (a: string, b: string): number =>
			a < b ? -1 : a > b ? 1 : 0;
		expect([...documented].sort(byCodeUnit)).toEqual(
			[...INTERPRETER_LANGUAGES.keys()].sort(byCodeUnit),
		);
	});
});

describe("resolveFileLanguage — busybox places only with a shell applet (#195 review G1)", () => {
	// BusyBox runs every applet, so `busybox awk` is awk, not a shell.
	it.each([
		["#!/bin/busybox sh\n", "shell"],
		["#!/bin/busybox ash\n", "shell"],
		["#!/usr/bin/env -S busybox awk -f\n", undefined],
		["#!/bin/busybox\n", undefined],
		["#!/bin/busybox1.36 awk\n", undefined],
	])("places %j as %s", (shebang, language) => {
		const resolved = resolveFileLanguage(write("script", `${shebang}body\n`));
		expect(resolved?.entry.id).toBe(language);
	});

	it("keeps a busybox shell applet on the busybox dialect", () => {
		expect(
			resolveLanguageKey(write("bin/run", "#!/bin/busybox sh\necho\n")),
		).toMatchObject({
			language: "shell",
			dialect: { dialect: "busybox", source: "shebang" },
			candidates: ["busybox", "shell"],
		});
	});
});

describe("resolveLanguageKey — a versioned shell interpreter (#195 review G2)", () => {
	it("keys a versioned shell shebang by the dialect its name strips to", () => {
		const key = resolveLanguageKey(write("bin/deploy5", "#!/bin/zsh5\necho\n"));
		expect(key).toMatchObject({
			language: "shell",
			dialect: { dialect: "zsh", source: "shebang" },
		});
		expect(key.candidates).toEqual(["zsh", "shell"]);
	});

	it("keeps a shellcheck directive ahead of a versioned shebang", () => {
		const key = resolveLanguageKey(
			write("bin/check5", "#!/bin/zsh5\n# shellcheck shell=dash\necho\n"),
		);
		expect(key.dialect).toEqual({ dialect: "dash", source: "directive" });
		expect(key.candidates).toEqual(["dash", "shell"]);
	});

	it("keeps a shebang that strips to no shell dialect under its own spelling", () => {
		// `python3` strips to `python`, which is no dialect key, so the `.sh` file
		// keeps the shebang's spelling (the false arm of the G2 strip).
		const key = resolveLanguageKey(
			write("bin/tool.sh", "#!/usr/bin/env python3\necho\n"),
		);
		expect(key.dialect).toEqual({ dialect: "python3", source: "shebang" });
	});
});

describe("shebang and dialect reads cut at their byte budget (#195 review G3)", () => {
	it("leaves unplaced a token the 256-byte read stops inside", () => {
		// `#!/` + 248 a's + `/node-unknown`: the read ends at `/node`, a prefix of another name.
		expect(
			resolveFileLanguage(write("cut", `#!/${"a".repeat(248)}/node-unknown\n`)),
		).toBeUndefined();
	});

	it("keeps a complete interpreter followed by arguments the read cuts", () => {
		const resolved = resolveFileLanguage(
			write("args", `#!/bin/sh -e ${"x".repeat(300)}\n`),
		);
		expect(resolved?.entry.id).toBe("shell");
	});

	it("keeps a complete interpreter whose delimiter is the last byte read", () => {
		// `sh` ends at a space, and that space is the 256th byte.
		const resolved = resolveFileLanguage(
			write("edge", `#!/bin/sh${" ".repeat(247)}`),
		);
		expect(resolved?.entry.id).toBe("shell");
	});

	it("keeps a complete interpreter in a file shorter than the budget", () => {
		expect(
			resolveFileLanguage(write("eof", "#!/usr/bin/env python3"))?.entry.id,
		).toBe("python");
	});

	it.each([
		["#!/usr/bin/env python3\n", "python"],
		["#!/bin/bash\n", "shell"],
	])(
		"keeps the shebang when the cut lands on a later no-space line: %j",
		(shebang, language) => {
			// The read ends inside the `z` run. The last line has no space, so its
			// cut token is empty, and the shebang line must stay. With a line start
			// of 0, the text is cut at the last space of the whole head. Here that
			// space sits in the shebang or does not exist, so the interpreter is lost.
			const file = write("long", `${shebang}${"z".repeat(300)}\n`);
			expect(resolveFileLanguage(file)?.entry.id).toBe(language);
		},
	);

	it("drops a shellcheck directive the 4 KB dialect read cuts", () => {
		const lead = "#!/bin/bash\n";
		// Pads one comment line so the directive's `da` is the last byte the 4 KB read keeps.
		const pad =
			4096 - "# shellcheck shell=da".length - lead.length - "# \n".length;
		const file = write(
			"cut.sh",
			`${lead}# ${"p".repeat(pad)}\n# shellcheck shell=dash\n`,
		);
		expect(resolveLanguageKey(file).dialect).toEqual({
			dialect: "bash",
			source: "shebang",
		});
	});
});
