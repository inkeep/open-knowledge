import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { escapeRegExp } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  CloudBrainIdentitySchema,
  type DeviceBrainId,
  PlaceRefSchema,
} from '@inkeep/openknowledge-core/names';
import type { BrainDestination, WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';
import { judgeBrainFile } from '@inkeep/openknowledge-local-brain/brain-file-admission';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { SyncedItemResolution } from '../cloud/synced-item-resolver.ts';
import type { AppLink, ScreenSection } from '../url-scheme.ts';
import type { AccountStatus } from './account-relay.ts';
import {
  classifyHandedFile,
  createAppLinkRouter,
  type LoneFileOpening,
  planLoneFile,
} from './app-links.ts';
import {
  type BrainFileJudgement,
  type BrainFileJudgeProcess,
  createProcessBrainFileJudge,
} from './brain-file-judge-process.ts';
import { landingRig } from './landing.test-helper.ts';
import {
  brainId,
  CLOUD_SERVER,
  cloudBrain,
  cloudBrainRef,
  localBrain,
  localBrainRef,
} from './references.test-helper.ts';

interface LinkRigOptions {
  readonly owners?: Readonly<Record<string, FolderOwnerLookup>>;
  readonly signedIn?: AccountStatus;
  readonly synced?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly syncRefusal?: Extract<SyncedItemResolution, { readonly kind: 'refused' }>['reason'];
  readonly agentsSignIn?: boolean;
  readonly openLoneFile?: (file: string) => Promise<LoneFileOpening>;
  readonly judgeBrainFile?: (brainFolder: string, file: string) => Promise<BrainFileJudgement>;
}

function linkRig(options: LinkRigOptions = {}) {
  const r = landingRig();
  const owners = options.owners ?? {};
  const starts: { window: number; brain: DeviceBrainId; folder: string; atEvent: number }[] = [];
  const refusedCloud: { server: string; configured: string | null }[] = [];
  const refusedFiles: { path: string; reason: string }[] = [];
  const loneFiles: string[] = [];
  const settings: (ScreenSection | undefined)[] = [];
  let agentSignIns = 0;
  let bugReports = 0;
  let signIns = 0;
  let reveals = 0;
  const router = createAppLinkRouter<number>({
    land: (target, landing) => r.core.land(target, landing),
    openNewWindow: () => r.core.openNewWindow(),
    revealApp: () => {
      reveals += 1;
    },
    cloudServer: () => cloudBrain(1).server,
    refuseCloudLink: (server, configured) => {
      refusedCloud.push({ server, configured });
    },
    lookupFolderOwner: async (folder) => {
      const owner = owners[folder];
      if (owner === undefined)
        throw new Error(`the folder question was not expected for ${folder}`);
      return owner;
    },
    startBrainByFolder: (window, brain, folder) => {
      starts.push({ window, brain, folder, atEvent: r.events.length });
    },
    signedIn: async () => options.signedIn ?? 'signed-in',
    locateSyncedDocument: async (brainUrl, path) => {
      if (options.syncRefusal !== undefined)
        return { kind: 'refused', reason: options.syncRefusal };
      const relPath = options.synced?.[brainUrl]?.[path];
      return relPath === undefined
        ? { kind: 'refused', reason: 'not-in-folder' }
        : { kind: 'synced', folder: '', relPath, entry: 'file' };
    },
    classifyFile: classifyHandedFile,
    judgeBrainFile: options.judgeBrainFile ?? judgeBrainFile,
    refuseFile: (path, reason) => {
      refusedFiles.push({ path, reason });
    },
    openLoneFile: (file) => {
      loneFiles.push(file);
      return options.openLoneFile?.(file) ?? Promise.resolve({ kind: 'opened' });
    },
    openSettings: (section) => {
      settings.push(section);
    },
    signInAgents: () => {
      agentSignIns += 1;
      return options.agentsSignIn ?? true;
    },
    reportBug: () => {
      bugReports += 1;
    },
    signIn: () => {
      signIns += 1;
    },
    logger: { warn: () => undefined },
  });
  return {
    ...r,
    route: (link: AppLink) => router.route(link),
    openMarkdownFile: (path: string) => router.openMarkdownFile(path),
    starts,
    refusedCloud,
    refusedFiles,
    loneFiles,
    settings,
    agentSignIns: () => agentSignIns,
    bugReports: () => bugReports,
    signIns: () => signIns,
    reveals: () => reveals,
  };
}

function localTarget(n: number, destination?: BrainDestination): WindowTarget {
  return destination === undefined
    ? { kind: 'brain', brain: localBrain(n) }
    : { kind: 'brain', brain: localBrain(n), destination };
}

const BRAIN_FILE_JUDGE_DEADLINE_MS = 4_000;

function brainFileCheckThatNeverAnswers() {
  const { promise: asked, resolve: questionAsked } = Promise.withResolvers<void>();
  const judge = createProcessBrainFileJudge({
    fork: (): BrainFileJudgeProcess => {
      questionAsked();
      return { postMessage: () => undefined, on: () => undefined, kill: () => true };
    },
    log: { error: () => undefined },
  });
  const answers: BrainFileJudgement[] = [];
  return {
    asked,
    answers,
    quit: () => judge.dispose(),
    judgeBrainFile: async (brainFolder: string, file: string): Promise<BrainFileJudgement> => {
      const judgement = await judge.judge(brainFolder, file);
      answers.push(judgement);
      return judgement;
    },
  };
}

async function loneFileAsProductionAnswers(handed: string): Promise<LoneFileOpening> {
  const planned = planLoneFile(handed);
  return planned.kind === 'alone' ? { kind: 'opened' } : planned;
}

describe('a link to a Cloud brain', () => {
  test("lands by the window rule when it names this app's Cloud: the window showing that brain takes it", async () => {
    const r = linkRig();
    r.core.openNewWindow();
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    const destination: BrainDestination = {
      kind: 'doc',
      path: storedDocumentPath('plans/q3.md'),
      anchor: 'goals',
    };
    await r.route({ kind: 'cloud-brain', brain: cloudBrain(1), destination });
    expect(r.sent()).toEqual([
      { id: 1, target: { kind: 'brain', brain: cloudBrain(1), destination } },
    ]);
    expect(r.opened).toHaveLength(1);
  });

  test('is refused when it names another Cloud, and opens nothing', async () => {
    const r = linkRig();
    const elsewhere = CloudBrainIdentitySchema.parse({
      host: 'cloud',
      server: 'https://other.example',
      brainId: brainId(1),
    });
    await r.route({ kind: 'cloud-brain', brain: elsewhere });
    expect(r.refusedCloud).toEqual([
      { server: elsewhere.server, configured: cloudBrain(1).server },
    ]);
    expect(r.events).toEqual([]);
  });
});

describe('a link to a brain page by its web address', () => {
  const path = '/acme/wiki/~/plans/q3';

  test("lands when it names this app's Cloud", async () => {
    const r = linkRig();
    r.core.openNewWindow();
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' });
    await r.route({ kind: 'cloud-page', server: cloudBrain(1).server, path });
    expect(r.sent()).toEqual([
      { id: 1, target: { kind: 'cloud-page', server: cloudBrain(1).server, path } },
    ]);
    expect(r.opened).toHaveLength(1);
  });

  test('is refused when it names another Cloud, and opens nothing', async () => {
    const r = linkRig();
    const { server } = CloudBrainIdentitySchema.parse({
      host: 'cloud',
      server: 'https://other.example',
      brainId: brainId(1),
    });
    await r.route({ kind: 'cloud-page', server, path });
    expect(r.refusedCloud).toEqual([{ server, configured: cloudBrain(1).server }]);
    expect(r.events).toEqual([]);
  });
});

describe('a link to a Home chat', () => {
  test('lands on that Home with the chat open, in the window showing that Home', async () => {
    const r = linkRig();
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: { host: 'device' } });
    const destination = { kind: 'agent-session', agentSession: 't-mac' } as const;
    await r.route({ kind: 'home', place: { host: 'device' }, destination });
    expect(r.sent()).toEqual([
      { id: 1, target: { kind: 'home', place: { host: 'device' }, destination } },
    ]);
  });

  test('is refused when its workspace is on another Cloud, and opens nothing', async () => {
    const r = linkRig();
    const elsewhere = PlaceRefSchema.parse({
      host: 'cloud',
      account: { server: 'https://other.example', accountId: 'acct-1' },
      workspaceId: 'ws-1',
    });
    await r.route({
      kind: 'home',
      place: elsewhere,
      destination: { kind: 'agent-session', agentSession: 't-elsewhere' },
    });
    expect(r.refusedCloud).toEqual([
      { server: 'https://other.example', configured: cloudBrain(1).server },
    ]);
    expect(r.events).toEqual([]);
  });
});

