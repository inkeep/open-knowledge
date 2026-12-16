import {
  LAUNCHER_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { AccountLinks } from '@/lib/account-links';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import {
  accessWithoutHold,
  type BrainEditAccess,
  bindBrowserBrainPrincipal,
  bindPendingBrainPrincipal,
  brainCapabilities,
  classifyBrainEditAccess,
  classifyDocumentEditAccess,
  type DocumentEditAccessInputs,
  editsNow,
  fileViewAccess,
  getControlPlane,
  hasBrainServer,
  hasLinkGraph,
  hasLocalFs,
  publicApiBrainId,
  resolveStorageNamespace,
  serverServesAgentThreads,
  serverServesSearch,
  setBrowserBrainId,
  setControlPlaneLinks,
  subscribeBrowserBrain,
} from './brain-capabilities';
import {
  brainPrincipalFor,
  brainPrincipalInReadOnlyWorkspace,
} from './brain-role-principal.test-helper';
import { enterBrain, enterLoneFile, switchBrainScope } from './brain-scope';
import type { PrincipalIdentity } from './principal-identity';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
  subscribeToServerCapabilities,
} from './server-capabilities-store';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const BRAIN_URL = `https://ok.example.com/projects/${BRAIN_ID}`;

afterEach(() => {
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  setControlPlaneLinks(null);
  __resetServerCapabilitiesStoreForTests();
});

describe('brain capability predicates', () => {
  test('a browser tab reads local FS from what its server advertises', () => {
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true, localGit: true } });
    expect(hasLocalFs(HOSTS.browserLocal())).toBe(true);
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false, localGit: false } });
    expect(hasLocalFs(HOSTS.browserLocal())).toBe(false);
  });

  test('a store-backed folder host keeps local files', () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true, localGit: false } });
    expect(hasLocalFs(HOSTS.browserLocal())).toBe(true);
  });

  test('before its server answers, a browser tab defaults by host kind, never by profile', () => {
    setBrainRuntime(true);
    expect(hasLocalFs(HOSTS.browserLocal())).toBe(true);
    setBrainRuntime(false);
    expect(hasLocalFs(HOSTS.browserCloud())).toBe(false);
  });

  test('a server that omits the field leaves the host-kind default in place', () => {
    setAdvertisedServerCapabilities({});
    expect(hasLocalFs(HOSTS.browserLocal())).toBe(true);
  });

  test('a Desktop window has local files exactly when it shows a brain on this computer, over any advertisement', () => {
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true, localGit: true } });
    expect(hasLocalFs(DESKTOP_PAGE_SHOWING_NO_BRAIN)).toBe(false);
    expect(hasLocalFs(HOSTS.desktopCloud())).toBe(false);
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false, localGit: false } });
    expect(hasLocalFs(HOSTS.desktopFolder())).toBe(true);
    expect(hasLocalFs(HOSTS.desktopLoneFile())).toBe(true);
  });
});

describe('the link graph', () => {
  test('follows what the server advertises on every host', () => {
    setAdvertisedServerCapabilities({ linkGraph: true });
    expect(hasLinkGraph(HOSTS.browserCloud())).toBe(true);
    expect(hasLinkGraph(HOSTS.desktopCloud())).toBe(true);
    setAdvertisedServerCapabilities({ linkGraph: false });
    expect(hasLinkGraph(HOSTS.browserLocal())).toBe(false);
    expect(hasLinkGraph(HOSTS.desktopFolder())).toBe(false);
  });

  test('an older server that answers without the field keeps the host default', () => {
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true, localGit: true } });
    expect(hasLinkGraph(HOSTS.browserLocal())).toBe(true);
    expect(hasLinkGraph(HOSTS.desktopFolder())).toBe(true);
    expect(hasLinkGraph(HOSTS.browserCloud())).toBe(false);
  });

  test('before the server answers, a local host shows it and a Cloud one does not', () => {
    expect(hasLinkGraph(HOSTS.browserLocal())).toBe(true);
    expect(hasLinkGraph(HOSTS.desktopFolder())).toBe(true);
    expect(hasLinkGraph(HOSTS.desktopSqlite())).toBe(true);
    expect(hasLinkGraph(HOSTS.browserCloud())).toBe(false);
    expect(hasLinkGraph(HOSTS.desktopCloud())).toBe(false);
  });
});

