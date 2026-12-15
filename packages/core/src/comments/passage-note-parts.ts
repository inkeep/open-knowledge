import type { PassageNoteMention } from '../acp/passage-note.ts';
import { stripMdExt } from '../constants/cc1.ts';
import { commentMentionToken, parseCommentTokens } from './mention-tokens.ts';

export type PassageNotePart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'person'; readonly userId: string; readonly displayName: string | null }
  | { readonly kind: 'file'; readonly label: string; readonly path: string };

export function passageNoteParts(
  note: string,
  mentions: readonly PassageNoteMention[] = [],
): PassageNotePart[] {
  const parts = parseCommentTokens(note);
  if (parts === null) return [{ kind: 'text', text: note }];
  const names = new Map(mentions.map((mention) => [mention.userId, mention.displayName]));
  return parts.map((part): PassageNotePart => {
    if (part.kind === 'mention') {
      return { kind: 'person', userId: part.userId, displayName: names.get(part.userId) ?? null };
    }
    if (part.kind === 'file') {
      const docName = stripMdExt(part.target);
      return {
        kind: 'file',
        label: part.alias || docName.split('/').at(-1) || docName,
        path: `${docName}${part.extension}${part.anchor ? `#${part.anchor}` : ''}`,
      };
    }
    return { kind: 'text', text: part.text };
  });
}

export function passageNoteForAgent(
  note: string,
  mentions: readonly PassageNoteMention[] = [],
): string {
  return passageNoteParts(note, mentions)
    .map((part) => {
      if (part.kind === 'text') return part.text;
      if (part.kind === 'file') return `${part.label} (${part.path})`;
      const token = commentMentionToken(part.userId);
      return part.displayName === null ? token : `@${part.displayName} (${token})`;
    })
    .join('');
}
