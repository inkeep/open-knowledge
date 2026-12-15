import { registerBrainScopeReset } from '@/lib/brain-scope';

const failedSources = new Set<string>();

registerBrainScopeReset(() => {
  failedSources.clear();
});

export function noteRenderFailure(source: string): void {
  failedSources.add(source);
}

export function failedToRender(source: string): boolean {
  return failedSources.has(source);
}
