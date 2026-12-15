import type { Editor } from '@tiptap/core';
import type { EditorView } from '@tiptap/pm/view';
import { useLayoutEffect, useReducer, useRef, useState } from 'react';
import { caretAfterBlock } from '../selection/place-caret.ts';
import { getEditorView } from '../utils/get-editor-view.ts';
import { useJsxComponentHost } from './jsx-host-context.tsx';

function singleLine(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function selectContents(el: HTMLElement): void {
  const range = el.ownerDocument.createRange();
  range.selectNodeContents(el);
  const selection = el.ownerDocument.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function detailsGroup(el: HTMLElement): HTMLDetailsElement[] {
  const details = el.closest('details');
  if (!details) return [];
  if (!details.name) return [details];
  return [...el.ownerDocument.querySelectorAll('details')].filter(
    (member) => member.name === details.name,
  );
}

function editOnSecondClick(title: HTMLElement, startEdit: () => void): void {
  const openBefore = detailsGroup(title).map((details) => [details, details.open] as const);
  window.addEventListener(
    'click',
    (second) => {
      if (second.detail !== 2) return;
      second.preventDefault();
      second.stopPropagation();
      for (const [details, open] of openBefore) details.open = open;
      startEdit();
    },
    { capture: true, once: true },
  );
}

function insideHiddenContent(view: EditorView, pos: number): boolean {
  const { node } = view.domAtPos(pos);
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest('[aria-hidden="true"]') != null;
}

function leaveField(el: HTMLElement, editor: Editor): void {
  const view = getEditorView(editor);
  if (!view) {
    el.blur();
    return;
  }
  const afterBlock = view.state.doc.resolve(view.posAtDOM(el, 0)).after();
  el.blur();
  const caret = caretAfterBlock(view.state.doc.resolve(afterBlock));
  if (!caret || insideHiddenContent(view, caret.head)) return;
  view.dispatch(view.state.tr.setSelection(caret));
  view.focus();
}

interface InlineTextEditProps {
  editor: Editor;
  value: string;
  onCommit: (next: string) => void;
  ariaLabel: string;
  className?: string;
  placeholder?: string;
  selectAll?: boolean;
  restoreWhenEmpty?: boolean;
  onDone?: () => void;
  findProp?: string;
}

export function InlineTextEdit({
  editor,
  value,
  onCommit,
  ariaLabel,
  className,
  placeholder,
  selectAll,
  restoreWhenEmpty,
  onDone,
  findProp,
}: InlineTextEditProps) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const cancelled = useRef(false);
  const textAtFocus = useRef('');
  const [, showValue] = useReducer((count: number) => count + 1, 0);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || el.ownerDocument.activeElement === el) return;
    if (el.textContent !== value) el.textContent = value;
  });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!selectAll || !el) return;
    el.focus();
    selectContents(el);
  }, [selectAll]);

  return (
    // biome-ignore lint/a11y/useSemanticElements: an <input> cannot wrap or size to its text inside a component header, so the field is a plaintext-only contenteditable span
    <span
      ref={ref}
      role="textbox"
      tabIndex={0}
      aria-label={ariaLabel}
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      spellCheck={false}
      data-inline-text-edit=""
      aria-placeholder={placeholder}
      data-placeholder={placeholder}
      data-find-prop={findProp}
      className={className}
      onFocus={(e) => {
        textAtFocus.current = singleLine(e.currentTarget.textContent ?? '');
      }}
      onBlur={(e) => {
        const typed = singleLine(e.currentTarget.textContent ?? '');
        const discarded = cancelled.current || (restoreWhenEmpty && typed === '');
        const edited = !discarded && typed !== textAtFocus.current;
        cancelled.current = false;
        if (edited && typed !== value) onCommit(typed);
        showValue();
        onDone?.();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'a') {
          e.preventDefault();
          selectContents(e.currentTarget);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          leaveField(e.currentTarget, editor);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cancelled.current = true;
          leaveField(e.currentTarget, editor);
        }
      }}
      onKeyUp={(e) => {
        e.stopPropagation();
        if (e.key === ' ') e.preventDefault();
      }}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    />
  );
}

interface InlinePropTextProps {
  propName: string;
  value: string | undefined;
  ariaLabel: string;
  fallback?: string;
  className?: string;
  placeholder?: string;
  insideSummary?: boolean;
  summaryPlaceholder?: string;
  restoreWhenEmpty?: boolean;
}

export function InlinePropText({
  propName,
  value,
  ariaLabel,
  fallback,
  className,
  placeholder,
  insideSummary,
  summaryPlaceholder,
  restoreWhenEmpty,
}: InlinePropTextProps) {
  const host = useJsxComponentHost();
  const [editing, setEditing] = useState(false);
  const shown = value || fallback || '';
  const updateTextProp = host?.updateTextProp;
  if (!host || !updateTextProp) {
    return shown ? (
      <span className={className} data-find-prop={propName}>
        {shown}
      </span>
    ) : null;
  }
  if (insideSummary && !editing) {
    return (
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- a click on the title toggles the <summary> natively, and only a pointer double click makes it a field, because a focusable control inside <summary> is a nested interactive control; the Properties panel is the keyboard path
      <span
        className={className}
        data-inline-text-edit=""
        data-placeholder={summaryPlaceholder ?? placeholder}
        data-find-prop={propName}
        onClick={(e) => {
          if (e.detail === 1) editOnSecondClick(e.currentTarget, () => setEditing(true));
        }}
      >
        {shown}
      </span>
    );
  }
  return (
    <InlineTextEdit
      editor={host.editor}
      value={shown}
      ariaLabel={ariaLabel}
      className={className}
      placeholder={placeholder}
      selectAll={editing}
      restoreWhenEmpty={restoreWhenEmpty}
      onDone={() => setEditing(false)}
      findProp={propName}
      onCommit={(next) => updateTextProp(propName, next)}
    />
  );
}
