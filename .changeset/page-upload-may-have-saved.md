---
'@inkeep/openknowledge': patch
---

A page `upload` that may have saved now answers `write-outcome-unknown` with the path to check, exits 1 in the CLI and never offers a retry, and the MCP `upload` tool refuses a page with 403 as `brain-access-denied`, saying nothing was uploaded.
