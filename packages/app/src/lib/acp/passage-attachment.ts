import {
  type AttachmentPart,
  type AttachmentSource,
  PASSAGE_NOTE_MAX_LENGTH,
  PASSAGE_NOTE_MAX_MENTIONS,
  PASSAGE_NOTE_MAX_NAME_LENGTH,
  type PassageNoteMention,
  THREAD_DOCUMENT_PATH,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type CommentMention,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import type { CommentRichDraft } from '@/comments/comment-rich-text';
import {
  type SelectionSnapshot,
  selectionChipLabel,
  selectionSnapshotToCompose,
} from '@/editor/selection-context';
import { pageTitleOf } from '@/lib/listed-entry';

export type PassageAttachment = Extract<AttachmentPart, { kind: 'blob' }> & {
  readonly textPayload: true;
  readonly source: AttachmentSource;
};

export interface PassageNote {
  readonly text: string;
  readonly mentions: readonly PassageNoteMention[];
}

type NoteMention = Exclude<CommentMention, { kind: 'agent' }>;

function serializedNoteUpTo(body: string, mentions: readonly NoteMention[], end: number) {
  const cut = mentions.find((mention) => mention.start < end && end < mention.end)?.start ?? end;
  const kept = mentions.filter((mention) => mention.end <= cut);
  return { text: serializeCommentDraft(body.slice(0, cut), kept), kept };
}

export function passageNoteFromDraft({
  body,
  mentions,
}: CommentRichDraft): PassageNote | undefined {
  const noteMentions = mentions.filter(
    (mention): mention is NoteMention => !('kind' in mention && mention.kind === 'agent'),
  );
  let low = 0;
  let high = body.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (serializedNoteUpTo(body, noteMentions, middle).text.length <= PASSAGE_NOTE_MAX_LENGTH) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  const { text, kept } = serializedNoteUpTo(body, noteMentions, low);
  if (text.trim() === '') return undefined;
  const people = new Map<string, string>();
  for (const mention of kept) {
    if (!('userId' in mention) || people.has(mention.userId)) continue;
    people.set(
      mention.userId,
      body.slice(mention.start, mention.end).slice(0, PASSAGE_NOTE_MAX_NAME_LENGTH),
    );
  }
  return {
    text: text.trim(),
    mentions: [...people]
      .slice(0, PASSAGE_NOTE_MAX_MENTIONS)
      .map(([userId, displayName]) => ({ userId, displayName })),
  };
}

export function passageAttachment(
  snapshot: SelectionSnapshot,
  note?: PassageNote,
): PassageAttachment {
  return {
    kind: 'blob',
    data: snapshot.markdown,
    textPayload: true,
    mimeType: 'text/markdown',
    name: selectionChipLabel(snapshot, snapshot.documentPath),
    source: {
      [THREAD_DOCUMENT_PATH]: snapshot.documentPath,
      selection: selectionSnapshotToCompose(snapshot),
    },
    ...(note === undefined ? {} : { note: note.text }),
    ...(note === undefined || note.mentions.length === 0 ? {} : { noteMentions: note.mentions }),
  };
}

export function commentPassageAttachment(documentPath: string, text: string): PassageAttachment {
  return {
    kind: 'blob',
    data: text,
    textPayload: true,
    mimeType: 'text/markdown',
    name: pageTitleOf(documentPath),
    source: { [THREAD_DOCUMENT_PATH]: documentPath, selection: { kind: 'anchor', markdown: text } },
  };
}

export function isPassageAttachment(part: AttachmentPart): part is PassageAttachment {
  return part.kind === 'blob' && part.textPayload && part.source !== undefined;
}
