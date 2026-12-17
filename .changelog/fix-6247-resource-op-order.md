---
section: Fixed
audience: user
area: lsp
---

- **A server edit that fails partway now stops where its answer says.** The client applies an edit's changes in the order the server lists them, so a write refused at one change leaves every earlier change on disk and no later one, as the declared `abort` handling promises. Before, a later change could already be written while the answer named an earlier one. Renaming a symlink onto its own target with `overwrite` is now refused instead of deleting the target, and a rename onto a hard link of the source follows the destination options. An edit whose text changes reach one file through two hard-linked paths is refused, since one path's write would drop the other's. (refs #6247)
