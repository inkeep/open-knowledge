import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import * as z from 'zod';
import {
  decodeResourceIdSuffix,
  encodeResourceIdSuffix,
  mintResourceIdSuffix,
} from './resource-id-suffix.ts';

const SPEC_VALID = [
  {
    name: 'nil',
    typeid: '00000000000000000000000000',
    uuid: '00000000-0000-0000-0000-000000000000',
  },
  {
    name: 'one',
    typeid: '00000000000000000000000001',
    uuid: '00000000-0000-0000-0000-000000000001',
  },
  {
    name: 'ten',
    typeid: '0000000000000000000000000a',
    uuid: '00000000-0000-0000-0000-00000000000a',
  },
  {
    name: 'sixteen',
    typeid: '0000000000000000000000000g',
    uuid: '00000000-0000-0000-0000-000000000010',
  },
  {
    name: 'thirty-two',
    typeid: '00000000000000000000000010',
    uuid: '00000000-0000-0000-0000-000000000020',
  },
  {
    name: 'max-valid',
    typeid: '7zzzzzzzzzzzzzzzzzzzzzzzzz',
    uuid: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
  },
  {
    name: 'valid-alphabet',
    typeid: 'prefix_0123456789abcdefghjkmnpqrs',
    uuid: '0110c853-1d09-52d8-d73e-1194e95b5f19',
  },
  {
    name: 'valid-uuidv7',
    typeid: 'prefix_01h455vb4pex5vsknk084sn02q',
    uuid: '01890a5d-ac96-774b-bcce-b302099a8057',
  },
  {
    name: 'prefix-underscore',
    typeid: 'pre_fix_00000000000000000000000000',
    uuid: '00000000-0000-0000-0000-000000000000',
  },
] as const;

const SPEC_INVALID_SUFFIXES = [
  { name: 'suffix-short', typeid: 'prefix_1234567890123456789012345' },
  { name: 'suffix-long', typeid: 'prefix_123456789012345678901234567' },
  { name: 'suffix-spaces', typeid: 'prefix_1234567890123456789012345 ' },
  { name: 'suffix-uppercase', typeid: 'prefix_0123456789ABCDEFGHJKMNPQRS' },
  { name: 'suffix-hyphens', typeid: 'prefix_123456789-123456789-123456' },
  { name: 'suffix-wrong-alphabet', typeid: 'prefix_ooooooiiiiiiuuuuuuulllllll' },
  { name: 'suffix-ambiguous-crockford', typeid: 'prefix_i23456789ol23456789oi23456' },
  { name: 'suffix-hyphens-crockford', typeid: 'prefix_123456789-0123456789-0123456' },
  { name: 'suffix-overflow', typeid: 'prefix_8zzzzzzzzzzzzzzzzzzzzzzzzz' },
  { name: 'empty', typeid: '' },
] as const;

function suffixOf(typeid: string): string {
  return typeid.slice(typeid.lastIndexOf('_') + 1);
}

const anyUuid = fc
  .uint8Array({ minLength: 16, maxLength: 16 })
  .map((bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''))
  .map(
    (hex) =>
      `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );

describe('TypeID spec 0.3.0 valid vectors', () => {
  test.each(SPEC_VALID)('$name encodes its UUID to the spec suffix', ({ typeid, uuid }) => {
    expect(encodeResourceIdSuffix(uuid)).toBe(suffixOf(typeid));
  });

  test.each(SPEC_VALID)('$name decodes the spec suffix to its UUID', ({ typeid, uuid }) => {
    expect(decodeResourceIdSuffix(suffixOf(typeid))).toBe(uuid);
  });
});

describe('TypeID spec 0.3.0 invalid suffix vectors', () => {
  test.each(SPEC_INVALID_SUFFIXES)('$name is refused', ({ typeid }) => {
    expect(() => decodeResourceIdSuffix(suffixOf(typeid))).toThrow(TypeError);
  });
});

test('decoding then encoding round-trips every 128-bit value', () => {
  fc.assert(
    fc.property(anyUuid, (uuid) => {
      const suffix = encodeResourceIdSuffix(uuid);
      expect(decodeResourceIdSuffix(suffix)).toBe(uuid);
      expect(encodeResourceIdSuffix(decodeResourceIdSuffix(suffix))).toBe(suffix);
    }),
  );
});

test('encoding ignores the case of the UUID it is given', () => {
  fc.assert(
    fc.property(fc.uuid(), (uuid) => {
      expect(encodeResourceIdSuffix(uuid.toUpperCase())).toBe(encodeResourceIdSuffix(uuid));
    }),
  );
});

test('refuses to encode text that is not a UUID', () => {
  for (const value of ['', 'not-a-uuid', '0b5f2f7e8c4a4d3e9f216a7b8c9d0e1f', 'brn_x']) {
    expect(() => encodeResourceIdSuffix(value)).toThrow(TypeError);
  }
});

test('version 4 values encode and decode like any other', () => {
  fc.assert(
    fc.property(fc.uuid({ version: 4 }), (uuid) => {
      expect(decodeResourceIdSuffix(encodeResourceIdSuffix(uuid))).toBe(uuid);
    }),
  );
});

test('minted suffixes decode to a UUIDv7', () => {
  expect(z.uuidv7().safeParse(decodeResourceIdSuffix(mintResourceIdSuffix())).success).toBe(true);
});
