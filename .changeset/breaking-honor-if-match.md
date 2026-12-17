---
'@inkeep/openknowledge': minor
---

The API now enforces `If-Match` and returns `412` for stale tags. Send a current tag where supported, use `*` to require an existing target, or omit the header. Required body and query conditions still apply.
