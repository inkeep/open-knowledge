---
'@inkeep/openknowledge': minor
---

Detected skills now have their own `detected-skills` collection in the local API, at `GET /v1/local/detected-skills` and `GET /v1/local/device/detected-skills` with `/files` under each, replacing `.../skills/detected`. A Global skill can now be named `detected` and read like any other.
