export const MIGRATED_MODULES: ReadonlyArray<readonly [path: string, messages: number]> = [
  ['src/lib/install-onboarding-toast.ts', 2],
  ['src/components/handoff/useHandoffDispatch.ts', 6],
  ['src/editor/utils/editor-strings.ts', 2],
  ['src/editor/components/IconPickerInput.tsx', 4],
  ['src/editor/components/ColorPickerInput.tsx', 2],
  ['src/editor/components/SrcAutocomplete.tsx', 3],
];

export const ROUND_READS = {
  test: './helper-string-catalog-parity.test.ts',
  reads:
    'the helper modules whose strings it checks against the source catalog, the source catalog, and the Lingui config and package manifests its extractor loads',
  include: [
    ...MIGRATED_MODULES.map(([path]) => `packages/app/${path}`),
    'packages/app/src/locales/en/messages.po',
    'packages/app/lingui.config.ts',
    'packages/app/package.json',
    'package.json',
  ],
};
