import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { pendingAddressRefusal } from './pending-page-address';

const LISTED = ['untitled.md', 'Plan.md', 'notes/inside.md'];
const at = storedDocumentPath;

test('an address the setup may not create a page at is refused with the reason a create would give', () => {
  expect(pendingAddressRefusal(at('__skill__/global/x.md'), LISTED)).toEqual({
    kind: 'http',
    status: 400,
    title: 'That name is reserved. Choose another.',
  });
  expect(pendingAddressRefusal(at('.openknowledge/notes.md'), LISTED)?.title).toBe(
    'That name is reserved. Choose another.',
  );
  expect(pendingAddressRefusal(at('.env.md'), LISTED)?.title).toBe(
    ".env.md looks like a credentials file, which a brain doesn't store. Choose another name.",
  );
  expect(pendingAddressRefusal(at('notes/idea.md'), LISTED)?.title).toBe(
    'Available when setup finishes.',
  );
});

test('an address that is not a .md file is not a page the setup can create', () => {
  expect(pendingAddressRefusal(at('idea'), LISTED)?.title).toBe('Available when setup finishes.');
  expect(pendingAddressRefusal(at('idea.mdx'), LISTED)?.title).toBe(
    'Available when setup finishes.',
  );
});

test('an address that differs from a page only by letter case or accents is refused, naming that page', () => {
  expect(pendingAddressRefusal(at('Untitled.md'), LISTED)?.title).toBe(
    'Untitled.md clashes with untitled.md, whose name differs only by letter case or accents.',
  );
  expect(pendingAddressRefusal(at('plan.md'), LISTED)?.title).toBe(
    'plan.md clashes with Plan.md, whose name differs only by letter case or accents.',
  );
});

test('a new top-level .md address with an admissible name is let through, to be written as a draft', () => {
  expect(pendingAddressRefusal(at('idea.md'), LISTED)).toBeNull();
  expect(pendingAddressRefusal(at('inside.md'), LISTED)).toBeNull();
  expect(pendingAddressRefusal(at('__system__.md'), LISTED)).toBeNull();
});
