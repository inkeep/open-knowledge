import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import {
  ASSET_DELIVERY_BYTES,
  ASSET_DELIVERY_HEADER,
  CLOUD_UPLOAD_SLOT_HOLD_SECONDS,
  cloudUploadHoldSeconds,
} from '@inkeep/openknowledge-core/asset-constants';
import type { servedDigester } from '@inkeep/openknowledge-core/server';
import { parseUploadEtag } from '@inkeep/openknowledge-core/uploads';
import { boundedErrnoCode } from '@inkeep/openknowledge-core/util/cause-code';
import {
  assetHrefAt,
  assetVersionHrefAt,
  type BrainHrefBase,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { type CallToolResult, toolError } from '@inkeep/openknowledge-server/brain-forwarding';
import { brainCliProduct } from './running-product.ts';
import { object } from './schema.ts';

const BRAIN_ROOT = '/brain/';
const tempPrefix = () => `${brainCliProduct().cliCommandName}-`;
const DOWNLOAD_GRACE_SECONDS = 12;

interface BrainAccess {
  readonly brain: BrainHrefBase;
  readonly token: string;
}

export type FileDownloadAccess =
  | ({ readonly ok: true } & BrainAccess)
  | { readonly ok: false; readonly message: string; readonly retryable?: boolean };

export interface FileDownloads {
  readonly access: () => Promise<FileDownloadAccess>;
  readonly fetch: typeof fetch;
  readonly signal: AbortSignal;
  readonly timeoutMs?: (size: number) => number;
}

type Saved = { readonly localPath: string } | { readonly downloadError: string };

class BodyInterrupted extends Error {}

export class DownloadConfigurationError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

type Folder =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly error: unknown };

function downloadTimeoutMs(size: number): number {
  const holdSeconds =
    Number.isFinite(size) && size >= 0
      ? cloudUploadHoldSeconds(size)
      : CLOUD_UPLOAD_SLOT_HOLD_SECONDS;
  return (holdSeconds + DOWNLOAD_GRACE_SECONDS) * 1000;
}

function causeOf(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  for (const candidate of [error, error.cause]) {
    if (candidate instanceof Error && 'code' in candidate && typeof candidate.code === 'string')
      return candidate.code;
  }
  return error.message === '' ? undefined : error.message;
}

function downloadFailure(message: string, error: unknown): { readonly downloadError: string } {
  const cause = causeOf(error);
  return { downloadError: cause === undefined ? `${message}.` : `${message} (${cause}).` };
}

async function* bodyChunks(
  body: ReadableStream<Uint8Array> | null,
  digester: ReturnType<typeof servedDigester>,
): AsyncGenerator<Uint8Array> {
  if (body === null) return;
  try {
    for await (const chunk of body) {
      digester.update(chunk);
      yield chunk;
    }
  } catch (error) {
    throw new BodyInterrupted('The download body failed', { cause: error });
  }
}

function brainSegments(path: unknown): string[] | undefined {
  if (typeof path !== 'string' || !path.startsWith(BRAIN_ROOT)) return undefined;
  const segments = path.slice(BRAIN_ROOT.length).split('/');
  return segments.every(
    (segment) => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes(sep),
  )
    ? segments
    : undefined;
}

type AssetDownload =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly downloadError: string;
      readonly retryable: boolean;
      readonly saving?: true;
    };

async function newFileMode(folder: string): Promise<number> {
  const probe = join(folder, `.${randomUUID()}.mode`);
  const handle = await open(probe, 'wx');
  try {
    return (await handle.stat()).mode & 0o777;
  } finally {
    await handle.close().finally(() => rm(probe, { force: true }));
  }
}

async function savedFileMode(destination: string, newMode: number): Promise<number> {
  try {
    const replaced = await lstat(destination);
    if (replaced.isFile()) return replaced.mode & 0o777;
  } catch (error) {
    if (boundedErrnoCode(error) !== 'ENOENT') throw error;
  }
  return newMode;
}

