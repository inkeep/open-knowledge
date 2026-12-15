---
'@inkeep/openknowledge': minor
---

Saving or moving a file of a Global skill through the local API now returns the file, with `path`, `text` and `etag`, as reading it does. A save that creates the file answers `201` instead of `created: true`, and a move no longer returns `from` and `to`.
