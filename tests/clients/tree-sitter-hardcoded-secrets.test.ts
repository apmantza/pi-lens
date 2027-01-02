// Recurrence: #6608. `check_secret_pattern` tested substrings of a variable
// name, so the blocking rule flagged `author: str = ""`.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type TreeSitterQuery,
	TreeSitterQueryLoader,
} from "../../clients/tree-sitter-query-loader.js";
import { getSharedTreeSitterClient } from "../../clients/tree-sitter-shared.js";
import { removeTempDirSync } from "./test-utils.js";

const RULES = {
	python: {
		id: "python-hardcoded-secrets",
		ext: "py",
		source: (name: string, value: string) => `${name} = ${value}\n`,
	},
	go: {
		id: "go-hardcoded-secrets",
		ext: "go",
		source: (name: string, value: string) =>
			`package m\nfunc f() {\n\t${name} := ${value}\n}\n`,
	},
	ruby: {
		id: "ruby-hardcoded-secrets",
		ext: "rb",
		source: (name: string, value: string) => `${name} = ${value}\n`,
	},
	c: {
		id: "c-hardcoded-secrets",
		ext: "c",
		source: (name: string, value: string) =>
			`const char *${name} = ${value};\n`,
	},
} as const;
type Lang = keyof typeof RULES;
const LANGS = Object.keys(RULES) as Lang[];

let dir: string;
let seq = 0;
let loaded: ReadonlyMap<string, TreeSitterQuery[]>;
beforeAll(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-secrets-"));
	loaded = await new TreeSitterQueryLoader().loadQueries(process.cwd());
});
afterAll(() => removeTempDirSync(dir));

async function flagged(lang: Lang, source: string): Promise<string[]> {
	const rule = RULES[lang];
	const query = loaded.get(lang)?.find((q) => q.id === rule.id);
	expect(query, `missing query ${rule.id}`).toBeTruthy();
	const file = path.join(dir, `s${seq++}.${rule.ext}`);
	fs.writeFileSync(file, source, "utf-8");
	const matches = await getSharedTreeSitterClient()!.runQueryOnFile(
		query!,
		file,
		lang,
	);
	return matches.map((m) => m.captures.VARNAME);
}

// One file per name: the client caps matches per file.
async function flaggedNames(
	lang: Lang,
	names: string[],
	value = '"hunter2x"',
): Promise<string[]> {
	const out: string[] = [];
	for (const name of names) {
		out.push(...(await flagged(lang, RULES[lang].source(name, value))));
	}
	return out;
}

const QUIET = [
	"author",
	"author_name",
	"authority",
	"authored_by",
	"authenticate_url",
	"authorName",
	"tokenizer",
	"tokenize",
	"tokenizerName",
	"secretary",
	"passwordless",
	"passwordless_login",
	"secretariat",
	"tokenization",
	"tokenizing",
	"tokenised",
	"secretaries",
	"auth_type",
	"auth_url",
	"auth_uri",
	"token_type",
	"token_url",
	"password_field",
	"password_file",
	"secret_name",
	"secret_path",
	"token_pattern",
];
const FIRE = [
	"password",
	"db_password",
	"dbPassword",
	"passwd",
	"rootpasswd",
	"api_key",
	"apikey",
	"apiKey",
	"APIKey",
	"api_secret",
	"apisecret",
	"client_secret",
	"clientsecret",
	"private_key",
	"privatekey",
	"privateKey",
	"access_token",
	"accesstoken",
	"auth_token",
	"authtoken",
	"authToken",
	"github_token",
	"githubToken2",
	"credentials",
	"secretkey",
	"secret_key",
	"aws_secretaccesskey",
	"passwordHash",
	"api_keys",
	"tokens",
	"auth",
	"basic_auth",
	"basicauth",
	"OAuth",
	"authorization",
	"authkey",
	"auth_header",
	// Fired before #6608 and must keep firing: mixed case and joined names.
	"passWord",
	"PassWord",
	"dbPassWord",
	"APIkey",
	"passWd",
	"authentication",
	"authentication_key",
	"authenticationkey",
	"passwordconfirm",
	"passwordprod",
	"apikeyprod",
	"privatekeypem",
	"credentialsjson",
	"secretb64",
	"tokenprod",
	"tokenissuer",
	"bearerauth",
	"dbauth",
];

