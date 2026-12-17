import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, posix } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { nativeRuntimeCrates } from '../../scripts/generate-third-party-notices.mjs';
import { gitCleanEnv } from '../../scripts/git-clean-env.mjs';
import { expectedBinaries, NATIVE_CONFIG_DIR, PLATFORMS } from './assert-native-set.mjs';
import { archive, checkShellLock, npm, patchedShell, sha256 } from './release-archive.mjs';

const property = (name, value) => ({ name, value });
const cliEntries = ['dist', 'project'];
export const cargo = (name, version) => `pkg:cargo/${name}@${encodeURIComponent(version)}`;

function packageComponent(name, version, evidence) {
  const purl = npm(name, version);
  return {
    type: 'library',
    name,
    version,
    purl,
    'bom-ref': purl,
    properties: [property('evidence', evidence)],
  };
}

const allows = (selector, value) => !selector || selector.includes(value);

const buildHosts = {
  macos: () => ({ os: 'darwin', cpu: 'arm64' }),
  windows: () => ({ os: 'win32', cpu: 'x64' }),
  linux: (arch) => ({ os: 'linux', cpu: arch, libc: 'glibc' }),
};

const libcOf = (name, record) => record.libc ?? (name.endsWith('-musl') ? ['musl'] : undefined);

function installerShips(builder, { platform, arch }) {
  const host = buildHosts[platform](arch);
  const block = { macos: 'mac', windows: 'win', linux: 'linux' }[platform];
  const copied = new Set(
    builder[block].extraResources.flatMap(({ from }) =>
      from.startsWith('../../node_modules/') ? [from.slice('../../node_modules/'.length)] : [],
    ),
  );
  return (name, record) =>
    copied.has(name) ||
    (allows(record.os, host.os) &&
      allows(record.cpu, host.cpu) &&
      (!host.libc || allows(libcOf(name, record), host.libc)));
}

function shippingClosure(root, lock, identity) {
  const components = new Map();
  const seen = new Set();
  const pending = [];
  const cli = identity.productFamily === 'cli';
  let shipsOnInstaller = () => false;
  const workspace = (path, expected) => {
    const manifest = JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf8'));
    const importer = lock.importers[path];
    assert(importer && manifest.name === expected, `Unresolved shipping workspace: ${path}`);
    if (seen.has(path)) return;
    seen.add(path);
    const version = manifest.version === '0.0.0-unknown' ? identity.version : manifest.version;
    const component = packageComponent(manifest.name, version, 'workspace');
    components.set(component.purl, component);
    const add = (name, field, imports) => {
      const entry = importer[field]?.[name];
      assert(entry && manifest[field]?.[name], `Missing shipping input ${path} ${name}`);
      if (entry.version.startsWith('link:')) {
        const target = posix.join(path, entry.version.slice(5));
        assert(/^packages\/[\w-]+$/.test(target), 'Unexpected workspace link');
        workspace(target, name);
      } else {
        pending.push([name, entry.version, imports]);
      }
    };
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const name of Object.keys(manifest[field] ?? {})) add(name, field);
    }
    if (path === 'packages/cli') {
      for (const [name, range] of Object.entries(manifest.devDependencies)) {
        if (range.startsWith('workspace:')) add(name, 'devDependencies');
      }
      for (const name of manifest.bundledBuildInputs) add(name, 'devDependencies');
    }
    if (path === 'packages/desktop') {
      add('@slidev/parser', 'devDependencies', ['@antfu/utils', 'yaml']);
      const builder = parseYaml(readFileSync(join(root, path, 'electron-builder.yml'), 'utf8'));
      const { electronVersion } = builder;
      shipsOnInstaller = installerShips(builder, identity);
      assert.equal(electronVersion, importer.devDependencies.electron.version.split('(')[0]);
      const electron = packageComponent('electron', electronVersion, 'desktop-runtime');
      components.set(electron.purl, electron);
    }
  };
  if (cli) workspace('packages/cli', '@inkeep/openknowledge');
  else workspace('packages/desktop', '@inkeep/open-knowledge-desktop');
  for (const [dependency, resolution, imports] of pending) {
    if (dependency.startsWith('@types/')) continue;
    const id = Object.hasOwn(lock.snapshots, `${dependency}@${resolution}`)
      ? `${dependency}@${resolution}`
      : resolution;
    if (seen.has(id)) continue;
    seen.add(id);
    const snapshot = lock.snapshots[id];
    const key = id.split('(')[0];
    const record = lock.packages[key];
    assert(snapshot && record, `Missing lock snapshot: ${id}`);
    const name = key.slice(0, key.lastIndexOf('@'));
    const version = record.version ?? key.slice(key.lastIndexOf('@') + 1);
    const component = packageComponent(name, version, 'production-lock');
    if ((record.os || record.cpu) && !shipsOnInstaller(name, record)) component.scope = 'optional';
    components.set(component.purl, component);
    const dependencies = { ...snapshot.dependencies, ...snapshot.optionalDependencies };
    const followed = imports ?? Object.keys(dependencies);
    for (const name of followed)
      assert(dependencies[name], `Missing bundled import ${name} of ${id}`);
    pending.push(...followed.map((name) => [name, dependencies[name]]));
  }
  return components;
}

