---
section: Changed
audience: internal
---

- The auxiliary notify pacer moved out of `LSPService` into its own `AuxNotifyPacer` class (`clients/lsp/aux-notify-pacer.ts`), and `touchFile` and the workspace sweep each reach it through one entry instead of running its steps in order themselves. A census refuses pacer state or steps coming back to the service. No behaviour change. (refs #6235)
