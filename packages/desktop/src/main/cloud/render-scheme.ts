import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import { INLINE_RENDERABLE_EXTENSIONS } from '@inkeep/openknowledge-core/asset-constants';
import { type HostNameRules, windowsSegmentHazard } from '@inkeep/openknowledge-core/asset-naming';
import { cloudAssetContentType } from '@inkeep/openknowledge-core/asset-type';
import { ASSET_VERSION_PARAM } from '@inkeep/openknowledge-core/constants/asset-links';
import { CLOUD_LOCAL_RENDER_SCHEME } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  fileRouteOfName,
  NAME_ONLY_SCOPE,
  routeAndAdmit,
} from '@inkeep/openknowledge-core/route-admit';
import { formatUploadEtag } from '@inkeep/openknowledge-core/uploads';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import type { ContainedFile, ContainedOpen } from '@inkeep/openknowledge-daemon/containment';
import type { CloudAssetRootKind } from '../state-store.ts';

export const CLOUD_RENDER_SCHEME = CLOUD_LOCAL_RENDER_SCHEME;

export const CLOUD_RENDER_SCHEME_PRIVILEGES = {
  standard: true,
  secure: true,
  supportFetchAPI: true,
  corsEnabled: true,
  stream: true,
} as const;

const RENDER_TOKEN = /^[0-9a-f]{32}$/;

const RENDER_ROOT_KINDS: Readonly<Record<CloudAssetRootKind, true>> = {
  staging: true,
  folder: true,
};

const DIGEST_CHUNK_BYTES = 1024 * 1024;

type RenderRefusal =
  | 'foreign-initiator'
  | 'unknown-token'
  | 'bad-path'
  | 'not-renderable'
  | 'no-root'
  | 'absent'
  | 'contained-read-refused'
  | 'unreadable'
  | 'not-synced'
  | 'local-copy-differs'
  | 'local-copy-behind'
  | 'listed-version-unconfirmed'
  | 'range-not-satisfiable';

const REFUSAL_STATUS: Readonly<Record<RenderRefusal, number>> = {
  'foreign-initiator': 403,
  'unknown-token': 403,
  'bad-path': 400,
  'not-renderable': 403,
  'no-root': 404,
  absent: 404,
  'contained-read-refused': 403,
  unreadable: 404,
  'not-synced': 404,
  'local-copy-differs': 409,
  'local-copy-behind': 409,
  'listed-version-unconfirmed': 409,
  'range-not-satisfiable': 416,
};

type MediaPolicy = 'image' | 'svg' | 'pdf' | 'media' | 'plain';

const INERT_CSP = "sandbox; default-src 'none'";

const MEDIA_POLICY_CSP: Readonly<Record<MediaPolicy, string>> = {
  image: INERT_CSP,
  svg: "sandbox; default-src 'none'; style-src 'unsafe-inline'",
  pdf: INERT_CSP,
  media: "sandbox allow-scripts; default-src 'none'; media-src 'self'",
  plain: INERT_CSP,
};

export interface RenderSchemeRequest {
  readonly url: string;
  readonly headers: Pick<Headers, 'get'>;
  readonly initiatorOrigin?: string | null;
}

export type SyncedCopy =
  | { readonly kind: 'pending' }
  | { readonly kind: 'settled'; readonly sha256: string; readonly etag?: string };

export interface LocalAssetSchemeDeps {
  readonly isLive: (token: string) => boolean;
  readonly rootOf: (token: string, kind: CloudAssetRootKind) => string | null;
  readonly openContained: (root: string, relPath: string) => Promise<ContainedOpen>;
  readonly syncedCopyOf: (token: string, relPath: string) => Promise<SyncedCopy | null>;
  readonly digestOf: (file: ContainedFile) => Promise<string>;
  readonly hostNameRules: HostNameRules;
}

export type RenderOutcome =
  | { readonly kind: 'served'; readonly response: Response }
  | { readonly kind: 'refused'; readonly refusal: RenderRefusal; readonly response: Response };

interface RenderTarget {
  readonly token: string;
  readonly kind: CloudAssetRootKind;
  readonly relPath: string;
}

type ByteSpan = { readonly start: number; readonly end: number };

type RangeAnswer =
  | { readonly kind: 'whole' }
  | { readonly kind: 'span'; readonly span: ByteSpan }
  | { readonly kind: 'unsatisfiable' };

