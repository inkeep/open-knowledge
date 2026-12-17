interface OverlayDecisionInput {
  activePath: string | null;
  deferredActivePath: string | null;
  mountResolved: boolean;
  syncResolved: boolean;
}

export function shouldPaintOverlay(input: OverlayDecisionInput): boolean {
  const { activePath, deferredActivePath, mountResolved, syncResolved } = input;
  if (activePath === null) return false;
  if (activePath === deferredActivePath) return false;
  return !(mountResolved && syncResolved);
}