function rustInventory(root, components, platform) {
  function add(crates, evidence, scope) {
    assert(crates.length > 0, `Empty Rust inventory for ${evidence}`);
    for (const { name, version } of crates) {
      const purl = cargo(name, version);
      const crate = components.get(purl) ?? {
        type: 'library',
        name,
        version,
        purl,
        'bom-ref': purl,
        properties: [],
      };
      if (!components.has(purl) && scope) crate.scope = scope;
      crate.properties.push(property('evidence', evidence));
      components.set(purl, crate);
    }
  }
  add(
    nativeRuntimeCrates(join(root, 'packages/native-config/Cargo.lock')),
    'native-config-runtime',
  );
  const keyring = JSON.parse(readFileSync(join(root, 'packages/cli/package.json'), 'utf8'))
    .dependencies['@napi-rs/keyring'];
  assert(components.has(npm('@napi-rs/keyring', keyring)), 'Missing keyring dependency');
  const snapshot = JSON.parse(
    readFileSync(join(root, `scripts/notices-data/napi-rs-keyring-${keyring}.json`), 'utf8'),
  );
  assert.equal(snapshot.package, '@napi-rs/keyring');
  assert.equal(snapshot.version, keyring);
  add(snapshot.crates, 'keyring-snapshot', platform === 'any' ? undefined : 'optional');
}

export function releaseProfile(root, identity, subject) {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    env: gitCleanEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 60000,
  }).trim();
  assert.equal(
    head,
    identity.sourceCommit,
    `The checkout is at ${head}, not sourceCommit ${identity.sourceCommit}. Run from the release checkout.`,
  );
  const bytes = readFileSync(join(root, 'pnpm-lock.yaml'));
  const cli = identity.productFamily === 'cli' ? cliEvidence(root, identity, subject) : undefined;
  const metadata = {
    coverage: cli
      ? 'production lock, packed files and matched CLI chunks; just-bash archive provenance only; inner members and web assets not traced'
      : 'production lock, shipping workspaces and just-bash Node members; installer contents not traced',
    'pnpm-lock.sha256': sha256(bytes),
  };
  if (cli) {
    metadata['notices.sha256'] = cli.notices;
    metadata.packedFiles = String(cli.packed.files.size);
    metadata.verifiedChunks = String(cli.scripts.length);
  }
  return { lockBytes: bytes, modified: patchedShell(root, identity.sourceCommit), metadata, cli };
}

export function releaseInventory(root, identity, { lockBytes, modified, cli }, observed) {
  const lock = parseYaml(lockBytes.toString('utf8'));
  checkShellLock(lock, modified);
  const components = shippingClosure(root, lock, identity);
  rustInventory(root, components, identity.platform);
  if (cli) packedCli(components, cli, observed, lock);
  const shell = components.get(npm('just-bash', modified.version));
  shell['bom-ref'] = `${shell.purl}#sha256-${modified.hash}`;
  shell.hashes = [{ alg: 'SHA-256', content: modified.hash }];
  shell.pedigree = modified.pedigree;
  shell.properties.push(
    ...modified.properties,
    property('embedded.json.sha256', modified.inventoryHash),
  );
  const parser = components.get(npm('fast-xml-parser', modified.parser));
  parser.properties.push(property('embeddedBy', shell['bom-ref']), modified.parserEvidence);
  if (!cli) {
    for (const { name, version, purl, members } of modified.contributors) {
      const paths = members.filter((m) => m.family === 'node').map((m) => m.path);
      if (!paths.length) continue;
      const component =
        components.get(purl) ?? packageComponent(name, version, 'just-bash-archive');
      component.properties.push(
        property('archive.parent', shell['bom-ref']),
        property('archive.members', JSON.stringify(paths)),
      );
      components.set(purl, component);
    }
  }
  return [...components.values()].sort((a, b) =>
    Buffer.compare(Buffer.from(a['bom-ref']), Buffer.from(b['bom-ref'])),
  );
}

function cliNativeBinaries(root) {
  const manifest = join(root, NATIVE_CONFIG_DIR, 'package.json');
  const { napi } = JSON.parse(readFileSync(manifest, 'utf8'));
  const { parseTriple } = createRequire(manifest)('@napi-rs/cli');
  return expectedBinaries({
    napi,
    parseTriple,
    mode: 'platforms',
    platforms: Object.keys(PLATFORMS),
  });
}

