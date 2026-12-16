---
'@inkeep/openknowledge': minor
---

In the OpenKnowledge API, deleting a trash entry for good now returns the trash entry itself, and removing a document share returns the person's access entry itself, not wrapped in `entry`. Clients must read the fields from the reply directly.
