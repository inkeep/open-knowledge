import { describe, expect, it, vi } from 'vitest';
import { trustedCloudOrigin } from './trusted-origin.ts';

describe('trustedCloudOrigin', () => {
  it('prefers the configured value and reduces it to an origin', () => {
    expect(
      trustedCloudOrigin(' https://cloud.example/path ', 'https://default.example', vi.fn()),
    ).toBe('https://cloud.example');
  });

  it('falls back when nothing is configured', () => {
    expect(trustedCloudOrigin(undefined, 'https://default.example', vi.fn())).toBe(
      'https://default.example',
    );
    expect(trustedCloudOrigin('  ', 'https://default.example', vi.fn())).toBe(
      'https://default.example',
    );
    expect(trustedCloudOrigin(undefined, '', vi.fn())).toBeUndefined();
  });

  it('trusts nothing and reports an unparseable or non-web value instead of throwing', () => {
    const onInvalid = vi.fn();
    expect(trustedCloudOrigin('app.openknowledge.com', 'https://default.example', onInvalid)).toBe(
      undefined,
    );
    expect(trustedCloudOrigin('ftp://cloud.example', undefined, onInvalid)).toBeUndefined();
    expect(onInvalid.mock.calls).toEqual([['app.openknowledge.com'], ['ftp://cloud.example']]);
  });
});
