/**
 * The one reader of a `git diff` patch's hunks (#5894).
 *
 * A `+++ ` line is a file header only OUTSIDE a hunk. Inside one, the `@@`
 * header's counts say how many old-side and new-side lines follow, so an added
 * source line `++ b/x` (printed `+++ b/x`) or `++ counter;` is content and never
 * opens a new file. Before #5894 each script read headers from line text alone,
 * and three of them filed the next hunks under a path the diff never touched.
 *
 * Context lines (a patch taken without `-U0`) count against both sides; a
 * `\ No newline at end of file` marker counts against neither.
 */

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The new-side path of a `+++ ` header, or `null` for `/dev/null`. */
function newSidePath(header) {
	// Git appends a tab to a path that holds a space.
	let target = header.slice("+++ ".length).replace(/\t$/, "");
	if (target === "/dev/null") return null;
	if (target.startsWith("b/")) target = target.slice(2);
	return target;
}

/**
 * The files of a `git diff` payload in header order, each with its hunks and
 * the new-side line number and text of every added line. `path` is `null` for a
 * `+++ /dev/null` side and for hunks that arrive before any header.
 *
 * @param {string} diffText
 * @returns {import("./diff-hunks.d.mts").DiffFile[]}
 */
export function readDiffFiles(diffText) {
	const files = [];
	let current = null;
	let hunk = null;
	let oldLeft = 0;
	let newLeft = 0;
	let nextLine = 0;
	for (const line of String(diffText).split("\n")) {
		if (oldLeft > 0 || newLeft > 0) {
			if (line.startsWith("\\")) continue;
			if (newLeft > 0 && line.startsWith("+")) {
				hunk.added.push({ line: nextLine, text: line.slice(1) });
				newLeft -= 1;
				nextLine += 1;
				continue;
			}
			if (oldLeft > 0 && line.startsWith("-")) {
				oldLeft -= 1;
				continue;
			}
			if (oldLeft > 0 && newLeft > 0 && line.startsWith(" ")) {
				oldLeft -= 1;
				newLeft -= 1;
				nextLine += 1;
				continue;
			}
			// A line the counts do not admit ends a malformed hunk; read it as
			// a header line below.
			oldLeft = 0;
			newLeft = 0;
		}
		if (line.startsWith("+++ ")) {
			current = { path: newSidePath(line), hunks: [] };
			files.push(current);
			continue;
		}
		const header = HUNK_HEADER.exec(line);
		if (!header) continue;
		if (!current) {
			current = { path: null, hunks: [] };
			files.push(current);
		}
		const newStart = Number(header[3]);
		hunk = {
			newStart,
			newCount: header[4] === undefined ? 1 : Number(header[4]),
			added: [],
		};
		current.hunks.push(hunk);
		oldLeft = header[2] === undefined ? 1 : Number(header[2]);
		newLeft = hunk.newCount;
		nextLine = newStart;
	}
	return files;
}
