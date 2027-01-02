/**
 * The typed result a pi code-mode script reads (refs #6776). pi hands a script
 * `structuredContent` only for a tool that declares {@link toolDataSchema};
 * without both the script gets the text. pi does not validate the data, so the
 * tool's tests do. Every tool builds its data here, from the rows its text is
 * rendered from and never from the text.
 */
import { Type } from "../clients/deps/typebox.js";

const STATUSES = ["ok", "empty", "unavailable", "error"] as const;

export interface ToolDataItem {
	file: string;
	line?: number;
	col?: number;
	severity?: string;
	rule?: string;
	name?: string;
	message?: string;
}

export interface NotChecked {
	what: string;
	reason: string;
}

export interface ToolData {
	status: (typeof STATUSES)[number];
	items: ToolDataItem[];
	notChecked: NotChecked[];
	page?: { returned: number; total?: number; next?: number };
}

const text = () => Type.Optional(Type.String());
const count = () => Type.Optional(Type.Number());

/** A string is the text of a call that searches nothing (a dump, a validation). */
export const toolDataSchema = Type.Union([
	Type.Object({
		status: Type.Union(STATUSES.map((status) => Type.Literal(status))),
		items: Type.Array(
			Type.Object({
				file: Type.String(),
				line: count(),
				col: count(),
				severity: text(),
				rule: text(),
				name: text(),
				message: text(),
			}),
		),
		notChecked: Type.Array(
			Type.Object({ what: Type.String(), reason: Type.String() }),
		),
		page: Type.Optional(
			Type.Object({ returned: Type.Number(), total: count(), next: count() }),
		),
	}),
	Type.String(),
]);

/**
 * The one status of an answered call. "empty" says that everything asked about
 * was searched and nothing was found: no rows with something not checked is
 * "unavailable", and no rows past the end of a list is "ok" with its `page`.
 */
function statusOf({
	items,
	notChecked,
	page,
}: Omit<ToolData, "status">): ToolData["status"] {
	if (items.length) return "ok";
	if (notChecked.length) return "unavailable";
	return page?.total ? "ok" : "empty";
}

export function answeredData(
	items: ToolDataItem[],
	notChecked: NotChecked[],
	page?: ToolData["page"],
): ToolData {
	const answer = { items, notChecked, ...(page ? { page } : {}) };
	return { status: statusOf(answer), ...answer };
}

/** The data of a call that gave no answer. */
export function failedData(
	status: "unavailable" | "error",
	reason: string,
	what = "call",
): ToolData {
	return { status, items: [], notChecked: [{ what, reason }] };
}

/** Add one gap to the data of an answered call. */
export function addNotChecked(data: ToolData, gap: NotChecked): ToolData {
	const answer = { ...data, notChecked: [...data.notChecked, gap] };
	return { ...answer, status: statusOf(answer) };
}
