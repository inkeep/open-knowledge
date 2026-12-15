import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import {
  isProtectedUploadSource,
  isSecretBearingFile,
  isSecretPath,
  movesIntoSecretPath,
  pathHasSecretBearingDirSegment,
  SECRET_FILE_HEAD_BYTES,
} from './secret-paths.ts';

const LONG_STANDING_SECRETS = [
  '.env',
  '.env.local',
  'deploy/credentials',
  'home/.netrc',
  '.npmrc',
  '.pgpass',
  '.git-credentials',
  'keys/id_rsa',
  'keys/id_ed25519.pub',
  'keys/id_ecdsa',
  'keys/id_dsa',
  'certs/server.pem',
  'certs/server.key',
  'certs/bundle.p12',
  'certs/bundle.pfx',
  'certs/store.keystore',
  'certs/store.jks',
  'certs/putty.ppk',
  'home/.ssh/known_hosts',
  'home/.aws/config',
  'home/.gnupg/pubring.kbx',
  'home/.kube/config',
  'home/.docker/config.json',
] as const;

const WIDENED_SECRETS = [
  '.envrc',
  '.pypirc',
  '.yarnrc.yml',
  'prod.tfvars',
  'terraform.tfstate',
  'kubeconfig',
  '.htpasswd',
  '.config/gh/hosts.yml',
] as const;

const ADMITTED = [
  'src/env.ts',
  'notes.md',
  'docs/envrc.md',
  '.envrc.md',
  'infra/main.tf',
  'infra/tfvars.md',
  'infra/state.tfstate.md',
  'config/hosts.yml',
  'gh/hosts.yml',
  '.config/hosts.yml',
  '.config/gh/config.yml',
  'my.yarnrc.yml',
  'kubeconfig.md',
  'docs/htpasswd-guide.md',
  '.gitignore',
  'package.json',
] as const;

const ascii = (text: string) => new TextEncoder().encode(text);
const KEYNOTE_HEAD = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00]);
const EMPTY_ZIP_HEAD = Uint8Array.from([0x50, 0x4b, 0x05, 0x06, 0x00, 0x00]);
const SPANNED_ZIP_HEAD = Uint8Array.from([0x50, 0x4b, 0x07, 0x08, 0x00, 0x00]);
const PEM_HEAD = ascii('-----BEGIN PRIVATE KEY-----\n');
const ZIP_SIGNATURES = [KEYNOTE_HEAD, EMPTY_ZIP_HEAD, SPANNED_ZIP_HEAD].map((head) =>
  head.subarray(0, 4),
);

const parentDirs = fc
  .array(fc.stringMatching(/^[a-z0-9_-]{1,8}$/), { maxLength: 4 })
  .map((segments) => segments.map((segment) => `${segment}/`).join(''));

const anyCaseOf = (text: string) =>
  fc
    .array(fc.boolean(), { minLength: text.length, maxLength: text.length })
    .map((upper) =>
      [...text]
        .map((character, index) =>
          upper[index] ? character.toUpperCase() : character.toLowerCase(),
        )
        .join(''),
    );

const startsWithZipSignature = (head: Uint8Array) =>
  ZIP_SIGNATURES.some((signature) => signature.every((byte, index) => head[index] === byte));

