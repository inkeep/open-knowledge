import { EventEmitter } from 'node:events';
import { win32 } from 'node:path';
import { ICON_QUIT_ARGUMENT } from '@inkeep/openknowledge-core/server';
import { describe, expect, test, vi } from 'vitest';
import { type AppLink, registerProtocolHandler } from './url-scheme.ts';

vi.mock('node:path', async () => {
  const actual = await vi.importActual<typeof import('node:path')>('node:path');
  return { ...actual.win32, default: actual.win32 };
});

const executable = 'C:\\Program Files\\OpenKnowledge\\OpenKnowledge.exe';
const documentPath = (name: string) =>
  win32.join('C:\\Users\\Test User\\open-knowledge-argv', name);

function makeHandler(
  argv: readonly string[] = [executable],
  options: { platform?: NodeJS.Platform; isPackaged?: boolean } = {},
) {
  const events = new EventEmitter();
  const routed: AppLink[] = [];
  const infoLog = vi.fn();
  const onRelaunchWithoutTarget = vi.fn();
  const control = registerProtocolHandler({
    app: {
      on: events.on.bind(events),
      whenReady: () => new Promise<void>(() => undefined),
      isPackaged: options.isPackaged ?? true,
      setAsDefaultProtocolClient: () => true,
      removeAsDefaultProtocolClient: () => true,
    },
    routeLink: (link) => {
      routed.push(link);
    },
    getInitialArgv: () => argv,
    onRelaunchWithoutTarget,
    platform: options.platform ?? 'win32',
    log: { info: infoLog, warn: vi.fn(), error: vi.fn() },
    setTimeout: () => undefined,
  });
  return {
    control,
    routed,
    infoLog,
    onRelaunchWithoutTarget,
    secondInstance: (args: readonly string[]) => events.emit('second-instance', {}, args),
  };
}

const names = [
  'notes.md',
  'notes.mdx',
  'notes.MD',
  'notes.MDX',
  'My notes.md',
  '日本語 café.md',
  '100% complete.md',
  'literal%20name.md',
  'literal%00name.md',
  'Q4 #1 & follow-up.md',
];

