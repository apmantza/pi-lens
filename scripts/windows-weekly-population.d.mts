export interface WeeklyPopulationCounts {
	testFiles: number;
	prLane: number;
	runFiles: number;
}

export declare function listWeeklyTestFiles(root: string): string[];

export declare function weeklyPopulation(root?: string): {
	skipped: string[];
	counts: WeeklyPopulationCounts;
};

export declare function main(
	argv?: string[],
	root?: string,
	io?: Pick<Console, "log" | "error">,
): number;
