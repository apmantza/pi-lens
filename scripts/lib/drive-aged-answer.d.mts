export interface AgedFinding {
	serverId?: string;
	message: string;
}
export const AGED_ASK_LIMIT_MS: number;
export function agedAnswerPopulation<T extends { lang: string }>(
	fixtures: readonly T[],
): T[];
export function driveAgedAnswer(options: {
	ask: () => Promise<readonly AgedFinding[]>;
	service: { getAllDiagnostics(): Promise<ReadonlyMap<string, unknown>> };
	serverId: string;
	wanted: string;
}): Promise<{ state: "pass" | "fail"; detail: string; diags?: number }>;
export function runLspAgedAnswer(options: {
	langs?: string[];
	install?: boolean;
	harness: Record<string, unknown>;
}): Promise<number>;
