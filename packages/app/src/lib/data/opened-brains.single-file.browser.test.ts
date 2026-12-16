import { afterEach, expect, test, vi } from 'vitest';
import { fetchApiConfig } from '../api-config';
import { getCollaborationBrainId } from '../brain-capabilities';
import { recordPageBrainOpened } from './opened-brains';

afterEach(() => vi.unstubAllGlobals());

test('a single-file preview opens without recording a brain visit', async () => {
  const seen: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.origin).pathname;
    seen.push(path);
    return Response.json({
      singleFile: true,
      projectId: '5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69',
      localIdentity: {
        id: 'person',
        displayName: 'Person',
        displayEmail: 'person@example.test',
        source: 'synthesized',
      },
    });
  });
  recordPageBrainOpened();
  expect(await fetchApiConfig()).toMatchObject({ status: 'ok', config: { singleFile: true } });
  expect(getCollaborationBrainId(false)).toBeUndefined();
  expect(seen).toEqual(['/v1/brains/local/bootstrap']);
});
