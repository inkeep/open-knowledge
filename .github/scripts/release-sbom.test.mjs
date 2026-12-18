import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { expect, test, vi } from 'vitest';
import { parse } from 'yaml';
import { gitCleanEnv } from '../../scripts/git-clean-env.mjs';
import { declares } from '../../test-support/read-declarations-match.ts';
import { execFileSync } from './child-tripwire.test-helper.mjs';
import { archive, checkShellLock, patchedShell } from './release-archive.mjs';
import { releaseInventory } from './release-inventory.mjs';
import {
  generateSbom,
  matchVerifiedStatements,
  releaseIdentity,
  validateSbom,
} from './release-sbom.mjs';
import { ROUND_READS } from './release-sbom.reads.mjs';

const head = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
  env: gitCleanEnv(),
}).trim();
const release = {
  releaseTag: 'v1.2.3-beta.4',
  sourceCommit: head,
  workflowRevision: 'b'.repeat(40),
  runId: '100',
  runAttempt: '2',
};
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const lock = parse(readFileSync('pnpm-lock.yaml', 'utf8'));
const resolved = (reference) => reference.split('(')[0];
const drizzle = resolved(
  lock.importers['packages/sqlite-storage'].dependencies['drizzle-orm'].version,
);
const { electronVersion, files: desktopFiles } = parse(
  readFileSync('packages/desktop/electron-builder.yml', 'utf8'),
);
const shellSnapshot = lock.importers['packages/server'].dependencies['just-bash'].version;
const shellArchive = resolved(shellSnapshot).slice('file:'.length);
const shellVersion = lock.packages[`just-bash@file:${shellArchive}`].version;
const shellDeps = lock.snapshots[`just-bash@${shellSnapshot}`].dependencies;
const xmlParserVersion = shellDeps['fast-xml-parser'];
const outerPapaparseVersion = resolved(shellDeps.papaparse);
const outerYamlVersion = resolved(shellDeps.yaml);
const outerDiffVersion = resolved(shellDeps.diff);
const outerUndiciVersion = resolved(
  lock.snapshots[`guarded-fetch@${shellDeps['guarded-fetch']}`].dependencies.undici,
);
const series = JSON.parse(readFileSync('patches/just-bash/series.json', 'utf8'));
const embeddedPath = 'patches/just-bash/embedded.json';
const cliManifest = JSON.parse(readFileSync('packages/cli/package.json', 'utf8'));
const tomlEditVersion = readFileSync('packages/native-config/Cargo.lock', 'utf8').match(
  /^name = "toml_edit"\nversion = "([^"]+)"$/m,
)[1];

