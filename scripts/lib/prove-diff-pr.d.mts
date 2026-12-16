export declare const REASON_MIN_CHARS: 8;
export declare const CONTROL_SYNTAX: string;
export type PrJudgement = {
	judged: boolean;
	via: "title" | "closes_bug" | "undetermined" | "not_a_fix";
	reason: string;
};
export declare function parseControls(body: string | null | undefined): {
	controls: Map<string, string>;
	malformed: string[];
};
export declare function classifyPr(input: {
	title: unknown;
	bugClosing: boolean | null;
}): PrJudgement;
export declare function readPrContext(options?: {
	eventPath?: string;
	fetchImpl?: typeof fetch;
	warn?: (message: string) => void;
}): Promise<
	PrJudgement & {
		source: "live" | "payload" | "none";
		controls: Map<string, string>;
		malformed: string[];
	}
>;
