import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg, plural, t } from '@lingui/core/macro';
import { createElement, Fragment, type ReactNode } from 'react';
import { renderEntityName } from '@/components/entity-name';
import type { FileTreeTarget } from '@/components/file-tree-operations';
import type { FileEntry, FileTreeLink } from '@/components/file-tree-utils';
import { useContentTrashRetentionDays, useDeleteUndo } from '@/lib/content-trash';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { renderLocalizedMessage } from '@/lib/render-localized-message';

export type DeleteDestination =
  | { readonly to: 'project-trash'; readonly retentionDays: number | undefined }
  | { readonly to: 'nowhere' }
  | { readonly to: 'this-device-only' };

export function deleteDestination(input: {
  readonly trashRetentionDays: number | undefined;
  readonly deleteUndo: boolean;
  readonly draftsOnThisDevice?: boolean;
}): DeleteDestination {
  if (input.draftsOnThisDevice === true) return { to: 'this-device-only' };
  if (input.trashRetentionDays !== undefined || input.deleteUndo)
    return { to: 'project-trash', retentionDays: input.trashRetentionDays };
  return { to: 'nowhere' };
}

export function useDeleteDestination(): DeleteDestination {
  const trashRetentionDays = useContentTrashRetentionDays();
  const deleteUndo = useDeleteUndo();
  const draftsOnThisDevice = usePresentedPendingBrain() !== null;
  return deleteDestination({ draftsOnThisDevice, trashRetentionDays, deleteUndo });
}

function deletesForGood(destination: DeleteDestination): boolean {
  return destination.to === 'nowhere' || destination.to === 'this-device-only';
}

export function deleteActionLabel(destination: DeleteDestination, count = 1): string {
  if (deletesForGood(destination)) return plural(count, { one: 'Delete', other: 'Delete # items' });
  return plural(count, { one: 'Move to Trash', other: 'Move # items to the Trash' });
}

export function deleteBlockedByConflictsTitle(destination: DeleteDestination): string {
  if (deletesForGood(destination)) return t`Cannot delete files with unresolved conflicts`;
  return t`Can’t move files with unresolved conflicts to the Trash`;
}

export function deleteFailedTitle(destination: DeleteDestination): string {
  if (deletesForGood(destination)) return t`Could not complete delete`;
  return t`Couldn’t move to the Trash`;
}

interface WebTrashConfirmCopy {
  readonly itemName: string | undefined;
  readonly customTitle: ReactNode;
  readonly customDescription: ReactNode;
  readonly customConfirmLabel?: string;
  readonly customConfirmLabelBusy?: string;
  readonly customDetail?: ReactNode;
}

interface WebTrashConfirmOptions {
  readonly destination: DeleteDestination;
  readonly entries?: readonly FileEntry[];
}

const LINK_HOP_LIMIT = 40;

function entryPath(entry: FileEntry): string {
  return entry.kind === 'document' ? entry.docName : entry.path;
}

function linkDestination(linkPath: string, target: string): string {
  const segments = linkPath.split('/').slice(0, -1);
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return segments.join('/');
}

function folderLinkAbove(
  path: string,
  links: ReadonlyMap<string, FileTreeLink>,
): [string, FileTreeLink] | undefined {
  const segments = path.split('/');
  for (let length = segments.length - 1; length > 0; length -= 1) {
    const prefix = segments.slice(0, length).join('/');
    const link = links.get(prefix);
    if (link) return [prefix, link];
  }
  return undefined;
}

function realPathThroughLinks(
  path: string,
  entries: readonly FileEntry[],
): { readonly linkPath: string; readonly realPath: string } | undefined {
  const folderLinks = new Map(
    entries.flatMap((entry) =>
      entry.kind === 'folder' && entry.link && !entry.link.broken
        ? [[entry.path, entry.link] as const]
        : [],
    ),
  );
  let firstLink: string | undefined;
  let current = path;
  for (let hop = 0; hop < LINK_HOP_LIMIT; hop += 1) {
    const above = folderLinkAbove(current, folderLinks);
    if (!above) break;
    const [linkPath, link] = above;
    firstLink ??= linkPath;
    current = `${linkDestination(linkPath, link.target)}${current.slice(linkPath.length)}`;
  }
  return firstLink === undefined ? undefined : { linkPath: firstLink, realPath: current };
}

export function folderPageThroughLinks(folderPath: string, entries: readonly FileEntry[]): string {
  return realPathThroughLinks(`${folderPath}/`, entries)?.realPath.replace(/\/$/, '') ?? folderPath;
}

