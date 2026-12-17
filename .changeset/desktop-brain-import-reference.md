---
'@inkeep/openknowledge': patch
---

The v1 API reference and OpenAPI download now omit whole-brain imports, which only the desktop app uses. You can still import single files with `POST /v1/brains/{brainId}/files/import`.
