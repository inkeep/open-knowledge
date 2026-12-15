import { createContext, type ReactNode, use } from 'react';

const EditorDocumentActivityContext = createContext(true);
const EditorDocumentNameContext = createContext<string | null>(null);

export function EditorDocumentActivityProvider({
  active,
  docName,
  children,
}: {
  active: boolean;
  docName: string;
  children: ReactNode;
}) {
  return (
    <EditorDocumentActivityContext value={active}>
      <EditorDocumentNameContext value={docName}>{children}</EditorDocumentNameContext>
    </EditorDocumentActivityContext>
  );
}

export function useEditorDocumentIsActive(): boolean {
  return use(EditorDocumentActivityContext);
}

export function useEditorDocumentName(): string | null {
  return use(EditorDocumentNameContext);
}
