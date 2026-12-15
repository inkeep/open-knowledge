import { cleanup, screen } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { ResolvedNavigationTarget } from './navigation-targets';
import { pageListDouble } from './page-list-double.test-helper';

interface MenuItemProps {
  children?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  [key: string]: unknown;
}

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

function MenuItem({ children, disabled, onClick, variant: _variant, ...props }: MenuItemProps) {
  return (
    <button type="button" role="menuitem" disabled={disabled} onClick={onClick} {...props}>
      {children}
    </button>
  );
}

vi.doMock('@/components/ui/base-context-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-context-menu')>();
  return {
    ...actual,
    ContextMenuGroup: PassThrough,
    ContextMenuItem: MenuItem,
    ContextMenuSeparator: () => <hr />,
    ContextMenuSub: PassThrough,
    ContextMenuSubContent: PassThrough,
    ContextMenuSubTrigger: MenuItem,
  };
});

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-brain')>();
  return {
    ...actual,
    useBrain: () => ({ contentDir: '/tmp/open-knowledge', pathSeparator: '/' }),
  };
});

vi.doMock('./handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useInstalledAgents')>();
  return { ...actual, useInstalledAgents: () => ({ states: {} }) };
});

vi.doMock('./handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useHandoffDispatch')>();
  return {
    ...actual,
    buildFolderHandoffInput: () => null,
    buildHandoffInput: () => null,
    buildBrainScopedHandoffInput: () => null,
    useHandoffDispatch: () => ({ dispatch: vi.fn() }),
  };
});

vi.doMock('./handoff/OpenInAgentEmptySpaceSubmenu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/OpenInAgentEmptySpaceSubmenu')>();
  return { ...actual, OpenInAgentEmptySpaceSubmenu: () => null };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble({ pages: new Set(['notes/source']) }),
  };
});

const { EditorTabTargetMenuItems } = (await import('./EditorTabTargetMenuItems')) as {
  EditorTabTargetMenuItems: ComponentType<{
    docExt?: string;
    target: ResolvedNavigationTarget;
    onRename: () => void;
  }>;
};
const { __resetDocIdentityCapabilityStoreForTests, setStoreOwnsDocIdentity } = await import(
  '@/lib/doc-identity-capability-store'
);
const {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} = await import('@/lib/file-ops-capability-store');
const { duplicateUnavailableHint, duplicateUnavailableMessage } = await import(
  '@/lib/file-op-gating'
);
const { subscribeToFileTreeMenuActionDelete, subscribeToFileTreeMenuActionDuplicate } =
  await import('@/lib/file-tree-menu-action-events');

const DOC_TARGET = {
  kind: 'doc',
  target: 'notes/source',
  docName: 'notes/source',
} as ResolvedNavigationTarget;

const ASSET_TARGET = {
  kind: 'asset',
  target: 'images/logo.png',
  assetPath: 'images/logo.png',
  mediaKind: 'image',
} as ResolvedNavigationTarget;

function renderTabMenu(target: ResolvedNavigationTarget = DOC_TARGET) {
  return renderWithI18n(
    <div role="menu">
      <EditorTabTargetMenuItems docExt=".md" target={target} onRename={() => {}} />
    </div>,
  );
}

function capabilitiesWithoutAssetDuplicate() {
  const { assetDuplicate: _omitted, ...rest } = DISK_FILE_OPS_CAPABILITIES;
  return rest;
}

describe('editor-tab Duplicate against the file-operation capability', () => {
  beforeEach(() => {
    __resetDocIdentityCapabilityStoreForTests();
    __resetFileOpsCapabilityStoreForTests();
  });

  afterEach(() => {
    cleanup();
    __resetDocIdentityCapabilityStoreForTests();
    __resetFileOpsCapabilityStoreForTests();
  });

  test('greys with the reason when the server does not offer Duplicate', () => {
    setStoreOwnsDocIdentity(true);
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: false }, true);
    renderTabMenu();

    const duplicate = screen.getByRole('menuitem', {
      name: duplicateUnavailableMessage(),
    }) as HTMLButtonElement;
    expect(duplicate.disabled).toBe(true);
    expect(duplicate.textContent).toContain(duplicateUnavailableHint());
  });

  test('stays actionable and unlabelled on a disk-backed server', () => {
    renderTabMenu();

    const duplicate = screen.getByRole('menuitem', { name: /duplicate/i }) as HTMLButtonElement;
    expect(duplicate.disabled).toBe(false);
    expect(duplicate.getAttribute('aria-label')).toBeNull();
    expect(duplicate.textContent).not.toContain(duplicateUnavailableHint());
  });

  test('stays actionable on a store-backed server that offers Duplicate', () => {
    setStoreOwnsDocIdentity(true);
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: true, upload: false }, true);
    renderTabMenu();

    const duplicate = screen.getByRole('menuitem', { name: /duplicate/i }) as HTMLButtonElement;
    expect(duplicate.disabled).toBe(false);
    expect(duplicate.getAttribute('aria-label')).toBeNull();
    expect(duplicate.textContent).not.toContain(duplicateUnavailableHint());
  });

  test('an asset tab greys Duplicate with the reason when the server does not offer asset Duplicate', () => {
    setFileOpsCapabilities(capabilitiesWithoutAssetDuplicate(), false);
    renderTabMenu(ASSET_TARGET);

    const duplicate = screen.getByRole('menuitem', {
      name: duplicateUnavailableMessage(),
    }) as HTMLButtonElement;
    expect(duplicate.disabled).toBe(true);
    expect(duplicate.textContent).toContain(duplicateUnavailableHint());
  });

  test('an asset tab offers Duplicate and hands the asset to the sidebar when the server grants it', async () => {
    const emitted: ResolvedNavigationTarget[] = [];
    const unsubscribe = subscribeToFileTreeMenuActionDuplicate((target) => emitted.push(target));
    try {
      renderTabMenu(ASSET_TARGET);

      const duplicate = screen.getByRole('menuitem', { name: /duplicate/i }) as HTMLButtonElement;
      expect(duplicate.disabled).toBe(false);
      expect(duplicate.getAttribute('aria-label')).toBeNull();
      await userEvent.click(duplicate);
      expect(emitted).toEqual([ASSET_TARGET]);
    } finally {
      unsubscribe();
    }
  });

  test('a document tab keeps Duplicate on a server that grants Duplicate but not asset Duplicate', () => {
    setFileOpsCapabilities(capabilitiesWithoutAssetDuplicate(), false);
    renderTabMenu();

    const duplicate = screen.getByRole('menuitem', { name: /duplicate/i }) as HTMLButtonElement;
    expect(duplicate.disabled).toBe(false);
    expect(duplicate.getAttribute('aria-label')).toBeNull();
  });
});