function linkWebCopy(name: string): WebTrashConfirmCopy {
  return {
    itemName: name,
    customTitle: renderLocalizedMessage(msg({ message: 'Delete link {name}' }), {
      name: renderEntityName(name),
    }),
    customDescription: renderLocalizedMessage(
      msg({
        message:
          'Are you sure you want to delete the link {name}? Only the link is deleted; what it points to stays.',
      }),
      { name: renderEntityName(name) },
    ),
  };
}

export function buildTrashConfirmCopyWeb(
  targets: ReadonlyArray<FileTreeTarget>,
  options: WebTrashConfirmOptions,
): WebTrashConfirmCopy {
  const [only] = targets;
  const entries = options.entries ?? [];
  if (only !== undefined && targets.length === 1) {
    if (entries.some((entry) => entry.link && entryPath(entry) === only.path)) {
      return linkWebCopy(escapeNameForDisplay(only.path.slice(only.path.lastIndexOf('/') + 1)));
    }
    const through = realPathThroughLinks(only.path, entries);
    if (through) {
      const realName = through.realPath.slice(through.realPath.lastIndexOf('/') + 1);
      const realTarget: FileTreeTarget = { ...only, path: through.realPath, name: realName };
      const shownPath = escapeNameForDisplay(
        only.kind === 'folder'
          ? `${through.realPath}/`
          : only.kind === 'file'
            ? `${through.realPath}${only.docExt ?? '.md'}`
            : through.realPath,
      );
      const linkPath = escapeNameForDisplay(through.linkPath);
      return {
        ...ordinaryWebCopy([realTarget], options),
        customDetail: renderLocalizedMessage(
          msg({
            message:
              'You reached this item through the link {linkPath}. Deleting it deletes the real item at {shownPath}, not the link.',
          }),
          {
            linkPath: createElement('code', { dir: 'auto', translate: 'no' }, linkPath),
            shownPath: createElement('code', { dir: 'auto', translate: 'no' }, shownPath),
          },
        ),
      };
    }
  }
  if (
    targets.length > 1 &&
    targets.some(
      (target) =>
        entries.some((entry) => entry.link && entryPath(entry) === target.path) ||
        realPathThroughLinks(target.path, entries) !== undefined,
    )
  ) {
    return {
      ...ordinaryWebCopy(targets, options),
      customDetail: t`Some of these items are links or are reached through a link. Deleting a link deletes only the link. Deleting an item reached through a link deletes the real item, not the link.`,
    };
  }
  return ordinaryWebCopy(targets, options);
}

function draftWebCopy(targets: ReadonlyArray<FileTreeTarget>): WebTrashConfirmCopy {
  const [primary] = targets;
  const targetCount = targets.length;
  if (primary === undefined || targetCount > 1)
    return {
      itemName: undefined,
      customTitle: t`Delete selected pages`,
      customDescription: plural(targetCount, {
        one: 'This page is saved only on this device and hasn’t reached the brain yet. Deleting it can’t be undone.',
        other:
          'These # pages are saved only on this device and haven’t reached the brain yet. Deleting them can’t be undone.',
      }),
    };
  const itemName = trashTargetDisplayName(primary);
  return {
    itemName,
    customTitle: undefined,
    customDescription: renderLocalizedMessage(
      msg({
        message:
          '{itemName} is saved only on this device and hasn\u2019t reached the brain yet. Deleting it can\u2019t be undone.',
      }),
      { itemName: renderEntityName(itemName) },
    ),
  };
}

