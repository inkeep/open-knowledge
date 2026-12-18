---
'@inkeep/openknowledge': patch
---

`grep -o` skips empty matches, `\s` no longer matches no-break spaces, `[]]` matches `]` again, and `sed -i` or `sort -o` on a page link replaces the link. Write to the link's target path to keep it, and split patterns or pattern lists longer than 16,384 UTF-16 code units.
