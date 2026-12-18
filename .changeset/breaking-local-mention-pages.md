---
'@inkeep/openknowledge': minor
---

Local API clients should read mention candidates from `items` and follow `nextCursor` until it’s `null`. File listings now report the available options for an invalid sort. The API reference distinguishes folder sync items, pauses and document edit hints by `kind`.
