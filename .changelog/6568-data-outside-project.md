---
section: Changed
audience: user
area: config
---

- **pi-lens now keeps project data outside the project's `.pi-lens` folder.**
  Every project stores it in `~/.pi-lens/projects/`, or under
  `PILENS_DATA_DIR`, and no longer in a folder that can end up in a commit.
  Projects with an old `.pi-lens` data folder are told once, and marks saved
  there, such as dismissed findings, no longer apply. Findings you dismissed there show again;
  dismiss them again if you still want them hidden. You can delete the old data, but keep `lsp.json` and other settings files.
  (refs #6568)
