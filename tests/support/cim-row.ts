/**
 * Build one Windows CIM process-table row in the wire encoding
 * `buildProcessQuery` emits (#6405 B14): every field is UTF-8 base64, joined
 * by tabs. Base64 contains no tab, newline or carriage return, so no command
 * line value can start a new row or shift a column.
 */

export function cimField(value: string | number): string {
	return Buffer.from(String(value), "utf8").toString("base64");
}

export function cimRow(values: readonly (string | number)[]): string {
	return values.map(cimField).join("\t");
}
