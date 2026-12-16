---
'@inkeep/openknowledge': patch
'@inkeep/open-knowledge-desktop': patch
---

Apps now read brain connection and identity information from the versioned API when opening a local or Cloud brain. `GET /api/config` is gone and returns `404`; read `GET /v1/brains/{brainId}/bootstrap` instead.
