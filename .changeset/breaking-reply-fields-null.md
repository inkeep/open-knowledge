---
'@inkeep/openknowledge': minor
---

API replies now include `null` for missing values, empty lists for empty results and explicit booleans for registry and import status. Update clients that check for missing fields or validate exact replies.
