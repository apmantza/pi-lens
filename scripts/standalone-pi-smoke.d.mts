export declare function pinnedRelease(workflowText: string): {
	version: string;
	sha256: string;
};
export declare function run(options?: {
	extension?: string;
	keep?: boolean;
}): Promise<number>;
