export const FORCE_WORKER_FAIL_ENV: string;
export const FORCED_ERROR_MARKER: string;
export function rpcMessageFailure(message: unknown): string | undefined;
export function logRecordFailure(
	file: "extension.log" | "latency.log",
	record: unknown,
	allowFallbackReason?: string,
): string | undefined;
export function isExtensionError(message: unknown): boolean;
export interface RpcSession {
	child: import("node:child_process").ChildProcess;
	failures: string[];
	extensionErrors: unknown[];
	stderrTail: string[];
	exited: { code: number | null; signal: string | null } | undefined;
	commandsResponse: { data?: { commands?: unknown[] } } | undefined;
	agentEnd:
		| { messages?: Array<{ role?: string; stopReason?: string }> }
		| undefined;
	onMessage(fn: (message: Record<string, unknown>) => void): void;
	onExit(fn: (code: number | null, signal: string | null) => void): void;
	send(message: unknown): void;
	kill(): void;
}
export function startRpcSession(
	piBin: string,
	options: {
		args: string[];
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		shell?: boolean;
		stderr?: "pipe" | "inherit";
	},
): RpcSession;
export function startFakeProvider(
	reply?: (body: {
		messages?: unknown[];
	}) =>
		| { content?: string; toolCall?: { name: string; args: unknown } }
		| Promise<{ content?: string; toolCall?: { name: string; args: unknown } }>,
): Promise<{
	server: import("node:http").Server;
	state: { requests: number };
	port: number;
}>;
export function writeAgentDir(
	agentDir: string,
	port: number,
	linkAmbientPackages: boolean,
): void;
export function run(
	piBin: string,
	options: { extension?: string; failWorker?: boolean },
): Promise<{ code: number; installFailed: boolean }>;

export function tsServerOutcome(
	latencyRecords: ReadonlyArray<Record<string, any>>,
	sessionstartText: string,
): { started: true } | { started: false; line: string } | undefined;

export const MAX_LOADER_CACHE_FILE_BYTES: number;
export interface StartRound {
	first: number;
	second: number;
	cachedBytes: number;
	peakKb?: number;
}
export function sampleStarts(
	piBin: string,
	options: { extension?: string; bare?: boolean },
): Promise<StartRound[]>;
export function startBudgetFailures(
	rounds: readonly StartRound[],
	budgetMs: number,
): string[];
export function median(values: readonly number[]): number;
