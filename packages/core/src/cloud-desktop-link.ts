import { parseCloudBrainUrl } from './cloud-brain-url.ts';
import { isReservedCatalogPath } from './constants/cc1.ts';
import { DESKTOP_PRODUCTS, type DesktopProductName } from './constants/product.ts';
import { isValidDocRouteAnchor, isValidDocRouteName } from './doc-route.ts';
import type { DocumentPath } from './document-path.ts';
import { type CloudServer, parseCloudServer } from './names/references.ts';
import { AliasSchema, isReservedWorkspaceAlias } from './public-api/alias-schema.ts';
import { hasControlCharacter } from './util/doc-name.ts';

export { APPLE_APP_LINKS_PATH, appleAppLinks } from './apple-app-links.ts';

export const MAX_CLOUD_LINK_LENGTH = 16384;

export interface CloudDocumentDestination {
  readonly path: DocumentPath;
  readonly anchor?: string;
  readonly thread?: never;
  readonly agentSession?: never;
}

export interface CloudThreadDestination {
  readonly thread: string;
  readonly path?: never;
  readonly anchor?: never;
  readonly agentSession?: never;
}

export interface CloudAgentSessionDestination {
  readonly agentSession: string;
  readonly path?: never;
  readonly anchor?: never;
  readonly thread?: never;
}

export type CloudWindowDestination = CloudThreadDestination | CloudAgentSessionDestination;

export type CloudBrainDestination = CloudDocumentDestination | CloudWindowDestination;

export function isValidCloudDocumentPath(path: DocumentPath): boolean {
  return isValidDocRouteName(path) && !isReservedCatalogPath(path);
}

export function buildOpenInDesktopLink(
  brainUrl: string,
  destination: CloudDocumentDestination,
  product: DesktopProductName = 'stable',
): string | null {
  const parsed = parseCloudBrainUrl(brainUrl);
  if (!parsed || !isValidCloudDocumentPath(destination.path)) return null;
  if (destination.anchor !== undefined && !isValidDocRouteAnchor(destination.anchor)) return null;
  const url = new URL(`${DESKTOP_PRODUCTS[product].protocolScheme}://open`);
  url.searchParams.set('brain', parsed.projectUrl);
  url.searchParams.set('path', destination.path);
  if (destination.anchor !== undefined) url.searchParams.set('anchor', destination.anchor);
  return url.href.length <= MAX_CLOUD_LINK_LENGTH ? url.href : null;
}

const CLOUD_PAGE_PATH = /^\/([^/]+)\/([^/]+)(?:\/?|\/~(?:\/.*)?)$/;

export interface CloudPageLink {
  readonly server: CloudServer;
  readonly workspace: string;
  readonly brain: string;
  readonly path: string;
}

function unreservedSpelling(segment: string): string {
  return segment.replace(/%([0-9A-Fa-f]{2})/g, (spelled, hex: string) => {
    const character = String.fromCharCode(Number.parseInt(hex, 16));
    return /^[A-Za-z0-9\-._~]$/.test(character) ? character : spelled;
  });
}

export function parseCloudPageLink(input: string): CloudPageLink | null {
  if (input.length > MAX_CLOUD_LINK_LENGTH || hasControlCharacter(input)) return null;
  const url = URL.parse(input);
  if (url === null || url.username !== '' || url.password !== '') return null;
  const match = CLOUD_PAGE_PATH.exec(url.pathname);
  const server = parseCloudServer(url.origin);
  if (match === null || server === undefined) return null;
  const [, workspaceSegment = '', brainSegment = ''] = match;
  const workspace = AliasSchema.safeParse(unreservedSpelling(workspaceSegment));
  const brain = AliasSchema.safeParse(unreservedSpelling(brainSegment));
  if (!workspace.success || !brain.success || isReservedWorkspaceAlias(workspace.data)) return null;
  const rest = url.pathname.slice(`/${workspaceSegment}/${brainSegment}`.length);
  return {
    server,
    workspace: workspace.data,
    brain: brain.data,
    path: `/${workspace.data}/${brain.data}${rest}${url.search}${url.hash}`,
  };
}

export interface CloudBrainAddress {
  readonly server: CloudServer;
  readonly path: string;
}

export function cloudBrainAddressOf({
  server,
  path,
}: {
  readonly server: string;
  readonly path: string;
}): CloudBrainAddress | undefined {
  const page = parseCloudPageLink(`${server}${path}`);
  return page === null
    ? undefined
    : { server: page.server, path: `/${page.workspace}/${page.brain}` };
}
