/**
 * Rows that load a toolchain the shared LSP recipe already provisions. SwiftLint
 * loads libsourcekitdInProc.so from the Swift toolchain even in a linter-only
 * run, so a linter plan that includes it asks for that server payload.
 */
export const ROW_TOOLCHAINS = {
	swiftlint: ["swift"],
};

/** Add the toolchain payloads the selected rows need to the server list. */
export function addToolchainServers(
	layers,
	servers,
	toolchains = ROW_TOOLCHAINS,
) {
	const out = [...servers];
	for (const planned of Object.values(layers))
		for (const lang of planned)
			for (const id of toolchains[lang] ?? [])
				if (!out.includes(id)) out.push(id);
	return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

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

/**
 * Pick the fixtures one local run executes (#6498). `populations` maps each
 * harness layer to its fixtures; `serversOf` names the registry servers a
 * fixture runs. A name is a fixture or a server; no name picks every fixture.
 */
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

/**
 * What an unknown name is answered with. A table layer's names are its rows, so
 * they are listed; an LSP layer also takes server ids.
 */
export function refusal(unknown, populations, listed) {
	const said = `no fixture and no server is named: ${unknown.join(", ")}`;
	if (!listed) return said;
	const names = Object.values(populations).flat();
	return `${said}; there are ${[...new Set(names.map((fx) => fx.lang))].join(", ")}`;
}
