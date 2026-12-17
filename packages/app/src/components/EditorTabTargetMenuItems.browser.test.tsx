import type { CloudSyncedItem, OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { EditorTabFileTarget } from './EditorTabTargetMenuItems';
import { pageListDouble } from './page-list-double.test-helper';

const scheduleClipboardWrite = vi.fn(() => Promise.resolve());

vi.doMock('@/components/ui/base-context-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-context-menu')>();
  return {
    ...actual,
    ContextMenuGroup: ({ children }: { children?: ReactNode }) => <>{children}</>,
    ContextMenuItem: ({
      children,
      disabled,
      onClick,
      ...props
    }: {
      children?: ReactNode;
      disabled?: boolean;
      onClick?: () => void;
      [key: string]: unknown;
    }) => (
      <button
        type="button"
        role="menuitem"
        disabled={disabled}
        onClick={() => {
          if (!disabled) onClick?.();
        }}
        {...props}
      >
        {children}
      </button>
    ),
    ContextMenuSeparator: () => <hr />,
    ContextMenuSub: ({ children }: { children?: ReactNode }) => <>{children}</>,
    ContextMenuSubContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
    ContextMenuSubTrigger: ({
      children,
      disabled,
      ...props
    }: {
      children?: ReactNode;
      disabled?: boolean;
      [key: string]: unknown;
    }) => (
      <button type="button" role="menuitem" disabled={disabled} {...props}>
        {children}
      </button>
    ),
  };
});

const LOADED_BRAIN = { contentDir: '/workspace', pathSeparator: '/' };
let currentBrain: typeof LOADED_BRAIN | null = LOADED_BRAIN;

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return { ...actual, useBrain: () => currentBrain };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return { ...actual, useHandoffDispatch: () => ({ dispatch: vi.fn() }) };
});

vi.doMock('@/components/handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useInstalledAgents')>();
  return { ...actual, useInstalledAgents: () => ({ states: {} }) };
});

vi.doMock('@/components/handoff/OpenInAgentEmptySpaceSubmenu', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/handoff/OpenInAgentEmptySpaceSubmenu')>();
  return {
    ...actual,
    OpenInAgentEmptySpaceSubmenu: () => <div data-testid="open-with-ai-submenu" />,
  };
});

vi.doMock('@/lib/share/clipboard-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/share/clipboard-adapter')>();
  return { ...actual, scheduleClipboardWrite };
});

vi.doMock('@/lib/file-menu-target-resolvers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/file-menu-target-resolvers')>();
  return {
    ...actual,
    buildSendToAiInputForActiveTarget: () => null,
    resolveActiveTargetRelativePath: (target: EditorTabFileTarget) =>
      target.kind === 'folder'
        ? target.folderPath
        : ((target as { documentPath?: string }).documentPath ?? ''),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () =>
      pageListDouble({
        pages: new Set([
          'docs/.openknowledge/templates/note.md',
          '.openknowledge/templates/daily.md',
          'docs/note.md',
          'notes/meeting.md',
        ]),
      }),
  };
});

const { EditorTabTargetMenuItems } = await import('./EditorTabTargetMenuItems');
const { installDesktopCloudHost } = await import('@/lib/desktop-cloud-host.test-helper');

function renderMenu(target: EditorTabFileTarget) {
  return renderWithI18n(
    <div role="menu">
      <EditorTabTargetMenuItems target={target} onRename={() => {}} />
    </div>,
  );
}

function docTarget(documentPath: string): EditorTabFileTarget {
  return { kind: 'doc', target: documentPath, documentPath };
}

const OK_GATED_ACTIONS = ['Duplicate', 'Rename', 'Delete'];

afterEach(() => {
  cleanup();
  scheduleClipboardWrite.mockClear();
  currentBrain = LOADED_BRAIN;
});

describe('EditorTabTargetMenuItems — template doc tab', () => {
  test('the four .openknowledge-gated mutation actions are withheld', () => {
    renderMenu(docTarget('docs/.openknowledge/templates/note.md'));
    for (const label of OK_GATED_ACTIONS) {
      expect(screen.queryByRole('menuitem', { name: label })).toBeNull();
    }
  });

  test('Copy relative path stays enabled and copies the real on-disk path', async () => {
    renderMenu(docTarget('docs/.openknowledge/templates/note.md'));
    const relativePath = screen.getByRole('menuitem', { name: 'Relative path' });
    await userEvent.click(relativePath);
    expect(scheduleClipboardWrite).toHaveBeenCalledWith('docs/.openknowledge/templates/note.md');
  });

  test('a brain-root template tab is gated identically', () => {
    renderMenu(docTarget('.openknowledge/templates/daily.md'));
    for (const label of OK_GATED_ACTIONS) {
      expect(screen.queryByRole('menuitem', { name: label })).toBeNull();
    }
    expect(screen.getByRole('menuitem', { name: 'Relative path' })).toBeTruthy();
  });
});

describe('EditorTabTargetMenuItems — ordinary doc control', () => {
  test('the same actions DO appear for a non-.openknowledge doc, proving the gate is the .openknowledge shape', () => {
    renderMenu(docTarget('docs/note.md'));
    for (const label of OK_GATED_ACTIONS) {
      expect(screen.getByRole('menuitem', { name: label })).toBeTruthy();
    }
  });

  test('Copy relative path on an ordinary doc copies its own on-disk path', async () => {
    renderMenu(docTarget('docs/note.md'));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Relative path' }));
    expect(scheduleClipboardWrite).toHaveBeenCalledWith('docs/note.md');
  });
});

function installDesktopBridge(brainKind: 'cloud' | 'local'): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      shell: { showItemInFolder: vi.fn() },
      config: {
        projectPath: brainKind === 'cloud' ? '' : '/workspace',
        projectKind: brainKind,
        capabilities: { localFs: brainKind === 'local' },
      },
    },
  });
}

