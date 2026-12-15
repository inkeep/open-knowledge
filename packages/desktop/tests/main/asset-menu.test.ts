import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { BrowserWindow, Menu, MenuItemConstructorOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/desktop-logger.ts', () => ({
  getLogger: () => ({ info: () => {}, warn, error: () => {}, debug: () => {} }),
}));

import { openAssetOrReveal } from '../../src/main/asset-allowlist.ts';
import {
  buildAssetMenuTemplate,
  popAssetMenu,
  revealMenuLabel,
  showAssetMenu,
} from '../../src/main/asset-menu.ts';

describe('revealMenuLabel — platform-specific Reveal text', () => {
  test('macOS → Reveal in Finder', () => {
    expect(revealMenuLabel('darwin')).toBe('Reveal in Finder');
  });
  test('Windows → Reveal in File Explorer', () => {
    expect(revealMenuLabel('win32')).toBe('Reveal in File Explorer');
  });
  test('Linux → Open containing folder', () => {
    expect(revealMenuLabel('linux')).toBe('Open containing folder');
  });
});

describe('buildAssetMenuTemplate', () => {
  function makeActions() {
    return {
      reveal: vi.fn(() => {}),
      openInDefault: vi.fn(() => {}),
      copyLink: vi.fn(() => {}),
    };
  }

  test('emits [Reveal, Open in default app, separator, Copy link]', () => {
    const actions = makeActions();
    const template = buildAssetMenuTemplate({
      kind: 'asset',
      platform: 'darwin',
      actions,
    });
    expect(template).toHaveLength(4);
    expect(template[0]?.label).toBe('Reveal in Finder');
    expect(template[1]?.label).toBe('Open in default app');
    expect(template[2]?.type).toBe('separator');
    expect(template[3]?.label).toBe('Copy link');
  });

  test('Reveal entry fires the reveal action', () => {
    const actions = makeActions();
    const template = buildAssetMenuTemplate({
      kind: 'asset',
      platform: 'darwin',
      actions,
    });
    // biome-ignore lint/suspicious/noExplicitAny: test invokes the click callback
    (template[0] as any).click();
    expect(actions.reveal).toHaveBeenCalledTimes(1);
    expect(actions.openInDefault).not.toHaveBeenCalled();
    expect(actions.copyLink).not.toHaveBeenCalled();
  });

  test('Open-in-default fires the openInDefault action', () => {
    const actions = makeActions();
    const template = buildAssetMenuTemplate({
      kind: 'asset',
      platform: 'darwin',
      actions,
    });
    // biome-ignore lint/suspicious/noExplicitAny: test invokes the click callback
    (template[1] as any).click();
    expect(actions.openInDefault).toHaveBeenCalledTimes(1);
  });

  test('Copy link fires the copyLink action', () => {
    const actions = makeActions();
    const template = buildAssetMenuTemplate({
      kind: 'asset',
      platform: 'darwin',
      actions,
    });
    // biome-ignore lint/suspicious/noExplicitAny: test invokes the click callback
    (template[3] as any).click();
    expect(actions.copyLink).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['reveal', 0],
    ['openInDefault', 1],
    ['copyLink', 3],
  ] as const)(
    'a rejected or throwing %s action is logged, not left unhandled',
    async (name, index) => {
      for (const failure of [
        () => Promise.reject(new Error('clipboard write failed')),
        () => {
          throw new Error('sync failure');
        },
      ]) {
        warn.mockClear();
        const actions = { ...makeActions(), [name]: vi.fn(failure) };
        const template = buildAssetMenuTemplate({ kind: 'asset', platform: 'darwin', actions });
        // biome-ignore lint/suspicious/noExplicitAny: test invokes the click callback
        (template[index] as any).click();
        await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
        expect(warn).toHaveBeenCalledWith(
          { err: expect.any(Error), action: name },
          'asset menu action failed',
        );
      }
    },
  );

  test('wiki-link kind produces the same template shape (uniform UX)', () => {
    const wikiActions = makeActions();
    const assetActions = makeActions();
    const wikiTpl = buildAssetMenuTemplate({
      kind: 'wiki-link',
      platform: 'darwin',
      actions: wikiActions,
    });
    const assetTpl = buildAssetMenuTemplate({
      kind: 'asset',
      platform: 'darwin',
      actions: assetActions,
    });
    expect(wikiTpl.map((e) => e.label ?? e.type)).toEqual(assetTpl.map((e) => e.label ?? e.type));
  });
});

