const PEM_BEGIN = "-----BEGIN ";
const PEM_DELIMITER = "-----";
const PEM_END = "-----END ";

interface SecretScan {
	start?: number;
	end: number;
	replacement?: string;
}

interface JwtSegment {
	candidate: number;
	length: number;
	end: number;
}

interface SecretRange {
	start: number;
	end: number;
}

interface JwtSegmentOptions {
	text: string;
	start: number;
	end: number;
}

interface ScanPosition {
	text: string;
	start: number;
}

type CharPredicate = (char: string | undefined) => boolean;
type SecretScanner = (position: ScanPosition) => SecretScan | undefined;

interface RedactScannerOptions {
	text: string;
	scanner: SecretScanner;
	found: Set<string> | undefined;
}

interface PrefixedSecret {
	prefix: string;
	minSuffixLength: number;
	predicate: CharPredicate;
	replacement: string;
}

function codePointOf(char: string | undefined): number {
	return char?.codePointAt(0) ?? -1;
}

function isAsciiAlphaNumeric(char: string | undefined): boolean {
	const code = codePointOf(char);
	return (
		(code >= 48 && code <= 57) ||
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122)
	);
}

function isUpperAlphaNumeric(char: string | undefined): boolean {
	const code = codePointOf(char);
	return (code >= 48 && code <= 57) || (code >= 65 && code <= 90);
}

function isIdentifierChar(char: string | undefined): boolean {
	return char === "_" || isAsciiAlphaNumeric(char);
}

function isTokenChar(char: string | undefined): boolean {
	return char === "-" || isIdentifierChar(char);
}

const PREFIXED_SECRETS: readonly PrefixedSecret[] = [
	{
		prefix: "ghp_",
		minSuffixLength: 20,
		predicate: isAsciiAlphaNumeric,
		replacement: "[REDACTED:github-token]",
	},
	{
		prefix: "gho_",
		minSuffixLength: 20,
		predicate: isAsciiAlphaNumeric,
		replacement: "[REDACTED:github-token]",
	},
	{
		prefix: "ghu_",
		minSuffixLength: 20,
		predicate: isAsciiAlphaNumeric,
		replacement: "[REDACTED:github-token]",
	},
	{
		prefix: "ghs_",
		minSuffixLength: 20,
		predicate: isAsciiAlphaNumeric,
		replacement: "[REDACTED:github-token]",
	},
	{
		prefix: "ghr_",
		minSuffixLength: 20,
		predicate: isAsciiAlphaNumeric,
		replacement: "[REDACTED:github-token]",
	},
	{
		prefix: "github_pat_",
		minSuffixLength: 20,
		predicate: isTokenChar,
		replacement: "[REDACTED:github-token]",
	},
	{
		prefix: "AKIA",
		minSuffixLength: 16,
		predicate: isUpperAlphaNumeric,
		replacement: "[REDACTED:aws-access-key]",
	},
	{
		prefix: "ASIA",
		minSuffixLength: 16,
		predicate: isUpperAlphaNumeric,
		replacement: "[REDACTED:aws-access-key]",
	},
	{
		prefix: "npm_",
		minSuffixLength: 36,
		predicate: isAsciiAlphaNumeric,
		replacement: "[REDACTED:npm-token]",
	},
	{
		prefix: "sk_live_",
		minSuffixLength: 16,
		predicate: isAsciiAlphaNumeric,
		replacement: "[REDACTED:stripe-key]",
	},
	{
		prefix: "sk_test_",
		minSuffixLength: 16,
		predicate: isAsciiAlphaNumeric,
		replacement: "[REDACTED:stripe-key]",
	},
	{
		prefix: "rk_live_",
		minSuffixLength: 16,
		predicate: isAsciiAlphaNumeric,
		replacement: "[REDACTED:stripe-key]",
	},
	{
		prefix: "rk_test_",
		minSuffixLength: 16,
		predicate: isAsciiAlphaNumeric,
		replacement: "[REDACTED:stripe-key]",
	},
	{
		prefix: "glpat-",
		minSuffixLength: 20,
		predicate: isTokenChar,
		replacement: "[REDACTED:gitlab-token]",
	},
	{
		prefix: "AIza",
		minSuffixLength: 35,
		predicate: isTokenChar,
		replacement: "[REDACTED:google-api-key]",
	},
	{
		prefix: "GOCSPX-",
		minSuffixLength: 20,
		predicate: isTokenChar,
		replacement: "[REDACTED:google-oauth-secret]",
	},
	{
		prefix: "sk-proj-",
		minSuffixLength: 20,
		predicate: isTokenChar,
		replacement: "[REDACTED:openai-key]",
	},
	{
		prefix: "sk-svcacct-",
		minSuffixLength: 20,
		predicate: isTokenChar,
		replacement: "[REDACTED:openai-key]",
	},
];