describe('a link to a folder asks which brain owns the folder first', () => {
  const inPlans: FolderOwnerLookup = {
    kind: 'local-brain',
    projectId: brainId(1),
    folder: '/notes',
    asked: '/notes/plans',
  };

  test.each<[string, BrainDestination | undefined, BrainDestination | undefined]>([
    [
      'a document',
      { kind: 'doc', path: storedDocumentPath('q3.md') },
      { kind: 'doc', path: storedDocumentPath('plans/q3.md') },
    ],
    ['a folder', { kind: 'folder', folder: 'drafts' }, { kind: 'folder', folder: 'plans/drafts' }],
    [
      'an agent session',
      { kind: 'agent-session', agentSession: 'session-1' },
      { kind: 'agent-session', agentSession: 'session-1' },
    ],
    ['nothing more', undefined, undefined],
  ])(
    "a folder inside a brain on this computer opens that brain at %s, named from the brain's folder",
    async (_name, linked, landed) => {
      const r = linkRig({ owners: { '/notes/plans': inPlans } });
      await r.route(
        linked === undefined
          ? { kind: 'folder', folder: '/notes/plans' }
          : { kind: 'folder', folder: '/notes/plans', destination: linked },
      );
      expect(r.opened.map(({ target }) => target)).toEqual([localTarget(1, landed)]);
    },
  );

  test('the window that takes the brain starts it by its folder before the target is handed to it', async () => {
    const r = linkRig({ owners: { '/notes/plans': inPlans } });
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: { host: 'device' } });
    await r.route({
      kind: 'folder',
      folder: '/notes/plans',
      destination: { kind: 'doc', path: storedDocumentPath('q3.md') },
    });
    const target = localTarget(1, { kind: 'doc', path: storedDocumentPath('plans/q3.md') });
    expect(r.sent()).toEqual([{ id: 1, target }]);
    expect(r.starts).toEqual([
      { window: 1, brain: localBrain(1).brainId, folder: '/notes', atEvent: 1 },
    ]);
    expect(r.events[1]).toMatchObject({ kind: 'send', id: 1, target });
  });

  test('with no window to take it, the brain starts by its folder in the window opened for it', async () => {
    const r = linkRig({ owners: { '/notes/plans': inPlans } });
    await r.route({ kind: 'folder', folder: '/notes/plans' });
    expect(r.opened.map(({ id }) => id)).toEqual([1]);
    expect(r.starts.map(({ window, folder }) => ({ window, folder }))).toEqual([
      { window: 1, folder: '/notes' },
    ]);
  });

  test.each([
    [
      'signed-in',
      {
        kind: 'brain',
        brain: cloudBrain(2),
        destination: { kind: 'doc', path: storedDocumentPath('plans/q3.md') },
      },
    ],
    [
      'signed-out',
      {
        kind: 'this-mac-home',
        arrival: { kind: 'folder-needs-sign-in', folder: '/sync/wiki/plans', brain: cloudBrain(2) },
      },
    ],
    [
      'unknown',
      {
        kind: 'brain',
        brain: cloudBrain(2),
        destination: { kind: 'doc', path: storedDocumentPath('plans/q3.md') },
      },
    ],
  ] satisfies [AccountStatus, WindowTarget][])(
    'a folder synced with its brain when the account is %s, and asks to sign in only when signed out',
    async (signedIn, landed) => {
      const r = linkRig({
        signedIn,
        owners: {
          '/sync/wiki/plans': {
            kind: 'cloud-folder',
            projectUrl: `${CLOUD_SERVER}/brains/${brainId(2)}`,
            folder: '/sync/wiki',
            asked: '/sync/wiki/plans',
          },
        },
      });
      await r.route({
        kind: 'folder',
        folder: '/sync/wiki/plans',
        destination: { kind: 'doc', path: storedDocumentPath('q3.md') },
      });
      expect(r.opened.map(({ target }) => target)).toEqual([landed]);
    },
  );

  test("a folder that is not a brain on this computer sets nothing up: This Mac's Home names it, and the window in use is left alone", async () => {
    const r = linkRig({ owners: { '/notes/loose': { kind: 'untied', asked: '/notes/loose' } } });
    r.core.openNewWindow();
    r.report(1, { kind: 'brain', brain: localBrainRef(5), name: 'Busy' });
    await r.route({
      kind: 'folder',
      folder: '/notes/loose',
      destination: { kind: 'doc', path: storedDocumentPath('a.md') },
    });
    expect(r.opened.map(({ target }) => target)).toEqual([
      null,
      { kind: 'this-mac-home', arrival: { kind: 'folder-not-a-brain', folder: '/notes/loose' } },
    ]);
    expect(r.sent()).toEqual([]);
    expect(r.starts).toEqual([]);
  });

  test("a folder whose owner cannot be read lands on This Mac's Home saying so", async () => {
    const r = linkRig({ owners: { '/locked': { kind: 'unreadable', detail: 'EACCES' } } });
    await r.route({ kind: 'folder', folder: '/locked' });
    expect(r.opened.map(({ target }) => target)).toEqual([
      { kind: 'this-mac-home', arrival: { kind: 'folder-unreadable', folder: '/locked' } },
    ]);
  });
});

