import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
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
    usePageList: () => pageListDouble({ pages: new Set(['notes/meeting.md']) }),
  };
});

const { EditorTabTargetMenuItems } = await import('./EditorTabTargetMenuItems');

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

afterEach(() => {
  cleanup();
  scheduleClipboardWrite.mockClear();
  currentBrain = LOADED_BRAIN;
});

function installDesktopBridge(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      windowKind: 'main',
      shell: { showItemInFolder: vi.fn() },
      config: {},
    },
  });
  enterListedBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:54321',
    name: 'workspace',
    folder: '/workspace',
  });
}

describe('EditorTabTargetMenuItems — reveal in a window showing a brain on this computer', () => {
  afterEach(() => {
    switchBrainScope({ brainPath: null });
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  });

  test('a local window still offers Reveal in Finder', () => {
    installDesktopBridge();
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.queryByRole('menuitem', { name: /Reveal in Finder/ })).not.toBeNull();
  });

  test('a local window offers the Open with AI submenu', () => {
    installDesktopBridge();
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.queryByTestId('open-with-ai-submenu')).not.toBeNull();
  });

  test('a local window offers Full path and copies the absolute path', () => {
    installDesktopBridge();
    renderMenu(docTarget('notes/meeting.md'));
    expect(screen.getByRole('menuitem', { name: 'Relative path' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Full path' }));
    expect(scheduleClipboardWrite).toHaveBeenCalledWith('/workspace/notes/meeting.md');
  });

  test('a local window greys Full path and copies nothing until the workspace loads', () => {
    installDesktopBridge();
    currentBrain = null;
    renderMenu(docTarget('notes/meeting.md'));
    const fullPath = screen.getByRole('menuitem', { name: 'Full path' }) as HTMLButtonElement;
    expect(fullPath.disabled).toBe(true);
    fireEvent.click(fullPath);
    expect(scheduleClipboardWrite).not.toHaveBeenCalled();
  });
});
