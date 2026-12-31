/** See `smoke-absent.mjs`. */
/** What a hidden command is spawned as. */
export const HIDDEN_COMMAND: string;
export function hiddenPath(
	searchPath: string,
	hidden: readonly string[],
	shadowRoot: string,
): string;
export function absentEnv(
	env: Record<string, string | undefined>,
	hidden: readonly string[],
	root: string,
	merge: (
		base: Record<string, string | undefined>,
		overrides: Record<string, string>,
	) => Record<string, string | undefined>,
): Record<string, string>;
export declare function hideSpawns(hidden: readonly string[]): void;
