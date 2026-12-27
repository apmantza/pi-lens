/**
 * One argv and one parser for `git check-attr -z --stdin <attribute>`.
 *
 * Both readers of git attributes share this seam: the staged-delta gate's
 * content-filter read (`clients/staged-delta.ts`) and the generated-file
 * classifier's `linguist-generated` read (`clients/generated-artifacts.ts`).
 * The input is NUL-separated pathnames on stdin because git's `-z` output is
 * NUL-separated triples of path, attribute and value.
 */

export interface CheckAttrRow {
	path: string;
	attribute: string;
	value: string;
}

/** argv for git's NUL-separated attribute query over stdin pathnames. */
export function checkAttrZArgs(attribute: string): string[] {
	return ["check-attr", "-z", "--stdin", attribute];
}

/**
 * Parse `git check-attr -z --stdin` output into its path/attribute/value
 * triples. A trailing empty field is ignored; a partial trailing pair is not
 * a row.
 */
export function parseCheckAttrZ(stdout: string): CheckAttrRow[] {
	const fields = stdout.split("\0");
	const rows: CheckAttrRow[] = [];
	for (let at = 0; at + 2 < fields.length; at += 3) {
		const path = fields[at];
		const attribute = fields[at + 1];
		const value = fields[at + 2];
		if (path === undefined || attribute === undefined || value === undefined)
			break;
		rows.push({ path, attribute, value });
	}
	return rows;
}