describe('whether the server runs in-app agents', () => {
  test('follows what the server advertises on every host', () => {
    setAdvertisedServerCapabilities({ agentThreads: true });
    expect(serverServesAgentThreads(HOSTS.browserCloud())).toBe(true);
    expect(serverServesAgentThreads(HOSTS.desktopCloud())).toBe(true);
    setAdvertisedServerCapabilities({ agentThreads: false });
    expect(serverServesAgentThreads(HOSTS.browserLocal())).toBe(false);
    expect(serverServesAgentThreads(HOSTS.desktopFolder())).toBe(false);
    expect(serverServesAgentThreads(HOSTS.desktopSqlite())).toBe(false);
  });

  test('a single-file preview has no agent threads before the server answers', () => {
    expect(serverServesAgentThreads(HOSTS.desktopLoneFile())).toBe(false);
  });

  test('before the server answers, a local folder runs them and a Cloud host does not', () => {
    expect(serverServesAgentThreads(HOSTS.browserLocal())).toBe(true);
    expect(serverServesAgentThreads(HOSTS.desktopFolder())).toBe(true);
    expect(serverServesAgentThreads(HOSTS.browserCloud())).toBe(false);
    expect(serverServesAgentThreads(HOSTS.desktopCloud())).toBe(false);
  });
});

describe('whether the server serves search', () => {
  test('follows the advertisement on every host, Desktop windows included', () => {
    setAdvertisedServerCapabilities({ search: { query: true } });
    for (const host of [
      HOSTS.browserLocal(),
      HOSTS.browserCloud(),
      DESKTOP_PAGE_SHOWING_NO_BRAIN,
    ]) {
      expect(serverServesSearch(host)).toBe(true);
    }
    setAdvertisedServerCapabilities({ search: { query: false } });
    expect(serverServesSearch(HOSTS.desktopFolder())).toBe(false);
  });

  test('a server that omits the field keeps search on every host', () => {
    setBrainRuntime(true);
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true, localGit: true } });
    for (const host of [
      HOSTS.browserLocal(),
      HOSTS.browserCloud(),
      HOSTS.desktopFolder(),
      HOSTS.desktopCloud(),
    ]) {
      expect(serverServesSearch(host)).toBe(true);
    }
  });

  test('before the server answers, a Desktop window assumes search exactly when it shows a brain', () => {
    expect(serverServesSearch(DESKTOP_PAGE_SHOWING_NO_BRAIN)).toBe(false);
    expect(serverServesSearch(HOSTS.desktopCloud())).toBe(true);
    expect(serverServesSearch(HOSTS.desktopLoneFile())).toBe(true);
  });

  test('a change in the search bit notifies subscribers', () => {
    const heard: string[] = [];
    const stop = subscribeToServerCapabilities(() => heard.push('changed'));
    setAdvertisedServerCapabilities({ search: { query: true } });
    setAdvertisedServerCapabilities({ search: { query: true } });
    expect(heard).toEqual(['changed']);
    setAdvertisedServerCapabilities({ search: { query: false } });
    expect(heard).toEqual(['changed', 'changed']);
    setAdvertisedServerCapabilities({ search: { query: false } });
    expect(heard).toEqual(['changed', 'changed']);
    stop();
  });
});

