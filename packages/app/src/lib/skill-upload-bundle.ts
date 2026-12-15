import {
  encodeSkillCompanion,
  type SkillCompanionBytes,
} from '@inkeep/openknowledge-core/skills-catalog/companion-bytes';
import {
  BUNDLE_WALK_IGNORE,
  isReservedSkillName,
  isValidAgentSkillName,
  SKILL_SERVE_MAX_BYTES,
  SKILL_SERVE_MAX_FILES,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';

const ARCHIVE_MAX_BYTES = 2 * SKILL_SERVE_MAX_BYTES;

export type SkillUploadRefusal =
  | 'empty'
  | 'invalid_archive'
  | 'too_large'
  | 'unsafe_path'
  | 'no_skill'
  | 'multiple_skills'
  | 'invalid_name';

export type SkillUploadBundle =
  | {
      readonly ok: true;
      readonly name: string;
      readonly label: string;
      readonly files: { path: string; text: string }[];
      readonly companions: SkillCompanionBytes[];
    }
  | { readonly ok: false; readonly reason: SkillUploadRefusal };

interface Entry {
  readonly path: string;
  readonly size: number;
  readonly read: () => Promise<Uint8Array<ArrayBuffer> | null>;
}

async function inflate(
  data: Uint8Array<ArrayBuffer>,
  size: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = new Blob([data])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
    .getReader();
  const content = new Uint8Array(size);
  let length = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const at = length;
      length += chunk.value.byteLength;
      if (length > size) break;
      content.set(chunk.value, at);
    }
    await reader.cancel();
  } catch {
    return null;
  }
  return length === size ? content : null;
}

function listArchive(bytes: Uint8Array<ArrayBuffer>): Entry[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.byteLength - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) return null;
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count === 0xffff || at === 0xffffffff) return null;
  const names = new TextDecoder();
  const entries: Entry[] = [];
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > bytes.byteLength || view.getUint32(at, true) !== 0x02014b50) return null;
    const method = view.getUint16(at + 10, true);
    const packed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const path = names.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (/[/\\]$/.test(path)) continue;
    entries.push({
      path,
      size,
      read: async () => {
        if (local + 30 > bytes.byteLength || view.getUint32(local, true) !== 0x04034b50)
          return null;
        const start =
          local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        if (start + packed > bytes.byteLength) return null;
        const data = bytes.slice(start, start + packed);
        if (method === 8) return inflate(data, size);
        return method === 0 && packed === size ? data : null;
      },
    });
  }
  return entries;
}

function safeSegments(path: string): string[] | null {
  const segments = path
    .replaceAll('\\', '/')
    .split('/')
    .filter((segment) => segment !== '.');
  return segments.length === 0 || segments.some((segment) => segment === '' || segment === '..')
    ? null
    : segments;
}

export async function readSkillUpload(uploaded: readonly File[]): Promise<SkillUploadBundle> {
  const refuse = (reason: SkillUploadRefusal): SkillUploadBundle => ({ ok: false, reason });
  if (uploaded.length === 0) return refuse('empty');
  const [first] = uploaded;
  const archive = uploaded.length === 1 && /\.(zip|skill)$/i.test(first.name) ? first : undefined;
  if (archive !== undefined && archive.size > ARCHIVE_MAX_BYTES) return refuse('too_large');
  const entries =
    archive === undefined
      ? uploaded.map(
          (file): Entry => ({
            path: file.webkitRelativePath || file.name,
            size: file.size,
            read: async () => new Uint8Array(await file.arrayBuffer()),
          }),
        )
      : listArchive(new Uint8Array(await archive.arrayBuffer()));
  if (entries === null) return refuse('invalid_archive');
  const paths: { segments: string[]; entry: Entry }[] = [];
  for (const entry of entries) {
    const segments = safeSegments(entry.path);
    if (segments === null) return refuse('unsafe_path');
    if (!segments.slice(0, -1).some((segment) => BUNDLE_WALK_IGNORE.has(segment)))
      paths.push({ segments, entry });
  }
  const roots = paths
    .filter(({ segments }) => segments.at(-1) === 'SKILL.md')
    .map(({ segments }) => segments.slice(0, -1))
    .sort((a, b) => a.length - b.length);
  const within = (segments: readonly string[], root: readonly string[]) =>
    segments.length > root.length && root.every((segment, index) => segments[index] === segment);
  const skills = roots.filter(
    (root) => !roots.some((other) => other !== root && within(root, other)),
  );
  if (skills.length === 0) return refuse('no_skill');
  if (skills.length > 1) return refuse('multiple_skills');
  const [root] = skills;
  const name = root.at(-1) ?? (archive?.name ?? '').replace(/\.(zip|skill)$/i, '');
  if (!isValidAgentSkillName(name) || isReservedSkillName(name)) return refuse('invalid_name');
  const bundle = paths.filter(({ segments }) => within(segments, root));
  if (
    bundle.length > SKILL_SERVE_MAX_FILES ||
    bundle.reduce((sum, { entry }) => sum + entry.size, 0) > SKILL_SERVE_MAX_BYTES
  )
    return refuse('too_large');
  const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
  const files: { path: string; text: string }[] = [];
  const companions: SkillCompanionBytes[] = [];
  for (const { segments, entry } of bundle) {
    const path = segments.slice(root.length).join('/');
    const bytes = await entry.read();
    if (bytes === null) return refuse('invalid_archive');
    try {
      files.push({ path, text: strictUtf8.decode(bytes) });
    } catch {
      if (path === 'SKILL.md') return refuse('no_skill');
      companions.push(await encodeSkillCompanion(path, bytes));
    }
  }
  return { ok: true, name, label: archive?.name ?? name, files, companions };
}
