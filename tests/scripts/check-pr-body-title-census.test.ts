import { expect, it } from "vitest";
import { testCorpus } from "../../scripts/check-pr-body.mjs";
import { listTestFiles } from "../support/vacuous-skip-scan.js";
import {
	assertNonEmptyScan,
	readWalkedFile,
	testDeclarations,
} from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

it(
	"includes the literal it, test, describe, and each titles found by the test census",
	() => {
		const titles = new Set<string>();
		for (const file of listTestFiles()) {
			const source = readWalkedFile(file);
			if (source === undefined) continue;
			for (const declaration of testDeclarations(source)) {
				if (
					declaration.live &&
					declaration.callee !== "suite" &&
					declaration.modifiers.every((link) => link === "each") &&
					declaration.title.trim()
				)
					titles.add(declaration.title.replace(/\\([\s\S])/g, "$1").trim());
			}
		}
		// #5182: the old census compared zero titles from path-prefixed git grep output.
		assertNonEmptyScan("live test titles", titles.size, 10_000);
		const corpus = testCorpus({ workingTree: true });
		expect([...titles].filter((title) => !corpus.titles.has(title))).toEqual(
			[],
		);
	},
	TREE_WALK_TIMEOUT_MS,
);
