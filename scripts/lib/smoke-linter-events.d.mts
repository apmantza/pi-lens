export type Event =
	| "planted"
	| "fixed"
	| "ignored"
	| "broken"
	| "autofix"
	| "absent"
	| "awkward"
	| "above";
export type EventSpec =
	| { none: string }
	| { files: Record<string, string>; didNotRun?: string; sameRule?: true };
export interface Expected {
	line: number;
	rule?: string;
	severity?: "error" | "warning" | "info" | "hint";
	advisory?: string;
	source: string;
}
export type AboveSpec =
	| { none: string }
	| {
			file: string;
			rule: string;
			off: { rule?: string; line?: number };
			files: Record<string, string>;
			control: Record<string, string>;
			from: string;
	  };
export interface LinterSpec {
	planted: Expected;
	otherPlanted?: Record<string, Expected>;
	above: AboveSpec;
	awkward?: { at: string; setup?: string | string[] };
	row: string;
	rule?: string;
	alsoPlanted?: Record<
		string,
		{ file: string; files: Record<string, string>; planted: Expected }
	>;
	fixed: EventSpec;
	ignored: EventSpec;
	absent: { hide: string[] } | { none: string };
	broken: EventSpec;
	autofix: EventSpec | { row: string };
}
export const LINTER_EVENTS: Record<string, LinterSpec>;
export const DECLARED_SKIPS: Record<string, string>;
export const KNOWN_DEFECTS: Record<string, { issue: number; got: Answer }>;
export function linterNames(): string[];
export const NOT_LINTERS: Record<string, string>;
export interface Observation {
	status: string;
	failureKind?: string;
	skipFault?: string;
	skipReason?: string;
	inconclusive?: boolean;
	elsewhere?: boolean;
	diagnostics: Array<{
		rule?: string;
		line?: number;
		severity?: string;
		semantic?: string;
	}>;
}
export interface Judgement {
	kind: "ok" | "wrong" | "skip" | "threw";
	detail: string;
	got?: Answer;
}
export type Answer =
	| "clean"
	| "unreadable"
	| { line: number; severity: string };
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
		expected?: Omit<Expected, "source">;
		off?: { rule?: string; line?: number };
	},
): Judgement;
export function judgeFolder(changes: string[], compared: number): Judgement;
export const CACHE_FOLDERS: Record<string, Record<string, string>>;
export function changedPaths(
	before: Map<string, string>,
	after: Map<string, string>,
	linter: string,
	allowed?: string[],
): string[];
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
		known?: Record<
			string,
			{ issue: number; got: Answer; platforms?: string[] }
		>;
		platform?: string;
	},
): { state: string; detail: string };
export const AWKWARD_ROOT: string;