function isRenderRootKind(value: string): value is CloudAssetRootKind {
  return Object.hasOwn(RENDER_ROOT_KINDS, value);
}

function isSafeSegment(segment: string, rules: HostNameRules): boolean {
  if (segment === '' || segment.startsWith('.')) return false;
  if (segment.includes('/') || segment.includes('\0')) return false;
  return rules !== 'windows' || windowsSegmentHazard(segment) === null;
}

function decodeSegment(raw: string, rules: HostNameRules): string | null {
  try {
    const segment = decodeURIComponent(raw);
    return isSafeSegment(segment, rules) ? segment : null;
  } catch {
    return null;
  }
}

function renderUrlOf(rawUrl: string): URL | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== `${CLOUD_RENDER_SCHEME}:`) return null;
  if (url.username !== '' || url.password !== '' || url.port !== '') return null;
  return RENDER_TOKEN.test(url.hostname) ? url : null;
}

function targetOf(url: URL, rules: HostNameRules): RenderTarget | null {
  const [, kind, ...rawSegments] = url.pathname.split('/');
  if (kind === undefined || !isRenderRootKind(kind) || rawSegments.length === 0) return null;
  const segments: string[] = [];
  for (const raw of rawSegments) {
    const segment = decodeSegment(raw, rules);
    if (segment === null) return null;
    segments.push(segment);
  }
  return { token: url.hostname, kind, relPath: segments.join('/') };
}

export function renderSchemeUrl(token: string, kind: CloudAssetRootKind, relPath: string): string {
  const encoded = relPath.split('/').map(encodeURIComponent).join('/');
  return `${CLOUD_RENDER_SCHEME}://${token}/${kind}/${encoded}`;
}

function mediaPolicyOf(relPath: string): MediaPolicy | null {
  if (routeAndAdmit({ relPath }, NAME_ONLY_SCOPE).route === 'out-of-scope') return null;
  if (fileRouteOfName(relPath) === 'page') return null;
  const ext = extensionOf(relPath);
  if (!INLINE_RENDERABLE_EXTENSIONS.has(ext)) return null;
  if (ext === 'svg') return 'svg';
  const type = cloudAssetContentType(ext);
  if (type === 'application/pdf') return 'pdf';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/') || type.startsWith('audio/')) return 'media';
  return 'plain';
}

export function isLocallyRenderable(relPath: string): boolean {
  return mediaPolicyOf(relPath) !== null;
}

function parseRange(header: string | null, size: number): RangeAnswer {
  if (header === null) return { kind: 'whole' };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (match === null) return { kind: 'whole' };
  const [, first = '', last = ''] = match;
  if (first === '' && last === '') return { kind: 'whole' };
  if (first === '') {
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return { kind: 'unsatisfiable' };
    return { kind: 'span', span: { start: Math.max(0, size - suffix), end: size - 1 } };
  }
  const start = Number(first);
  if (last !== '' && Number(last) < start) return { kind: 'whole' };
  if (start >= size) return { kind: 'unsatisfiable' };
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  return { kind: 'span', span: { start, end } };
}

export async function sha256OfContainedFile(file: ContainedFile): Promise<string> {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(DIGEST_CHUNK_BYTES, file.size)));
  for (let position = 0; position < file.size; ) {
    const { bytesRead } = await file.handle.read(chunk, 0, chunk.byteLength, position);
    if (bytesRead === 0) break;
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest('hex');
}

function refused(refusal: RenderRefusal, headers?: Record<string, string>): RenderOutcome {
  return {
    kind: 'refused',
    refusal,
    response: new Response(null, {
      status: REFUSAL_STATUS[refusal],
      headers: { 'Cache-Control': 'no-store', ...headers },
    }),
  };
}

async function refusedClosing(file: ContainedFile, refusal: RenderRefusal): Promise<RenderOutcome> {
  await file.handle.close().catch(() => undefined);
  return refused(refusal);
}

function bodyOf(file: ContainedFile, span: ByteSpan): ReadableStream<Uint8Array> {
  return Readable.toWeb(
    file.handle.createReadStream({ start: span.start, end: span.end }),
  ) as ReadableStream<Uint8Array>;
}

