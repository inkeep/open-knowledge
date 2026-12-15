export interface RestoreVisibilityGate {
  pendingWithhold: boolean;
  levelEstablished: boolean;
  lastLevel: boolean;
}

export function makeRestoreVisibilityGate(mountLevel: boolean): RestoreVisibilityGate {
  return { pendingWithhold: false, levelEstablished: false, lastLevel: mountLevel };
}

export function armRestoreVisibilityGate(gate: { current: RestoreVisibilityGate }): void {
  gate.current.pendingWithhold = true;
}

export function resetRestoreVisibilityGate(gate: { current: RestoreVisibilityGate }): void {
  gate.current.pendingWithhold = false;
  gate.current.levelEstablished = false;
}

export function noteRestoreVisibilityLevel(
  gate: { current: RestoreVisibilityGate },
  visible: boolean,
): void {
  if (gate.current.lastLevel === visible) return;
  gate.current.lastLevel = visible;
  gate.current.levelEstablished = true;
}

export function consumeRestoreVisibilityGate(gate: { current: RestoreVisibilityGate }): boolean {
  if (!gate.current.pendingWithhold) return true;
  gate.current.pendingWithhold = false;
  return gate.current.levelEstablished;
}
