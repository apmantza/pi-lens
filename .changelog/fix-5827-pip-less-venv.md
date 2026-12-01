---
section: Fixed
audience: user
area: install
---

- **Pip tools on hosts without python3-venv now state why they are missing.** When a pip fallback's venv is created without pip, the installer removes that venv and reports an "install python3-venv" reason in the install log and the `/lens-tools` missing section; a pip check that times out or cannot run leaves the shared venv in place. (refs #5827)