describe('the always-withheld secret floor', () => {
  test('withholds every secret name the floor has always withheld', () => {
    for (const path of LONG_STANDING_SECRETS) {
      expect(`${path}=${isSecretPath(path)}`).toBe(`${path}=true`);
    }
  });

  test('withholds the widened secret names', () => {
    for (const path of WIDENED_SECRETS) {
      expect(`${path}=${isSecretBearingFile(path)}`).toBe(`${path}=true`);
      expect(`${path}=${isSecretPath(path)}`).toBe(`${path}=true`);
    }
  });

  test('withholds every secret name in any letter case under any parent folders', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...LONG_STANDING_SECRETS, ...WIDENED_SECRETS).chain(anyCaseOf),
        parentDirs,
        (secret, parents) => {
          expect(isSecretPath(`${parents}${secret}`)).toBe(true);
        },
      ),
    );
  });

  test('admits ordinary files whose names only resemble a secret name', () => {
    for (const path of ADMITTED) {
      expect(`${path}=${isSecretPath(path)}`).toBe(`${path}=false`);
    }
  });

  test('admits those ordinary files in any letter case under any parent folders', () => {
    fc.assert(
      fc.property(fc.constantFrom(...ADMITTED).chain(anyCaseOf), parentDirs, (path, parents) => {
        expect(isSecretPath(`${parents}${path}`)).toBe(false);
      }),
    );
  });

  test('withholds a GitHub CLI hosts file only inside a .config/gh folder', () => {
    expect(isSecretBearingFile('home/me/.config/gh/hosts.yml')).toBe(true);
    expect(isSecretBearingFile('.CONFIG/GH/HOSTS.YML')).toBe(true);
    expect(isSecretBearingFile('skills/x/.config/gh/hosts.yml')).toBe(true);
    expect(isSecretBearingFile('.config/gh/extra/hosts.yml')).toBe(false);
    expect(isSecretBearingFile('config/gh/hosts.yml')).toBe(false);
  });

  test('a secret-bearing folder withholds everything under it but is not a secret file name', () => {
    expect(pathHasSecretBearingDirSegment('home/.SSH/notes.md')).toBe(true);
    expect(isSecretBearingFile('home/.ssh/notes.md')).toBe(false);
    expect(isSecretPath('home/.ssh/notes.md')).toBe(true);
  });

  test.each([
    ['a trailing dot', 'certs/server.key.'],
    ['a trailing space', '.envrc '],
    ['an ignorable character', 'id_\u200crsa'],
    ['a folder with a trailing dot', 'home/.ssh./config'],
    ['a colon before the secret extension', 'notes:v2.pem'],
  ])('a name with %s that a host file system resolves to a secret is withheld', (_label, path) => {
    expect(isSecretPath(path, () => PEM_HEAD)).toBe(true);
  });

  test('a ZIP deck named with a trailing dot is still admitted', () => {
    expect(isSecretPath('slides/deck.key.', () => KEYNOTE_HEAD)).toBe(false);
  });
});

describe('a .key file is decided by its first bytes', () => {
  test('a Keynote deck, which is a ZIP container, is admitted', () => {
    expect(isSecretBearingFile('slides/deck.key', () => KEYNOTE_HEAD)).toBe(false);
    expect(isSecretPath('slides/Deck.KEY', () => KEYNOTE_HEAD)).toBe(false);
  });

  test('every ZIP container signature admits the file', () => {
    for (const head of [KEYNOTE_HEAD, EMPTY_ZIP_HEAD, SPANNED_ZIP_HEAD]) {
      expect(isSecretBearingFile('deck.key', () => head)).toBe(false);
    }
  });

  test('the advertised head length is enough to decide', () => {
    expect(
      isSecretBearingFile('deck.key', () => KEYNOTE_HEAD.subarray(0, SECRET_FILE_HEAD_BYTES)),
    ).toBe(false);
  });

  test('a PEM private key is withheld', () => {
    expect(isSecretBearingFile('certs/server.key', () => PEM_HEAD)).toBe(true);
  });

  test('a .key file whose bytes are unknown, empty or too short to be a ZIP is withheld', () => {
    expect(isSecretBearingFile('deck.key')).toBe(true);
    expect(isSecretBearingFile('deck.key', () => undefined)).toBe(true);
    expect(isSecretBearingFile('deck.key', () => new Uint8Array())).toBe(true);
    expect(isSecretBearingFile('deck.key', () => KEYNOTE_HEAD.subarray(0, 3))).toBe(true);
  });

  test('any .key bytes that do not open with a ZIP signature are withheld', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ maxLength: 64 }).filter((head) => !startsWithZipSignature(head)),
        (head) => {
          expect(isSecretBearingFile('keys/deck.key', () => head)).toBe(true);
        },
      ),
    );
  });

  test('any .key bytes that open with a ZIP signature are admitted', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...ZIP_SIGNATURES),
        fc.uint8Array({ maxLength: 64 }),
        (signature, rest) => {
          const head = Uint8Array.from([...signature, ...rest]);
          expect(isSecretBearingFile('keys/deck.key', () => head)).toBe(false);
        },
      ),
    );
  });

  test('ZIP bytes admit only a .key file, never another key suffix', () => {
    for (const path of ['certs/server.pem', 'certs/bundle.p12', 'keys/id_rsa', '.env']) {
      expect(`${path}=${isSecretBearingFile(path, () => KEYNOTE_HEAD)}`).toBe(`${path}=true`);
    }
  });

  test('a Keynote deck inside a secret-bearing folder is still withheld', () => {
    expect(isSecretBearingFile('.ssh/deck.key', () => KEYNOTE_HEAD)).toBe(false);
    expect(isSecretPath('.ssh/deck.key', () => KEYNOTE_HEAD)).toBe(true);
  });
});

