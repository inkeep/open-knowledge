---
'@inkeep/openknowledge': minor
---

A device skill move returns the brain's own error (`BRAIN_BUSY`, `BRAIN_IMPORTING`, `STORAGE_FULL`, `PAYLOAD_TOO_LARGE`) instead of `400` or `brain_unreachable`. Moving a skill into `.agents/skills` or resolving a fork while `.agents` or `.agents/skills` is a file answers `409 NOT_A_FOLDER`. Unsupported version restore answers `501`, not `503`.