describe('resolveStorageNamespace', () => {
  test('a cloud window addressed under /brains/ keeps the storage scope earlier builds wrote its offline edits under', () => {
    expect(resolveStorageNamespace(HOSTS.desktopCloud())).toBe(BRAIN_URL);
  });

  test('a local window is named by its brain, not its folder', () => {
    expect(resolveStorageNamespace(HOSTS.desktopFolder())).toBe(`local/${BRAIN_ID}`);
  });

  test('a lone-file window keeps the file path', () => {
    expect(resolveStorageNamespace(HOSTS.desktopLoneFile())).toBe(LONE_FILE_PATH);
  });

  test('a window showing no brain yields no namespace', () => {
    expect(resolveStorageNamespace(DESKTOP_PAGE_SHOWING_NO_BRAIN)).toBeNull();
  });

  test('a local brain whose folder is not known yet is still named by its brain', () => {
    expect(resolveStorageNamespace(desktopShowingLocalBrain(FOLDER_SERVER, null))).toBe(
      `local/${BRAIN_ID}`,
    );
  });

  test('a browser host has no namespace', () => {
    expect(resolveStorageNamespace({})).toBeNull();
  });
});

const LINKS: AccountLinks = {
  workspaceId: 'ws-1',
  signOutUrl: '/auth/sign-out',
  loginUrl: '/login',
};

type HostWindow = Parameters<typeof brainCapabilities>[0];

const DESKTOP_PAGE_SHOWING_NO_BRAIN: HostWindow = { okDesktop: {} };
const FOLDER_SERVER = 'http://127.0.0.1:5173';
const LONE_FILE_PATH = '/Users/tester/notes.md';
const LONE_FILE_DIGEST = await loneFileDigest(LONE_FILE_PATH);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function desktopShowingLocalBrain(server: string, folder: string | null): HostWindow {
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
    server,
    name: 'repo',
    folder,
  });
  return { okDesktop: {} };
}

const HOSTS = {
  desktopFolder: () => desktopShowingLocalBrain(FOLDER_SERVER, '/Users/tester/repo'),
  desktopSqlite: () =>
    desktopShowingLocalBrain(
      'http://127.0.0.1:52001',
      '/Users/tester/.openknowledge/projects/notes',
    ),
  desktopCloud: (): HostWindow => {
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: issued(parseCloudServer('https://ok.example.com')), accountId: 'a-1' },
        workspaceId: 'ws-1',
        brainId: issued(parseCloudBrainId(BRAIN_ID)),
      },
      name: 'Cloud project',
    });
    return { okDesktop: {} };
  },
  desktopLoneFile: (): HostWindow => {
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:52012',
        documentName: 'notes',
        fileName: 'notes.md',
        path: LONE_FILE_PATH,
      },
      LONE_FILE_DIGEST,
    );
    return { okDesktop: {} };
  },
  browserCloud: (): HostWindow => ({ location: { pathname: `/projects/${BRAIN_ID}/` } }),
  browserCloudAlias: (): HostWindow => ({ location: { pathname: '/acme/handbook/' } }),
  browserLocal: (): HostWindow => ({ location: { pathname: '/' } }),
  browserCloudLauncher: (): HostWindow => ({
    location: { pathname: '/welcome' },
    document: {
      querySelector: (selector: string) =>
        selector === `meta[name="${LAUNCHER_SHELL_META_NAME}"]`
          ? { getAttribute: () => LAUNCHER_SHELL_META_CONTENT }
          : null,
    } as unknown as Document,
  }),
};

describe('a desktop window showing no brain', () => {
  test('has no brain server behind it', () => {
    expect(hasBrainServer(DESKTOP_PAGE_SHOWING_NO_BRAIN)).toBe(false);
  });
});

