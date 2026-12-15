import { expect, test, vi } from 'vitest';
import { bootFolderHostRig } from './folder-host-rig.test-helper.ts';

vi.mock('@inkeep/openknowledge-core/public-api-values', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inkeep/openknowledge-core/public-api-values')>()),
  LOCAL_BRAIN_ALIAS: 'renamed-alias',
}));

test('a folder host is the brain core names, not a second literal', async () => {
  const rig = await bootFolderHostRig();
  try {
    const list = (brainId: string) =>
      fetch(`${rig.url}/v1/brains/${brainId}/files`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
    expect((await list('renamed-alias')).status).toBe(200);
    const literal = await list('local');
    expect(literal.status).toBe(404);
    expect(await literal.json()).toMatchObject({
      code: 'NOT_FOUND',
      data: { resource: 'brain' },
    });
  } finally {
    await rig.close();
  }
}, 60_000);
