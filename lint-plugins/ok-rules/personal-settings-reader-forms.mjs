export const RULE_NAME = 'no-personal-settings-startup-reader-import';

export const STARTUP_READER = Object.freeze({
  module: 'packages/core/src/background-host/personal-settings',
  name: 'readSettingsAtStart',
});

export const STARTUP_READER_IMPORTERS = Object.freeze([
  'packages/desktop/src/main/personal-settings.ts',
  'packages/cli/src/settings-at-start.ts',
]);
