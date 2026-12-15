import { DirectionProvider } from '@base-ui/react/direction-provider';
import type { ReactNode } from 'react';
import { useDocumentDirection } from '@/lib/use-document-direction';

export function ShellDirection({ children }: { children: ReactNode }) {
  return <DirectionProvider direction={useDocumentDirection()}>{children}</DirectionProvider>;
}
