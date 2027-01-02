---
section: Fixed
audience: user
area: install
---

- **A tool install now waits for a new file that Windows still holds.** When a
  virus scanner keeps a freshly downloaded or unpacked file open, the installer
  tries the move again for about three seconds before it gives up, and a failed
  clean-up no longer hides why the install failed. (refs #4835)
