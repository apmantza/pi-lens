/**
 * #6637: the one answer to "which folders outside the project does this
 * client read": what its server registered, and, for a server measured to read
 * a folder it never names, what the project's own config declares.
 *
 * - pyright (1.1.414) registers `**` only: `extraPaths` in
 *   `pyrightconfig.json`, else in `pyproject.toml` `[tool.pyright]`.
 * - gopls (0.25.0) registers no `replace` target: local `replace` in the
 *   root's `go.work` and `go.mod` and in each `use` member's `go.mod`, and the
 *   `use` folders.
 *
 * The folders are candidates. Admission and budget stay with
 * `admitOutsideFolder` and its look. A folder only the config names is marked
 * `configOnly`: it adds knowledge, so what cannot be read or watched of it is
 * recorded and never makes an answer unconfirmed. Config is read only for a
 * trusted project, at each question: nothing is kept.
 */
import * as path from "node:path";
import { normalizeToLF } from "../host-edit-normalize.js";
import {
	isAbsoluteFilePath,
	isWithinPathShape,
	joinPathForShape,
} from "../path-utils.js";
import { getProjectTrustState } from "../project-trust.js";
import {
	readResolverJson,
	readResolverText,
} from "../review-graph/resolver-project-files.js";
import { parseJsonc } from "../review-graph/tsconfig-paths.js";
import { tomlEntries } from "../tool-config-presence.js";
import {
	type RegisteredOutsideRoot,
	registeredOutsideRoots,
} from "./watch-queue.js";
import type { WatchedFileRoot } from "./watch-queue.js";

/** One config read: the folders named, and why a part could not be read. */
interface Declared {
	dirs: string[];
	unreadable: Array<{ file: string; detail: string }>;
}

/** A config entry, relative to the folder of the file that holds it. */
const entryDir = (file: string, entry: string): string =>
	isAbsoluteFilePath(entry)
		? entry
		: joinPathForShape(path.dirname(file), entry);

/** The text of `file`, `undefined` when absent; another failure is recorded. */
function textOf(declared: Declared, file: string): string | undefined {
	const read = readResolverText(file);
	if (read.kind !== "ok" && read.kind !== "missing")
		declared.unreadable.push({ file, detail: "the file is " + read.kind });
	return read.text;
}

/** The folders of one `extraPaths`, `undefined` when it is absent or unread. */
function extraPathsIn(
	declared: Declared,
	file: string,
	value: unknown,
): string[] | undefined {
	if (value === undefined) return undefined;
	if (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
		return value.map((entry) => entryDir(file, entry));
	declared.unreadable.push({
		file,
		detail: "extraPaths is not a list of paths",
	});
	return undefined;
}

/** A TOML array of one-line strings and nothing else, or `undefined`. */
function tomlStringList(value: string): string[] | undefined {
	const body = /^\s*\[([\s\S]*)\]\s*$/.exec(value)?.[1];
	const item = /\s*(?:"((?:[^"\\\n]|\\\\)*)"|'([^'\n]*)')\s*(?:,|$)/y;
	if (body === undefined) return undefined;
	const items: string[] = [];
	const text = body.trimEnd();
	while (item.lastIndex < text.length) {
		const match = item.exec(text);
		if (!match) return undefined;
		items.push(match[1]?.replace(/\\\\/g, "\\") ?? match[2] ?? "");
	}
	return items;
}

/** The two pyright keys that name folders. */
interface PyrightFolders {
	extraPaths: string[];
	environments: string[];
}

/**
 * One pyright config file, JSON or TOML by name, and the base it `extends`.
 * The base comes first, and a key of this file replaces the base's key, as in
 * pyright. `seen` ends a loop of `extends`.
 */
function readPyright(
	declared: Declared,
	folders: PyrightFolders,
	file: string,
	seen = new Set<string>(),
): void {
	if (seen.has(file)) return;
	seen.add(file);
	const follow = (base: unknown) => {
		if (typeof base === "string")
			readPyright(declared, folders, entryDir(file, base), seen);
		else if (base !== undefined)
			declared.unreadable.push({ file, detail: "`extends` is not a path" });
	};
	if (!file.endsWith(".toml")) {
		const read = readResolverJson<Record<string, unknown>>(file, parseJsonc);
		if (read.kind === "missing") return;
		const config = read.kind === "ok" ? read.value : undefined;
		if (typeof config !== "object" || !config || Array.isArray(config)) {
			declared.unreadable.push({
				file,
				detail:
					read.kind === "ok" ? "not an object" : "the file is " + read.kind,
			});
			return;
		}
		follow(config.extends);
		folders.extraPaths =
			extraPathsIn(declared, file, config.extraPaths) ?? folders.extraPaths;
		const environments = config.executionEnvironments;
		if (Array.isArray(environments))
			folders.environments = environments.flatMap(
				(one) => extraPathsIn(declared, file, one?.extraPaths) ?? [],
			);
		else if (environments !== undefined)
			declared.unreadable.push({
				file,
				detail: "executionEnvironments is not a list",
			});
		return;
	}
	const text = textOf(declared, file);
	if (text === undefined) return;
	const entries = [...tomlEntries(text)];
	const base = entries.find(
		({ table, key }) => table === "tool.pyright" && key === "extends",
	);
	if (base) follow(tomlStringList("[" + base.value + "]")?.[0] ?? null);
	let environments: string[] | undefined;
	for (const { table, key, value } of entries) {
		const inEnvironment = table === "tool.pyright.executionEnvironments";
		const inPyright = table === "tool.pyright";
		// `follow` has read it; the base's own name may hold `extraPaths`.
		if (inPyright && key === "extends") continue;
		if (inPyright && key === "executionEnvironments") {
			// Only a list replaces the base's list, as in pyright.
			if (value.startsWith("[")) environments ??= [];
			else
				declared.unreadable.push({
					file,
					detail: "executionEnvironments is not a list",
				});
		}
		if (inEnvironment) environments ??= [];
		if (key === "extraPaths" && (inPyright || inEnvironment)) {
			const dirs = extraPathsIn(declared, file, tomlStringList(value) ?? value);
			if (inEnvironment) environments?.push(...(dirs ?? []));
			else folders.extraPaths = dirs ?? folders.extraPaths;
		} else if (
			(key + "=" + value).includes("extraPaths") &&
			(table === "" || table === "tool" || table.startsWith("tool.pyright"))
		)
			declared.unreadable.push({
				file,
				detail: "an `extraPaths` form that is not read",
			});
	}
	folders.environments = environments ?? folders.environments;
}

