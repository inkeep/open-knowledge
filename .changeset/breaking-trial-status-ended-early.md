---
'@inkeep/openknowledge': minor
'@inkeep/openknowledge-core': minor
---

A workspace trial an Owner ended before its end date now reports `status: ended_early` instead of `left`, and `PATCH /v1/workspaces/{workspaceId}/trial` takes `ended_early` to end the trial early. Update clients that send or read `left`.
