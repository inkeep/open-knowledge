import { useLingui } from '@lingui/react/macro';
import type { NodeViewProps } from '@tiptap/core';
import { Selection, TextSelection } from '@tiptap/pm/state';
import { NodeViewWrapper } from '@tiptap/react';
import { type ComponentProps, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ChunkFailureFallback,
  ChunkLoadFailureNote,
  useChunkLoadFailureCopy,
} from '@/components/ChunkFailureFallback';
import { Textarea } from '@/components/ui/textarea';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { showStaleChunkToast } from '@/lib/stale-chunk-toast';
import { useEditorTakesEdits } from '../document-access';
import { useRawMdxFallbackChrome } from '../extensions/raw-mdx-fallback-chrome';
import { markUserTyping } from '../observers';
import { noteRawMdxCaretArrival } from '../raw-mdx-caret-arrival';
import { getEditorView } from '../utils/get-editor-view';

const CodePreviewEditModal = lazyWithPreload(async () => ({
  default: (await import('./CodePreviewEditModal')).CodePreviewEditModal,
}));

const CodeMirrorPropInput = lazyWithPreload(async () => ({
  default: (await import('./CodeMirrorPropInput')).CodeMirrorPropInput,
}));

const RawMdxFallbackView = lazyWithPreload(async () => ({
  default: (await import('../extensions/RawMdxFallbackCMView')).RawMdxFallbackView,
}));

export function preloadCodePreviewEditModal(): void {
  void CodePreviewEditModal.preload();
}