describe('a Cloud launcher page such as the welcome page', () => {
  test('has no brain server behind it, unlike every brain host', () => {
    expect(hasBrainServer(HOSTS.browserCloudLauncher())).toBe(false);
    expect(hasBrainServer(HOSTS.browserLocal())).toBe(true);
    expect(hasBrainServer(HOSTS.browserCloud())).toBe(true);
    expect(hasBrainServer(HOSTS.desktopFolder())).toBe(true);
    expect(hasBrainServer(HOSTS.desktopCloud())).toBe(true);
  });

  test('before any server answers, assumes no local agents, link graph or files', () => {
    expect(serverServesAgentThreads(HOSTS.browserCloudLauncher())).toBe(false);
    expect(hasLinkGraph(HOSTS.browserCloudLauncher())).toBe(false);
    expect(hasLocalFs(HOSTS.browserCloudLauncher())).toBe(false);
  });
});

describe('a Desktop window', () => {
  test('has a brain server exactly when it shows a brain', () => {
    expect(hasBrainServer(DESKTOP_PAGE_SHOWING_NO_BRAIN)).toBe(false);
    expect(hasBrainServer(HOSTS.desktopLoneFile())).toBe(true);
  });

  test('showing no brain, assumes no local agents or link graph before any server answers', () => {
    expect(serverServesAgentThreads(DESKTOP_PAGE_SHOWING_NO_BRAIN)).toBe(false);
    expect(hasLinkGraph(DESKTOP_PAGE_SHOWING_NO_BRAIN)).toBe(false);
  });
});

describe('the control-plane descriptor', () => {
  test('repeating the same links preserves the external-store snapshot', () => {
    setControlPlaneLinks(LINKS);
    const before = getControlPlane(HOSTS.browserCloud());
    setControlPlaneLinks({ ...LINKS });
    expect(getControlPlane(HOSTS.browserCloud())).toBe(before);
  });

  test('a workspace id that changes reaches the control-plane descriptor', () => {
    setControlPlaneLinks(LINKS);
    setControlPlaneLinks({ ...LINKS, workspaceId: 'ws-2' });
    expect(getControlPlane(HOSTS.browserCloud())).toEqual({
      kind: 'cloud',
      links: { ...LINKS, workspaceId: 'ws-2' },
    });
  });

  test('a desktop cloud window and a browser on a cloud brain report the same control plane', () => {
    setControlPlaneLinks(LINKS);
    const cloud = { kind: 'cloud', links: LINKS };
    expect(getControlPlane(HOSTS.desktopCloud())).toEqual(cloud);
    expect(getControlPlane(HOSTS.browserCloud())).toEqual(cloud);
    expect(getControlPlane(HOSTS.browserCloudAlias())).toEqual(cloud);
  });

  test('desktop folder and SQLite brains and a local browser tab have no control plane', () => {
    setControlPlaneLinks(LINKS);
    expect(getControlPlane(HOSTS.desktopFolder())).toEqual({ kind: 'none' });
    expect(getControlPlane(HOSTS.desktopSqlite())).toEqual({ kind: 'none' });
    expect(getControlPlane(HOSTS.browserLocal())).toEqual({ kind: 'none' });
  });

  test('a cloud brain whose links have not arrived is still a cloud brain', () => {
    expect(getControlPlane(HOSTS.browserCloud())).toEqual({ kind: 'cloud', links: null });
  });

  test('both desktop local kinds get the same capabilities', () => {
    expect(brainCapabilities(HOSTS.desktopSqlite())).toEqual(
      brainCapabilities(HOSTS.desktopFolder()),
    );
  });

  test.each([
    ['desktopFolder', 'cloudFolderMirror', false],
    ['desktopCloud', 'cloudFolderMirror', true],
    ['browserCloud', 'cloudFolderMirror', false],
    ['browserLocal', 'cloudFolderMirror', false],
    ['desktopFolder', 'rendererVersionDrift', false],
    ['desktopCloud', 'rendererVersionDrift', true],
    ['browserCloud', 'rendererVersionDrift', false],
    ['browserLocal', 'rendererVersionDrift', false],
    ['desktopFolder', 'restartServer', true],
    ['desktopCloud', 'restartServer', false],
    ['browserCloud', 'restartServer', false],
    ['browserLocal', 'restartServer', false],
    ['desktopFolder', 'cloudAssetUploads', false],
    ['desktopSqlite', 'slideDecks', 'preview'],
    ['desktopFolder', 'slideDecks', 'preview'],
    ['desktopCloud', 'slideDecks', 'preview'],
    ['desktopLoneFile', 'slideDecks', 'dual-mode'],
    ['browserCloud', 'slideDecks', 'source-only'],
    ['browserCloudAlias', 'slideDecks', 'source-only'],
    ['browserLocal', 'slideDecks', 'dual-mode'],
    ['desktopCloud', 'cloudAssetUploads', true],
    ['browserCloud', 'cloudAssetUploads', true],
    ['browserCloudAlias', 'cloudAssetUploads', true],
    ['browserLocal', 'cloudAssetUploads', false],
    ['desktopFolder', 'desktopLogsOnly', false],
    ['desktopCloud', 'desktopLogsOnly', true],
    ['browserCloud', 'desktopLogsOnly', false],
    ['browserLocal', 'desktopLogsOnly', false],
    ['desktopFolder', 'mentionPeopleAtLaunch', false],
    ['desktopCloud', 'mentionPeopleAtLaunch', true],
    ['browserCloud', 'mentionPeopleAtLaunch', false],
    ['browserLocal', 'mentionPeopleAtLaunch', false],
    ['desktopFolder', 'hostSavesDownloads', false],
    ['desktopCloud', 'hostSavesDownloads', true],
    ['browserCloud', 'hostSavesDownloads', false],
    ['browserLocal', 'hostSavesDownloads', false],
    ['desktopFolder', 'oversizePages', 'read-only'],
    ['desktopCloud', 'oversizePages', 'refused'],
    ['browserCloud', 'oversizePages', 'refused'],
    ['browserLocal', 'oversizePages', 'read-only'],
    ['desktopFolder', 'textDocuments', 'by-name'],
    ['desktopCloud', 'textDocuments', 'catalog'],
    ['browserCloud', 'textDocuments', 'catalog'],
    ['browserLocal', 'textDocuments', 'by-name'],
    ['desktopFolder', 'releaseReplacedPreviewPages', false],
    ['desktopCloud', 'releaseReplacedPreviewPages', true],
    ['browserCloud', 'releaseReplacedPreviewPages', true],
    ['browserLocal', 'releaseReplacedPreviewPages', false],
  ] as const)('%s reports %s as %s', (host, capability, expected) => {
    expect(brainCapabilities(HOSTS[host]())[capability]).toBe(expected);
  });
});

