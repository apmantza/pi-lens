// Hand-written type contract for `scripts/lib/shape-triggers.mjs` (#2725): the
// value export set must stay equal in both directions
// (`tests/config/dmts-export-drift.test.ts`).
export function parseTriggerLine(
	line: string,
	options?: {
		trackedFiles?: () => string[];
	},
): { trigger: unknown; problems: string[] };

export function blockTagProblems(blankedLines: readonly string[]): string[];
