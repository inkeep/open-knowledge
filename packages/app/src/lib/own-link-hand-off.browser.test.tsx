import type {
  OkAssetOpenOptions,
  OkAssetOpenResult,
  OkOpenExternalOptions,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { installOwnLinkHandOff } from '@/lib/own-link-hand-off';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';

const SERVER = 'http://127.0.0.1:52001';
const BRAIN_ID =
  parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');

let handed: string[];
let newWindows: string[];
let openedFiles: string[];

function stubDesktopBridge(): void {
  vi.stubGlobal('okDesktop', {
    shell: {
      openExternal: async (url: string, options?: OkOpenExternalOptions) => {
        handed.push(url);
        if (options?.newWindow === true) newWindows.push(url);
      },
      openAsset: async (relPath: string) => {
        openedFiles.push(relPath);
        return { ok: true };
      },
    },
  });
}

function link(href: string, attrs: Record<string, string> = {}): HTMLAnchorElement {
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.textContent = 'link';
  for (const [name, value] of Object.entries(attrs)) anchor.setAttribute(name, value);
  document.body.append(anchor);
  return anchor;
}

const ACTIVATIONS = [
  ['a click', () => new MouseEvent('click', { button: 0, bubbles: true, cancelable: true })],
  [
    'a Cmd-click',
    () => new MouseEvent('click', { button: 0, metaKey: true, bubbles: true, cancelable: true }),
  ],
  [
    'a Ctrl-click',
    () => new MouseEvent('click', { button: 0, ctrlKey: true, bubbles: true, cancelable: true }),
  ],
  [
    'a Shift-click',
    () => new MouseEvent('click', { button: 0, shiftKey: true, bubbles: true, cancelable: true }),
  ],
  [
    'a middle click',
    () => new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }),
  ],
] as const;

function handOffInOwnPage(shell: {
  openAsset: (relPath: string, options?: OkAssetOpenOptions) => Promise<OkAssetOpenResult>;
}) {
  const page = document.implementation.createHTMLDocument('page');
  const notOpened = vi.fn();
  onTestFinished(
    installOwnLinkHandOff(page, {
      shell: () => shell,
      localServerOrigin: () => SERVER,
      ownProtocol: () => 'http:',
      fileNotOpened: notOpened,
    }),
  );
  return {
    notOpened,
    link: (href: string) => {
      const anchor = page.createElement('a');
      anchor.href = href;
      page.body.append(anchor);
      return anchor;
    },
  };
}

function leftForThePage(anchor: HTMLAnchorElement, event: MouseEvent): boolean {
  let prevented: boolean | undefined;
  const after = (later: Event) => {
    prevented = later.defaultPrevented;
    later.preventDefault();
  };
  window.addEventListener(event.type, after);
  fireEvent(anchor, event);
  window.removeEventListener(event.type, after);
  return prevented === false;
}

beforeEach(() => {
  handed = [];
  newWindows = [];
  openedFiles = [];
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
});

