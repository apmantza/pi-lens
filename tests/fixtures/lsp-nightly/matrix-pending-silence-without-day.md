# LSP capability matrix

| lang | server | mode | clean-behavior | first-publish | tier | src | version | install | stale | withdrawal | open-clean |
|---|---|---|---|---|---|---|---|---|---|---|---|
| php | intelephense | push-only | publishes-unversioned | empty-first | 2* | dev+ci | — | — | — | — | — |

## Key findings

Prose after the table must survive the refresh.

## Capability matrix refresh state (nightly-generated)

Bookkeeping for the two-run `first-publish`/`clean-behavior`/`withdrawal`/
`open-clean` hysteresis, the
first-miss stamps (#3401, #4615), the consecutive-night `missed-probe`
streaks behind the `stale` column (#4512), consecutive-night
`idle-eviction` counts (#3989), the pending `save-verdict` flips (#3405) and
the pending `idle-eviction-doc` flips (#5667).
Regenerated every run; never a measurement.

```json
{"withdrawal":{"php":{"pendingValue":"yes","runs":1}},"open-clean":{"php":{"pendingValue":"silent","runs":1}}}
```