/**
 * Minimum suffix length for a legacy `sk-<base62>` OpenAI key. Legacy keys are
 * 48 base62 chars; require a high bar so ordinary kebab-case identifiers
 * (`sk-skeleton-loading-placeholder`, `sk-button-large`) never match.
 */
const OPENAI_LEGACY_MIN_SUFFIX = 40;

interface ConsumeOptions extends ScanPosition {
	predicate: CharPredicate;
}

function consumeWhile(options: ConsumeOptions): number {
	let end = options.start;
	while (end < options.text.length && options.predicate(options.text[end])) {
		end++;
	}
	return end;
}

function scanPrefixedSecret(position: ScanPosition): SecretScan | undefined {
	for (const secret of PREFIXED_SECRETS) {
		if (
			position.text[position.start] !== secret.prefix[0] ||
			!position.text.startsWith(secret.prefix, position.start)
		) {
			continue;
		}
		const suffixStart = position.start + secret.prefix.length;
		const end = consumeWhile({
			text: position.text,
			start: suffixStart,
			predicate: secret.predicate,
		});
		return end - suffixStart >= secret.minSuffixLength
			? { end, replacement: secret.replacement }
			: { end: Math.max(end, suffixStart) };
	}
	return undefined;
}

function scanSlackToken(position: ScanPosition): SecretScan | undefined {
	const variant = position.text[position.start + 3];
	if (
		!position.text.startsWith("xox", position.start) ||
		variant === undefined ||
		variant < "a" ||
		variant > "z" ||
		position.text[position.start + 4] !== "-"
	) {
		return undefined;
	}
	const suffixStart = position.start + 5;
	const end = consumeWhile({
		text: position.text,
		start: suffixStart,
		predicate: isTokenChar,
	});
	return end - suffixStart >= 10
		? { end, replacement: "[REDACTED:slack-token]" }
		: { end: Math.max(end, suffixStart) };
}

function scanSendGridKey(position: ScanPosition): SecretScan | undefined {
	if (!position.text.startsWith("SG.", position.start)) return undefined;
	const retryAt = position.start + 1;
	const firstStart = position.start + 3;
	const firstEnd = firstStart + 22;
	for (let index = firstStart; index < firstEnd; index++) {
		if (!isTokenChar(position.text[index])) return { end: retryAt };
	}
	if (position.text[firstEnd] !== ".") return { end: retryAt };

	const secondStart = firstEnd + 1;
	const end = secondStart + 43;
	for (let index = secondStart; index < end; index++) {
		if (!isTokenChar(position.text[index])) return { end: retryAt };
	}
	return isTokenChar(position.text[end])
		? { end: retryAt }
		: { end, replacement: "[REDACTED:sendgrid-key]" };
}

function createJwtSegment(options: JwtSegmentOptions): JwtSegment {
	// Searched inside the segment only: to the end of the text is quadratic.
	const at = options.text.slice(options.start, options.end).indexOf("eyJ");
	const candidate =
		at !== -1 && options.end - (options.start + at + 3) >= 5
			? options.start + at
			: -1;
	return {
		candidate,
		length: options.end - options.start,
		end: options.end,
	};
}

function chooseSecretRange(options: {
	current?: SecretRange;
	candidate?: SecretRange;
}): SecretRange | undefined {
	if (!options.candidate) return options.current;
	if (!options.current) return options.candidate;
	return options.candidate.start < options.current.start ||
		(options.candidate.start === options.current.start &&
			options.candidate.end > options.current.end)
		? options.candidate
		: options.current;
}

