import type { Node, Schema } from '@tiptap/pm/model';
import { Fragment, Slice } from '@tiptap/pm/model';

export type UserMentionNameResolver = (userId: string) => string;

const USER_MENTION = 'userMention';

function fragmentContainsUserMention(fragment: Fragment): boolean {
  let found = false;
  fragment.descendants((node) => {
    if (found) return false;
    if (node.type.name === USER_MENTION) found = true;
    return !found;
  });
  return found;
}

export function sliceContainsUserMention(slice: Slice): boolean {
  return fragmentContainsUserMention(slice.content);
}

function replaceInFragment(
  fragment: Fragment,
  schema: Schema,
  resolveName: UserMentionNameResolver,
): Fragment {
  const children: Node[] = [];
  let changed = false;
  fragment.forEach((child) => {
    if (child.type.name === USER_MENTION) {
      const name = resolveName(String(child.attrs.userId ?? ''));
      changed = true;
      if (name) children.push(schema.text(name, child.marks));
      return;
    }
    if (child.isLeaf) {
      children.push(child);
      return;
    }
    const content = replaceInFragment(child.content, schema, resolveName);
    if (content === child.content) {
      children.push(child);
      return;
    }
    changed = true;
    children.push(child.copy(content));
  });
  return changed ? Fragment.fromArray(children) : fragment;
}

export function replaceUserMentionsWithText(
  slice: Slice,
  schema: Schema,
  resolveName: UserMentionNameResolver,
): Slice {
  const content = replaceInFragment(slice.content, schema, resolveName);
  return content === slice.content ? slice : new Slice(content, slice.openStart, slice.openEnd);
}

export function labelUserMentionSpans(
  root: ParentNode,
  resolveName: UserMentionNameResolver,
): void {
  for (const span of Array.from(root.querySelectorAll('[data-user-id]'))) {
    const userId = span.getAttribute('data-user-id');
    if (userId) span.textContent = resolveName(userId);
  }
}
