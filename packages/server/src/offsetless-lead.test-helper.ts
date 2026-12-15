import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';

export function createOffsetlessLeadManager(): MarkdownManager {
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const original = manager.parseToEditorMdast.bind(manager);
  manager.parseToEditorMdast = (markdown: string) => {
    const tree = original(markdown);
    const [lead] = tree.children;
    if (lead !== undefined) delete lead.position;
    return tree;
  };
  return manager;
}
