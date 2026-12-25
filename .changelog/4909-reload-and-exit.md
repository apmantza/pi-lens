---
section: Fixed
audience: user
area: host
---

- **Disabled language servers stay off after a reload, and pi no longer crashes at exit.** A second session in one process started the servers its project had turned off in `lsp.disabledServers`. Pi could abort when it stopped its background cache writer in the instant that writer created a gzip stream. Two smaller fixes: log lines written during the last flush are complete, and a process scan that has ended is never killed by its old process id. (refs #4909, #6448)