describe('a file handed to the app', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  const file = (relative: string, body = '# Title\n'): string => {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    return path;
  };
  const makeRoot = () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-landing-')));
  };

  test('in a brain on this computer, lands on that brain at the document', async () => {
    makeRoot();
    const handed = file('brain/notes/plan.md');
    const r = linkRig({
      owners: {
        [join(root, 'brain/notes')]: {
          kind: 'local-brain',
          projectId: brainId(1),
          folder: join(root, 'brain'),
          asked: join(root, 'brain/notes'),
        },
      },
    });
    await r.route({ kind: 'file', path: handed });
    expect(r.opened.map(({ target }) => target)).toEqual([
      localTarget(1, { kind: 'doc', path: storedDocumentPath('notes/plan.md') }),
    ]);
    expect(r.starts.map(({ folder }) => folder)).toEqual([join(root, 'brain')]);
    expect(r.loneFiles).toEqual([]);
  });

  const wiki = `${CLOUD_SERVER}/brains/${brainId(2)}`;
  const syncedWith = (brainUrl: string, asked: string): FolderOwnerLookup => ({
    kind: 'cloud-folder',
    projectUrl: brainUrl,
    folder: join(root, 'sync/wiki'),
    asked: join(root, asked),
  });

  test.each([
    ['at the root of the synced folder', 'sync/wiki/q3.md', 'sync/wiki', 'q3.md'],
    [
      'in a subfolder of the synced folder',
      'sync/wiki/plans/q3.md',
      'sync/wiki/plans',
      'plans/q3.md',
    ],
  ])(
    'in a folder synced with a Cloud brain (%s), lands on that brain at the document, named from the synced folder',
    async (_name, relative, asked, kept) => {
      makeRoot();
      const handed = file(relative);
      const r = linkRig({
        owners: { [join(root, asked)]: syncedWith(wiki, asked) },
        synced: { [wiki]: { [kept]: kept } },
      });
      await r.route({ kind: 'file', path: handed });
      expect(r.opened.map(({ target }) => target)).toEqual([
        {
          kind: 'brain',
          brain: cloudBrain(2),
          destination: { kind: 'doc', path: storedDocumentPath(kept) },
        },
      ]);
      expect(r.loneFiles).toEqual([]);
      expect(r.starts).toEqual([]);
    },
  );

  test('in a folder synced with a Cloud brain, a file handed over in other letter case lands on that brain at the document', async (ctx) => {
    makeRoot();
    file('sync/wiki/plans/q3.md');
    const handed = join(root, 'Sync/Wiki/Plans/Q3.md');
    ctx.skip(!existsSync(handed), 'this volume is case-sensitive, so the other case names no file');
    const r = linkRig({
      owners: { [join(root, 'sync/wiki/plans')]: syncedWith(wiki, 'sync/wiki/plans') },
      synced: { [wiki]: { 'plans/q3.md': 'plans/q3.md' } },
    });
    await r.route({ kind: 'file', path: handed });
    expect(r.opened.map(({ target }) => target)).toEqual([
      {
        kind: 'brain',
        brain: cloudBrain(2),
        destination: { kind: 'doc', path: storedDocumentPath('plans/q3.md') },
      },
    ]);
    expect(r.loneFiles).toEqual([]);
  });

  test('in a brain on this computer, a file handed over in other letter case lands on that brain at the document', async (ctx) => {
    makeRoot();
    file('brain/notes/plan.md');
    const handed = join(root, 'Brain/Notes/Plan.md');
    ctx.skip(!existsSync(handed), 'this volume is case-sensitive, so the other case names no file');
    const r = linkRig({
      owners: {
        [join(root, 'brain/notes')]: {
          kind: 'local-brain',
          projectId: brainId(1),
          folder: join(root, 'brain'),
          asked: join(root, 'brain/notes'),
        },
      },
    });
    await r.route({ kind: 'file', path: handed });
    expect(r.opened.map(({ target }) => target)).toEqual([
      localTarget(1, { kind: 'doc', path: storedDocumentPath('notes/plan.md') }),
    ]);
    expect(r.loneFiles).toEqual([]);
  });

  test('in a folder synced with a Cloud brain while signed out, a file sync holds still lands on that brain at the document', async () => {
    makeRoot();
    const handed = file('sync/wiki/plans/q3.md');
    const r = linkRig({
      signedIn: 'signed-out',
      owners: { [join(root, 'sync/wiki/plans')]: syncedWith(wiki, 'sync/wiki/plans') },
      synced: { [wiki]: { 'plans/q3.md': 'plans/q3.md' } },
    });
    await r.route({ kind: 'file', path: handed });
    expect(r.opened.map(({ target }) => target)).toEqual([
      {
        kind: 'brain',
        brain: cloudBrain(2),
        destination: { kind: 'doc', path: storedDocumentPath('plans/q3.md') },
      },
    ]);
    expect(r.loneFiles).toEqual([]);
  });

  test.each([
    [
      'that folder sync keeps on this computer',
      'sync/wiki/.claude/agents/helper.md',
      'sync/wiki/.claude/agents',
      {},
    ],
    [
      'whose page folder sync keeps in another file',
      'sync/wiki/plans/q3.mdx',
      'sync/wiki/plans',
      { 'plans/q3.md': 'plans/q3.md' },
    ],
  ])(
    'in a folder synced with a Cloud brain, a file %s opens alone in its own window and lands no brain',
    async (_name, relative, asked, kept) => {
      makeRoot();
      const handed = file(relative);
      const r = linkRig({
        owners: { [join(root, asked)]: syncedWith(wiki, asked) },
        synced: { [wiki]: kept },
      });
      await r.route({ kind: 'file', path: handed });
      expect(r.loneFiles).toEqual([handed]);
      expect(r.opened).toEqual([]);
    },
  );

  test.each([
    ['the background process is not answering', 'not-running'],
    ['folder sync is not running for that brain', 'not-bound'],
  ] as const)(
    'in a folder synced with a Cloud brain, when %s, a file opens alone in its own window and lands no brain',
    async (_name, syncRefusal) => {
      makeRoot();
      const handed = file('sync/wiki/plans/q3.md');
      const r = linkRig({
        owners: { [join(root, 'sync/wiki/plans')]: syncedWith(wiki, 'sync/wiki/plans') },
        syncRefusal,
      });
      await r.route({ kind: 'file', path: handed });
      expect(r.loneFiles).toEqual([handed]);
      expect(r.opened).toEqual([]);
    },
  );

  test.each<[string, (folder: string) => FolderOwnerLookup]>([
    ['outside any brain', (folder) => ({ kind: 'untied', asked: folder })],
    [
      'in a synced folder whose recorded Cloud address names no brain',
      (folder) => ({
        kind: 'cloud-folder',
        projectUrl: `${CLOUD_SERVER}/somewhere-else`,
        folder,
        asked: folder,
      }),
    ],
    ['whose folder cannot be read', () => ({ kind: 'unreadable', detail: 'EACCES' })],
  ])('%s, opens alone in its own window and sets nothing up', async (_name, answer) => {
    makeRoot();
    const handed = file('cloned/docs/readme.md');
    const folder = join(root, 'cloned/docs');
    const r = linkRig({
      owners: { [folder]: answer(folder) },
      openLoneFile: loneFileAsProductionAnswers,
    });
    r.core.openNewWindow();
    r.report(1, { kind: 'home', place: { host: 'device' } });
    await r.route({ kind: 'file', path: handed });
    expect(r.loneFiles).toEqual([handed]);
    expect(r.events).toEqual([{ kind: 'open', id: 1, target: null }]);
    expect(r.starts).toEqual([]);
  });

  test.each([
    ['that is missing', (): string => join(root, 'missing.md')],
    ['that is not Markdown', (): string => file('picture.png', 'png')],
  ])('%s is refused with a reason that names it, and nothing opens', async (_name, path) => {
    makeRoot();
    const handed = path();
    const r = linkRig();
    await r.route({ kind: 'file', path: handed });
    expect(r.refusedFiles).toEqual([{ path: handed, reason: expect.stringContaining(handed) }]);
    expect(r.events).toEqual([]);
    expect(r.loneFiles).toEqual([]);
  });

  test('outside any brain, a file whose own window fails to open is refused with a reason, and nothing lands or starts', async () => {
    makeRoot();
    const handed = file('notes/packing-list.md');
    const folder = join(root, 'notes');
    const r = linkRig({
      owners: { [folder]: { kind: 'untied', asked: folder } },
      openLoneFile: async () => {
        throw new Error('the single-file server did not start in time');
      },
    });
    r.core.openNewWindow();
    await expect(r.route({ kind: 'file', path: handed })).resolves.toBeUndefined();
    expect(r.loneFiles).toEqual([handed]);
    expect(r.refusedFiles).toEqual([
      {
        path: handed,
        reason: expect.stringContaining('ran into a problem while opening this file'),
      },
    ]);
    expect(r.events).toEqual([{ kind: 'open', id: 1, target: null }]);
    expect(r.starts).toEqual([]);
  });

  test('outside any brain, a file removed after the app classified it is refused with the reason that names the missing file, not a generic failure', async () => {
    makeRoot();
    const handed = file('notes/packing-list.md');
    const folder = join(root, 'notes');
    const r = linkRig({
      owners: { [folder]: { kind: 'untied', asked: folder } },
      openLoneFile: async (path) => {
        rmSync(path);
        return loneFileAsProductionAnswers(path);
      },
    });
    r.core.openNewWindow();
    await r.route({ kind: 'file', path: handed });
    expect(r.refusedFiles).toEqual([
      { path: handed, reason: expect.stringMatching(/^File not found: .*packing-list\.md$/) },
    ]);
    expect(r.events).toEqual([{ kind: 'open', id: 1, target: null }]);
    expect(r.starts).toEqual([]);
  });
});

