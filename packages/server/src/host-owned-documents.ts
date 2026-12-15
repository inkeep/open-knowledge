import type { Extension } from '@hocuspocus/server';
import { isReservedForUserTree, SYSTEM_DOC_NAME } from './cc1-broadcast.ts';
import type { CollaborationPersistence } from './storage/providers.ts';

export interface HostOwnedDocuments {
  owns(name: string): boolean;
  readonly extension: HostOwnedDocumentExtension;
}

const ROUTED_HOOKS = [
  'onConnect',
  'onLoadDocument',
  'onStoreDocument',
  'beforeSync',
  'afterUnloadDocument',
] as const;

type RoutedHook = (typeof ROUTED_HOOKS)[number];

type HostOwnedDocumentExtension = Pick<Extension, RoutedHook>;

export function ownedByHost(owned: HostOwnedDocuments | undefined, name: string): boolean {
  return (
    owned !== undefined &&
    name !== SYSTEM_DOC_NAME &&
    isReservedForUserTree(name) &&
    owned.owns(name)
  );
}

export function routeHostOwnedDocuments(
  persistence: Pick<CollaborationPersistence, 'extension'>,
  owned: HostOwnedDocuments | undefined,
): Pick<CollaborationPersistence, 'extension'> {
  if (owned === undefined) return persistence;
  const content = persistence.extension;
  const routed: Extension = { ...content };
  for (const hook of ROUTED_HOOKS) {
    const contentHook = content[hook] as
      | ((payload: { documentName: string }) => Promise<unknown>)
      | undefined;
    const ownedHook = owned.extension[hook] as
      | ((payload: { documentName: string }) => Promise<unknown>)
      | undefined;
    if (contentHook === undefined && ownedHook === undefined) continue;
    (routed as Record<RoutedHook, unknown>)[hook] = async (payload: { documentName: string }) => {
      if (ownedByHost(owned, payload.documentName))
        return ownedHook?.call(owned.extension, payload);
      return contentHook?.call(content, payload);
    };
  }
  return { extension: routed };
}