function findNestedJwtRange(segments: JwtSegment[]): SecretRange | undefined {
	let result: SecretRange | undefined;
	const jweStart = segments.length - 5;
	if (
		jweStart >= 0 &&
		segments[jweStart].candidate !== -1 &&
		segments[jweStart + 2].length > 0 &&
		segments[jweStart + 3].length > 0 &&
		segments[jweStart + 4].length > 0
	) {
		result = {
			start: segments[jweStart].candidate,
			end: segments[jweStart + 4].end,
		};
	}

	const jwtStart = segments.length - 3;
	const isJwt =
		jwtStart >= 0 &&
		segments[jwtStart].candidate !== -1 &&
		segments[jwtStart + 1].length > 0 &&
		segments[jwtStart + 2].length > 0;
	return isJwt
		? chooseSecretRange({
				current: result,
				candidate: {
					start: segments[jwtStart].candidate,
					end: segments[jwtStart + 2].end,
				},
			})
		: result;
}

function topLevelJwtEnd(options: {
	segmentCount: number;
	segmentLengths: number[];
	segmentEnds: number[];
}): number | undefined {
	if (
		options.segmentCount >= 5 &&
		options.segmentLengths[2] > 0 &&
		options.segmentLengths[3] > 0 &&
		options.segmentLengths[4] > 0
	) {
		return options.segmentEnds[4];
	}
	return options.segmentCount >= 3 &&
		options.segmentLengths[1] > 0 &&
		options.segmentLengths[2] > 0
		? options.segmentEnds[2]
		: undefined;
}

function scanJwt(position: ScanPosition): SecretScan | undefined {
	if (!position.text.startsWith("eyJ", position.start)) return undefined;
	let segmentStart = position.start + 3;
	let cursor = consumeWhile({
		text: position.text,
		start: segmentStart,
		predicate: isTokenChar,
	});
	if (cursor - segmentStart < 5) return { end: cursor };

	const segmentLengths = [cursor - segmentStart];
	const segmentEnds = [cursor];
	const recentSegments = [
		createJwtSegment({ text: position.text, start: segmentStart, end: cursor }),
	];
	let segmentCount = 1;
	let nestedRange: SecretRange | undefined;
	let nestedAt = 0;
	while (position.text[cursor] === ".") {
		segmentStart = cursor + 1;
		cursor = consumeWhile({
			text: position.text,
			start: segmentStart,
			predicate: isTokenChar,
		});
		segmentCount++;
		recentSegments.push(
			createJwtSegment({
				text: position.text,
				start: segmentStart,
				end: cursor,
			}),
		);
		if (recentSegments.length > 5) recentSegments.shift();
		nestedRange = chooseSecretRange({
			current: nestedRange,
			candidate: findNestedJwtRange(recentSegments),
		});
		if (segmentLengths.length < 5) {
			segmentLengths.push(cursor - segmentStart);
			segmentEnds.push(cursor);
		}
		// Stop once the answer is fixed: the first five segments decide the top
		// level, and two segments past a nested match none starts earlier or ends
		// later. The rest of the chain would be walked again from each next match.
		if (nestedRange) nestedAt ||= segmentCount;
		if (
			segmentCount >= 5 &&
			(topLevelJwtEnd({ segmentCount, segmentLengths, segmentEnds }) !==
				undefined ||
				(nestedAt > 0 && segmentCount >= nestedAt + 2))
		) {
			break;
		}
	}

	const topLevelEnd = topLevelJwtEnd({
		segmentCount,
		segmentLengths,
		segmentEnds,
	});
	if (topLevelEnd !== undefined) {
		return { end: topLevelEnd, replacement: "[REDACTED:jwt]" };
	}
	return nestedRange
		? { ...nestedRange, replacement: "[REDACTED:jwt]" }
		: { end: cursor };
}

/**
 * Legacy OpenAI keys are `sk-` followed by base62 (ASCII alphanumeric only —
 * no `-`/`_`). Redact only on a strict shape: at least
 * OPENAI_LEGACY_MIN_SUFFIX alphanumeric chars AND at least one digit. Stopping
 * the suffix at the first non-alphanumeric char means a hyphenated identifier
 * such as `sk-skeleton-loading-placeholder` yields only `skeleton` (8 chars) —
 * far below the bar — so ordinary kebab-case slugs are never touched.
 */
function scanOpenAiLegacyKey(position: ScanPosition): SecretScan | undefined {
	if (!position.text.startsWith("sk-", position.start)) return undefined;
	const suffixStart = position.start + 3;
	let end = suffixStart;
	let hasDigit = false;
	while (
		end < position.text.length &&
		isAsciiAlphaNumeric(position.text[end])
	) {
		const code = codePointOf(position.text[end]);
		if (code >= 48 && code <= 57) hasDigit = true;
		end++;
	}
	return end - suffixStart >= OPENAI_LEGACY_MIN_SUFFIX && hasDigit
		? { end, replacement: "[REDACTED:openai-key]" }
		: { end: Math.max(end, suffixStart) };
}

