---
'@inkeep/openknowledge': patch
---

Duplicating a skill takes an optional `idempotencyKey`. Resending after a lost answer with the same key returns the original copy instead of `409`.
