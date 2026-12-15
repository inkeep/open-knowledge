import {
  type BrainRole,
  brainCapabilities,
  type CloudBrain,
  can,
  readBrainCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { loadResource } from '@/lib/data/resource';
import { settingsKeys } from '@/lib/data/settings-keys';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { documentAccess, shareBrain } from './share-reads';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const ACCOUNT_ID = 'account-ada';
const DOCUMENT_ID = 'doc_01jd4m0n9p8q7r6s5t4v3w2x1y';

function brain(role: BrainRole): CloudBrain {
  return {
    id: BRAIN_ID,
    kind: 'cloud',
    workspaceId: 'test-workspace',
    name: 'Specs',
    alias: 'specs',
    description: '',
    audience: 'team',
    status: 'ready',
    origin: null,
    url: null,
    collabUrl: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    ...brainCapabilities({ kind: 'role', role, workspaceReadOnly: false }),
    lastOpenedAt: null,
    owners: [],
  };
}

const fetchMock = vi.fn<typeof fetch>();

function brainReads(): number {
  return fetchMock.mock.calls.filter(([input]) => {
    const address = input instanceof Request ? input.url : String(input);
    return new URL(address, window.location.origin).pathname === `/v1/brains/${BRAIN_ID}`;
  }).length;
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
    }),
  );
  fetchMock.mockReset().mockImplementation(async () => Response.json(brain('editor')));
  vi.stubGlobal('fetch', fetchMock);
  bindPageAccount(ACCOUNT_ID);
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', ACCOUNT_ID));
});

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  setBrowserBrainId(null);
  resetPageAccountForTests();
});

describe('the brain read the share and publish surfaces decide rights from', () => {
  it("is the brain's own answer, even when the page holds a brain read that grants more", async () => {
    queryClient.setQueryData(settingsKeys(ACCOUNT_ID).brain(BRAIN_ID), brain('owner'));

    expect(
      can(
        readBrainCapabilities((await loadResource(shareBrain, {}))?.capabilities ?? {}),
        'delete',
      ),
    ).toBe(false);
    expect(brainReads()).toBe(1);
  });

  it('shares one brain read between concurrent consumers', async () => {
    const [shared, concurrent] = await Promise.all([
      loadResource(shareBrain, {}),
      loadResource(shareBrain, {}),
    ]);

    expect(can(readBrainCapabilities(shared?.capabilities ?? {}), 'delete')).toBe(false);
    expect(can(readBrainCapabilities(concurrent?.capabilities ?? {}), 'delete')).toBe(false);
    expect(brainReads()).toBe(1);
  });

  it('answers an owner permission from the shared brain read', async () => {
    fetchMock.mockImplementation(async () => Response.json(brain('owner')));

    expect(
      can(
        readBrainCapabilities((await loadResource(shareBrain, {}))?.capabilities ?? {}),
        'delete',
      ),
    ).toBe(true);
    expect(brainReads()).toBe(1);
  });

  it.each([
    ['in a shape this build cannot read', [{ action: 'share', allowed: true, reasons: [] }]],
    [
      'that contradict themselves',
      {
        ...brain('owner').capabilities,
        share: { allowed: true, reasons: ['workspace_read_only'] },
      },
    ],
  ])(
    'keeps the brain address but no capabilities when they come %s',
    async (_name, capabilities) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      fetchMock.mockImplementation(async () => Response.json({ ...brain('owner'), capabilities }));

      const read = await loadResource(shareBrain, {});

      expect(read).toMatchObject({
        workspaceId: 'test-workspace',
        alias: 'specs',
        capabilities: null,
      });
      expect(warn).toHaveBeenCalledWith(
        '[share] public API response this build cannot read',
        expect.objectContaining({ procedure: 'brains.get' }),
      );
    },
  );
});

describe('the file access the share dialog shows', () => {
  it.each([
    ['restricted', 'restricted', 'restricted', 'restricted'],
    ['team', 'workspace', 'team', 'workspace'],
    ['company', 'workspace', 'team', 'workspace'],
    ['company', 'restricted', 'restricted', 'restricted'],
    ['restricted', 'anyone_with_link', 'restricted', 'unrecognized'],
    ['team', 'anyone_with_link', 'team', 'unrecognized'],
    ['company', 'anyone_with_link', 'restricted', 'unrecognized'],
  ])(
    'with brain audience %s and general access %s, shows audience %s and general access %s, claiming the workspace only when the answer does',
    async (audience, generalAccess, shownAudience, shownGeneralAccess) => {
      fetchMock.mockImplementation(async (input) => {
        const address = input instanceof Request ? input.url : String(input);
        if (new URL(address, window.location.origin).pathname.endsWith('/access'))
          return Response.json({
            documentId: DOCUMENT_ID,
            generalAccess,
            brain: { audience, inheritedCount: 0 },
            items: [],
            generalAccessVersion: 'setting_1',
            nextCursor: null,
          });
        return Response.json(brain('editor'));
      });

      expect(await loadResource(documentAccess, {}, DOCUMENT_ID)).toEqual({
        audience: shownAudience,
        generalAccess: shownGeneralAccess,
        generalAccessVersion: 'setting_1',
        people: [],
      });
    },
  );
});
