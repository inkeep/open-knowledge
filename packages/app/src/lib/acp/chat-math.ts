import type { MathPlugin } from 'streamdown';

// precedent #project-scope-as-one-unit app-wide: holds the KaTeX renderer once its code has loaded, and that code keeps no project data.
let renderer: MathPlugin | 'loading' | null = null;
const listeners = new Set<() => void>();

export function currentChatMath(): MathPlugin | null {
  return renderer === 'loading' ? null : renderer;
}

export function subscribeChatMath(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function loadChatMath(): void {
  if (renderer !== null) return;
  renderer = 'loading';
  void import('./chat-math-impl').then(
    (module) => {
      renderer = module.katexMath;
      for (const listener of listeners) listener();
    },
    (error: unknown) => {
      renderer = null;
      console.warn('[chat-math] the math renderer failed to load', error);
    },
  );
}
