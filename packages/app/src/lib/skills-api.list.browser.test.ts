import { afterEach, describe, expect, test, vi } from 'vitest';
import type { callBrainSkills, callDeviceSkills } from './brain-api-fetch';
import { listSkills } from './skills-api';

const brain = vi.hoisted(() => ({
  callBrainSkills: vi.fn<typeof callBrainSkills>(),
  callDeviceSkills: vi.fn<typeof callDeviceSkills>(),
}));

vi.mock(import('@/lib/brain-api-fetch'), async (importOriginal) => ({
  ...(await importOriginal()),
  callBrainSkills: brain.callBrainSkills,
  callDeviceSkills: brain.callDeviceSkills,
}));

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const respond = (body: unknown) => brain.callBrainSkills.mockResolvedValue(jsonResponse(body));

describe('listSkills', () => {
  afterEach(() => {
    brain.callBrainSkills.mockReset();
    brain.callDeviceSkills.mockReset();
  });

  test('accepts a well-formed body despite the envelope flag getJson adds', async () => {
    respond({
      skills: [
        {
          scope: 'project',
          name: 'grill-me',
          path: '.agents/skills/grill-me',
          installed: true,
          hosts: ['claude'],
        },
      ],
      truncated: false,
    });

    const res = await listSkills('project');

    expect(res).toEqual({
      ok: true,
      skills: [
        {
          scope: 'project',
          name: 'grill-me',
          path: '.agents/skills/grill-me',
          installed: true,
          hosts: ['claude'],
        },
      ],
    });
  });

  test('ignores keys a newer server adds to the payload and to each entry', async () => {
    respond({
      skills: [
        {
          scope: 'project',
          name: 'pdf',
          path: '.claude/skills/pdf',
          installed: true,
          hosts: ['claude'],
          unservableReason: 'binary_asset',
          fieldFromTheFuture: { nested: true },
        },
      ],
      truncated: false,
      cursorFromTheFuture: 'next',
    });

    expect(await listSkills('project')).toEqual({
      ok: true,
      skills: [
        {
          scope: 'project',
          name: 'pdf',
          path: '.claude/skills/pdf',
          installed: true,
          hosts: ['claude'],
          unservableReason: 'binary_asset',
        },
      ],
    });
  });

  test('still rejects a body that actually drifted from the schema', async () => {
    respond({ skills: [{ scope: 'project' }], truncated: false });

    expect(await listSkills('project')).toEqual({
      ok: false,
      error: 'The skills list did not match its schema.',
    });
  });

  test('scopes the request when asked, and omits the param otherwise', async () => {
    brain.callDeviceSkills.mockResolvedValue(jsonResponse({ skills: [], truncated: false }));
    respond({ skills: [], truncated: false });

    await listSkills('global');
    await listSkills('project');
    await listSkills();

    expect(brain.callDeviceSkills.mock.calls.map(([operation]) => operation)).toEqual(['list']);
    expect(
      brain.callBrainSkills.mock.calls.map(([operation, request]) => [operation, request?.query]),
    ).toEqual([
      ['list', { scope: 'project' }],
      ['list', undefined],
    ]);
  });
});
