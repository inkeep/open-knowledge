import { expect, test, vi } from 'vitest';

const callBrainSkills = vi.fn();
vi.mock('@/lib/brain-api-fetch', () => ({ brainApiFetch: vi.fn(), callBrainSkills }));

const { renameSkillFile } = await import('./skills-api');

test('a move the server reports without document paths retargets no tabs', async () => {
  callBrainSkills.mockResolvedValue(
    Response.json({ from: 'references/a.md', to: 'notes/b.txt', warnings: [] }),
  );

  await expect(
    renameSkillFile({ scope: 'project', name: 'pdf', from: 'references/a.md', to: 'notes/b.txt' }),
  ).resolves.toEqual({ ok: true, from: 'references/a.md', to: 'notes/b.txt' });
});
