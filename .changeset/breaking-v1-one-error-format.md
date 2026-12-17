---
'@inkeep/openknowledge': minor
---

In the `/v1` API, uploads, imports, asset downloads, file connections and unexpected local server failures answer errors in the `{ code, message, data }` format, replacing `application/problem+json` and plain text. A file connection's `426` and `431` stay plain text. Retry only when the response includes `Retry-After`.
