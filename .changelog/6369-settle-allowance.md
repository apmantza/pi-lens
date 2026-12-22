---
section: Fixed
audience: user
area: lsp
---

- **The last wait before the final answer no longer starts over for a slow auxiliary scanner.** Each scanner gets one 3 s allowance counted from when the file was sent to it; once that is used up the wait does not extend for it, though its answer is still delivered if it lands while another scanner or server is being waited on. Otherwise the gap is logged and the file stays pending for a later turn. (refs #6369)
