---
section: Fixed
audience: user
area: install
---

- **Pip tools on hosts without python3-venv now state why they are missing.** When a pip fallback's venv is created without pip, the installer removes the unusable venv and reports an "install python3-venv" reason in the install log and the `/lens-tools` missing section. (refs #5827)
