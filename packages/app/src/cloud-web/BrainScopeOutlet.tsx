import { Outlet } from '@tanstack/react-router';
import { useLayoutEffect, useRef } from 'react';
import { BrainScopeBoundary } from './BrainScopeBoundary';
import { BrainSkeleton } from './BrainSkeleton';
import { noteWorkspaceSwitch } from './brain-switch';
import { usePresentedRoute, useShellLocationResolved } from './use-shell-location';

export function BrainScopeOutlet() {
  const { brainPath, workspaceAlias } = usePresentedRoute();
  const resolved = useShellLocationResolved();
  const workspaceShown = brainPath === null ? workspaceAlias : null;
  const lastWorkspaceShown = useRef(workspaceShown);

  useLayoutEffect(() => {
    const left = lastWorkspaceShown.current;
    lastWorkspaceShown.current = workspaceShown;
    if (left !== null && workspaceShown !== null && left !== workspaceShown) noteWorkspaceSwitch();
  }, [workspaceShown]);

  return (
    <BrainScopeBoundary
      brainPath={brainPath}
      ready={resolved}
      fallback={brainPath === null ? null : <BrainSkeleton />}
    >
      <Outlet />
    </BrainScopeBoundary>
  );
}
