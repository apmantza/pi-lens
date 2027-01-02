# Run the LSP nightly on your machine

`scripts/local-nightly.mjs` runs the nightly's own harness, `scripts/smoke-tools.mjs`, in a container with every Linux language server that pi-lens supports. Use it to repeat a red row, to slow the servers down, to compare two commits, and to read what a server said. This run and the GitHub nightly (`tool-smoke.yml`) run their rows from the same code, and together they are the source of truth for what a tool does.

You need rootless podman or Docker. The tool installs nothing on the host.

## Commands

```
node scripts/local-nightly.mjs rust                  every fixture of one server
node scripts/local-nightly.mjs rust-borrow           one fixture
node scripts/local-nightly.mjs --all                 every server
```

| Option | Effect |
| --- | --- |
| `--repeat=N` | Runs each row N times and prints its pass rate. |
| `--slow=N` | Gives the container 1/N of its CPU time. |
| `--ref=<ref>` | Tests that commit. The default is the working tree, without ignored files. |
| `--against=<ref>` | Runs the same rows on a second commit and lists the rows that differ. |
| `--refresh=<program>` | Deletes one server program from the volume first, so pi-lens installs its newest version. Use the file name, such as `expert`. It works only for a program that pi-lens downloaded; the recipes in `scripts/provision-lsp-servers.sh` keep their pins. |
| `--layers=a,b` | Limits the run to these layers. The handshake (`lsp`) always runs, because the others read its result. |
| `--cpus=N`, `--memory-gb=N` | Change the limits. The defaults are 4 CPUs and 16 GB, like the GitHub runner. |
| `--timeout-min=N` | Stops the image build, or one side, after this time. The default is 180. |
| `--out=<dir>` | Sets the results directory. The default is `.local-nightly/<time>`. |

`--slow` is a CPU quota on the container. It slows the servers and the harness together. It does not slow the disk, the network, or a timer, so a server that waits on those keeps its speed.

One run at a time can exist: a second one is refused with exit 64 and leaves the first one running. `--stop` removes the container that a killed run left behind. `--clean` removes the container, the volume, and the images of this tool.

## Linters

```
node scripts/local-nightly.mjs --linters=ruff-lint,yamllint
node scripts/local-nightly.mjs --linters=all
```

This runs the linter events (`scripts/lib/smoke-linter-events.mjs`) and starts no language server. Each linter is asked whether it reports the planted rule, reads the corrected file clean, reads an excluded file or a broken config as something other than clean, and, where pi-lens autofixes with it, leaves the expected bytes. An unknown name lists the valid ones. `--ref`, `--against`, `--repeat`, `--cpus`, `--slow` and `--out` work as for servers. A skipped row is red: a missing tool or toolchain fails the row, never skips it. Every registered dispatch runner has events or a reason in `NOT_LINTERS`. The linters and their toolchains pi-lens does not install (detekt, typos, phpstan, eslint, prisma, PSScriptAnalyzer) come from `scripts/provision-linters.sh`, which the image build and the GitHub job both run. A linter run that includes `swiftlint` also provisions the Swift toolchain through `scripts/provision-lsp-servers.sh`, so it works on a fresh volume.

## Formatters and autofix

```
node scripts/local-nightly.mjs --formatters=all
node scripts/local-nightly.mjs --autofix=javascript,sql
```

Each runs the same rows as the GitHub nightly's format or autofix layer and starts no language server. A format row must reformat its file, or, for the rows that say so, leave it alone and give the reason. The `javascript`, `yaml`, `python` and `lua` rows also run the events of `FORMAT_EVENTS`: a file the formatter's own ignore setting excludes and a formatted file keep their bytes, and a config that does not parse keeps the bytes and is told as failed. A wrong answer the product gives today is stated in `FORMAT_KNOWN_DEFECTS`. Any skip is a red row.

## Test runners

```
node scripts/local-nightly.mjs --test-runners=all
node scripts/local-nightly.mjs --test-runners=cargo-test,rspec
```

Each row of `TEST_RUNNER_ROWS` (`scripts/lib/test-runner-smoke.mjs`) is a small project for one runner that pi-lens supports. The row asks the real client for four answers: a failing test (named with its file), a passing run, a broken test file (never passed), and a runner that cannot be found (never passed, and the answer says the command is not there). A skip is a red row. A wrong answer that the product gives today is stated exactly in `scripts/lib/test-runner-defects.mjs`. The tools come from `scripts/provision-linters.sh`, except vitest, jest and pytest, which each run installs at their newest version.

## Run one row

To check one tool, name its row with the option for its table: `--linters=<linter>`, `--formatters=<fixture>`, `--autofix=<fixture>` or `--test-runners=<row>`. For a language server, name the server or the fixture. A name that the table does not have prints the names that it does. An unknown language server or fixture name is printed back with no list.

## Read the result

