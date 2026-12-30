/** #6758: changed, created, deleted and returned files, for every server. */

// imports
import * as nodeFs from "node:fs";
import path from "node:path";
import { BoundedFifoMap } from "../bounded-cache.js";
import { type ContentStamp } from "../content-stamp.js";
import { normalizeMapKey } from "../path-utils.js";
// end imports

/** A closed file a walk found, by the key its stamp is recorded under. */
export interface ClosedFile {
	filePath: string;
	key: string;
	size: number;
	mtimeMs: number;
}

/**
 * The record of a path this service saw go. No stat equals it, so the path is
 * announced when it returns, however old its mtime: a move keeps it (#4535).
 */
export const GONE_STAMP: ContentStamp = { size: -1, mtimeMs: 0 };

/**
 * The owner of "does this server know that this file changed": the records of
 * what the live servers were last told, and every route that tells them.
 */
export class FileChanges {
	/** Four roots at the closed-file look's own cap (`SOURCE_WALK_MAX_FILES`). */
	private static readonly MAX_UNHELD_STAMPS = 80_000;
	private static readonly MAX_GONE_RUST_MODULES = 256;
	/**
	 * #4532 gap 13: per path no live client holds open, the content stamp it
	 * had when this service last brought its live servers' view up to date.
	 * Three writers, one meaning: the check of named paths (`unheldBytesMoved`),
	 * the look at a whole root (`syncClosedFiles`, #4535) and every
	 * watched-files event this service sends (`noteUnheldSent`). Dropped with
	 * the service; an evicted path is read as one seen for the first time.
	 */
	readonly unheldStamps = new BoundedFifoMap<string, ContentStamp>(
		FileChanges.MAX_UNHELD_STAMPS,
	);
	/**
	 * #6541: the paths of {@link unheldStamps} that are gone and may be a Rust
	 * module, kept apart so an answer does not walk every stamp to find them.
	 */
	readonly goneRustModules = new BoundedFifoMap<string, true>(
		FileChanges.MAX_GONE_RUST_MODULES,
	);
	/** The folder over every path {@link goneRustModules} dropped; "" is all. */
	forgottenRustModules: string | undefined;
	private static readonly MAX_SIBLING_ANNOUNCEMENTS = 1024;
	/** Content hashes already announced to a sibling root in this service. */
	readonly siblingAnnouncementHashes = new BoundedFifoMap<string, string>(
		FileChanges.MAX_SIBLING_ANNOUNCEMENTS,
	);
	/**
	 * #6706: the content a save last announced to the servers that only watch a
	 * path. Every other route that tells them of the path drops it.
	 * `unheldStamps` cannot stand in: a look stamps a path it sends nothing for.
	 */
	readonly watchedAnnouncementHashes = new BoundedFifoMap<string, string>(
		FileChanges.MAX_SIBLING_ANNOUNCEMENTS,
	);

	/**
	 * #6541: the closed files a look has stamped and not seen gone, as
	 * normalized path keys: what a deleted folder held beside the open documents.
	 */
	getStampedPaths(): string[] {
		const stamped: string[] = [];
		for (const key of this.unheldStamps.keys())
			if (this.unheldStamps.get(key) !== GONE_STAMP) stamped.push(key);
		return stamped;
	}

	/**
	 * #6660: record a path's present stat in {@link unheldStamps}. Answers
	 * whether the record was {@link GONE_STAMP}: that caller delivers the
	 * return once directly, without reading the appearance cache or any
	 * client's announced memory.
	 */
	noteUnheldPresent(key: string, stamp: ContentStamp): boolean {
		const reappeared = this.unheldStamps.get(key) === GONE_STAMP;
		this.unheldStamps.set(key, stamp);
		return reappeared;
	}

	/**
	 * #6660: a path recorded {@link GONE_STAMP} whose stat now answers delivers
	 * it once as returned. A path that cannot be statted (EACCES, EIO, ELOOP)
	 * keeps GONE_STAMP for the next look. `unreadable` lets
	 * {@link notifyOutOfBandFileChanges} skip that hole while the other callers
	 * continue their normal flow.
	 */
	takeReturned(filePath: string): "returned" | "unreadable" | "none" {
		const key = normalizeMapKey(filePath);
		if (this.unheldStamps.get(key) !== GONE_STAMP) return "none";
		let stat: nodeFs.Stats | undefined;
		try {
			stat = nodeFs.statSync(filePath, { throwIfNoEntry: false });
		} catch {
			// none: an unstattable path keeps GONE_STAMP for the next look.
			return "unreadable";
		}
		if (!stat) return "none";
		this.noteUnheldPresent(key, {
			size: stat.size,
			mtimeMs: stat.mtimeMs,
		});
		return "returned";
	}

	stampGone(key: string): void {
		this.unheldStamps.set(key, GONE_STAMP);
		// A Rust module is a file or a folder.
		if (![".rs", ""].includes(path.extname(key).toLowerCase())) return;
		const [oldest] = this.goneRustModules.keys();
		if (
			oldest !== undefined &&
			!this.goneRustModules.has(key) &&
			this.goneRustModules.size >= FileChanges.MAX_GONE_RUST_MODULES
		) {
			const known = this.forgottenRustModules ?? path.dirname(oldest);
			const parts = oldest.split("/");
			const from = known.split("/").findIndex((part, i) => part !== parts[i]);
			this.forgottenRustModules =
				from === -1 ? known : parts.slice(0, from).join("/");
		}
		this.goneRustModules.set(key, true);
	}

	/**
	 * #4532 gap 13: an event sent for `filePath` brought its live servers' view
	 * up to date, so its {@link unheldStamps} record moves to the stat now (the
	 * bytes hash is kept when the stat is the one already recorded), becomes
	 * {@link GONE_STAMP} for a path that is gone, or is dropped for one that
	 * cannot be statted. Without this, a sender that announces after it notifies
	 * (#4742's head-move phase) had each path sent twice.
	 */
	noteUnheldSent(filePath: string): void {
		const key = normalizeMapKey(filePath);
		let stat: nodeFs.Stats | undefined;
		try {
			stat = nodeFs.statSync(filePath, { throwIfNoEntry: false });
		} catch {
			// none: an unstattable path drops its record, and its next sighting
			// takes the first-sighting rule, which errs toward sending.
			this.unheldStamps.delete(key);
			return;
		}
		if (stat === undefined) {
			this.stampGone(key);
			return;
		}
		const seen = this.unheldStamps.get(key);
		if (seen?.size === stat.size && seen.mtimeMs === stat.mtimeMs) return;
		this.noteUnheldPresent(key, {
			size: stat.size,
			mtimeMs: stat.mtimeMs,
		});
	}
}
