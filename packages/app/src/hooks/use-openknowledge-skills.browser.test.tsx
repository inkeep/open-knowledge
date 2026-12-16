import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { useOpenKnowledgeSkills } from './use-openknowledge-skills';

const DISCOVERED = {
  items: [
    { name: 'starter', source: 'acme/plugins', description: null, installs: 2 },
    {
      name: 'write-skill',
      source: 'acme/plugins',
      description: 'Author a skill.',
      installs: 40,
    },
  ],
};

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      new URL(String(input), window.location.href).pathname === '/v1/skill-registry/discover'
        ? Response.json(DISCOVERED)
        : Response.json({}, { status: 404 }),
    ),
  );
});

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

test('the OpenKnowledge skills come from the source each discovered skill names, most installed first', async () => {
  const { result, unmount } = renderHook(() => useOpenKnowledgeSkills());

  await waitFor(() => expect(result.current.isPending).toBe(false));
  expect(result.current.skills).toEqual([
    {
      id: 'acme/plugins/write-skill',
      name: 'write-skill',
      source: 'acme/plugins',
      description: 'Author a skill.',
      installs: 40,
      publisher: 'acme',
    },
    {
      id: 'acme/plugins/starter',
      name: 'starter',
      source: 'acme/plugins',
      description: '',
      installs: 2,
      publisher: 'acme',
    },
  ]);
  expect(result.current.failed).toBe(false);
  unmount();
});
