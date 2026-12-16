---
'@inkeep/openknowledge': minor
---

In OpenKnowledge Cloud, brain member, document share, general access and brain audience changes now take the `etag` you read as `ifMatch`, replacing `roleVersion`, `grantVersion`, `generalAccessVersion` and the audience `preview`. A stale `ifMatch` returns `412` with the current `etag` in `data`.
