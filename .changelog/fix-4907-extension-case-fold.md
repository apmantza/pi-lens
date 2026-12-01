---
section: Fixed
audience: user
area: runners
---

- **An upper-case source extension like `UP.PY` is read like `up.py`.** Nine lookups compared the extension raw against a lower-case table. The project scan raised no tree-sitter finding on `UP.PY` while it raised mutable-default-arg on `low.py`. The startup source count, the jscpd gate and re-scan worklist, the `cors-wildcard` and `no-commented-credentials` rules, the test-runner pairing and global pytest choice, and the `lsp_diagnostics` directory walk now fold the extension. (refs #4907)
