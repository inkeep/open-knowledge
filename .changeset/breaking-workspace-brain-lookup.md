---
'@inkeep/openknowledge': minor
'@inkeep/openknowledge-core': minor
---

Remove `?by=alias` from requests to `GET /v1/workspaces/{workspaceId}/brains/{brainId}`. Each path parameter accepts an ID or alias, and an exact ID takes precedence.
