---
section: Changed
audience: user
area: config
---

- **Layered `ignore` lines now apply from their own folder.** A line in a
  `.pi-lens.json` above the project root is relative to that file's folder, not
  the root. With no `.git`, every layered file's lines now apply, where the
  nearest list used to replace the others. A non-string `ignore` entry now
  reports `PILENS_CFG_0005`. (refs #5871)
