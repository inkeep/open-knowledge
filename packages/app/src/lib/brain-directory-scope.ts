import { getBrowserBrainPrincipal } from './brain-capabilities';
import { pageBrain, pageBrainKey, subscribePageBrain } from './storage-scope';

function shownBrainIdentity(): string | null {
  const brain = pageBrain();
  return brain?.kind === 'lone-file' ? `file/${brain.digest}` : pageBrainKey();
}

export function brainDirectoryScope(): string {
  return JSON.stringify([shownBrainIdentity(), getBrowserBrainPrincipal()?.id ?? null]);
}

export function subscribeBrainDirectoryScope(listener: () => void): () => void {
  let scope = brainDirectoryScope();
  return subscribePageBrain(() => {
    const next = brainDirectoryScope();
    if (next === scope) return;
    scope = next;
    listener();
  });
}
