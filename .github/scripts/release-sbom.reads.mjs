export const ROUND_READS = {
  test: './release-sbom.test.mjs',
  reads:
    'the lockfile, workspace manifests, Desktop builder config, native-config Cargo lock, keyring crate snapshot, just-bash patch queue, archive and embedded inventory, and notices file a release bill derives from, with the bill and bundle capture scripts it runs by path',
  include: [
    'pnpm-lock.yaml',
    'packages/*/package.json',
    'packages/desktop/electron-builder.yml',
    'packages/native-config/Cargo.lock',
    'scripts/notices-data/napi-rs-keyring-*.json',
    'patches/just-bash/series.json',
    'patches/just-bash/embedded.json',
    'patches/just-bash/patches/*.patch',
    'patches/just-bash/just-bash-*.tgz',
    'THIRD_PARTY_NOTICES.md',
  ],
  roots: ['.github/scripts/release-sbom.mjs', '.github/scripts/capture-release-bundle.mjs'],
};
