import { EventEmitter } from 'node:events';
import fs, { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { BrowserWindow, MessageBoxOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createLinkDestinationPrompt } from './link-destination-dialog.ts';
import { translateEnglish } from './menu-translator.ts';
import {
  type AppLink,
  type FileOrFolderLink,
  type LinkLocation,
  registerProtocolHandler,
} from './url-scheme.ts';

const NOTHING_TRUSTED = {
  names: () => [],
  canRemember: () => false,
  remember: async () => {},
};

vi.mock('node:path', async () => {
  const actual = await vi.importActual<typeof import('node:path')>('node:path');
  return { ...actual.win32, default: actual.win32 };
});

const HOST = 'fileserver.example';
const computer: LinkLocation = { kind: 'computer', name: HOST };
const executable = 'C:\\Program Files\\OpenKnowledge\\OpenKnowledge.exe';

type RemoteForm = {
  readonly form: string;
  readonly file: string;
  readonly folder: string;
  readonly routedFile: string;
  readonly routedFolder: string;
};

const share = '\\\\fileserver.example\\share';
const longShare = '\\\\?\\UNC\\fileserver.example\\share';
const deviceShare = '\\\\.\\UNC\\fileserver.example\\share';
const webShare = '\\\\fileserver.example@SSL\\DavWWWRoot';

const backslashShare: RemoteForm = {
  form: 'backslash share',
  file: `${share}\\notes.md`,
  folder: `${share}\\team`,
  routedFile: `${share}\\notes.md`,
  routedFolder: `${share}\\team`,
};

const remoteForms: readonly RemoteForm[] = [
  backslashShare,
  {
    form: 'forward-slash share',
    file: '//fileserver.example/share/notes.md',
    folder: '//fileserver.example/share/team',
    routedFile: `${share}\\notes.md`,
    routedFolder: `${share}\\team`,
  },
  {
    form: 'mixed-slash share',
    file: '/\\fileserver.example\\share\\notes.md',
    folder: '/\\fileserver.example\\share\\team',
    routedFile: `${share}\\notes.md`,
    routedFolder: `${share}\\team`,
  },
  {
    form: 'long-path share',
    file: `${longShare}\\notes.md`,
    folder: `${longShare}\\team`,
    routedFile: `${longShare}\\notes.md`,
    routedFolder: `${longShare}\\team`,
  },
  {
    form: 'device-path share',
    file: `${deviceShare}\\notes.md`,
    folder: `${deviceShare}\\team`,
    routedFile: `${deviceShare}\\notes.md`,
    routedFolder: `${deviceShare}\\team`,
  },
  {
    form: 'web-folder share',
    file: `${webShare}\\notes.md`,
    folder: `${webShare}\\team`,
    routedFile: `${webShare}\\notes.md`,
    routedFolder: `${webShare}\\team`,
  },
];

type LinkCase = {
  readonly name: string;
  readonly url: (form: RemoteForm) => string;
  readonly expected: (form: RemoteForm) => AppLink;
};

const linkKinds: readonly LinkCase[] = [
  {
    name: 'file link',
    url: ({ file }) => `openknowledge://open?file=${encodeURIComponent(file)}`,
    expected: ({ routedFile }) => ({ kind: 'file', path: routedFile }),
  },
  {
    name: 'brain folder link',
    url: ({ folder }) => `openknowledge://open?brain=${encodeURIComponent(folder)}`,
    expected: ({ routedFolder }) => ({ kind: 'folder', folder: routedFolder }),
  },
  {
    name: 'project link',
    url: ({ folder }) => `openknowledge://open?project=${encodeURIComponent(folder)}&path=notes.md`,
    expected: ({ routedFolder }) => ({
      kind: 'folder',
      folder: routedFolder,
      destination: { kind: 'doc', path: 'notes.md' },
    }),
  },
];

const remoteCases = remoteForms.flatMap((form) =>
  linkKinds.map((kind) => ({ label: `${kind.name}, ${form.form}`, form, kind })),
);

const kindCases = linkKinds.map((kind) => ({ label: kind.name, kind }));

type Patchable = Record<string, unknown>;

const lookups: string[] = [];
const restores: (() => void)[] = [];

function watch(target: object, name: string, label: string): void {
  const holder = target as Patchable;
  const original = holder[name];
  if (typeof original !== 'function') return;
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const subject = String(args[0]);
    if (subject.includes(HOST)) lookups.push(`${label}(${subject})`);
    return Reflect.apply(original, this, args);
  };
  Object.assign(wrapped, original);
  holder[name] = wrapped;
  restores.push(() => {
    holder[name] = original;
  });
}