function readPython(declared: Declared, root: string): void {
	const json = path.join(root, "pyrightconfig.json");
	// pyright reads `pyproject.toml` only without a `pyrightconfig.json`.
	const folders: PyrightFolders = { extraPaths: [], environments: [] };
	readPyright(
		declared,
		folders,
		readResolverJson(json, parseJsonc).kind === "missing"
			? path.join(root, "pyproject.toml")
			: json,
	);
	declared.dirs.push(...folders.extraPaths, ...folders.environments);
}

const GO_VERBS = new Set(
	"module go toolchain require exclude replace retract tool godebug ignore use".split(
		" ",
	),
);
/** A `replace` target that is a folder, not a module path. */
const isGoFolder = (text: string): boolean =>
	/^(?:\.\.?(?:[/\\]|$)|\/|[A-Za-z]:[/\\])/.test(text);

/**
 * `go.mod` / `go.work` read by a closed line grammar: the local `replace`
 * targets and `use` folders. A line it does not know is reported.
 */
function readGoFile(declared: Declared, file: string): string[] {
	const used: string[] = [];
	const text = textOf(declared, file);
	let block: string | undefined;
	for (const line of normalizeToLF(text ?? "").split("\n")) {
		const tokens = line
			.replace(/\/\/.*$/, "")
			.trim()
			.split(/\s+/);
		if (tokens[0] === "") continue;
		if (block !== undefined && tokens[0] === ")") {
			block = undefined;
			continue;
		}
		const verb = block ?? (tokens.shift() as string);
		if (block === undefined && tokens.join("") === "(" && GO_VERBS.has(verb)) {
			block = verb;
			continue;
		}
		let target: string | undefined;
		if (verb === "use" && tokens.length === 1) target = tokens[0];
		else if (verb === "replace") {
			const arrow = tokens.indexOf("=>");
			const right = tokens.slice(arrow + 1);
			if (arrow === 1 || arrow === 2) {
				if (right.length === 1) target = right[0];
				// `module version` replacement: no folder is named.
				else if (right.length === 2 && /^v\d/.test(right[1] as string))
					continue;
			}
		} else if (verb !== "use" && GO_VERBS.has(verb)) continue;
		// `use` always names a folder; so does a `replace` with no version.
		if (
			target === undefined ||
			/["`]/.test(target) ||
			(verb === "replace" && !isGoFolder(target))
		) {
			declared.unreadable.push({
				file,
				detail: "a line that is not read: " + line.trim().slice(0, 80),
			});
		} else {
			const dir = entryDir(file, target);
			declared.dirs.push(dir);
			if (verb === "use") used.push(dir);
		}
	}
	return used;
}

function readGo(declared: Declared, root: string): void {
	const members = readGoFile(declared, path.join(root, "go.work"));
	for (const dir of new Set([root, ...members]))
		readGoFile(declared, path.join(dir, "go.mod"));
}

/** The servers measured to read a folder their registration does not name. */
const CONFIG_READERS: Record<
	string,
	(declared: Declared, root: string) => void
> = { python: readPython, go: readGo };

function declaredOutsideRoots(
	serverId: string,
	root: string,
): RegisteredOutsideRoot[] {
	const reader = CONFIG_READERS[serverId];
	if (!reader || getProjectTrustState() !== "trusted") return [];
	const declared: Declared = { dirs: [], unreadable: [] };
	reader(declared, root);
	return [
		...declared.dirs
			.filter((dir) => !isWithinPathShape(dir, root))
			.map((registeredDir) => ({ registeredDir, configOnly: true })),
		...declared.unreadable.map(({ file, detail }) => ({
			registeredDir: file,
			unreadable: detail,
			configOnly: true,
		})),
	];
}

/** Every outside folder `client` reads, whatever named it. */
export function clientOutsideRoots(client: {
	serverId: string;
	root: string;
	watchedFileRoots?(): readonly WatchedFileRoot[];
}): RegisteredOutsideRoot[] {
	return registeredOutsideRoots({
		outsideRoots: [
			...(client.watchedFileRoots?.() ?? []),
			...declaredOutsideRoots(client.serverId, client.root),
		],
	});
}
