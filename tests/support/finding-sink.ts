import * as path from "node:path";
import type { ReportSink } from "../../clients/dispatch/runners/utils/tool-failure.js";
import { pathsEqual } from "../../clients/path-utils.js";

/** The sink's file question alone, for a test that drives a parser directly. */
export const FILE_SINK: Pick<ReportSink, "isTarget"> = {
	isTarget: (base, reported, target) =>
		pathsEqual(path.resolve(base, reported), path.resolve(base, target)),
};