describe('EditorTabTargetMenuItems — reveal in a window with no local filesystem', () => {
  afterEach(() => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  });

  test('a cloud window hides Reveal in Finder rather than disabling it', () => {
    installDesktopBridge('cloud');
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.queryByRole('menuitem', { name: /Reveal in Finder/ })).toBeNull();
  });

  test('a cloud window hides the Open with AI submenu', () => {
    installDesktopBridge('cloud');
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.queryByTestId('open-with-ai-submenu')).toBeNull();
  });

  test('a cloud window hides Full path and keeps Relative path', async () => {
    installDesktopBridge('cloud');
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.queryByRole('menuitem', { name: 'Copy path' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Full path' })).toBeNull();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Copy relative path' }));
    expect(scheduleClipboardWrite).toHaveBeenCalledWith('notes/meeting.md');
  });
});

describe('EditorTabTargetMenuItems — a browser tab with no desktop bridge', () => {
  const advertiseLocalFs = (localFs: boolean) =>
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs, localGit: false } });

  afterEach(() => {
    __resetServerCapabilitiesStoreForTests();
  });

  test('a tab served by a server with local files keeps the Open with AI submenu', () => {
    advertiseLocalFs(true);
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.queryByTestId('open-with-ai-submenu')).not.toBeNull();
  });

  test('a tab served by a server without local files hides it', () => {
    advertiseLocalFs(false);
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.queryByTestId('open-with-ai-submenu')).toBeNull();
  });

  test('a tab served by a server with local files keeps Full path', () => {
    advertiseLocalFs(true);
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.getByRole('menuitem', { name: 'Full path' })).toBeTruthy();
  });

  test('a tab served by a server without local files hides Full path and keeps Relative path', () => {
    advertiseLocalFs(false);
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Full path' })).toBeNull();
  });
});

describe('EditorTabTargetMenuItems — a cloud window whose folder sync is on and its sync agent running', () => {
  let host: ReturnType<typeof installDesktopCloudHost> | null = null;

  afterEach(() => {
    host?.uninstall();
    host = null;
  });

  test('a document tab offers Reveal in Finder and reveals the document by its name', async () => {
    currentBrain = null;
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    renderMenu(docTarget('notes/meeting.md'));

    const reveal = await screen.findByRole('menuitem', { name: 'Reveal in Finder' });
    expect(host.syncedReveals).toEqual([]);
    await userEvent.click(reveal);

    await waitFor(() =>
      expect(host?.syncedReveals).toEqual([{ kind: 'document', documentPath: 'notes/meeting.md' }]),
    );
  });

  test.for<[string, EditorTabFileTarget, CloudSyncedItem]>([
    [
      'a folder',
      { kind: 'folder', target: 'notes', folderPath: 'notes' },
      { kind: 'folder', relPath: 'notes' },
    ],
    [
      'an asset',
      { kind: 'asset', target: 'img/plan.png', assetPath: 'img/plan.png', mediaKind: 'image' },
      { kind: 'asset', relPath: 'img/plan.png' },
    ],
  ])('%s tab reveals its synced copy by its cloud path', async ([, target, item]) => {
    currentBrain = null;
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    renderMenu(target);

    await userEvent.click(await screen.findByRole('menuitem', { name: 'Reveal in Finder' }));

    await waitFor(() => expect(host?.syncedReveals).toEqual([item]));
  });

  test.for<[OkDesktopBridge['platform'], string]>([
    ['win32', 'Reveal in File Explorer'],
    ['linux', 'Open containing folder'],
  ])('on %s the tab entry reads %s', async ([platform, label]) => {
    currentBrain = null;
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform });
    renderMenu(docTarget('notes/meeting.md'));

    expect(await screen.findByRole('menuitem', { name: label })).toBeTruthy();
  });

  test('an open tab menu drops the entry when the sync agent stops or folder sync is turned off', async () => {
    currentBrain = null;
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    renderMenu(docTarget('notes/meeting.md'));
    expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();

    act(() => host?.setAgent('stopped'));
    await waitFor(() =>
      expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull(),
    );
    expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();

    act(() => host?.setAgent('running'));
    expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();

    act(() => host?.setBound(false));
    await waitFor(() =>
      expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull(),
    );
    expect(host.syncedReveals).toEqual([]);
  });

  test.for<[string, Parameters<typeof installDesktopCloudHost>[0], 'bind' | 'run']>([
    ['folder sync is off', { bound: false, agent: 'running', platform: 'darwin' }, 'bind'],
    ['the sync agent is not running', { bound: true, agent: 'stopped', platform: 'darwin' }, 'run'],
  ])(
    'while %s the tab offers no Reveal until sync is on and running',
    async ([, options, start]) => {
      currentBrain = null;
      host = installDesktopCloudHost(options);
      renderMenu(docTarget('notes/meeting.md'));
      await act(async () => {});

      expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
      expect(screen.queryByRole('menuitem', { name: 'Reveal in Finder' })).toBeNull();

      act(() => (start === 'bind' ? host?.setBound(true) : host?.setAgent('running')));
      expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();
    },
  );

  test('the tab menu still offers neither Open with AI nor Full path', async () => {
    currentBrain = null;
    host = installDesktopCloudHost({ bound: true, agent: 'running', platform: 'darwin' });
    renderMenu(docTarget('notes/meeting.md'));

    expect(await screen.findByRole('menuitem', { name: 'Reveal in Finder' })).toBeTruthy();
    expect(screen.queryByTestId('open-with-ai-submenu')).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Full path' })).toBeNull();
  });
});
