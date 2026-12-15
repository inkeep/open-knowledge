import { createContext, type ReactNode, use } from 'react';

interface CommentedDocContextValue {
  readonly docName: string | null;
  readonly docId: string | null;
}

const CommentedDocContext = createContext<CommentedDocContextValue>({
  docName: null,
  docId: null,
});

export function CommentedDocProvider({
  docName,
  docId,
  children,
}: {
  docName: string | null;
  docId: string | null;
  children: ReactNode;
}) {
  return <CommentedDocContext value={{ docName, docId }}>{children}</CommentedDocContext>;
}

export function useCommentedDocName(): string | null {
  return use(CommentedDocContext).docName;
}

export function useCommentedDocId(): string | null {
  return use(CommentedDocContext).docId;
}
