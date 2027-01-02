import {
	isProgramSourceFile,
	type LanguageId,
	resolveLanguage,
} from "./language-registry.js";

const JSCPD_LANGUAGE_IDS = new Set<LanguageId>(
	"c cpp csharp dart go java javascript javascriptreact kotlin lua php python ruby rust scala swift typescript typescriptreact".split(
		" ",
	) as LanguageId[],
);

/** Whether `filePath` is program source in a format jscpd tokenizes. */
export function isJscpdSourceFile(filePath: string): boolean {
	if (!isProgramSourceFile(filePath)) return false;
	const entry = resolveLanguage(filePath);
	return entry !== undefined && JSCPD_LANGUAGE_IDS.has(entry.id);
}
