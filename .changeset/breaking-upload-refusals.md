---
'@inkeep/openknowledge': minor
---

The `/v1` API now lists each upload operation’s errors separately and identifies temporary link failures with `Retry-After`. Match `UPLOAD_PAGE_LINK_UNAVAILABLE` or `ASSET_LINK_UNAVAILABLE` instead of `SERVICE_UNAVAILABLE` for upload page links and signed downloads, respectively.
