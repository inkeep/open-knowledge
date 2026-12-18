---
'@inkeep/openknowledge': patch
---

Folder sync now waits the server's `Retry-After` on any upload refusal that sends one, treats a `429` without it as a failed attempt, and holds back only the one file when a download answers that its upload is still in progress.
