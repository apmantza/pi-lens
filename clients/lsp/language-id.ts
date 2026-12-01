/**
 * The `languageId` a file is opened with (`didOpen`, rename): the LSP id of
 * the language a `languages.<id>.files` pattern placed it in (#195; a `files`
 * match wins over the file's extension, as docs/languages.md says), else its
 * name or extension's id (`getLanguageId`), else the LSP id of the language
 * its `languages.<id>` policy placed it in, else `plaintext`. A `.zshrc` a
 * policy puts under `zsh` opens as `shellscript`, so the configured server
 * analyses it instead of ignoring a `plaintext` document; `settings.json`
 * placed under `jsonc` opens as `jsonc`, so the JSON server accepts its
 * comments.
 *
 * Its own module so `lsp/index.ts`'s import surface from `./config.js`
 * stays pinned (#2052): many test files mock that module with explicit
 * factories.
 */

import { LANGUAGES, lspLanguageId } from "../language-registry.js";
import { languagePolicyForLspFile } from "./config.js";
import { getLanguageId } from "./language.js";

export function lspLanguageIdForFile(filePath: string): string {
	const match = languagePolicyForLspFile(filePath);
	const entry =
		match === undefined
			? undefined
			: LANGUAGES.find(
					(language) => language.id === match.policy.parsed.language,
				);
	if (match?.via === "files" && entry) return lspLanguageId(entry);
	const byName = getLanguageId(filePath);
	if (byName) return byName;
	return entry ? lspLanguageId(entry) : "plaintext";
}
