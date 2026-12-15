import { describe, expect, it } from 'vitest';
import { createPublicApiClient } from '../../client.ts';

const BRAIN_ID = 'brn_01m7p56r9wf3jtg6dpvx1etd70';

function answering(body: unknown) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://cloud.test',
    fetch: async () => Response.json(body),
  }).brains.skills;
}

const skill = {
  name: 'trip-log',
  description: 'Use when logging a trip.',
  path: '.agents/skills/trip-log/SKILL.md',
  hosts: ['agents', 'claude'],
  symlinkedHosts: ['claude'],
  forks: [
    { host: 'codex', path: '.codex/skills/trip-log/SKILL.md', description: 'An older trip log.' },
  ],
  filePaths: ['references/route.md'],
  size: null,
  unservableReason: 'too_large',
  managed: false,
  origin: {
    source: 'acme/skills',
    publisher: null,
    skill: null,
    marketplaceUrl: null,
    importedAt: '2026-12-01T10:00:00.000Z',
    autoUpdate: null,
  },
  modified: false,
  revertable: true,
  plugin: null,
};

describe('brain skills replies', () => {
  it('lists skills under items, one per name with its forks nested, with the next page cursor', async () => {
    const list = { items: [skill], nextCursor: 'after-trip-log', etag: 'a1', hostAliases: {} };
    expect(await answering(list).list({ brainId: BRAIN_ID })).toEqual(list);
  });

  it('refuses a list page with no nextCursor', async () => {
    await expect(
      answering({ items: [skill], etag: 'a1', hostAliases: {} }).list({ brainId: BRAIN_ID }),
    ).rejects.toThrow();
  });

  it('refuses a list answered under the former `skills` key', async () => {
    await expect(
      answering({ skills: [skill], truncated: false }).list({ brainId: BRAIN_ID }),
    ).rejects.toThrow();
  });

  it('answers a delete with the removed skill and its trash entry', async () => {
    const deleted = {
      existed: true,
      skill,
      trashEntryId: 'trs_1',
      trashEntryExpiresAt: '2026-12-14T10:00:00.000Z',
      warnings: [{ code: 'copy_kept', detail: 'trip-log still exists in .codex/skills.' }],
    };
    expect(await answering(deleted).delete({ brainId: BRAIN_ID, name: 'trip-log' })).toEqual(
      deleted,
    );
  });

  it('answers a fork resolution with the skill and the trashed copies, leaving warnings out when there are none', async () => {
    const resolved = {
      skill: { ...skill, forks: [] },
      trashEntries: [{ trashEntryId: 'trs_2' }],
    };
    expect(
      await answering(resolved).resolveFork({
        brainId: BRAIN_ID,
        name: 'trip-log',
        keep: 'agents',
      }),
    ).toStrictEqual(resolved);
  });
});
