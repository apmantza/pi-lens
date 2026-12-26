export declare function run(io: {
	repository: string;
	ghExec: (args: string[]) => string;
	now?: () => number;
	log?: (line: string) => void;
}): number;
