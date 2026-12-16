---
'@inkeep/openknowledge': patch
---

When `upload` fails to read the brain's attachment folder before sending a page, it no longer warns that the upload may already have been applied. A timeout or gateway error on that read now says to try again and exits 75.