describe('a file handed to the app inside a brain folder', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  const file = (relative: string, body = '# Title\n'): string => {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    return path;
  };
  const brainFolder = (): string => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-brain-file-')));
    file('brain/.openknowledge/config.yml', 'validation:\n  links: off\n');
    file('brain/.gitignore', 'ignored/\n');
    file('brain/.worktrees/.gitignore', '*\n');
    file('brain/drafts/.gitignore', '*\n');
    return join(root, 'brain');
  };

  const mentions = (pattern: string): string => `(?=[\\s\\S]*${pattern})`;
  const omits = (pattern: string): string => `(?![\\s\\S]*${pattern})`;
  const reasonNaming = (folder: string, ...claims: string[]) =>
    expect.stringMatching(
      new RegExp(
        `^${[...claims.map(escapeRegExp), `${escapeRegExp(folder)}(?![\\\\/])`]
          .map(mentions)
          .join('')}`,
      ),
    );
  const GIT_RULE = escapeRegExp('A Git ignore rule matches this file or a folder it is in.');
  const BUILT_IN_RULE = escapeRegExp(
    "OpenKnowledge's own rules skip this file or a folder it is in, and no Git ignore rule can bring it back.",
  );
  const REMEDY = escapeRegExp('Remove that rule to open it.');
  const SYNC_WARNING = escapeRegExp(
    'removing that rule also makes folder sync send it to that brain',
  );
  const leftOutReasonNaming = (
    folder: string,
    leftOutBy: 'git rule' | 'built-in rule',
    adds: 'remedy' | 'sync warning' | 'nothing',
  ) =>
    expect.stringMatching(
      new RegExp(
        `^${[
          mentions(`${escapeRegExp(folder)}(?![\\\\/])`),
          mentions('leaves this file out'),
          (leftOutBy === 'git rule' ? mentions : omits)(GIT_RULE),
          (leftOutBy === 'built-in rule' ? mentions : omits)(BUILT_IN_RULE),
          (adds === 'remedy' ? mentions : omits)(REMEDY),
          (adds === 'sync warning' ? mentions : omits)(SYNC_WARNING),
        ].join('')}`,
      ),
    );

  const excluded = [
    [
      'in a worktree excluded by both Git and the brain',
      '.worktrees/feature/docs/sequence.md',
      'built-in rule',
    ],
    ["in a folder the brain's .gitignore lists", 'ignored/doc.md', 'git rule'],
    ['in a folder whose own .gitignore ignores everything in it', 'drafts/doc.md', 'git rule'],
    ['in a folder every brain skips', 'node_modules/pkg/readme.md', 'built-in rule'],
  ] as const;
  const owners = [
    [
      'a brain on this computer',
      (brain: string, asked: string): FolderOwnerLookup => ({
        kind: 'local-brain',
        projectId: brainId(1),
        folder: brain,
        asked,
      }),
      'remedy',
    ],
    [
      'a folder marked as a brain that this computer has not recorded',
      (_brain: string, asked: string): FolderOwnerLookup => ({ kind: 'untied', asked }),
      'nothing',
    ],
    [
      'a folder synced with a Cloud brain that is also a brain folder',
      (brain: string, asked: string): FolderOwnerLookup => ({
        kind: 'cloud-folder',
        projectUrl: `${CLOUD_SERVER}/brains/${brainId(2)}`,
        folder: brain,
        asked,
      }),
      'sync warning',
    ],
  ] as const;

  test.each(
    owners.flatMap(([ownerName, owner, addsForGitRule]) =>
      excluded.map(
        ([where, relative, leftOutBy]) =>
          [
            ownerName,
            where,
            relative,
            owner,
            leftOutBy,
            leftOutBy === 'git rule' ? addsForGitRule : 'nothing',
          ] as const,
      ),
    ),
  )(
    'in %s, a file %s is refused with a reason, and nothing opens or starts',
    async (_ownerName, _where, relative, owner, leftOutBy, adds) => {
      const brain = brainFolder();
      const handed = file(`brain/${relative}`);
      const asked = dirname(handed);
      const r = linkRig({
        owners: { [asked]: owner(brain, asked) },
        openLoneFile: loneFileAsProductionAnswers,
      });
      await r.route({ kind: 'file', path: handed });
      expect(r.refusedFiles).toEqual([
        { path: handed, reason: leftOutReasonNaming(brain, leftOutBy, adds) },
      ]);
      expect(r.events).toEqual([]);
      expect(r.starts).toEqual([]);
    },
  );

  test('in a brain folder nested inside a folder synced with a Cloud brain, a file the nested brain leaves out is refused with a reason that claims neither upload nor a way to open it, and nothing lands or starts', async () => {
    const synced = brainFolder();
    file('brain/sub/.openknowledge/config.yml', 'validation:\n  links: off\n');
    file('brain/sub/.gitignore', 'drafts/\n');
    const handed = file('brain/sub/drafts/doc.md');
    const asked = dirname(handed);
    const r = linkRig({
      owners: {
        [asked]: {
          kind: 'cloud-folder',
          projectUrl: `${CLOUD_SERVER}/brains/${brainId(2)}`,
          folder: synced,
          asked,
        },
      },
      openLoneFile: loneFileAsProductionAnswers,
    });
    await r.route({ kind: 'file', path: handed });
    expect(r.refusedFiles).toEqual([
      { path: handed, reason: leftOutReasonNaming(join(synced, 'sub'), 'git rule', 'nothing') },
    ]);
    expect(r.events).toEqual([]);
    expect(r.starts).toEqual([]);
  });

  test.each([
    ['in an ordinary folder', 'notes/plan.md', 'notes/plan.md'],
    [
      'in a dot-folder nothing ignores',
      '.hiddenx/threads/u/hidden-doc.md',
      '.hiddenx/threads/u/hidden-doc.md',
    ],
  ])(
    'in a brain on this computer that ignores other folders, a file %s lands on that brain at the document',
    async (_where, relative, path) => {
      const brain = brainFolder();
      const handed = file(`brain/${relative}`);
      const asked = dirname(handed);
      const r = linkRig({
        owners: { [asked]: { kind: 'local-brain', projectId: brainId(1), folder: brain, asked } },
        openLoneFile: loneFileAsProductionAnswers,
      });
      await r.route({ kind: 'file', path: handed });
      expect(r.opened.map(({ target }) => target)).toEqual([
        localTarget(1, { kind: 'doc', path: storedDocumentPath(path) }),
      ]);
      expect(r.refusedFiles).toEqual([]);
    },
  );

  test('in a brain on this computer, a skill in an editor folder the brain otherwise skips lands on that brain at the document', async () => {
    const brain = brainFolder();
    const handed = file(
      'brain/.claude/skills/demo/SKILL.md',
      '---\nname: demo\ndescription: A demo skill.\n---\n# Demo\n',
    );
    const asked = dirname(handed);
    const r = linkRig({
      owners: { [asked]: { kind: 'local-brain', projectId: brainId(1), folder: brain, asked } },
      openLoneFile: loneFileAsProductionAnswers,
    });
    await r.route({ kind: 'file', path: handed });
    expect(r.opened.map(({ target }) => target)).toEqual([
      localTarget(1, { kind: 'doc', path: storedDocumentPath('.claude/skills/demo/SKILL.md') }),
    ]);
    expect(r.refusedFiles).toEqual([]);
  });

  test('in a brain on this computer, a file the brain ignores opened for a link reports refused, with no dialog, and nothing opens or starts', async () => {
    const brain = brainFolder();
    const linked = file('brain/.worktrees/feature/docs/sequence.md');
    const asked = dirname(linked);
    const r = linkRig({
      owners: { [asked]: { kind: 'local-brain', projectId: brainId(1), folder: brain, asked } },
      openLoneFile: loneFileAsProductionAnswers,
    });
    expect(await r.openMarkdownFile(linked)).toEqual({ kind: 'not-opened', reason: 'refused' });
    expect(r.refusedFiles).toEqual([]);
    expect(r.events).toEqual([]);
    expect(r.starts).toEqual([]);
  });

  test("in a folder marked as a brain that this computer has not recorded, a file the brain serves sets nothing up: This Mac's Home names the brain's folder, and the window in use is left alone", async () => {
    const brain = brainFolder();
    const handed = file('brain/notes/idea.md');
    const asked = dirname(handed);
    const r = linkRig({
      owners: {
        [asked]: { kind: 'untied', asked },
        [brain]: { kind: 'untied', asked: brain },
      },
      openLoneFile: loneFileAsProductionAnswers,
    });
    r.core.openNewWindow();
    r.report(1, { kind: 'brain', brain: localBrainRef(5), name: 'Busy' });
    await r.route({ kind: 'file', path: handed });
    expect(r.opened.map(({ target }) => target)).toEqual([
      null,
      { kind: 'this-mac-home', arrival: { kind: 'folder-not-a-brain', folder: brain } },
    ]);
    expect(r.sent()).toEqual([]);
    expect(r.starts).toEqual([]);
    expect(r.refusedFiles).toEqual([]);
  });

  const unreadableHere = (folder: string): WindowTarget => ({
    kind: 'this-mac-home',
    arrival: { kind: 'folder-unreadable', folder },
  });

  test.each<
    [string, (brain: string, asked: string) => FolderOwnerLookup, (asked: string) => WindowTarget]
  >([
    [
      'in a synced folder whose recorded Cloud address names no brain',
      (_brain, asked) => ({
        kind: 'cloud-folder',
        projectUrl: `${CLOUD_SERVER}/somewhere-else`,
        folder: asked,
        asked,
      }),
      unreadableHere,
    ],
    [
      'whose folder cannot be read',
      () => ({ kind: 'unreadable', detail: 'EACCES' }),
      unreadableHere,
    ],
  ])(
    'a file in a brain folder %s lands what a link to its folder lands, not the notice that the folder is not a brain',
    async (_name, owner, expected) => {
      const brain = brainFolder();
      const handed = file('brain/notes/idea.md');
      const asked = dirname(handed);
      const r = linkRig({
        owners: { [asked]: owner(brain, asked) },
        openLoneFile: loneFileAsProductionAnswers,
      });
      await r.route({ kind: 'file', path: handed });
      expect(r.opened.map(({ target }) => target)).toEqual([expected(asked)]);
      expect(r.refusedFiles).toEqual([]);
      expect(r.starts).toEqual([]);
    },
  );

  test('inside a brain on this computer, a file in a brain folder this computer has not recorded is refused with a reason naming both folders and offering no import, and nothing lands or starts', async () => {
    const outer = brainFolder();
    file('brain/sub/.openknowledge/config.yml', 'validation:\n  links: off\n');
    const handed = file('brain/sub/notes/doc.md');
    const asked = dirname(handed);
    const r = linkRig({
      owners: {
        [asked]: { kind: 'local-brain', projectId: brainId(1), folder: outer, asked },
      },
      openLoneFile: loneFileAsProductionAnswers,
    });
    await r.route({ kind: 'file', path: handed });
    expect(r.opened).toEqual([]);
    expect(r.refusedFiles).toEqual([
      {
        path: handed,
        reason: reasonNaming(
          join(outer, 'sub'),
          "isn't a brain on this device",
          'leaves out the brain folders inside it',
        ),
      },
    ]);
    expect(r.refusedFiles[0]?.reason).toContain(`inside the brain folder ${outer}.`);
    expect(r.starts).toEqual([]);
  });

  test.each<
    [string, 'not-in-folder' | 'not-running', string, (synced: string) => readonly string[]]
  >([
    [
      'that sync holds no page for',
      'not-in-folder',
      'brain',
      () => ['has not confirmed that this file is in its cloud brain'],
    ],
    [
      'while folder sync cannot answer for it',
      'not-running',
      'brain',
      () => ['has not confirmed that this file is in its cloud brain'],
    ],
    [
      'in a brain folder nested inside the synced folder that this computer has not recorded',
      'not-in-folder',
      'brain/sub',
      (synced) => [
        "isn't a brain on this device",
        'leaves out the brain folders inside it',
        `inside the brain folder ${synced}.`,
      ],
    ],
  ])(
    'in a folder synced with a Cloud brain that is also a brain folder, a file %s is refused with a reason, and nothing lands or starts',
    async (_name, syncAnswer, markedFolder, claims) => {
      const brain = brainFolder();
      file(`${markedFolder}/.openknowledge/config.yml`, 'validation:\n  links: off\n');
      const handed = file(`${markedFolder}/notes/doc.md`);
      const asked = dirname(handed);
      const r = linkRig({
        owners: {
          [asked]: {
            kind: 'cloud-folder',
            projectUrl: `${CLOUD_SERVER}/brains/${brainId(2)}`,
            folder: brain,
            asked,
          },
        },
        ...(syncAnswer === 'not-running' ? { syncRefusal: syncAnswer } : {}),
        openLoneFile: loneFileAsProductionAnswers,
      });
      r.core.openNewWindow();
      r.report(1, { kind: 'brain', brain: cloudBrainRef(2), name: 'Wiki' });
      await r.route({ kind: 'file', path: handed });
      expect(r.refusedFiles).toEqual([
        {
          path: handed,
          reason: reasonNaming(join(root, markedFolder), ...claims(brain)),
        },
      ]);
      expect(r.events).toEqual([{ kind: 'open', id: 1, target: null }]);
      expect(r.sent()).toEqual([]);
      expect(r.starts).toEqual([]);
    },
  );

  const inABrainHere = (brain: string, asked: string): FolderOwnerLookup => ({
    kind: 'local-brain',
    projectId: brainId(1),
    folder: brain,
    asked,
  });
  const inAnUnrecordedBrainFolder = (_brain: string, asked: string): FolderOwnerLookup => ({
    kind: 'untied',
    asked,
  });

  test.each<[string, (brain: string, asked: string) => FolderOwnerLookup]>([
    ['in a brain on this computer', inABrainHere],
    ['in a brain folder this computer has not recorded', inAnUnrecordedBrainFolder],
  ])(
    'a file %s whose brain file check is still waiting when the app quits lands nothing, starts no brain, opens no window of its own and shows no dialog',
    async (_place, owner) => {
      const brain = brainFolder();
      const handed = file('brain/notes/plan.md');
      const asked = dirname(handed);
      const check = brainFileCheckThatNeverAnswers();
      const r = linkRig({
        owners: { [asked]: owner(brain, asked) },
        judgeBrainFile: check.judgeBrainFile,
        openLoneFile: loneFileAsProductionAnswers,
      });
      const routing = r.route({ kind: 'file', path: handed });
      expect(
        await Promise.race([check.asked.then(() => 'asked'), routing.then(() => 'ended')]),
      ).toBe('asked');
      check.quit();
      await routing;
      expect(check.answers).toEqual([{ kind: 'stopped' }]);
      expect(r.events).toEqual([]);
      expect(r.starts).toEqual([]);
      expect(r.loneFiles).toEqual([]);
      expect(r.refusedFiles).toEqual([]);
    },
  );

  test.each<
    [
      string,
      (brain: string, asked: string) => FolderOwnerLookup,
      (brain: string) => readonly WindowTarget[],
      number,
    ]
  >([
    [
      'in a brain on this computer',
      inABrainHere,
      () => [localTarget(1, { kind: 'doc', path: storedDocumentPath('notes/plan.md') })],
      0,
    ],
    [
      'in a brain folder this computer has not recorded',
      inAnUnrecordedBrainFolder,
      (brain) => [
        { kind: 'this-mac-home', arrival: { kind: 'folder-not-a-brain', folder: brain } },
      ],
      1,
    ],
  ])(
    'a file %s whose brain file check misses its deadline goes on as when the brain cannot decide',
    async (_place, owner, landed, loneFileOpenings) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const brain = brainFolder();
      const handed = file('brain/notes/plan.md');
      const asked = dirname(handed);
      const check = brainFileCheckThatNeverAnswers();
      const r = linkRig({
        owners: { [asked]: owner(brain, asked) },
        judgeBrainFile: check.judgeBrainFile,
        openLoneFile: loneFileAsProductionAnswers,
      });
      const routing = r.route({ kind: 'file', path: handed });
      expect(
        await Promise.race([check.asked.then(() => 'asked'), routing.then(() => 'ended')]),
      ).toBe('asked');
      await vi.advanceTimersByTimeAsync(BRAIN_FILE_JUDGE_DEADLINE_MS);
      await routing;
      expect(check.answers).toMatchObject([{ kind: 'undecided', cause: { reason: 'deadline' } }]);
      expect(r.opened.map(({ target }) => target)).toEqual(landed(brain));
      expect(r.loneFiles).toHaveLength(loneFileOpenings);
      expect(r.refusedFiles).toEqual([]);
    },
  );

  test('in a brain on this computer whose ignore rules hold a very long wildcard rule that misses the file, a file lands on that brain at the document', async () => {
    const brain = brainFolder();
    file('brain/.gitignore', `${'a'.repeat(34_000)}*\n`);
    const handed = file('brain/notes/plan.md');
    const asked = dirname(handed);
    expect(await judgeBrainFile(brain, handed)).toEqual({ kind: 'not-ignored' });
    const r = linkRig({
      owners: { [asked]: { kind: 'local-brain', projectId: brainId(1), folder: brain, asked } },
      openLoneFile: loneFileAsProductionAnswers,
    });
    await r.route({ kind: 'file', path: handed });
    expect(r.opened.map(({ target }) => target)).toEqual([
      localTarget(1, { kind: 'doc', path: storedDocumentPath('notes/plan.md') }),
    ]);
    expect(r.refusedFiles).toEqual([]);
  });
});

