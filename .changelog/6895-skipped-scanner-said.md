---
section: Fixed
audience: user
area: runners
---
- **A scanner that a light session skips is now named.** In a subagent, or on a machine with too many language servers, pi-lens starts no opengrep, ast-grep or typos server, and an edit read `clean`. The edit now says which scanners were not run for the file and why, once per session, and never reads `clean` for that file. New warnings still show under the unconfirmed line. (refs #6895)
