export const CELL_OSES: readonly string[];
export const CELL_PMS: readonly string[];
export interface Cell {
	os: string;
	pm: string;
}
export function cellJobName(cell: Cell, caller?: string): string;
export function cellsFor(input: {
	event?: string;
	code?: string;
	install?: string;
}): Cell[];
