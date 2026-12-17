import { z } from 'zod';
import { foldCase } from '../case-fold.ts';
import { sha256Hex } from '../uploads/digest.ts';
import { decodeBase64 } from '../utils/base64.ts';
import { SKILL_SERVE_MAX_BYTES, SKILL_SERVE_MAX_FILES } from './served-skill.ts';

export const SKILL_INLINE_IMPORT_MAX_BODY_BYTES =
  4 * Math.ceil(SKILL_SERVE_MAX_BYTES / 3) + SKILL_SERVE_MAX_FILES * 4096 + 1024 * 1024;

export const SkillCompanionBytesSchema = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(4096)
    .meta({ description: 'Safe relative path inside the skill folder.' }),
  base64: z
    .string()
    .max(4 * Math.ceil(SKILL_SERVE_MAX_BYTES / 3))
    .meta({ description: 'Exact file bytes encoded as canonical padded base64.' }),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .meta({ description: 'Lowercase SHA-256 hex digest of the decoded file bytes.' }),
});
export type SkillCompanionBytes = z.infer<typeof SkillCompanionBytesSchema>;

export async function encodeSkillCompanion(
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<SkillCompanionBytes> {
  if (bytes.byteLength > SKILL_SERVE_MAX_BYTES)
    throw new TypeError('Skill companion exceeds the byte limit.');
  let binary = '';
  for (let offset = 0; offset < bytes.byteLength; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return { path, base64: btoa(binary), sha256: await sha256Hex(bytes) };
}

export async function decodeSkillCompanions(
  files: readonly { readonly path: string; readonly text: string }[],
  companions: readonly SkillCompanionBytes[],
): Promise<readonly { readonly path: string; readonly bytes: Uint8Array<ArrayBuffer> }[]> {
  if (files.length + companions.length > SKILL_SERVE_MAX_FILES)
    throw new TypeError('Skill bundle exceeds the file limit.');
  const paths = new Set<string>();
  for (const { path } of [...files, ...companions]) {
    if (
      path.includes('\\') ||
      path.includes('\0') ||
      path.split('/').some((part) => part === '' || part === '.' || part === '..') ||
      paths.has(foldCase(path))
    )
      throw new TypeError('Invalid or duplicate skill file path.');
    paths.add(foldCase(path));
  }
  let total = files.reduce((sum, file) => sum + new TextEncoder().encode(file.text).byteLength, 0);
  const decoded: { path: string; bytes: Uint8Array<ArrayBuffer> }[] = [];
  for (const candidate of companions) {
    const file = SkillCompanionBytesSchema.parse(candidate);
    if (foldCase(file.path) === 'skill.md') throw new TypeError('SKILL.md must be text.');
    const bytes = decodeBase64(file.base64, { trailingBits: 'reject-nonzero' });
    if (bytes === undefined) throw new TypeError('Invalid companion encoding.');
    total += bytes.byteLength;
    if (total > SKILL_SERVE_MAX_BYTES) throw new TypeError('Skill bundle exceeds the byte limit.');
    if ((await sha256Hex(bytes)) !== file.sha256)
      throw new TypeError('Skill companion digest mismatch.');
    decoded.push({ path: file.path, bytes });
  }
  if (total > SKILL_SERVE_MAX_BYTES) throw new TypeError('Skill bundle exceeds the byte limit.');
  return decoded;
}

export function skillBundleFingerprint(bundle: {
  readonly files: readonly { readonly path: string; readonly text: string }[];
  readonly companions: readonly SkillCompanionBytes[];
}): string {
  return JSON.stringify({
    files: bundle.files.map(({ path, text }) => ({ path, text })),
    companions: [...bundle.companions]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map(({ path, sha256 }) => ({ path, sha256 })),
  });
}
