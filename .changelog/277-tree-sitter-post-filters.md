---
section: Changed
audience: internal
---

- Moved the tree-sitter rule post-filters (`applyPostFilter`, its 74 rule cases and the 23 helper predicates only it called) out of `clients/tree-sitter-client.ts` into `clients/tree-sitter-post-filters.ts` behind one `evaluatePostFilter` entry; rule output is unchanged. (refs #277)
