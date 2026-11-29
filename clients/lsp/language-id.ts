/**
 * The `languageId` a file is opened with (`didOpen`, rename): its name or
 * extension's id (`getLanguageId`), else the LSP id of the language its
 * `languages.<id>` policy (#195) placed it in, else `plaintext`. A `.zshrc`
 * a policy puts under `zsh` opens as `shellscript`, so the configured
 * server analyses it instead of ignoring a `plaintext` document.
 *
 * Its own module so `lsp/index.ts`'s import surface from `./config.js`
 * stays pinned (#2052): many test files mock that module with explicit
 * factories.
 */

import { LANGUAGES, lspLanguageId } from "../language-registry.js";
import { languagePolicyForLspFile } from "./config.js";
import { getLanguageId } from "./language.js";

export function lspLanguageIdForFile(filePath: string): string {
	const byName = getLanguageId(filePath);
	if (byName) return byName;
	const match = languagePolicyForLspFile(filePath);
	const entry =
		match === undefined
			? undefined
			: LANGUAGES.find(
					(language) => language.id === match.policy.parsed.language,
				);
	return entry ? lspLanguageId(entry) : "plaintext";
}