function served(file: ContainedFile, policy: MediaPolicy, range: RangeAnswer): RenderOutcome {
  const ext = extensionOf(file.diskRelPath);
  const headers: Record<string, string> = {
    'Content-Type': cloudAssetContentType(ext),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': MEDIA_POLICY_CSP[policy],
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': APP_SHELL_ORIGIN,
  };
  if (range.kind === 'span') {
    const { start, end } = range.span;
    headers['Content-Range'] = `bytes ${start}-${end}/${file.size}`;
    headers['Content-Length'] = String(end - start + 1);
    return {
      kind: 'served',
      response: new Response(bodyOf(file, range.span), { status: 206, headers }),
    };
  }
  headers['Content-Length'] = String(file.size);
  const body = file.size === 0 ? null : bodyOf(file, { start: 0, end: file.size - 1 });
  if (body === null) void file.handle.close().catch(() => undefined);
  return { kind: 'served', response: new Response(body, { status: 200, headers }) };
}

function unopened(open: Exclude<ContainedOpen, ContainedFile>): RenderRefusal {
  switch (open.kind) {
    case 'absent':
      return 'absent';
    case 'refused':
      return 'contained-read-refused';
    case 'undetermined':
      return 'unreadable';
  }
}

async function differsFromSettled(
  file: ContainedFile,
  synced: SyncedCopy | null,
  deps: LocalAssetSchemeDeps,
): Promise<RenderRefusal | null> {
  if (synced?.kind !== 'settled') return null;
  try {
    return (await deps.digestOf(file)) === synced.sha256 ? null : 'local-copy-differs';
  } catch {
    return 'unreadable';
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

async function behindListedVersion(
  file: ContainedFile,
  synced: SyncedCopy | null,
  listed: string | null,
  deps: LocalAssetSchemeDeps,
): Promise<RenderRefusal | null> {
  if (listed === null) return null;
  const isLocalDigest = SHA256_HEX.test(listed);
  if (!isLocalDigest && synced?.kind === 'settled' && synced.etag !== undefined) {
    return synced.etag === listed ? null : 'local-copy-behind';
  }
  try {
    const sha256 = synced?.kind === 'settled' ? synced.sha256 : await deps.digestOf(file);
    if (isLocalDigest) return sha256 === listed ? null : 'local-copy-behind';
    const wholeFileEtag = formatUploadEtag({ kind: 'sha256', value: sha256 });
    return wholeFileEtag === listed ? null : 'listed-version-unconfirmed';
  } catch {
    return 'unreadable';
  }
}

function localAssetGateRefusal(
  request: RenderSchemeRequest,
  url: URL | null,
  deps: LocalAssetSchemeDeps,
): RenderRefusal | null {
  if (request.initiatorOrigin !== APP_SHELL_ORIGIN) return 'foreign-initiator';
  if (url === null || !deps.isLive(url.hostname)) return 'unknown-token';
  return null;
}

export async function localAssetHandler(
  request: RenderSchemeRequest,
  deps: LocalAssetSchemeDeps,
): Promise<RenderOutcome> {
  const url = renderUrlOf(request.url);
  const gate = localAssetGateRefusal(request, url, deps);
  if (gate !== null) return refused(gate);
  return serveFile(request, url, deps);
}

async function serveFile(
  request: RenderSchemeRequest,
  url: URL | null,
  deps: LocalAssetSchemeDeps,
): Promise<RenderOutcome> {
  const target = url === null ? null : targetOf(url, deps.hostNameRules);
  if (target === null) return refused('bad-path');
  const policy = mediaPolicyOf(target.relPath);
  if (policy === null) return refused('not-renderable');
  const root = deps.rootOf(target.token, target.kind);
  if (root === null) return refused('no-root');
  const synced =
    target.kind === 'folder' ? await deps.syncedCopyOf(target.token, target.relPath) : null;
  if (target.kind === 'folder' && synced === null) return refused('not-synced');

  const open = await deps.openContained(root, target.relPath);
  if (open.kind !== 'opened') return refused(unopened(open));
  const differs =
    (await differsFromSettled(open, synced, deps)) ??
    (await behindListedVersion(
      open,
      synced,
      url?.searchParams.get(ASSET_VERSION_PARAM) ?? null,
      deps,
    ));
  if (differs !== null) return refusedClosing(open, differs);
  const range = parseRange(request.headers.get('range'), open.size);
  if (range.kind === 'unsatisfiable') {
    await open.handle.close().catch(() => undefined);
    return refused('range-not-satisfiable', { 'Content-Range': `bytes */${open.size}` });
  }
  return served(open, policy, range);
}
