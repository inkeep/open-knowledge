import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/** @param {string | Buffer} bytes */
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/**
 * @param {string} name
 * @param {string} version
 */
export const npm = (name, version) =>
  `pkg:npm/${name.replace(/^@/, '%40')}@${encodeURIComponent(version)}`;

const block = 512;
const utf8 = new TextDecoder('utf-8', { fatal: true });
/**
 * @param {Buffer} header
 * @param {number} offset
 * @param {number} width
 */
function field(header, offset, width) {
  const bytes = header.subarray(offset, offset + width);
  const end = bytes.indexOf(0);
  return utf8.decode(end < 0 ? bytes : bytes.subarray(0, end));
}

/**
 * @param {Buffer} header
 * @param {number} offset
 * @param {number} width
 */
function octal(header, offset, width) {
  const value = field(header, offset, width).trim();
  assert.match(value, /^[0-7]+$/, 'Invalid tar number');
  return Number.parseInt(value, 8);
}

/** @param {Buffer} bytes */
function paxFields(bytes) {
  const fields = new Map();
  for (let start = 0; start < bytes.length; ) {
    const space = bytes.indexOf(32, start);
    assert(space > start, 'Invalid PAX length');
    const length = bytes.toString('latin1', start, space);
    assert.match(length, /^[1-9]\d*$/);
    const end = start + Number(length);
    assert(end > space + 1 && bytes[end - 1] === 10, 'Invalid PAX record');
    const record = bytes.subarray(space + 1, end - 1);
    const split = record.indexOf(61);
    assert(split > 0, 'Missing PAX key');
    const key = utf8.decode(record.subarray(0, split));
    assert(!key.startsWith('GNU.sparse.'), 'Unsupported sparse tar member');
    if (key === 'path' || key === 'size') {
      const value = utf8.decode(record.subarray(split + 1));
      if (key === 'size') assert.match(value, /^\d+$/);
      fields.set(key, value);
    }
    start = end;
  }
  return fields;
}

/** @param {Buffer} bytes */
export function archive(bytes) {
  const tar = gunzipSync(bytes);
  const members = new Map();
  /** @type {Map<string, string>} */
  let extended = new Map();
  let offset = 0;
  while (offset + block <= tar.length) {
    const header = tar.subarray(offset, offset + block);
    if (header.every((byte) => byte === 0)) break;
    assert.equal(field(header, 257, 5), 'ustar', 'Expected ustar header');
    const checksum = header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
    assert.equal(octal(header, 148, 8), checksum, 'Invalid tar checksum');
    const type = field(header, 156, 1);
    const size =
      type !== 'x' && type !== 'L' && extended.has('size')
        ? Number(extended.get('size'))
        : octal(header, 124, 12);
    offset += block;
    assert(size <= tar.length - offset, 'Truncated tar member');
    const content = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / block) * block;
    if (type === 'x') {
      extended = paxFields(content);
      continue;
    }
    if (type === 'L') {
      assert.equal(content.at(-1), 0, 'Unterminated GNU tar name');
      extended.set('path', utf8.decode(content.subarray(0, -1)));
      continue;
    }
    const prefix = field(header, 345, 155);
    const path = extended.get('path') ?? [prefix, field(header, 0, 100)].filter(Boolean).join('/');
    extended.clear();
    if (type === '5') continue;
    assert(type === '0' || type === '', 'Expected a regular tar member');
    assert(
      path.startsWith('package/') &&
        !path.split('/').some((part) => ['', '.', '..'].includes(part)),
      'Invalid tar path',
    );
    assert(!members.has(path), 'Duplicate archive entry');
    members.set(path, content);
  }
  assert(
    extended.size === 0 &&
      tar.length - offset >= 2 * block &&
      tar.subarray(offset).every((byte) => byte === 0),
    'Invalid tar trailer',
  );
  return {
    files: new Set(members.keys()),
    /** @param {string} path */
    read(path) {
      assert(members.has(path), `Missing ${path}`);
      return members.get(path);
    },
  };
}

/** @param {string} path */
function familyOf(path) {
  if (path.startsWith('dist/bin/')) return 'bin';
  if (path === 'dist/bundle/browser.js') return 'browser';
  assert(path.startsWith('dist/bundle/') || path === 'dist/commands/sqlite3/worker.js', path);
  return 'node';
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.string().regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
const member = z.strictObject({
  path: z.string().regex(/^dist\/[\w./-]+\.[cm]?js$/),
  family: z.enum(['node', 'browser', 'bin']),
  sha256: digest,
});
const embeddedInventory = z.strictObject({
  schemaVersion: z.literal(1),
  upstreamCommit: z.string().regex(/^[a-f0-9]{40}$/),
  queueSha256: digest,
  lockSha256: digest,
  archiveSha256: digest,
  tools: z.strictObject({ node: version, pnpm: version, esbuild: version, typescript: version }),
  contributors: z
    .array(
      z.strictObject({
        name: z.string().regex(/^(?:@[\w.-]+\/)?[\w.-]+$/),
        version,
        purl: z.string(),
        integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/),
        members: z.array(z.strictObject({ ...member.shape, bytes: z.int().positive() })).nonempty(),
      }),
    )
    .nonempty(),
  externalImports: z.array(
    z.strictObject({
      ...member.shape,
      imports: z
        .array(z.string().regex(/^(?:node:)?(?:@[\w.-]+\/)?[\w.-]+(?:\/[\w.-]+)*$/))
        .nonempty(),
    }),
  ),
});

