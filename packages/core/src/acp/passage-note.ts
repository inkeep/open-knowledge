import { isUserMentionId } from '../markdown/user-mention-id.ts';

export const PASSAGE_NOTE_MAX_LENGTH = 4000;
export const PASSAGE_NOTE_MAX_MENTIONS = 50;
export const PASSAGE_NOTE_MAX_NAME_LENGTH = 200;

export interface PassageNoteMention {
  readonly userId: string;
  readonly displayName: string;
}

export function isValidPassageNote(note: unknown): note is string {
  return typeof note === 'string' && note.length <= PASSAGE_NOTE_MAX_LENGTH;
}

export function isValidPassageNoteMentions(
  mentions: unknown,
): mentions is readonly PassageNoteMention[] {
  return (
    Array.isArray(mentions) &&
    mentions.length <= PASSAGE_NOTE_MAX_MENTIONS &&
    mentions.every((mention: unknown) => {
      if (typeof mention !== 'object' || mention === null) return false;
      const { userId, displayName } = mention as Record<string, unknown>;
      return (
        typeof userId === 'string' &&
        isUserMentionId(userId) &&
        typeof displayName === 'string' &&
        displayName !== '' &&
        displayName.length <= PASSAGE_NOTE_MAX_NAME_LENGTH
      );
    })
  );
}

export function passageNoteText(note: string | undefined): string | undefined {
  const text = note?.trim();
  return text === undefined || text === '' ? undefined : text;
}
