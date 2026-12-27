import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { win32 } from "node:path";
import { vi } from "vitest";
import { setPlatform } from "./platform-stub.js";

/**
 * A case-insensitive `C:\p` for code that asks Windows for a path's real
 * spelling (#6629), so the Linux lane runs the win32 arm of `path-utils.ts`.
 * It is a map in memory: it answers `realpathSync.native` and `existsSync`
 * under `C:\p`, and any other path goes to the host. `restore` puts the host
 * back.
 */
export function useFakeWindowsDisk(files: readonly string[]) {
	const real = new Map<string, string>([["c:\\", "C:\\"]]);
	const add = (file: string): void => {
		for (let at = file; !real.has(at.toLowerCase()); at = win32.dirname(at))
			real.set(at.toLowerCase(), at);
	};
	const drop = (gone: string): void => {
		const key = gone.toLowerCase();
		for (const held of [...real.keys()])
			if (held === key || held.startsWith(`${key}\\`)) real.delete(held);
	};
	const keyOf = (asked: unknown): string | undefined => {
		const key = win32.normalize(String(asked)).toLowerCase();
		return key === "c:\\p" || key.startsWith("c:\\p\\") ? key : undefined;
	};
	for (const file of files) add(file);

	const platform = process.platform;
	const hostRealpath = fs.realpathSync.native;
	const hostExists = fs.existsSync;
	const spies = [
		vi.spyOn(fs.realpathSync, "native").mockImplementation(((asked: string) => {
			const key = keyOf(asked);
			if (key === undefined) return hostRealpath(asked);
			const found = real.get(key);
			if (found !== undefined) return found;
			throw Object.assign(new Error("fake disk: missing"), { code: "ENOENT" });
		}) as typeof fs.realpathSync.native),
		vi.spyOn(fs, "existsSync").mockImplementation((asked) => {
			const key = keyOf(asked);
			return key === undefined ? hostExists(asked) : real.has(key);
		}),
	];
	syncBuiltinESMExports();
	setPlatform("win32");
	/** A link or a short name: `asked` exists and resolves to `target`. */
	const link = (asked: string, target: string): void => {
		real.set(asked.toLowerCase(), target);
	};
	return {
		add,
		drop,
		link,
		restore(): void {
			setPlatform(platform);
			for (const spy of spies) spy.mockRestore();
			syncBuiltinESMExports();
		},
	};
}
