import { randomUUID } from 'node:crypto';
import {
  createCloudCredentialStore,
  type StoredCloudCredential,
} from '@inkeep/openknowledge-core/cloud-auth';
import { afterEach, describe, expect, test } from 'vitest';

const ISSUER = 'https://cp.example.com/auth';
const BRAIN = 'https://worker.example.com/projects/w1';

const signIn: StoredCloudCredential = {
  clientId: 'ok-desktop',
  refreshToken: `rt-${'r'.repeat(900)}`,
  session: { cookieName: '__Secure-ok-project-w1.session_token', token: 'sess-1', expiresAt: 42 },
  accessToken: { token: `at-${'a'.repeat(1417)}`, expiresAt: 99 },
  accountId: 'usr_person00001',
  accountEmail: 'person@example.com',
};

describe.skipIf(process.platform !== 'win32')(
  'a Cloud sign-in in Windows Credential Manager',
  () => {
    const service = `ok-sign-in-pieces-test-${randomUUID()}`;
    const keyring = () => import('@napi-rs/keyring');

    afterEach(async () => {
      const { Entry, findCredentialsAsync } = await keyring();
      for (const { account } of await findCredentialsAsync(service))
        new Entry(service, account).deletePassword();
    });

    test('survives a restart when it is longer than one Credential Manager entry, and sign-out leaves nothing behind', async () => {
      const { Entry, findCredentialsAsync } = await keyring();
      const listed = async () =>
        (await findCredentialsAsync(service)).map(({ account }) => account);
      const warnings: string[] = [];
      const logger = {
        info: () => {},
        debug: () => {},
        warn: (fields: Record<string, unknown>, message: string) => {
          warnings.push(`${message} ${JSON.stringify(fields)}`);
        },
      };

      const probe = new Entry(service, 'one-entry-probe');
      probe.setPassword('short');
      expect(() => probe.setPassword(JSON.stringify(signIn))).toThrow();
      probe.deletePassword();

      const deps = { logger, serviceName: service, loadKeyring: keyring };
      expect(
        await createCloudCredentialStore(deps).write(ISSUER, BRAIN, signIn),
        warnings.join('\n'),
      ).toBe('durable');
      const saved = await listed();
      expect(saved).toContain(`${ISSUER}|${BRAIN}`);
      expect(saved.length).toBeGreaterThan(1);

      const restarted = createCloudCredentialStore(deps);
      expect(await restarted.read(ISSUER, BRAIN), warnings.join('\n')).toEqual(signIn);
      expect(await restarted.list()).toEqual([{ issuer: ISSUER, projectUrl: BRAIN }]);

      await restarted.clear(ISSUER, BRAIN);
      expect(await listed(), warnings.join('\n')).toEqual([]);
    });
  },
);
