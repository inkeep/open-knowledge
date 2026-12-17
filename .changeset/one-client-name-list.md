---
'@inkeep/openknowledge-core': patch
'@inkeep/openknowledge-server': patch
'@inkeep/open-knowledge-desktop': patch
'@inkeep/openknowledge-app': patch
'@inkeep/openknowledge': patch
---

History, comments, notifications and presence now name agents the same way, such as "Alex's Claude". The API's `actor.name` now returns a recognized app's short name, such as `Claude`, instead of the name it sent; update scripts that match on it.
