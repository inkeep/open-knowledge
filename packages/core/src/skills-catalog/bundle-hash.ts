import { createHash } from 'node:crypto';

export function byRelPath(a: { readonly relPath: string }, b: { readonly relPath: string }) {
  return a.relPath.localeCompare(b.relPath);
}

export function skillBundleContentHash(
  skillMd: string,
  files: readonly {
    readonly relPath: string;
    readonly content: string | null;
    readonly bytes?: Uint8Array;
  }[],
): string {
  const hash = createHash('sha256');
  hash.update(`SKILL.md\n${skillMd}\n`);
  for (const f of [...files].sort(byRelPath)) {
    hash.update(`${f.relPath}\n`);
    hash.update(f.bytes ?? f.content ?? '');
    hash.update('\n');
  }
  return hash.digest('hex');
}
