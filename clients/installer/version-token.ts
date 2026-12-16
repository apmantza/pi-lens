/**
 * Extract the first semver-ish token (e.g. "3.5.10") from `--version` output.
 * `(?<!\d)` starts a match only at the head of a digit run: a suffix of a run
 * matches only if the whole run does, so the answer is the same and a long digit
 * run is scanned once, not once per digit (#6253).
 */
export function extractVersionToken(output: string): string | undefined {
	return output.match(/(?<!\d)\d+\.\d+\.\d+(?:[-+][\w.]+)?/)?.[0];
}