describe('publicApiBrainId', () => {
  const PUBLISHED_ID = '87654321-4321-4321-8321-210987654321';

  afterEach(() => {
    setBrowserBrainId(null);
  });

  test('a Desktop cloud window addresses its cloud brain ahead of any published id', () => {
    setBrowserBrainId(PUBLISHED_ID);
    expect(publicApiBrainId(HOSTS.desktopCloud())).toBe(BRAIN_ID);
  });

  test('a Desktop local window addresses the local brain', () => {
    expect(publicApiBrainId(HOSTS.desktopFolder())).toBe('local');
    expect(publicApiBrainId(HOSTS.desktopSqlite())).toBe('local');
  });

  test('a browser tab addresses the brain id its server published', () => {
    setBrowserBrainId(PUBLISHED_ID);
    expect(publicApiBrainId(HOSTS.browserLocal())).toBe(PUBLISHED_ID);
    expect(publicApiBrainId(HOSTS.browserCloud())).toBe(PUBLISHED_ID);
  });

  test('a local browser tab without a published id addresses the local brain', () => {
    expect(publicApiBrainId(HOSTS.browserLocal())).toBe('local');
  });

  test('a cloud browser tab without a published id has no brain to address', () => {
    expect(publicApiBrainId(HOSTS.browserCloud())).toBeNull();
    expect(publicApiBrainId(HOSTS.browserCloudAlias())).toBeNull();
  });

  test('outside a window there is no brain to address', () => {
    expect(publicApiBrainId()).toBeNull();
  });
});

