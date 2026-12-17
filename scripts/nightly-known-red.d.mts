export declare function main(
	argv: string[],
	io?: { log: (line: string) => void; error: (line: string) => void },
	deps?: { runAlone?: (file: string) => { passed: boolean } },
): number;
