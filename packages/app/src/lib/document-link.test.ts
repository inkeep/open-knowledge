import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { brainCapabilities, documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type FileAccess, setPresentedBrainAccess } from '@/cloud-web/file-access';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { setBrowserBrainId } from './brain-capabilities';
import { enterBrain, initializeBrainScope, switchBrainScope } from './brain-scope';
import {
  cloudBrainAnswer,
  cloudWorkspaceListAnswer,
} from './data/clients/cloud-answers.test-helper';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import { createLocalEndpointStandIn } from './data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from './data/query-client';
import { documentLink, loadDocumentLinkAddress } from './document-link';

const BRAIN_ID = '11111111-1111-4111-8111-111111111111';
const FILE_RENDERER = { origin: 'null', pathname: '/Applications/OpenKnowledge.app/index.html' };

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function enterCloudBrain(server: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(server)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Docs',
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
});

describe('document links', () => {
  test('browser Cloud links are the page address the sharer sees, with the page in the path and only the heading after #', async () => {
    vi.stubGlobal('window', {
      location: {
        origin: 'https://cloud.example.com',
        pathname: '/acme/docs/',
        search: '?secret=1',
      },
    });
    initializeBrainScope({ brainPath: '/acme/docs' });
    setBrowserBrainId(BRAIN_ID);
    expect(documentLink('folder/a #?%/中文.md', 'duplicate-1')).toBe(
      'https://cloud.example.com/acme/docs/~/folder/a%20%23%3F%25/%E4%B8%AD%E6%96%87.md#duplicate-1',
    );
  });

  test('an .mdx page links at its own file', () => {
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.example.com', pathname: '/acme/docs/' },
    });
    initializeBrainScope({ brainPath: '/acme/docs' });
    setBrowserBrainId(BRAIN_ID);
    expect(documentLink('folder/note.mdx')).toBe(
      'https://cloud.example.com/acme/docs/~/folder/note.mdx',
    );
  });

  test('browser Cloud links use the current brain name when opened at a former name', () => {
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.example.com', pathname: '/acme/former/' },
    });
    initializeBrainScope({ brainPath: '/acme/former' });
    setBrowserBrainId(BRAIN_ID);
    setPresentedBrainAccess('/acme/former', {
      kind: 'member',
      principalId: 'usr_ada',
      brain: {
        id: BRAIN_ID,
        workspaceId: '33333333-2222-4333-8444-555555555555',
        name: 'Docs',
        alias: 'current',
        description: '',
        audience: 'team',
        status: 'ready',
        origin: null,
        url: null,
        collabUrl: null,
        createdAt: '2026-09-01T09:00:00.000Z',
        updatedAt: '2026-10-02T10:30:00.000Z',
        ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
      },
    });

    expect(documentLink('folder/note.md', 'a & b')).toBe(
      'https://cloud.example.com/acme/current/~/folder/note.md#a%20%26%20b',
    );
  });

  test('browser Cloud section links to a shared page use the brain address the reader opened', () => {
    vi.stubGlobal('window', {
      location: { origin: 'https://cloud.example.com', pathname: '/acme/former/~/folder/note.md' },
    });
    initializeBrainScope({ brainPath: '/acme/former' });
    setBrowserBrainId(BRAIN_ID);
    const file = {
      kind: 'file',
      principalId: 'usr_ada',
      workspaceId: '33333333-2222-4333-8444-555555555555',
      brainId: BRAIN_ID,
      documentId: '22222222-2222-4333-8444-555555555555',
      path: storedDocumentPath('folder/note.md'),
      documentPath: 'folder/note.md',
      docExt: '.md',
      capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
        .capabilities,
    } satisfies FileAccess;
    setPresentedBrainAccess('/acme/former', file);
    expect(documentLink('folder/note.md', 'a & b')).toBe(
      'https://cloud.example.com/acme/former/~/folder/note.md#a%20%26%20b',
    );
  });

  test.each([null, `/projects/${BRAIN_ID}`])(
    'a browser Cloud brain without a readable scope cannot copy a UUID link: %s',
    async (brainPath) => {
      vi.stubGlobal('window', {
        location: { origin: 'https://cloud.example.com', pathname: `/projects/${BRAIN_ID}/` },
      });
      initializeBrainScope({ brainPath });
      setBrowserBrainId(BRAIN_ID);
      expect(documentLink('note.md')).toBeNull();
    },
  );

  test('Cloud Desktop links use the hosted brain even when the workspace kind is unfamiliar', async () => {
    vi.stubGlobal('window', { location: FILE_RENDERER, okDesktop: {} });
    const endpoint = createLocalEndpointStandIn();
    installClients(
      createDesktopClients({
        cloudServer: issued(parseCloudServer('https://cloud.example.com')),
        ...endpoint.inputs,
        backgroundHost: { status: async () => null, onStatus: () => () => {} },
      }),
    );
    endpoint.answerCloud('brains.get', () =>
      Response.json(
        cloudBrainAnswer({ brainId: BRAIN_ID, workspaceId: 'workspace', alias: 'docs' }),
      ),
    );
    endpoint.answerCloud('workspaces.list', () =>
      Response.json({
        items: [{ id: 'workspace', alias: 'acme', name: 'Acme', kind: 'organization' }],
        nextCursor: null,
      }),
    );
    enterCloudBrain('https://cloud.example.com');
    const address = await loadDocumentLinkAddress();
    expect(address).toEqual({ workspace: 'acme', brain: 'docs' });
    expect(endpoint.requests.map((request) => request.url.pathname)).toContain(
      `/v1/brains/${BRAIN_ID}`,
    );
    expect(documentLink('note.md', 'a & b', address)).toBe(
      'https://cloud.example.com/acme/docs/~/note.md#a%20%26%20b',
    );
    expect(documentLink('note.md', 'a & b', null)).toBeNull();
  });

  test('Cloud Desktop still links a page when the brain answer has capabilities it cannot read', async () => {
    vi.stubGlobal('window', { location: FILE_RENDERER, okDesktop: {} });
    const endpoint = createLocalEndpointStandIn();
    installClients(
      createDesktopClients({
        cloudServer: issued(parseCloudServer('https://cloud.example.com')),
        ...endpoint.inputs,
        backgroundHost: { status: async () => null, onStatus: () => () => {} },
      }),
    );
    endpoint.answerCloud('brains.get', () =>
      Response.json({
        ...cloudBrainAnswer({ brainId: BRAIN_ID, workspaceId: 'workspace', alias: 'docs' }),
        capabilities: [{ action: 'share', allowed: true, reasons: [] }],
      }),
    );
    endpoint.answerCloud('workspaces.list', () =>
      Response.json(cloudWorkspaceListAnswer([{ workspaceId: 'workspace', alias: 'acme' }])),
    );
    enterCloudBrain('https://cloud.example.com');
    expect(documentLink('note.md', null, await loadDocumentLinkAddress())).toBe(
      'https://cloud.example.com/acme/docs/~/note.md',
    );
  });

  test('a Cloud link to a root page or file named like an app view keeps it a page or file', () => {
    vi.stubGlobal('window', { location: FILE_RENDERER, okDesktop: {} });
    enterCloudBrain('https://cloud.example.com');
    expect(documentLink('Settings.md', null, { workspace: 'acme', brain: 'docs' })).toBe(
      'https://cloud.example.com/acme/docs/~/Settings.md',
    );
    expect(documentLink('skills', null, { workspace: 'acme', brain: 'docs' })).toBe(
      'https://cloud.example.com/acme/docs/~/-/skills',
    );
  });

  test.each(['http://localhost:5173', 'https://localhost', 'https://127.0.0.1'])(
    'Cloud links refuse non-hosted origins: %s',
    async (origin) => {
      vi.stubGlobal('window', { location: FILE_RENDERER, okDesktop: {} });
      enterCloudBrain(origin);
      expect(documentLink('note.md', null, { workspace: 'acme', brain: 'docs' })).toBeNull();
    },
  );

  test('local browser links stay local instead of inventing a published brain', async () => {
    vi.stubGlobal('window', { location: { origin: 'http://localhost:5173', pathname: '/' } });
    expect(documentLink('note.md', 'heading')).toBe('http://localhost:5173/#/note.md#heading');
  });

  test('local Desktop links use the local server rather than a file renderer', async () => {
    vi.stubGlobal('window', { location: FILE_RENDERER, okDesktop: {} });
    enterListedBrain({
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
      server: 'http://127.0.0.1:4242',
      name: 'notes',
      folder: '/Users/me/notes',
    });
    expect(documentLink('note.mdx')).toBe('http://127.0.0.1:4242/#/note.mdx');
  });
});
