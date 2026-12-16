---
'@inkeep/openknowledge': patch
'@inkeep/open-knowledge-desktop': patch
---

With `--json`, a failed `upload` now prints its error as one JSON object on stdout, with a stable code, message and details, instead of a line on stderr.