function cliEvidence(root, identity, bytes) {
  const packed = archive(bytes);
  const scripts = [...packed.files].filter((file) =>
    /^package\/(dist|project)\/[^/]+\.mjs$/.test(file),
  );
  assert(
    scripts.includes('package/dist/cli.mjs') &&
      scripts.includes('package/project/openknowledge.mjs'),
    'Missing CLI entry',
  );
  const native = cliNativeBinaries(root);
  assert.deepEqual(
    [...packed.files].filter((path) => path.endsWith('.node')).sort(),
    native.map((name) => `package/dist/native/${name}`),
    'Packed native binaries differ from declared targets',
  );
  const nativeHashes = native.map((name) => {
    const binary = packed.read(`package/dist/native/${name}`);
    assert(binary.length > 0, `Empty native binary: ${name}`);
    return property(`${name}.sha256`, sha256(binary));
  });
  assert(packed.files.has('package/dist/public/index.html'), 'Missing app assets');
  const notices = sha256(packed.read('package/dist/THIRD_PARTY_NOTICES.md'));
  assert.equal(
    notices,
    sha256(readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'))),
    'Packed notices mismatch',
  );
  const manifest = JSON.parse(packed.read('package/package.json'));
  assert.equal(manifest.name, '@inkeep/openknowledge');
  assert.equal(manifest.version, identity.version, 'Wrong packed version');
  assert.equal(
    JSON.parse(packed.read('package/release.json')).version,
    identity.version,
    'Wrong packed release version',
  );
  const source = JSON.parse(readFileSync(join(root, 'packages/cli/package.json'), 'utf8'));
  assert.deepEqual(manifest.bundledBuildInputs, source.bundledBuildInputs);
  for (const field of ['dependencies', 'optionalDependencies'])
    assert.deepEqual(manifest[field], source[field], `Packed ${field} differ`);
  return { packed, manifest, scripts, nativeHashes, notices };
}

export function chunkAttribution({ packed, scripts }, chunks) {
  const observed = new Map();
  const paths = new Set(chunks.map(({ path }) => `package/${path}`));
  assert.equal(paths.size, chunks.length, 'Duplicate chunk');
  assert.deepEqual([...paths].sort(), scripts.sort(), 'Packed chunk inventory differs from build');
  for (const chunk of chunks) {
    const content = packed.read(`package/${chunk.path}`);
    assert.equal(content.length, chunk.size, `Wrong chunk size for ${chunk.path}`);
    assert.equal(chunk.sha256, sha256(content), `Wrong chunk digest for ${chunk.path}`);
    for (const [name, version] of chunk.packages) {
      const key = npm(name, version);
      const attribution = observed.get(key) ?? { name, version, entries: new Set() };
      attribution.entries.add(chunk.path.split('/')[0]);
      observed.set(key, attribution);
    }
  }
  return observed;
}

export function claimedAttribution(components) {
  return new Map(
    components
      .filter((c) => c.properties.some((p) => p.name === 'evidence' && p.value === 'inlined-js'))
      .map(({ name, version, properties }) => {
        const entries = properties
          .filter((p) => p.name === 'entries')
          .flatMap((p) => p.value.split(','));
        for (const entry of entries)
          assert(cliEntries.includes(entry), `Unknown CLI entry ${entry} for ${name}@${version}`);
        return [npm(name, version), { name, version, entries: new Set(entries) }];
      }),
  );
}

function packedCli(components, { manifest, nativeHashes }, observed, lock) {
  const externalNames = new Set();
  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const [name, version] of Object.entries(manifest[field])) {
      assert.match(version, /^\d+\.\d+\.\d+$/);
      const component = components.get(npm(name, version));
      assert(component, `Missing native external ${name}@${version}`);
      component.scope = field === 'dependencies' ? 'required' : 'optional';
      component.properties = [property('evidence', 'declared-native-external')];
      externalNames.add(name);
    }
  }
  for (const [key, { name, version }] of observed) {
    assert(!externalNames.has(name), `Inlined native external ${name}`);
    if (!components.has(key)) {
      assert(
        Object.hasOwn(lock.packages, `${name}@${version}`),
        `Emitted package outside the lock: ${name}@${version}`,
      );
      components.set(key, packageComponent(name, version, 'emitted-only'));
    }
  }
  for (const entry of cliEntries) {
    assert(
      observed.values().some(({ entries }) => entries.has(entry)),
      `No module evidence for ${entry}`,
    );
  }
  for (const [key, { entries }] of observed) {
    const component = components.get(key);
    const evidence = component.properties.find((p) => p.name === 'evidence');
    if (evidence.value === 'emitted-only')
      component.properties.push(property('closure', 'outside-production-lock'));
    evidence.value = 'inlined-js';
    component.properties.push(property('entries', [...entries].sort().join(',')));
  }
  const addon = [...components.values()].find(
    (c) => c.name === '@inkeep/openknowledge-native-config',
  );
  addon.properties.push(...nativeHashes);
}
