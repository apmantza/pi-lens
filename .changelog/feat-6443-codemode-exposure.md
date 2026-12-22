---
section: Added
audience: user
area: tools
---

- **pi-lens tools can now be called from codemode only.**
  Set `tools.exposure` to `"codemode"` in your user config (`~/.pi-lens/config.json` by default; `PI_LENS_CONFIG_PATH` overrides it) and the model no longer carries the pi-lens tool descriptions in every request. Its codemode scripts call the tools under the `lens` namespace instead, with the same checks on edits and writes. This needs pi 1.9.0 or newer; otherwise the tools stay as they were. The default is unchanged. (refs #6443)
