import type { FileTreeDirectoryHandle, FileTree as PierreFileTreeModel } from '@pierre/trees';
import { type RefObject, useEffect, useEffectEvent, useRef } from 'react';
import { computeTreeAncestorPaths } from './file-tree-adapter';
import { revealActiveRow } from './file-tree-reveal';

export function asDirectoryHandle(
  item: ReturnType<PierreFileTreeModel['getItem']>,
): FileTreeDirectoryHandle | null {
  if (!item?.isDirectory()) return null;
  return item as FileTreeDirectoryHandle;
}

function isHiddenByCollapsedFolder(model: PierreFileTreeModel, treePath: string): boolean {
  const ancestors = computeTreeAncestorPaths(treePath);
  if (treePath.endsWith('/')) ancestors.pop();
  return ancestors.some(
    (ancestor) => asDirectoryHandle(model.getItem(ancestor))?.isExpanded() === false,
  );
}

export function markHiddenOpenPageMirrored(
  model: PierreFileTreeModel,
  activeTreePath: string | null,
  mirroredSelectionPathRef: RefObject<string | null>,
): void {
  const openPage = activeTreePath === null ? null : model.getItem(activeTreePath);
  if (
    openPage?.isSelected() &&
    model.getSelectedPaths().length === 1 &&
    isHiddenByCollapsedFolder(model, openPage.getPath())
  )
    mirroredSelectionPathRef.current = openPage.getPath();
}

export function dropHiddenMirroredSelection(
  model: PierreFileTreeModel,
  selectedPaths: readonly string[],
  mirroredSelectionPath: string | null,
  suppressSelectionRef: RefObject<boolean>,
): boolean {
  if (
    mirroredSelectionPath === null ||
    selectedPaths.length < 2 ||
    !selectedPaths.includes(mirroredSelectionPath) ||
    !isHiddenByCollapsedFolder(model, mirroredSelectionPath)
  )
    return false;
  suppressSelectionRef.current = true;
  model.getItem(mirroredSelectionPath)?.deselect();
  queueMicrotask(() => {
    suppressSelectionRef.current = false;
  });
  return true;
}

function keyboardFocusIsHeldByAnotherRow(
  model: Pick<PierreFileTreeModel, 'getFocusedPath'>,
  activeTreePath: string,
): boolean {
  const focusedPath = model.getFocusedPath();
  return focusedPath !== null && focusedPath !== activeTreePath;
}

function fileTreeHasDOMFocus(container: HTMLElement): boolean {
  let activeElement = container.ownerDocument.activeElement;
  while (activeElement) {
    if (container.contains(activeElement)) return true;
    activeElement = activeElement.shadowRoot?.activeElement ?? null;
  }
  return false;
}

function deselectAllTreeItems(model: PierreFileTreeModel): void {
  for (const selectedPath of model.getSelectedPaths()) {
    model.getItem(selectedPath)?.deselect();
  }
}

function selectOnlyMirroredItem(
  model: PierreFileTreeModel,
  item: NonNullable<ReturnType<PierreFileTreeModel['getItem']>>,
  mirroredSelectionPathRef: RefObject<string | null> | undefined,
): void {
  deselectAllTreeItems(model);
  item.select();
  if (mirroredSelectionPathRef) mirroredSelectionPathRef.current = item.getPath();
}

export function restoreMirroredSelection(
  model: PierreFileTreeModel,
  activeTreePath: string | null,
  suppressSelectionRef: RefObject<boolean>,
  mirroredSelectionPathRef: RefObject<string | null>,
): void {
  suppressSelectionRef.current = true;
  const item = activeTreePath === null ? null : model.getItem(activeTreePath);
  if (item) {
    selectOnlyMirroredItem(model, item, mirroredSelectionPathRef);
  } else {
    deselectAllTreeItems(model);
  }
  queueMicrotask(() => {
    suppressSelectionRef.current = false;
  });
}

