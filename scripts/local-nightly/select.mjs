/**
 * Pick the fixtures one local run executes (#6498). `populations` maps each
 * harness layer to its fixtures; `serversOf` names the registry servers a
 * fixture runs. A name is a fixture or a server; no name picks every fixture.
 */
/** #6634: the fixture langs each installer program file serves. */
export function programFixtures(fixtures, tools) {
	const binaryOf = new Map(
		tools.map((tool) => [tool.id, tool.binaryName ?? tool.id]),
	);
	const programs = {};
	for (const fx of fixtures) {
		for (const tool of fx.tools ?? []) {
			const program = binaryOf.get(tool) ?? tool;
			(programs[program] ??= []).push(fx.lang);
		}
	}
	return programs;
}

export function select(populations, wantedLayers, names, serversOf) {
	const matches = (fx, name) =>
		fx.lang === name || serversOf(fx).includes(name);
	const all = Object.values(populations).flat();
	const unknown = names.filter((name) => !all.some((fx) => matches(fx, name)));
	const picked = (fx) =>
		names.length === 0 || names.some((name) => matches(fx, name));

	const layers = {};
	for (const layer of wantedLayers) {
		const langs = populations[layer].filter(picked).map((fx) => fx.lang);
		if (langs.length > 0) layers[layer] = [...new Set(langs)];
	}
	const servers = [...new Set(all.filter(picked).flatMap(serversOf))].sort();
	return { layers, servers, unknown };
}