function ordinaryWebCopy(
  targets: ReadonlyArray<FileTreeTarget>,
  options: WebTrashConfirmOptions,
): WebTrashConfirmCopy {
  const { destination } = options;
  const trashRetentionDays =
    destination.to === 'project-trash' ? destination.retentionDays : undefined;
  const targetCount = targets.length;
  if (destination.to === 'this-device-only') return draftWebCopy(targets);
  const toTrash = destination.to !== 'nowhere';
  const trashLabels = { customConfirmLabel: t`Move to Trash`, customConfirmLabelBusy: t`Moving` };
  const [primary] = targets;
  if (primary === undefined || targetCount > 1) {
    if (!toTrash) {
      return {
        itemName: undefined,
        customTitle: t`Delete selected items`,
        customDescription: t`Are you sure you want to delete ${targetCount} selected items? Folders and all files inside them will be deleted. This action cannot be undone.`,
      };
    }
    return {
      itemName: undefined,
      customTitle: t`Move selected items to the Trash`,
      customDescription:
        trashRetentionDays === undefined
          ? t`Are you sure you want to move ${targetCount} selected items to the Trash? Folders and all files inside them will be moved too. You can restore them from the Trash in brain settings.`
          : t`Are you sure you want to move ${targetCount} selected items to the Trash? Folders and all files inside them will be moved too. You can restore them from the Trash in brain settings for ${trashRetentionDays} days.`,
      ...trashLabels,
    };
  }
  const folderName = escapeNameForDisplay(primary.name);
  const itemName = escapeNameForDisplay(
    primary.kind === 'folder'
      ? `${primary.name}/`
      : primary.kind === 'file'
        ? `${primary.name}${primary.docExt ?? '.md'}`
        : primary.name,
  );
  if (!toTrash) {
    return {
      itemName,
      customTitle: undefined,
      customDescription:
        primary.kind === 'folder'
          ? renderLocalizedMessage(
              msg({
                message:
                  'Are you sure you want to delete {folderName}/ and all files inside? This action cannot be undone.',
              }),
              { folderName: renderEntityName(folderName) },
            )
          : undefined,
    };
  }
  const customTitle = renderLocalizedMessage(msg({ message: 'Move {itemName} to the Trash' }), {
    itemName: renderEntityName(itemName),
  });
  if (trashRetentionDays !== undefined) {
    return {
      itemName,
      customTitle,
      customDescription:
        primary.kind === 'folder'
          ? renderLocalizedMessage(
              msg({
                message:
                  'Are you sure you want to move {folderName}/ and all files inside to the Trash? You can restore it from the Trash in brain settings for {trashRetentionDays} days.',
              }),
              { folderName: renderEntityName(folderName), trashRetentionDays },
            )
          : renderLocalizedMessage(
              msg({
                message:
                  'Are you sure you want to move {itemName} to the Trash? You can restore it from the Trash in brain settings for {trashRetentionDays} days.',
              }),
              { itemName: renderEntityName(itemName), trashRetentionDays },
            ),
      ...trashLabels,
    };
  }
  return {
    itemName,
    customTitle,
    customDescription:
      primary.kind === 'folder'
        ? renderLocalizedMessage(
            msg({
              message:
                'Are you sure you want to move {folderName}/ and all files inside to the Trash? You can restore it from the Trash in brain settings.',
            }),
            { folderName: renderEntityName(folderName) },
          )
        : renderLocalizedMessage(
            msg({
              message:
                'Are you sure you want to move {itemName} to the Trash? You can restore it from the Trash in brain settings.',
            }),
            { itemName: renderEntityName(itemName) },
          ),
    ...trashLabels,
  };
}

export function trashTargetDisplayName(target: FileTreeTarget): string {
  if (target.kind === 'folder') return `${escapeNameForDisplay(target.name)}/`;
  const name =
    target.kind === 'file' && target.docExt ? `${target.name}${target.docExt}` : target.name;
  return escapeNameForDisplay(name);
}

const NAMED_TARGET_LIMIT = 3;

export function notMovedToTrashDescription(targets: readonly FileTreeTarget[]) {
  const names = targets
    .slice(0, NAMED_TARGET_LIMIT)
    .map((target, index) =>
      createElement(
        Fragment,
        { key: target.path },
        index === 0 ? null : ', ',
        renderEntityName(trashTargetDisplayName(target)),
      ),
    );
  const more = targets.length - NAMED_TARGET_LIMIT;
  return more > 0
    ? renderLocalizedMessage(msg({ message: 'Not moved to the Trash: {names} and {more} more.' }), {
        names: names,
        more: more,
      })
    : renderLocalizedMessage(msg({ message: 'Not moved to the Trash: {names}.' }), {
        names: names,
      });
}

export function deleteFailedDetail(detail: string, notMoved: ReactNode) {
  return renderLocalizedMessage(msg({ message: '{notMoved} {detail}' }), {
    notMoved: notMoved,
    detail: createElement(Fragment, null, detail),
  });
}

export function treePathDisplayName(treePath: string): string {
  const isFolder = treePath.endsWith('/');
  const trimmed = isFolder ? treePath.slice(0, -1) : treePath;
  const name = escapeNameForDisplay(trimmed.slice(trimmed.lastIndexOf('/') + 1));
  return isFolder ? `${name}/` : name;
}
