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
 * The folders are candidates. Admission, budget and the unconfirmed fallback
 * stay with `admitOutsideFolder` and its look. An entry that cannot be read is
 * reported as `unreadable`, which reads unconfirmed, never clean. Config is
 * read only for a trusted project, and again only when a file read moved.
 */
import * as path from "node:path";
import { BoundedLruCache } from "../bounded-cache.js";
import { normalizeToml } from "../cargo-manifest.js";
import {
	isAbsoluteFilePath,
	isWithinPathShape,
	joinPathForShape,
} from "../path-utils.js";
import { getProjectTrustState } from "../project-trust.js";
import {
	readResolverJson,
	readResolverText,
	resolverProjectFileSignature,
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
	/** Each file consulted, with its signature before the read. */
	stamps: Map<string, string>;
}

const cache = new BoundedLruCache<string, Declared>(32);

/** A config entry, relative to the folder of the file that holds it. */
const entryDir = (file: string, entry: string): string =>
	isAbsoluteFilePath(entry)
		? entry
		: joinPathForShape(path.dirname(file), entry);

/** The text of `file`, `undefined` when absent; another failure is recorded. */
function textOf(declared: Declared, file: string): string | undefined {
	declared.stamps.set(file, resolverProjectFileSignature(file));
	const read = readResolverText(file);
	if (read.kind !== "ok" && read.kind !== "missing")
		declared.unreadable.push({ file, detail: "the file is " + read.kind });
	return read.text;
}

function addPaths(declared: Declared, file: string, value: unknown): void {
	if (value === undefined) return;
	if (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
		declared.dirs.push(...value.map((entry) => entryDir(file, entry)));
	else
		declared.unreadable.push({
			file,
			detail: "extraPaths is not a list of paths",
		});
}

/** A TOML array of one-line strings and nothing else, or `undefined`. */
function tomlStringList(value: string): string[] | undefined {
	const body = /^\s*\[([\s\S]*)\]\s*$/.exec(value)?.[1];
	const item = /\s*(?:"([^"\\\n]*)"|'([^'\n]*)')\s*(?:,|$)/y;
	if (body === undefined) return undefined;
	const items: string[] = [];
	const text = body.trimEnd();
	while (item.lastIndex < text.length) {
		const match = item.exec(text);
		if (!match) return undefined;
		items.push(match[1] ?? match[2] ?? "");
	}
	return items;
}

function readPython(declared: Declared, root: string): void {
	const json = path.join(root, "pyrightconfig.json");
	declared.stamps.set(json, resolverProjectFileSignature(json));
	const read = readResolverJson<Record<string, unknown>>(json, parseJsonc);
	if (read.kind === "ok") {
		const config = read.value ?? {};
		if (config.extends !== undefined)
			declared.unreadable.push({
				file: json,
				detail: "`extends` is not followed",
			});
		addPaths(declared, json, config.extraPaths);
		const environments = config.executionEnvironments;
		if (Array.isArray(environments))
			for (const one of environments) addPaths(declared, json, one?.extraPaths);
		return;
	}
	// pyright reads `pyproject.toml` only without a `pyrightconfig.json`.
	if (read.kind !== "missing") {
		declared.unreadable.push({
			file: json,
			detail: "the file is " + read.kind,
		});
		return;
	}
	const toml = path.join(root, "pyproject.toml");
	const text = textOf(declared, toml);
	if (text === undefined || !normalizeToml(text).includes("extraPaths")) return;
	for (const { table, key, value } of tomlEntries(text)) {
		// `[[tool.pyright.executionEnvironments]]` entries have the table "".
		if (key === "extraPaths" && (table === "" || table === "tool.pyright"))
			addPaths(declared, toml, tomlStringList(value) ?? value);
		else if (
			(key + "=" + value).includes("extraPaths") &&
			(table === "" || table === "tool" || table.startsWith("tool.pyright"))
		)
			declared.unreadable.push({
				file: toml,
				detail: "an `extraPaths` form that is not read",
			});
	}
}

const GO_VERBS = new Set(
	"module go toolchain require exclude replace retract tool godebug ignore use".split(
		" ",
	),
);
/** A `replace` target or `use` entry that is a folder, not a module path. */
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
	for (const line of (text ?? "").split("\n")) {
		const tokens = line
			.replace(/\/\/(?=\s|$).*$|^\s*\/\/.*$/, "")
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
		if (target === undefined || /["`]/.test(target)) {
			declared.unreadable.push({
				file,
				detail: "a line that is not read: " + line.trim().slice(0, 80),
			});
		} else if (isGoFolder(target)) {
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
	const key = serverId + "\0" + root;
	let declared = cache.get(key);
	if (
		!declared ||
		[...declared.stamps].some(
			([file, stamp]) => resolverProjectFileSignature(file) !== stamp,
		)
	) {
		declared = { dirs: [], unreadable: [], stamps: new Map() };
		reader(declared, root);
		cache.set(key, declared);
	}
	return [
		...declared.dirs
			.filter((dir) => !isWithinPathShape(dir, root))
			.map((registeredDir) => ({ registeredDir })),
		...declared.unreadable.map(({ file, detail }) => ({
			registeredDir: file,
			unreadable: detail,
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
