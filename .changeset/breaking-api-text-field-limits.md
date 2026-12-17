---
'@inkeep/openknowledge': minor
---

Comment and import text fields in the Cloud API and the `comments` tool now publish their size limits and refuse longer values as invalid requests, and the JSON `PAYLOAD_TOO_LARGE` error for an oversize request body now names the route's own limit.