describe('whether the open brain is editable', () => {
  const editorHint = brainPrincipalFor('editor').capabilities;
  const viewerHint = brainPrincipalFor('viewer').capabilities;
  const readOnlyEditorHint = brainPrincipalInReadOnlyWorkspace('editor').capabilities;

  test.each([
    {
      case: "the brain's viewer answer over an entry answer that allows editing",
      entry: { canEdit: true, canComment: true },
      capabilities: viewerHint,
      kind: 'view-only',
    },
    {
      case: "the brain's editor answer over a view-only entry answer",
      entry: { canEdit: false, canComment: false },
      capabilities: editorHint,
      kind: 'editable',
    },
    {
      case: "the brain's read-only answer for an editor over an entry answer that allows editing",
      entry: { canEdit: true, canComment: true },
      capabilities: readOnlyEditorHint,
      kind: 'view-only',
    },
    {
      case: 'an entry answer when no principal reply is bound',
      entry: { canEdit: false, canComment: false },
      capabilities: null,
      kind: 'view-only',
    },
    {
      case: 'an editor hint with no entry answer',
      entry: null,
      capabilities: editorHint,
      kind: 'editable',
    },
    {
      case: 'a viewer hint with no entry answer',
      entry: null,
      capabilities: viewerHint,
      kind: 'view-only',
    },
    { case: 'no answer yet', entry: null, capabilities: null, kind: 'loading' },
  ] as const)('on Cloud, $case is $kind', ({ entry, capabilities, kind }) => {
    expect(
      classifyBrainEditAccess({ entryAccess: entry, capabilities, accessControlled: true }).kind,
    ).toBe(kind);
  });

  test('a host without access control is editable before any answer', () => {
    expect(
      classifyBrainEditAccess({
        entryAccess: null,
        capabilities: null,
        accessControlled: false,
      }),
    ).toEqual({ kind: 'editable', canComment: true });
  });

  test('a Cloud brain whose access has not loaded yet takes no edits or comments', () => {
    const loading = classifyBrainEditAccess({
      entryAccess: null,
      capabilities: null,
      accessControlled: true,
    });
    expect(loading).toEqual({ kind: 'loading' });
    expect(accessWithoutHold(loading)).toEqual({ canEdit: false, canComment: false });
  });

  test('an answer can allow comments without edits, or edits without comments', () => {
    expect(
      classifyBrainEditAccess({
        entryAccess: { canEdit: false, canComment: true },
        capabilities: null,
        accessControlled: true,
      }),
    ).toEqual({ kind: 'view-only', canComment: true });
    expect(
      classifyBrainEditAccess({
        entryAccess: { canEdit: true, canComment: false },
        capabilities: null,
        accessControlled: true,
      }),
    ).toEqual({ kind: 'editable', canComment: false });
  });

  const editable: BrainEditAccess = { kind: 'editable', canComment: true };
  const open: DocumentEditAccessInputs = {
    brain: editable,
    file: null,
    sessionEnded: false,
    updateRequired: false,
    phase: 'open',
  };
  const shareOnly = fileViewAccess(
    documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
  );
  const brainEditorFile = documentCapabilities({
    kind: 'brain_role',
    role: 'editor',
    workspaceReadOnly: false,
  }).capabilities;
  const editsWithoutComments = { canEdit: true, canComment: false };

  test.each([
    { case: 'an ended session', inputs: { sessionEnded: true, phase: 'checking' } },
    { case: 'an app that needs an update', inputs: { updateRequired: true, phase: 'checking' } },
    { case: 'a file a share lets you only view', inputs: { file: shareOnly, phase: 'checking' } },
    {
      case: 'a read-only file connection with no file answer',
      inputs: { file: fileViewAccess(undefined), phase: 'checking' },
    },
  ] as const)('$case makes the page view-only, ahead of any open check', ({ inputs }) => {
    const access = classifyDocumentEditAccess({ ...open, ...inputs });
    expect(access.kind).toBe('view-only');
    expect(accessWithoutHold(access)).toEqual({ canEdit: false, canComment: false });
  });

  test('a shared file is never editable, whatever its answer says, and takes comments from its answer, not from the brain access held for its brain', () => {
    const viewer: BrainEditAccess = { kind: 'view-only', canComment: false };
    expect(
      classifyDocumentEditAccess({
        ...open,
        brain: editable,
        file: editsWithoutComments,
      }),
    ).toEqual({ kind: 'view-only', canComment: false });
    expect(
      classifyDocumentEditAccess({
        ...open,
        brain: viewer,
        file: fileViewAccess(brainEditorFile),
      }),
    ).toEqual({ kind: 'view-only', canComment: true });
    expect(fileViewAccess(brainEditorFile)).toEqual({
      canEdit: false,
      canComment: true,
    });
  });

  test.each(['checking', 'failed'] as const)(
    'a %s open check holds writing and keeps the access it holds back',
    (phase) => {
      const access = classifyDocumentEditAccess({ ...open, phase });
      expect(access).toEqual({ kind: 'write-held', phase, brain: editable });
      expect(editsNow(access)).toBe(false);
      expect(accessWithoutHold(access)).toEqual({ canEdit: true, canComment: true });
    },
  );

  test('with nothing holding the page, the brain access decides', () => {
    expect(classifyDocumentEditAccess(open)).toBe(editable);
    expect(editsNow(classifyDocumentEditAccess(open))).toBe(true);
    const viewer: BrainEditAccess = { kind: 'view-only', canComment: false };
    expect(editsNow(classifyDocumentEditAccess({ ...open, brain: viewer }))).toBe(false);
  });
});