describe('popAssetMenu', () => {
  test('builds template + pops via injected Menu ctor', () => {
    const popup = vi.fn((_: unknown) => {});
    const menuInstance = { popup } as unknown as ReturnType<typeof Menu.buildFromTemplate>;
    const buildFromTemplate = vi.fn((_: MenuItemConstructorOptions[]) => menuInstance);
    const fakeWindow = { id: 42, isDestroyed: () => false } as unknown as BrowserWindow;

    popAssetMenu(
      {
        Menu: { buildFromTemplate },
        window: fakeWindow,
      },
      {
        kind: 'asset',
        platform: 'darwin',
        actions: {
          reveal: () => {},
          openInDefault: () => {},
          copyLink: () => {},
        },
      },
    );

    expect(buildFromTemplate).toHaveBeenCalledTimes(1);
    expect(popup).toHaveBeenCalledWith({ window: fakeWindow });
  });

  test('destroyed window → no build, no popup (right-click racing window close)', () => {
    const popup = vi.fn((_: unknown) => {});
    const menuInstance = { popup } as unknown as ReturnType<typeof Menu.buildFromTemplate>;
    const buildFromTemplate = vi.fn((_: MenuItemConstructorOptions[]) => menuInstance);
    const fakeWindow = { id: 42, isDestroyed: () => true } as unknown as BrowserWindow;

    popAssetMenu(
      {
        Menu: { buildFromTemplate },
        window: fakeWindow,
      },
      {
        kind: 'asset',
        platform: 'darwin',
        actions: {
          reveal: () => {},
          openInDefault: () => {},
          copyLink: () => {},
        },
      },
    );

    expect(buildFromTemplate).not.toHaveBeenCalled();
    expect(popup).not.toHaveBeenCalled();
  });
});

