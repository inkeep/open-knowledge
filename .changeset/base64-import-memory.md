---
'@inkeep/openknowledge': patch
'@inkeep/openknowledge-core': patch
'@inkeep/openknowledge-server': patch
---

Importing skills with binary files, and importing files sent as base64, now uses far less memory per request. Skill files with malformed base64 now always report an invalid companion encoding.