A row is red, not run, passed, late, a known defect, or no diagnostics. A late row has the right answer after its production budget. It shows the time it took and the budget, never reads as passed and never reds the run; a wrong, lost or missing answer is red however fast it is. Each run of the harness ends with a table of its late rows and their issue by phase. With `--against`, speed is judged between the two sides of one machine: the comparison marks a row `PASS-TO-LATE`, or `SLOWER` when its median time is over 1.5 times the other side's and more than 500 ms longer. A side whose harness records no time cannot be marked `SLOWER`. A fixture whose server reports none declares that with its evidence (`noDiagnostics`), and its budget rows read no diagnostics: neither a pass nor a defect. A finding from such a server is a red. The sweep row of a server that you must opt in to, such as fallow, also reads no diagnostics, because a sweep does not ask that server. A server that did not install, a fixture that was not prepared, and a row that never appeared read as not run. They never read as passed.

| Exit code | Meaning |
| --- | --- |
| 0 | Every planned row ran, and none is red. |
| 1 | A row is red. |
| 3 | No row is red, but a row did not run. |
| 64 | The command line is wrong, or another run exists. |
| 124 | The run reached its time limit. |
| 130 | You interrupted the run. |

For each red row the tool prints the last messages of its server. The results directory keeps the rest: `run/pass<N>.<layer>.log` is the harness output, and `run/pass<N>.<layer>.servers.jsonl` holds the diagnostics and the error output of each server.

`--ref` and `--against` need a commit whose harness writes its rows as data (#6498 or later). An older commit reads as not run.

## Cost

Measured on 2026-12-23 with the default limits, on a 32-core machine with a fast network:

| Run | Time | Disk after it |
| --- | --- | --- |
| First run, `--all` | 42 minutes: 3 for the image, 10 to install servers, 29 for the rows | 7 GB image and 21.5 GB volume |
| Second run, `--all` | 27 minutes | 0.2 GB more |
| First run, `rust-borrow --layers=lsp-gate` | 3 minutes for the image, then 27 seconds | 7 GB image and 0.8 GB volume |
| Second run, `rust-borrow --layers=lsp-gate` | 16 seconds | no more |
| Second run, `rust`, every layer | 1 minute | no more |

The volume keeps the servers between runs, so a second run installs nothing, and a server keeps its version until `--refresh`. The image holds the runtimes. `--clean` returns the space. It never forces: if another container uses the image, it says which one and exits with 3.

If you interrupt the image build, the build stops, but podman keeps its stopped working containers. `podman ps --all --external` lists them.

## Differences from the GitHub nightly

The container runs the handshake, the clean gate, the full scan, the cascade, the production budgets, the late-delivery rows, and the aged-answer rows. It does not run the conformance matrix or the steps that write to GitHub issues. The linter events, format rows, autofix rows and test-runner rows run only when you ask for them. The GitHub nightly also runs the resolution and opengrep-edit steps, which this run does not.

Expect these rows to differ from the GitHub run of the same commit:

- **Servers GitHub does not install.** Haskell, Nix, Swift, OmniSharp, Groovy, and the full jdtls and ElixirLS rows run here and read as skipped there.
- **Known reds that pass.** The baselines of the budget rows describe the GitHub runner. A faster machine passes some of them, and the harness then reports `stale-known-red`. Do not change a baseline or a budget from a local run.
- **Groovy, Haskell and Swift.** They have red rows here, and no baseline admits them. Groovy and Haskell do not answer for a file that was always clean. The first answer of a cold Swift server is empty.
- **jedi.** Its budget rows are red here. pi-lens installs jedi and cmake-language-server into one Python environment, and each needs its own version of `pygls`. The GitHub runner installs them another way.

## Servers

`scripts/provision-lsp-servers.sh` holds one pinned recipe for each server that pi-lens cannot install itself. The workflow and the container both call it, so change a version there. pi-lens installs the other servers on their first use.

The container installs five servers that the GitHub runner does not have: Haskell, Nix, Swift, OmniSharp, and Groovy.

One registered server has no row: the Vue server, a fallback that answers nothing without the TypeScript server (#5957). The `vue` row runs the TypeScript server with the Vue plugin.

When you register a new server, add its fixture to `LSP_FIXTURES` in `scripts/smoke-tools.mjs`. `tests/clients/lsp/lsp-fixture-coverage.test.ts` fails until the server has a fixture or a listed reason.

## The standalone pi

```
npm run build:dist
node scripts/standalone-pi-smoke.mjs
node scripts/standalone-pi-smoke.mjs --extension <another built pi-lens>
```

This runs pi-lens inside the official standalone pi, where `process.execPath` is pi and not Node (#6794). It needs Linux x64, `npm`, `git` and the network, and no container, model or credentials. It downloads the release that `.github/workflows/install-smoke.yml` pins (`PI_STANDALONE_VERSION`), checks its sha256 before it unpacks it, and judges each row on what pi showed the agent and on pi-lens's own logs. The `Standalone pi smoke` job in that workflow runs the same command each night.

Set `TMPDIR` to a folder on disk: the download cache and the scratch are under it. The run prints the scratch path and removes the scratch when it ends, also when it is red or interrupted; `--keep` keeps it. Every home, data and agent folder is inside the scratch.

A `KNOWN-DEFECT` row is a wrong answer that is recorded and not yet fixed. It turns red when the answer changes, so that the row is updated. There is none now.
