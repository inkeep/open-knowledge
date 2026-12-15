import { expect, test } from 'vitest';
import { brainCapabilities, readBrainCapabilities } from '../../public-api/capabilities.ts';
import { whyNot } from '../../public-api/capability-list.ts';
import {
  PrincipalResponseSchema,
  PrincipalSuccessSchema,
  principalCreatedAtOf,
} from './principal.ts';

const principal = {
  ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  id: 'alice',
  displayName: 'Alice',
  displayEmail: '',
  displayImage: null,
  display_name: 'Alice',
  display_email: '',
  source: 'authenticated',
  createdAt: '2026-10-12T00:00:00.000Z',
};

const readOnlyEditor = brainCapabilities({
  kind: 'role',
  role: 'editor',
  workspaceReadOnly: true,
});

test('principal readers take the capabilities a brain reports', () => {
  expect(PrincipalResponseSchema.parse({ ...principal, ...readOnlyEditor })).toEqual({
    ...principal,
    ...readOnlyEditor,
  });
  expect(PrincipalSuccessSchema.parse({ ...principal, ...readOnlyEditor })).toEqual({
    ...principal,
    ...readOnlyEditor,
    displayImage: undefined,
  });
});

test('principal readers keep a newer brain capability and reason they do not know without losing the ones they do', () => {
  const capabilities = {
    ...readOnlyEditor.capabilities,
    edit: { allowed: false, reasons: ['seat_unpaid'] },
    publish: { allowed: false, reasons: ['insufficient_role'] },
  };
  const parsed = PrincipalSuccessSchema.parse({ ...principal, ...readOnlyEditor, capabilities });
  expect(parsed.capabilities).toEqual(capabilities);
  const read = readBrainCapabilities(parsed.capabilities);
  expect(whyNot(read, 'edit')).toEqual(['seat_unpaid']);
  expect(whyNot(read, 'delete')).toEqual(['insufficient_role']);
  expect(Object.keys(read)).not.toContain('publish');
});

test.each([
  { field: 'capabilities', value: { edit: { allowed: 'yes', reasons: [] } } },
  { field: 'capabilities', value: { edit: { allowed: false, reasons: [] } } },
] as const)('a principal whose $field is malformed is refused', ({ field, value }) => {
  expect(PrincipalSuccessSchema.safeParse({ ...principal, [field]: value }).success).toBe(false);
  expect(PrincipalResponseSchema.safeParse({ ...principal, [field]: value }).success).toBe(false);
});

test.each([
  ['no brain role', {}],
  ['a brain role an older app saved', { role: 'viewer' }],
])('a principal with %s is read with its capabilities', (_case, role) => {
  const parsed = PrincipalSuccessSchema.parse({ ...principal, ...role, ...readOnlyEditor });
  expect(parsed.id).toBe('alice');
  expect(parsed.capabilities).toEqual(readOnlyEditor.capabilities);
});

test('a principal without capabilities is refused', () => {
  const { capabilities: _missing, ...without } = principal;
  expect(PrincipalSuccessSchema.safeParse(without).success).toBe(false);
});

test('principal readers keep identity when the profile picture is not an https URL', () => {
  const picture = 'https://images.example/alice.png';
  expect(PrincipalSuccessSchema.parse({ ...principal, displayImage: picture }).displayImage).toBe(
    picture,
  );
  for (const displayImage of ['http://images.example/alice.png', 'not a url', 7, null]) {
    const parsed = PrincipalSuccessSchema.parse({ ...principal, displayImage });
    expect(parsed.id).toBe('alice');
    expect(parsed.displayImage).toBeUndefined();
  }
});

test('server principal output refuses a profile picture that is not an https URL', () => {
  expect(
    PrincipalResponseSchema.safeParse({ ...principal, displayImage: 'http://images.example/a.png' })
      .success,
  ).toBe(false);
  expect(
    PrincipalResponseSchema.safeParse({
      ...principal,
      displayImage: 'https://images.example/a.png',
    }).success,
  ).toBe(true);
});

test.each([
  ['a UTC time', '2026-01-01T09:30:00.000Z', '2026-01-01T09:30:00.000Z'],
  ['an offset time', '2026-01-01T09:00:00+09:00', '2026-01-01T00:00:00.000Z'],
  ['an HTTP date', 'Thu, 01 Jan 2026 00:00:00 GMT', '2026-01-01T00:00:00.000Z'],
  ['a time with no zone', '2026-01-01T00:00:00', '1970-01-01T00:00:00.000Z'],
  ['a date with no zone', '2026-01-01', '1970-01-01T00:00:00.000Z'],
  ['a year past 9999', '+010000-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z'],
  ['a value that is not a date', 'yesterday', '1970-01-01T00:00:00.000Z'],
  ['a blank value', '  ', '1970-01-01T00:00:00.000Z'],
])('a recorded identity time given as %s (%s) reads as %s', (_case, recorded, answered) => {
  expect(principalCreatedAtOf(recorded)).toBe(answered);
  expect(PrincipalSuccessSchema.shape.createdAt.safeParse(answered).success).toBe(true);
});