describe('re-binding the same person', () => {
  const person = 'principal-rebound';
  const editor = brainPrincipalFor('editor', person);

  function notificationsAfter(first: Principal | PrincipalIdentity, next: Principal): number {
    setBrowserBrainId(BRAIN_ID);
    if ('capabilities' in first) bindBrowserBrainPrincipal(first);
    else bindPendingBrainPrincipal(first);
    let heard = 0;
    const unsubscribe = subscribeBrowserBrain(() => {
      heard += 1;
    });
    try {
      bindBrowserBrainPrincipal(next);
    } finally {
      unsubscribe();
      setBrowserBrainId(null);
    }
    return heard;
  }

  function reversedKeys<T extends object>(value: T): T {
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, entry]) => [
          key,
          entry !== null && typeof entry === 'object' && !Array.isArray(entry)
            ? reversedKeys(entry)
            : entry,
        ]),
    ) as T;
  }

  test('notifies no one when only the time the server read it changes', () => {
    expect(notificationsAfter(editor, { ...editor, createdAt: '2026-11-16T09:30:00.000Z' })).toBe(
      0,
    );
  });

  test('notifies no one when the same decision arrives with its fields in another order', () => {
    expect(notificationsAfter(editor, reversedKeys(editor))).toBe(0);
  });

  test('notifies no one when a principal saved with a role is re-read without one', () => {
    expect(notificationsAfter({ ...editor, role: 'viewer' }, editor)).toBe(0);
  });

  const { capabilities: _capabilities, ...settingUp } = editor;

  test.each([
    { case: 'a Brain being set up to an editor', first: settingUp, next: editor },
    {
      case: 'an editor to a viewer',
      first: editor,
      next: brainPrincipalFor('viewer', person),
    },
    {
      case: 'a viewer to a viewer whose workspace turned read-only',
      first: brainPrincipalFor('viewer', person),
      next: brainPrincipalInReadOnlyWorkspace('viewer', person),
    },
  ])('notifies when what the brain reports changes from $case', ({ first, next }) => {
    expect(notificationsAfter(first, next)).toBe(1);
  });
});