function scanSecretAt(position: ScanPosition): SecretScan | undefined {
	const initial = position.text[position.start];
	if (initial === "S") return scanSendGridKey(position);
	if (initial === "x") return scanSlackToken(position);
	// `s`: modern `sk-proj-`/`sk-svcacct-`/`sk_live_`/`sk_test_` via the prefix
	// registry, else fall back to the strict legacy `sk-<base62>` scanner.
	if (initial === "s") {
		return scanPrefixedSecret(position) ?? scanOpenAiLegacyKey(position);
	}
	if (
		initial === "A" ||
		initial === "G" ||
		initial === "g" ||
		initial === "n" ||
		initial === "r"
	) {
		return scanPrefixedSecret(position);
	}
	return undefined;
}

/** Text that announces a credential whose own shape says nothing. */
const VALUE_MARKERS = [
	{ marker: "Bearer ", replacement: "[REDACTED:bearer-token]" },
	{ marker: "bearer ", replacement: "[REDACTED:bearer-token]" },
	{ marker: "_authToken=", replacement: "[REDACTED:npm-auth-token]" },
];

const LONGEST_MARKER = Math.max(
	...VALUE_MARKERS.map(({ marker }) => marker.length),
);

/** Shorter values, and values without a digit, are words and placeholders. */
const MARKED_VALUE_MIN_LENGTH = 20;

function isCredentialChar(char: string | undefined): boolean {
	return isTokenChar(char) || (char !== undefined && ".~+/=".includes(char));
}

/** Keeps the marker and replaces the value after it; `${NAME}` and `<token>` stop at once. */
function scanMarkedValue(position: ScanPosition): SecretScan | undefined {
	const initial = position.text[position.start];
	// Asked at every character: answer most of them without a marker lookup.
	if (initial !== "B" && initial !== "b" && initial !== "_") return undefined;
	const hit = VALUE_MARKERS.find(({ marker }) =>
		position.text.startsWith(marker, position.start),
	);
	if (!hit) return undefined;
	let start = position.start + hit.marker.length;
	if (position.text[start] === '"') start++;
	let end = start;
	let hasDigit = false;
	let hasLetter = false;
	while (isCredentialChar(position.text[end])) {
		const code = codePointOf(position.text[end]);
		if (code >= 48 && code <= 57) hasDigit = true;
		else if (isAsciiAlphaNumeric(position.text[end])) hasLetter = true;
		end++;
	}
	if (end - start >= MARKED_VALUE_MIN_LENGTH && hasDigit && hasLetter) {
		return { start, end, replacement: hit.replacement };
	}
	// A marker inside a rejected run has a shorter value of the same run, so it
	// is rejected too. Only one near the end can reach a value past the run.
	return { end: Math.max(start, end - LONGEST_MARKER) };
}

function noteRedaction(found: Set<string> | undefined, replacement: string) {
	found?.add(replacement.slice("[REDACTED:".length, -1));
}

function redactScannedSecrets(options: RedactScannerOptions): string {
	let cursor = 0;
	let copyFrom = 0;
	let result = "";
	const position: ScanPosition = { text: options.text, start: 0 };

	while (cursor < options.text.length) {
		position.start = cursor;
		const scan = options.scanner(position);
		if (!scan) {
			cursor++;
			continue;
		}
		if (scan.replacement) {
			noteRedaction(options.found, scan.replacement);
			const replacementStart = scan.start ?? cursor;
			result +=
				options.text.slice(copyFrom, replacementStart) + scan.replacement;
			copyFrom = scan.end;
		}
		cursor = Math.max(cursor + 1, scan.end);
	}

	return copyFrom === 0 ? options.text : result + options.text.slice(copyFrom);
}

function redactTokenSecrets(text: string, found?: Set<string>): string {
	return redactScannedSecrets({ text, scanner: scanSecretAt, found });
}

function redactJwtSecrets(text: string, found?: Set<string>): string {
	return redactScannedSecrets({ text, scanner: scanJwt, found });
}