function EditModalLoadFailure({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  const { t } = useLingui();
  const { title, hint } = useChunkLoadFailureCopy();
  useEffect(() => {
    showStaleChunkToast({
      id: 'code-editor-stale-chunk',
      title,
      description: hint,
      reloadLabel: t`Reload`,
    });
    onOpenChange(false);
  }, [t, title, hint, onOpenChange]);
  return null;
}

export function LazyCodePreviewEditModal(props: ComponentProps<typeof CodePreviewEditModal>) {
  const [hasOpened, setHasOpened] = useState(props.open);
  if (props.open && !hasOpened) setHasOpened(true);
  if (!hasOpened) return null;
  return (
    <ChunkFailureFallback
      resetKeys={[props.open]}
      fallback={props.open ? <EditModalLoadFailure onOpenChange={props.onOpenChange} /> : null}
    >
      <Suspense fallback={null}>
        <CodePreviewEditModal {...props} />
      </Suspense>
    </ChunkFailureFallback>
  );
}

function PropInputLoading({ props }: { props: ComponentProps<typeof CodeMirrorPropInput> }) {
  return (
    <div
      id={props.id}
      className="ok-prop-codemirror whitespace-pre-wrap px-3 py-2"
      data-prop-codemirror=""
      data-prop-language={props.language}
      aria-busy="true"
    >
      {props.value}
    </div>
  );
}

function PropInputText({ props }: { props: ComponentProps<typeof CodeMirrorPropInput> }) {
  return (
    <Textarea
      id={props.id}
      readOnly
      value={props.value}
      className="ok-prop-codemirror resize-none font-mono"
      data-prop-codemirror=""
      data-prop-language={props.language}
    />
  );
}

export function LazyCodeMirrorPropInput(props: ComponentProps<typeof CodeMirrorPropInput>) {
  return (
    <ChunkFailureFallback
      fallback={
        <div>
          <PropInputText props={props} />
          <ChunkLoadFailureNote className="mt-1" />
        </div>
      }
    >
      <Suspense fallback={<PropInputLoading props={props} />}>
        <CodeMirrorPropInput {...props} />
      </Suspense>
    </ChunkFailureFallback>
  );
}

function RawMdxSourceText({ props, loading }: { props: NodeViewProps; loading: boolean }) {
  const { node, editor, getPos } = props;
  const { t } = useLingui();
  const sourceRef = useRef<HTMLTextAreaElement>(null);
  const [editing, setEditing] = useState(false);
  const { reason, severity, style, unknownComponentLabel, badge } = useRawMdxFallbackChrome(node);
  const editable = useEditorTakesEdits(editor) && loading;
  const sourceClassName = 'whitespace-pre-wrap px-3 font-mono text-sm';

  const publish = (source: HTMLTextAreaElement, contentChanged: boolean) => {
    const view = getEditorView(editor);
    const pos = getPos();
    if (!editor.isEditable || !view || typeof pos !== 'number') return;
    const currentNode = view.state.doc.nodeAt(pos);
    if (currentNode?.type.name !== 'rawMdxFallback') return;
    const { selectionStart, selectionEnd, selectionDirection } = source;
    const backward = selectionDirection === 'backward';
    const anchor = backward ? selectionEnd : selectionStart;
    const head = backward ? selectionStart : selectionEnd;
    const tr = view.state.tr;
    if (contentChanged) {
      const text = source.value;
      if (text === '') tr.delete(pos + 1, pos + currentNode.nodeSize - 1);
      else tr.replaceWith(pos + 1, pos + currentNode.nodeSize - 1, view.state.schema.text(text));
    }
    const nextSelection = TextSelection.create(tr.doc, pos + 1 + anchor, pos + 1 + head);
    if (tr.docChanged || !view.state.selection.eq(nextSelection)) {
      view.dispatch(tr.setSelection(nextSelection));
    }
    noteRawMdxCaretArrival(editor, pos);
  };

  useLayoutEffect(() => {
    const source = sourceRef.current;
    if (source && source.value !== node.textContent) source.value = node.textContent;
  }, [node.textContent]);

  useEffect(() => {
    if (!loading) return;
    const noteCaret = () => {
      const pos = typeof getPos === 'function' ? getPos() : undefined;
      if (typeof pos !== 'number') return;
      const { from, to } = editor.state.selection;
      if (from >= pos && to <= pos + node.nodeSize) noteRawMdxCaretArrival(editor, pos);
    };
    editor.on('selectionUpdate', noteCaret);
    return () => {
      editor.off('selectionUpdate', noteCaret);
    };
  }, [loading, editor, getPos, node]);
  return (
    <NodeViewWrapper
      className={`relative my-2 rounded border border-dashed py-2 ${style.wrapperClass}`}
      contentEditable={false}
      data-raw-mdx-source-text=""
      data-severity={severity}
      aria-busy={(loading && !editing) || undefined}
      {...(unknownComponentLabel ? { role: 'group', 'aria-label': unknownComponentLabel } : {})}
    >
      <div className="absolute top-1 right-1 z-10 flex items-center gap-1.5">{badge}</div>
      {editable ? (
        <textarea
          ref={sourceRef}
          className={`block field-sizing-content w-full resize-none ${sourceClassName}`}
          defaultValue={node.textContent}
          aria-label={t`Editing broken MDX source: ${reason}`}
          spellCheck={false}
          onFocus={() => setEditing(true)}
          onBlur={() => setEditing(false)}
          onChange={(event) => {
            markUserTyping();
            publish(event.currentTarget, true);
          }}
          onPointerUp={(event) => publish(event.currentTarget, false)}
          onKeyUp={(event) => publish(event.currentTarget, false)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.nativeEvent.isComposing || event.key !== 'Escape') return;
            const view = getEditorView(editor);
            const pos = getPos();
            if (!view || typeof pos !== 'number') return;
            const currentNode = view.state.doc.nodeAt(pos);
            if (currentNode?.type.name !== 'rawMdxFallback') return;
            event.preventDefault();
            view.dispatch(
              view.state.tr.setSelection(
                Selection.near(view.state.doc.resolve(pos + currentNode.nodeSize), 1),
              ),
            );
            view.focus();
          }}
        />
      ) : (
        <pre className={sourceClassName}>{node.textContent}</pre>
      )}
      {loading ? null : <ChunkLoadFailureNote className="px-3 pt-2" />}
    </NodeViewWrapper>
  );
}

export function LazyRawMdxFallbackView(props: NodeViewProps) {
  return (
    <ChunkFailureFallback fallback={<RawMdxSourceText props={props} loading={false} />}>
      <Suspense fallback={<RawMdxSourceText props={props} loading />}>
        <RawMdxFallbackView {...props} />
      </Suspense>
    </ChunkFailureFallback>
  );
}
