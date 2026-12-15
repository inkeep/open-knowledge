import { Node } from '@tiptap/core';
import { isUserMentionId } from '../markdown/user-mention-id.ts';
import { renderInlineObjectText } from './input-rule-text.ts';

function editorUserMentionId(element: HTMLElement): string | null {
  const userId =
    element.getAttribute('data-user-id') ?? element.getAttribute('data-comment-person');
  return userId !== null && isUserMentionId(userId) ? userId : null;
}

export const UserMention = Node.create({
  name: 'userMention',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  marks: '_',
  renderText: renderInlineObjectText,
  addAttributes() {
    return { userId: { default: '' } };
  },
  parseHTML() {
    return [
      {
        tag: 'span[data-user-id], span[data-comment-person]',
        getAttrs: (node) => {
          const userId = editorUserMentionId(node);
          return userId === null ? false : { userId };
        },
      },
    ];
  },
  renderHTML({ node }) {
    const userId = String(node.attrs.userId ?? '');
    return [
      'span',
      { 'data-user-id': userId, 'data-user-mention': '', class: 'ok-user-mention' },
      userId,
    ];
  },
});
