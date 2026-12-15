import { registerBrainScopeReset } from '@/lib/brain-scope';

const pagesCreatedHere = new Set<string>();

registerBrainScopeReset(() => {
  pagesCreatedHere.clear();
});

export function notePageCreatedHere(docName: string): void {
  pagesCreatedHere.add(docName);
}

export function takePagesCreatedHere(): ReadonlySet<string> {
  const taken = new Set(pagesCreatedHere);
  pagesCreatedHere.clear();
  return taken;
}
