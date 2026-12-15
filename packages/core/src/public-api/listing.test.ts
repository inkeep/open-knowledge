import { describe, expect, test } from 'vitest';
import { brainCapabilities } from './capabilities.ts';
import { BrainListingPageSchema } from './listing.ts';
import { BrainFieldsSchema, BrainPageSchema } from './schemas.ts';

const brain = {
  id: '0195ca00-0000-7000-8000-0000000000b1',
  kind: 'cloud',
  workspaceId: 'workspace',
  name: 'One',
  alias: 'one',
  description: '',
  audience: 'team',
  status: 'ready',
  origin: null,
  url: null,
  collabUrl: null,
  ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  lastOpenedAt: null,
  createdAt: '2026-10-01T09:00:00.000Z',
  updatedAt: '2026-10-02T09:30:00.000Z',
  owners: [],
};

describe('the brain listing read model', () => {
  test('reads a brain whose status this build does not know, dropping keys it does not read', () => {
    const page = BrainListingPageSchema.parse({
      items: [{ ...brain, status: 'migrating', region: 'eu', revision: '1' }],
      nextCursor: null,
    });
    expect(page.items).toEqual([{ ...brain, status: 'migrating' }]);
  });

  test.each([
    ['without a workspace', { ...brain, workspaceId: undefined }],
    ['with invalid recency', { ...brain, lastOpenedAt: 'yesterday' }],
    ['with a creation time sent as a number', { ...brain, createdAt: 1_791_018_000_000 }],
    ['with a change time that is not RFC 3339', { ...brain, updatedAt: 'last week' }],
  ])('refuses a brain %s, as the contract does', (_name, item) => {
    expect(BrainListingPageSchema.safeParse({ items: [item], nextCursor: null }).success).toBe(
      false,
    );
  });

  test('reads a previous control-plane listing without weakening the public response contract', () => {
    const {
      id: brainId,
      kind: _kind,
      lastOpenedAt: _at,
      createdAt: _created,
      updatedAt: _updated,
      ...previous
    } = brain;
    const page = { items: [{ ...previous, brainId }], nextCursor: null };
    expect(BrainListingPageSchema.parse(page)).toEqual({
      items: [{ ...previous, id: brainId, kind: 'cloud' }],
      nextCursor: null,
    });
    expect(BrainPageSchema.safeParse(page).success).toBe(false);
  });

  test('requires nullable recency only in brain listings, not shared brain resources', () => {
    expect(BrainPageSchema.parse({ items: [brain], nextCursor: null }).items[0]).toEqual(brain);
    const {
      kind: _kind,
      lastOpenedAt: _at,
      createdAt: _created,
      updatedAt: _updated,
      capabilities: _capabilities,
      owners: _owners,
      ...resource
    } = brain;
    expect(BrainFieldsSchema.parse(brain)).toEqual(resource);
  });
});
