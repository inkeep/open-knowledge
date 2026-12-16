export const LIBRARY_NATIVE = 'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/native';
export const PACKAGE_NATIVE = 'app.asar.unpacked/node_modules/@inkeep/openknowledge-native-config';
export const NATIVE_DIRS: readonly string[] = [
  PACKAGE_NATIVE,
  LIBRARY_NATIVE,
  'cli/dist/native',
  'cli/node_modules/@inkeep/openknowledge-native-config',
];
export const SOUND_ASAR: readonly string[] = [
  'package.json',
  'out/main/index.js',
  'out/main/utility/brain-file-admission.js',
  'node_modules/@inkeep/openknowledge-server/dist/index.mjs',
  'node_modules/@inkeep/openknowledge-core/dist/index.mjs',
  'node_modules/@inkeep/openknowledge-local-brain/dist/brain-file-admission.mjs',
];
const commonFiles = [
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  `${PACKAGE_NATIVE}/index.js`,
  `${PACKAGE_NATIVE}/package.json`,
  'app/index.html',
  'app/uninstall.html',
  'cli/dist/cli.mjs',
  'cli/dist/imported-folder-check-worker.mjs',
  'cli/dist/native/index.js',
  'cli/node_modules/@inkeep/openknowledge-native-config/index.js',
  'app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/index.mjs',
  `${LIBRARY_NATIVE}/index.js`,
  'app.asar.unpacked/node_modules/@napi-rs/keyring/index.js',
  'locales/en/messages.json',
  'slidev-runner/native-preview.mjs',
  'slidev-runner/slidev-path.mjs',
  'slidev-runner/verify.mjs',
  'slidev-plugin/package.json',
  'slidev-plugin/package-lock.json',
  'slidev-plugin/payload.mjs',
];

export function soundDisk(...targets: string[]): readonly string[] {
  return [
    ...commonFiles,
    ...NATIVE_DIRS.flatMap((dir) => targets.map((target) => `${dir}/native-config.${target}.node`)),
  ];
}
