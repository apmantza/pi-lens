import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { redactSecrets } from "../../../clients/redact/secrets.js";

const JWT = [
	"ey",
	"JhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_value",
].join("");
const JWE = ["ey", "JhbGciOiJIUzI1NiJ9..aXY.Y2lwaGVydGV4dA.dGFn"].join("");
const GITHUB_TOKEN = `ghp_${"a".repeat(36)}`;
const AWS_KEY = `AKIA${"A".repeat(16)}`;
/** One full PEM body line: 64 base64 characters, no secret of any kind. */
const KEY_LINE = "MIIEvQIBADAN".padEnd(62, "Ab1+/x") + "==";

function privateKeyBegin(label: string): string {
	return `-----BEGIN ${label}-----`;
}

function privateKeyEnd(label: string): string {
	return `-----END ${label}-----`;
}

function privateKeyBlock(label: string): string {
	return [privateKeyBegin(label), "secret", privateKeyEnd(label)].join("\n");
}

const cases = [
	{
		name: "GitHub token",
		secret: GITHUB_TOKEN,
		replacement: "[REDACTED:github-token]",
	},
	{
		name: "GitHub fine-grained token",
		secret: `github_pat_${"a".repeat(22)}_${"b".repeat(40)}`,
		replacement: "[REDACTED:github-token]",
	},
	{
		name: "AWS access key",
		secret: AWS_KEY,
		replacement: "[REDACTED:aws-access-key]",
	},
	{
		name: "AWS temporary access key",
		secret: `ASIA${"B".repeat(16)}`,
		replacement: "[REDACTED:aws-access-key]",
	},
	{
		name: "Slack token",
		secret: ["xox", "b-123456789012-123456789012-abcdefghijklmnop"].join(""),
		replacement: "[REDACTED:slack-token]",
	},
	{
		name: "Stripe secret key",
		secret: `sk_live_${"c".repeat(24)}`,
		replacement: "[REDACTED:stripe-key]",
	},
	{
		name: "Stripe restricted key",
		secret: `rk_test_${"d".repeat(24)}`,
		replacement: "[REDACTED:stripe-key]",
	},
	{
		name: "GitLab token",
		secret: `glpat-${"e".repeat(24)}`,
		replacement: "[REDACTED:gitlab-token]",
	},
	{
		name: "Google API key",
		secret: `AIza${"f".repeat(35)}`,
		replacement: "[REDACTED:google-api-key]",
	},
	{
		name: "Google OAuth secret",
		secret: `GOCSPX-${"g".repeat(28)}`,
		replacement: "[REDACTED:google-oauth-secret]",
	},
	{
		name: "SendGrid key",
		secret: `SG.${"h".repeat(22)}.${"i".repeat(43)}`,
		replacement: "[REDACTED:sendgrid-key]",
	},
	{
		name: "OpenAI project key",
		secret: `sk-proj-${"j".repeat(48)}`,
		replacement: "[REDACTED:openai-key]",
	},
	{
		name: "OpenAI service-account key",
		secret: `sk-svcacct-${"k".repeat(48)}`,
		replacement: "[REDACTED:openai-key]",
	},
	{
		name: "OpenAI legacy base62 key",
		secret: `sk-${"A1b2".repeat(12)}`,
		replacement: "[REDACTED:openai-key]",
	},
	{
		name: "JWT",
		secret: JWT,
		replacement: "[REDACTED:jwt]",
	},
	{
		name: "five-part JWE",
		secret: JWE,
		replacement: "[REDACTED:jwt]",
	},
];

