import { expect, it } from 'vitest';
import { renderPermissionDescription } from './permission.ts';

it('renders an explicit exemption and its reason', () => {
  expect(
    renderPermissionDescription('Protocol discovery.', {
      exempt: 'Public discovery must work before sign-in.',
    }),
  ).toBe(
    'Protocol discovery.\n\n### Required permissions\n\nNo authentication required. Public discovery must work before sign-in.',
  );
});
