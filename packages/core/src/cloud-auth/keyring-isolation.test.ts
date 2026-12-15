import { expect, test } from 'vitest';
import { isolatedKeyringService } from './keyring-isolation.ts';

test('keychain service is stable per profile and separate between profiles', () => {
  const first = { OK_LOCAL_DEV_PROFILE: '/profiles/first' };
  const second = { OK_LOCAL_DEV_PROFILE: '/profiles/second' };
  const service = isolatedKeyringService('host', first);
  expect(service).not.toBe('host');
  expect(isolatedKeyringService('host', first)).toBe(service);
  expect(isolatedKeyringService('host', second)).not.toBe(service);
  expect(isolatedKeyringService('host', {})).toBe('host');
});
