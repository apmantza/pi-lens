export type Event =
	| "planted"
	| "fixed"
	| "ignored"
	| "broken"
	| "autofix"
	| "absent";
export type EventSpec =
	| { none: string }
	| { files: Record<string, string>; didNotRun?: string; sameRule?: true };
export interface LinterSpec {
	row: string;
	rule?: string;
	alsoPlanted?: Record<string, { file: string; files: Record<string, string> }>;
	fixed: EventSpec;
	ignored: EventSpec;
	absent: { hide: string[] } | { none: string };
	broken: EventSpec;
	autofix: EventSpec | { row: string };
}
export const LINTER_EVENTS: Record<string, LinterSpec>;
export const DECLARED_SKIPS: Record<string, string>;
export const KNOWN_DEFECTS: Record<string, string | number>;
export function linterNames(): string[];
export const NOT_LINTERS: Record<string, string>;
export interface Observation {
	status: string;
	failureKind?: string;
	skipFault?: string;
	skipReason?: string;
	inconclusive?: boolean;
	diagnostics: Array<{ rule?: string }>;
}
export interface Judgement {
	kind: "ok" | "wrong" | "skip" | "threw";
	detail: string;
}
export function describeObservation(seen: Observation | undefined): string;
export function readsClean(seen: Observation | undefined): boolean;
export function judgeEvent(
	event: Event | string,
	seen: Observation | undefined,
	context?: {
		rule?: string;
		proven?: boolean;
		didNotRun?: string;
		notRun?: string;
		sameRule?: boolean;
	},
): Judgement;
export function judgeAutofix(run: {
	attempted: boolean;
	after: string;
	expected: string;
	skipReason?: string;
}): Judgement;
export function declare(
	linter: string,
	event: string,
	judged: Judgement,
	lists?: {
		skips?: Record<string, string>;
		known?: Record<string, string | number>;
	},
): { state: string; detail: string };
