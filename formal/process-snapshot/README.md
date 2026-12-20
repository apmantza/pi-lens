# Process snapshot acquisition (#6358)

[ProcessSnapshot.tla](ProcessSnapshot.tla) defines the as-built scheduler:
`Request` (with the caller `fits` deadline axis), `Launch`, `Detach`, `Teardown`, `Settle`, `Reuse` and `Expire`.
[AsBuilt.cfg](AsBuilt.cfg) checks coverage, generation, slot and waiter bounds.
The model abstracts field/filter coverage as the exclusion shape, a caller's absolute deadline against the flight's as `fits`, the scanner's kill+verify transition as `Teardown` (only its verdict settles a torn-down acquisition, so the flight is held until then), and elapsed reuse time as `Expire`; it checks safety rather than scheduling fairness.
The module header records the remaining design gap in failure suppression.
`MaxGen` bounds the search, so the configuration disables deadlock checking.
