export type ManagedRuntimeTarget =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'linux-arm64'
  | 'linux-x64'
  | 'win32-arm64'
  | 'win32-x64';

export interface RuntimeArchivePin {
  filename: string;
  sha256: string;
}

export interface ManagedRuntimeReleasePin {
  version: string;
  targets: Record<ManagedRuntimeTarget, RuntimeArchivePin>;
}

export const runtimePins: Record<'node' | 'uv', ManagedRuntimeReleasePin> = {
  node: {
    version: 'v24.24.0',
    targets: {
      'darwin-arm64': {
        filename: 'node-v24.24.0-darwin-arm64.tar.gz',
        sha256: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
      },
      'darwin-x64': {
        filename: 'node-v24.24.0-darwin-x64.tar.gz',
        sha256: '584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272',
      },
      'linux-arm64': {
        filename: 'node-v24.24.0-linux-arm64.tar.gz',
        sha256: 'b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8',
      },
      'linux-x64': {
        filename: 'node-v24.24.0-linux-x64.tar.gz',
        sha256: 'dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937',
      },
      'win32-arm64': {
        filename: 'node-v24.24.0-win-arm64.zip',
        sha256: 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f',
      },
      'win32-x64': {
        filename: 'node-v24.24.0-win-x64.zip',
        sha256: '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
      },
    },
  },
  uv: {
    version: '0.11.28',
    targets: {
      'darwin-arm64': {
        filename: 'uv-aarch64-apple-darwin.tar.gz',
        sha256: '33540eb7c883ab857eff79bd5ac2aa31fe27b595abecb4a9c003a2c998447232',
      },
      'darwin-x64': {
        filename: 'uv-x86_64-apple-darwin.tar.gz',
        sha256: '2ad79983127ffca7d77b77ce6a24278d7e4f7b817a1acf72fea5f8124b4aac5e',
      },
      'linux-arm64': {
        filename: 'uv-aarch64-unknown-linux-gnu.tar.gz',
        sha256: '03e9fe0a81b0718d0bc84625de3885df6cc3f89a8b6af6121d6b9f6113fb6533',
      },
      'linux-x64': {
        filename: 'uv-x86_64-unknown-linux-gnu.tar.gz',
        sha256: 'e490a6464492183c5d4534a5527fb4440f7f2bb2f228162ad7e4afe076dc0224',
      },
      'win32-arm64': {
        filename: 'uv-aarch64-pc-windows-msvc.zip',
        sha256: '3248109afad3ec59baad299d324ff53de17e2d9a3b3e21580ffd26744b11e036',
      },
      'win32-x64': {
        filename: 'uv-x86_64-pc-windows-msvc.zip',
        sha256: '0a23463216d09c6a72ff80ef5dc5a795f07dc1575cb84d24596c2f124a441b7b',
      },
    },
  },
};