function fixture({ onTestFinished }, name, bytes = 'payload') {
  const dir = mkdtempSync(join(tmpdir(), 'release-sbom-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const subject = join(dir, name);
  writeFileSync(subject, bytes);
  return { ...release, subject, sha256: sha256(bytes) };
}

test('binds the scoped pack and registry basename to one CLI subject and a separate run', (ctx) => {
  const name = 'openknowledge-1.2.3-beta.4.tgz';
  for (const file of [name, 'inkeep-openknowledge-1.2.3-beta.4.tgz']) {
    expect(releaseIdentity(fixture(ctx, file))).toEqual({
      ...release,
      publicRepository: 'inkeep/openknowledge',
      version: '1.2.3-beta.4',
      channel: 'beta',
      productFamily: 'cli',
      platform: 'any',
      arch: 'any',
      filename: name,
      sha256: sha256('payload'),
    });
  }
});

test('distinguishes legacy and separate Beta installers and normalizes the Linux architecture', (ctx) => {
  expect(releaseIdentity(fixture(ctx, 'OpenKnowledge-arm64.dmg'))).toMatchObject({
    platform: 'macos',
    arch: 'arm64',
    productFamily: 'legacy-beta',
  });
  expect(releaseIdentity(fixture(ctx, 'OpenKnowledge-Beta-x86_64.rpm'))).toMatchObject({
    platform: 'linux',
    arch: 'x64',
    productFamily: 'beta',
  });
  expect(
    releaseIdentity({ ...fixture(ctx, 'OpenKnowledge-Setup-arm64.exe'), releaseTag: 'v1.2.3' }),
  ).toMatchObject({
    platform: 'windows',
    arch: 'arm64',
    productFamily: 'stable',
    channel: 'latest',
  });
});

test('rejects missing or changed bytes, mismatched payloads and malformed release coordinates', (ctx) => {
  const input = fixture(ctx, 'OpenKnowledge-arm64.dmg');
  expect(() => releaseIdentity({ ...input, subject: join(input.subject, 'missing') })).toThrow();
  expect(() => releaseIdentity({ ...input, sha256: 'f'.repeat(64) })).toThrow(/SHA-256/);
  for (const change of [
    { releaseTag: 'vnot-semver' },
    { sourceCommit: 'HEAD' },
    { workflowRevision: 'main' },
    { runId: '' },
    { runAttempt: '0' },
  ]) {
    expect(() => releaseIdentity({ ...input, ...change })).toThrow();
  }
  for (const name of [
    'OpenKnowledge-1.0.1-arm64-mac.zip',
    'openknowledge-9.0.1.tgz',
    'beta.yml',
    'OpenKnowledge-arm64.dmg.cdx.json',
  ]) {
    expect(() => releaseIdentity(fixture(ctx, name))).toThrow(/payload/);
  }
});

const fields = (item) =>
  Object.fromEntries(item.properties.map(({ name, value }) => [name, value]));

test('emits deterministic CycloneDX for the hash of the final installer with all release coordinates', (ctx) => {
  const input = fixture(ctx, 'OpenKnowledge-Beta-1.2.3-beta.4-arm64-mac.zip');
  const bytes = generateSbom(input);
  const bom = JSON.parse(bytes);
  expect(bom.bomFormat).toBe('CycloneDX');
  expect(bom.specVersion).toBe('1.6');
  expect(bom.serialNumber).toMatch(/^urn:uuid:[0-9a-f-]{14}5[0-9a-f-]{21}$/);
  expect(fields(bom.metadata)).toMatchObject({
    ...release,
    publicRepository: 'inkeep/openknowledge',
    version: '1.2.3-beta.4',
    channel: 'beta',
    productFamily: 'beta',
    platform: 'macos',
    arch: 'arm64',
    filename: 'OpenKnowledge-Beta-1.2.3-beta.4-arm64-mac.zip',
    sha256: input.sha256,
  });
  expect(bom.metadata.component.hashes).toEqual([{ alg: 'SHA-256', content: input.sha256 }]);
  expect(generateSbom(input)).toBe(bytes);
  expect(JSON.parse(generateSbom({ ...input, runAttempt: '3' })).serialNumber).not.toBe(
    bom.serialNumber,
  );
});

test('walks linked shipping workspaces and lock snapshots without counting build tools as shipped', (ctx) => {
  const bom = JSON.parse(generateSbom(fixture(ctx, 'OpenKnowledge-arm64.dmg')));
  const component = (name) => bom.components.find((c) => c.name === name);
  expect(component('drizzle-orm')).toMatchObject({ purl: `pkg:npm/drizzle-orm@${drizzle}` });
  expect(component('electron').version).toBe(electronVersion);
  expect(component('tsdown')).toBeUndefined();
  expect(component('@inkeep/openknowledge-sqlite-storage')).toBeDefined();
  expect(component('electron-updater')).toBeDefined();
  expect(fields(bom.metadata).coverage).toContain('lock');
  expect(new Set(bom.components.map((c) => c['bom-ref'])).size).toBe(bom.components.length);
});

test('lists the bundled Slidev parser and what its entry loads without the separately installed Slidev toolchain', (ctx) => {
  const { components } = JSON.parse(generateSbom(fixture(ctx, 'OpenKnowledge-arm64.dmg')));
  const names = new Set(components.map((c) => c.name));
  for (const shipped of ['@slidev/parser', '@antfu/utils', 'yaml']) {
    expect.soft(names).toContain(shipped);
  }
  for (const toolchain of ['@slidev/types', 'monaco-editor', 'unocss', '@vitejs/plugin-vue']) {
    expect.soft(names).not.toContain(toolchain);
  }
});

test('distinguishes linked native-config crates from the keyring snapshot and build-only crates', (ctx) => {
  const { components } = JSON.parse(generateSbom(fixture(ctx, 'OpenKnowledge-arm64.dmg')));
  const crates = components.filter((c) => c.purl.startsWith('pkg:cargo/'));
  expect(crates.map((c) => c.name)).toEqual(expect.arrayContaining(['toml_edit', 'aes']));
  expect(crates.find((c) => c.name === 'toml_edit').properties).toContainEqual({
    name: 'evidence',
    value: 'native-config-runtime',
  });
  expect(crates.find((c) => c.name === 'aes').properties).toContainEqual({
    name: 'evidence',
    value: 'keyring-snapshot',
  });
  expect(crates.find((c) => c.name === 'napi-build')).toBeUndefined();
});

test('selects the release bill test when only the embedded inventory changes', () => {
  expect(declares(ROUND_READS, embeddedPath)).toBe(true);
});

function shellFixture({ onTestFinished }) {
  const root = mkdtempSync(join(tmpdir(), 'release-shell-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dir = 'patches/just-bash';
  mkdirSync(join(root, dir, 'patches'), { recursive: true });
  for (const file of [
    shellArchive,
    embeddedPath,
    `${dir}/series.json`,
    ...series.patches.map((p) => `${dir}/${p.file}`),
  ]) {
    copyFileSync(file, join(root, file));
  }
  const inventory = JSON.parse(readFileSync(join(root, embeddedPath)));
  return { root, inventory };
}

test('refuses an embedded contributor that disagrees with its PURL', (ctx) => {
  const { root, inventory } = shellFixture(ctx);
  expect(patchedShell(root, head).version).toBe(shellVersion);
  inventory.contributors.find((c) => c.name === 'papaparse').version = '5.7.0';
  writeFileSync(join(root, embeddedPath), JSON.stringify(inventory));
  expect(() => patchedShell(root, head)).toThrow(/PURL/);
});

test.for(['upstreamCommit', 'queueSha256', 'archiveSha256'])(
  'binds the embedded inventory to the actual %s',
  (key, ctx) => {
    const { root, inventory } = shellFixture(ctx);
    inventory[key] = '0'.repeat(inventory[key].length);
    writeFileSync(join(root, embeddedPath), JSON.stringify(inventory));
    expect(() => patchedShell(root, head)).toThrow(key);
  },
);

test.for([
  ['sha256', sha256('different')],
  ['family', 'node'],
  ['path', 'dist/bin/missing.js'],
  ['bytes', 0],
])('refuses a false %s even for a bin-only contributor', ([key, value], ctx) => {
  const { root, inventory } = shellFixture(ctx);
  const undici = inventory.contributors.find((c) => c.name === 'undici');
  expect(undici.members.map((m) => m.family)).toEqual(['bin', 'bin']);
  undici.members[0][key] = value;
  writeFileSync(join(root, embeddedPath), JSON.stringify(inventory));
  expect(() => patchedShell(root, head)).toThrow(/member|bytes|Missing package/);
});

test('refuses duplicate contribution records before merging by PURL', (ctx) => {
  const { root, inventory } = shellFixture(ctx);
  inventory.contributors.splice(1, 0, inventory.contributors[0]);
  writeFileSync(join(root, embeddedPath), JSON.stringify(inventory));
  expect(() => patchedShell(root, head)).toThrow(/unique/);
});

test('refuses contributions to a shared member that together exceed its size', (ctx) => {
  const { root, inventory } = shellFixture(ctx);
  const claims = inventory.contributors.flatMap((c) => c.members);
  const shared = claims.find((m) => claims.some((o) => o !== m && o.path === m.path));
  const size = archive(readFileSync(shellArchive)).read(`package/${shared.path}`).length;
  const others = claims
    .filter((m) => m !== shared && m.path === shared.path)
    .reduce((sum, m) => sum + m.bytes, 0);
  shared.bytes = size - others + 1;
  expect(shared.bytes).toBeLessThanOrEqual(size);
  writeFileSync(join(root, embeddedPath), JSON.stringify(inventory));
  expect(() => patchedShell(root, head)).toThrow(/Contributions exceed member size/);
});

test('the embedded manifest generator sums each package per member and names scoped owners from their own manifests', ({
  onTestFinished,
}) => {
  const work = mkdtempSync(join(tmpdir(), 'release-embedded-'));
  onTestFinished(() => rmSync(work, { recursive: true, force: true }));
  const pkg = join(work, 'src/packages/just-bash');
  const write = (path, data) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, data);
  };
  for (const [name, version] of [
    ['plain', '1.0.0'],
    ['@scope/name', '2.0.0'],
    ['esbuild', '0.25.0'],
    ['typescript', '5.9.2'],
  ]) {
    write(join(pkg, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
  }
  const bundle = 'x'.repeat(200);
  write(join(pkg, 'dist/bundle/index.js'), bundle);
  const integrity = (name) => `sha512-${createHash('sha512').update(name).digest('base64')}`;
  write(
    join(work, 'src/pnpm-lock.yaml'),
    JSON.stringify({
      packages: {
        'plain@1.0.0': { resolution: { integrity: integrity('plain') } },
        '@scope/name@2.0.0': { resolution: { integrity: integrity('@scope/name') } },
      },
    }),
  );
  const inputs = {
    'node_modules/plain/lib/a.js': { bytesInOutput: 30 },
    'node_modules/@scope/name/index.js': { bytesInOutput: 20 },
    'node_modules/plain/lib/b.js': { bytesInOutput: 45 },
    'node_modules/unshipped/index.js': { bytesInOutput: 0 },
    'src/own.ts': { bytesInOutput: 50 },
  };
  write(
    join(work, 'meta/node.json'),
    JSON.stringify({
      outputs: { 'dist/bundle/index.js': { bytes: bundle.length, inputs, imports: [] } },
    }),
  );
  const built = join(work, 'built.tgz');
  writeFileSync(built, writtenTar('x')(work, { 'dist/bundle/index.js': bundle }));
  const stdout = execFileSync(
    process.execPath,
    [
      join(import.meta.dirname, 'release-archive.mjs'),
      work,
      built,
      'a'.repeat(40),
      'b'.repeat(64),
      '10.0.0',
    ],
    { encoding: 'utf8', env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const member = { path: 'dist/bundle/index.js', family: 'node', sha256: sha256(bundle) };
  expect(JSON.parse(stdout).contributors).toEqual([
    {
      name: '@scope/name',
      version: '2.0.0',
      purl: 'pkg:npm/%40scope/name@2.0.0',
      integrity: integrity('@scope/name'),
      members: [{ ...member, bytes: 20 }],
    },
    {
      name: 'plain',
      version: '1.0.0',
      purl: 'pkg:npm/plain@1.0.0',
      integrity: integrity('plain'),
      members: [{ ...member, bytes: 75 }],
    },
  ]);
});

test('requires a parser contribution to the Node yq implementation even with valid bin and CJS evidence', (ctx) => {
  const { root, inventory } = shellFixture(ctx);
  const parser = inventory.contributors.find((c) => c.name === 'fast-xml-parser');
  parser.members = parser.members.filter((m) => !m.path.startsWith('dist/bundle/chunks/'));
  expect(parser.members).toHaveLength(3);
  writeFileSync(join(root, embeddedPath), JSON.stringify(inventory));
  expect(() => patchedShell(root, head)).toThrow(/parser.*yq/);
});

test('the parser version in the yq member must match the production lock', (ctx) => {
  const { root, inventory } = shellFixture(ctx);
  const parser = inventory.contributors.find((c) => c.name === 'fast-xml-parser');
  parser.version = '5.10.1';
  parser.purl = 'pkg:npm/fast-xml-parser@5.10.1';
  writeFileSync(join(root, embeddedPath), JSON.stringify(inventory));
  const changed = patchedShell(root, head);
  expect(changed.parser).toBe('5.10.1');
  expect(() => checkShellLock(lock, changed)).toThrow(
    /Embedded yq parser resolution differs from production lock/,
  );
});

test.for(['contributor', 'lock digest'])(
  'both verifiers reject a jointly altered bill and %s against the independent release inventory',
  (fault, ctx) => {
    const { root, inventory } = shellFixture(ctx);
    if (fault === 'contributor') {
      const papa = inventory.contributors.find((c) => c.name === 'papaparse');
      papa.version = '5.6.1';
      papa.purl = 'pkg:npm/papaparse@5.6.1';
    } else {
      inventory.lockSha256 = sha256('different upstream lock');
    }
    const altered = `${JSON.stringify(inventory, null, 2)}\n`;
    writeFileSync(join(root, embeddedPath), altered);
    const input = fixture(ctx, 'OpenKnowledge-arm64.dmg');
    const bill = JSON.parse(generateSbom(input));
    bill.components = releaseInventory(process.cwd(), releaseIdentity(input), {
      lockBytes: readFileSync('pnpm-lock.yaml'),
      modified: patchedShell(root, head),
    });
    const shell = bill.components.find((c) => c.name === 'just-bash');
    expect(fields(shell)['embedded.json.sha256']).toBe(sha256(altered));
    if (fault === 'contributor') {
      expect(bill.components.map((c) => c.purl)).toContain('pkg:npm/papaparse@5.6.1');
    }
    rejectDamaged(input, bill, /just-bash inventory digest/);
  },
);

test('Desktop projects only carried shell members and preserves independent production versions', (ctx) => {
  const input = fixture(ctx, 'OpenKnowledge-arm64.dmg');
  const bom = JSON.parse(generateSbom(input));
  const byPurl = (id) => bom.components.filter((c) => c.purl === `pkg:npm/${id}`);
  const shell = byPurl(`just-bash@${shellVersion}`)[0];
  expect(fields(shell)['embedded.json.sha256']).toBe(sha256(readFileSync(embeddedPath)));
  const projected = bom.components.filter((c) => fields(c)['archive.parent'] === shell['bom-ref']);
  expect(projected).toHaveLength(25);
  const { contributors } = JSON.parse(readFileSync(embeddedPath));
  expect(contributors).toHaveLength(32);
  const exclusions = desktopFiles.filter((pattern) => pattern.startsWith('!'));
  for (const { purl, members } of contributors) {
    const carried = members
      .map((m) => m.path)
      .filter(
        (path) =>
          !exclusions.some((pattern) =>
            posix.matchesGlob(`node_modules/just-bash/${path}`, pattern.slice(1)),
          ),
      );
    const actual = projected
      .filter((c) => c.purl === purl)
      .flatMap((c) => JSON.parse(fields(c)['archive.members']));
    expect(actual, purl).toEqual(carried);
  }
  for (const [id, evidence] of [
    ['papaparse@5.6.0', 'just-bash-archive'],
    ['yaml@2.9.0', 'just-bash-archive'],
    ['re2js@2.11.0', 'production-lock'],
  ]) {
    expect(byPurl(id)).toHaveLength(1);
    expect(fields(byPurl(id)[0])).toMatchObject({ 'archive.parent': shell['bom-ref'], evidence });
  }
  expect(byPurl('undici@7.29.1')).toHaveLength(0);
  for (const id of [
    `undici@${outerUndiciVersion}`,
    `papaparse@${outerPapaparseVersion}`,
    `yaml@${outerYamlVersion}`,
    `diff@${outerDiffVersion}`,
  ]) {
    expect(byPurl(id)).toHaveLength(1);
    expect(fields(byPurl(id)[0])).toEqual({ evidence: 'production-lock' });
  }
  projected[0].properties.find((p) => p.name === 'archive.members').value = '[]';
  rejectDamaged(input, bom, /inventory/);
});

test('records the patched archive and ordered upstream pedigree with the parser embedded by yq', (ctx) => {
  const { components } = JSON.parse(generateSbom(fixture(ctx, 'OpenKnowledge-arm64.dmg')));
  const shell = components.find((c) => c.purl === `pkg:npm/just-bash@${shellVersion}`);
  expect(shell['bom-ref']).not.toBe(shell.purl);
  expect(shell.hashes).toContainEqual({
    alg: 'SHA-256',
    content: sha256(readFileSync(shellArchive)),
  });
  expect(shell.pedigree.ancestors[0].pedigree.commits[0].uid).toBe(series.base);
  expect(shell.pedigree.patches).toHaveLength(series.patches.length);
  for (const [i, patch] of shell.pedigree.patches.entries()) {
    const ordinal = String(i + 1).padStart(4, '0');
    expect(patch.diff.url).toContain(`/${ordinal}-`);
    expect(fields(shell)[`patch.${ordinal}.sha256`]).toMatch(/^[a-f0-9]{64}$/);
    expect(fields(shell)[`patch.${ordinal}.ordinal`]).toBe(String(i + 1));
  }
  const xml = components.find((c) => c.purl === `pkg:npm/fast-xml-parser@${xmlParserVersion}`);
  expect(xml.properties).toContainEqual({ name: 'embeddedBy', value: shell['bom-ref'] });
});

const hostTar = (dir, files) =>
  execFileSync('tar', ['-czf', '-', ...Object.keys(files).map((path) => `package/${path}`)], {
    cwd: dir,
    env: { PATH: process.env.PATH, COPYFILE_DISABLE: '1' },
  });

function tarHeader(name, size, type) {
  const header = Buffer.alloc(512);
  header.write(name.subarray(0, 100).toString('latin1'), 0, 'latin1');
  header.write('0000644\0', 100, 'latin1');
  header.write('0000000\0', 108, 'latin1');
  header.write('0000000\0', 116, 'latin1');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  header.write('00000000000\0', 136, 'latin1');
  header.write(' '.repeat(8), 148, 'latin1');
  header.write(type, 156, 'latin1');
  header.write('ustar\x0000', 257, 'latin1');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return header;
}

const tarMember = (name, type, content) => [
  tarHeader(name, content.length, type),
  content,
  Buffer.alloc((512 - (content.length % 512)) % 512),
];

function paxPathRecord(path) {
  const body = ` path=${path}\n`;
  let length = Buffer.byteLength(body);
  while (String(length).length + Buffer.byteLength(body) !== length) {
    length = String(length).length + Buffer.byteLength(body);
  }
  return Buffer.from(`${length}${body}`);
}

const longNameHeaders = {
  L: (name) => tarMember(Buffer.from('././@LongLink'), 'L', Buffer.concat([name, Buffer.alloc(1)])),
  x: (name) => tarMember(Buffer.from('PaxHeader/long'), 'x', paxPathRecord(name.toString('utf8'))),
};

const writtenTar = (longName) => (_dir, files) =>
  gzipSync(
    Buffer.concat([
      ...Object.entries(files).flatMap(([path, bytes]) => {
        const name = Buffer.from(`package/${path}`);
        return [
          ...(name.length > 100 ? longNameHeaders[longName](name) : []),
          ...tarMember(name, '0', Buffer.from(bytes)),
        ];
      }),
      Buffer.alloc(1024),
    ]),
  );

function tarHeaderTypes(tgz) {
  const tar = gunzipSync(tgz);
  const types = [];
  for (let offset = 0; tar.subarray(offset, offset + 512).some(Boolean); ) {
    types.push(tar.toString('latin1', offset + 156, offset + 157));
    const size = Number.parseInt(tar.toString('latin1', offset + 124, offset + 135), 8);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return types;
}

const nativeTargets = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64-gnu',
  'linux-arm64-musl',
  'linux-x64-gnu',
  'linux-x64-musl',
  'win32-arm64-msvc',
  'win32-x64-msvc',
];
const nativeBinary = (target) => `native ${target}`;

function pack(ctx, change = (_files) => {}, encode = hostTar) {
  const input = fixture(ctx, 'inkeep-openknowledge-1.2.3-beta.4.tgz');
  const dir = join(input.subject, '..');
  const version = release.releaseTag.slice(1);
  const chunks = [];
  const files = {
    'package.json': JSON.stringify({ ...cliManifest, version }),
    'release.json': JSON.stringify({ version }),
    'dist/THIRD_PARTY_NOTICES.md': readFileSync('THIRD_PARTY_NOTICES.md'),
    ...Object.fromEntries(
      nativeTargets.map((target) => [
        `dist/native/native-config.${target}.node`,
        nativeBinary(target),
      ]),
    ),
    'dist/public/index.html': 'web',
    'dist/cli.mjs': 'bin',
    'project/openknowledge.mjs': 'project',
  };
  change(files);
  for (const [path, bytes] of Object.entries(files)) {
    const target = join(dir, 'package', path);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, bytes);
    if (path.endsWith('.mjs'))
      chunks.push({
        path,
        sha256: sha256(bytes),
        size: bytes.length,
        packages: [['drizzle-orm', drizzle]],
      });
  }
  const tgz = encode(dir, files);
  writeFileSync(input.subject, tgz);
  return { ...input, sha256: sha256(tgz), chunks };
}

test('CLI binds the archive inventory without attributing individual members to a rendered shell', (ctx) => {
  const input = pack(ctx);
  input.chunks[0].packages.push(['just-bash', shellVersion]);
  const bom = JSON.parse(generateSbom(input));
  const shell = bom.components.find((c) => c.name === 'just-bash');
  expect(fields(shell)).toMatchObject({
    evidence: 'inlined-js',
    entries: 'dist',
    'embedded.json.sha256': sha256(readFileSync(embeddedPath)),
  });
  const purls = bom.components.map((c) => c.purl);
  expect(purls).toContain(`pkg:npm/undici@${outerUndiciVersion}`);
  expect(purls).not.toContain('pkg:npm/undici@7.29.1');
  expect(purls).not.toContain('pkg:npm/papaparse@5.6.0');
  expect(purls).not.toContain('pkg:npm/yaml@2.9.0');
  expect(bom.components.some((c) => fields(c)['archive.members'])).toBe(false);
  shell.properties.find((p) => p.name === 'embedded.json.sha256').value = sha256('different');
  rejectDamaged(input, bom, /just-bash/);
});

test('matches both packed entries to replayed chunks and separates exact required and optional native externals', (ctx) => {
  const input = pack(ctx);
  const { components } = JSON.parse(generateSbom(input));
  const byName = (name) => components.find((c) => c.name === name);
  expect(fields(byName('drizzle-orm')).evidence).toBe('inlined-js');
  expect(fields(byName('drizzle-orm')).entries).toBe('dist,project');
  const externals = components.filter((c) => fields(c).evidence === 'declared-native-external');
  expect(externals.map((c) => [c.name, c.version, c.scope]).sort()).toEqual(
    [
      ...Object.entries(cliManifest.dependencies).map(([name, v]) => [name, v, 'required']),
      ...Object.entries(cliManifest.optionalDependencies).map(([name, v]) => [name, v, 'optional']),
    ].sort(),
  );
  expect(components.some((c) => c.name === 'electron')).toBe(false);
  const addon = fields(byName('@inkeep/openknowledge-native-config'));
  for (const target of nativeTargets)
    expect
      .soft(addon[`native-config.${target}.node.sha256`], target)
      .toBe(sha256(nativeBinary(target)));
  expect(() => generateSbom({ ...input, chunks: input.chunks.slice(1) })).toThrow(/chunk/);
  input.chunks[0].sha256 = '0'.repeat(64);
  expect(() => generateSbom(input)).toThrow(/chunk/);
});

test('validates the release schema, unique references, release binding and strict byte ceiling', (ctx) => {
  const input = fixture(ctx, 'OpenKnowledge-Setup-x64.exe');
  const bytes = generateSbom(input);
  const bom = JSON.parse(bytes);
  const max = 16 * 1024 * 1024;
  expect(validateSbom(bytes.padEnd(max - 1), input)).toEqual(bom);
  for (const key of ['serialNumber', 'bomFormat', 'specVersion']) {
    const broken = { ...bom };
    delete broken[key];
    expect(() => validateSbom(JSON.stringify(broken), input)).toThrow(key);
  }
  for (const change of [
    { serialNumber: 'urn:uuid:123' },
    { specVersion: '1.5' },
    { bomFormat: 'SPDX' },
    { components: [] },
    { components: [bom.components[0], bom.components[0]] },
    { spdxVersion: 'SPDX-2.3' },
  ]) {
    expect(() => validateSbom(JSON.stringify({ ...bom, ...change }), input)).toThrow();
  }
  expect(() => validateSbom(bytes.padEnd(max), input)).toThrow(/16 MiB/);
  expect(() => validateSbom(bytes.padEnd(max + 1), input)).toThrow(/16 MiB/);
  const recorded = structuredClone(bom);
  recorded.metadata.properties.find((p) => p.name === 'sourceCommit').value = 'f'.repeat(40);
  expect(() => validateSbom(JSON.stringify(recorded), input)).toThrow(/sourceCommit/);
});

test('generate, check and verify refuse a source commit the checkout is not at', (ctx) => {
  const input = fixture(ctx, 'OpenKnowledge-Beta-Setup-x64.exe');
  const sidecar = generateSbom(input);
  const elsewhere = { ...input, sourceCommit: head.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')) };
  const refusal = new RegExp(`sourceCommit ${elsewhere.sourceCommit}.*release checkout`);
  expect(() => generateSbom(elsewhere)).toThrow(refusal);
  expect(() => validateSbom(sidecar, elsewhere)).toThrow(refusal);
  expect(() =>
    matchVerifiedStatements(elsewhere, [verified(input, JSON.parse(sidecar))], sidecar),
  ).toThrow(refusal);
});

test('the source-commit check reads the checkout even when the environment names another repository', (ctx) => {
  const elsewhere = mkdtempSync(join(tmpdir(), 'release-sbom-elsewhere-'));
  ctx.onTestFinished(() => rmSync(elsewhere, { recursive: true, force: true }));
  const env = { ...gitCleanEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Release', '-c', 'user.email=release@example.com', ...args],
      { cwd: elsewhere, env, encoding: 'utf8', stdio: 'pipe' },
    );
  git('init', '--quiet');
  git('commit', '--quiet', '--allow-empty', '--message', 'elsewhere');
  const input = fixture(ctx, 'OpenKnowledge-Beta-Setup-x64.exe');
  ctx.onTestFinished(() => vi.unstubAllEnvs());
  vi.stubEnv('GIT_DIR', join(elsewhere, '.git'));
  const bom = JSON.parse(generateSbom(input));
  expect(bom.metadata.properties.find((p) => p.name === 'sourceCommit').value).toBe(head);
});

function verified(input, predicate) {
  return {
    verificationResult: {
      statement: {
        _type: 'https://in-toto.io/Statement/v1',
        predicateType: 'https://cyclonedx.org/bom',
        subject: [{ name: fields(predicate.metadata).filename, digest: { sha256: input.sha256 } }],
        predicate,
      },
    },
  };
}

test('matches Desktop statements by subject and release and refuses absent, conflicting or altered bills', (ctx) => {
  const input = fixture(ctx, 'OpenKnowledge-Beta-Setup-x64.exe');
  const sidecar = generateSbom(input);
  const bom = JSON.parse(sidecar);
  const good = verified(input, bom);
  const changed = structuredClone(bom);
  changed.metadata.properties.reverse();
  expect(matchVerifiedStatements(input, [good, good], sidecar)).toEqual(bom);
  expect(() => matchVerifiedStatements(input, [], sidecar)).toThrow(/match/);
  expect(() => matchVerifiedStatements(input, [good])).toThrow(/sidecar/);
  expect(() => matchVerifiedStatements(input, [good], JSON.stringify(changed))).toThrow(/sidecar/);
  expect(() => matchVerifiedStatements(input, [good, verified(input, changed)], sidecar)).toThrow(
    /conflict/i,
  );
  for (const field of ['sourceCommit', 'workflowRevision', 'runId', 'channel', 'arch']) {
    const wrong = structuredClone(good);
    wrong.verificationResult.statement.predicate.metadata.properties.find(
      (p) => p.name === field,
    ).value = 'other';
    expect(() => matchVerifiedStatements(input, [wrong], sidecar)).toThrow(field);
  }
  for (const wrong of [
    { predicateType: 'https://spdx.dev/Document' },
    { subject: [{ name: 'unrelated.exe', digest: { sha256: input.sha256 } }] },
    { subject: [{ name: fields(bom.metadata).filename, digest: { sha256: '0'.repeat(64) } }] },
  ]) {
    const statement = { ...good.verificationResult.statement, ...wrong };
    expect(() =>
      matchVerifiedStatements(input, [{ verificationResult: { statement } }], sidecar),
    ).toThrow(/match/);
  }
});

test('extracts CLI evidence for the registry basename only and compares a supplied copy by value', (ctx) => {
  const input = pack(ctx);
  const bom = JSON.parse(generateSbom(input));
  const result = verified(input, bom);
  expect(matchVerifiedStatements(input, [result])).toEqual(bom);
  expect(matchVerifiedStatements(input, [result], JSON.stringify(bom, null, 2))).toEqual(bom);
  result.verificationResult.statement.subject[0].name = 'inkeep-openknowledge-1.2.3-beta.4.tgz';
  expect(() => matchVerifiedStatements(input, [result])).toThrow(/match/);
});

test('the command writes only JSON and the validator refuses a changed local file', (ctx) => {
  const input = fixture(ctx, 'OpenKnowledge-arm64.deb');
  const script = join(import.meta.dirname, 'release-sbom.mjs');
  const args = [
    '--subject',
    input.subject,
    '--release-tag',
    input.releaseTag,
    '--source-commit',
    input.sourceCommit,
    '--workflow-revision',
    input.workflowRevision,
    '--run-id',
    input.runId,
    '--run-attempt',
    input.runAttempt,
    '--sha256',
    input.sha256,
  ];
  const run = (...command) =>
    execFileSync(process.execPath, [script, ...command, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const result = run('generate');
  expect(result).toContain('"CycloneDX"');
  const sidecar = `${input.subject}.cdx.json`;
  writeFileSync(sidecar, result);
  expect(JSON.parse(run('check', '--sidecar', sidecar)).components).toBeGreaterThan(0);
  writeFileSync(input.subject, 'replaced');
  expect(() => run('check', '--sidecar', sidecar)).toThrow(/SHA-256/);
});

test('refuses mismatched replay versions even if the chunk hashes agree', (ctx) => {
  const input = pack(ctx);
  input.chunks[0].packages = [['drizzle-orm', '0.0.0']];
  expect(() => generateSbom(input)).toThrow(/outside the lock/);
});

test('requires sized and identified chunk records from the CLI build', (ctx) => {
  const input = pack(ctx);
  for (const change of [
    { size: -1 },
    { packages: [['drizzle-orm']] },
    { path: 'elsewhere' },
    { sha256: 'not-a-digest' },
  ]) {
    const chunks = structuredClone(input.chunks);
    Object.assign(chunks[0], change);
    expect(() => generateSbom({ ...input, chunks })).toThrow(/\[0\]/);
  }
});

test('rejects unknown keys in release coordinates, chunk records and nested bill evidence', (ctx) => {
  const input = pack(ctx);
  const bom = JSON.parse(generateSbom(input));
  bom.metadata.component.hashes[0].extra = true;
  expect(() => validateSbom(JSON.stringify(bom), input)).toThrow(/extra/);
  input.chunks[0].extra = true;
  expect(() => generateSbom(input)).toThrow(/extra/);
  const desktop = fixture(ctx, 'OpenKnowledge-arm64.dmg');
  expect(() => releaseIdentity({ ...desktop, extra: true })).toThrow(/extra/);
});

test('encodes Cargo build metadata in PURLs and refuses a literal plus even with a matching reference', (ctx) => {
  const input = fixture(ctx, 'OpenKnowledge-arm64.dmg');
  const bom = JSON.parse(generateSbom(input));
  const crate = bom.components.find((c) => c.name === 'toml_edit');
  expect(tomlEditVersion).toContain('+');
  const purl = `pkg:cargo/toml_edit@${tomlEditVersion.replace('+', '%2B')}`;
  expect.soft(crate).toMatchObject({ version: tomlEditVersion, purl, 'bom-ref': purl });
  crate.purl = `pkg:cargo/toml_edit@${tomlEditVersion}`;
  crate['bom-ref'] = crate.purl;
  expect(() => validateSbom(JSON.stringify(bom), input)).toThrow(/purl/i);
});

test('refuses a missing, empty or stray native binary in the final CLI pack', (ctx) => {
  const target = 'dist/native/native-config.linux-arm64-musl.node';
  const missing = pack(ctx, (files) => {
    delete files[target];
  });
  const empty = pack(ctx, (files) => {
    files[target] = '';
  });
  const stray = pack(ctx, (files) => {
    files['dist/native/unknown.node'] = 'native';
  });
  for (const input of [missing, empty, stray])
    expect.soft(() => generateSbom(input)).toThrow(/native/i);
});

test('rejects a 2 and 8 byte archive replayed as 3 and 7 even when concatenated bytes match', (ctx) => {
  const input = pack(ctx, (files) => {
    files['dist/cli.mjs'] = 'bi';
    files['project/openknowledge.mjs'] = 'nproject';
  });
  expect(input.chunks.map(({ size }) => size)).toEqual([2, 8]);
  const replay = input.chunks.map((chunk, i) => {
    const bytes = ['bin', 'project'][i];
    return { ...chunk, size: bytes.length, sha256: sha256(bytes) };
  });
  expect(() => generateSbom({ ...input, chunks: replay })).toThrow(/chunk size/);
});

test('requires module attribution for dist and project separately while allowing workspace-only chunks', (ctx) => {
  const input = pack(ctx, (files) => {
    files['dist/local.mjs'] = 'local';
  });
  input.chunks.find((chunk) => chunk.path === 'dist/local.mjs').packages = [];
  expect(fields(JSON.parse(generateSbom(input)).metadata).verifiedChunks).toBe('3');
  for (const entry of ['dist', 'project']) {
    const chunks = structuredClone(input.chunks);
    for (const chunk of chunks) if (chunk.path.startsWith(`${entry}/`)) chunk.packages = [];
    expect
      .soft(() => generateSbom({ ...input, chunks }))
      .toThrow(`No module evidence for ${entry}`);
  }
});

test('captures the packages rendered by each real tsdown build', ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'bundle-replay-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cli = join(root, 'packages/cli');
  const modules = join(cli, 'node_modules');
  mkdirSync(modules, { recursive: true });
  symlinkSync(
    join(process.cwd(), 'packages/cli/node_modules/tsdown'),
    join(modules, 'tsdown'),
    'junction',
  );
  writeFileSync(join(cli, 'package.json'), '{"type":"module"}');
  for (const [entry, name] of [
    ['cli', 'bin-only'],
    ['openknowledge', '@example/project-only'],
  ]) {
    const dir = join(modules, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name, version: '1.2.3', main: 'index.js' }),
    );
    writeFileSync(join(dir, 'index.js'), `export const value = '${entry}';`);
    writeFileSync(join(cli, `${entry}.js`), `export { value } from '${name}';`);
  }
  writeFileSync(
    join(cli, 'tsdown.config.ts'),
    "export default [{ entry: ['cli.js'], dts: false }];",
  );
  writeFileSync(
    join(cli, 'tsdown.brain.ts'),
    "export default { entry: ['openknowledge.js'], outDir: 'project', dts: false };",
  );
  const env = { HOME: root, TMPDIR: root, PATH: process.env.PATH };
  for (const args of [[], ['--config', 'tsdown.brain.ts']])
    execFileSync(process.execPath, [join(modules, 'tsdown/dist/run.mjs'), ...args], {
      cwd: cli,
      env,
    });
  const output = join(root, 'chunks.json');
  execFileSync(
    process.execPath,
    [join(import.meta.dirname, 'capture-release-bundle.mjs'), output],
    { cwd: root, env },
  );
  const written = (path) => readFileSync(join(cli, path));
  expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual([
    {
      path: 'dist/cli.mjs',
      size: written('dist/cli.mjs').length,
      sha256: sha256(written('dist/cli.mjs')),
      packages: [['bin-only', '1.2.3']],
    },
    {
      path: 'project/openknowledge.mjs',
      size: written('project/openknowledge.mjs').length,
      sha256: sha256(written('project/openknowledge.mjs')),
      packages: [['@example/project-only', '1.2.3']],
    },
  ]);
});

test('marks family-wide keyring stores optional on a macOS ARM64 bill', (ctx) => {
  const { components } = JSON.parse(generateSbom(fixture(ctx, 'OpenKnowledge-arm64.dmg')));
  for (const name of [
    'windows-native-keyring-store',
    'linux-keyutils-keyring-store',
    'dbus-secret-service-keyring-store',
  ]) {
    const store = components.find((component) => component.name === name);
    expect(store.properties).toContainEqual({ name: 'evidence', value: 'keyring-snapshot' });
    expect.soft(store.scope).toBe('optional');
  }
  const runtime = components.find((component) => component.name === 'toml_edit');
  expect(runtime.properties).toContainEqual({ name: 'evidence', value: 'native-config-runtime' });
  expect(runtime.scope).not.toBe('optional');
});

test('keeps matching Linux musl packages optional when the lock omits libc', (ctx) => {
  const synthetic = structuredClone(lock);
  const keyring = synthetic.importers['packages/desktop'].dependencies['@napi-rs/keyring'];
  const native = synthetic.snapshots[`@napi-rs/keyring@${keyring.version}`].optionalDependencies;
  for (const name of ['fixture-linux-x64-gnu', 'fixture-linux-x64-musl']) {
    native[name] = '1.0.0';
    synthetic.packages[`${name}@1.0.0`] = { os: ['linux'], cpu: ['x64'] };
    synthetic.snapshots[`${name}@1.0.0`] = { optional: true };
  }
  const identity = releaseIdentity(fixture(ctx, 'OpenKnowledge-amd64.deb'));
  const components = releaseInventory(process.cwd(), identity, {
    lockBytes: Buffer.from(JSON.stringify(synthetic)),
    modified: patchedShell(process.cwd(), head),
  });
  const scopes = new Map(components.map((c) => [c.name, c.scope ?? 'required']));
  expect(scopes.get('fixture-linux-x64-gnu')).toBe('required');
  expect(scopes.get('fixture-linux-x64-musl')).toBe('optional');
});

test('requires the platform packages an installer ships and keeps other targets optional', (ctx) => {
  const scopes = (name) =>
    new Map(
      JSON.parse(generateSbom(fixture(ctx, name)))
        .components.filter((c) => c.purl.startsWith('pkg:npm/'))
        .map((c) => [c.name, c.scope ?? 'required']),
    );
  const expected = {
    'OpenKnowledge-arm64.dmg': {
      '@napi-rs/keyring-darwin-arm64': 'required',
      '@parcel/watcher-darwin-arm64': 'required',
      '@napi-rs/keyring-darwin-x64': 'optional',
      '@napi-rs/keyring-win32-x64-msvc': 'optional',
      '@parcel/watcher-linux-arm64-glibc': 'optional',
    },
    'OpenKnowledge-Setup-x64.exe': {
      '@napi-rs/keyring-win32-x64-msvc': 'required',
      '@napi-rs/keyring-win32-arm64-msvc': 'required',
      '@parcel/watcher-win32-x64': 'required',
      '@napi-rs/keyring-win32-ia32-msvc': 'optional',
      '@parcel/watcher-win32-arm64': 'optional',
      '@napi-rs/keyring-darwin-arm64': 'optional',
    },
    'OpenKnowledge-Setup-arm64.exe': {
      '@napi-rs/keyring-win32-x64-msvc': 'required',
      '@napi-rs/keyring-win32-arm64-msvc': 'required',
      '@parcel/watcher-win32-x64': 'required',
      '@napi-rs/keyring-win32-ia32-msvc': 'optional',
      '@parcel/watcher-win32-arm64': 'optional',
    },
    'OpenKnowledge-amd64.deb': {
      '@napi-rs/keyring-linux-x64-gnu': 'required',
      '@napi-rs/keyring-linux-arm64-gnu': 'required',
      '@parcel/watcher-linux-x64-glibc': 'required',
      '@napi-rs/keyring-linux-x64-musl': 'optional',
      '@parcel/watcher-linux-x64-musl': 'optional',
      '@parcel/watcher-linux-arm64-glibc': 'optional',
      '@napi-rs/keyring-darwin-arm64': 'optional',
    },
    'OpenKnowledge-arm64.deb': {
      '@napi-rs/keyring-linux-arm64-gnu': 'required',
      '@napi-rs/keyring-linux-x64-gnu': 'required',
      '@parcel/watcher-linux-arm64-glibc': 'required',
      '@parcel/watcher-linux-x64-glibc': 'optional',
    },
  };
  for (const [installer, packages] of Object.entries(expected)) {
    const bill = scopes(installer);
    for (const [name, scope] of Object.entries(packages)) {
      expect.soft(bill.get(name), `${installer} ${name}`).toBe(scope);
    }
  }
});

function rejectDamaged(input, bom, reason) {
  const bytes = JSON.stringify(bom);
  const statements = [verified(input, bom)];
  expect.soft(() => validateSbom(bytes, input)).toThrow(reason);
  expect.soft(() => matchVerifiedStatements(input, statements, bytes)).toThrow(reason);
  if (releaseIdentity(input).productFamily === 'cli')
    expect.soft(() => matchVerifiedStatements(input, statements)).toThrow(reason);
}

test('both verifiers require coverage, lock and notices digests, positive counts and exact native hashes', (ctx) => {
  const input = pack(ctx);
  const original = JSON.parse(generateSbom(input));
  for (const name of [
    'coverage',
    'pnpm-lock.sha256',
    'notices.sha256',
    'packedFiles',
    'verifiedChunks',
  ]) {
    const bom = structuredClone(original);
    const item = bom.metadata.properties.find((p) => p.name === name);
    expect(item).toBeDefined();
    if (name === 'packedFiles' || name === 'verifiedChunks') item.value = '0';
    else bom.metadata.properties = bom.metadata.properties.filter((p) => p !== item);
    rejectDamaged(input, bom, name);
  }
  for (const fault of ['missing', 'unexpected', 'changed']) {
    const bom = structuredClone(original);
    const addon = bom.components.find((c) => c.name === '@inkeep/openknowledge-native-config');
    const hashes = addon.properties.filter((p) => p.name.endsWith('.node.sha256'));
    expect(hashes).toHaveLength(8);
    if (fault === 'missing') addon.properties = addon.properties.filter((p) => p !== hashes[0]);
    if (fault === 'unexpected')
      addon.properties.push({ name: 'other.node.sha256', value: sha256('native') });
    if (fault === 'changed') hashes[0].value = sha256('wrong');
    rejectDamaged(input, bom, /native/);
  }
});

test('both verifiers require component evidence and a PURL matching the name and version', (ctx) => {
  const input = fixture(ctx, 'OpenKnowledge-arm64.dmg');
  const original = JSON.parse(generateSbom(input));
  for (const field of ['version', 'name', 'evidence']) {
    const bom = structuredClone(original);
    const component = bom.components.find((c) => c.name === 'drizzle-orm');
    if (field === 'evidence') component.properties = [{ name: 'other', value: 'unrelated' }];
    else component[field] = 'mismatch';
    rejectDamaged(input, bom, field === 'evidence' ? /evidence/ : /purl/i);
  }
});

test('both verifiers bind just-bash to its archive, upstream commit, ordered patches and embedded parser', (ctx) => {
  const input = fixture(ctx, 'OpenKnowledge-arm64.dmg');
  const original = JSON.parse(generateSbom(input));
  for (const change of [
    (shell) => {
      delete shell.hashes;
    },
    (shell) => {
      delete shell.pedigree;
    },
    (shell) => {
      shell.pedigree.ancestors[0].pedigree.commits[0].uid = '0'.repeat(40);
    },
    (shell) => {
      shell.pedigree.patches.pop();
    },
    (shell) => {
      shell.pedigree.patches.reverse();
    },
    (shell) => {
      shell.properties = shell.properties.filter((p) => p.name !== 'patch.0001.sha256');
    },
    (shell) => {
      shell.properties.find((p) => p.name === 'patch.0002.ordinal').value = '1';
    },
    (_shell, parser) => {
      parser.properties = parser.properties.filter((p) => p.name !== 'embeddedBy');
    },
  ]) {
    const bom = structuredClone(original);
    const shell = bom.components.find((c) => c.name === 'just-bash');
    const parser = bom.components.find((c) => fields(c).embeddedBy === shell['bom-ref']);
    expect(parser.name).toBe('fast-xml-parser');
    change(shell, parser);
    rejectDamaged(input, bom, /just-bash/);
  }
  original.components = original.components.filter((c) => c.name !== 'just-bash');
  rejectDamaged(input, original, /just-bash/);
});

test('both verifiers refuse a bill that drops shipped components or lists ones the release does not derive', (ctx) => {
  const desktop = fixture(ctx, 'OpenKnowledge-arm64.dmg');
  const desktopBill = JSON.parse(generateSbom(desktop));
  const cli = pack(ctx);
  const cliBill = JSON.parse(generateSbom(cli));
  for (const [input, original, name] of [
    [desktop, desktopBill, 'electron'],
    [desktop, desktopBill, 'electron-updater'],
    [cli, cliBill, 'better-sqlite3'],
  ]) {
    const bom = structuredClone(original);
    expect(bom.components.some((c) => c.name === name)).toBe(true);
    bom.components = bom.components.filter((c) => c.name !== name);
    rejectDamaged(input, bom, /inventory/);
  }
  const stray = 'pkg:npm/left-pad@1.3.0';
  for (const [input, original] of [
    [desktop, desktopBill],
    [cli, cliBill],
  ]) {
    const bom = structuredClone(original);
    bom.components.push({
      type: 'library',
      name: 'left-pad',
      version: '1.3.0',
      purl: stray,
      'bom-ref': stray,
      properties: [{ name: 'evidence', value: 'production-lock' }],
    });
    rejectDamaged(input, bom, /inventory/);
  }
});

test('both verifiers refuse a bill that keeps every component but marks a shipped one optional', (ctx) => {
  for (const [input, name] of [
    [fixture(ctx, 'OpenKnowledge-arm64.dmg'), '@napi-rs/keyring-darwin-arm64'],
    [pack(ctx), 'better-sqlite3'],
  ]) {
    const bom = JSON.parse(generateSbom(input));
    const component = bom.components.find((c) => c.name === name);
    expect(component.scope ?? 'required').toBe('required');
    component.scope = 'optional';
    rejectDamaged(input, bom, /inventory/);
  }
});

test('both verifiers refuse inlined CLI attribution to an entry the package does not ship', (ctx) => {
  const input = pack(ctx);
  const bom = JSON.parse(generateSbom(input));
  const entries = bom.components
    .find((c) => c.name === 'drizzle-orm')
    .properties.find((p) => p.name === 'entries');
  expect(entries.value).toBe('dist,project');
  entries.value = 'dist,project,renderer';
  rejectDamaged(input, bom, /renderer/);
});

test('check and verify bind the packed CLI manifest to the release tag', (ctx) => {
  const bom = JSON.parse(generateSbom(pack(ctx)));
  for (const change of [
    (files) => {
      files['package.json'] = JSON.stringify({
        ...JSON.parse(files['package.json']),
        version: '1.2.3',
      });
    },
    (files) => {
      files['release.json'] = JSON.stringify({ version: '1.2.3' });
    },
  ]) {
    rejectDamaged(pack(ctx, change), bom, /packed/i);
  }
});

test.for([
  { form: 'a GNU long-name header', type: 'L' },
  { form: 'a PAX path record', type: 'x' },
])(
  'matches a packed chunk whose name exceeds the tar header field through $form',
  ({ type }, ctx) => {
    const path = `dist/${'chunk'.repeat(22)}.mjs`;
    const input = pack(
      ctx,
      (files) => {
        files[path] = 'long-path';
      },
      writtenTar(type),
    );
    expect(tarHeaderTypes(readFileSync(input.subject)).filter((t) => t !== '0')).toEqual([type]);
    expect(fields(JSON.parse(generateSbom(input)).metadata).verifiedChunks).toBe('3');
    input.chunks.find((chunk) => chunk.path === path).path = 'dist/short.mjs';
    expect(() => generateSbom(input)).toThrow(/chunk inventory/);
  },
);
