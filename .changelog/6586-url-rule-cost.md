---
section: Fixed
audience: user
area: rules
---

- **A large TypeScript file no longer stalls on the URL-input rule.** The check now reads the file once, so a file with many `map.get(key)` or `fetch(userUrl)` calls no longer blocks pi for seconds. Findings are unchanged. (refs #6586)
