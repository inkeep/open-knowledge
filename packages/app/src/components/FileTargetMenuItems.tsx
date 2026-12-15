import { Trans } from '@lingui/react/macro';
import {
  Copy,
  CopyPlus,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  FoldVertical,
  Link,
  Pencil,
  SquarePen,
  Trash2,
  UnfoldVertical,
} from 'lucide-react';
import type { ComponentType, ReactNode } from 'react';

interface MenuItemProps {
  children?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  variant?: 'default' | 'destructive';
  'aria-label'?: string;
  'data-testid'?: string;
}

interface MenuContainerProps {
  children?: ReactNode;
  className?: string;
}

function MenuGroupFallback({ children }: MenuContainerProps) {
  return children;
}

export interface FileTargetMenuPrimitives {
  Group?: ComponentType<MenuContainerProps>;
  Item: ComponentType<MenuItemProps>;
  Separator: ComponentType;
  Sub: ComponentType<MenuContainerProps>;
  SubContent: ComponentType<MenuContainerProps>;
  SubTrigger: ComponentType<MenuItemProps>;
}

interface RevealAction {
  label: ReactNode;
  ariaLabel?: string;
  disabled?: boolean;
  hint?: ReactNode;
  onSelect: () => void;
}

interface FolderCreateActions {
  onNewFile?: () => void;
  onNewFolder?: () => void;
}

interface FolderTreeActions {
  onExpandAll?: () => void;
  onCollapseAll?: () => void;
}

interface CopyFullPathAction {
  disabled: boolean;
  onSelect: () => void;
}

interface MenuAction {
  ariaLabel?: string;
  disabled?: boolean;
  hint?: ReactNode;
  onSelect: () => void;
}

interface DeleteAction extends MenuAction {
  label: ReactNode;
}

export interface FileTargetMenuItemsProps {
  busy?: boolean;
  copyFullPath?: CopyFullPathAction;
  delete?: DeleteAction;
  duplicate?: MenuAction;
  folderCreate?: FolderCreateActions;
  folderTree?: FolderTreeActions;
  openWithAi?: ReactNode;
  primitives: FileTargetMenuPrimitives;
  reveal?: RevealAction;
  onCopyLink?: () => void;
  onCopyRelativePath: () => void;
  onOpenInNewTab?: () => void;
  rename?: MenuAction;
}

export function FileTargetMenuItems({
  busy = false,
  copyFullPath,
  delete: remove,
  duplicate,
  folderCreate,
  folderTree,
  openWithAi,
  primitives,
  reveal,
  onCopyLink,
  onCopyRelativePath,
  onOpenInNewTab,
  rename,
}: FileTargetMenuItemsProps) {
  const { Item, Separator, Sub, SubContent, SubTrigger } = primitives;
  const Group = primitives.Group ?? MenuGroupFallback;
  const hasTreeActions = folderTree?.onExpandAll != null || folderTree?.onCollapseAll != null;
  const hasMutationActions = duplicate != null || rename != null || remove != null;

  return (
    <>
      {folderCreate ? (
        <>
          <Group>
            {folderCreate.onNewFile ? (
              <Item disabled={busy} onClick={folderCreate.onNewFile}>
                <SquarePen aria-hidden="true" />
                <Trans>New file</Trans>
              </Item>
            ) : null}
            {folderCreate.onNewFolder ? (
              <Item disabled={busy} onClick={folderCreate.onNewFolder}>
                <FolderPlus aria-hidden="true" />
                <Trans>New folder</Trans>
              </Item>
            ) : null}
          </Group>
          <Separator />
        </>
      ) : null}

      <Group>
        {reveal ? (
          <Item disabled={reveal.disabled} onClick={reveal.onSelect} aria-label={reveal.ariaLabel}>
            <FolderOpen aria-hidden="true" />
            <span className="flex-1">{reveal.label}</span>
            {reveal.hint ? (
              <span aria-hidden="true" className="ms-2 text-muted-foreground text-xs">
                {reveal.hint}
              </span>
            ) : null}
          </Item>
        ) : null}
        {openWithAi}
        {onOpenInNewTab ? (
          <Item onClick={onOpenInNewTab}>
            <ExternalLink aria-hidden="true" />
            <Trans>Open in new tab</Trans>
          </Item>
        ) : null}
        {onCopyLink ? (
          <Item onClick={onCopyLink}>
            <Link aria-hidden="true" />
            <Trans>Copy link</Trans>
          </Item>
        ) : null}
        {copyFullPath ? (
          <Sub>
            <SubTrigger>
              <Copy aria-hidden="true" />
              <Trans>Copy path</Trans>
            </SubTrigger>
            <SubContent>
              <Group>
                <Item disabled={copyFullPath.disabled} onClick={copyFullPath.onSelect}>
                  <Trans>Full path</Trans>
                </Item>
                <Item onClick={onCopyRelativePath}>
                  <Trans>Relative path</Trans>
                </Item>
              </Group>
            </SubContent>
          </Sub>
        ) : (
          <Item onClick={onCopyRelativePath}>
            <Copy aria-hidden="true" />
            <Trans>Copy relative path</Trans>
          </Item>
        )}
      </Group>

      {hasTreeActions ? (
        <>
          <Separator />
          <Group>
            {folderTree?.onExpandAll ? (
              <Item onClick={folderTree.onExpandAll}>
                <UnfoldVertical aria-hidden="true" />
                <Trans>Expand all</Trans>
              </Item>
            ) : null}
            {folderTree?.onCollapseAll ? (
              <Item onClick={folderTree.onCollapseAll}>
                <FoldVertical aria-hidden="true" />
                <Trans>Collapse all</Trans>
              </Item>
            ) : null}
          </Group>
        </>
      ) : null}

      {hasMutationActions ? (
        <>
          <Separator />
          <Group>
            {duplicate ? (
              <Item
                disabled={busy || duplicate.disabled}
                onClick={duplicate.onSelect}
                aria-label={duplicate.ariaLabel}
              >
                <CopyPlus aria-hidden="true" />
                <span className="flex-1">
                  <Trans>Duplicate</Trans>
                </span>
                {duplicate.hint ? (
                  <span aria-hidden="true" className="ms-2 text-muted-foreground text-xs">
                    {duplicate.hint}
                  </span>
                ) : null}
              </Item>
            ) : null}
            {rename ? (
              <Item
                disabled={busy || rename.disabled}
                onClick={rename.onSelect}
                aria-label={rename.ariaLabel}
              >
                <Pencil aria-hidden="true" />
                <span className="flex-1">
                  <Trans>Rename</Trans>
                </span>
                {rename.hint ? (
                  <span aria-hidden="true" className="ms-2 text-muted-foreground text-xs">
                    {rename.hint}
                  </span>
                ) : null}
              </Item>
            ) : null}
            {remove ? (
              <Item
                variant="destructive"
                disabled={busy || remove.disabled}
                onClick={remove.onSelect}
                aria-label={remove.ariaLabel}
              >
                <Trash2 aria-hidden="true" />
                <span className="flex-1">{remove.label}</span>
                {remove.hint ? (
                  <span aria-hidden="true" className="ms-2 text-muted-foreground text-xs">
                    {remove.hint}
                  </span>
                ) : null}
              </Item>
            ) : null}
          </Group>
        </>
      ) : null}
    </>
  );
}