describe("redactSecrets", () => {
	it.each(cases)("redacts a $name", (testCase) => {
		expect(redactSecrets(`before ${testCase.secret} after`)).toBe(
			`before ${testCase.replacement} after`,
		);
	});

	it("recognizes token prefixes inside hostile surrounding text", () => {
		expect(redactSecrets(`x${GITHUB_TOKEN}`)).toBe("x[REDACTED:github-token]");
		expect(redactSecrets(`_${AWS_KEY}`)).toBe("_[REDACTED:aws-access-key]");
		expect(redactSecrets(`a${JWT}`)).toBe("a[REDACTED:jwt]");
		const malformedSendGrid = `SG.zz${AWS_KEY}.${"x".repeat(44)}`;
		expect(redactSecrets(malformedSendGrid)).toBe(
			`SG.zz[REDACTED:aws-access-key].${"x".repeat(44)}`,
		);
		const failedJwtPrefix = ["ey", "Jaaaaa."].join("");
		expect(redactSecrets(`${failedJwtPrefix}${GITHUB_TOKEN}`)).toBe(
			`${failedJwtPrefix}[REDACTED:github-token]`,
		);
		const nestedJwt = ["ey", `Jaaaaa.key..${JWT}`].join("");
		expect(redactSecrets(nestedJwt)).toBe(
			`${["ey", "Jaaaaa.key.."].join("")}[REDACTED:jwt]`,
		);
	});

	it("redacts real OpenAI keys but never kebab-case identifiers", () => {
		// Hits: modern prefixes and a strict legacy base62 key (>=40 alnum, has a digit).
		expect(redactSecrets(`sk-proj-${"a".repeat(24)}`)).toBe(
			"[REDACTED:openai-key]",
		);
		expect(redactSecrets(`sk-svcacct-${"b".repeat(24)}`)).toBe(
			"[REDACTED:openai-key]",
		);
		const legacyKey = `sk-${"c3D4".repeat(12)}`;
		expect(redactSecrets(legacyKey)).toBe("[REDACTED:openai-key]");
		expect(redactSecrets(`token=${legacyKey} done`)).toBe(
			"token=[REDACTED:openai-key] done",
		);

		// Misses: kebab-case slugs (a '-' ends the base62 suffix well short of 40).
		for (const slug of [
			"sk-skeleton-loading-placeholder",
			"sk-button-large",
			"sk-proj-short",
		]) {
			expect(redactSecrets(slug)).toBe(slug);
		}
		// Miss: >=40 chars but no digit — legacy keys always carry digits.
		const noDigit = `sk-${"z".repeat(48)}`;
		expect(redactSecrets(noDigit)).toBe(noDigit);
		// Miss: has a digit but only 39 alnum chars — below the length bar.
		const tooShort = `sk-${"y".repeat(38)}7`;
		expect(redactSecrets(tooShort)).toBe(tooShort);
	});

	it("redacts complete and unterminated PEM private keys", () => {
		const pem = [
			privateKeyBegin("RSA PRIVATE KEY"),
			"c2VjcmV0LWtleS1tYXRlcmlhbA==",
			privateKeyEnd("RSA PRIVATE KEY"),
		].join("\n");

		expect(redactSecrets(`before ${pem} after`)).toBe(
			"before [REDACTED:private-key] after",
		);
		expect(
			redactSecrets(
				`before ${privateKeyBegin("OPENSSH PRIVATE KEY")}\n${KEY_LINE}`,
			),
		).toBe("before [REDACTED:private-key]");
	});

	it("redacts PEM blocks inside JSON-escaped text without corrupting JSON", () => {
		const serialized = JSON.stringify({
			message: `before ${privateKeyBegin("PRIVATE KEY")}\nsecret\n${privateKeyEnd("PRIVATE KEY")} after`,
		});
		const parsed = JSON.parse(redactSecrets(serialized)) as { message: string };

		expect(parsed.message).toBe("before [REDACTED:private-key] after");

		const unterminated = JSON.stringify({
			message: `before ${privateKeyBegin("PRIVATE KEY")}\n${KEY_LINE}`,
			after: true,
		});
		const unterminatedParsed = JSON.parse(redactSecrets(unterminated)) as {
			message: string;
			after: boolean;
		};
		expect(unterminatedParsed).toEqual({
			message: "before [REDACTED:private-key]",
			after: true,
		});
	});

	it("requires a valid JWT shape and preserves trailing dot segments", () => {
		const invalidJwt = ["ey", "Jaaaaa.."].join("");
		expect(redactSecrets(invalidJwt)).toBe(invalidJwt);
		expect(redactSecrets(`${JWT}.word`)).toBe("[REDACTED:jwt].word");
	});

	it("leaves benign text and public certificates untouched", () => {
		const benign = [
			"ghp_short",
			"AKIA_TOO_SHORT",
			["ey", "Jnot-a-jwt"].join(""),
			"sk-test-value",
			"-----BEGIN CERTIFICATE-----",
			"public material",
			"-----END CERTIFICATE-----",
		].join("\n");

		expect(redactSecrets(benign)).toBe(benign);
	});

	it("ends a token at the ASCII alphanumeric range edges", () => {
		for (const char of ["/", ":", "@", "[", "`", "{"]) {
			expect(redactSecrets(`${GITHUB_TOKEN}${char}tail`)).toBe(
				`[REDACTED:github-token]${char}tail`,
			);
		}
		expect(redactSecrets(`ghp_${"a".repeat(33)}0Zz`)).toBe(
			"[REDACTED:github-token]",
		);
	});

	it("treats non-ASCII characters as token terminators", () => {
		expect(redactSecrets(`${GITHUB_TOKEN}😀tail`)).toBe(
			"[REDACTED:github-token]😀tail",
		);
		expect(redactSecrets(`${GITHUB_TOKEN}é`)).toBe("[REDACTED:github-token]é");
		const tooShort = `ghp_${"a".repeat(19)}😀`;
		expect(redactSecrets(tooShort)).toBe(tooShort);
	});

	it("requires uppercase alphanumerics for AWS access keys", () => {
		expect(redactSecrets(`${AWS_KEY}bcd`)).toBe("[REDACTED:aws-access-key]bcd");
		expect(redactSecrets(`ASIA${"9".repeat(16)}😀`)).toBe(
			"[REDACTED:aws-access-key]😀",
		);
		const tooShort = `AKIA${"A".repeat(15)}z`;
		expect(redactSecrets(tooShort)).toBe(tooShort);
	});

	it("accepts only uppercase, digit and space characters in a PEM label", () => {
		expect(redactSecrets(privateKeyBlock("RSA PRIVATE KEY 2"))).toBe(
			"[REDACTED:private-key]",
		);

		for (const label of ["PRIVATE KEYÉ", "PRIVATE KEY😀", "Rsa PRIVATE KEY"]) {
			const rejected = `${privateKeyBegin(label)}\nsecret\n`;
			expect(redactSecrets(rejected)).toBe(rejected);
		}
	});

	it("keeps scanning for secrets after each replacement", () => {
		expect(redactSecrets(`${GITHUB_TOKEN},${AWS_KEY},${JWT}`)).toBe(
			"[REDACTED:github-token],[REDACTED:aws-access-key],[REDACTED:jwt]",
		);
		expect(redactSecrets(`ghp_short ${GITHUB_TOKEN}`)).toBe(
			"ghp_short [REDACTED:github-token]",
		);
		expect(redactSecrets(GITHUB_TOKEN)).toBe("[REDACTED:github-token]");
	});

	it("leaves ordinary Basic prose and code examples unchanged", () => {
		for (const text of [
			"Basic usage error",
			"Basic startup check complete",
			"password: string",
			"auth = check()",
			"Basic usage error: password: string expected for auth = check()",
		])
			expect(redactSecrets(text), text).toBe(text);
	});

	it("keeps quoted specific token markers and their surrounding quotes", () => {
		expect(redactSecrets('token="ghp_1234567890123456789012345"')).toBe(
			'token="[REDACTED:github-token]"',
		);
		expect(redactSecrets('token: "[REDACTED:github-token]"')).toBe(
			'token: "[REDACTED:github-token]"',
		);
	});

	it("walks past non-private PEM blocks to reach later private keys", () => {
		const cert = [
			"-----BEGIN CERTIFICATE-----",
			"public material",
			"-----END CERTIFICATE-----",
		].join("\n");
		const key = privateKeyBlock("PRIVATE KEY");

		expect(redactSecrets(`${cert}\n${key}\ntail`)).toBe(
			`${cert}\n[REDACTED:private-key]\ntail`,
		);
		expect(redactSecrets(`${key}\n${cert}\n${key}`)).toBe(
			`[REDACTED:private-key]\n${cert}\n[REDACTED:private-key]`,
		);
	});

	it("stops at an orphaned or mismatched PEM header", () => {
		const orphanBegin = "before -----BEGIN ";
		expect(redactSecrets(orphanBegin)).toBe(orphanBegin);

		const mismatchedEnd = [
			privateKeyBegin("PRIVATE KEY"),
			KEY_LINE,
			privateKeyEnd("OTHER KEY"),
		].join("\n");
		expect(redactSecrets(mismatchedEnd)).toBe(
			`[REDACTED:private-key]\n${privateKeyEnd("OTHER KEY")}`,
		);
	});

	it("handles large prefix-heavy non-matches without catastrophic backtracking", () => {
		const input = ["ey", "J-"].join("").repeat(32_000);
		const startedAt = performance.now();

		expect(redactSecrets(input)).toBe(input);
		expect(performance.now() - startedAt).toBeLessThan(1_000);
	});
});

