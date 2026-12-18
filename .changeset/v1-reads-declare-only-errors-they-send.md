---
'@inkeep/openknowledge': patch
---

`/v1` reads no longer list many access errors they never return. Checking an imported skill for updates answers a source it may not fetch with `URL_NOT_ALLOWED` instead of `BAD_REQUEST`.
