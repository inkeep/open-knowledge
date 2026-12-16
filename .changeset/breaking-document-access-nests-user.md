---
'@inkeep/openknowledge': minor
---

Document access lists and brain document shares now describe each person as a nested `user`, with `kind` telling a member from a Guest. Adding access returns the affected entries as `items`, and removing access returns the removed `entry`, instead of `remainingAccess`.
