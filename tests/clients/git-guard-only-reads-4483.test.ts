/**
 * #4483: the bash commands that leave a linter's late answer its say. The
 * recurrence (#6807 review F1): a script wrote the file an error rests on, and
 * the late answer called that error older than the session.
 */
import { describe, expect, it } from "vitest";
import { commandOnlyReads } from "../../clients/git-guard.js";

describe("commandOnlyReads", () => {
	it.each([
		"cat a.ts",
		"cd src && ls -la | grep old; git status",
		"/usr/bin/git -C sub diff --stat -- a.ts",
		"git log -3 --oneline && wc -l < a.ts",
		'grep -n "a > b" a.ts',
	])("reads: %s", (command) => {
		expect(commandOnlyReads(command)).toBe(true);
	});

	it.each([
		"> a.ts",
		"echo x > a.ts",
		"echo x >> a.ts",
		"cat a.ts | tee b.ts",
		"cat <(touch b.ts)",
		"echo x > >(tee b.ts)",
		"echo $(touch b.ts)",
		"echo `touch b.ts`",
		'cat "$(sed -i s/a/b/ a.ts)"',
		"git diff --output=a.ts",
		"git diff --outpu a.ts",
		"git log $OPTS",
		"git checkout .",
		"git commit -m x",
		"git $VERB",
		"$CMD a.ts",
		"./git status",
		"sed -i s/a/b/ a.ts",
		"(npm test)",
		"cat a.ts & node write.js",
		"cat() { touch b.ts; }; cat",
		"cat () (touch b.ts); cat",
		"if true; then touch b.ts; fi",
		"cat a.ts\ntouch b.ts",
		"eval 'touch b.ts'",
		"cat <<EOF\n$(touch b.ts)\nEOF",
		"echo 'open",
		'cat <<< "$(touch b.ts)"',
		"git -c diff.external=./write diff",
		"GIT_PAGER=./write git log",
	])("may write: %s", (command) => {
		expect(commandOnlyReads(command)).toBe(false);
	});
});
