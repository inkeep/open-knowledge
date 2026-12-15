import {
  IDE_LINK_PROTOCOLS,
  isIdeLink,
  isIdeNavigationLink,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { defaultRehypePlugins } from 'streamdown';
import type { Pluggable } from 'unified';

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function allowingIdeLinks(sanitize: Pluggable): Pluggable {
  if (!Array.isArray(sanitize)) return sanitize;
  const [plugin, schema] = sanitize;
  return [
    plugin,
    {
      ...schema,
      protocols: { ...schema.protocols, href: [...schema.protocols.href, ...IDE_LINK_PROTOCOLS] },
    },
  ];
}

function dropIdeLinksThatDoNotNavigate(node: HastNode): void {
  const href = node.properties?.href;
  if (
    node.tagName === 'a' &&
    typeof href === 'string' &&
    isIdeLink(href) &&
    !isIdeNavigationLink(href)
  ) {
    delete node.properties?.href;
  }
  for (const child of node.children ?? []) dropIdeLinksThatDoNotNavigate(child);
}

function rehypeIdeNavigationLinksOnly() {
  return (tree: HastNode): void => {
    dropIdeLinksThatDoNotNavigate(tree);
  };
}

export const CHAT_REHYPE_PLUGINS: Pluggable[] = Object.entries(defaultRehypePlugins).flatMap(
  ([name, plugin]) =>
    name === 'sanitize' ? [allowingIdeLinks(plugin), rehypeIdeNavigationLinksOnly] : [plugin],
);
