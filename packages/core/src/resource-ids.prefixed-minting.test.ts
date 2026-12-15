import fc from 'fast-check';
import { afterEach, expect, test, vi } from 'vitest';
import * as z from 'zod';
import {
  generateResourceId,
  mintedResourceIdFromUuid,
  RESOURCE_ID_KINDS,
  resourceIdFromUuid,
  type UuidBackedResourceIdKind,
  uuidFromResourceId,
} from './resource-ids.ts';

vi.mock('./resource-id-minting.ts', () => ({ RESOURCE_ID_MINTING: 'prefixed' }));

const MINTED_KINDS = RESOURCE_ID_KINDS.filter(
  (kind): kind is UuidBackedResourceIdKind => kind !== 'user',
);
const CLOCK = Date.UTC(2026, 10, 13, 12, 0, 0, 123);
const MAX_UNIX_MS = 2 ** 48 - 1;

const orderedClocks = fc
  .tuple(fc.integer({ min: 0, max: MAX_UNIX_MS - 1 }), fc.integer({ min: 1, max: MAX_UNIX_MS }))
  .map(([earlier, gap]) => [earlier, Math.min(earlier + gap, MAX_UNIX_MS)] as const);

function unixMsOf(uuid: string): number {
  return Number.parseInt(uuid.replaceAll('-', '').slice(0, 12), 16);
}

afterEach(() => {
  vi.restoreAllMocks();
});

test.each(MINTED_KINDS)(
  'with the switch on, %s IDs carry a UUIDv7 stamped with the current time',
  (kind) => {
    vi.spyOn(Date, 'now').mockReturnValue(CLOCK);
    const uuid = uuidFromResourceId(kind, generateResourceId(kind));
    expect(z.uuidv7().safeParse(uuid).success).toBe(true);
    expect(unixMsOf(uuid)).toBe(CLOCK);
  },
);

test('an ID minted at a later millisecond sorts after an earlier one as a plain string', () => {
  const now = vi.spyOn(Date, 'now');
  fc.assert(
    fc.property(orderedClocks, ([earlier, later]) => {
      now.mockReturnValue(earlier);
      const first = generateResourceId('document');
      now.mockReturnValue(later);
      const second = generateResourceId('document');
      expect(first < second, `${first} minted before ${second}`).toBe(true);
    }),
    { examples: [[[CLOCK, CLOCK + 1]]] },
  );
});

test('IDs minted in the same millisecond are distinct', () => {
  vi.spyOn(Date, 'now').mockReturnValue(CLOCK);
  const ids = Array.from({ length: 256 }, () => generateResourceId('brain'));
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) expect(unixMsOf(uuidFromResourceId('brain', id))).toBe(CLOCK);
});

test.each([
  ['commentThread', 'thr_0h248h28h28csr8h2nanananan'],
  ['commentMessage', 'cmt_0h248h28h28csr8h2nanananan'],
  ['catalogEvent', 'evt_0h248h28h28csr8h2nanananan'],
] as const)(
  'with the switch on, the %s ID a UUID maps to is that UUID prefixed',
  (kind, expected) => {
    const uuid = '11111111-2222-4333-8444-555555555555';
    expect(mintedResourceIdFromUuid(kind, uuid)).toBe(expected);
    expect(resourceIdFromUuid(kind, uuid)).toBe(expected);
    expect(uuidFromResourceId(kind, expected)).toBe(uuid);
  },
);
