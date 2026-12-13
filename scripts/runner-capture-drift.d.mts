// Types for the (plain-JS) nightly runner re-capture drift script.

/** Repository-relative root of the committed fixtures. */
export const FIXTURE_ROOT: string;

export interface DriftedFixture {
	rel: string;
	kind: "changed" | "added";
	tool: string;
	changes: string[];
	/** Why a changed fixture was admitted: the runner's tool is the fixture's version or newer. */
	versionClass?: "same-version" | "newer";
}

/** A changed fixture the night did not re-capture. */
export interface HeldFixture {
	rel: string;
	tool: string;
	reason: "CI tool older than fixture" | "version unknown";
	fixtureVersion: string;
	runnerVersion: string;
}

/** Admit a fixture for re-capture only when the runner's tool is the same version or newer; hold the rest. */
export function classifyVersions(
	fixtureVersion: unknown,
	runnerVersion: unknown,
):
	| { class: "same-version" | "newer" }
	| { held: "CI tool older than fixture" | "version unknown" };

/** The held fixtures as a list with both versions. */
export function renderHeld(
	held: readonly HeldFixture[],
	limit?: number,
): string;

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
): {
	drifted: DriftedFixture[];
	held: HeldFixture[];
	otherPlatform: string[];
	total: number;
};

/** The nightly fixture drift PR body, in the shared bot PR template shape. */
export function renderDriftBody(
	drifted: readonly DriftedFixture[],
	skipped: readonly string[],
	total: number,
	otherPlatform?: readonly string[],
	held?: readonly HeldFixture[],
): string;

/** Run `capture`, stage the drift under `stageDir`, restore the fixtures. */
export function runCaptureDrift(options: {
	root: string;
	stageDir: string;
	capture: (root: string) => { status: number; output: string };
	summaryFile?: string;
}): {
	drifted: DriftedFixture[];
	held: HeldFixture[];
	otherPlatform: string[];
	total: number;
	skipped: string[];
	captureStatus: number;
};
