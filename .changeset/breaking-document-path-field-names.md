---
'@inkeep/openknowledge': minor
'@inkeep/openknowledge-core': minor
---

Documents now use full paths, including file extensions. Update clients together to send `documentPaths` for asset link edits, read `fromPath` and `toPath` in `renamed`, and read `path` instead of `docName` in `rewrittenDocs` and `skippedDocs` for renames and asset link edits.
