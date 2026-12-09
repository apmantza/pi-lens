// Types for the (plain-JS) nightly runner re-capture drift script.

/** Repository-relative root of the committed fixtures. */
export const FIXTURE_ROOT: string;

export interface DriftedFixture {
	rel: string;
	kind: "changed" | "added";
	tool: string;
	changes: string[];
}

/** `text` with the tool's own run measurements (clock stamps, dates, durations) replaced, for comparison only. */
export function stableText(text: unknown): string;

/** What differs between two envelopes of one fixture, on their stable fields. */
export function envelopeChanges(
	before: Record<string, unknown>,
	after: Record<string, unknown>,
): string[];

/** Every fixture under `currentRoot` whose content differs from `baselineRoot`. */
export function diffFixtureTrees(
	baselineRoot: string,
	currentRoot: string,
): { drifted: DriftedFixture[]; otherPlatform: string[]; total: number };

/** The refresh PR's body. */
export function renderDriftBody(
	drifted: readonly DriftedFixture[],
	skipped: readonly string[],
	total: number,
	otherPlatform?: readonly string[],
): string;

/** Run `capture`, stage the drift under `stageDir`, restore the fixtures. */
export function runCaptureDrift(options: {
	root: string;
	stageDir: string;
	capture: (root: string) => { status: number; output: string };
}): {
	drifted: DriftedFixture[];
	otherPlatform: string[];
	total: number;
	skipped: string[];
	captureStatus: number;
};
