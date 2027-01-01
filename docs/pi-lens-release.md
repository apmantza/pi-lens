<important if="building, packaging, or releasing">

## Build, packaging, and release

`main` and `pi.extensions[0]` point to `dist/index.js`; `dist/` is generated and
not committed. `prepare` builds it for git and package installs. The entry
(`scripts/dist-entry/index.mjs`) is small on purpose: pi's loader transforms it,
and it `require`s the bundle, `dist/core.cjs`, which Node loads natively. A core
that goes through pi's loader costs 7-9 s on the first start (#6473); the
install matrix (`install-matrix.yml`, #6481), which the tag and publish jobs
wait for through `install-gate`, fails a start over its budget. pi drops a
manifest entry whose file is missing without an error, so `pi.extensions[1]` is
the committed `extension-build-guard.mjs`: with no `dist/index.js` it fails the
load with one clear message (#6210). That error stops pi itself, not only
pi-lens, at startup in `-p` and rpc modes, and in interactive mode once the project
is trusted (`pi -ne` still starts). pnpm 12 skips `prepare`; the
`git-install-pnpm12` cell and row hold that refusal. `build:dist`
bundles pure-JS dependencies while keeping host-provided and lazy native
packages external. Package-root resource resolution is depth-robust; pi
resolves `pi.skills` entries relative to the package root, so manifests use
`"./skills"` and never an escaping path.

Runtime imports must be production dependencies. The pi SDK is an optional
peer/dev dependency and must be imported type-only. Lockfiles use the pinned
npm version. Release notes use one `.changelog/<slug>.md` fragment per PR
(`audience: user` or `internal`; the release body lists only `user`); never
edit `CHANGELOG.md` for ordinary PR notes.
A `user` fragment carries an `area` and the one shape
`- **Headline sentence.** Body. (refs #N)`; `.changelog/README.md` lists the
rules, and internal fragments are exempt.

### Release roll: duplicate entries and highlights

The orchestrator's `release-roll.sh` runs the first step after it rolls the
fragments into `CHANGELOG.md` (it works in `--dry`), and both steps belong to the
release PR:

1. `node scripts/rollup-changelog.mjs --duplicates <version>` prints a checklist
   of entry pairs of one section and one area whose headlines have a word
   overlap of 0.4 or more, or that share three or more code spans. The roll
   appends it to its `summary.md`, the source of the release PR body; run it by
   hand to re-check after an edit. It edits no file. The maintainer merges,
   keeps or dismisses each pair in that PR; an unchecked box is not a gate.
2. The orchestrator drafts 3 to 5 highlights and the maintainer approves them in
   that PR as `.changelog/highlights/<version>.md`: the line `### Highlights`,
   then 3 to 5 `- ` bullets, nothing else. `changelog-extract.mjs --summary`
   (what `release.yml` passes) puts that block on top of the release body, and
   `rollup-changelog.mjs --check` refuses a malformed file. `CHANGELOG-USER.md`
   stays count-only. No model runs in CI and no step needs a secret.

### Release gates, in the order a release meets them

1. `install-cells` (`install-cells.yml`) judge the release commit before the tag
   exists: a `git:` install under npm, Bun and pnpm, and the packed tarball
   under npm's strict script policy. A red cell leaves no tag, no GitHub release
   and no npm package (#6193).
2. `release-qa` is the maintainer's readiness pass. The run that decides a
   release is `node scripts/release-qa.mjs --mode release --git-ref <sha>`: in
   that mode a SKIPPED or UNTESTED `git-install-*` row is exit 3, no ship
   verdict, where the default `--mode working-tree` still ends in the expected
   exit 2 (`docs/release-qa-baseline.md` "Outcomes", #6239).
3. `post-publish` ("Post-publish check" below, #6239) installs what
   `publish-npm` published.

`publish-npm` publishes the tarball the cells installed (#6481). The matrix's
`pack` job packs the release ref once, with the npm `package.json` pins, and
records its name, version and sha512; `publish-npm` downloads that file, checks
it with `scripts/release-tarball.mjs verify` and publishes it, with no install,
build or second pack. The scripts that pack, judge and verify come from the
commit that runs the workflow, so a republish of an older tag can pass them.

`install-gate` (`scripts/release-install-gate.mjs`, #6481) runs before the tag
and the publish. It reads the job fields of `install-matrix.yml`'s cells: a
Linux or Windows cell must succeed; a macOS cell that ran and failed blocks;
a macOS cell no runner took, or one still queued after 45 min, is printed
`not measured on macOS`; any other unfinished cell, or an unreadable or
incomplete job list, blocks after 45 min.

### Post-publish check

`release.yml`'s `post-publish` job `needs: publish-npm`. It runs three cells,
`post-publish · npm`, `· pnpm` and `· bun`, each with the latest pi
(`@earendil-works/pi-coding-agent@latest`). A cell runs
`scripts/post-publish-check.mjs`: it first polls
`npm view pi-lens@<version> version` every 30 s for up to 30 min until npm
serves that exact version (4.7.0's registry lag was 10 min, #6364), then sets
pi's `npmCommand` to the manager, runs pi's own installer,
`pi install npm:pi-lens@<version>`, and passes only if `pi list` shows that
exact spec, the installed `package.json` says that version,
`scripts/rpc-load-check.mjs` shows pi loading pi-lens through start, warm-up
and a first turn, and `scripts/install-cell.mjs` finds the start within the time
and memory budget and every command starting (#6481). A wait that reaches the cap reports its own `registry-timeout`
outcome and skips the install; each poll is bounded to the remaining wait so the
wait cannot overrun, and the job's 70-minute cap holds that wait and the four
8-minute command bounds. An npm spawn error other than `ETIMEDOUT` stops the
wait at once as `registry-error`, also without running the install. The matrix
has no `exclude`: a skipped cell is not a green one.

**Recurrence it covers:** a published artifact that does not load. The cells
before the publish judge the commit and a tarball packed from it; the package
the registry serves was first installed by the next 06:00 nightly, which
notifies nobody (#6238). 4.6.2 published while a `git:` install of it failed
under Bun and pnpm (#6193). The older install jobs caught nothing in the 30
days before the 2026-12-15 audit, so this job earns its place only by the
recurrence above; the issue it files is the count of its fires.

**Cost:** three jobs per release, each about 1 to 2 billed minutes (the work is
about 20 s: pi installs in 8 s, `pi install` in 1 to 4 s, the load check in 7 s;
the rest is runner start and setup), so 3 to 6 runner minutes per release. The
notifier job runs only on a red result and costs at most 1 minute.

**On a red:** `post-publish-notify` opens one issue per version, titled
`release: published pi-lens@<version> does not install and load`, labelled
`priority:p1` and `area:installer` (`scripts/notify-post-publish.mjs` owns both). The body names a `registry-timeout` as a
registry timeout, not an install failure, from the outcome files the cells
upload. The package is already on npm and cannot be republished, so the job
cannot stop it, only name it.

1. Open the run from the issue and read each red `post-publish` cell's log: its
   outcome lines (`registry-timeout`, `install`, `registered`, `version`,
   `pi-loads`, `start-and-commands`) say which step failed. Under
   `start-and-commands`, a `FAIL:` line names a slow start, too much memory
   (`peak memory`) or a command that does not start (its `bin` name).
2. Re-run only the red cells once. A cell that passes on the re-run was a
   registry or runner blip: close the issue and say so in it. Nothing retries a
   cell for you.
3. A cell whose install or load ran and stayed red is a published artifact that
   users cannot load. Reproduce it with `node scripts/post-publish-check.mjs
   --pm <npm|pnpm|bun> --version <version> --pi <pi bin> --work <empty dir>`,
   and cut the fix as the next patch release. Whether to `npm deprecate` the bad
   version meanwhile is the maintainer's call.
4. A cell that stays red with `registry-timeout` or `registry-error` never ran
   install or load, so installability is still unknown, not a proven unloadable
   artifact. Confirm npm serves the version (`npm view pi-lens@<version>
   version`) and re-run the cell once it does; only a repeated install or load
   failure is the artifact case in step 3.
5. The issue is never closed by a later green run. Close it once the fix
   release's own `post-publish` cells are green.

A `workflow_dispatch` republish runs the job too; a dispatch from another
branch skips it with `publish-npm`.

</important>
