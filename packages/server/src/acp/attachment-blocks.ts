import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ContentBlock, PromptCapabilities } from '@agentclientprotocol/sdk';
import {
  type AttachmentDropReason,
  type AttachmentPart,
  isTextishMime,
  passageNoteText,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { passageNoteForAgent } from '@inkeep/openknowledge-core/comments-api';
import { fileRouteOfName, isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import type { DocExtensions } from '../doc-extensions.ts';
import { assetContentTypeForPath } from '../services/asset-classification.ts';

function mimeTypeOf(path: string): string | null {
  const type = assetContentTypeForPath(path);
  if (!isDocumentName(path)) return type;
  return isTextishMime(type) ? type : null;
}

function fileUri(absPath: string): string {
  return pathToFileURL(absPath).href;
}

const EMBED_MAX_BYTES = 512 * 1024;

export type AttachmentPathResolver = (
  requestedPath: string,
) => Promise<{ abs: string; rel: string; docName: string | null }>;

interface ConversionDepsCommon {
  readonly readFile?: typeof readFile;
  readonly stat?: typeof stat;
}

export type ConversionDeps = ConversionDepsCommon &
  (
    | {
        readonly attachmentSources: 'project';
        readonly docExtensions: DocExtensions;
        readonly readDocText?: (docName: string) => Promise<string | null>;
      }
    | {
        readonly attachmentSources: 'embedded';
        readonly docExtensions?: never;
        readonly readDocText?: never;
      }
  );

function passageProvenance(part: AttachmentPart & { readonly kind: 'blob' }): string | null {
  if (part.source === undefined) return null;
  const { docName, selection } = part.source;
  const selectionLabel =
    selection.kind === 'lines'
      ? `lines ${selection.startLine}-${selection.endLine}`
      : selection.kind === 'inline'
        ? 'inline selection'
        : 'anchored selection';
  return `Source document: ${docName} (${selectionLabel})`;
}

export async function partToBlock(
  part: AttachmentPart,
  capabilities: PromptCapabilities | null | undefined,
  resolve: AttachmentPathResolver,
  deps: ConversionDeps,
): Promise<
  | { readonly block: ContentBlock }
  | { readonly dropped: true; readonly reason: AttachmentDropReason }
> {
  const readFileImpl = deps.readFile ?? readFile;
  const statImpl = deps.stat ?? stat;

  if (part.kind === 'path') {
    return { block: { type: 'text', text: part.path } };
  }

  if (part.kind === 'image') {
    if (capabilities?.image !== true) {
      return part.path === undefined
        ? { dropped: true, reason: 'images-not-supported' }
        : { block: { type: 'text', text: part.path } };
    }
    return {
      block: { type: 'image', data: part.data, mimeType: part.mimeType },
    };
  }

  if (part.kind === 'blob') {
    if (!part.textPayload) {
      return {
        dropped: true,
        reason: 'binary-not-supported',
      };
    }
    if (capabilities?.embeddedContext !== true) {
      return {
        block: {
          type: 'text',
          text: `\n\n--- Attachment: ${part.name} ---\n${part.data}\n--- End attachment ---`,
        },
      };
    }
    let uri = `attachment:///${encodeURIComponent(part.name || 'attachment')}`;
    if (part.source !== undefined && deps.attachmentSources === 'project') {
      const docPath = deps.docExtensions.docNameToRelativePath(part.source.docName);
      try {
        uri = fileUri((await resolve(docPath)).abs);
      } catch {
        return { dropped: true, reason: 'path-refused' };
      }
    }
    return {
      block: {
        type: 'resource',
        resource: {
          uri,
          text: part.data,
          ...(part.mimeType !== '' ? { mimeType: part.mimeType } : {}),
        },
      },
    };
  }

  if (part.kind === 'project-file') {
    let target: { abs: string; rel: string };
    try {
      target = await resolve(part.path);
    } catch {
      return { dropped: true, reason: 'path-refused' };
    }
    const mimeType = mimeTypeOf(target.rel);
    return {
      block: {
        type: 'resource_link',
        uri:
          deps.attachmentSources === 'embedded'
            ? `openknowledge:///${target.rel.split('/').map(encodeURIComponent).join('/')}`
            : fileUri(target.abs),
        name: target.rel,
        ...(mimeType !== null ? { mimeType } : {}),
      },
    };
  }

  if (part.kind === 'folder') {
    let abs: string;
    try {
      ({ abs } = await resolve(part.path));
    } catch {
      return { dropped: true, reason: 'path-refused' };
    }
    return {
      block: {
        type: 'resource_link',
        uri: fileUri(abs),
        name: part.name || basename(part.path) || part.path,
        mimeType: 'inode/directory',
      },
    };
  }

  let abs: string;
  let docName: string | null;
  try {
    ({ abs, docName } = await resolve(part.path));
  } catch {
    return { dropped: true, reason: 'path-refused' };
  }

  if (docName !== null && deps.readDocText !== undefined) {
    return docPartToBlock(part, docName, abs, capabilities, deps.readDocText);
  }

  let sizeBytes: number | null = null;
  try {
    const info = await statImpl(abs);
    sizeBytes = info.size;
  } catch {
    return { dropped: true, reason: 'file-unavailable' };
  }

  const mimeType = mimeTypeOf(part.path);
  const name = part.name || basename(part.path) || part.path;
  const uri = fileUri(abs);

  const canEmbedText =
    capabilities?.embeddedContext === true &&
    sizeBytes <= EMBED_MAX_BYTES &&
    isDocumentName(part.path);
  if (!canEmbedText) {
    return {
      block: {
        type: 'resource_link',
        uri,
        name,
        ...(mimeType !== null ? { mimeType } : {}),
        ...(sizeBytes !== null ? { size: sizeBytes } : {}),
      },
    };
  }
  let text: string;
  try {
    text = await readFileImpl(abs, 'utf8');
  } catch {
    return { dropped: true, reason: 'file-read-failed' };
  }
  return {
    block: {
      type: 'resource',
      resource: {
        uri,
        text,
        ...(mimeType !== null ? { mimeType } : {}),
      },
    },
  };
}

async function docPartToBlock(
  part: AttachmentPart & { readonly kind: 'file' },
  docName: string,
  abs: string,
  capabilities: PromptCapabilities | null | undefined,
  readDocText: (docName: string) => Promise<string | null>,
): Promise<
  | { readonly block: ContentBlock }
  | { readonly dropped: true; readonly reason: AttachmentDropReason }
> {
  let text: string | null;
  try {
    text = await readDocText(docName);
  } catch {
    return { dropped: true, reason: 'file-read-failed' };
  }
  if (text === null) {
    return { dropped: true, reason: 'file-unavailable' };
  }
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  const mimeType = mimeTypeOf(part.path);
  const name = part.name || basename(part.path) || part.path;
  const uri = fileUri(abs);
  if (capabilities?.embeddedContext !== true || sizeBytes > EMBED_MAX_BYTES) {
    return {
      block: {
        type: 'resource_link',
        uri,
        name,
        ...(mimeType !== null ? { mimeType } : {}),
        size: sizeBytes,
      },
    };
  }
  return {
    block: {
      type: 'resource',
      resource: {
        uri,
        text,
        ...(mimeType !== null ? { mimeType } : {}),
      },
    },
  };
}

export async function buildPromptBlocks(
  text: string,
  attachments: readonly AttachmentPart[] | undefined,
  capabilities: PromptCapabilities | null | undefined,
  resolve: AttachmentPathResolver,
  deps: ConversionDeps,
): Promise<{
  readonly blocks: readonly ContentBlock[];
  readonly dropped: ReadonlyArray<{
    readonly part: AttachmentPart;
    readonly reason: AttachmentDropReason;
  }>;
}> {
  const markers = new Set<string>();
  let openMarker: string | null = null;
  const contentBlocks: ContentBlock[] = [];
  const dropped: Array<{ part: AttachmentPart; reason: AttachmentDropReason }> = [];
  for (const part of attachments ?? []) {
    const outcome = await partToBlock(part, capabilities, resolve, deps);
    if (!('block' in outcome)) {
      dropped.push({ part, reason: outcome.reason });
      continue;
    }
    if (part.kind === 'project-file' && part.open === true) {
      const label = fileRouteOfName(part.path) === 'page' ? 'Open page' : 'Open file';
      openMarker = `${label}: [${part.name || part.path}](${part.path})`;
    } else if (part.kind === 'file' || part.kind === 'folder' || part.kind === 'project-file') {
      markers.add(`[${part.name || part.path}](${part.path})`);
    } else if (part.path !== undefined) {
      markers.add(part.path);
    }
    if (part.kind !== 'path' && !(part.kind === 'image' && outcome.block.type === 'text')) {
      contentBlocks.push(outcome.block);
    }
    const provenance =
      part.kind === 'blob' && deps.attachmentSources === 'embedded'
        ? passageProvenance(part)
        : null;
    if (provenance !== null) {
      contentBlocks.push({ type: 'text', text: `\n\n${provenance}` });
    }
    const note = part.kind === 'blob' ? passageNoteText(part.note) : undefined;
    if (part.kind === 'blob' && note !== undefined) {
      contentBlocks.push({
        type: 'text',
        text: `\n\nNote on the passage above: ${passageNoteForAgent(note, part.noteMentions)}`,
      });
    }
  }
  const mentions = [...markers].join(' ');
  if (text.startsWith('/')) {
    const agentText = mentions === '' ? text : `${text}\n\n${mentions}`;
    return { blocks: [{ type: 'text', text: agentText }, ...contentBlocks], dropped };
  }
  const prefix = [openMarker ?? '', mentions].filter((line) => line !== '').join('\n');
  const agentText = prefix === '' ? text : text === '' ? prefix : `${prefix}\n\n${text}`;
  return { blocks: [{ type: 'text', text: agentText }, ...contentBlocks], dropped };
}
