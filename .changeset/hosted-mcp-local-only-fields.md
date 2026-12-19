---
'@inkeep/openknowledge': patch
---

The hosted Cloud MCP no longer advertises settings `unreadable` and `problem`, which describe a local folder's settings file, or upload `path`, which only the desktop app's local MCP reads. The settings update schema, over HTTP and MCP, no longer lists `unreadable`, which successful updates never sent.
