import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { tracedMkdir, tracedRename, tracedRm, tracedWriteFile } from '@inkeep/openknowledge-server';

export async function writeJsonAtomically(path: string, value: object): Promise<void> {
  await tracedMkdir(dirname(path), {
    recursive: true,
    mode: cloudStateDirectoryMode(dirname(path)),
  });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await tracedWriteFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
    flush: true,
  });
  try {
    await tracedRename(temporary, path);
  } finally {
    await tracedRm(temporary, { force: true });
  }
}