describe('showAssetMenu', () => {
  function menuRig(options: { destroyed?: boolean } = {}) {
    let template: MenuItemConstructorOptions[] = [];
    let closeMenu: (() => void) | undefined;
    const popups: unknown[] = [];
    const buildFromTemplate = (built: MenuItemConstructorOptions[]) => {
      template = built;
      return {
        popup: (popupOptions: { callback?: () => void }) => {
          popups.push(popupOptions);
          closeMenu = popupOptions.callback;
        },
      } as unknown as ReturnType<typeof Menu.buildFromTemplate>;
    };
    const window = {
      id: 7,
      isDestroyed: () => options.destroyed === true,
    } as unknown as BrowserWindow;
    const ran: string[] = [];
    const actions = {
      reveal: () => {
        ran.push('reveal');
      },
      openInDefault: () => {
        ran.push('openInDefault');
      },
      copyLink: () => {
        ran.push('copyLink');
      },
    };
    const choose = (label: string) => {
      const item = template.find((entry) => entry.label === label);
      if (item?.click === undefined) throw new Error(`no ${label} item`);
      (item.click as () => void)();
    };
    return {
      deps: { Menu: { buildFromTemplate }, window },
      actions,
      ran,
      popups,
      choose,
      close: () => closeMenu?.(),
    };
  }

  test('in a single-file window, choosing Open in default app leaves the open to the renderer instead of opening in main', async () => {
    const rig = menuRig();
    const shown = showAssetMenu(rig.deps, {
      kind: 'asset',
      platform: 'darwin',
      caller: 'lone-file',
      actions: rig.actions,
    });
    rig.choose('Open in default app');
    rig.close();
    await expect(shown).resolves.toBe('open-linked-file');
    expect(rig.ran).toEqual([]);
  });

  test.each([
    ['Reveal in Finder', 'reveal'],
    ['Copy link', 'copyLink'],
  ])(
    'in a single-file window, %s still runs in main and leaves nothing to the renderer',
    async (label, action) => {
      const rig = menuRig();
      const shown = showAssetMenu(rig.deps, {
        kind: 'asset',
        platform: 'darwin',
        caller: 'lone-file',
        actions: rig.actions,
      });
      rig.choose(label);
      rig.close();
      await expect(shown).resolves.toBeNull();
      expect(rig.ran).toEqual([action]);
    },
  );

  test('in a single-file window, closing the menu without choosing leaves nothing to the renderer', async () => {
    const rig = menuRig();
    const shown = showAssetMenu(rig.deps, {
      kind: 'wiki-link',
      platform: 'darwin',
      caller: 'lone-file',
      actions: rig.actions,
    });
    expect(rig.popups).toHaveLength(1);
    rig.close();
    await expect(shown).resolves.toBeNull();
    expect(rig.ran).toEqual([]);
  });

  test('in a single-file window that closed before the menu could show, the request settles with nothing to do', async () => {
    const rig = menuRig({ destroyed: true });
    const shown = showAssetMenu(rig.deps, {
      kind: 'asset',
      platform: 'darwin',
      caller: 'lone-file',
      actions: rig.actions,
    });
    await expect(shown).resolves.toBeNull();
    expect(rig.popups).toEqual([]);
  });

  test.each([
    { label: 'brain window', caller: 'main' },
    { label: 'note window', caller: 'note' },
    { label: 'sender no window record names', caller: undefined },
  ] as const)('a $label answers at once and opens the chosen file in main', async ({ caller }) => {
    const rig = menuRig();
    let answered = false;
    const shown = showAssetMenu(rig.deps, {
      kind: 'asset',
      platform: 'darwin',
      caller,
      actions: rig.actions,
    }).then((action) => {
      answered = true;
      return action;
    });
    await expect(shown).resolves.toBeNull();
    expect(answered).toBe(true);
    expect(rig.popups).toEqual([{ window: rig.deps.window }]);
    rig.choose('Open in default app');
    expect(rig.ran).toEqual(['openInDefault']);
  });

  describe('a brain window on the real filesystem', () => {
    let root: string;

    beforeEach(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-menu-')));
      mkdirSync(join(root, 'brain'));
      writeFileSync(join(root, 'outside.pdf'), 'pdf');
      writeFileSync(join(root, 'brain', 'inside.pdf'), 'pdf');
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    test.each([
      ['../outside.pdf', { ok: false, reason: 'path-escape' }, []],
      ['inside.pdf', { ok: true }, [join('brain', 'inside.pdf')]],
    ] as const)(
      "a brain window's menu runs the Open in default app action it is given, and openAssetOrReveal without the single-file option applies folder containment to %s",
      async (relPath, outcome, expected) => {
        const rig = menuRig();
        const handedToOs: string[] = [];
        let opening: ReturnType<typeof openAssetOrReveal> | undefined;
        const shown = showAssetMenu(rig.deps, {
          kind: 'asset',
          platform: process.platform,
          caller: 'main',
          actions: {
            ...rig.actions,
            openInDefault: () => {
              opening = openAssetOrReveal(
                {
                  projectPath: join(root, 'brain'),
                  platform: process.platform,
                  openPath: async (canonical) => {
                    handedToOs.push(relative(root, canonical));
                    return '';
                  },
                  showItemInFolder: (canonical) => {
                    handedToOs.push(`reveal ${relative(root, canonical)}`);
                  },
                },
                relPath,
              );
              return opening.then(() => {});
            },
          },
        });
        await expect(shown).resolves.toBeNull();
        rig.choose('Open in default app');
        await expect(opening).resolves.toEqual(outcome);
        expect(handedToOs).toEqual(expected);
      },
    );
  });
});
