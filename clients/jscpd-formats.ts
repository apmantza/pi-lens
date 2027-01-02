import { type LanguageId, resolveLanguage } from "./language-registry.js";

/** Language ids whose program source formats our jscpd gate tokenizes. */
const JSCPD_LANGUAGE_IDS = new Set<LanguageId>(
	"c cpp csharp dart go java javascript javascriptreact kotlin lua php python ruby rust scala swift typescript typescriptreact".split(
		" ",
	) as LanguageId[],
);

/** Whether `filePath` is program source in a format jscpd tokenizes. */
export function isJscpdSourceFile(filePath: string): boolean {
	const entry = resolveLanguage(filePath);
	return entry !== undefined && JSCPD_LANGUAGE_IDS.has(entry.id);
}