describe("hardcoded-secrets rules (#6608)", () => {
	it("stays quiet on the reporter's class body", async () => {
		expect(
			await flagged("python", 'class Book:\n    author: str = ""\n'),
		).toEqual([]);
	});

	it.each(LANGS)(
		"%s: a name that only contains a secret word is quiet",
		async (lang) => {
			expect(await flaggedNames(lang, QUIET)).toEqual([]);
		},
	);

	it.each(LANGS)("%s: a secret name still fires", async (lang) => {
		// Ruby parses a capitalized name as `constant`, which the query skips.
		const names =
			lang === "ruby" ? FIRE.filter((n) => !/^[A-Z]/.test(n)) : FIRE;
		expect(await flaggedNames(lang, names)).toEqual(names);
	});

	it.each([
		["python", '""'],
		["python", '"   "'],
		["python", "''"],
		["python", 'b""'],
		["python", '""""""'],
		["python", 'f"{user}{suffix!r}"'],
		["python", 'f"{user} {suffix}"'],
		["go", '""'],
		["go", '"  "'],
		["ruby", "''"],
		["ruby", "%q{ }"],
		["ruby", '"#{user}#{suffix}"'],
		["c", '""'],
		["c", 'L"  "'],
	] as [Lang, string][])(
		"%s: a value with no literal text (%s) is quiet",
		async (lang, value) => {
			expect(await flaggedNames(lang, ["password"], value)).toEqual([]);
		},
	);

	it.each([
		["python", 'f"Bearer {user}"'],
		["python", 'rb"""x"""'],
		["python", '"{{}}"'],
		["go", '"\\n"'],
		["ruby", '"a#{user}"'],
		["c", 'L"x"'],
	] as [Lang, string][])(
		"%s: a value with literal text (%s) fires",
		async (lang, value) => {
			expect(await flaggedNames(lang, ["password"], value)).toEqual([
				"password",
			]);
		},
	);

	it.each([
		["python", "f\"{x or 'hunter2'}\""],
		["python", "f\"{'hunter2'}\""],
		["python", "f\"{os.getenv('PW', 'hunter2')}\""],
		["python", "f\"{x if y else 'hunter2'}\""],
		["ruby", "\"#{ENV['PW'] || 'hunter2'}\""],
		["ruby", "\"#{ENV.fetch('PW') { 'hunter2' }}\""],
	] as [Lang, string][])(
		"%s: a literal fallback inside an interpolation (%s) fires",
		async (lang, value) => {
			expect(await flaggedNames(lang, ["password"], value)).toEqual([
				"password",
			]);
		},
	);

	it.each([
		["python", "f\"{os.environ['PW']}\""],
		["python", "f\"{getenv('PW')}\""],
		["python", "f\"{x or ''}\""],
		["ruby", "\"#{ENV['PW']}\""],
		["ruby", "\"#{ENV.fetch('PW')}\""],
	] as [Lang, string][])(
		"%s: a lookup key inside an interpolation (%s) is quiet",
		async (lang, value) => {
			expect(await flaggedNames(lang, ["password"], value)).toEqual([]);
		},
	);

	// Recurrence: #6610 review. The walk of an interpolation had no depth limit,
	// so a deep one overflowed the stack and lost the file's other findings.
	it.each([
		["a sum", `f"{${"x+".repeat(10_000)}x}"`],
		["brackets", `f"{${"(".repeat(10_000)}x${")".repeat(10_000)}}"`],
	])("reports the next secret after %s 10,000 deep", async (_shape, value) => {
		expect(
			await flagged("python", `password = ${value}\ntoken = "hunter2x"\n`),
		).toEqual(["password", "token"]);
	});

	it("stays quiet on a sum of 30 variables", async () => {
		const value = `f"{${"x+".repeat(29)}x}"`;
		expect(await flaggedNames("python", ["password"], value)).toEqual([]);
	});
});