/** @param {string[]} keys */
function checkOrder(keys) {
  assert.deepEqual(keys, [...new Set(keys)].sort(), 'Expected sorted unique inventory entries');
}

/**
 * @param {unknown} value
 * @param {ReturnType<typeof archive>} contents
 */
function verifyInventory(value, contents) {
  const inventory = embeddedInventory.parse(value);
  const files = new Map();
  /**
   * @param {z.infer<typeof member>} item
   * @param {number} bytes
   */
  const checkMember = (item, bytes) => {
    const { path, family, sha256: hash } = item;
    if (!files.has(path)) {
      const data = contents.read(`package/${path}`);
      files.set(path, { hash: sha256(data), remaining: data.length });
    }
    const file = files.get(path);
    assert.equal(family, familyOf(path), `Wrong member family: ${path}`);
    assert.equal(hash, file.hash, `Wrong member digest: ${path}`);
    file.remaining -= bytes;
    assert(file.remaining >= 0, `Contributions exceed member size: ${path}`);
  };
  checkOrder(inventory.contributors.map((c) => c.purl));
  for (const { name, version, purl, members } of inventory.contributors) {
    assert.equal(purl, npm(name, version), 'Wrong embedded contributor PURL');
    for (const item of members) checkMember(item, item.bytes);
    checkOrder(members.map((m) => m.path));
  }
  checkOrder(inventory.externalImports.map((m) => m.path));
  for (const item of inventory.externalImports) {
    checkMember(item, 0);
    checkOrder(item.imports);
  }
  return inventory;
}

/**
 * @param {string} work
 * @param {string} built
 * @param {string} upstreamCommit
 * @param {string} queueSha256
 * @param {string} pnpm
 */
function buildInventory(work, built, upstreamCommit, queueSha256, pnpm) {
  const pkg = join(work, 'src/packages/just-bash');
  const lockBytes = readFileSync(join(work, 'src/pnpm-lock.yaml'));
  const { packages } = parseYaml(lockBytes.toString('utf8'));
  const bytes = readFileSync(built);
  const contents = archive(bytes);
  const outputs = new Map();
  const workers = new Map();
  for (const file of readdirSync(join(work, 'meta')).sort()) {
    const meta = JSON.parse(readFileSync(join(work, 'meta', file), 'utf8'));
    for (const [path, output] of Object.entries(meta.outputs)) {
      const digest = sha256(readFileSync(join(pkg, path)));
      if (path.startsWith('src/commands/')) workers.set(digest, output);
      else {
        assert(!outputs.has(path), `Duplicate esbuild output: ${path}`);
        outputs.set(path, { digest, output });
      }
    }
  }
  const contributors = new Map();
  const externalImports = [];
  for (const file of [...contents.files].sort()) {
    if (!/\.[cm]?js$/.test(file)) continue;
    const path = file.slice('package/'.length);
    const content = contents.read(file);
    const member = { path, family: familyOf(path), sha256: sha256(content) };
    const direct = outputs.get(path);
    if (direct) assert.equal(direct.digest, member.sha256, path);
    const output = direct ? direct.output : workers.get(member.sha256);
    assert(output && output.bytes === content.length, `Untraced archive member: ${path}`);
    const imports = new Set();
    for (const item of output.imports) if (item.external) imports.add(item.path);
    if (imports.size) externalImports.push({ ...member, imports: [...imports].sort() });
    const totals = new Map();
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (bytesInOutput === 0 || !input.includes('node_modules/')) continue;
      const owner = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
      assert(owner, `Unidentified npm input: ${input}`);
      const { name, version } = JSON.parse(
        readFileSync(join(pkg, owner[1], 'package.json'), 'utf8'),
      );
      const purl = npm(name, version);
      const { integrity } = packages[`${name}@${version}`].resolution;
      assert(integrity, `Missing lock integrity: ${purl}`);
      if (!contributors.has(purl)) {
        contributors.set(purl, { name, version, purl, integrity, members: [] });
      }
      totals.set(purl, (totals.get(purl) ?? 0) + bytesInOutput);
    }
    for (const [purl, bytes] of totals) contributors.get(purl).members.push({ ...member, bytes });
  }
  /** @param {string} name */
  const versionOf = (name) =>
    JSON.parse(readFileSync(join(pkg, 'node_modules', name, 'package.json'), 'utf8')).version;
  return verifyInventory(
    {
      schemaVersion: 1,
      upstreamCommit,
      queueSha256,
      lockSha256: sha256(lockBytes),
      archiveSha256: sha256(bytes),
      tools: {
        node: process.versions.node,
        pnpm,
        esbuild: versionOf('esbuild'),
        typescript: versionOf('typescript'),
      },
      contributors: [...contributors.keys()].sort().map((purl) => contributors.get(purl)),
      externalImports,
    },
    contents,
  );
}

