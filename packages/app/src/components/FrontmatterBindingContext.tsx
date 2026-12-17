import type { FrontmatterBinding } from '@inkeep/openknowledge-core/bridge';
import { createContext, type ReactNode, use } from 'react';

const FrontmatterBindingContext = createContext<FrontmatterBinding | null>(null);
const FrontmatterPathContext = createContext('');

interface ProviderProps {
  binding: FrontmatterBinding | null;
  documentPath: string;
  children: ReactNode;
}

export function FrontmatterBindingProvider({ binding, documentPath, children }: ProviderProps) {
  return (
    <FrontmatterBindingContext value={binding}>
      <FrontmatterPathContext value={documentPath}>{children}</FrontmatterPathContext>
    </FrontmatterBindingContext>
  );
}

export function useFrontmatterBinding(): FrontmatterBinding | null {
  return use(FrontmatterBindingContext);
}

export function useFrontmatterPath(): string {
  return use(FrontmatterPathContext);
}
