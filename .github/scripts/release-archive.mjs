import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const block = 512;
const utf8 = new TextDecoder('utf-8', { fatal: true });
function field(header, offset, width) {
  const bytes = header.subarray(offset, offset + width);
  const end = bytes.indexOf(0);
  return utf8.decode(end < 0 ? bytes : bytes.subarray(0, end));
}

function octal(header, offset, width) {
  const value = field(header, offset, width).trim();
  assert.match(value, /^[0-7]+$/, 'Invalid tar number');
  return Number.parseInt(value, 8);
}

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

export function archive(bytes) {
  const tar = gunzipSync(bytes);
  const members = new Map();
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
    read(path) {
      assert(members.has(path), `Missing ${path}`);
      return members.get(path);
    },
  };
}

export function patchedShell(root, sourceCommit) {
  const dir = join(root, 'patches/just-bash');
  const series = readFileSync(join(dir, 'series.json'));
  const { base, patches, upstream } = JSON.parse(series.toString('utf8'));
  assert.match(base, /^[0-9a-f]{40}$/);
  const queue = createHash('sha256').update(series);
  const properties = [];
  let parser;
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
    const pin = /^\+ {2}fast-xml-parser@(\d+\.\d+\.\d+):$/m.exec(bytes.toString());
    if (pin) parser = pin[1];
    return {
      type: 'unofficial',
      diff: {
        url: `https://github.com/inkeep/openknowledge/blob/${sourceCommit}/patches/just-bash/${file}`,
      },
    };
  });
  const name = 'just-bash';
  const file = `just-bash-${queue.digest('hex').slice(0, 12)}.tgz`;
  const specifier = `file:patches/just-bash/${file}`;
  const bytes = readFileSync(join(dir, file));
  const contents = archive(bytes);
  const manifest = JSON.parse(contents.read('package/package.json'));
  assert.equal(manifest.name, name);
  assert(
    parser && manifest.dependencies['fast-xml-parser'],
    'Missing XML parser pin or declaration',
  );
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
  const commit = { uid: base, url: `${upstream.replace(/\.git$/, '')}/commit/${base}` };
  const ancestor = {
    type: 'library',
    name,
    version: manifest.version,
    pedigree: { commits: [commit] },
  };
  return {
    version: manifest.version,
    specifier,
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    parser,
    properties,
    parserEvidence: { name: 'yq.chunk.sha256', value: sha256(contents.read(implementation)) },
    hash: sha256(bytes),
    pedigree: { ancestors: [ancestor], patches: changes },
  };
}

export function checkShellLock(lock, modified) {
  const resolution = lock.importers['packages/server'].dependencies['just-bash'].version;
  assert.equal(resolution.split('(')[0], modified.specifier, 'Patch queue does not match the lock');
  const record = lock.packages[`just-bash@${modified.specifier}`];
  assert.equal(record.resolution.integrity, modified.integrity, 'Wrong patched archive integrity');
  assert.equal(modified.version, record.version);
  assert.equal(
    lock.snapshots[`just-bash@${resolution}`].dependencies['fast-xml-parser'],
    modified.parser,
    'Parser resolution differs from patch',
  );
}