if (import.meta.main) {
  const [, , work, built, upstreamCommit, queueSha256, pnpm] = process.argv;
  const inventory = buildInventory(work, built, upstreamCommit, queueSha256, pnpm);
  process.stdout.write(`${JSON.stringify(inventory, null, 2)}\n`);
}

/**
 * @param {string} root
 * @param {string} sourceCommit
 */
export function patchedShell(root, sourceCommit) {
  const dir = join(root, 'patches/just-bash');
  const series = readFileSync(join(dir, 'series.json'));
  /** @type {{base: string, upstream: string, patches: Record<'file', string>[]}} */
  const { base, patches, upstream } = JSON.parse(series.toString('utf8'));
  assert.match(base, /^[0-9a-f]{40}$/);
  const queue = createHash('sha256').update(series);
  /** @type {{ name: string, value: string }[]} */
  const properties = [];
  const changes = patches.map(({ file }, i) => {
    const id = String(i + 1).padStart(4, '0');
    assert.match(file, /^patches\/\d{4}-[\w-]+\.patch$/);
    assert(file.startsWith(`patches/${id}-`), 'Patch order differs from the series');
    const bytes = readFileSync(join(dir, file));
    queue.update(bytes);
    properties.push(
      { name: `patch.${id}.ordinal`, value: String(i + 1) },
      { name: `patch.${id}.sha256`, value: sha256(bytes) },
    );
    return {
      type: 'unofficial',
      diff: {
        url: `https://github.com/inkeep/openknowledge/blob/${sourceCommit}/patches/just-bash/${file}`,
      },
    };
  });
  const name = 'just-bash';
  const queueSha256 = queue.digest('hex');
  const file = `just-bash-${queueSha256.slice(0, 12)}.tgz`;
  const specifier = `file:patches/just-bash/${file}`;
  const bytes = readFileSync(join(dir, file));
  const contents = archive(bytes);
  const manifest = JSON.parse(contents.read('package/package.json'));
  const inventory = readFileSync(join(dir, 'embedded.json'));
  const embedded = verifyInventory(JSON.parse(utf8.decode(inventory)), contents);
  assert.equal(embedded.upstreamCommit, base, 'Wrong embedded upstreamCommit');
  assert.equal(embedded.queueSha256, queueSha256, 'Wrong embedded queueSha256');
  assert.equal(embedded.archiveSha256, sha256(bytes), 'Wrong embedded archiveSha256');
  const { contributors } = embedded;
  assert.equal(manifest.name, name);
  assert(manifest.dependencies['fast-xml-parser'], 'Missing XML parser declaration');
  const yq = [...contents.files].find((path) =>
    /^package\/dist\/bundle\/chunks\/yq-[\w-]+\.js$/.test(path),
  );
  assert(yq, 'Missing bundled yq');
  const modules = contents
    .read(yq)
    .toString()
    .matchAll(/from"\.\/(chunk-[\w-]+\.js)"/g);
  const implementation = Array.from(
    modules,
    ([, file]) => `package/dist/bundle/chunks/${file}`,
  ).find((path) => contents.read(path).includes('XML Node Metadata'));
  assert(implementation, 'Missing parser implementation in yq');
  const parsers = contributors.filter(
    (c) =>
      c.name === 'fast-xml-parser' && c.members.some((m) => `package/${m.path}` === implementation),
  );
  assert.equal(parsers.length, 1, 'Expected one embedded parser in yq');
  const commit = { uid: base, url: `${upstream.replace(/\.git$/, '')}/commit/${base}` };
  const ancestor = {
    type: 'library',
    name,
    version: manifest.version,
    pedigree: { commits: [commit] },
  };
  return {
    version: manifest.version,
    inventoryHash: sha256(inventory),
    contributors,
    specifier,
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    parser: parsers[0].version,
    properties,
    parserEvidence: { name: 'yq.chunk.sha256', value: sha256(contents.read(implementation)) },
    hash: embedded.archiveSha256,
    pedigree: { ancestors: [ancestor], patches: changes },
  };
}

/**
 * @param {object} lock
 * @param {Record<string, {dependencies: Record<string, Record<'version', string>>}>} lock.importers
 * @param {Record<string, {version?: string, resolution: Record<'integrity', string>}>} lock.packages
 * @param {Record<string, {dependencies: Record<string, string>}>} lock.snapshots
 * @param {ReturnType<typeof patchedShell>} modified
 */
export function checkShellLock(lock, modified) {
  const resolution = lock.importers['packages/server'].dependencies['just-bash'].version;
  assert.equal(resolution.split('(')[0], modified.specifier, 'Patch queue does not match the lock');
  const record = lock.packages[`just-bash@${modified.specifier}`];
  assert.equal(record.resolution.integrity, modified.integrity, 'Wrong patched archive integrity');
  assert.equal(modified.version, record.version);
  assert.equal(
    lock.snapshots[`just-bash@${resolution}`].dependencies['fast-xml-parser'],
    modified.parser,
    'Embedded yq parser resolution differs from production lock',
  );
}
