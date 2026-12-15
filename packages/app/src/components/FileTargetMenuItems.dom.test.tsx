import * as actualLinguiMacro from '@lingui/react/macro';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { FileTargetMenuItems, type FileTargetMenuPrimitives } from './FileTargetMenuItems';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

function Container({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

function Item({
  children,
  disabled,
  onSelect,
  ...props
}: {
  children?: ReactNode;
  disabled?: boolean;
  onSelect?: () => void;
  [key: string]: unknown;
}) {
  return (
    <button type="button" role="menuitem" disabled={disabled} onClick={onSelect} {...props}>
      {children}
    </button>
  );
}

const primitives = {
  Group: Container,
  Item,
  Separator: () => <hr />,
  Sub: Container,
  SubContent: Container,
  SubTrigger: Item,
} satisfies FileTargetMenuPrimitives;

afterEach(cleanup);

describe('FileTargetMenuItems', () => {
  test('keeps the shared target action catalog and callbacks together', () => {
    const onDuplicate = vi.fn();
    const onRename = vi.fn();
    const onDelete = vi.fn();
    render(
      <div role="menu">
        <FileTargetMenuItems
          primitives={primitives}
          openWithAi={<Item>Open with AI</Item>}
          copyFullPath={{ disabled: false, onSelect: () => {} }}
          onCopyRelativePath={() => {}}
          duplicate={{ onSelect: onDuplicate }}
          rename={{ onSelect: onRename }}
          delete={{ onSelect: onDelete, label: 'Move to Trash' }}
        />
      </div>,
    );

    for (const label of ['Open with AI', 'Copy path', 'Duplicate', 'Rename', 'Move to Trash']) {
      expect(screen.getByRole('menuitem', { name: label })).toBeTruthy();
    }

    fireEvent.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to Trash' }));
    expect(onDuplicate).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  test('adds folder creation and tree actions without changing the target action component', () => {
    render(
      <div role="menu">
        <FileTargetMenuItems
          primitives={primitives}
          folderCreate={{
            onNewFile: () => {},
            onNewFolder: () => {},
          }}
          folderTree={{ onExpandAll: () => {}, onCollapseAll: () => {} }}
          copyFullPath={{ disabled: false, onSelect: () => {} }}
          onCopyRelativePath={() => {}}
        />
      </div>,
    );

    for (const label of ['New file', 'New folder', 'Expand all', 'Collapse all']) {
      expect(screen.getByRole('menuitem', { name: label })).toBeTruthy();
    }
  });

  test('offers Full path beside Relative path when the caller supplies a full-path action', () => {
    const onCopyFullPath = vi.fn();
    const onCopyRelativePath = vi.fn();
    render(
      <div role="menu">
        <FileTargetMenuItems
          primitives={primitives}
          copyFullPath={{ disabled: false, onSelect: onCopyFullPath }}
          onCopyRelativePath={onCopyRelativePath}
        />
      </div>,
    );

    fireEvent.click(screen.getByRole('menuitem', { name: 'Full path' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Relative path' }));
    expect(onCopyFullPath).toHaveBeenCalledTimes(1);
    expect(onCopyRelativePath).toHaveBeenCalledTimes(1);
  });

  test('renders Full path disabled while the caller reports no workspace', () => {
    render(
      <div role="menu">
        <FileTargetMenuItems
          primitives={primitives}
          copyFullPath={{ disabled: true, onSelect: () => {} }}
          onCopyRelativePath={() => {}}
        />
      </div>,
    );

    expect(screen.getByRole('menuitem', { name: 'Full path' }).hasAttribute('disabled')).toBe(true);
  });

  test('omits Full path and keeps Relative path when the caller supplies no full-path action', () => {
    render(
      <div role="menu">
        <FileTargetMenuItems primitives={primitives} onCopyRelativePath={() => {}} />
      </div>,
    );

    expect(screen.queryByRole('menuitem', { name: 'Copy path' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Copy relative path' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Full path' })).toBeNull();
  });
});