async function writeStaging(
  staging: string,
  chunks: AsyncIterable<Uint8Array>,
  served: () => Promise<boolean>,
  destination: string,
): Promise<boolean> {
  const newMode = await newFileMode(dirname(staging));
  const handle = await open(staging, 'wx', 0o600);
  try {
    await handle.writeFile(chunks);
    if (!(await served())) return false;
    const mode = await savedFileMode(destination, newMode);
    if (((await handle.stat()).mode & 0o777) !== mode) await handle.chmod(mode);
    return true;
  } finally {
    await handle.close();
  }
}

function retryableStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 408 || status === 429 || status >= 500;
}

async function downloadAsset(
  access: BrainAccess | { readonly link: string },
  file: {
    readonly path: string;
    readonly size: number;
    readonly version?: { readonly assetId: string; readonly id: string };
  },
  destination: string,
  saveFailure: string,
  deps: Pick<FileDownloads, 'fetch' | 'signal' | 'timeoutMs'>,
): Promise<AssetDownload> {
  const url = new URL(
    'link' in access
      ? access.link
      : file.version === undefined
        ? assetHrefAt(access.brain, file.path)
        : assetVersionHrefAt(access.brain, file.version.assetId, file.version.id),
  );
  const timeout = AbortSignal.timeout((deps.timeoutMs ?? downloadTimeoutMs)(file.size));
  const signal = AbortSignal.any([deps.signal, timeout]);
  let response: Response;
  try {
    response = await deps.fetch(url, {
      ...('link' in access
        ? {}
        : {
            headers: {
              authorization: `Bearer ${access.token}`,
              [ASSET_DELIVERY_HEADER]: ASSET_DELIVERY_BYTES,
            },
          }),
      redirect: 'manual',
      signal,
    });
  } catch (error) {
    return timeout.aborted
      ? { ok: false, downloadError: 'The download timed out.', retryable: true }
      : { ok: false, retryable: true, ...downloadFailure('Cloud could not be reached', error) };
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400))
      return {
        ok: false,
        downloadError: 'Cloud answered with a redirect instead of the file.',
        retryable: false,
      };
    return {
      ok: false,
      downloadError:
        response.status === 401 || response.status === 403
          ? 'link' in access
            ? `The download link expired or was refused (HTTP ${response.status}). Run read_asset again to request a new link.`
            : `Cloud refused this computer's sign-in for the download (HTTP ${response.status}). Open ${brainCliProduct().productName} and sign in, then retry.`
          : `Cloud answered HTTP ${response.status}.`,
      retryable:
        !('link' in access && (response.status === 401 || response.status === 403)) &&
        retryableStatus(response.status),
    };
  }
  const named = parseUploadEtag(response.headers.get('etag') ?? '');
  const { servedDigester, servedDigestMatches } = await import('@inkeep/openknowledge-core/server');
  const digester = servedDigester(named?.kind === 'sha256_parts' ? named.partSize : null);
  const staging = join(dirname(destination), `.${randomUUID()}.download`);
  try {
    const served = await writeStaging(
      staging,
      bodyChunks(response.body, digester),
      async () => named === undefined || (await servedDigestMatches(digester.finish(), named)),
      destination,
    );
    if (!served) {
      await rm(staging, { force: true });
      return {
        ok: false,
        downloadError: 'The download did not match the file in Cloud.',
        retryable: true,
      };
    }
    await rename(staging, destination);
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    await rm(staging, { force: true }).catch(() => {});
    if (!(error instanceof BodyInterrupted))
      return {
        ok: false,
        retryable: false,
        saving: true,
        ...downloadFailure(saveFailure, error),
      };
    return timeout.aborted
      ? { ok: false, downloadError: 'The download timed out.', retryable: true }
      : {
          ok: false,
          retryable: true,
          ...downloadFailure('The download was interrupted', error.cause),
        };
  }
  return { ok: true };
}