function watchFilesystem(): void {
  const names = [
    'existsSync',
    'statSync',
    'lstatSync',
    'realpathSync',
    'accessSync',
    'openSync',
    'readFileSync',
    'readdirSync',
    'stat',
    'lstat',
    'realpath',
    'access',
    'open',
    'readFile',
    'readdir',
  ];
  for (const name of names) watch(fs, name, `fs.${name}`);
  watch(fs.realpathSync, 'native', 'fs.realpathSync.native');
  watch(fs.realpath, 'native', 'fs.realpath.native');
  for (const name of ['stat', 'lstat', 'realpath', 'access', 'open', 'readFile', 'readdir']) {
    watch(fs.promises, name, `fs.promises.${name}`);
  }
  syncBuiltinESMExports();
  existsSync(`${HOST}-probe`);
  expect(lookups).toEqual([`fs.existsSync(${HOST}-probe)`]);
  lookups.length = 0;
}

beforeEach(() => {
  lookups.length = 0;
  watchFilesystem();
});

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  syncBuiltinESMExports();
});

function makeHandler(argv: readonly string[] = [executable], platform: NodeJS.Platform = 'win32') {
  const events = new EventEmitter();
  const routed: AppLink[] = [];
  const answers: PromiseWithResolvers<boolean>[] = [];
  const confirmLinkDestination = vi.fn((_link: FileOrFolderLink, _location: LinkLocation) => {
    const answer = Promise.withResolvers<boolean>();
    answers.push(answer);
    return answer.promise;
  });
  const control = registerProtocolHandler({
    app: {
      on: events.on.bind(events),
      whenReady: () => new Promise<void>(() => undefined),
      isPackaged: true,
      setAsDefaultProtocolClient: () => true,
      removeAsDefaultProtocolClient: () => true,
    },
    routeLink: (link) => {
      routed.push(link);
    },
    confirmLinkDestination,
    getInitialArgv: () => argv,
    platform,
    cloudProjects: true,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    setTimeout: () => undefined,
  });
  return {
    control,
    routed,
    confirmLinkDestination,
    answer: async (approved: boolean) => {
      const pending = answers.shift();
      expect(pending).toBeDefined();
      pending?.resolve(approved);
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    secondInstance: (args: readonly string[]) => events.emit('second-instance', {}, args),
    openUrl: (url: string) => events.emit('open-url', { preventDefault: () => undefined }, url),
  };
}

describe('on macOS and Linux a link to another computer opens without asking', () => {
  type Handler = ReturnType<typeof makeHandler>;
  const deliveries = [
    { platform: 'darwin', deliver: (h: Handler, url: string) => h.openUrl(url) },
    {
      platform: 'linux',
      deliver: (h: Handler, url: string) => h.secondInstance([executable, url]),
    },
  ] as const;
  test.each(
    kindCases.flatMap(({ label, kind }) =>
      deliveries.map((delivery) => ({ label, kind, ...delivery })),
    ),
  )('$platform $label', ({ kind, platform, deliver }) => {
    const h = makeHandler([executable], platform);
    h.control.drainQueuedUrls();
    deliver(h, kind.url(backslashShare));
    expect(h.routed).toEqual([kind.expected(backslashShare)]);
    expect(h.confirmLinkDestination).not.toHaveBeenCalled();
  });
});

describe('a link from another app that points to another computer asks first', () => {
  test.each(remoteCases)(
    'second-instance $label: nothing is routed or looked up until approved, then the link routes',
    async ({ form, kind }) => {
      const h = makeHandler();
      h.control.drainQueuedUrls();
      h.secondInstance([executable, kind.url(form)]);
      expect(h.routed).toEqual([]);
      await vi.waitFor(() => expect(h.confirmLinkDestination).toHaveBeenCalledTimes(1));
      expect(h.routed).toEqual([]);
      expect(lookups).toEqual([]);
      await h.answer(true);
      await vi.waitFor(() => expect(h.routed).toEqual([kind.expected(form)]));
    },
  );

  test.each(kindCases)(
    'cold-start $label queued before the app is ready asks when drained and routes only once approved',
    async ({ kind }) => {
      const h = makeHandler([executable, kind.url(backslashShare)]);
      expect(h.routed).toEqual([]);
      h.control.drainQueuedUrls();
      expect(h.routed).toEqual([]);
      await vi.waitFor(() => expect(h.confirmLinkDestination).toHaveBeenCalledTimes(1));
      expect(h.routed).toEqual([]);
      expect(lookups).toEqual([]);
      await h.answer(true);
      await vi.waitFor(() => expect(h.routed).toEqual([kind.expected(backslashShare)]));
    },
  );

  test('second-instance file link to a share reached through the system device namespace: nothing is routed or looked up until approved, then the link routes', async () => {
    const file = `\\\\?\\GLOBALROOT\\Device\\Mup\\${HOST}\\share\\notes.md`;
    const h = makeHandler();
    h.control.drainQueuedUrls();
    h.secondInstance([executable, `openknowledge://open?file=${encodeURIComponent(file)}`]);
    expect(h.routed).toEqual([]);
    await vi.waitFor(() => expect(h.confirmLinkDestination).toHaveBeenCalledTimes(1));
    expect(h.routed).toEqual([]);
    expect(lookups).toEqual([]);
    await h.answer(true);
    await vi.waitFor(() => expect(h.routed).toEqual([{ kind: 'file', path: file }]));
  });

  test.each([
    ...remoteForms.map(({ form, file }) => ({ form, file, shown: computer })),
    {
      form: 'system device namespace share',
      file: `\\\\?\\GLOBALROOT\\Device\\Mup\\${HOST}\\share\\notes.md`,
      shown: computer,
    },
    {
      form: 'device-path device namespace share',
      file: `\\\\.\\GLOBALROOT\\Device\\Mup\\${HOST}\\share\\notes.md`,
      shown: computer,
    },
    {
      form: 'device namespace share through a named redirector',
      file: `\\\\?\\GLOBALROOT\\Device\\Mup\\;LanmanRedirector\\${HOST}\\share\\notes.md`,
      shown: computer,
    },
    {
      form: 'share through a named file-sharing redirector',
      file: `\\\\;LanmanRedirector\\${HOST}\\share\\notes.md`,
      shown: computer,
    },
    {
      form: 'share through a named web redirector',
      file: `\\\\;WebDavRedirector\\${HOST}\\share\\notes.md`,
      shown: computer,
    },
    {
      form: 'web folder reached through the system device namespace',
      file: `\\\\?\\UNC\\${HOST}@SSL\\DavWWWRoot\\notes.md`,
      shown: computer,
    },
    {
      form: 'web folder on a port',
      file: `\\\\${HOST}@SSL@8443\\DavWWWRoot\\notes.md`,
      shown: computer,
    },
    {
      form: 'share on a computer whose name only starts with that name',
      file: `\\\\${HOST}@other\\share\\notes.md`,
      shown: { kind: 'computer', name: `${HOST}@other` },
    },
    {
      form: 'share reached through the system device namespace on a computer whose name only starts with that name',
      file: `\\\\?\\UNC\\${HOST}@other\\share\\notes.md`,
      shown: { kind: 'computer', name: `${HOST}@other` },
    },
    {
      form: 'device path the rules do not recognize',
      file: '\\\\?\\Volume{0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0}\\notes.md',
      shown: { kind: 'unrecognized' },
    },
  ])('the prompt for a $form is given the place the link points to', async ({ file, shown }) => {
    const h = makeHandler();
    h.control.drainQueuedUrls();
    h.secondInstance([executable, `openknowledge://open?file=${encodeURIComponent(file)}`]);
    await vi.waitFor(() => expect(h.confirmLinkDestination).toHaveBeenCalledTimes(1));
    expect(h.confirmLinkDestination.mock.calls[0]?.[1]).toEqual(shown);
    await h.answer(false);
  });

  test.each([
    { form: 'named file-sharing redirector', folder: `\\\\;LanmanRedirector\\${HOST}\\share` },
    {
      form: 'named file-sharing redirector with a trailing separator',
      folder: `\\\\;LanmanRedirector\\${HOST}\\share\\`,
    },
    { form: 'named web redirector', folder: `\\\\;WebDavRedirector\\${HOST}\\share` },
    {
      form: 'named web redirector with a trailing separator',
      folder: `\\\\;WebDavRedirector\\${HOST}\\share\\`,
    },
  ])(
    'the prompt for a brain folder link to a share root through a $form names the computer',
    async ({ folder }) => {
      const h = makeHandler();
      h.control.drainQueuedUrls();
      h.secondInstance([executable, `openknowledge://open?brain=${encodeURIComponent(folder)}`]);
      await vi.waitFor(() => expect(h.confirmLinkDestination).toHaveBeenCalledTimes(1));
      expect(h.confirmLinkDestination.mock.calls[0]?.[1]).toEqual(computer);
      await h.answer(false);
    },
  );

  test('the prompt for a long link through the system device namespace shows the whole name of a computer with a long name', async () => {
    const longHost = `fileserver.${'a'.repeat(63)}.${'b'.repeat(50)}.other.example`;
    const file = `\\\\?\\GLOBALROOT\\Device\\Mup\\${longHost}\\share\\${'team\\'.repeat(30)}notes.md`;
    const h = makeHandler();
    h.control.drainQueuedUrls();
    h.secondInstance([executable, `openknowledge://open?file=${encodeURIComponent(file)}`]);
    await vi.waitFor(() => expect(h.confirmLinkDestination).toHaveBeenCalledTimes(1));
    const messages: (string | undefined)[] = [];
    const prompt = createLinkDestinationPrompt({
      dialog: {
        showMessageBox: async (
          first: BrowserWindow | MessageBoxOptions,
          second?: MessageBoxOptions,
        ) => {
          messages.push((second ?? (first as MessageBoxOptions)).message);
          return { response: 1, checkboxChecked: false };
        },
      },
      translate: () => translateEnglish,
      parent: () => null,
      productName: 'OpenKnowledge',
      trustedComputers: NOTHING_TRUSTED,
    });
    const call = h.confirmLinkDestination.mock.calls[0];
    if (call === undefined) throw new Error('the link did not ask before opening');
    await prompt(...call);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(longHost);
    await h.answer(false);
  });

  test.each([
    {
      form: 'a web folder reached through the system device namespace',
      file: `\\\\?\\UNC\\${HOST}@SSL\\DavWWWRoot\\notes.md`,
      asked: [],
    },
    {
      form: 'a share on a computer whose name only starts with that name',
      file: `\\\\${HOST}@other\\share\\notes.md`,
      asked: [`Open \u201cnotes.md\u201d from ${HOST}@other?`],
    },
    {
      form: 'a share reached through the system device namespace on a computer whose name only starts with that name',
      file: `\\\\?\\UNC\\${HOST}@other\\share\\notes.md`,
      asked: [`Open \u201cnotes.md\u201d from ${HOST}@other?`],
    },
  ])(
    'with that computer marked to always open, a link to $form asks only when it is another computer',
    async ({ file, asked }) => {
      const h = makeHandler();
      h.control.drainQueuedUrls();
      h.secondInstance([executable, `openknowledge://open?file=${encodeURIComponent(file)}`]);
      await vi.waitFor(() => expect(h.confirmLinkDestination).toHaveBeenCalledTimes(1));
      const messages: (string | undefined)[] = [];
      const prompt = createLinkDestinationPrompt({
        dialog: {
          showMessageBox: async (
            first: BrowserWindow | MessageBoxOptions,
            second?: MessageBoxOptions,
          ) => {
            messages.push((second ?? (first as MessageBoxOptions)).message);
            return { response: 1, checkboxChecked: false };
          },
        },
        translate: () => translateEnglish,
        parent: () => null,
        productName: 'OpenKnowledge',
        trustedComputers: { ...NOTHING_TRUSTED, names: () => [HOST] },
      });
      const call = h.confirmLinkDestination.mock.calls[0];
      if (call === undefined) throw new Error('the link did not ask before opening');
      expect(await prompt(...call)).toBe(asked.length === 0);
      expect(messages).toEqual(asked);
      await h.answer(false);
    },
  );

  test('the prompt for a location the app cannot place still asks, shows the location and does not call it another computer', async () => {
    const file = '\\\\?\\Volume{0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0}\\notes.md';
    const h = makeHandler();
    h.control.drainQueuedUrls();
    h.secondInstance([executable, `openknowledge://open?file=${encodeURIComponent(file)}`]);
    await vi.waitFor(() => expect(h.confirmLinkDestination).toHaveBeenCalledTimes(1));
    expect(h.routed).toEqual([]);
    const shown: MessageBoxOptions[] = [];
    const prompt = createLinkDestinationPrompt({
      dialog: {
        showMessageBox: async (
          first: BrowserWindow | MessageBoxOptions,
          second?: MessageBoxOptions,
        ) => {
          shown.push(second ?? (first as MessageBoxOptions));
          return { response: 1, checkboxChecked: false };
        },
      },
      translate: () => translateEnglish,
      parent: () => null,
      productName: 'OpenKnowledge',
      trustedComputers: NOTHING_TRUSTED,
    });
    const call = h.confirmLinkDestination.mock.calls[0];
    if (call === undefined) throw new Error('the link did not ask before opening');
    expect(await prompt(...call)).toBe(false);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.title).not.toMatch(/another computer/i);
    expect(shown[0]?.message).not.toMatch(/another computer/i);
    expect(shown[0]?.detail).toContain(file);
    expect(shown[0]?.buttons).toEqual(['Open file', 'Cancel']);
    expect(shown[0]?.defaultId).toBe(1);
    expect(shown[0]?.cancelId).toBe(1);
    await h.answer(false);
    expect(h.routed).toEqual([]);
  });

  test.each(kindCases)(
    'declining a $label routes nothing and looks nothing up',
    async ({ kind }) => {
      const h = makeHandler();
      h.control.drainQueuedUrls();
      h.secondInstance([executable, kind.url(backslashShare)]);
      expect(h.routed).toEqual([]);
      await vi.waitFor(() => expect(h.confirmLinkDestination).toHaveBeenCalledTimes(1));
      await h.answer(false);
      const local = 'C:\\Users\\me\\notes.md';
      h.secondInstance([executable, `openknowledge://open?file=${encodeURIComponent(local)}`]);
      await vi.waitFor(() => expect(h.routed).toEqual([{ kind: 'file', path: local }]));
      expect(lookups).toEqual([]);
    },
  );

  const localLinkFile = encodeURIComponent('C:\\Users\\me\\notes.md');
  const besideLinkCases = ['cold', 'second-instance'].flatMap((delivery) =>
    [
      { spelling: 'lower-case', link: `openknowledge://open?file=${localLinkFile}` },
      { spelling: 'mixed-case', link: `OpenKnowledge://open?file=${localLinkFile}` },
      { spelling: 'slashless', link: `openknowledge:open?file=${localLinkFile}` },
      { spelling: 'upper-case', link: 'OPENKNOWLEDGE://x' },
    ].map((spelling) => ({ delivery, ...spelling })),
  );

  test.each(besideLinkCases)(
    'a document on another computer delivered beside a $spelling link on $delivery delivery asks before it is routed or looked up, and routes nothing once declined',
    async ({ delivery, link }) => {
      const file = backslashShare.file;
      const remote: AppLink = { kind: 'file', path: file };
      const args = [executable, link, file];
      const h = makeHandler(delivery === 'cold' ? args : [executable]);
      h.control.drainQueuedUrls();
      if (delivery === 'second-instance') h.secondInstance(args);
      expect(h.routed).not.toContainEqual(remote);
      await vi.waitFor(() =>
        expect(h.confirmLinkDestination).toHaveBeenCalledWith(remote, computer),
      );
      expect(h.routed).not.toContainEqual(remote);
      expect(lookups).toEqual([]);
      await h.answer(false);
      expect(h.routed).not.toContainEqual(remote);
      expect(lookups).toEqual([]);
    },
  );
});

