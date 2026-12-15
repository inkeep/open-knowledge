import type { Editor } from '@tiptap/core';
import { createContext, type ReactNode, use } from 'react';
import { DocumentEditsContext, useEditorTakesEdits } from '../document-access';

export interface JsxChildHandle {
  ordinal: () => number | null;
  setTextProp: (propName: string, text: string) => void;
}

interface JsxComponentHost {
  editor: Editor;
  getPos: () => number | undefined;
  addChild: (() => void) | null;
  updateTextProp: ((propName: string, text: string) => void) | null;
  updateTextPropFrom: ((propName: string, from: string, text: string) => boolean) | null;
  openProperties: ((focusProp?: string) => void) | null;
  trackChild: ((childName: string, nth: number) => JsxChildHandle | null) | null;
}

const JsxComponentHostContext = createContext<JsxComponentHost | null>(null);

export function JsxComponentHostProvider({
  value,
  children,
}: {
  value: JsxComponentHost | null;
  children: ReactNode;
}) {
  return (
    <JsxComponentHostContext.Provider value={value}>{children}</JsxComponentHostContext.Provider>
  );
}

export function useJsxComponentHost(): JsxComponentHost | null {
  return use(JsxComponentHostContext);
}

export function useEmbeddingDocumentTakesEdits(): boolean {
  const host = use(JsxComponentHostContext);
  const hostTakesEdits = useEditorTakesEdits(host?.editor);
  const documentTakesEdits = use(DocumentEditsContext);
  return host === null ? documentTakesEdits === true : hostTakesEdits;
}