describe("the app's own page hands its links to other apps to the desktop bridge", () => {
  test.each(['cursor://example/notes', 'openknowledge://example/notes'])(
    'cancels a click on %s without handing it to the desktop',
    (href) => {
      stubDesktopBridge();
      const click = new MouseEvent('click', { bubbles: true, cancelable: true });
      fireEvent(link(href), click);

      expect(click.defaultPrevented).toBe(true);
      expect(handed).toEqual([]);
    },
  );

  test('hands a JetBrains navigation link to the desktop', () => {
    stubDesktopBridge();
    const href = 'jetbrains://idea/navigate/reference?project=example&path=src/Main.java';

    expect(fireEvent.click(link(href))).toBe(false);
    expect(handed).toEqual([href]);
  });

  test.each(ACTIVATIONS)(
    '%s on a mail link hands the address to the bridge',
    (_label, activation) => {
      stubDesktopBridge();
      const anchor = link('mailto:team@example.com', { target: '_blank' });

      expect(fireEvent(anchor, activation())).toBe(false);
      expect(handed).toEqual(['mailto:team@example.com']);
    },
  );

  test.each(ACTIVATIONS)(
    "%s on a brain file's link opens the file through the bridge's open-asset member",
    (_label, activation) => {
      stubDesktopBridge();
      enterListedBrain({
        brain: { host: 'device', brainId: BRAIN_ID },
        server: SERVER,
        name: 'notes',
        folder: '/projects/notes',
      });
      const anchor = link(`${SERVER}/papers/annual%20report.pdf`, { target: '_blank' });

      expect(fireEvent(anchor, activation())).toBe(false);
      expect(openedFiles).toEqual(['papers/annual report.pdf']);
      expect(handed).toEqual([]);
    },
  );

  test.each(ACTIVATIONS.map(([label, activation]) => [label, activation] as const))(
    '%s on the web address of a brain page hands the address to the bridge with the window it asks for',
    (label, activation) => {
      stubDesktopBridge();
      const page = 'https://cloud.example/acme/wiki/~/plan#goals';
      const anchor = link(page, { target: '_blank' });

      expect(fireEvent(anchor, activation())).toBe(false);
      expect(handed).toEqual([page]);
      expect(newWindows).toEqual(label === 'a click' ? [] : [page]);
    },
  );

  test('a Cmd+Shift-click on the web address of a brain page asks for a new window', () => {
    stubDesktopBridge();
    const page = 'https://cloud.example/acme/wiki/~/plan';
    const anchor = link(page, { target: '_blank' });

    fireEvent(
      anchor,
      new MouseEvent('click', { metaKey: true, shiftKey: true, bubbles: true, cancelable: true }),
    );
    expect(newWindows).toEqual([page]);
  });

  test.each([
    ['a web address', 'https://example.com/guide', {}],
    ['a web address that no brain can have', 'https://cloud.example/auth/authorize', {}],
    ["one of the app's own routes", '#/notes/intro', {}],
    ['a download', 'mailto:team@example.com', { download: 'card.vcf' }],
  ] as const)('%s is left to the page', (_label, href, attrs) => {
    stubDesktopBridge();
    const anchor = link(href, attrs);

    expect(leftForThePage(anchor, ACTIVATIONS[4][1]())).toBe(true);
    expect(handed).toEqual([]);
    expect(openedFiles).toEqual([]);
  });

  test('a file of the shown brain that the bridge cannot open is logged without its name or the error text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('okDesktop', {
      shell: {
        openAsset: async () => {
          throw new Error('could not open papers/annual report.pdf');
        },
      },
    });
    enterListedBrain({
      brain: { host: 'device', brainId: BRAIN_ID },
      server: SERVER,
      name: 'notes',
      folder: '/projects/notes',
    });
    const anchor = link(`${SERVER}/papers/annual%20report.pdf`);

    fireEvent(anchor, new MouseEvent('click', { button: 0, bubbles: true, cancelable: true }));

    await expect.poll(() => warn.mock.calls.length).toBe(1);
    const logged = warn.mock.calls
      .flat()
      .map((value) => (value instanceof Error ? value.message : JSON.stringify(value)))
      .join(' ');
    expect(logged).not.toContain('annual');
  });

  test.each([
    ['refuses to open it', async () => ({ ok: false, reason: 'not-found' }) as const],
    [
      'fails to open it',
      async () => {
        throw new Error('the bridge failed');
      },
    ],
  ])(
    'a file of the shown brain that the bridge %s is answered with the failure notice',
    async (_, openAsset) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const page = handOffInOwnPage({ openAsset });

      expect(
        fireEvent(page.link(`${SERVER}/papers/annual%20report.pdf`), ACTIVATIONS[0][1]()),
      ).toBe(false);

      await expect.poll(() => page.notOpened.mock.calls.length).toBe(1);
    },
  );

  test('a file of the shown brain that main shows in its folder instead is asked for in one request, with no failure notice', async () => {
    const asked: unknown[][] = [];
    const page = handOffInOwnPage({
      openAsset: async (...args) => {
        asked.push(args);
        return { ok: false, reason: 'extension-blocked', reveal: 'dispatched' };
      },
    });

    expect(fireEvent(page.link(`${SERVER}/papers/scan.pdf`), ACTIVATIONS[0][1]())).toBe(false);

    await expect
      .poll(() => asked)
      .toEqual([['papers/scan.pdf', { revealIfRefused: true, server: SERVER }]]);
    expect(page.notOpened).not.toHaveBeenCalled();
  });

  test('a blocked file of the shown brain that main could not show in its folder either is answered with the failure notice', async () => {
    const page = handOffInOwnPage({
      openAsset: async () => ({ ok: false, reason: 'extension-blocked', reveal: 'not-found' }),
    });

    fireEvent(page.link(`${SERVER}/papers/scan.pdf`), ACTIVATIONS[0][1]());

    await expect.poll(() => page.notOpened.mock.calls.length).toBe(1);
  });

  test('a link whose own handler already took the click is left as it is', () => {
    stubDesktopBridge();
    const anchor = link('mailto:team@example.com');
    anchor.addEventListener('click', (event) => event.preventDefault());

    fireEvent(anchor, ACTIVATIONS[0][1]());
    expect(handed).toEqual([]);
  });

  test('with no desktop bridge, as on the web, a mail link is left to the page', () => {
    const anchor = link('mailto:team@example.com');

    expect(leftForThePage(anchor, ACTIVATIONS[0][1]())).toBe(true);
  });

  test("a link inside an embedded frame's document is not the app's page and is not handed over", async () => {
    stubDesktopBridge();
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-same-origin');
    frame.srcdoc = '<a href="mailto:team@example.com">mail</a>';
    const loaded = new Promise<void>((done) => frame.addEventListener('load', () => done()));
    document.body.append(frame);
    await loaded;
    const anchor = frame.contentDocument?.querySelector('a') ?? expect.unreachable('frame link');

    fireEvent(anchor, new MouseEvent('click', { button: 0, bubbles: true, cancelable: true }));
    expect(handed).toEqual([]);
  });
});
