import { createRegistry } from '@inkeep/openknowledge-core/registry';
import { getCachedMentionPerson } from '../mentions/mention-discovery';
import { MENTION_TRIGGER_CHARS } from '../mentions/mention-trigger-chars';
import type { FindNodeText, FindRenderedText } from './find-types';

const registry = createRegistry();

export const findRenderedNodeText: FindNodeText = (node) => {
  if (node.type.name === 'userMention') {
    const name = getCachedMentionPerson(String(node.attrs.userId))?.displayName;
    return name ? [{ target: 'atom', text: name, searchPrefixes: MENTION_TRIGGER_CHARS }] : [];
  }
  if (node.type.name !== 'jsxComponent') return [];
  const values = (node.attrs.props as Record<string, unknown>) ?? {};
  const shown: FindRenderedText[] = [];
  for (const prop of registry.getOrWildcard(String(node.attrs.componentName)).props) {
    if (prop.type !== 'string' || !prop.shownAsText) continue;
    const text = values[prop.name];
    if (typeof text === 'string' && text) shown.push({ target: 'prop', prop: prop.name, text });
  }
  return shown;
};
