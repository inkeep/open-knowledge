---
'@inkeep/openknowledge': patch
---

Repeated wildcards in a folder's `.gitignore` no longer freeze OpenKnowledge. Ignore rules now follow Git's syntax for escapes, negated character classes, and double-star globs, so some files matched by those patterns may start or stop syncing.
