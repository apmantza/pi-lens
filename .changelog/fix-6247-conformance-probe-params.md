---
section: Fixed
audience: internal
---

- Keep the conformance probe's tokenless `sendRequest` calls to two arguments so vscode-jsonrpc sends request params as the object instead of an array; the nightly matrix stops reading -32602 replies as inconclusive cells. (refs #6247)
