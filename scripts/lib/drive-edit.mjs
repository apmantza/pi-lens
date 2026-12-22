// #6475 slice 3: the one edit a nightly cell measures. It does what production
// does after a write tool: the file is on disk, the post-write pipeline syncs
// it (`resyncLspFile`), then the dispatch lsp runner judges it. No wait, scope
// or save option is restated here; a change to any of them changes the cell.
//
// The runner returns findings in the dispatcher's shape and drops the touch's
// confirmation, so the driver also hands back what the runner's own
// `touchFile` call was sent and resolved.
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const RUNNER_TOUCH_SOURCE = "dispatch-lsp-runner";

/**
 * The flags an operator would have set for this cell: an opt-in auxiliary the
 * fixture names is on, and `primaryOnly` switches the default-on ones off.
 */
function flagsFor(profiles, auxiliaryServerIds, primaryOnly) {
	return (flag) => {
		for (const profile of profiles) {
			if (profile.killSwitchFlag === flag) return primaryOnly;
			if (profile.optInFlag === flag)
				return !primaryOnly && auxiliaryServerIds.includes(profile.serverId);
		}
		return undefined;
	};
}

/**
 * Build `driveEdit(file, content, options)` over the given production entry
 * points. It resolves `{ touched, options, result }`: the runner's touch
 * result, the options it was sent with, and the runner's verdict. `touched` and
 * `options` are undefined when the runner sent no local touch.
 *
 * `traceSource` renames the runner touch's log label, so one touch's
 * `lsp_touch_file` row can be told from the next one's.
 */
export function createEditDriver({
	lsp,
	resyncLspFile,
	createDispatchContext,
	lspRunner,
	FactStore,
	profiles,
}) {
	return async function driveEdit(
		file,
		content,
		{ cwd, auxiliaryServerIds = [], primaryOnly = false, traceSource } = {},
	) {
		const getFlag = flagsFor(profiles, auxiliaryServerIds, primaryOnly);
		fs.writeFileSync(file, content);
		const readStamp = performance.now();
		const touch = { touched: undefined, options: undefined };
		const owned = Object.getOwnPropertyDescriptor(lsp, "touchFile");
		const original = lsp.touchFile;
		lsp.touchFile = async (filePath, text, options) => {
			if (options?.source !== RUNNER_TOUCH_SOURCE)
				return original.call(lsp, filePath, text, options);
			touch.options = traceSource
				? { ...options, source: traceSource }
				: options;
			touch.touched = await original.call(lsp, filePath, text, touch.options);
			return touch.touched;
		};
		try {
			await resyncLspFile(
				file,
				content,
				true,
				false,
				getFlag,
				() => {},
				readStamp,
			);
			const result = await lspRunner.run(
				createDispatchContext(file, cwd, { getFlag }, new FactStore(), false),
			);
			return { ...touch, result };
		} finally {
			if (owned) Object.defineProperty(lsp, "touchFile", owned);
			else delete lsp.touchFile;
		}
	};
}

/** The driver over the built production modules (`npm run build:dist`). */
export async function loadEditDriver(repoRoot, lsp) {
	const load = (...parts) =>
		import(pathToFileURL(path.join(repoRoot, "dist", ...parts)).href);
	const [pipeline, dispatcher, runner, facts, auxiliary] = await Promise.all([
		load("clients", "pipeline.js"),
		load("clients", "dispatch", "dispatcher.js"),
		load("clients", "dispatch", "runners", "lsp.js"),
		load("clients", "dispatch", "fact-store.js"),
		load("clients", "dispatch", "auxiliary-lsp.js"),
	]);
	return createEditDriver({
		lsp,
		resyncLspFile: pipeline.resyncLspFile,
		createDispatchContext: dispatcher.createDispatchContext,
		lspRunner: runner.default,
		FactStore: facts.FactStore,
		profiles: auxiliary.AUXILIARY_LSP_PROFILES,
	});
}
