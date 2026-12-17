---
'@inkeep/openknowledge': minor
---

Cloud asset downloads by path now return `400` for a malformed `etag`. Omit `etag` for the current file or use the version’s `etag` from `brains_assets_versions_list`, including the double quotes.
