# TLA+ coverage anchor fixtures (#3803 F4, #3878)

- `index-ts-2e4848dd5.diff`: `git diff -U0 --no-color 2e4848dd5^ 2e4848dd5 --
  index.ts`, the shape the PR-body lint reads (no context lines, so no hunk
  names the symbol it sits in). It edits the `turn_end` handler through the
  named handler `onTurnEnd`.
- `index-ts-2e4848dd5-base.txt` and `index-ts-2e4848dd5.txt`: that commit's
  pre- and post-image of `index.ts`. The lint places added lines in the
  post-image and removed lines in the pre-image, so the end-to-end case needs
  both.
- `instance-reaper-4a8f94835.diff`, `instance-reaper-4a8f94835-base.txt` and
  `instance-reaper-4a8f94835.txt`: the same three for 4a8f94835, which edited
  `sweepUntrackedOrphans` in a 4-family row and passed the old hub note. It
  must now gate on instance-reaper.
- `coverage-map-pre-3878.json`: `formal/coverage-map.json` at origin/master
  `e364169fb`, the last map before symbol anchors. A map of that shape (plain
  family arrays, and the hook-only `index.ts` anchors) must still parse and
  classify.

The 25-commit `index-ts-replay.json` that stood here pinned the hook ranges of
the indentation scanner `findHookRanges`, which #3878 replaced with an AST
reader; the replay of merged PRs in the #3878 PR body is its successor.
