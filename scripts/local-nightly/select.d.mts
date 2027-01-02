interface Fixture {
	lang: string;
}
interface InstallerTool {
	id: string;
	binaryName?: string;
}
export function programFixtures(
	fixtures: ReadonlyArray<{ lang: string; tools?: readonly string[] }>,
	tools: ReadonlyArray<InstallerTool>,
): Record<string, string[]>;
export function select<F extends Fixture>(
	populations: Record<string, F[]>,
	wantedLayers: string[],
	names: string[],
	serversOf: (fixture: F) => string[],
): { layers: Record<string, string[]>; servers: string[]; unknown: string[] };
export function refusal(
	unknown: string[],
	populations: Record<string, Fixture[]>,
	listed: boolean,
): string;
export const ROW_TOOLCHAINS: Record<string, string[]>;
export function addToolchainServers(
	layers: Record<string, string[]>,
	servers: string[],
	toolchains?: Record<string, string[]>,
): string[];
