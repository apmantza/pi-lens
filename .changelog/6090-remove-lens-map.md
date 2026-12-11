---
section: Removed
audience: user
area: host
---

- **The `/lens-map` command is gone.** It wrote an HTML map of the project to disk, and nothing replaces that page. For the project view, `project_report` still ranks hubs and entry points from the review graph, and `lens_diagnostics` still reports project-wide diagnostics. The `PI_LENS_MAP_MAX_NODES` variable has no effect any more. (refs #6090)