function isPrivateKeyLabel(label: string): boolean {
	if (
		label.length === 0 ||
		label.length > PEM_LABEL_MAX_LENGTH ||
		!label.includes("PRIVATE KEY")
	) {
		return false;
	}
	for (const char of label) {
		const code = codePointOf(char);
		if (char !== " " && (code < 48 || code > 57) && (code < 65 || code > 90)) {
			return false;
		}
	}
	return true;
}

/** One line of a key block; `next` is absent where the block cannot go on. */
interface KeyLine {
	end: number;
	next?: number;
	marker?: boolean;
}

interface KeyLineOptions extends ScanPosition {
	limit: number;
	stopAtQuote: boolean;
}

function backslashRunEnd(text: string, start: number): number {
	let end = start;
	while (text[end] === "\\") end++;
	return end;
}

/**
 * Lines end at a newline or at a literal `\n`/`\r` (a key inside one JSON
 * string). A line also ends, for good, at a BEGIN or END marker and, when asked,
 * at the unescaped quote that closes the string around it.
 */
function readKeyLine(options: KeyLineOptions): KeyLine {
	const { text, limit, stopAtQuote } = options;
	let index = options.start;
	while (index < limit) {
		const char = text[index];
		if (char === "\n") return { end: index, next: index + 1 };
		if (char === '"' && stopAtQuote) return { end: index };
		if (
			char === "-" &&
			(text.startsWith(PEM_BEGIN, index) || text.startsWith(PEM_END, index))
		) {
			return { end: index, marker: true };
		}
		if (char !== "\\") {
			index++;
			continue;
		}
		const after = backslashRunEnd(text, index);
		if (text[after] === "n") return { end: index, next: after + 1 };
		if (text[after] === "r") {
			const feed = backslashRunEnd(text, after + 1);
			const paired = feed > after + 1 && text[feed] === "n";
			return { end: index, next: paired ? feed + 1 : after + 1 };
		}
		// An odd run escapes a quote after it, which then closes nothing.
		const escaped = (after - index) % 2 === 1 && text[after] === '"';
		index = escaped ? after + 1 : after;
	}
	return { end: limit };
}

function isBase64Char(char: string | undefined): boolean {
	return isAsciiAlphaNumeric(char) || char === "+" || char === "/";
}

/** A full PEM line has 64 or 70 characters; 40 is the bar for "key text". */
const KEY_RUN_MIN_LENGTH = 40;
/** What `grep -n`, a diff or indentation may put before a key line. */
const KEY_PREFIX_MAX_LENGTH = 128;
const KEY_HEADERS = ["Proc-Type:", "DEK-Info:", "Comment:", "Version:"];
/** Further PGP armor headers, which only keep a block that has its END whole. */
const ARMOR_HEADERS = [...KEY_HEADERS, "Charset:", "MessageID:", "Hash:"];

/** Line numbers and indent widths differ from line to line. */
function prefixShape(prefix: string): string {
	return prefix.replace(/\d+/g, "0").replace(/\s+/g, " ").trim();
}

/** Where the base64 run that ends `line` starts (`line.length`: there is none). */
function trailingRunStart(line: string): number {
	let start = line.length;
	while (start > line.length - 2 && line[start - 1] === "=") start--;
	while (isBase64Char(line[start - 1])) start--;
	return start;
}

/**
 * Where a key block without its END stops: after the last body line that follows
 * the header. A body line is blank, a key header, or ends in a long base64 run;
 * one shorter run with the same prefix may close the block.
 */
function keyBodyEnd(text: string, start: number): number {
	let bodyEnd = start;
	let shape = "";
	let afterFullLine = false;
	let at: number | undefined = start;
	while (at !== undefined) {
		const line: KeyLine = readKeyLine({
			text,
			start: at,
			limit: text.length,
			stopAtQuote: true,
		});
		const content = text.slice(at, line.end).trimEnd();
		// Trailing blanks and the `\r` of a CRLF stay in the output.
		const contentEnd = at + content.length;
		const run = trailingRunStart(content);
		const prefix = content.slice(0, run);
		const header = KEY_HEADERS.map((name) => content.indexOf(name)).find(
			(index) => index !== -1 && index <= KEY_PREFIX_MAX_LENGTH,
		);
		at = line.next;
		if (header !== undefined) {
			shape = prefixShape(content.slice(0, header));
			afterFullLine = false;
		} else if (
			content.length - run >= KEY_RUN_MIN_LENGTH &&
			run <= KEY_PREFIX_MAX_LENGTH
		) {
			shape = prefixShape(prefix);
			afterFullLine = true;
		} else if (
			afterFullLine &&
			run < content.length &&
			prefixShape(prefix) === shape
		) {
			return contentEnd;
		} else if (content === "" || prefixShape(content) === shape) {
			// Blank: kept in the output unless more body follows.
			afterFullLine = false;
			continue;
		} else {
			break;
		}
		bodyEnd = contentEnd;
	}
	return bodyEnd;
}

