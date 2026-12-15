export interface HeldNavigation {
  heldReplay(): (() => void) | null;
  dispose(): void;
}

function replayOf(event: NavigateEvent, target: Window): (() => void) | null {
  const { destination, navigationType, formData } = event;
  if (destination.sameDocument || formData !== null) return null;
  if (navigationType === 'push') return () => target.location.assign(destination.url);
  if (navigationType === 'replace') return () => target.location.replace(destination.url);
  if (navigationType === 'reload') return () => target.location.reload();
  return null;
}

export function watchHeldNavigation(target: Window): HeldNavigation {
  let announced: (() => void) | null = null;
  let held: (() => void) | null = null;
  const onNavigate = (event: NavigateEvent) => {
    const replay = replayOf(event, target);
    announced = replay;
    if (replay === null) return;
    target.setTimeout(() => {
      if (announced === replay) announced = null;
    }, 0);
  };
  const onBeforeUnload = () => {
    held = announced;
    announced = null;
  };
  target.navigation.addEventListener('navigate', onNavigate);
  target.addEventListener('beforeunload', onBeforeUnload);
  return {
    heldReplay: () => held,
    dispose: () => {
      target.navigation.removeEventListener('navigate', onNavigate);
      target.removeEventListener('beforeunload', onBeforeUnload);
    },
  };
}
