/**
 * Collapse line breaks and control characters so echoed log text stays one line.
 *
 * A value from an external response (a PR comment, a SonarCloud CE task error)
 * can carry a newline; in a GitHub Actions log a following `::error::` or
 * `::warning::` line is a workflow command, not prose.
 *
 * @param {string} value
 * @returns {string}
 */
export function flattenLogLine(value) {
	let out = "";
	for (const character of value) {
		const code = character.codePointAt(0) ?? 0;
		out +=
			code < 32 || code === 127 || code === 0x2028 || code === 0x2029
				? " "
				: character;
	}
	return out;
}
