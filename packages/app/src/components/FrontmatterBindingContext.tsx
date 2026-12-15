import type { FrontmatterBinding } from '@inkeep/openknowledge-core/bridge';
import { createContext, type ReactNode, use } from 'react';

const FrontmatterBindingContext = createContext<FrontmatterBinding | null>(null);
const FrontmatterDocNameContext = createContext('');

interface ProviderProps {
  binding: FrontmatterBinding | null;
  docName: string;
  children: ReactNode;
}

export function FrontmatterBindingProvider({ binding, docName, children }: ProviderProps) {
  return (
    <FrontmatterBindingContext value={binding}>
      <FrontmatterDocNameContext value={docName}>{children}</FrontmatterDocNameContext>
    </FrontmatterBindingContext>
  );
}

export function useFrontmatterBinding(): FrontmatterBinding | null {
  return use(FrontmatterBindingContext);
}

export function useFrontmatterDocName(): string {
  return use(FrontmatterDocNameContext);
}