// Recurrence prevented: a shape added for command output that also eats the
// placeholder or the word a doc line carries (#2804).
describe("npm tokens and marked values (#2804)", () => {
	const value = ["a1b2c3d4", "e5f6g7h8", "i9j0"].join("");
	const npm = ["npm", "_", "A1".repeat(18)].join("");

	it.each([
		["an npm token", `token ${npm}.`, "token [REDACTED:npm-token]."],
		[
			"a bearer value",
			`Authorization: Bearer ${value}\r\nnext`,
			"Authorization: Bearer [REDACTED:bearer-token]\r\nnext",
		],
		[
			"a lower-case bearer in JSON",
			`{"authorization":"bearer ${value}"}`,
			'{"authorization":"bearer [REDACTED:bearer-token]"}',
		],
		[
			"an .npmrc token",
			`//registry.npmjs.org/:_authToken=${value}\n`,
			"//registry.npmjs.org/:_authToken=[REDACTED:npm-auth-token]\n",
		],
		[
			"a quoted .npmrc token",
			`_authToken="${value}"`,
			'_authToken="[REDACTED:npm-auth-token]"',
		],
		[
			"a JWT after the marker keeps its kind",
			`Bearer ${JWT}`,
			"Bearer [REDACTED:jwt]",
		],
	])("replaces %s", (_name, text, expected) => {
		expect(redactSecrets(text)).toBe(expected);
	});

	it.each([
		"Authorization: Bearer <token>",
		"Authorization: Bearer ${TOKEN}",
		"Authorization: Bearer $TOKEN",
		"Bearer YOUR_API_TOKEN_GOES_HERE",
		"a bearer token-based-authentication-scheme",
		`Bearer ${"1".repeat(30)}`,
		`Bearer ${value.slice(0, 19)}`,
		"//registry.npmjs.org/:_authToken=${NPM_TOKEN}",
		"npm_config_registry=https://registry.npmjs.org/",
		`npm_${"a".repeat(35)}`,
	])("leaves %s alone", (text) => {
		expect(redactSecrets(text)).toBe(text);
	});

	it("names the kinds it replaced", () => {
		const found = new Set<string>();
		redactSecrets(
			`${npm} ${privateKeyBlock("PRIVATE KEY")} ${JWT} Bearer ${value}`,
			found,
		);
		expect([...found].sort()).toEqual([
			"bearer-token",
			"jwt",
			"npm-token",
			"private-key",
		]);
	});
});

