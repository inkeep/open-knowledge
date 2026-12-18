---
'@inkeep/openknowledge': patch
---

Shell searches no longer stall on very long patterns, and a pattern or grep pattern list over 32,768 characters now fails with a short error. `\s` now matches no-break spaces and vertical tabs, and awk, `find -regex`, `expr` and `jq` need `[\]]` instead of `[]]` to match `]`.
