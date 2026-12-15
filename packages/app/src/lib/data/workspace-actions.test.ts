import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { companyDomainRemoval } from './workspace-actions';

const SCOPE = { accountId: 'usr_owner', workspaceId: 'acme' };

function answering(status: number, body: unknown) {
  const api = createPublicApiClient({
    connection: { connectionType: 'browser' },
    validation: 'full',
    origin: 'https://app.test',
    fetch: async () => Response.json(body, { status }),
  });
  return { accountApi: api, brainApi: () => api } as unknown as Parameters<
    typeof companyDomainRemoval.send
  >[0];
}

test('removing a domain that is no longer approved settles as removed', async () => {
  const host = answering(404, {
    defined: true,
    code: 'NOT_FOUND',
    message: 'Company domain not found',
  });

  await expect(
    companyDomainRemoval.send(host, SCOPE, { domain: 'acme.example' }),
  ).resolves.toBeUndefined();
});

test('a workspace the caller can no longer reach keeps its refusal', async () => {
  const host = answering(404, {
    defined: true,
    code: 'NOT_FOUND',
    message: 'Workspace not found',
    data: { resource: 'workspace' },
  });

  await expect(
    companyDomainRemoval.send(host, SCOPE, { domain: 'acme.example' }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND', data: { resource: 'workspace' } });
});
