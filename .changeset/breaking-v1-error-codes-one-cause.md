---
'@inkeep/openknowledge': minor
---

In the `/v1` API, each error code now names one cause: specific codes such as `SKILL_FOLDER_LINKED` replace `STORE_REFUSED`. Document errors spell out `document` (`DOCUMENT_ALREADY_EXISTS`, `document-already-exists` in the CLI and MCP tools), invitation `viewer` values are snake_case, and operations list only errors they can return.
