---
'@inkeep/openknowledge': minor
---

In the `/v1` API, file uploads, brain imports, asset downloads and unexpected local server failures now answer errors in the same `{ code, message, data }` format as every other operation, replacing `application/problem+json`. Retry an error only when the response includes `Retry-After`.
