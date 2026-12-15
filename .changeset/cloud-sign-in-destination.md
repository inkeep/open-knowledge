---
'@inkeep/openknowledge': patch
---

The CLI and background app now refuse to send Cloud sign-in credentials to an unrelated server. If your self-hosted server uses a separate sign-in service, set both `OK_CLOUD_ORIGIN` and `OK_CLOUD_ISSUER`.
