import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { FileRead } from '../../../bash/brain-shell.ts';
import type { ExecAssetLinks, ExecCallDeps } from '../../../bash/exec-call.ts';
import { getLogger } from '../../../runtime-logger.ts';
import type { ExecToolResult } from '../definitions/exec.ts';
import { brainPath } from '../shared/paths.ts';

const log = getLogger('mcp:brain-exec-files');

const ATTACHED_IMAGE_LIMIT = 4;
const ATTACHED_IMAGE_MAX_BYTES = 100 * 1024;

export const ATTACHABLE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

type AssetReader = NonNullable<ExecCallDeps['store']['assets']>;

export interface AttachedImage {
  readonly path: string;
  readonly type: string;
  readonly size: number;
  readonly data: string;
}

interface DeliveredFiles {
  readonly filesRead: NonNullable<ExecToolResult['filesRead']>;
  readonly images: readonly AttachedImage[];
  readonly failed: readonly string[];
  readonly declined: readonly string[];
}

type LinkOutcome =
  | { readonly kind: 'linked'; readonly link: string }
  | { readonly kind: 'ineligible' | 'declined' | 'failed' };

async function linkOf(links: ExecAssetLinks | undefined, file: FileRead): Promise<LinkOutcome> {
  if (links === undefined || file.stored === undefined) return { kind: 'ineligible' };
  try {
    const link = await links.link(file.path, file.stored);
    return link === undefined ? { kind: 'declined' } : { kind: 'linked', link };
  } catch (error) {
    log.warn({ err: error }, 'exec could not mint a download link for a file it read');
    return { kind: 'failed' };
  }
}

function attachable(file: FileRead): boolean {
  return (
    file.stored !== undefined &&
    ATTACHABLE_IMAGE_TYPES.has(file.type) &&
    file.size <= ATTACHED_IMAGE_MAX_BYTES
  );
}

async function imageOf(reader: AssetReader, file: FileRead): Promise<AttachedImage | undefined> {
  if (file.stored === undefined) return undefined;
  try {
    const bytes = await reader.read(file.stored.leaf);
    return {
      path: file.path,
      type: file.type,
      size: file.size,
      data: Buffer.from(bytes).toString('base64'),
    };
  } catch (error) {
    log.warn({ err: error }, 'exec could not read an image it would attach');
    return undefined;
  }
}

export async function deliverFiles(
  exec: Pick<ExecCallDeps, 'store' | 'assetLinks'>,
  files: readonly FileRead[],
  attach: boolean,
): Promise<DeliveredFiles> {
  const reader = exec.store.assets;
  const chosen =
    attach && reader !== undefined ? files.filter(attachable).slice(0, ATTACHED_IMAGE_LIMIT) : [];
  const [linked, attached] = await Promise.all([
    Promise.all(files.map(async (file) => ({ file, link: await linkOf(exec.assetLinks, file) }))),
    reader === undefined
      ? []
      : Promise.all(chosen.map(async (file) => ({ file, image: await imageOf(reader, file) }))),
  ]);
  const failed = new Set([
    ...linked.filter(({ link }) => link.kind === 'failed').map(({ file }) => file.path),
    ...attached.filter(({ image }) => image === undefined).map(({ file }) => file.path),
  ]);
  return {
    filesRead: linked.map(({ file, link }) => ({
      path: brainPath(file.path),
      type: file.type,
      size: file.size,
      ...(link.kind === 'linked' ? { link: link.link } : {}),
    })),
    images: attached.flatMap(({ image }) => (image === undefined ? [] : [image])),
    failed: files.map((file) => file.path).filter((path) => failed.has(path)),
    declined: linked.filter(({ link }) => link.kind === 'declined').map(({ file }) => file.path),
  };
}

export function withImages<Result extends { readonly content: readonly object[] }>(
  result: Result,
  images: readonly AttachedImage[],
) {
  return {
    ...result,
    content: [
      ...result.content,
      ...images.flatMap((image) => [
        {
          type: 'text' as const,
          text: `Image ${escapeNameForDisplay(`/${image.path}`)} (${image.type}, ${image.size} bytes).`,
        },
        { type: 'image' as const, data: image.data, mimeType: image.type },
      ]),
    ],
  };
}
