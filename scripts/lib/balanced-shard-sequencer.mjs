/**
 * scripts/lib/balanced-shard-sequencer.mjs (#3771, #3801)
 *
 * vitest's `sequence.sequencer` hook: only `shard()` is overridden (the file
 * order inside a shard stays vitest's own `sort()`, so `groupOrder` phases and
 * failed-first ordering are untouched). `--shard=k/N` keeps the spec set
 * vitest already resolved across ALL projects and hands shard k its LPT
 * slice from scripts/lib/test-shard-assignment.mjs. The assignment is
 * recomputed, never communicated, by each of the N shard jobs.
 *
 * `PI_LENS_SHARD_SKIP_FILE` names a list of repo-relative posix paths (one per
 * line) the run leaves out BEFORE the cut, so the shards balance the files that
 * run (#5981: the weekly Windows full-suite run skips what the per-PR Windows
 * lane runs). An unreadable list throws: a shard that guessed would run a
 * different set than its siblings.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { BaseSequencer } from "vitest/node";
import {
	assignShards,
	loadShardWeights,
	median,
	projectWorkers,
	SHARD_WEIGHTS_FILE,
	shardLoads,
	specCost,
} from "./test-shard-assignment.mjs";

/** Repo-relative posix path, the key of the weights snapshot. */
function relativeId(root, moduleId) {
	return path.relative(root, moduleId).split(path.sep).join("/");
}

/** The paths `PI_LENS_SHARD_SKIP_FILE` names, empty when it is not set. */
function loadSkipSet(root) {
	const named = process.env.PI_LENS_SHARD_SKIP_FILE;
	if (!named) return new Set();
	return new Set(
		readFileSync(path.resolve(root, named), "utf8")
			.split(/\r?\n/)
			.filter(Boolean),
	);
}

export class BalancedShardSequencer extends BaseSequencer {
	async shard(allFiles) {
		const { config } = this.ctx;
		const { index, count } = config.shard;
		const skip = loadSkipSet(config.root);
		const files = allFiles.filter(
			(spec) => !skip.has(relativeId(config.root, spec.moduleId)),
		);
		if (skip.size > 0)
			this.ctx.logger?.log?.(
				`[shard-balance] ${allFiles.length - files.length} of ${allFiles.length} files skipped by PI_LENS_SHARD_SKIP_FILE`,
			);
		const weights = loadShardWeights(
			path.resolve(config.root, SHARD_WEIGHTS_FILE),
		);
		// A file the snapshot does not know costs the median of its own project's
		// known files: a new server test is not the 0.3 s of a typical unit file.
		const knownByProject = new Map();
		for (const spec of files) {
			const known = weights.files[relativeId(config.root, spec.moduleId)];
			if (known === undefined) continue;
			const name = spec.project?.name;
			knownByProject.set(name, [...(knownByProject.get(name) ?? []), known]);
		}
		const typical = new Map(
			[...knownByProject].map(([name, seconds]) => [name, median(seconds)]),
		);
		let unmodeled = 0;
		const items = files.map((spec) => {
			const rel = relativeId(config.root, spec.moduleId);
			const known = weights.files[rel];
			if (known === undefined) unmodeled += 1;
			return {
				id: rel,
				cost: specCost(
					known ?? typical.get(spec.project?.name) ?? weights.median,
					projectWorkers(spec.project?.name),
				),
				spec,
			};
		});
		const assignment = assignShards(items, count);
		const { loads, files: counts } = shardLoads(items, assignment, count);
		const mean = loads.reduce((sum, load) => sum + load, 0) / count;
		this.ctx.logger?.log?.(
			`[shard-balance] shard ${index}/${count}: ${counts[index - 1]} of ${files.length} files, planned ${loads[index - 1].toFixed(0)}s against a ${mean.toFixed(0)}s mean (slowest shard ${Math.max(...loads).toFixed(0)}s, ${unmodeled} files without a recorded duration)`,
		);
		return items
			.filter((item) => assignment.get(item.id) === index)
			.map((item) => item.spec);
	}
}
