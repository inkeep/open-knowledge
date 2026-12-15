import { describe, expect, test } from 'vitest';
import { registerPrivilegedSchemes } from './privileged-schemes.ts';

describe('the privileged schemes are registered before ready on every Desktop platform', () => {
  test('one call registers the local asset scheme as today and the app scheme as standard, secure and fetchable only', () => {
    const calls: unknown[][] = [];
    registerPrivilegedSchemes({
      registerSchemesAsPrivileged: (schemes) => {
        calls.push(schemes);
      },
    });

    expect(calls).toEqual([
      [
        {
          scheme: 'ok-local-asset',
          privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: true,
            stream: true,
          },
        },
        {
          scheme: 'ok-app',
          privileges: { standard: true, secure: true, supportFetchAPI: true },
        },
      ],
    ]);
  });
});
