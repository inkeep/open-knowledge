import type { OkAssetOpenResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, it } from 'vitest';
import {
  attachWindowRule,
  type HandOffSource,
  type InitiatingFrameLike,
  type NewWindowDetails,
  type WindowRuleContents,
  type WindowShows,
} from './window-rule-listeners.ts';

const SERVER = 'http://127.0.0.1:4317';
const FOLDER = '/Users/someone/notes';

const APP_PAGE: InitiatingFrameLike = { origin: 'ok-app://localhost', parent: null };
const EMBEDDED_PAGE: InitiatingFrameLike = { origin: 'https://embed.example', parent: APP_PAGE };
const APP_CHILD_FRAME: InitiatingFrameLike = { origin: 'ok-app://localhost', parent: APP_PAGE };

interface Recorded {
  readonly opened: Array<{ folder: string; relPath: string }>;
  readonly handed: string[];
  readonly handedFrom: HandOffSource[];
  readonly scripts: string[];
  readonly warnings: Array<Record<string, unknown>>;
}

function rig(shows: WindowShows | undefined, windowUrl = 'ok-app://localhost/brains/b1') {
  let navigate:
    | ((event: {
        url: string;
        initiator?: InitiatingFrameLike | null;
        preventDefault(): void;
      }) => void)
    | undefined;
  let openWindow: ((details: NewWindowDetails) => { action: 'deny' }) | undefined;
  const recorded: Recorded = {
    opened: [],
    handed: [],
    handedFrom: [],
    scripts: [],
    warnings: [],
  };
  const contents: WindowRuleContents = {
    id: 5,
    on: (_event, listener) => {
      navigate = listener;
    },
    setWindowOpenHandler: (handler) => {
      openWindow = handler;
    },
    getURL: () => windowUrl,
    executeJavaScript: async (code) => {
      recorded.scripts.push(code);
    },
  };
  attachWindowRule(contents, {
    shows: (webContentsId) => (webContentsId === 5 ? shows : undefined),
    openFile: async (folder, relPath): Promise<OkAssetOpenResult> => {
      recorded.opened.push({ folder, relPath });
      return { ok: true };
    },
    handToSystem: async (url, from) => {
      recorded.handed.push(url);
      recorded.handedFrom.push(from);
    },
    log: {
      warn: (data) => {
        recorded.warnings.push(data);
      },
    },
  });
  const navigation = (url: string, initiator: InitiatingFrameLike | null = APP_PAGE) => {
    let prevented = false;
    navigate?.({ url, initiator, preventDefault: () => (prevented = true) });
    return { prevented };
  };
  const newWindow = (
    url: string,
    disposition: NewWindowDetails['disposition'] = 'foreground-tab',
  ) => openWindow?.({ url, disposition });
  return { recorded, navigation, newWindow };
}

const onServer: WindowShows = { localServer: { origin: SERVER, folder: FOLDER } };
const onNothing: WindowShows = { localServer: null };