// Recurrence prevented: a header mention erasing the rest of a command's output,
// and a truncated or prefixed key surviving once the scan stops early (#2804).
describe("where a private key block ends (#2804)", () => {
	const BEGIN = privateKeyBegin("PRIVATE KEY");
	const END = privateKeyEnd("PRIVATE KEY");
	const MARK = "[REDACTED:private-key]";
	const other = "src/a.ts:3: nothing secret here\nCommand exited with code 1";

	it.each([
		["on its own line", `${BEGIN}\n${other}`, `${MARK}\n${other}`],
		[
			"on a prose line",
			`See ${BEGIN} in the docs\n${other}`,
			`See ${MARK} in the docs\n${other}`,
		],
		[
			"quoted in source",
			`const h = '${BEGIN}';\n${other}`,
			`const h = '${MARK}';\n${other}`,
		],
		[
			"a grep hit",
			`./a.md:1:${BEGIN}\n./b.md:2:text`,
			`./a.md:1:${MARK}\n./b.md:2:text`,
		],
		[
			"mentioned again with END, lines later",
			`The header is ${BEGIN}\n${other}\nand the footer ${END}`,
			`The header is ${MARK}\n${other}\nand the footer ${END}`,
		],
		[
			"mentioned with END on one line",
			`"${BEGIN}" and the footer "${END}"`,
			`"${MARK}" and the footer "${END}"`,
		],
	])("keeps the output after a header %s", (_name, text, expected) => {
		expect(redactSecrets(text)).toBe(expected);
	});

	/** A key as a tool prints it: `prefix` before each line, no END. */
	const printed = (prefix: (line: number) => string, lines: string[]) =>
		lines.map((line, index) => prefix(index + 1) + line).join("\n");
	const body = [BEGIN, KEY_LINE, KEY_LINE, "q83vEjRWeJA="];
	const encrypted = [
		BEGIN,
		"Proc-Type: 4,ENCRYPTED",
		"DEK-Info: AES-256-CBC,0011",
		"",
		KEY_LINE,
	];
	const prefixes: [string, (line: number) => string][] = [
		["bare", () => ""],
		["grep -n", (line) => `keys/a.pem:${line + 8}:`],
		["an added diff line", () => "+"],
		["indented", () => "    "],
		["cat -n", (line) => `     ${line}\t`],
	];

	it.each(prefixes)("hides a cut key, %s", (_name, prefix) => {
		for (const lines of [body, encrypted]) {
			const shown = redactSecrets(`${printed(prefix, lines)}\n\nnext command`);
			expect(shown).toBe(`${prefix(1)}${MARK}\n\nnext command`);
		}
	});

	it.each(prefixes)("takes a whole key with its END, %s", (_name, prefix) => {
		for (const lines of [body, encrypted]) {
			const text = printed(prefix, [...lines, END]);
			expect(redactSecrets(`${text}\ntail`)).toBe(`${prefix(1)}${MARK}\ntail`);
		}
	});

	it.each(["\r\n", "\\n", "\\r\\n", "\\\\n"])(
		"reads %j as the end of a line",
		(newline) => {
			const cut = [BEGIN, KEY_LINE, KEY_LINE, "abc=", "done here"];
			expect(redactSecrets(cut.join(newline))).toBe(
				`${MARK}${newline}done here`,
			);
		},
	);

	const far = "word ".repeat(30);
	it.each([
		["a 39-character run", "a".repeat(39)],
		["a run far along a line", `${far}${"a".repeat(40)}`],
		["a header name far along a line", `${far}Comment: x`],
		["a short run with another prefix", `${KEY_LINE}\nsee abc`],
	])("does not take %s for key text", (_name, tail) => {
		const last = tail.slice(tail.lastIndexOf("\n") + 1);
		expect(redactSecrets(`${BEGIN}\n${tail}`)).toBe(
			tail === last ? `${MARK}\n${tail}` : `${MARK}\n${last}`,
		);
	});

	it("keeps what follows an END it did not pair with", () => {
		const tail = `-----END ${"OTHER KEY-----"}${"a".repeat(40)}`;
		expect(redactSecrets(`${BEGIN} say ${tail}`)).toBe(`${MARK} say ${tail}`);
		expect(redactSecrets(`${BEGIN}${tail}`)).toBe(`${MARK}${tail}`);
	});

	it("reads past an escaped quote inside a JSON string", () => {
		const text = JSON.stringify(`${BEGIN}\nComment: "mine"\n${KEY_LINE}`);
		expect(redactSecrets(text)).toBe(`"${MARK}"`);
	});

	it("takes a key written as joined source strings", () => {
		const source = `const k = "${BEGIN}\\n" +\n  "${KEY_LINE}\\n" +\n  "${END}\\n";`;
		expect(redactSecrets(source)).toBe(`const k = "${MARK}\\n";`);
	});

	it("takes a PGP block with its armor headers", () => {
		const label = "PGP PRIVATE KEY BLOCK";
		const text = `${privateKeyBegin(label)}\nCharset: utf-8\nHash: SHA 512\n\n${KEY_LINE}\n=njUN\n${privateKeyEnd(label)}`;
		expect(redactSecrets(text)).toBe(MARK);
	});

	// Recurrence prevented: text that only starts like a header took the next
	// header's dashes with it, so that key stayed in the output.
	it.each(["some notes", "see "])(
		"finds a key header after a marker followed by %j",
		(words) => {
			const text = `${["-----BE", "GIN "].join("")}${words}\n${BEGIN}\n${KEY_LINE}\n${END}\ntail`;
			expect(redactSecrets(text)).toBe(
				`${["-----BE", "GIN "].join("")}${words}\n${MARK}\ntail`,
			);
		},
	);

	it("stops at a second header and hides that key too", () => {
		const text = `${BEGIN}\nsome words here\n${BEGIN}\n${KEY_LINE}\n${END}\ntail`;
		expect(redactSecrets(text)).toBe(`${MARK}\nsome words here\n${MARK}\ntail`);
	});
});

