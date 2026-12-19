import { isCloudBrainPath, parseCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { t } from '@lingui/core/macro';
import type { BrainAccessClassification } from '@/cloud-web/brain-access';
import { presentedBrainAccessAt, usePresentedBrainAccessAt } from '@/cloud-web/file-access';
import { toast } from '@/lib/toast';
import { brainAddressOfRoute } from './app-route';
import { getCloudBrain, getControlPlane } from './brain-capabilities';
import { getBrainScope, shownServerOrigin } from './brain-scope';
import { copyLinkWithToast } from './copy-text-with-toast';
import type { CloudBrainRef } from './data/clients/clients';
import { loadResource, useResource, useResourceQuery } from './data/resource';
import { hashFromDocOrArtifactName, hashFromDocPath } from './doc-hash';
import { loadCloudBrainShareAddress, shareBrain, shareWorkspaces } from './share/share-reads';

export interface BrainAddress {
  readonly workspace: string;
  readonly brain: string;
}

function desktopCloudBrain() {
  const cloud = getCloudBrain();
  return cloud === null ? null : parseCloudBrainUrl(cloud.projectUrl);
}

function brainAddressOf(
  brain: { readonly workspaceId: string; readonly alias: string } | undefined,
  workspaces: readonly { readonly id: string; readonly alias: string }[] | undefined,
): BrainAddress | null {
  const workspace = workspaces?.find((entry) => entry.id === brain?.workspaceId);
  return brain && workspace ? { workspace: workspace.alias, brain: brain.alias } : null;
}

function browserBrainAddress(
  path: string | null,
  access: BrainAccessClassification | null,
): BrainAddress | null {
  if (path === null || isCloudBrainPath(path)) return null;
  const [, workspace, brain] = path.split('/', 3);
  if (!workspace || !brain) return null;
  return { workspace, brain: access?.kind === 'member' ? access.brain.alias : brain };
}

export function useDocumentLinkAddress(): BrainAddress | null {
  const desktop = desktopCloudBrain() !== null;
  const brain = useResource(shareBrain, { enabled: desktop });
  const workspaces = useResource(shareWorkspaces, { enabled: desktop });
  const path = getBrainScope().brainPath;
  const access = usePresentedBrainAccessAt(path);
  return desktop ? brainAddressOf(brain, workspaces) : browserBrainAddress(path, access);
}

export function useDocumentLinkAddressPending(): boolean {
  const desktop = desktopCloudBrain() !== null;
  const brain = useResourceQuery(shareBrain, { enabled: desktop });
  const workspaces = useResourceQuery(shareWorkspaces, { enabled: desktop });
  return desktop && (brain.isPending || workspaces.isPending);
}

export async function loadDocumentLinkAddress(): Promise<BrainAddress | null> {
  if (desktopCloudBrain() === null) return null;
  try {
    const [brain, workspaces] = await Promise.all([
      loadResource(shareBrain, {}),
      loadResource(shareWorkspaces, {}),
    ]);
    return brainAddressOf(brain, workspaces);
  } catch {
    return null;
  }
}

export async function loadCloudBrainDocumentLinkAddress(
  brain: CloudBrainRef,
): Promise<BrainAddress | null> {
  try {
    const { brain: sharedBrain, workspaces } = await loadCloudBrainShareAddress(brain);
    return brainAddressOf(sharedBrain, workspaces);
  } catch {
    return null;
  }
}

export function documentLink(
  documentPath: string,
  anchor?: string | null,
  address?: BrainAddress | null,
): string | null {
  return linkForHash(hashFromDocOrArtifactName(documentPath, anchor), address);
}

export function documentLinkForCloudBrain(
  path: DocumentPath,
  anchor: string | null | undefined,
  brain: CloudBrainRef,
  address: BrainAddress | null,
): string | null {
  return linkForCloudHash(hashFromDocPath(path, anchor), brain.account.server, address);
}

export function copyLinkForHash(hash: string): void {
  if (desktopCloudBrain() === null) {
    copyLinkOrRefuse(hash, linkForHash(hash));
    return;
  }
  void loadDocumentLinkAddress().then((address) =>
    copyLinkOrRefuse(hash, linkForHash(hash, address)),
  );
}

export function copyableLinkForHash(
  hash: string,
  address: BrainAddress | null,
): string | Promise<string> {
  return linkForHash(hash, address) ?? loadLinkForHash(hash);
}

async function loadLinkForHash(hash: string): Promise<string> {
  const link = linkForHash(hash, await loadDocumentLinkAddress());
  if (link === null) throw new Error(`no link for ${hash}`);
  return link;
}

function copyLinkOrRefuse(hash: string, link: string | null): void {
  if (link === null) {
    console.warn('[document-link] no project link for', hash);
    toast.show({ title: t`Couldn't copy the link`, tone: 'error' });
    return;
  }
  copyLinkWithToast(link);
}

export function linkForHash(hash: string, address?: BrainAddress | null): string | null {
  const desktopBrain = desktopCloudBrain();
  if (desktopBrain !== null) {
    return linkForCloudHash(hash, desktopBrain.origin, address ?? null);
  }
  if (getControlPlane().kind === 'cloud') {
    const path = getBrainScope().brainPath;
    return linkForCloudHash(
      hash,
      window.location.origin,
      address ?? browserBrainAddress(path, path === null ? null : presentedBrainAccessAt(path)),
    );
  }
  let url: URL;
  try {
    url = new URL(
      (window.okDesktop === undefined ? null : shownServerOrigin()) ??
        window.location.origin + window.location.pathname,
    );
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  url.search = '';
  url.hash = hash;
  return url.href;
}

function linkForCloudHash(
  hash: string,
  origin: string,
  address: BrainAddress | null,
): string | null {
  if (address === null) return null;
  let url: URL;
  try {
    url = new URL(`${origin}/${address.workspace}/${address.brain}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || /^(localhost|127\..*|\[::1\])$/i.test(url.hostname)) return null;
  return new URL(brainAddressOfRoute(url.pathname, hash), url.origin).href;
}