async function save(
  entry: Readonly<Record<string, unknown>>,
  access: BrainAccess,
  folder: () => Promise<Folder>,
  deps: FileDownloads,
): Promise<Saved> {
  const segments = brainSegments(entry.path);
  if (!segments) return { downloadError: 'The brain named a file outside itself.' };
  const directory = await folder();
  if (!directory.ok)
    return downloadFailure(
      'No temporary folder could be created on this computer',
      directory.error,
    );
  const file = join(directory.path, ...segments);
  const saveFailure = `The file could not be saved under ${directory.path}`;
  try {
    await mkdir(dirname(file), { recursive: true });
  } catch (error) {
    return downloadFailure(saveFailure, error);
  }
  const downloaded = await downloadAsset(
    access,
    {
      path: segments.join('/'),
      size: typeof entry.size === 'number' ? entry.size : Number.NaN,
    },
    file,
    saveFailure,
    deps,
  );
  return downloaded.ok ? { localPath: file } : { downloadError: downloaded.downloadError };
}

export async function downloadFilesRead(
  result: CallToolResult,
  deps: FileDownloads,
): Promise<CallToolResult> {
  const body = result.structuredContent;
  if (!object(body) || !Array.isArray(body.filesRead) || body.filesRead.length === 0) return result;
  const access = await deps.access();
  let directory: Promise<Folder> | undefined;
  const folder = () => {
    directory ??= mkdtemp(join(tmpdir(), tempPrefix())).then(
      (path): Folder => ({ ok: true, path }),
      (error: unknown): Folder => ({ ok: false, error }),
    );
    return directory;
  };
  const filesRead: unknown[] = [];
  for (const entry of body.filesRead) {
    if (!object(entry)) filesRead.push(entry);
    else if (!access.ok) filesRead.push({ ...entry, downloadError: access.message });
    else {
      const saved = await save(entry, access, folder, deps);
      if ('localPath' in saved) {
        const { link: _held, ...kept } = entry;
        filesRead.push({ ...kept, ...saved });
      } else filesRead.push({ ...entry, ...saved });
    }
  }
  return { ...result, structuredContent: { ...body, filesRead } };
}

export async function saveReadFile(
  result: CallToolResult,
  file: string,
  deps: FileDownloads & {
    readonly linkPolicy:
      | { readonly accepts: (url: URL) => boolean | Promise<boolean> }
      | { readonly message: string; readonly retryable: boolean };
  },
  version?: string,
): Promise<CallToolResult> {
  const body = result.structuredContent;
  if (!object(body) || object(body.error) || typeof body.path !== 'string') return result;
  const { path, assetId } = body;
  if (version !== undefined && typeof assetId !== 'string')
    return toolError(
      'download-failed',
      `Could not download version ${version} of ${path}: the answer named no file ID.`,
      false,
    );
  const failed = (downloadError: string, retryable: boolean) =>
    toolError('download-failed', `Could not download ${path}: ${downloadError}`, retryable);
  if (typeof body.link === 'string') {
    if ('message' in deps.linkPolicy)
      return failed(deps.linkPolicy.message, deps.linkPolicy.retryable);
    const link = URL.parse(body.link);
    if (link === null || link.username !== '' || link.password !== '')
      return failed('Cloud returned a malformed download link or embedded credentials.', false);
    let accepted: boolean;
    try {
      accepted = await deps.linkPolicy.accepts(link);
    } catch (error) {
      deps.signal.throwIfAborted();
      if (error instanceof DownloadConfigurationError)
        return failed(error.message, error.retryable);
      throw error;
    }
    if (!accepted)
      return failed(
        `The download origin ${link.origin} is not trusted by this Cloud deployment.`,
        false,
      );
  }
  const access =
    typeof body.link === 'string' ? { ok: true as const, link: body.link } : await deps.access();
  if (!access.ok) return failed(access.message, access.retryable ?? true);
  const downloaded = await downloadAsset(
    access,
    {
      path,
      size: typeof body.size === 'number' ? body.size : Number.NaN,
      ...(version === undefined || typeof assetId !== 'string'
        ? {}
        : { version: { assetId, id: version } }),
    },
    file,
    `${path} could not be saved to ${file}`,
    deps,
  );
  if (!downloaded.ok)
    return downloaded.saving
      ? toolError('download-failed', downloaded.downloadError, false)
      : failed(downloaded.downloadError, downloaded.retryable);
  return { ...result, structuredContent: { ...body, localPath: file } };
}
