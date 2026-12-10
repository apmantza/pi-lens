export interface WeeklyPopulationCounts {
	testFiles: number;
	prLane: number;
	platformFree: number;
	touch: number;
	unknown: number;
	runFiles: number;
}

export declare function listWeeklyTestFiles(root: string): string[];

export declare function weeklyPopulation(root?: string): Promise<{
	skipped: Map<string, "pr-lane" | "platform-free">;
	counts: WeeklyPopulationCounts;
}>;

export declare function main(
	argv?: string[],
	root?: string,
	io?: Pick<Console, "log" | "error">,
): Promise<number>;
