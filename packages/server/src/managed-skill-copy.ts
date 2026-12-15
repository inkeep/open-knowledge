import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tracedChmodSync, tracedCpSync, tracedRmSync } from './fs-traced.ts';

export function makeManagedSkillCopyWritable(path: string): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined || !entry.isDirectory()) return;
  const mode = entry.mode & 0o777;
  const writableMode = mode | 0o700;
  if (mode !== writableMode) tracedChmodSync(path, writableMode);
  for (const name of readdirSync(path)) makeManagedSkillCopyWritable(join(path, name));
}

export function copyManagedSkillDir(opts: {
  source: string;
  destination: string;
  dereference?: boolean;
}): void {
  const { source, destination, dereference = false } = opts;
  tracedCpSync(source, destination, { recursive: true, dereference });
  makeManagedSkillCopyWritable(destination);
}

export function removeManagedSkillCopy(path: string): void {
  makeManagedSkillCopyWritable(path);
  tracedRmSync(path, { recursive: true, force: true });
}
