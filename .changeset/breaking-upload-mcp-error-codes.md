---
'@inkeep/openknowledge': minor
---

The MCP `upload` tool now reports the error codes `upload --json` does, so some answers that were `cloud-unavailable`, `cloud-sign-in-refused` or `content-mismatch` are now `server-outdated`, `brain-access-denied`, `upload-failed`, `api-unreadable`, `asset-not-found`, `write-outcome-unknown` or `part-size-mismatch`.
