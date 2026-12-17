import { registerBrainScopeReset } from '@/lib/brain-scope';

const pagesCreatedHere = new Set<string>();

registerBrainScopeReset(() => {
  pagesCreatedHere.clear();
});

export function notePageCreatedHere(documentPath: string): void {
  pagesCreatedHere.add(documentPath);
}

export function takePagesCreatedHere(): ReadonlySet<string> {
  const taken = new Set(pagesCreatedHere);
  pagesCreatedHere.clear();
  return taken;
}
