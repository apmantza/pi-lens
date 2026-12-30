/**
 * One selection owner for a capped list of findings (#6680).
 *
 * Callers own what a row's rank means and how the cut is worded; this module
 * owns the cut. Rows are kept by ascending rank, with equal ranks preserving
 * their input order, up to `cap`. Kept and hidden rows are returned in input
 * order, always as new arrays, so a caller whose display order is ranked can
 * sort its own kept rows without changing its input.
 */
export interface CappedFindings<T> {
	/** Rows the cap kept, in input order. */
	kept: T[];
	/** Rows the cap hid, in input order. */
	hidden: T[];
}

export function capFindings<T>(
	rows: readonly T[],
	cap: number,
	rank: (row: T) => number,
): CappedFindings<T> {
	if (rows.length <= cap) {
		return { kept: [...rows], hidden: [] };
	}
	const buckets = new Map<number, number[]>();
	for (let index = 0; index < rows.length; index++) {
		const key = rank(rows[index]!);
		let bucket = buckets.get(key);
		if (bucket === undefined) {
			bucket = [];
			buckets.set(key, bucket);
		}
		bucket.push(index);
	}
	const selected = new Uint8Array(rows.length);
	let remaining = cap;
	for (const key of [...buckets.keys()].sort((left, right) => left - right)) {
		for (const index of buckets.get(key)!) {
			if (remaining === 0) break;
			selected[index] = 1;
			remaining -= 1;
		}
		if (remaining === 0) break;
	}
	const kept: T[] = [];
	const hidden: T[] = [];
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index]!;
		if (selected[index] === 1) kept.push(row);
		else hidden.push(row);
	}
	return { kept, hidden };
}
