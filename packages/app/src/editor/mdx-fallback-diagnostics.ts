import { fnv1aDigest } from '@inkeep/openknowledge-core/bridge';
import type { Editor } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import type { MdxFallbackFacts } from '@/lib/local-diagnostics/diagnostic-entry';
import {
  documentNames,
  isLocalDiagnosticRecording,
  recordLocalDiagnostic,
} from '@/lib/local-diagnostics/recorder';
import { getEditorPath } from './extensions/doc-context';
import { getSharedMarkdownManager } from './utils/md-singleton';

const REPLACEMENT_TYPES_KEPT = 8;

export function selectionInside(view: EditorView, pos: number, size: number): boolean {
  const { from, to } = view.state.selection;
  return from >= pos && to <= pos + size;
}

export function sourceHash(source: string): string {
  return fnv1aDigest(source);
}

export function replacementTypes(blocks: readonly PmNode[]): string {
  const names = blocks.slice(0, REPLACEMENT_TYPES_KEPT).map((block) => block.type.name);
  if (blocks.length > REPLACEMENT_TYPES_KEPT)
    names.push(`+${blocks.length - REPLACEMENT_TYPES_KEPT}`);
  return names.join('+');
}

function withoutTrailingNewlines(text: string): string {
  return text.replace(/\n+$/, '');
}

export function serializesBackTo(blocks: readonly PmNode[], source: string): boolean {
  const markdown = getSharedMarkdownManager().serialize({
    type: 'doc',
    content: blocks.map((block) => block.toJSON()),
  });
  return withoutTrailingNewlines(markdown) === withoutTrailingNewlines(source);
}

export function mdxFallbackFacts(facts: () => MdxFallbackFacts): MdxFallbackFacts | null {
  return isLocalDiagnosticRecording() ? facts() : null;
}

export function recordMdxFallback(editor: Editor, facts: MdxFallbackFacts | null): void {
  if (facts === null) return;
  const documentPath = getEditorPath(editor);
  recordLocalDiagnostic({
    at: Date.now(),
    kind: 'mdx-fallback',
    ...(documentPath === null ? {} : { doc: documentNames.id(documentPath) }),
    ...facts,
  });
}