describe('editor-tab Rename and Delete against the asset file-operation keys', () => {
  const FOLDER_TARGET = {
    kind: 'folder',
    target: 'notes',
    folderPath: 'notes',
  } as ResolvedNavigationTarget;

  function menuItem(name: string | RegExp) {
    return screen.getByRole('menuitem', { name }) as HTMLButtonElement;
  }

  beforeEach(() => {
    __resetFileOpsCapabilityStoreForTests();
  });

  afterEach(() => {
    cleanup();
    __resetFileOpsCapabilityStoreForTests();
  });

  test('an asset tab greys Rename and Delete with the reason when the server refuses the asset grants but allows document ones', () => {
    setFileOpsCapabilities(
      { ...DISK_FILE_OPS_CAPABILITIES, assetRename: false, assetDelete: false },
      true,
    );
    renderTabMenu(ASSET_TARGET);

    const rename = menuItem('Rename is unavailable on this server');
    const remove = menuItem('Delete is unavailable on this server');
    expect(rename.disabled).toBe(true);
    expect(remove.disabled).toBe(true);
    expect(rename.textContent).toContain('Unavailable on this server');
    expect(remove.textContent).toContain('Unavailable on this server');
  });

  test('an asset tab offers Rename and Delete when the server grants the asset keys but not the document ones', async () => {
    setFileOpsCapabilities(
      {
        ...DISK_FILE_OPS_CAPABILITIES,
        rename: false,
        delete: false,
        assetRename: true,
        assetDelete: true,
      },
      true,
    );
    const renames: string[] = [];
    const deleted: ResolvedNavigationTarget[] = [];
    const unsubscribe = subscribeToFileTreeMenuActionDelete((target) => deleted.push(target));
    try {
      renderWithI18n(
        <div role="menu">
          <EditorTabTargetMenuItems
            docExt=".md"
            target={ASSET_TARGET}
            onRename={() => renames.push('asset')}
          />
        </div>,
      );

      const rename = menuItem('Rename');
      const remove = menuItem('Delete');
      expect(rename.disabled).toBe(false);
      expect(remove.disabled).toBe(false);
      await userEvent.click(rename);
      await userEvent.click(remove);
      expect(renames).toEqual(['asset']);
      expect(deleted).toEqual([ASSET_TARGET]);
    } finally {
      unsubscribe();
    }
  });

  test('document and folder tabs follow rename and delete and ignore the asset keys', () => {
    setFileOpsCapabilities(
      { ...DISK_FILE_OPS_CAPABILITIES, assetRename: false, assetDelete: false },
      true,
    );
    for (const target of [DOC_TARGET, FOLDER_TARGET]) {
      renderTabMenu(target);
      expect(menuItem('Rename').disabled).toBe(false);
      expect(menuItem('Delete').disabled).toBe(false);
      cleanup();
    }

    setFileOpsCapabilities(
      {
        ...DISK_FILE_OPS_CAPABILITIES,
        rename: false,
        delete: false,
        assetRename: true,
        assetDelete: true,
      },
      true,
    );
    for (const target of [DOC_TARGET, FOLDER_TARGET]) {
      renderTabMenu(target);
      expect(menuItem('Copy path')).toBeTruthy();
      expect(screen.queryByRole('menuitem', { name: /^rename/i })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: /^delete/i })).toBeNull();
      cleanup();
    }
  });

  test('a disk-backed server offers Rename and Delete on asset, document and folder tabs', () => {
    for (const target of [ASSET_TARGET, DOC_TARGET, FOLDER_TARGET]) {
      renderTabMenu(target);
      expect(menuItem('Rename').disabled).toBe(false);
      expect(menuItem('Delete').disabled).toBe(false);
      cleanup();
    }
  });
});
