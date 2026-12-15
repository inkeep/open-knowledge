import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { yaml } from '@codemirror/lang-yaml';
import {
  bracketMatching,
  defaultHighlightStyle,
  indentOnInput,
  StreamLanguage,
  syntaxHighlighting,
} from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { Trans, useLingui } from '@lingui/react/macro';
import { mermaid } from 'codemirror-lang-mermaid';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Kbd } from '@/components/ui/kbd';
import {
  codeMirrorContentAttributes,
  relabelCodeMirrorContent,
} from '@/editor/code-mirror-content-attributes';
import { propEditorHighlight } from './CodeMirrorPropInput';

type SupportedLanguage =
  | 'html'
  | 'css'
  | 'javascript'
  | 'json'
  | 'yaml'
  | 'markdown'
  | 'mermaid'
  | 'latex'
  | 'plain';

function resolveLanguageExtension(lang: SupportedLanguage): Extension | null {
  switch (lang) {
    case 'html':
      return html({ matchClosingTags: true, autoCloseTags: true });
    case 'css':
      return css();
    case 'javascript':
      return javascript({ jsx: true, typescript: true });
    case 'json':
      return json();
    case 'yaml':
      return yaml();
    case 'markdown':
      return markdown();
    case 'mermaid':
      return mermaid();
    case 'latex':
      return StreamLanguage.define(stex);
    case 'plain':
      return null;
  }
}

export interface CodePreviewEditModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialValue: string;
  language?: SupportedLanguage;
  title: string;
  description?: string;
  renderPreview?: (debouncedValue: string, setValue: (value: string) => void) => ReactNode;
  renderSourcePicker?: (setValue: (value: string) => void) => ReactNode;
  previewDebounceMs?: number;
  onSave: (value: string) => void;
}

export function CodePreviewEditModal({
  open,
  onOpenChange,
  initialValue,
  language = 'plain',
  title,
  description,
  renderPreview,
  renderSourcePicker,
  previewDebounceMs = 300,
  onSave,
}: CodePreviewEditModalProps) {
  const { t } = useLingui();

  const onSaveRef = useRef(onSave);
  const onOpenChangeRef = useRef(onOpenChange);
  useEffect(() => {
    onSaveRef.current = onSave;
  }, [onSave]);
  useEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  }, [onOpenChange]);

  const [draft, setDraft] = useState(initialValue);
  const [debouncedDraft, setDebouncedDraft] = useState(initialValue);

  useEffect(() => {
    if (open) {
      setDraft(initialValue);
      setDebouncedDraft(initialValue);
    }
  }, [open, initialValue]);

  useEffect(() => {
    if (!renderPreview) return;
    if (draft === debouncedDraft) return;
    const timer = window.setTimeout(() => setDebouncedDraft(draft), previewDebounceMs);
    return () => window.clearTimeout(timer);
  }, [draft, debouncedDraft, renderPreview, previewDebounceMs]);

  const viewRef = useRef<EditorView | null>(null);
  const languageRef = useRef(language);
  const initialValueRef = useRef(initialValue);
  const titleRef = useRef(title);
  useEffect(() => {
    languageRef.current = language;
  }, [language]);
  useEffect(() => {
    initialValueRef.current = initialValue;
  }, [initialValue]);
  useEffect(() => {
    titleRef.current = title;
    const view = viewRef.current;
    if (view) relabelCodeMirrorContent(view, title);
  }, [title]);

  const setHostRef = (host: HTMLDivElement | null) => {
    if (!host) {
      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }
      return;
    }
    if (viewRef.current) return;

    const langExt = resolveLanguageExtension(languageRef.current);
    const state = EditorState.create({
      doc: initialValueRef.current,
      extensions: [
        codeMirrorContentAttributes(titleRef.current),
        lineNumbers(),
        history(),
        indentOnInput(),
        bracketMatching(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        syntaxHighlighting(propEditorHighlight),
        keymap.of([
          {
            key: 'Mod-Enter',
            preventDefault: true,
            run: (view) => {
              onSaveRef.current(view.state.doc.toString());
              onOpenChangeRef.current(false);
              return true;
            },
          },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.lineWrapping,
        EditorState.tabSize.of(2),
        ...(langExt ? [langExt] : []),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            setDraft(update.state.doc.toString());
          }
        }),
      ],
    });
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    requestAnimationFrame(() => view.focus());
  };

  const previewEnabled = renderPreview !== undefined;
  const handleSave = () => {
    onSave(draft);
    onOpenChange(false);
  };

  const [previewEdit, setPreviewEdit] = useState<{ value: string } | null>(null);
  useEffect(() => {
    if (!previewEdit) return;
    const view = viewRef.current;
    if (view && view.state.doc.toString() !== previewEdit.value) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: previewEdit.value },
      });
    }
  }, [previewEdit]);
  const applyPreviewEdit = (next: string) => {
    if (next === draft) return;
    setDraft(next);
    setDebouncedDraft(next);
    setPreviewEdit({ value: next });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[85dvh] [--ok-dialog-max-height:900px] flex-col gap-3 p-4 sm:max-w-[1400px]">
        <DialogHeader className="gap-1">
          <DialogTitle>{title}</DialogTitle>
          {description ? (
            <DialogDescription>{description}</DialogDescription>
          ) : (
            <DialogDescription className="max-sm:pointer-coarse:sr-only">
              <Trans>
                Type to edit; <Kbd>Cmd/Ctrl+Enter</Kbd> saves, <Kbd>Esc</Kbd> cancels.
              </Trans>
            </DialogDescription>
          )}
        </DialogHeader>
        {renderSourcePicker?.(applyPreviewEdit)}
        <div
          className={`flex min-h-0 flex-1 gap-3 overflow-y-auto overscroll-contain ${previewEnabled ? 'flex-col md:flex-row-reverse' : 'flex-col'}`}
          data-testid="ok-code-preview-edit-modal-body"
        >
          <div
            ref={setHostRef}
            className="ok-codepreview-cm min-h-32 flex-1 overflow-hidden rounded-md border border-border md:min-h-0"
            data-testid="ok-code-preview-edit-modal-source"
            data-language={language}
          />
          {previewEnabled ? (
            <div
              className="min-h-32 flex-1 overflow-auto rounded-md border border-border bg-muted/30 md:min-h-0"
              data-testid="ok-code-preview-edit-modal-preview"
            >
              {renderPreview(debouncedDraft, applyPreviewEdit)}
            </div>
          ) : null}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            <Trans>Cancel</Trans>
          </Button>
          <Button onClick={handleSave} aria-label={t`Save changes`}>
            <Trans>Save</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