export function useSelectionMirror(
  model: PierreFileTreeModel,
  activeTreePath: string | null,
  activeAncestorTreePathsSignature: string,
  suppressSelectionRef: RefObject<boolean>,
  treePathsSignature: string,
  {
    activeSelectionId,
    mirroredSelectionPathRef,
    isAutomaticSidebarActivation = false,
    trashConfirmationOpen = false,
    ready,
    collapsedAncestorsRef,
  }: {
    activeSelectionId: string | null;
    mirroredSelectionPathRef?: RefObject<string | null>;
    isAutomaticSidebarActivation?: boolean;
    trashConfirmationOpen?: boolean;
    ready: boolean;
    collapsedAncestorsRef?: RefObject<Set<string>>;
  },
): void {
  const lastActiveSelectionIdRef = useRef<string | null>(null);
  const lastReadyTreePathRef = useRef<string | null>(null);
  const isTrashConfirmationOpen = useEffectEvent(() => trashConfirmationOpen);

  // biome-ignore lint/correctness/useExhaustiveDependencies: treePathsSignature reasserts selection after model.resetPaths rebuilds the tree.
  useEffect(() => {
    const activeSelectionChanged = lastActiveSelectionIdRef.current !== activeSelectionId;
    lastActiveSelectionIdRef.current = activeSelectionId;
    if (activeSelectionChanged) collapsedAncestorsRef?.current.clear();

    const preserveTrashSelection =
      isTrashConfirmationOpen() && (isAutomaticSidebarActivation || !activeSelectionChanged);

    const releaseSelectionSuppression = () => {
      queueMicrotask(() => {
        suppressSelectionRef.current = false;
      });
    };
    suppressSelectionRef.current = true;
    if (!activeTreePath) {
      lastReadyTreePathRef.current = null;
      if (!preserveTrashSelection) deselectAllTreeItems(model);
      releaseSelectionSuppression();
      return;
    }
    const collapsedAncestors = collapsedAncestorsRef?.current;
    const ancestorPaths = activeAncestorTreePathsSignature
      ? activeAncestorTreePathsSignature.split('\0')
      : [];
    let hasCollapsedAncestor = false;
    for (const ancestor of ancestorPaths) {
      if (collapsedAncestors?.has(ancestor)) {
        hasCollapsedAncestor = true;
        break;
      }
      const item = asDirectoryHandle(model.getItem(ancestor));
      if (item && !item.isExpanded()) {
        item.expand();
      }
    }
    if (preserveTrashSelection) {
      releaseSelectionSuppression();
      return;
    }
    const item = model.getItem(activeTreePath);
    if (!item) {
      lastReadyTreePathRef.current = null;
      deselectAllTreeItems(model);
      releaseSelectionSuppression();
      return;
    }
    if (!item.isSelected()) selectOnlyMirroredItem(model, item, mirroredSelectionPathRef);
    if (!ready) {
      lastReadyTreePathRef.current = null;
      releaseSelectionSuppression();
      return;
    }
    const rowBecameReady = lastReadyTreePathRef.current !== activeTreePath;
    lastReadyTreePathRef.current = activeTreePath;
    const container = model.getFileTreeContainer();
    const treeHasDOMFocus = container != null && fileTreeHasDOMFocus(container);
    const shouldFocusActiveRow = treeHasDOMFocus
      ? activeSelectionChanged && !isAutomaticSidebarActivation
      : activeSelectionChanged ||
        rowBecameReady ||
        !keyboardFocusIsHeldByAnotherRow(model, activeTreePath);
    if (!hasCollapsedAncestor && shouldFocusActiveRow) {
      item.focus();
      if (!treeHasDOMFocus) revealActiveRow(model, activeTreePath);
    }
    releaseSelectionSuppression();
  }, [
    activeAncestorTreePathsSignature,
    activeTreePath,
    activeSelectionId,
    collapsedAncestorsRef,
    isAutomaticSidebarActivation,
    ready,
    model,
    mirroredSelectionPathRef,
    suppressSelectionRef,
    treePathsSignature,
  ]);
}