describe('a Markdown file opened for a link reports whether anything opened', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  const file = (relative: string, body = '# Title\n'): string => {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    return path;
  };
  const makeRoot = () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-link-open-')));
  };

  test('a file outside any brain opens alone in its own window and reports opened', async () => {
    makeRoot();
    const linked = file('notes/packing-list.md');
    const folder = join(root, 'notes');
    const r = linkRig({ owners: { [folder]: { kind: 'untied', asked: folder } } });
    expect(await r.openMarkdownFile(linked)).toEqual({ kind: 'opened' });
    expect(r.loneFiles).toEqual([linked]);
    expect(r.refusedFiles).toEqual([]);
  });

  test('a file outside any brain passes on the opened answer of the lone-file opener it is handed to, and lands no brain', async () => {
    makeRoot();
    const linked = file('notes/packing-list.md');
    const folder = join(root, 'notes');
    const broughtForward: string[] = [];
    const r = linkRig({
      owners: { [folder]: { kind: 'untied', asked: folder } },
      openLoneFile: async (opened) => {
        broughtForward.push(opened);
        return { kind: 'opened' };
      },
    });
    expect(await r.openMarkdownFile(linked)).toEqual({ kind: 'opened' });
    expect(broughtForward).toEqual([linked]);
    expect(r.opened).toEqual([]);
  });

  test('a file inside a registered brain lands that brain at the page and reports opened', async () => {
    makeRoot();
    const linked = file('brain/notes/plan.md');
    const r = linkRig({
      owners: {
        [join(root, 'brain/notes')]: {
          kind: 'local-brain',
          projectId: brainId(1),
          folder: join(root, 'brain'),
          asked: join(root, 'brain/notes'),
        },
      },
    });
    expect(await r.openMarkdownFile(linked)).toEqual({ kind: 'opened' });
    expect(r.opened.map(({ target }) => target)).toEqual([
      localTarget(1, { kind: 'doc', path: storedDocumentPath('notes/plan.md') }),
    ]);
    expect(r.starts.map(({ folder }) => folder)).toEqual([join(root, 'brain')]);
    expect(r.loneFiles).toEqual([]);
  });

  test('a file inside a folder synced with a Cloud brain lands that brain at the page and reports opened', async () => {
    makeRoot();
    const linked = file('sync/wiki/plans/q3.md');
    const r = linkRig({
      owners: {
        [join(root, 'sync/wiki/plans')]: {
          kind: 'cloud-folder',
          projectUrl: `${CLOUD_SERVER}/brains/${brainId(2)}`,
          folder: join(root, 'sync/wiki'),
          asked: join(root, 'sync/wiki/plans'),
        },
      },
      synced: { [`${CLOUD_SERVER}/brains/${brainId(2)}`]: { 'plans/q3.md': 'plans/q3.md' } },
    });
    expect(await r.openMarkdownFile(linked)).toEqual({ kind: 'opened' });
    expect(r.opened.map(({ target }) => target)).toEqual([
      {
        kind: 'brain',
        brain: cloudBrain(2),
        destination: { kind: 'doc', path: storedDocumentPath('plans/q3.md') },
      },
    ]);
    expect(r.loneFiles).toEqual([]);
  });

  test('a file in a folder marked as a brain but not registered reports not opened, with no dialog', async () => {
    makeRoot();
    file('marked/.openknowledge/config.yml', 'validation:\n  links: off\n');
    const linked = file('marked/idea.md');
    const folder = join(root, 'marked');
    const r = linkRig({
      owners: { [folder]: { kind: 'untied', asked: folder } },
      openLoneFile: async () => ({ kind: 'inside-brain-folder', folder }),
    });
    expect(await r.openMarkdownFile(linked)).toEqual({
      kind: 'not-opened',
      reason: 'unregistered-brain-folder',
    });
    expect(r.refusedFiles).toEqual([]);
    expect(r.events).toEqual([]);
  });

  test('a lone-file window whose server fails to start reports failed, with no dialog', async () => {
    makeRoot();
    const linked = file('notes/packing-list.md');
    const folder = join(root, 'notes');
    const r = linkRig({
      owners: { [folder]: { kind: 'untied', asked: folder } },
      openLoneFile: async () => {
        throw new Error('the single-file server did not start in time');
      },
    });
    expect(await r.openMarkdownFile(linked)).toEqual({ kind: 'not-opened', reason: 'failed' });
    expect(r.refusedFiles).toEqual([]);
    expect(r.events).toEqual([]);
  });

  test.each([
    ['that is missing', (): string => join(root, 'missing.md')],
    ['that is not Markdown', (): string => file('picture.png', 'png')],
  ])(
    'a file %s reports refused without the dialog that names its path, and nothing opens',
    async (_name, path) => {
      makeRoot();
      const linked = path();
      const r = linkRig();
      expect(await r.openMarkdownFile(linked)).toEqual({ kind: 'not-opened', reason: 'refused' });
      expect(r.refusedFiles).toEqual([]);
      expect(r.events).toEqual([]);
      expect(r.loneFiles).toEqual([]);
    },
  );
});