describe('the per-window rule carried out on a web contents', () => {
  it('lets a navigation to an app address proceed', () => {
    const { recorded, navigation } = rig(onServer);
    expect(navigation('ok-app://localhost/brains/b2')).toEqual({ prevented: false });
    expect(recorded).toEqual({
      opened: [],
      handed: [],
      handedFrom: [],
      scripts: [],
      warnings: [],
    });
  });

  it('opens a file of the shown brain’s server from its folder when the app’s own page navigates to it', async () => {
    const { recorded, navigation } = rig(onServer);
    expect(navigation(`${SERVER}/assets/diagram.png`)).toEqual({ prevented: true });
    await Promise.resolve();
    expect(recorded.opened).toEqual([{ folder: FOLDER, relPath: 'assets/diagram.png' }]);
    expect(recorded.handed).toEqual([]);
  });

  it('opens nothing for a file of the shown brain’s server asked for by a new window or by a navigation an embedded page starts', async () => {
    const { recorded, navigation, newWindow } = rig(onServer);
    expect(newWindow(`${SERVER}/papers/report.pdf`)).toEqual({ action: 'deny' });
    expect(navigation(`${SERVER}/assets/diagram.png`, EMBEDDED_PAGE)).toEqual({ prevented: true });
    await Promise.resolve();
    expect(recorded.opened).toEqual([]);
    expect(recorded.handed).toEqual([]);
    expect(recorded.warnings).toEqual([
      {
        event: 'window-rule-refused',
        request: 'new-window',
        reason: 'project-file-in-new-window',
        target: SERVER,
      },
      {
        event: 'window-rule-refused',
        request: 'navigation',
        reason: 'not-started-by-app-page',
        target: SERVER,
      },
    ]);
  });

  it('hands a web address to the system and keeps the window where it is', () => {
    const { recorded, navigation, newWindow } = rig(onNothing);
    expect(navigation('https://example.com/a?b=c')).toEqual({ prevented: true });
    expect(newWindow('https://example.com/d')).toEqual({ action: 'deny' });
    expect(recorded.handed).toEqual(['https://example.com/a?b=c', 'https://example.com/d']);
    expect(recorded.handedFrom).toEqual([{ webContentsId: 5 }, { webContentsId: 5 }]);
  });

  it('hands every popup of a burst on from the window it came from without asking for a window of its own, so a script in an embed cannot open app windows', () => {
    const { recorded, newWindow } = rig(onNothing);
    const page = 'https://app.openknowledge.com/acme/notes/~/launch-plan';
    const dispositions: NewWindowDetails['disposition'][] = [
      'foreground-tab',
      'background-tab',
      'new-window',
      'other',
      'default',
    ];
    for (let call = 0; call < 50; call += 1) {
      expect(newWindow(page, dispositions[call % dispositions.length])).toEqual({
        action: 'deny',
      });
    }
    expect(recorded.handed).toEqual(Array.from({ length: 50 }, () => page));
    expect(recorded.handedFrom).toEqual(Array.from({ length: 50 }, () => ({ webContentsId: 5 })));
  });

  it("hands a mail address the app's own page navigates to through main's list", () => {
    const { recorded, navigation } = rig(onNothing);
    expect(navigation('mailto:team@example.com')).toEqual({ prevented: true });
    expect(recorded.handed).toEqual(['mailto:team@example.com']);
    expect(recorded.warnings).toEqual([]);
  });

  it("keeps a navigation the app's own page starts to an address outside main's list in the window and hands it nowhere", () => {
    const { recorded, navigation } = rig(onNothing);
    expect(navigation('tel:+15550100')).toEqual({ prevented: true });
    expect(recorded.handed).toEqual([]);
    expect(recorded.warnings).toEqual([
      {
        event: 'window-rule-refused',
        request: 'navigation',
        reason: 'not-handed-to-system',
        target: 'tel:',
      },
    ]);
  });

  it.each([
    ['an embedded page', EMBEDDED_PAGE],
    ["one of the app's own child frames", APP_CHILD_FRAME],
    ['no frame', null],
  ])(
    'refuses a navigation %s starts to an address that is not a web address, handing it nowhere',
    (_label, initiator) => {
      const { recorded, navigation } = rig(onServer);
      expect(navigation('mailto:team@example.com', initiator)).toEqual({ prevented: true });
      expect(recorded.handed).toEqual([]);
      expect(recorded.warnings).toEqual([
        {
          event: 'window-rule-refused',
          request: 'navigation',
          reason: 'not-started-by-app-page',
          target: 'mailto:',
        },
      ]);
    },
  );

  it('hands a web address an embedded page navigates to to the system', () => {
    const { recorded, navigation } = rig(onServer);
    expect(navigation('https://example.com/a', EMBEDDED_PAGE)).toEqual({ prevented: true });
    expect(recorded.handed).toEqual(['https://example.com/a']);
  });

  it.each(['mailto:team@example.com', 'openknowledge://open?brain=b1', 'claude://code/new'])(
    'refuses a new window for %s, which is not a web address, handing it nowhere',
    (url) => {
      const { recorded, newWindow } = rig(onServer);
      expect(newWindow(url)).toEqual({ action: 'deny' });
      expect(recorded.handed).toEqual([]);
      expect(recorded.warnings).toEqual([
        {
          event: 'window-rule-refused',
          request: 'new-window',
          reason: 'not-a-web-address',
          target: new URL(url).protocol,
        },
      ]);
    },
  );

  it('moves within the window for a new-window request to the same document’s route', () => {
    const { recorded, newWindow } = rig(onNothing, 'ok-app://localhost/brains/b1#/notes/a');
    expect(newWindow('ok-app://localhost/brains/b1#/notes/b')).toEqual({ action: 'deny' });
    expect(recorded.scripts).toEqual(['window.location.hash = "#/notes/b";']);
    expect(recorded.handed).toEqual([]);
  });

  it('refuses everything for a web contents the registry does not hold, logging no full address', () => {
    const { recorded, navigation, newWindow } = rig(undefined);
    expect(navigation('https://example.com/secret/path?token=abc')).toEqual({ prevented: true });
    expect(newWindow('ok-app://localhost/brains/b1')).toEqual({ action: 'deny' });
    expect(recorded.handed).toEqual([]);
    expect(recorded.opened).toEqual([]);
    expect(recorded.warnings).toEqual([
      {
        event: 'window-rule-refused',
        request: 'navigation',
        reason: 'unregistered-window',
        target: 'https://example.com',
      },
      {
        event: 'window-rule-refused',
        request: 'new-window',
        reason: 'unregistered-window',
        target: 'ok-app:',
      },
    ]);
  });

  it('opens nothing for a file of a shown server that has no folder on this computer', async () => {
    const { recorded, navigation } = rig({ localServer: { origin: SERVER, folder: null } });
    expect(navigation(`${SERVER}/assets/diagram.png`)).toEqual({ prevented: true });
    await Promise.resolve();
    expect(recorded.opened).toEqual([]);
    expect(recorded.handed).toEqual([]);
    expect(recorded.warnings).toEqual([{ event: 'window-rule-open-file-no-folder' }]);
  });

  it('refuses a navigation into the shown server’s API without handing it anywhere', () => {
    const { recorded, navigation } = rig(onServer);
    expect(navigation(`${SERVER}/api/files`)).toEqual({ prevented: true });
    expect(recorded.handed).toEqual([]);
    expect(recorded.warnings).toEqual([
      {
        event: 'window-rule-refused',
        request: 'navigation',
        reason: 'local-server-api',
        target: SERVER,
      },
    ]);
  });
});
