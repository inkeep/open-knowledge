import { createContext, type ReactNode, use } from 'react';

const EditorDocumentActivityContext = createContext(true);
const EditorDocumentNameContext = createContext<string | null>(null);

export function EditorDocumentActivityProvider({
  active,
  documentPath,
  children,
}: {
  active: boolean;
  documentPath: string;
  children: ReactNode;
}) {
  return (
    <EditorDocumentActivityContext value={active}>
      <EditorDocumentNameContext value={documentPath}>{children}</EditorDocumentNameContext>
    </EditorDocumentActivityContext>
  );
}

export function useEditorDocumentIsActive(): boolean {
  return use(EditorDocumentActivityContext);
}

export function useEditorDocumentName(): string | null {
  return use(EditorDocumentNameContext);
}
