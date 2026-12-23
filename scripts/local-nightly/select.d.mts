interface Fixture {
	lang: string;
}
export function select<F extends Fixture>(
	populations: Record<string, F[]>,
	wantedLayers: string[],
	names: string[],
	serversOf: (fixture: F) => string[],
): { layers: Record<string, string[]>; servers: string[]; unknown: string[] };
