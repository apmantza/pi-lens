import * as fs from "node:fs";
import { realIsPidAlive } from "../../clients/pid-liveness.js";

/**
 * Gone, or a zombie nobody will run again. Linux reads `/proc`; macOS and
 * Windows have none, so a pid `kill(pid, 0)` cannot reach is gone there.
 */
export function isGone(pid: number): boolean {
	if (process.platform !== "linux") return !realIsPidAlive(pid);
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
	} catch {
		// A read error (EMFILE) is not proof of exit; ask the kernel.
		return !realIsPidAlive(pid);
	}
}
