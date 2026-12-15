---
'@inkeep/openknowledge': patch
'@inkeep/openknowledge-core': patch
'@inkeep/openknowledge-server': patch
---

`GET /api/server-info` is gone. Read versions, features and limits from `GET /v1/brains/{brainId}/server`, and the branch, folder sync and open connections from `GET /v1/brains/{brainId}/server/status`.