describe('opens that stay on this computer or come from the system do not ask', () => {
  test.each([
    {
      label: 'file link to a local drive',
      url: `openknowledge://open?file=${encodeURIComponent('C:\\Users\\me\\notes.md')}`,
      expected: { kind: 'file', path: 'C:\\Users\\me\\notes.md' } as const,
    },
    {
      label: 'device-path file link to a local drive',
      url: `openknowledge://open?file=${encodeURIComponent('\\\\?\\C:\\Users\\me\\notes.md')}`,
      expected: { kind: 'file', path: '\\\\?\\C:\\Users\\me\\notes.md' } as const,
    },
    {
      label: 'brain folder link to a local drive',
      url: `openknowledge://open?brain=${encodeURIComponent('C:\\Users\\me\\brain')}`,
      expected: { kind: 'folder', folder: 'C:\\Users\\me\\brain' } as const,
    },
  ])('$label routes at once without asking', ({ url, expected }) => {
    const h = makeHandler();
    h.control.drainQueuedUrls();
    h.secondInstance([executable, url]);
    expect(h.routed).toEqual([expected]);
    expect(h.confirmLinkDestination).not.toHaveBeenCalled();
  });

  test.each(['cold', 'second-instance'])(
    'an Explorer open of a document on another computer routes without asking on %s delivery',
    (delivery) => {
      const file = '\\\\fileserver.example\\share\\notes.md';
      const h = makeHandler(delivery === 'cold' ? [executable, file] : [executable]);
      h.control.drainQueuedUrls();
      if (delivery === 'second-instance') h.secondInstance([executable, file]);
      expect(h.routed).toEqual([{ kind: 'file', path: file }]);
      expect(h.confirmLinkDestination).not.toHaveBeenCalled();
    },
  );
});
