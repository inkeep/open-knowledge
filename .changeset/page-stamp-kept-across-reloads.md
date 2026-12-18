---
'@inkeep/openknowledge': patch
'@inkeep/openknowledge-server': patch
'@inkeep/openknowledge-sqlite-storage': patch
---

Collaborative editing of a page keeps working after a restart even when a connected editor sends changes to the page's identity, which the server now refuses by reloading that editor's page. A page changed this way before the update may still need repair.