describe('links that change no brain', () => {
  test('a settings link opens settings, at the section it names', async () => {
    const r = linkRig();
    await r.route({ kind: 'settings', section: 'background-process' });
    await r.route({ kind: 'settings' });
    expect(r.settings).toEqual(['background-process', undefined]);
    expect(r.events).toEqual([]);
  });

  test('the bug report link opens the app’s Report a Problem dialog without touching a brain', async () => {
    const r = linkRig();
    await r.route({ kind: 'report-bug' });
    expect(r.bugReports()).toBe(1);
    expect(r.events).toEqual([]);
    expect(r.opened).toEqual([]);
  });

  test('the sign-in link starts the app’s own Cloud sign-in without touching a brain', async () => {
    const r = linkRig();
    await r.route({ kind: 'sign-in' });
    expect(r.signIns()).toBe(1);
    expect(r.agentSignIns()).toBe(0);
    expect(r.events).toEqual([]);
    expect(r.opened).toEqual([]);
  });

  test('New Window from the Dock or taskbar opens a window with no target', async () => {
    const r = linkRig();
    await r.route({ kind: 'new-window' });
    expect(r.opened.map(({ target }) => target)).toEqual([null]);
  });

  test('the reveal link brings the app forward without touching a brain', async () => {
    const r = linkRig();
    await r.route({ kind: 'reveal' });
    expect(r.reveals()).toBe(1);
    expect(r.agentSignIns()).toBe(0);
    expect(r.events).toEqual([]);
    expect(r.opened).toEqual([]);
  });

  test('the agent sign-in link signs agents in without touching a window, and brings the app forward when it cannot', async () => {
    const signsIn = linkRig();
    await signsIn.route({ kind: 'agent-sign-in' });
    expect(signsIn.agentSignIns()).toBe(1);
    expect(signsIn.reveals()).toBe(0);
    expect(signsIn.events).toEqual([]);

    const cannot = linkRig({ agentsSignIn: false });
    await cannot.route({ kind: 'agent-sign-in' });
    expect(cannot.reveals()).toBe(1);
    expect(cannot.events).toEqual([]);
  });
});
