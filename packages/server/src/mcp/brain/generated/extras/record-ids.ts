import { isPublicApiAnswerObject, withOnlyOwnId } from '@inkeep/openknowledge-core/public-api';
import { AssetReadSchema } from '@inkeep/openknowledge-core/uploads';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

type Answer = Record<string, unknown>;

const FILE_FIELDS = AssetReadSchema.shape;

export const UploadReadSchema = z
  .object({
    path: FILE_FIELDS.path,
    assetId: z.string().min(1).meta({ description: 'ID of the file.' }),
    contentType: FILE_FIELDS.contentType,
    size: FILE_FIELDS.size,
    etag: z.string().min(1).meta({
      description:
        'Version tag of the stored bytes, the same as the `ETag` they are served with. It changes when the file is replaced. With `read_asset`’s `version`, it is the tag of that version’s bytes, so it equals the file’s current `etag` whenever those bytes are the current ones, as after that version is restored. Only `current` on the version list entry says which version is current.',
    }),
    link: FILE_FIELDS.link,
    expiresAt: FILE_FIELDS.expiresAt,
  })
  .loose();
export type UploadRead = z.infer<typeof UploadReadSchema>;

type UploadReadFields = Pick<
  UploadRead,
  'path' | 'contentType' | 'size' | 'etag' | 'link' | 'expiresAt'
>;

export function uploadRead(
  { path, contentType, size, etag, link, expiresAt }: UploadReadFields,
  assetId: string,
): UploadRead {
  return { path, assetId, contentType, size, etag, link, expiresAt };
}

export const AssetNotReadySchema = z.strictObject({
  path: FILE_FIELDS.path,
  assetId: z.string().min(1),
  uploadStatus: z.string(),
});
export type AssetNotReady = z.infer<typeof AssetNotReadySchema>;

const AssetStatusSchema = z.object({
  id: z.string().min(1),
  path: FILE_FIELDS.path,
  status: z.string(),
});

const CompleteAssetSchema = z.object({
  contentType: FILE_FIELDS.contentType,
  size: FILE_FIELDS.size,
  etag: FILE_FIELDS.etag,
  link: FILE_FIELDS.link,
  expiresAt: FILE_FIELDS.expiresAt,
});

export function fileReadAnswer(answer: Answer): UploadRead | AssetNotReady {
  const { id, path, status } = AssetStatusSchema.parse(answer);
  if (status !== 'complete') return { path, assetId: id, uploadStatus: status };
  return uploadRead({ ...CompleteAssetSchema.parse(answer), path }, id);
}

function threadWithIds(value: unknown): unknown {
  if (!isPublicApiAnswerObject(value)) return value;
  const messages = value.messages;
  return withOnlyOwnId(
    {
      ...value,
      ...(Array.isArray(messages)
        ? { messages: messages.map((message) => withOnlyOwnId(message, 'messageId')) }
        : {}),
    },
    'threadId',
  );
}

function commentsAnswer(answer: Answer): Answer {
  if (isPublicApiAnswerObject(answer.thread))
    return { ...answer, thread: threadWithIds(answer.thread) };
  const items = answer.items;
  return Array.isArray(items) ? { ...answer, items: items.map(threadWithIds) } : answer;
}

function threadRecordWithIds(thread: Answer): Answer {
  const filled = threadWithIds(thread);
  return isPublicApiAnswerObject(filled) ? filled : thread;
}

function commentThreadAnswer(answer: Answer): Answer {
  const { thread, ...attached } = answer;
  if (isPublicApiAnswerObject(thread)) return { ...attached, ...threadRecordWithIds(thread) };
  return Array.isArray(answer.messages) ? threadRecordWithIds(answer) : answer;
}

function brainAnswer(answer: Answer): Answer {
  const identified =
    'id' in answer || answer.brainId === undefined ? answer : { ...answer, id: answer.brainId };
  return identified.kind === 'local' && !('description' in identified)
    ? { ...identified, description: '' }
    : identified;
}

export const RECORD_ID_ANSWERS: Readonly<Partial<Record<string, (answer: Answer) => Answer>>> = {
  'brains.comments.list': commentsAnswer,
  'brains.comments.get': commentThreadAnswer,
  'brains.comments.create': commentThreadAnswer,
  'brains.comments.update': commentThreadAnswer,
  'brains.comments.delete': commentThreadAnswer,
  'brains.assets.lookup': fileReadAnswer,
  'brains.assets.get': fileReadAnswer,
  'brains.get': brainAnswer,
  'brains.update': brainAnswer,
};

const RELAYED_TOOL_ANSWERS: Readonly<Record<string, (answer: Answer) => Answer>> = {
  comments: commentsAnswer,
};

const RELAYED_OP_ANSWERS: Readonly<
  Record<string, Readonly<Record<string, (answer: Answer) => Answer>>>
> = {
  comments: {
    get: commentThreadAnswer,
    create: commentThreadAnswer,
    update: commentThreadAnswer,
    delete: commentThreadAnswer,
  },
  brains: { get: brainAnswer, update: brainAnswer },
};

function relayedOpKind(args: Record<string, unknown> | undefined): string | undefined {
  const op = args?.op;
  return isPublicApiAnswerObject(op) && typeof op.kind === 'string' ? op.kind : undefined;
}

function mirrorsAnswer(text: string): boolean {
  try {
    return isPublicApiAnswerObject(JSON.parse(text));
  } catch {
    return false;
  }
}

export function withAnswerMirror(content: CallToolResult['content'], answer: Answer) {
  const mirror = { type: 'text' as const, text: JSON.stringify(answer) };
  const at = content.findIndex((block) => block.type === 'text' && mirrorsAnswer(block.text));
  return at === -1
    ? [mirror, ...content]
    : content.map((block, index) => (index === at ? mirror : block));
}

export function fillRelayedRecordIds(
  tool: string,
  result: CallToolResult,
  readsAs?: Record<string, unknown>,
): CallToolResult {
  const kind = relayedOpKind(readsAs);
  const fill =
    (kind === undefined ? undefined : RELAYED_OP_ANSWERS[tool]?.[kind]) ??
    RELAYED_TOOL_ANSWERS[tool];
  if (fill === undefined || !isPublicApiAnswerObject(result.structuredContent)) return result;
  const filled = fill(result.structuredContent);
  if (filled === result.structuredContent) return result;
  return {
    ...result,
    content: withAnswerMirror(result.content, filled),
    structuredContent: filled,
  };
}
