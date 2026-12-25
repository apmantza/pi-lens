/**
 * #6541: whether a changed path is one another file's answer depends on. The
 * one rule, moved here from the workspace-diagnostics cache (#4346), which
 * asks it for a stored entry; the delete reconcile (`gone-importers.ts`) asks
 * it for a blocker and a widget row.
 *
 * It answers `unknown` apart from `out`, because the stores disagree on what a
 * doubt costs: a clean answer must not survive one, and the commit gate must
 * not release a finding on one. A leaf with no I/O of its own.
 */
export type ScopeVerdict = "in" | "out" | "unknown";

/** What is known of one file's dependencies, `normalizeMapKey` spellings. */
export interface DependencyScope {
	self: string;
	/** Whether an import of the file resolves to the path. */
	importsPath: (changed: string) => boolean;
	/** The name parts of its import sources that resolve to nothing. */
	unresolvedNames: ReadonlySet<string> | undefined;
	/** Its implicit scope (`implicitScopeOf`); absent when not modelled. */
	implicit: ((changed: string) => boolean) | undefined;
	/** Whether the imports are all of its dependencies. */
	complete: boolean;
}

/**
 * `namesOf` answers the names an import source could spell `changed` by. A
 * path that is gone resolves to nothing, so its names are what is left of the
 * import: a plain import, an index file and a `tsconfig` alias all keep one.
 */
export function judgeDependencyScope(
	scope: DependencyScope,
	changed: string,
	namesOf: (changed: string) => readonly string[],
): ScopeVerdict {
	const names = scope.unresolvedNames;
	if (
		changed !== scope.self &&
		(scope.importsPath(changed) ||
			(names !== undefined &&
				names.size > 0 &&
				namesOf(changed).some((name) => names.has(name))) ||
			scope.implicit?.(changed) === true)
	)
		return "in";
	return scope.implicit !== undefined && scope.complete ? "out" : "unknown";
}
