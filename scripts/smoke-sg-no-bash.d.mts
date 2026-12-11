// Type declarations for smoke-sg-no-bash.mjs (untyped .mjs imported from .ts tests). #5944.

export function environmentProblems(options?: {
	platform?: string;
	env?: Record<string, string | undefined>;
	allowNonWindows?: boolean;
}): string[];

export function plantDecoyBash(
	dir: string,
	basePath: string,
): { marker: string; overrides: Record<string, string> };

export function probeChildEnvironment(
	env: Record<string, string | undefined>,
	root?: string,
): Record<string, string | undefined>;

export interface ChildProbeResult {
	decoyReached: boolean;
	available: boolean;
	matches?: number;
	error?: string;
}

export function childProbe(options: {
	dir: string;
	marker: string;
	client?: {
		ensureAvailable(): Promise<boolean>;
		search(
			pattern: string,
			lang: string,
			paths: string[],
		): Promise<{ totalMatches: number; error?: string }>;
	};
	spawn?: (
		command: string,
		args: string[],
		options?: object,
	) => Promise<unknown>;
}): Promise<ChildProbeResult>;

export function resultProblems(
	result: ChildProbeResult | undefined,
	marker: string,
): string[];

export function runProbe(options?: {
	allowNonWindows?: boolean;
}): Promise<{ problems: string[]; notes: string[] }>;