function hasLongRun(line: string): boolean {
	let length = 0;
	for (const char of line) {
		length = isBase64Char(char) ? length + 1 : 0;
		if (length >= KEY_RUN_MIN_LENGTH) return true;
	}
	return false;
}

/** Two or more words, and nothing a key block is made of. */
function isProse(line: string): boolean {
	if (ARMOR_HEADERS.some((name) => line.includes(name))) return false;
	if (hasLongRun(line)) return false;
	return line.split(/\s+/).filter((word) => /[A-Za-z]/.test(word)).length > 1;
}

/** Whether a line between a header and its END is clearly not key text. */
function holdsProse(text: string, start: number, end: number): boolean {
	let at: number | undefined = start;
	while (at !== undefined) {
		const line: KeyLine = readKeyLine({
			text,
			start: at,
			limit: end,
			stopAtQuote: false,
		});
		if (line.marker || isProse(text.slice(at, line.end))) return true;
		at = line.next;
	}
	return false;
}

const PEM_LABEL_MAX_LENGTH = 64;

/**
 * The first END of `label` at or after `from`. All ENDs are listed once, so a
 * repeated header does not search the rest of the text each time; `from` never
 * goes back.
 */
function createEndFinder(text: string) {
	let ends: Map<string, { at: number[]; passed: number }> | undefined;
	return (label: string, from: number): number | undefined => {
		if (!ends) {
			ends = new Map();
			for (
				let at = text.indexOf(PEM_END);
				at !== -1;
				at = text.indexOf(PEM_END, at + 1)
			) {
				const start = at + PEM_END.length;
				const window = text.slice(
					start,
					start + PEM_LABEL_MAX_LENGTH + PEM_DELIMITER.length,
				);
				const length = window.indexOf(PEM_DELIMITER);
				if (length === -1) continue;
				const name = window.slice(0, length);
				const entry = ends.get(name) ?? { at: [], passed: 0 };
				entry.at.push(at);
				ends.set(name, entry);
			}
		}
		const entry = ends.get(label);
		if (!entry) return undefined;
		while ((entry.at[entry.passed] ?? Number.POSITIVE_INFINITY) < from)
			entry.passed++;
		return entry.at[entry.passed];
	};
}

function redactPrivateKeyBlocks(text: string, found?: Set<string>): string {
	const findEnd = createEndFinder(text);
	let cursor = 0;
	let result = "";

	while (cursor < text.length) {
		const begin = text.indexOf(PEM_BEGIN, cursor);
		if (begin === -1) return result + text.slice(cursor);

		const labelStart = begin + PEM_BEGIN.length;
		const labelEnd = text.indexOf(PEM_DELIMITER, labelStart);
		if (labelEnd === -1) return result + text.slice(cursor);

		const label = text.slice(labelStart, labelEnd);
		if (!isPrivateKeyLabel(label)) {
			// The dashes after the label may open the next header.
			result += text.slice(cursor, labelEnd);
			cursor = labelEnd;
			continue;
		}

		const contentStart = labelEnd + PEM_DELIMITER.length;
		const end = findEnd(label, contentStart);
		result += text.slice(cursor, begin) + "[REDACTED:private-key]";
		noteRedaction(found, "[REDACTED:private-key]");
		cursor =
			end !== undefined && !holdsProse(text, contentStart, end)
				? end + PEM_END.length + label.length + PEM_DELIMITER.length
				: keyBodyEnd(text, contentStart);
	}

	return result;
}

/**
 * Replaces known token shapes with `[REDACTED:kind]`. A floor, not a guarantee:
 * a credential of no listed shape passes. `found` collects the kinds replaced.
 */
export function redactSecrets(text: string, found?: Set<string>): string {
	const shaped = redactJwtSecrets(
		redactTokenSecrets(redactPrivateKeyBlocks(text, found), found),
		found,
	);
	// Last: a token or JWT after a marker keeps its own, more exact kind.
	return redactScannedSecrets({
		text: shaped,
		scanner: scanMarkedValue,
		found,
	});
}
