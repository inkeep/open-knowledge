import { acceptedCloudBrainBaseUrls, parseCloudBrainUrl } from './cloud-brain-url.ts';
import { isReservedCatalogPath, stripMdExt } from './constants/cc1.ts';
import { CLOUD_DESKTOP } from './constants/product.ts';
import { isValidDocRouteAnchor, isValidDocRouteName } from './doc-route.ts';
import { type DocumentPath, DocumentPathSchema } from './document-path.ts';
import { type CloudServer, parseCloudServer } from './names/references.ts';
import { AliasSchema, isReservedWorkspaceAlias } from './public-api/alias-schema.ts';
import { hasControlCharacter } from './util/doc-name.ts';

export { APPLE_APP_LINKS_PATH, appleAppLinks } from './apple-app-links.ts';

const MAX_LINK_LENGTH = 16384;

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

export interface CloudDesktopLink {
  readonly projectUrl: string;
  readonly destination: CloudDocumentDestination;
}

function validDestination(destination: {
  readonly path: string;
  readonly anchor?: string;
}): boolean {
  const { path, anchor } = destination;
  return (
    isValidDocRouteName(path) &&
    !isReservedCatalogPath(stripMdExt(path)) &&
    (anchor === undefined || isValidDocRouteAnchor(anchor))
  );
}

export function buildCloudDesktopLink(
  brainUrl: string,
  destination: CloudDocumentDestination,
): string | null {
  const parsed = parseCloudBrainUrl(brainUrl);
  if (!parsed || !validDestination(destination)) return null;
  const url = new URL(`${CLOUD_DESKTOP.protocolScheme}://brain`);
  url.searchParams.set('brain', parsed.projectUrl);
  url.searchParams.set('path', destination.path);
  if (destination.anchor !== undefined) url.searchParams.set('anchor', destination.anchor);
  return url.href.length <= MAX_LINK_LENGTH ? url.href : null;
}

export function parseCloudDesktopLink(input: string): CloudDesktopLink | null {
  if (input.length > MAX_LINK_LENGTH || hasControlCharacter(input)) return null;
  let url: URL;
  try {
    url = new URL(input);
    decodeURIComponent(url.search.replace(/\+/g, ' '));
  } catch {
    return null;
  }
  if (
    url.protocol !== `${CLOUD_DESKTOP.protocolScheme}:` ||
    url.hostname !== 'brain' ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    (url.pathname !== '' && url.pathname !== '/') ||
    url.hash !== '' ||
    [...url.searchParams.keys()].some((key) => !['brain', 'path', 'anchor'].includes(key)) ||
    url.searchParams.getAll('brain').length !== 1 ||
    url.searchParams.getAll('path').length !== 1 ||
    url.searchParams.getAll('anchor').length > 1
  )
    return null;
  const brainInput = url.searchParams.get('brain') ?? '';
  const parsed = parseCloudBrainUrl(brainInput);
  if (!parsed || !acceptedCloudBrainBaseUrls(parsed.origin, parsed.projectId).includes(brainInput))
    return null;
  const path = DocumentPathSchema.safeParse(url.searchParams.get('path'));
  if (!path.success) return null;
  const anchor = url.searchParams.get('anchor');
  const destination = { path: path.data, ...(anchor === null ? {} : { anchor }) };
  return validDestination(destination) ? { projectUrl: parsed.projectUrl, destination } : null;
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
  if (input.length > MAX_LINK_LENGTH || hasControlCharacter(input)) return null;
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
