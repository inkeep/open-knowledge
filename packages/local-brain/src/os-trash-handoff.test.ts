import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { systemOsTrash } from './os-trash.ts';

const trashFolder = process.env.OK_TEST_SYSTEM_TRASH_DIR;
const runs = trashFolder !== undefined && trashFolder !== '';
const handedOff: string[] = [];

afterEach(async () => {
  for (const path of handedOff.splice(0)) await rm(path, { recursive: true, force: true });
});

describe.skipIf(!runs)('the system Trash helper on this runner', () => {
  test('takes a stored file, which is then found in the system Trash byte for byte', async () => {
    const root = await mkdtemp(
      join(process.env.OK_TEST_SYSTEM_TRASH_SOURCE_DIR ?? tmpdir(), 'ok-system-trash-'),
    );
    const fileName = `ok-file-${randomUUID()}.png`;
    await writeFile(join(root, fileName), 'picture bytes');

    expect(await systemOsTrash(join(root, fileName))).toEqual({ kind: 'moved' });

    const trashedFile = join(trashFolder ?? '', fileName);
    handedOff.push(trashedFile);
    expect(existsSync(join(root, fileName))).toBe(false);
    expect(await readFile(trashedFile, 'utf8')).toBe('picture bytes');
    await rm(root, { recursive: true, force: true });
  });
});
