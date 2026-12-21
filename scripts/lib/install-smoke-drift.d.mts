// Type declarations for install-smoke-drift.mjs (untyped .mjs imported from
// .ts tests). #2613.

export const INSTALL_SMOKE_DRIFT_TITLE: string;

export const GH_PATH_CANDIDATES: readonly string[];

export function resolveGhPath(exists?: (candidate: string) => boolean): string;

export type StepOutcome = "success" | "failure" | "cancelled" | "skipped";

export interface InstallSmokeDriftReport {
	version: string;
	steps: { name: string; outcome: string }[];
}

export function isValidReport(report: InstallSmokeDriftReport): boolean;

export function firstFailingStep(
	report: InstallSmokeDriftReport,
): string | null;

export function hasDrift(report: InstallSmokeDriftReport): boolean;

export function isCleanRun(report: InstallSmokeDriftReport): boolean;

export type DriftAction =
	| "file-or-refresh"
	| "close-if-open"
	| "no-action"
	| "unknown";

export function decideAction(report: InstallSmokeDriftReport): DriftAction;

export function buildInstallSmokeDriftBody(
	report: InstallSmokeDriftReport,
	opts?: { runUrl?: string | null },
): string;

export function buildInstallSmokeDriftComment(
	report: InstallSmokeDriftReport,
): string;

// #6238: the scheduled-run job table.
export function scheduledRedTitle(workflow: string): string;

// #6293: how a scheduled-run tracker is found, and what a new one is filed with.
export const SCHEDULED_RED_LOOKUP_LABEL: string;
export const SCHEDULED_RED_CREATE_LABELS: string;

export interface RunJob {
	name: string;
	conclusion: string | null | undefined;
	steps: number;
	labels: readonly string[];
}

export interface RedJob {
	name: string;
	conclusion: string;
	unacquired: boolean;
}

export function isUnacquiredMacosLeg(job: RunJob): boolean;

export function redJobs(
	jobs: RunJob[],
	runConclusion: string | null | undefined,
): RedJob[];

export function decideRunAction(run: {
	jobs: RunJob[];
	runConclusion: string | null | undefined;
	attempt: number;
}): {
	action: "retry" | "file-or-refresh" | "close-if-open";
	red: RedJob[];
};

export function redSetMarker(red: { name: string }[], day: string): string;

export function buildInstallSmokeRedBody(
	red: RedJob[],
	opts: {
		workflow: string;
		runUrl?: string | null;
		attempt: number;
		day: string;
		escalated?: { name: string; days: string[] }[];
	},
): string;

export function buildInstallSmokeRedComment(
	red: RedJob[],
	opts: { runUrl?: string | null; attempt: number; day: string },
): string;
