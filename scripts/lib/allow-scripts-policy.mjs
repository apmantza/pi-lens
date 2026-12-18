/**
 * Pure `allowScripts` policy check (#1185). Reconciles `package.json`'s
 * `allowScripts` map with the resolved `package-lock.json`, so a lifecycle
 * script that npm would run (or, under `--strict-allow-scripts`, refuse) is
 * always a reviewed decision in the same PR as the lockfile change.
 *
 * Why a checker and not just npm's `--strict-allow-scripts`: npm only reports
 * the first unreviewed set at install time, never a STALE or name-only approval
 * and never a floating direct range (#1176: `@ast-grep/cli` moved to 0.45.x
 * while its approval stayed at 0.44.1 and nothing failed).
 *
 * The lockfile records `hasInstallScript` but not the phase, so the caller may
 * pass `readPhases(installPath)` to name the phase from an installed tree.
 */

const EXACT_VERSION =
	/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const INSTALL_PHASES = ["preinstall", "install", "postinstall"];
const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
];

function isJsonObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Split `name@version`, `name`, or `@scope/name@version` at the version `@`. */
export function splitPolicyKey(key) {
	const at = key.lastIndexOf("@");
	if (at <= 0) return { name: key, version: undefined };
	return { name: key.slice(0, at), version: key.slice(at + 1) };
}

function packageNameOf(installPath, entry) {
	if (typeof entry.name === "string") return entry.name;
	const marker = "node_modules/";
	return installPath.slice(installPath.lastIndexOf(marker) + marker.length);
}

/**
 * Every distinct name@version the lockfile resolves with an install script
 * that npm would run. Bundled and linked entries never run theirs.
 */
