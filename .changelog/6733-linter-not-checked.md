---
section: Fixed
audience: user
area: runners
---

- **A linter that did not check a file no longer reports it clean.** A file your
  linter's ignore settings exclude now reads as skipped (yamllint, sqlfluff,
  ruff, biome); clippy now checks test, bench and example targets and skips a
  file nothing compiles; a failed madge run is no longer cached as "no cycles";
  and a linter paused after a timeout says so once. (refs #6733)
