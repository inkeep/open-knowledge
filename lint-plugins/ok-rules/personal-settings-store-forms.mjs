export const RULE_NAME = 'no-personal-settings-store-import';

export const STORE_WRITE_CODE = Object.freeze([
  Object.freeze({
    module: 'packages/core/src/background-host/personal-settings',
    names: Object.freeze(['thisComputersSettingsFile']),
  }),
  Object.freeze({
    module: 'packages/cli/src/background-host/endpoint/me-settings',
    names: Object.freeze(['createThisComputersSettings']),
  }),
  Object.freeze({
    module: 'packages/cli/src/background-host/endpoint/device-settings',
    names: Object.freeze(['createDeviceSettings', 'createDeviceBrainSectionSettings']),
  }),
  Object.freeze({
    module: 'packages/cli/src/background-host/endpoint/device-brain-settings',
    names: Object.freeze(['createDeviceBrainSettings']),
  }),
  Object.freeze({
    module: 'packages/server/src/saved-themes-write',
    names: Object.freeze(['saveSavedTheme', 'updateSavedTheme', 'deleteSavedTheme']),
  }),
  Object.freeze({
    module: 'packages/server/src/saved-themes-answers',
    names: Object.freeze(['savedThemesInFolder']),
  }),
]);