// Recurrence prevented: work per marker instead of per finding. Before, each of
// these took over a minute, so the test timeout is the bound (#2804, #6911).
describe("a large output is scanned once (#2804)", () => {
	const MB = 1 << 20;
	const fill = (unit: string) => unit.repeat(Math.ceil(MB / unit.length));

	// The old header scan was cheaper per byte: it needs more to be over time.
	const fill4 = (unit: string) => fill(unit).repeat(4);

	it.each([
		["_authToken=", fill("_authToken=")],
		["a chain of JWT segments", fill(["ey", "Jaaaaa."].join(""))],
		["a chain without a JWT", `${["ey", "Jaaaaa"].join("")}${fill4(".")}`],
		["a repeated key header", fill4(`${privateKeyBegin("PRIVATE KEY")}"`)],
		[
			"a long line before each header",
			`${fill(`${"A".repeat(40)}${privateKeyBegin("PRIVATE KEY")}`)}${privateKeyEnd("PRIVATE KEY")}`,
		],
	])("%s", (_name, text) => {
		expect(redactSecrets(text).length).toBeGreaterThan(0);
	});

	it("still finds a value behind a second marker", () => {
		const value = "a1".repeat(12);
		expect(redactSecrets(`_authToken=_authToken="${value}"`)).toBe(
			'_authToken=_authToken="[REDACTED:npm-auth-token]"',
		);
		expect(redactSecrets(`_authToken=shortBearer ${value}`)).toBe(
			"_authToken=shortBearer [REDACTED:bearer-token]",
		);
	});
});