describe('a move never brings a path into the secret floor', () => {
  test('moving an ordinary file onto any secret name is refused', () => {
    for (const to of [...LONG_STANDING_SECRETS, ...WIDENED_SECRETS]) {
      expect(`${to}=${movesIntoSecretPath('notes/draft.txt', to)}`).toBe(`${to}=true`);
    }
  });

  test('moving between ordinary names is allowed', () => {
    for (const to of ADMITTED) {
      expect(`${to}=${movesIntoSecretPath('notes/draft.txt', to)}`).toBe(`${to}=false`);
    }
  });

  test('a stored .key file, admitted only because its bytes are a ZIP, can move to another .key name', () => {
    expect(movesIntoSecretPath('decks/q3.key', 'decks/q3-final.key')).toBe(false);
    expect(movesIntoSecretPath('decks/q3.KEY', 'archive/q3.key')).toBe(false);
  });

  test('a stored .key file cannot move onto any other secret name or into a secret-bearing folder', () => {
    for (const to of [
      '.env',
      '.envrc',
      'keys/id_rsa',
      'certs/server.pem',
      '.ssh/q3.key',
      '.config/gh/hosts.yml',
    ]) {
      expect(`${to}=${movesIntoSecretPath('decks/q3.key', to)}`).toBe(`${to}=true`);
    }
  });

  test('a file whose bytes the mover cannot read never becomes a .key file', () => {
    expect(movesIntoSecretPath('decks/q3.zip', 'decks/q3.key')).toBe(true);
  });

  test('a file already at a secret name can move out of the floor but not to another secret name', () => {
    expect(movesIntoSecretPath('.envrc', 'notes/envrc.txt')).toBe(false);
    expect(movesIntoSecretPath('.envrc', '.env')).toBe(true);
    expect(movesIntoSecretPath('home/.ssh/config', 'home/.aws/config')).toBe(true);
  });

  test('a move that lands a file under a .config/gh folder as hosts.yml is refused', () => {
    expect(movesIntoSecretPath('cfg/gh/hosts.yml', '.config/gh/hosts.yml')).toBe(true);
  });
});

describe('a file on disk an agent asks to upload', () => {
  test.each([
    '/Users/me/project/.env',
    '/Users/me/project/.env.local',
    '/Users/me/.ssh/config',
    '/Users/me/.aws/credentials',
    '/Users/me/.npmrc',
    '/Users/me/keys/id_rsa',
    '/Users/me/keys/id_ed25519.pub',
    '/Users/me/keys/id_rsa.key',
    '/Users/me/certs/server.pem',
    '/Users/me/certs/store.p12',
    'C:\\Users\\me\\.ssh\\known_hosts',
    '/Users/me/project/.ENV',
  ])('%s is protected', (path) => {
    expect(isProtectedUploadSource(path)).toBe(true);
  });

  test.each([
    'C:\\Users\\me\\project\\.env::$DATA',
    'C:\\Users\\me\\project\\ENV~1',
    'C:\\Users\\me\\project\\credentials:$DATA',
    'C:\\Users\\me\\project\\CREDEN~1',
    'C:\\Users\\me\\SSH~1\\config',
  ])(
    '%s, a Windows stream or short-name spelling of a protected file, is protected by name and by its bytes',
    (path) => {
      expect(isProtectedUploadSource(path)).toBe(true);
      expect(isProtectedUploadSource(path, new Uint8Array([1, 2, 3, 4]))).toBe(true);
    },
  );

  test.each([
    '/Users/me/Downloads/diagram.png',
    '/Users/me/Documents/Quarterly deck.key',
    '/Users/me/Documents/notes.pdf',
    'C:\\Users\\me\\Pictures\\photo.jpg',
  ])('%s is not protected', (path) => {
    expect(isProtectedUploadSource(path)).toBe(false);
  });

  test('the project content floor still withholds a .key file that uploads leave to the type sniff', () => {
    expect(isSecretBearingFile('slides/Quarterly deck.key')).toBe(true);
    expect(isProtectedUploadSource('/Users/me/slides/Quarterly deck.key')).toBe(false);
  });
});

describe('.env template files', () => {
  test.each([
    '.env.example',
    '.env.sample',
    '.env.template',
    'nested/.env.example',
    'apps/web/.ENV.Template',
  ])('%s is not secret-bearing', (path) => {
    expect(isSecretBearingFile(path)).toBe(false);
    expect(isProtectedUploadSource(`/Users/me/project/${path}`)).toBe(false);
  });

  test.each([
    '.env',
    '.env.local',
    '.env.production',
    '.env.example.local',
    '.env.examples',
    'nested/.env.development',
    'apps/web/.ENV.LOCAL',
  ])('%s stays secret-bearing', (path) => {
    expect(isSecretBearingFile(path)).toBe(true);
    expect(isProtectedUploadSource(`/Users/me/project/${path}`)).toBe(true);
  });
});
