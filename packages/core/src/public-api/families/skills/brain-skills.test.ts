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
    {
      host: 'codex',
      path: '.codex/skills/trip-log/SKILL.md',
      description: 'An older trip log.',
      folderId: 'fld_codex',
    },
    {
      host: 'cursor',
      path: '.cursor/skills/trip-log/SKILL.md',
      description: 'A trip log from a server that sends no folder IDs.',
    },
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

const trashEntry = {
  id: 'trs_1',
  kind: 'folder',
  path: '.agents/skills/trip-log',
  deletedAt: '2026-12-07T10:00:00.000Z',
  createdAt: '2026-12-07T10:00:00.000Z',
  expiresAt: '2026-12-14T10:00:00.000Z',
  bytes: 120,
  fileCount: 2,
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
      trashEntry,
      warnings: [{ code: 'copy_kept', detail: 'trip-log still exists in .codex/skills.' }],
    };
    expect(
      await answering(deleted).delete({
        params: { brainId: BRAIN_ID, name: 'trip-log' },
        query: { folderId: 'fld_trip_log' },
      }),
    ).toEqual(deleted);
  });

  it('answers a create or replace with the skill itself and its warnings, and refuses the former wrapper', async () => {
    const written = {
      ...skill,
      warnings: [{ code: 'skill_body_too_long', detail: 'The body is long.' }],
    };
    const input = {
      brainId: BRAIN_ID,
      name: 'trip-log',
      frontmatter: { description: 'Use when logging a trip.' },
      body: '# Trip log',
    };
    expect(await answering(written).replace(input)).toStrictEqual(written);
    await expect(answering({ skill, created: true }).replace(input)).rejects.toThrow();
  });

  it('answers a list change and a duplicate with the skill itself', async () => {
    expect(
      await answering(skill).update({
        brainId: BRAIN_ID,
        name: 'trip-log',
        listChanges: { tags: { add: ['trip'] } },
      }),
    ).toStrictEqual(skill);
    const copy = { ...skill, name: 'trip-log-2', path: '.agents/skills/trip-log-2/SKILL.md' };
    expect(
      await answering(copy).duplicate({
        brainId: BRAIN_ID,
        name: 'trip-log',
        toName: 'trip-log-2',
      }),
    ).toStrictEqual(copy);
  });

  it('answers an import with the skill itself and its outcome beside it', async () => {
    const imported = { ...skill, outcome: 'replaced' };
    expect(
      await answering(imported).import({
        brainId: BRAIN_ID,
        source: 'acme/skills',
        skill: 'trip-log',
      }),
    ).toStrictEqual(imported);
    await expect(
      answering({ skill, outcome: 'replaced' }).import({
        brainId: BRAIN_ID,
        source: 'acme/skills',
        skill: 'trip-log',
      }),
    ).rejects.toThrow();
  });

  it('answers a rename with the skill under its new name, and refuses the former from and to', async () => {
    const renamed = {
      ...skill,
      name: 'trip-journal',
      path: '.agents/skills/trip-journal/SKILL.md',
    };
    const input = { brainId: BRAIN_ID, name: 'trip-log', toName: 'trip-journal' };
    expect(await answering(renamed).rename(input)).toStrictEqual(renamed);
    await expect(
      answering({ from: '.agents/skills/trip-log', to: '.agents/skills/trip-journal' }).rename(
        input,
      ),
    ).rejects.toThrow();
  });

  it('answers a move into .agents/skills, an update from the source and a revert with the skill itself and what happened beside it', async () => {
    const input = { brainId: BRAIN_ID, name: 'trip-log' };
    const moved = { ...skill, moved: true };
    expect(await answering(moved).moveToAgents(input)).toStrictEqual(moved);
    const named = { params: input };
    const updated = { ...skill, updated: true, source: 'acme/skills' };
    expect(await answering(updated).reimport(named)).toStrictEqual(updated);
    await expect(
      answering({ updated: true, source: 'acme/skills' }).reimport(named),
    ).rejects.toThrow();
    const reverted = { ...skill, restoredFiles: ['SKILL.md'] };
    expect(await answering(reverted).revert(named)).toStrictEqual(reverted);
  });

  it('answers a fork resolution with the skill itself and the trash entries of the discarded copies, leaving warnings out when there are none', async () => {
    const discarded = { ...trashEntry, id: 'trs_2', path: '.codex/skills/trip-log' };
    const resolved = { ...skill, forks: [], trashEntries: [discarded] };
    const input = {
      brainId: BRAIN_ID,
      name: 'trip-log',
      folderId: 'fld_01m7p56r9wf3jtg6dpvx1etd73',
    };
    expect(await answering(resolved).resolveFork(input)).toStrictEqual(resolved);
    await expect(
      answering({ ...resolved, trashEntries: [{ trashEntryId: 'trs_2' }] }).resolveFork(input),
    ).rejects.toThrow();
  });
});