export function collectLifecyclePackages(lock) {
	const byId = new Map();
	for (const [installPath, entry] of Object.entries(lock?.packages ?? {})) {
		if (installPath === "" || !isJsonObject(entry)) continue;
		if (entry.hasInstallScript !== true || entry.inBundle === true) continue;
		if (entry.link === true || typeof entry.version !== "string") continue;
		const name = packageNameOf(installPath, entry);
		const id = `${name}@${entry.version}`;
		const found = byId.get(id) ?? {
			name,
			version: entry.version,
			paths: [],
		};
		found.paths.push(installPath);
		byId.set(id, found);
	}
	return [...byId.values()].sort((a, b) =>
		`${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
	);
}

function describePhase(readPhases, pkg) {
	const phases = readPhases?.(pkg.paths[0]);
	if (!phases) return "phase unknown (package not installed)";
	return phases.length > 0
		? `phase ${phases.join("+")}`
		: "phase install (implicit, binding.gyp)";
}

/** Phases of an installed manifest's own `scripts`, for the report only. */
export function installPhasesOf(manifest) {
	const scripts = isJsonObject(manifest?.scripts) ? manifest.scripts : {};
	return INSTALL_PHASES.filter((phase) => typeof scripts[phase] === "string");
}

function isExactSpec(spec) {
	if (typeof spec !== "string") return false;
	const target = spec.startsWith("npm:")
		? spec.slice(spec.lastIndexOf("@") + 1)
		: spec;
	return EXACT_VERSION.test(target);
}

/**
 * @returns {Array<{kind: string, subject: string, message: string, remediation: string}>}
 */
export function checkAllowScriptsPolicy(pkg, lock, { readPhases } = {}) {
	const problems = [];
	const add = (kind, subject, message, remediation) =>
		problems.push({ kind, subject, message, remediation });

	const policy = pkg?.allowScripts;
	if (policy !== undefined && !isJsonObject(policy)) {
		add(
			"invalid-policy",
			"allowScripts",
			"package.json allowScripts must be an object of name@version -> boolean",
			'Rewrite it as { "name@1.2.3": true | false }.',
		);
		return problems;
	}
	const entries = Object.entries(policy ?? {});
	const resolved = collectLifecyclePackages(lock);

	const covers = (key, value, p) => {
		const { name, version } = splitPolicyKey(key);
		if (name !== p.name) return false;
		return version === undefined ? value === false : version === p.version;
	};
	const isDecided = (p) =>
		entries.some(
			([key, value]) => typeof value === "boolean" && covers(key, value, p),
		);

	for (const [key, value] of entries) {
		const { name, version } = splitPolicyKey(key);
		if (typeof value !== "boolean") {
			add(
				"invalid-policy",
				key,
				`allowScripts["${key}"] must be true (approve) or false (skip), got ${JSON.stringify(value)}`,
				`Set it to true after reviewing the script, or false to skip it.`,
			);
			continue;
		}
		if (
			value === true &&
			!(version !== undefined && EXACT_VERSION.test(version))
		) {
			add(
				"unpinned-approval",
				key,
				`positive approval "${key}" is not an exact name@version`,
				`Replace it with "${name}@<resolved version>": true; a name-only or ranged approval trusts every future release.`,
			);
			continue;
		}
		if (
			value === false &&
			version !== undefined &&
			!EXACT_VERSION.test(version)
		) {
			add(
				"unpinned-approval",
				key,
				`skip entry "${key}" is neither an exact name@version nor a bare name`,
				`Use "${name}@<resolved version>": false or the bare name.`,
			);
			continue;
		}
		// Stale: the entry decides no resolved version of its name, and every
		// resolved version of that name is decided anyway (vacuously when the
		// name no longer resolves). An entry that decides a resolved version is
		// never stale (#1185 verify N-1: a bare skip beside an exact key); one
		// that decides none while a version is undecided is reported once,
		// against that package, as version-mismatch below (#1185 review F1).
		const sameName = resolved.filter((p) => p.name === name);
		if (
			!sameName.some((p) => covers(key, value, p)) &&
			sameName.every(isDecided)
		) {
			add(
				"stale-approval",
				key,
				sameName.length === 0
					? `"${key}" no longer resolves to a package with an install script in package-lock.json`
					: `"${key}" matches no resolved version of ${name}; the other entries already decide every resolved version`,
				`Delete allowScripts["${key}"] (the dependency was removed, bumped, or no longer has an install script).`,
			);
		}
	}

	for (const p of resolved) {
		if (isDecided(p)) continue;
		const where = `${p.paths[0]}${p.paths.length > 1 ? ` (+${p.paths.length - 1} more)` : ""}`;
		const id = `${p.name}@${p.version}`;
		const stale = entries
			.filter(([key]) => splitPolicyKey(key).name === p.name)
			.map(([key]) => key);
		if (stale.length > 0) {
			add(
				"version-mismatch",
				id,
				`${id} (${where}, ${describePhase(readPhases, p)}) resolves to ${p.version} but the policy decides ${stale.join(", ")}`,
				`Add or move the entry to "${id}" in the same PR as the lockfile bump, after re-reviewing the script.`,
			);
		} else {
			add(
				"missing-decision",
				id,
				`${id} (${where}, ${describePhase(readPhases, p)}) has an install script and no allowScripts decision`,
				`Review its script, then add "${id}": true (run it) or "${id}": false (skip it) to package.json allowScripts.`,
			);
		}
	}

	const resolvedByName = new Map(resolved.map((p) => [p.name, p]));
	for (const field of DEPENDENCY_FIELDS) {
		const section = pkg?.[field];
		if (!isJsonObject(section)) continue;
		for (const [name, spec] of Object.entries(section)) {
			const p = resolvedByName.get(name);
			if (!p || isExactSpec(spec)) continue;
			add(
				"floating-direct",
				`${name}@${spec}`,
				`direct ${field} entry ${name} ("${spec}") runs an install script (resolved ${p.version}) under a floating range`,
				`Pin it: "${name}": "${p.version}" in ${field}, and keep allowScripts["${name}@${p.version}"] in step.`,
			);
		}
	}
	return problems;
}

/**
 * Bun counterpart of the policy (#6187). Bun never reads `allowScripts`: it
 * runs a dependency's lifecycle script only when the install root lists the
 * package name in `trustedDependencies`. A git install of pi-lens makes this
 * package the root, so the two fields must name the same packages: exactly
 * those with an approving (`true`) entry. The field must be present (`[]` when
 * nothing is approved): without it Bun falls back to its default trusted list.
 * A name approved for one version and skipped for another cannot be expressed
 * by name, so it is reported instead of compared.
 */
export function checkBunTrustPolicy(pkg) {
	const problems = [];
	const add = (kind, subject, message, remediation) =>
		problems.push({ kind, subject, message, remediation });

	const trusted = pkg?.trustedDependencies;
	if (
		trusted !== undefined &&
		!(Array.isArray(trusted) && trusted.every((n) => typeof n === "string"))
	) {
		add(
			"invalid-policy",
			"trustedDependencies",
			"package.json trustedDependencies must be an array of package names",
			'Rewrite it as ["name", ...], listing each package allowScripts approves.',
		);
		return problems;
	}
	const { policy, approved, mixed } = nameDecisions(pkg);
	if (trusted === undefined) {
		const names = JSON.stringify(
			[...approved].sort((a, b) =>
				String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
			),
		);
		add(
			"bun-trust-absent",
			"trustedDependencies",
			"package.json has no trustedDependencies, so Bun falls back to its default trusted list and can run scripts allowScripts never approved",
			`Add "trustedDependencies": ${names} to package.json (an empty list when nothing is approved).`,
		);
	}
	for (const name of [...mixed].sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	)) {
		const versions = Object.entries(policy)
			.filter(([key]) => splitPolicyKey(key).name === name)
			.map(([key, value]) => `${key}: ${value}`)
			.sort((a, b) =>
				String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
			)
			.join(", ");
		add(
			"bun-trust-mixed",
			name,
			`allowScripts approves some versions of ${name} and skips others (${versions}); Bun trusts by name, so it cannot follow that`,
			`Decide ${name} the same way for every version in allowScripts, then list it in trustedDependencies only if approved.`,
		);
	}
	if (trusted === undefined) return problems;
	problems.push(
		...nameMirrorProblems({
			listed: new Set(trusted),
			approved,
			mixed,
			kindPrefix: "bun-trust",
			list: "trustedDependencies",
			runtime: "Bun",
			fixField: "package.json trustedDependencies",
		}),
	);
	return problems;
}

/**
 * pnpm counterpart of the policy (#6189). pnpm 10.26 and later read the
 * approved dependency build scripts from `allowBuilds` in the install root's
 * `pnpm-workspace.yaml`; pnpm 11 and 12 ignore a package.json
 * `pnpm.onlyBuiltDependencies` and block every script the map does not
 * approve, so a git install ran none of ours. `workspace` is the parsed file,
 * or `undefined` when it does not exist: an absent file or map is an empty
 * list, so each approved name is reported missing. Only `true` entries count;
 * a `false` entry mirrors a skip. A name mixed across versions is left to
 * `checkBunTrustPolicy`, which reports it once.
 */
export function checkPnpmBuildPolicy(pkg, workspace) {
	const invalid = (subject, message, remediation) => [
		{ kind: "invalid-policy", subject, message, remediation },
	];
	if (workspace !== undefined && !isJsonObject(workspace)) {
		return invalid(
			"pnpm-workspace.yaml",
			"pnpm-workspace.yaml must be a map",
			"Rewrite it as a map holding an allowBuilds map of package name to true or false.",
		);
	}
	const builds = workspace?.allowBuilds;
	if (builds !== undefined && !isJsonObject(builds)) {
		return invalid(
			"allowBuilds",
			"pnpm-workspace.yaml allowBuilds must be a map of package name to true or false",
			"Rewrite it as { name: true | false }, listing each package allowScripts approves.",
		);
	}
	// pnpm writes `name: set this to true or false` into this map itself on a
	// blocked install, so a string value is an undecided entry, not a list name.
	const undecided = Object.entries(builds ?? {}).find(
		([, value]) => typeof value !== "boolean",
	);
	if (undecided) {
		return invalid(
			`allowBuilds.${undecided[0]}`,
			`pnpm-workspace.yaml allowBuilds["${undecided[0]}"] must be true or false, got ${JSON.stringify(undecided[1])}`,
			"Decide it after reviewing the script: true when allowScripts approves it, false otherwise.",
		);
	}
	const { approved, mixed } = nameDecisions(pkg);
	return nameMirrorProblems({
		listed: new Set(
			Object.entries(builds ?? {})
				.filter(([, value]) => value === true)
				.map(([name]) => name),
		),
		approved,
		mixed,
		kindPrefix: "pnpm-builds",
		list: "pnpm-workspace.yaml allowBuilds",
		runtime: "pnpm",
		fixField: "pnpm-workspace.yaml allowBuilds (set to true)",
	});
}

/**
 * The names `allowScripts` decides for the package managers that trust by
 * name (Bun, pnpm): `approved` holds the names with only `true` entries,
 * `mixed` the names approved for one version and skipped for another. A
 * by-name list cannot express a mix, so no caller compares it.
 */
function nameDecisions(pkg) {
	const policy = isJsonObject(pkg?.allowScripts) ? pkg.allowScripts : {};
	const namesWith = (decision) =>
		new Set(
			Object.entries(policy)
				.filter(([, value]) => value === decision)
				.map(([key]) => splitPolicyKey(key).name),
		);
	const skipped = namesWith(false);
	const mixed = new Set([...namesWith(true)].filter((n) => skipped.has(n)));
	const approved = new Set([...namesWith(true)].filter((n) => !mixed.has(n)));
	return { policy, approved, mixed };
}

/**
 * The missing and unapproved halves of a by-name mirror of `allowScripts`,
 * shared by the Bun and pnpm checks so the two lists keep one meaning: every
 * approved name is listed, and nothing else is.
 */
function nameMirrorProblems({
	listed,
	approved,
	mixed,
	kindPrefix,
	list,
	runtime,
	fixField,
}) {
	const problems = [];
	for (const name of [...approved].sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	)) {
		if (listed.has(name)) continue;
		problems.push({
			kind: `${kindPrefix}-missing`,
			subject: name,
			message: `allowScripts approves ${name} but ${list} does not list it, so ${runtime} installs skip its script`,
			remediation: `Add "${name}" to ${fixField}.`,
		});
	}
	for (const name of [...listed].sort((a, b) =>
		String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
	)) {
		if (approved.has(name) || mixed.has(name)) continue;
		problems.push({
			kind: `${kindPrefix}-unapproved`,
			subject: name,
			message: `${list} lists ${name}, which allowScripts does not approve, so ${runtime} runs a script npm skips`,
			remediation: `Remove "${name}" from ${fixField}, or review its script and approve it in allowScripts.`,
		});
	}
	return problems;
}

/** The report CI and `npm run check:allow-scripts` print on failure. */
export function formatAllowScriptsProblems(problems) {
	const lines = [
		`allowScripts policy: ${problems.length} problem(s) between package.json and package-lock.json:`,
	];
	for (const p of problems) {
		lines.push(`  [${p.kind}] ${p.message}`, `      fix: ${p.remediation}`);
	}
	lines.push('Review procedure: CONTRIBUTING.md "Lifecycle-script approvals".');
	return lines.join("\n");
}
