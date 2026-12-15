/**
 * Per precedent #idempotent-micromark-attachers, the underlying remark plugins are idempotent under re-entry, so one manager
 * safely serves every call.
 */

import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';

let manager: MarkdownManager | null = null;
// precedent #project-scope-as-one-unit app-wide: a Markdown parser holds no data of a brain
let editorContentManager: MarkdownManager | null = null;

export function getSharedMarkdownManager(): MarkdownManager {
  manager ||= new MarkdownManager({ extensions: sharedExtensions });
  return manager;
}

export function getEditorContentMarkdownManager(): MarkdownManager {
  editorContentManager ||= new MarkdownManager({
    extensions: sharedExtensions,
    unknownComponents: 'source',
  });
  return editorContentManager;
}
