---
'@inkeep/openknowledge': patch
---

In the API reference, each response now has its own model for kinds it doesn't list, so creating an invitation no longer returns a model named for resending. `DeletedSettingsTheme` is now `SettingsThemeDeleted`, matching the other deleted models.
