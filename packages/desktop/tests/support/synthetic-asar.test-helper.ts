import { writeFileSync } from 'node:fs';

interface AsarDir {
  files: Record<string, AsarDir | { size: number; offset: string }>;
}

export function writeSyntheticAsar(
  path: string,
  header: object,
  data: Buffer = Buffer.alloc(0),
): void {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const prefix = Buffer.alloc(16);
  const padding = Buffer.alloc((4 - (json.length % 4)) % 4);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(json.length + padding.length + 8, 4);
  prefix.writeUInt32LE(json.length + padding.length + 4, 8);
  prefix.writeUInt32LE(json.length, 12);
  writeFileSync(path, Buffer.concat([prefix, json, padding, data]));
}

export function writeHeaderOnlyAsar(
  path: string,
  files: readonly string[],
  contents: Record<string, string> = {},
): void {
  let data = Buffer.alloc(0);
  const root: AsarDir = { files: {} };
  for (const file of files) {
    const segments = file.split('/');
    let dir = root;
    for (const segment of segments.slice(0, -1)) {
      const next = dir.files[segment];
      if (next && 'files' in next) {
        dir = next;
      } else {
        const created: AsarDir = { files: {} };
        dir.files[segment] = created;
        dir = created;
      }
    }
    dir.files[segments[segments.length - 1] as string] = {
      size: Buffer.byteLength(contents[file] ?? ''),
      offset: String(data.length),
    };
    data = Buffer.concat([data, Buffer.from(contents[file] ?? '')]);
  }
  writeSyntheticAsar(path, root, data);
}
