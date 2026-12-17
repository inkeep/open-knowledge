import { createContext, type ReactNode, use } from 'react';

interface CommentedDocContextValue {
  readonly documentPath: string | null;
  readonly docId: string | null;
}

const CommentedDocContext = createContext<CommentedDocContextValue>({
  documentPath: null,
  docId: null,
});

export function CommentedDocProvider({
  documentPath,
  docId,
  children,
}: {
  documentPath: string | null;
  docId: string | null;
  children: ReactNode;
}) {
  return <CommentedDocContext value={{ documentPath, docId }}>{children}</CommentedDocContext>;
}

export function useCommentedPath(): string | null {
  return use(CommentedDocContext).documentPath;
}

export function useCommentedDocId(): string | null {
  return use(CommentedDocContext).docId;
}
