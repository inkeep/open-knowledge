import { type ReactNode, useEffect, useLayoutEffect, useState } from 'react';
import { getBrainScope, markBrainScopeLeaving, switchBrainScope } from '@/lib/brain-scope';

export function BrainScopeBoundary({
  brainPath,
  ready = true,
  fallback,
  children,
}: {
  brainPath: string | null;
  ready?: boolean;
  fallback: ReactNode;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState<string | null | undefined>(() =>
    getBrainScope().brainPath === brainPath ? brainPath : undefined,
  );
  const current = mounted === brainPath;

  useLayoutEffect(() => {
    if (!current) markBrainScopeLeaving();
  }, [current]);

  useEffect(() => {
    if (current || !ready) return;
    // precedent #project-scope-as-one-unit: this effect runs after the old project's cleanups and before the new one mounts.
    switchBrainScope({ brainPath });
    setMounted(brainPath);
  }, [current, brainPath, ready]);

  return current ? children : fallback;
}
