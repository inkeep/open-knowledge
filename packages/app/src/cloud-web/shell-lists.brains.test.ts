import { BrainListingPageSchema, brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { shellBrains } from './shell-lists';

const listed = {
  brainId: '0195ca00-0000-7000-8000-000000000001',
  workspaceId: 'wsp_acme',
  name: 'Specs',
  alias: 'specs',
  description: '',
  ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  lastOpenedAt: null,
  owners: [],
  origin: null,
  url: null,
  collabUrl: null,
};

function shown(fields: Record<string, unknown>) {
  const page = BrainListingPageSchema.parse({
    items: [{ ...listed, ...fields }],
    nextCursor: null,
  });
  const [brain] = shellBrains(page);
  return { audience: brain?.audience, availability: brain?.availability };
}

test.each([
  ['a ready Team brain', { audience: 'team', role: 'editor', status: 'ready' }, 'team', 'ready'],
  [
    'a ready brain whose reply leaves out your role',
    { audience: 'team', status: 'ready' },
    'team',
    'ready',
  ],
  [
    'a pending brain',
    {
      audience: 'restricted',
      role: null,
      status: 'pending',
      ...brainCapabilities({ kind: 'setting_up' }),
    },
    'restricted',
    'setting-up',
  ],
  [
    'values this version does not know',
    { audience: 'organization', role: 'commenter', status: 'archived' },
    null,
    'unavailable',
  ],
])('the shell lists %s', (_name, fields, audience, availability) => {
  expect(shown(fields)).toEqual({ audience, availability });
});