describe('Windows file-association argv delivery', () => {
  test.each(['cold', 'second-instance'])(
    'skips unencodable paths and records only counts on %s delivery',
    (delivery) => {
      const file = documentPath('valid + 日本語 😀.md');
      const linkedFile = documentPath('linked.md');
      const args = [
        executable,
        documentPath(`high-${String.fromCharCode(0xd800)}.md`),
        file,
        documentPath(`low-${String.fromCharCode(0xdc00)}.mdx`),
        `openknowledge://open?file=${encodeURIComponent(linkedFile)}`,
        '--inspect=9229',
      ];
      const h = makeHandler(delivery === 'cold' ? args : undefined);
      if (delivery === 'second-instance') {
        h.infoLog.mockClear();
        h.secondInstance(args);
      }
      h.control.drainQueuedUrls();
      expect(h.routed).toEqual([
        { kind: 'file', path: file },
        { kind: 'file', path: linkedFile },
      ]);
      expect(
        h.infoLog.mock.calls.filter(([, message]) => message === '[receive] action=argv-scan'),
      ).toEqual([
        [
          { argvLength: 6, urlArguments: 1, fileArguments: 1, unencodableArguments: 2 },
          '[receive] action=argv-scan',
        ],
      ]);
    },
  );

  test.each(names)('queues cold-start file %s and preserves its exact path', (name) => {
    const file = documentPath(name);
    const h = makeHandler([executable, file]);
    expect(h.routed).toEqual([]);
    h.control.drainQueuedUrls();
    expect(h.routed).toEqual([{ kind: 'file', path: file }]);
  });

  test.each(names)('routes second-instance file %s after startup', (name) => {
    const file = documentPath(name);
    const h = makeHandler();
    h.control.drainQueuedUrls();
    h.secondInstance([executable, file]);
    expect(h.routed).toEqual([{ kind: 'file', path: file }]);
  });

  test('routes a file when Electron prepends switches to second-instance argv', () => {
    const file = documentPath('notes.md');
    const h = makeHandler();
    h.control.drainQueuedUrls();
    h.secondInstance(['--original-process-start-time=123', file, executable]);
    expect(h.routed).toEqual([{ kind: 'file', path: file }]);
  });

  test('queues second-instance files received before the first window is ready', () => {
    const first = documentPath('first.md');
    const second = documentPath('second.mdx');
    const h = makeHandler();
    h.secondInstance([executable, first, second]);
    expect(h.routed).toEqual([]);
    h.control.drainQueuedUrls();
    expect(h.routed).toEqual([
      { kind: 'file', path: first },
      { kind: 'file', path: second },
    ]);
  });

  test.each(['cold', 'second-instance'])(
    'ignores non-document arguments on %s delivery',
    (delivery) => {
      const args = [
        executable,
        '--original-process-start-time=123',
        '--inspect=9229',
        `--log-file=${documentPath('electron.md')}`,
        'relative.md',
        documentPath('main.js'),
        documentPath('program.exe'),
        documentPath('photo.png'),
        documentPath('.md'),
        documentPath('.mdx'),
        'https://example.com/page.md',
      ];
      const h = makeHandler(delivery === 'cold' ? args : undefined);
      if (delivery === 'second-instance') h.secondInstance(args);
      h.control.drainQueuedUrls();
      expect(h.routed).toEqual([]);
    },
  );

  test.each(['cold', 'second-instance'])(
    'ignores document and dev-entrypoint arguments on %s delivery when unpackaged',
    (delivery) => {
      const args = [
        executable,
        documentPath('notes.md'),
        documentPath('out/main/index.js'),
        '--inspect=9229',
      ];
      const h = makeHandler(delivery === 'cold' ? args : undefined, { isPackaged: false });
      if (delivery === 'second-instance') h.secondInstance(args);
      h.control.drainQueuedUrls();
      expect(h.routed).toEqual([]);
    },
  );

  test.each(
    ['cold', 'second-instance'].flatMap((delivery) =>
      ['openknowledge', 'OpenKnowledge'].map((scheme) => ({ delivery, scheme })),
    ),
  )(
    'preserves custom-scheme single-file delivery written as $scheme:// on $delivery startup',
    ({ delivery, scheme }) => {
      const file = documentPath('url-note.md');
      const args = [executable, `${scheme}://open?file=${encodeURIComponent(file)}`];
      const h = makeHandler(delivery === 'cold' ? args : undefined);
      if (delivery === 'second-instance') h.secondInstance(args);
      h.control.drainQueuedUrls();
      expect(h.routed).toEqual([{ kind: 'file', path: file }]);
    },
  );

  test.each<NodeJS.Platform>(['darwin', 'linux'])(
    'retains URL-only argv behavior on %s',
    (platform) => {
      const file = documentPath('notes.md');
      const h = makeHandler([executable, file], { platform });
      h.secondInstance([executable, file]);
      h.control.drainQueuedUrls();
      expect(h.routed).toEqual([]);
    },
  );

  test.each(['C:\\Users\\Test User\\Documents\\notes.md', 'D:\\日本語\\100% # & notes.mdx'])(
    'routes native Windows path %s',
    (file) => {
      const h = makeHandler([executable, file]);
      h.control.drainQueuedUrls();
      expect(h.routed).toEqual([{ kind: 'file', path: file }]);
    },
  );
});

describe('relaunch without a target', () => {
  test.each<NodeJS.Platform>(['win32', 'linux', 'darwin'])(
    'asks for an existing window when a second launch on %s names nothing to open',
    (platform) => {
      const h = makeHandler(undefined, { platform });
      h.control.drainQueuedUrls();
      h.secondInstance(['--original-process-start-time=123', executable, '--inspect=9229']);
      expect(h.onRelaunchWithoutTarget).toHaveBeenCalledOnce();
      expect(h.routed).toEqual([]);
    },
  );

  test('routes a second launch that carries a link without asking for a window', () => {
    const file = documentPath('url-note.md');
    const h = makeHandler();
    h.control.drainQueuedUrls();
    h.secondInstance([executable, `openknowledge://open?file=${encodeURIComponent(file)}`]);
    expect(h.routed).toEqual([{ kind: 'file', path: file }]);
    expect(h.onRelaunchWithoutTarget).not.toHaveBeenCalled();
  });

  test('routes a second launch that carries a Windows document without asking for a window', () => {
    const file = documentPath('notes.md');
    const h = makeHandler();
    h.control.drainQueuedUrls();
    h.secondInstance([executable, file]);
    expect(h.routed).toEqual([{ kind: 'file', path: file }]);
    expect(h.onRelaunchWithoutTarget).not.toHaveBeenCalled();
  });

  test('a second launch that carries a Quit from the menu bar or tray asks for no window and routes nothing', () => {
    const h = makeHandler();
    h.control.drainQueuedUrls();
    h.secondInstance([executable, ICON_QUIT_ARGUMENT]);
    expect(h.routed).toEqual([]);
    expect(h.onRelaunchWithoutTarget).not.toHaveBeenCalled();
    h.secondInstance([executable]);
    expect(h.onRelaunchWithoutTarget).toHaveBeenCalledOnce();
  });

  test('leaves the first launch to boot restore', () => {
    const h = makeHandler([executable, '--inspect=9229']);
    h.control.drainQueuedUrls();
    expect(h.onRelaunchWithoutTarget).not.toHaveBeenCalled();
  });
});
